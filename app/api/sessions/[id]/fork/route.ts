import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "path";
import { allowFileRoot } from "@/lib/file-access";
import { getRpcSession } from "@/lib/rpc-manager";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { sideChatNameFromText } from "@/lib/session-family";
import { createSideSession, forkSessionBranch, forkSessionIntoCwd, readForkSourceTitle, SessionForkError } from "@/lib/session-fork";
import { forkSessionName } from "@/lib/session-fork-name";
import { inheritForkHosting } from "@/lib/session/fork-hosting";
import { canonicalCompositeId, resolveAnySession } from "@/lib/session";
import { ensurePlaceholder, getPlaceholder, placeholderByUuid } from "@/lib/session/placeholder";
import { notifySessionCreated } from "@/lib/session-created-notify";
import {
  cacheSessionPath,
  invalidateSessionListCache,
  invalidateSessionPathCache,
  readLatestSessionEntryId,
  readSessionHeader,
  readSessionInfo,
  resolveSessionPath,
} from "@/lib/session-reader";
import type { SessionInfo } from "@/lib/types";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";

// The sidebar's Fork: copies the session's current branch into a new session
// file named after the source plus a short random suffix (lib/session-fork.ts).
// File-level work, like rename and delete: it never starts, prompts or shuts
// down an AgentSession, so a running source keeps its run and an idle one
// stays closed.
//
// External backend sessions (placeholder rows, composite ids) have no pi file:
// when their live handle declares forkSession, the fork runs on the backend
// (ACP session/fork) and this route records the child as a placeholder row.

const NO_STORE = { "Cache-Control": "no-store" };

/** `<provider>:<sid>` — an external backend's composite id (no pi file). */
const COMPOSITE_ID = /^[a-z][\w-]*:/;

interface SessionForkResponse {
  sessionId: string;
  /** The new session's catalogue row, as GET /api/sessions will list it. */
  session: SessionInfo;
}

function refusal(status: number, code: string, error: string) {
  return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}

// POST /api/sessions/[id]/fork - body {}, { side: true, name? } for a side
// chat (`/side`, ADR 0007), or { cwd } for pi's Fork of a session whose folder
// is gone (pi 1.5.2): the whole file copied into a new session of `cwd`.
// Answers with the new session.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isApiRequestAllowed(req)) return refusal(403, "request-denied", "Untrusted API request");
  if (!hasJsonContentType(req)) return refusal(415, "request-denied", "Content-Type must be application/json");
  const { id } = await params;

  try {
    const body = await req.json().catch(() => null) as { side?: unknown; name?: unknown; cwd?: unknown } | null;
    const side = body?.side === true;
    const hasTargetCwd = body !== null && typeof body === "object" && Object.hasOwn(body, "cwd");
    const targetCwd = typeof body?.cwd === "string" ? body.cwd.trim() : undefined;
    if (hasTargetCwd && (side || !targetCwd || !isAbsolute(targetCwd))) {
      return refusal(400, "cwd-invalid", "cwd must be an absolute path");
    }
    const sideName = typeof body?.name === "string" ? sideChatNameFromText(body.name) ?? undefined : undefined;
    const opened = getRpcSession(id);
    const sourcePath = (opened?.isAlive() ? opened.sessionFile : "") || await resolveSessionPath(id);
    const header = sourcePath && existsSync(sourcePath) ? readSessionHeader(sourcePath) as unknown as { extId?: string } | null : null;
    const externalExtId = header?.extId
      ? canonicalCompositeId(header.extId)
      : COMPOSITE_ID.test(id) ? canonicalCompositeId(id) : "";
    if (externalExtId) {
      return await forkExternalSession(id, sourcePath ?? undefined, { side, targetCwd });
    }
    if (!sourcePath) {
      invalidateSessionListCache();
      return refusal(404, "not_found", "Session not found");
    }
    if (targetCwd !== undefined) return await forkIntoCwd(id, sourcePath, targetCwd);
    // The title the sidebar shows for the source, which the copy's name
    // starts with (null: the source has none, the copy stays unnamed). Read
    // first: the copy below allows no await.
    const sourceTitle = side ? null : await readForkSourceTitle(sourcePath);

    // No await from here until the copy exists: pi appends finished entries
    // synchronously in this process, so the leaf read here and the file read
    // by forkSessionBranch() see the same entries. The leaf is the one
    // GET /api/sessions/[id] shows: the open wrapper's, else the file's.
    const wrapper = getRpcSession(id);
    let liveLeafId = wrapper?.isAlive() ? wrapper.inner.sessionManager.getLeafId() : undefined;
    if (wrapper && liveLeafId !== undefined && !wrapper.isRunning()) {
      // Another pi process appended to the file of an idle wrapper: a page
      // load (GET ?force=1) would drop the wrapper and show the file instead.
      const diskLatest = readLatestSessionEntryId(wrapper.sessionFile);
      if (diskLatest && !wrapper.inner.sessionManager.getEntry(diskLatest)) liveLeafId = undefined;
    }
    const fork = side ? createSideSession(sourcePath, liveLeafId, sideName) : forkSessionBranch(sourcePath, liveLeafId, sourceTitle);
    cacheSessionPath(fork.sessionId, fork.path);
    invalidateSessionListCache();
    // A wrapper-hosted source bequeaths its detached hosting to the copy (a side chat
    // keeps its own in-process host: it is a scratchpad of the same session).
    if (!side) await inheritForkHosting(id, fork.sessionId);

    // Read after the name was written: the row carries it.
    const info = await readSessionInfo(fork.path);
    if (!info) throw new Error("The forked session could not be read");
    // Only the copy was scanned, so its origin is added here.
    const session: SessionInfo = {
      ...info,
      parentSessionId: id,
      relation: side ? { kind: "side", parentSessionId: id } : { kind: "fork", originSessionId: id },
    };
    return NextResponse.json({ sessionId: fork.sessionId, session } satisfies SessionForkResponse, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof SessionForkError) {
      if (error.code === "not_found") {
        // Deleted behind the cached path (the pi CLI, another window): the
        // list drops it on the next load.
        invalidateSessionPathCache(id);
        invalidateSessionListCache();
        return refusal(404, error.code, error.message);
      }
      if (error.code === "cwd-invalid") return refusal(400, error.code, error.message);
      return refusal(409, error.code, error.message);
    }
    return refusal(500, "failed", errorMessage(error));
  }
}

