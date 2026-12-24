/**
 * Deleting session files: DELETE /api/sessions/[id] (a row's Delete) and
 * POST /api/sessions/delete (a project group's "Delete all sessions"). Each
 * named session goes with every subagent session below it, persisted or
 * live. A session left behind whose header names a deleted one as its parent
 * is re-pointed at the nearest ancestor still there (`parentSession` is
 * display metadata only, so the rewrite is safe). Open wrappers are shut down,
 * subagents before their parents, before the files go; then the pins and
 * archive times of every deleted id are forgotten.
 *
 * One call lists the catalogue and reads each folder once, however many
 * sessions it deletes: a project's hundreds of sessions deleted one request
 * each would read every file of the folder once per session.
 */

import { readdirSync, readFileSync, statSync } from "fs";
import { dirname, join } from "path";
import { writeSessionFileAtomicSync } from "./atomic-file.ts";
import { abortSubagent, getRpcSession, getRpcSessionInfos, getRunningRpcSessionIds } from "./rpc-manager.ts";
import {
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  invalidateSessionPathCache,
  listAllSessions,
  mergeSessionLists,
  readSessionHeader,
  resolveSessionPath,
} from "./session-reader.ts";
import { sessionPathKey } from "./session-path.ts";
import { forgetSessionUiState } from "./session-ui-state.ts";
import { readSubagentRun, SUBAGENT_META_TYPE } from "./subagents.ts";
import { readSideRelation } from "./side-session.ts";
import type { SessionEntry, SessionHeader } from "./types.ts";
import { errorMessage } from "./errors.ts";
import { removeQueue } from "./queue-store.ts";
import { trashFileSync } from "./session-trash.ts";
import { canonicalCompositeId } from "./session/hosting-core.ts";
import { clearDetachedPreference, getWrapperStarter } from "./agent-starter/index.ts";
import { getHandle, removeHandle } from "./session/handle-store.ts";

// The ids deleted here, newest last, so a page still on one is told it ended
// (`wasSessionDeleted()`, the events route) instead of retrying a 404. An
// unknown id alone does not say that: pi writes a new session's file only
// with its first reply, so a restart mid-reply forgets that session too.
const DELETED_IDS_KEY = Symbol.for("pi-web:deleted-session-ids");
const MAX_DELETED_IDS = 1000;

function deletedIds(): Set<string> {
  const store = globalThis as { [DELETED_IDS_KEY]?: Set<string> };
  return store[DELETED_IDS_KEY] ??= new Set();
}

export function wasSessionDeleted(id: string): boolean {
  return deletedIds().has(id);
}

function rememberDeleted(id: string): void {
  const ids = deletedIds();
  ids.add(id);
  if (ids.size > MAX_DELETED_IDS) ids.delete([...ids][0]);
}

/** Most ids one POST /api/sessions/delete takes; the sidebar sends a bigger project in parts. */
export const MAX_SESSION_DELETE_IDS = 500;

export interface SessionDeleteResult {
  /** Every session removed: the named ones and the subagent sessions below them. */
  deleted: string[];
  /** Named ids with neither a file nor a cached path. */
  missing: string[];
  /** Named ids kept because a session of theirs runs (`keepRunning` only). */
  running: string[];
  /** Sessions whose files were kept: written after the delete request (mtime guard). */
  preserved?: string[];
}

function addChild(childrenByParent: Map<string, string[]>, parentId: string, childId: string): void {
  const children = childrenByParent.get(parentId) ?? [];
  children.push(childId);
  childrenByParent.set(parentId, children);
}

/**
 * Deletes `ids` and their subagent sessions. With `keepRunning`, a named
 * session is left alone when it or a subagent below it runs: a bulk delete
 * the user confirmed a moment ago must not stop a run that started since.
 */