/**
 * Whole-session fork of an external backend session (`forkSession`): the live
 * handle copies its own store (ACP session/fork), and the child gets a
 * placeholder row — the sidebar's identity for external sessions is a uuid,
 * not the backend's composite id. Requires a live handle because a dormant
 * backend has nothing to ask.
 */
async function forkExternalSession(
  id: string,
  sourcePath: string | undefined,
  opts: { side: boolean; targetCwd: string | undefined },
) {
  if (opts.side) return refusal(409, "side", "A side chat is only available for pi session files");
  if (opts.targetCwd !== undefined) {
    return refusal(409, "cwd", "Fork into another folder is only available for pi session files");
  }
  const wrapped = resolveAnySession(id);
  if (!wrapped?.isAlive()) {
    return refusal(409, "not-running", "The session is not running — open it before forking");
  }
  if ((wrapped as { capabilities?: { forkSession?: boolean } }).capabilities?.forkSession !== true) {
    return refusal(409, "unsupported", "This backend cannot fork sessions");
  }
  const forked = await wrapped.send({ type: "fork_branch" }) as { newSessionId?: string } | null;
  const childExtId = canonicalCompositeId(String(forked?.newSessionId ?? ""));
  if (!childExtId.includes(":")) throw new Error("The backend returned no forked session id");
  const agent = childExtId.slice(0, childExtId.indexOf(":"));
  // The source's row and file: the caller addresses it by its placeholder uuid
  // (a sidebar row) or, once its page canonicalized the id, by the composite id
  // (resolveSessionPath() only knows pi files, so it found no path for that one).
  const sourcePlaceholder = placeholderByUuid(id)
    ?? (COMPOSITE_ID.test(id) ? getPlaceholder(canonicalCompositeId(id)) : undefined);
  const parentPath = sourcePath ?? sourcePlaceholder?.path;
  // Same naming as the pi copy: the source's visible title plus 4 random hex
  // digits; null (no title) leaves the child unnamed, undefined names it after
  // the source id (readForkSourceTitle()'s contract).
  const sourceTitle = parentPath ? await readForkSourceTitle(parentPath) : undefined;
  const parentIsFork = parentPath ? typeof readSessionHeader(parentPath)?.parentSession === "string" : false;
  const name = sourceTitle === null ? undefined : forkSessionName(
    sourceTitle?.trim() || id.slice(0, 12),
    randomBytes(2).toString("hex"),
    parentIsFork,
  );
  const cwd = sourcePlaceholder?.cwd || wrapped.cwd;
  const child = ensurePlaceholder({
    extId: childExtId,
    agent,
    ...(cwd ? { cwd } : {}),
    ...(name ? { name } : {}),
    // The fork marker: header.parentSession makes the list row a `fork` relation,
    // so the child nests under its source and the sidebar draws the branch icon.
    ...(parentPath ? { parentSessionFile: parentPath } : {}),
  });
  if (!child) throw new Error("The forked session could not be recorded");
  cacheSessionPath(child.uuid, child.path);
  invalidateSessionListCache();
  notifySessionCreated(child.uuid, child.cwd, "fork");
  const info = await readSessionInfo(child.path);
  if (!info) throw new Error("The forked session could not be read");
  const parentSessionId = sourcePlaceholder?.uuid ?? id;
  const session: SessionInfo = {
    ...info,
    agent,
    parentSessionId,
    relation: { kind: "fork", originSessionId: parentSessionId },
  };
  return NextResponse.json({ sessionId: child.uuid, session } satisfies SessionForkResponse, { headers: NO_STORE });
}

/**
 * pi's Fork into another folder (`forkSessionIntoCwd()`): the copy keeps the
 * source's name and history, so it needs no name of its own.
 */
async function forkIntoCwd(id: string, sourcePath: string, cwd: string) {
  const fork = forkSessionIntoCwd(sourcePath, cwd);
  cacheSessionPath(fork.sessionId, fork.path);
  invalidateSessionListCache();
  // The copy's folder is a project the file routes may serve, as a new
  // session's is (POST /api/agent/new).
  allowFileRoot(cwd);
  const info = await readSessionInfo(fork.path);
  if (!info) throw new Error("The forked session could not be read");
  const session: SessionInfo = { ...info, parentSessionId: id, relation: { kind: "fork", originSessionId: id } };
  return NextResponse.json({ sessionId: fork.sessionId, session } satisfies SessionForkResponse, { headers: NO_STORE });
}