export async function deleteSessions(
  ids: readonly string[],
  options: { keepRunning?: boolean } = {},
): Promise<SessionDeleteResult> {
  // Timestamp of the delete request: a file whose mtime is newer was written by
  // an agent that is still flushing (a detached process dying, a just-finished
  // turn). Such a file is kept — losing a conversation is worse than a leftover.
  const requestStartedAt = Date.now();
  // Detached wrapper registry: an agent may be running with no session file at
  // all (omp, codebuddy, ACP bridges) — deleting it still has to stop it.
  const wrapper = await getWrapperStarter().catch(() => undefined);

  const targets = new Map<string, string>();
  const pathless = new Set<string>();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const filePath = await resolveSessionPath(id);
    if (filePath) targets.set(id, filePath);
    // Live local runtime with no file on disk yet: an empty session keeps only its
    // in-memory wrapper before the first disk write (upstream #440) — the cached
    // path is dropped as missing, but the wrapper owns its sessionFile path and
    // flushes the header at shutdown, so the delete still stops it and removes
    // that file once it appears.
    else if (getRpcSession(id)?.sessionFile) targets.set(id, getRpcSession(id)!.sessionFile);
    // Live agent with no file to move: a detached wrapper session, or a provider
    // handle whose backend never wrote a session file (spawn without a first turn).
    else if (wrapper?.describe(id) || getHandle(id)?.alive()) pathless.add(id);
    else missing.push(id);
  }
  if (targets.size === 0 && pathless.size === 0) return { deleted: [], missing, running: [] };

  // Read only the bounded headers before deleting.
  const parentPathByKey = new Map<string, string | undefined>();
  for (const filePath of targets.values()) {
    let parentSessionPath: string | undefined;
    try {
      parentSessionPath = readSessionHeader(filePath)?.parentSession;
    } catch (error) {
      // Empty runtime sessions have a cached path before their first disk write.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    parentPathByKey.set(sessionPathKey(filePath), parentSessionPath);
  }

  const targetPathKeys = new Set([...targets.values()].map((path) => sessionPathKey(path)));
  const targetDirs = new Set([...targets.values()].map((path) => dirname(path)));
  // Deleting a session also deletes every persisted or live subagent below it.
  const sessions = mergeSessionLists(
    await listAllSessions({ force: true }),
    getRpcSessionInfos({ includeTransient: true }),
  );
  const childrenByParent = new Map<string, string[]>();
  for (const session of sessions) {
    if (session.relation?.kind === "subagent" || session.relation?.kind === "side") {
      addChild(childrenByParent, session.relation.parentSessionId, session.id);
    }
  }
  const sessionPaths = new Map(sessions.map((session) => [session.id, session.path]));
  // Include local files even when the global catalogue is stale or incomplete.
  for (const dir of targetDirs) {
    try {
      for (const file of readdirSync(dir).filter((name) => name.endsWith(".jsonl"))) {
        const childPath = join(dir, file);
        if (targetPathKeys.has(sessionPathKey(childPath))) continue;
        try {
          const lines = readFileSync(childPath, "utf8").split("\n");
          const header = JSON.parse(lines[0]) as { type?: string; id?: string };
          if (header.type !== "session" || typeof header.id !== "string") continue;
          const entries = lines.slice(1).flatMap((line) => {
            try { return [JSON.parse(line) as SessionEntry]; } catch { return []; }
          });
          const subagent = readSubagentRun(entries, header.id, childPath);
          if (subagent) {
            addChild(childrenByParent, subagent.parentSessionId, header.id);
            sessionPaths.set(header.id, childPath);
            continue;
          }
          const side = readSideRelation(entries);
          if (side) {
            addChild(childrenByParent, side.parentSessionId, header.id);
            sessionPaths.set(header.id, childPath);
          }
        } catch { /* skip malformed or concurrently removed sessions */ }
      }
    } catch { /* skip if dir unreadable */ }
  }

  // Each named session with the subagents below it, children before their
  // parent: wrappers are shut down in this order.
  const runningIds = options.keepRunning ? new Set(getRunningRpcSessionIds()) : new Set<string>();
  const deletedSessionIds = new Set<string>();
  // File-less sessions (live agent, no file) are deleted too — nothing to move,
  // but the agent below is stopped through the starter.
  for (const id of pathless) deletedSessionIds.add(id);
  const running: string[] = [];
  for (const id of targets.keys()) {
    if (deletedSessionIds.has(id)) continue;
    const family: string[] = [];
    const seen = new Set<string>();
    const visit = (sessionId: string) => {
      if (seen.has(sessionId) || deletedSessionIds.has(sessionId)) return;
      seen.add(sessionId);
      for (const childId of childrenByParent.get(sessionId) ?? []) visit(childId);
      family.push(sessionId);
    };
    visit(id);
    if (family.some((sessionId) => runningIds.has(sessionId))) {
      running.push(id);
      continue;
    }
    for (const sessionId of family) deletedSessionIds.add(sessionId);
  }

  const deletedPaths = new Map<string, string>();
  for (const deletedId of deletedSessionIds) {
    const sessionPath = targets.get(deletedId) ?? sessionPaths.get(deletedId) ?? getRpcSession(deletedId)?.sessionFile
      ?? await resolveSessionPath(deletedId);
    if (sessionPath) deletedPaths.set(deletedId, sessionPath);
  }
  const deletedPathKeys = new Map([...deletedPaths.values()].map((path) => [sessionPathKey(path), path]));

  // A session left behind whose parent goes is re-attached to the nearest
  // ancestor that stays (cascade re-parent).
  const survivingParent = (parentSessionPath: string | undefined): string | undefined => {
    const seen = new Set<string>();
    let current = parentSessionPath;
    while (current) {
      const key = sessionPathKey(current);
      const deletedPath = deletedPathKeys.get(key);
      if (deletedPath === undefined) return current;
      if (seen.has(key)) return undefined;
      seen.add(key);
      if (!parentPathByKey.has(key)) {
        let parent: string | undefined;
        // A subagent's file may be gone already; it then re-attaches nothing.
        try { parent = readSessionHeader(deletedPath)?.parentSession; } catch { parent = undefined; }
        parentPathByKey.set(key, parent);
      }
      current = parentPathByKey.get(key);
    }
    return undefined;
  };
  if (deletedPaths.size > 0) {
    const scanDirs = new Set([...deletedPaths.values()].map((path) => dirname(path)));
    for (const dir of scanDirs) {
      try {
        const files = readdirSync(dir).filter(
          (file) => file.endsWith(".jsonl") && !deletedPathKeys.has(sessionPathKey(join(dir, file))),
        );
        for (const file of files) {
          const childPath = join(dir, file);
          try {
            // The bounded header says whether it needs a rewrite at all.
            const childParent = readSessionHeader(childPath)?.parentSession;
            if (!childParent || !deletedPathKeys.has(sessionPathKey(childParent))) continue;
            const parentSessionPath = survivingParent(childParent);
            let parentSessionId: string | undefined;
            if (parentSessionPath) {
              try {
                // The parent may have been deleted or moved already; treat it as absent.
                parentSessionId = readSessionHeader(parentSessionPath)?.id;
              } catch {
                parentSessionId = undefined;
              }
            }
            const lines = readFileSync(childPath, "utf8").split("\n");
            const header = JSON.parse(lines[0]) as { type?: string; parentSession?: string };
            if (header.type !== "session") continue;
            // Rewrite header with new parentSession
            header.parentSession = parentSessionPath;
            lines[0] = JSON.stringify(header);
            if (parentSessionPath && parentSessionId) {
              for (let index = 1; index < lines.length; index += 1) {
                let entry: { type?: string; customType?: string; data?: unknown };
                try {
                  entry = JSON.parse(lines[index]);
                } catch {
                  continue;
                }
                if (
                  entry.type !== "custom"
                  || entry.customType !== SUBAGENT_META_TYPE
                  || typeof entry.data !== "object"
                  || entry.data === null
                  || Array.isArray(entry.data)
                ) continue;
                entry.data = {
                  ...entry.data,
                  parentSessionId,
                  parentSessionPath,
                };
                lines[index] = JSON.stringify(entry);
                break;
              }
            }
            // Atomic: a process killed mid-write must not leave the child truncated.
            writeSessionFileAtomicSync(childPath, lines.join("\n"));
          } catch { /* skip malformed */ }
        }
      } catch { /* skip if dir unreadable */ }
    }
  }

  for (const deletedId of deletedSessionIds) {
    try { await abortSubagent(deletedId); } catch { /* ordinary session, idle or completed */ }
    await getRpcSession(deletedId)?.shutdown();
  }
  // Detached agents are owned by their wrapper, not by this process: stop them
  // through the starter BEFORE touching the files (a live agent would keep
  // writing, and the mtime guard below would then keep every file).
  const preserved: string[] = [];
  if (wrapper) {
    // A row is addressed by its own id while the registry holds the id the spawn
    // used (the pi id) or the backend's native id after a rebind — and an
    // external placeholder row is addressed by its local uuid. Resolve every
    // spelling (requested id + the file header's extId) before killing: a
    // detached agent that survives the delete keeps writing the removed session
    // back, and the mtime guard below then preserves it.
    const candidates = new Set<string>();
    for (const id of deletedSessionIds) {
      candidates.add(id);
      // Every spelling the hosted process may be keyed by: the raw id, the canonical
      // composite id and the bare native id (a repeated agent prefix in a URL or a
      // placeholder header must not leave the detached agent running).
      const canonicalId = canonicalCompositeId(id);
      candidates.add(canonicalId);
      if (canonicalId.includes(":")) candidates.add(canonicalId.slice(canonicalId.indexOf(":") + 1));
      const headerPath = deletedPaths.get(id);
      if (!headerPath) continue;
      try {
        const extId = (readSessionHeader(headerPath) as (SessionHeader & { extId?: string }) | null)?.extId;
        if (typeof extId === "string" && extId.includes(":")) {
          const canonicalExt = canonicalCompositeId(extId);
          candidates.add(canonicalExt);
          candidates.add(canonicalExt.slice(canonicalExt.indexOf(":") + 1));
        }
      } catch {
        /* empty or in-flight file: the requested id still gets its chance */
      }
    }
    const hosted = [...candidates].filter((id) => wrapper.describe(id));
    await Promise.all(hosted.map((id) => wrapper.kill(id).catch(() => false)));
  }
  // Provider handles with no session file: dispose stops a plain child (a wrapper
  // child was already stopped above and dispose/release is a no-op detach).
  for (const id of pathless) {
    const handle = getHandle(id);
    if (!handle) continue;
    try {
      await handle.dispose();
    } catch {
      /* best effort: the session is being deleted anyway */
    }
    removeHandle(id);
  }

  // Guard timestamp: taken AFTER the agents were stopped. Anything written
  // clearly after that belongs to a writer we do not control (another pi-web
  // instance resuming the file, a daemon) — keep the file, losing a
  // conversation is worse than a leftover. The tolerance swallows this
  // process's own final flush, whose IO callbacks can land a moment later.
  const KEEP_TOLERANCE_MS = 1000;
  const guardFrom = Math.max(requestStartedAt, Date.now()) + KEEP_TOLERANCE_MS;
  for (const [deletedId, deletedPath] of deletedPaths) {
    let keep = false;
    try {
      keep = statSync(deletedPath).mtimeMs > guardFrom;
    } catch {
      // stat failed: fall through to the trash call, which reports ENOENT
    }
    if (keep) {
      preserved.push(deletedId);
      console.warn(`[pi-web] kept "${deletedPath}": still being written after the stop`);
    } else {
      try {
        // Session files go to the trash (recoverable after a slip) instead of a hard
        // unlink; runtime session files that were never flushed (and thus don't
        // exist) are silently skipped (upstream #440).
        trashFileSync(deletedPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      removeQueue(deletedPath);
    }
    rememberDeleted(deletedId);
    invalidateSessionPathCache(deletedId);
    invalidateSessionManagerCache(deletedPath);
  }
  // Drop their pins and archive times; best effort, the files are already gone.
  try {
    await forgetSessionUiState(deletedSessionIds);
  } catch (error) {
    console.warn(`[pi-web] could not clear the sidebar state of deleted sessions: ${errorMessage(error)}`);
  }
  // A deleted session keeps no hosting preference: every detached spawn records one,
  // so the markers would otherwise pile up per killed session forever (and a reused
  // id would later be flagged as detached). Preserved files keep their preference.
  for (const deletedId of deletedSessionIds) {
    if (preserved.includes(deletedId)) continue;
    try { clearDetachedPreference(deletedId); } catch { /* best effort: the files are already gone */ }
  }
  invalidateSessionListCache();
  const deleted = [...deletedSessionIds];
  return preserved.length > 0
    ? { deleted, missing, running, preserved }
    : { deleted, missing, running };
}
