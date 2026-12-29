import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync, watch, type Dirent, type Stats } from "fs";
import { open as openFileAsync, readdir } from "fs/promises";
import { basename, dirname, isAbsolute, join, normalize as normalizePath, relative, resolve as resolvePath, sep } from "path";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { piBridgeRegistryPath } from "./pi-agent-dir.ts";
import type { AgentMessage, SessionEntry, SessionHeader, SessionInfo, SessionContext, SourceImageContent } from "./types.ts";
import { normalizeToolCalls } from "./normalize.ts";
import { withoutMessageSignatures } from "./message-signatures.ts";
import { withoutRepeatedToolDetails } from "./tool-result-display.ts";
import { deriveRunOutcome, type SessionLastRun } from "./run-outcome.ts";
import { getBlankExchanges, getThinkingPreview, getTurnAnchors, isBlankUserMessage, isEmptyReply, type TurnAnchorMessage } from "./message-display.ts";
import { projectIdentityKey } from "./project-identity.ts";
import { sessionPathKey } from "./session-path.ts";
import { skillExpansionToCommand } from "./slash-display.ts";
import { sessionReferencesAsMentions } from "./session-reference-block.ts";
import { withBasePath } from "./base-path.ts";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "./tool-result-images.ts";
import { resolveProject, type ProjectInfo } from "./worktree.ts";
import { readSubagentParentSessionId, readSubagentRun, SUBAGENT_META_TYPE, SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE } from "./subagents.ts";
import { readSideRelation } from "./side-session.ts";
import { checkSessionMembership, listSessionsIncremental, scanSessionFileInfo, type ScannedSessionInfo } from "./session-list-scanner.ts";
import { SESSION_ID_PATTERN } from "./session-ui-state-shared.ts";
import { isRecord } from "./is-record.ts";
import { base64DecodedBytes } from "./image-content.ts";

export { getAgentDir };

// Incremental session-list scanning (§5.4 of docs/all-sessions-panel.zh-CN.md)
//
// SessionManager.listAll() re-parses EVERY line of EVERY session file on each
// call (including allMessagesText, which pi-web does not use). For long-running
// installs (thousands of sessions) that is wasteful. Instead we keep a disk
// cache keyed by (mtimeMs, size); unchanged files reuse cached metadata and only
// changed files are re-parsed (stat-only scans are cheap).
// ============================================================================

export interface SessionFileInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  created: Date;
  modified: Date;
  messageCount: number;
  firstMessage: string;
  parentSessionPath?: string;
  /**
   * Outcome of the most recent run (derived from the last assistant message's
   * stopReason/errorMessage, see lib/run-outcome.ts): failed/aborted/interrupted
   * drive list anomaly markers and completion-notice routing. No assistant
   * message = field absent. While the session is running, the UI prioritizes `running`.
   */
  lastRun?: SessionLastRun;
  /**
   * External subagent (pi-subagents ecosystem artifact): spawn-mode subagent
   * sessions land at
   *   <sessions>/<cwdDir>/<parentDirName>/<runUuid>/run-N/session.jsonl
   * The header carries no parentSession marker (the parent/child relation is
   * conveyed via env vars), so it is inferred from the on-disk path.
   * parentId = the last segment of parentDirName (parent session uuid);
   * profile is a best-effort read from the run artifact name.
   */
  externalSubagent?: { profile?: string; parentId: string };
}

interface ListCacheEntry {
  mtimeMs: number;
  size: number;
  /**
   * Byte offset parsed so far (baseline for append-only incremental parsing):
   * the next scan only parses lines appended after it. Missing = the entry has
   * no offset baseline yet (cache written by an older version); once its file
   * changes, a full parse runs and the offset is recorded.
   */
  offset?: number;
  info: SessionFileInfo;
}

interface ListCacheFile {
  version: number;
  updatedAt: string;
  files: Record<string, ListCacheEntry>;
}

const LIST_CACHE_VERSION = 4; // v2: derive adds pi-subagents nested artifact path inference (externalSubagent); entry offset added for backward compat (old caches lack offset → one full parse on change backfills it); v3: added lastRun (session run-outcome derivation; old caches lack the field → one full rescan); v4: externalSubagent now also derives for artifacts whose header carries parentSession (newer pi-subagents) — old caches store rows without the flag → one full rescan
const LIST_CACHE_FILENAME = "session_list_cache.json";

function isMessageWithContent(message: AgentMessage): boolean {
  return typeof message.role === "string" && "content" in message;
}

/** Mirrors the SDK's extractTextContent so firstMessage matches pi exactly. */
function extractTextContent(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Array<{ type?: string; text?: string }>)
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join(" ");
}

/** Mirrors the SDK's getMessageActivityTime (entry-level timestamp semantics). */
function getMessageActivityTime(entry: SessionEntry & { message?: AgentMessage }): number | undefined {
  const message = entry.message;
  if (!message || !isMessageWithContent(message)) return undefined;
  if (message.role !== "user" && message.role !== "assistant") return undefined;
  const msgTimestamp = message.timestamp;
  if (typeof msgTimestamp === "number") return msgTimestamp;
  const t = Date.parse(entry.timestamp);
  return Number.isNaN(t) ? undefined : t;
}

/**
 * Parse one session file into the same fields SessionManager.listAll() derives
 * (id/cwd/name/created/modified/messageCount/firstMessage/parentSessionPath),
 * reusing the SDK's entry parser. null when the file is not a session.
 */
export function deriveSessionFileInfo(filePath: string): SessionFileInfo | null {
  return deriveSessionFileInfoFull(filePath)?.info ?? null;
}

/**
 * Full parse + record the parse end (byte offset, the baseline for subsequent
 * incremental parsing). ⚠ Reads the whole file synchronously and JSON.parses
 * line by line — large sessions (10-20MB) take seconds, so use only for a
 * first parse or an invalidated baseline (truncation, missing offset); routine
 * appends go through deriveSessionFileInfoAppended.
 */
function deriveSessionFileInfoFull(filePath: string): { info: SessionFileInfo; parsedEnd: number } | null {
  const header = readSessionHeader(filePath);
  if (!header) return null;
  let name: string | undefined;
  let messageCount = 0;
  let firstMessage = "";
  let lastActivity: number | undefined;
  let lastAssistant: { stopReason?: string; errorMessage?: string; timestamp?: number } | undefined;
  for (const e of peekSessionManager(filePath).getEntries()) {
    if (e.type === "session_info") {
      name = e.name?.trim() || undefined;
      continue;
    }
    if (e.type !== "message") continue;
    messageCount++;
    const ts = getMessageActivityTime(e as SessionEntry & { message?: AgentMessage });
    if (typeof ts === "number") lastActivity = Math.max(lastActivity ?? 0, ts);
    const msg = (e as { message?: AgentMessage }).message;
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
    if (msg.role === "assistant") {
      // Overwritten each time → ends up as the last assistant message in the session file (including error messages with empty content)
      lastAssistant = {
        stopReason: (msg as { stopReason?: string }).stopReason,
        errorMessage: (msg as { errorMessage?: string }).errorMessage,
        timestamp: typeof ts === "number" ? ts : undefined,
      };
    }
    const text = extractTextContent(msg);
    if (!text) continue;
    if (!firstMessage && msg.role === "user") firstMessage = text;
  }
  const headerTime = Date.parse(header.timestamp);
  const modified = typeof lastActivity === "number" && lastActivity > 0
    ? new Date(lastActivity)
    : !Number.isNaN(headerTime)
      ? new Date(headerTime)
      : statSync(filePath).mtime;
  // pi-subagents artifact adaptation: spawn-mode subagent sessions land at
  //   <sessions>/<cwdDir>/<parentDirName>/<runUuid>/run-N/session.jsonl
  // The on-disk layout identifies the artifact kind on both older artifacts
  // (header without parentSession — the relation rides env vars) and newer
  // ones (header parentSession set): either way the file carries no pi-web
  // subagent relation entries, so the synthesized externalSubagent below is
  // what turns it into a subagent relation instead of a plain fork. The
  // header field stays authoritative for parentSessionPath when present; the
  // path inference only backfills it. Matched on both path separators (the
  // raw fs path keeps native separators on Windows). profile is extracted
  // best-effort from sibling subagent-artifacts/<runUuid>_<profile>_transcript.jsonl.
  let parentSessionPath = header.parentSession;
  let externalSubagent: SessionFileInfo["externalSubagent"];
  const nested = filePath.match(/[/\\]([^/\\]+)[/\\]([^/\\]+)[/\\]run-\d+[/\\]session\.jsonl$/);
  if (nested) {
    const candidate = `${filePath.slice(0, nested.index)}${sep}${nested[1]}.jsonl`;
    if (existsSync(candidate)) {
      parentSessionPath ??= candidate;
      // pi session filenames are <timestamp>_<uuid>; the last segment is the parent session id (still resolvable after the parent file is archived)
      const parentId = nested[1].includes("_") ? nested[1].split("_").pop()! : nested[1];
      let profile: string | undefined;
      try {
        const artsDir = join(dirname(dirname(filePath)), "subagent-artifacts");
        const hit = readdirSync(artsDir).find(
          (f) => f.startsWith(`${nested[2]}_`) && f.endsWith("_transcript.jsonl"),
        );
        if (hit) profile = hit.slice(nested[2].length + 1, -"_transcript.jsonl".length) || undefined;
      } catch {
        // no artifacts dir (cleaned up / older version) — leave profile empty
      }
      externalSubagent = { profile, parentId };
    }
  }
  let parsedEnd: number;
  try {
    parsedEnd = statSync(filePath).size;
  } catch {
    return null; // file vanished mid-parse
  }
  const lastRun = lastAssistant
    ? deriveRunOutcome([{ role: "assistant", ...lastAssistant }], modified.toISOString())
    : undefined;
  return {
    info: {
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name,
      created: new Date(header.timestamp),
      modified,
      messageCount,
      firstMessage: firstMessage || "(no messages)",
      parentSessionPath: parentSessionPath || undefined,
      ...(externalSubagent ? { externalSubagent } : {}),
      ...(lastRun ? { lastRun } : {}),
    },
    parsedEnd,
  };
}

/**
 * Append-only incremental parse: only the bytes appended after prev.offset are
 * parsed, with accumulation semantics mirroring the full parse entry by entry
 * (message count, user/assistant activity timestamps, first user message,
 * session_info renames with last-writer-wins). Returns null = baseline invalid
 * (no offset / truncated rewrite / read failure); the caller falls back to a
 * full parse. IO goes through fs.promises async reads so the event loop is
 * never blocked (server hard rule).
 *
 * The header line is re-read on every increment (bounded single line,
 * negligible cost): the header is mutable metadata and can be rewritten in
 * place — move rewrites cwd as a same-length replacement, leaving size
 * unchanged and bypassing the mtime/size invalidation check. Judging by
 * size>=offset alone would mistake such a rewrite for "zero appends" and keep
 * the stale info.cwd, permanently wedging the cache entry. Baseline identity
 * is verified via header.id; cwd always comes from the header.
 */
async function deriveSessionFileInfoAppended(
  filePath: string,
  prev: ListCacheEntry,
  st: Pick<Stats, "size">,
): Promise<{ info: SessionFileInfo; parsedEnd: number } | null> {
  const start = prev.offset;
  if (typeof start !== "number" || !Number.isFinite(start) || start < 0) return null;
  if (st.size < start) return null; // truncated / rewritten — full re-parse
  const header = readSessionHeader(filePath);
  if (!header?.id || header.id !== prev.info.id) return null; // rewritten with different session — full re-parse
  const liveCwd = header.cwd ?? prev.info.cwd;
  if (st.size === start) return { info: { ...prev.info, cwd: liveCwd }, parsedEnd: start }; // mtime-only change, no appended bytes

  let chunk: string;
  try {
    const fh = await openFileAsync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(st.size - start);
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      chunk = buf.toString("utf8", 0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }

  let name = prev.info.name;
  let messageCount = prev.info.messageCount;
  let firstMessage = prev.info.firstMessage;
  let lastActivityMs = prev.info.modified.getTime();
  // Last assistant message within this appended segment (if none, keep prev's lastRun — derived from the older segment)
  let appendedLastAssistant: { stopReason?: string; errorMessage?: string; timestamp?: number } | undefined;
  // \n is never part of a multi-byte UTF-8 sequence (self-synchronizing encoding), so splitting lines at the string level is safe.
  let end = start;
  let lineStart = 0;
  for (;;) {
    const nl = chunk.indexOf("\n", lineStart);
    const isTail = nl === -1;
    const line = isTail ? chunk.slice(lineStart) : chunk.slice(lineStart, nl);
    // Same semantics as the SDK's parseSessionEntryLine: blank/malformed lines
    // are skipped; a fully parseable trailing line without a newline also counts
    // (the writer's window before appending \n); a torn half line waits for the
    // next round (end does not advance past it).
    const entry = line.trim() ? tryParseEntryLine(line) : null;
    if (entry) {
      if (entry.type === "session_info") {
        name = (entry as { name?: string }).name?.trim() || undefined;
      } else if (entry.type === "message") {
        messageCount++;
        const ts = getMessageActivityTime(entry as SessionEntry & { message?: AgentMessage });
        if (typeof ts === "number" && ts > lastActivityMs) lastActivityMs = ts;
        const msg = (entry as { message?: AgentMessage }).message;
        if (msg?.role === "assistant") {
          appendedLastAssistant = {
            stopReason: (msg as { stopReason?: string }).stopReason,
            errorMessage: (msg as { errorMessage?: string }).errorMessage,
            timestamp: typeof ts === "number" ? ts : undefined,
          };
        }
        if (!firstMessage || firstMessage === "(no messages)") {
          if (msg?.role === "user") {
            const text = extractTextContent(msg);
            if (text) firstMessage = text;
          }
        }
      }
    }
    if (isTail) {
      if (entry) end = start + Buffer.byteLength(chunk, "utf8");
      break;
    }
    end = start + nl + 1;
    lineStart = nl + 1;
  }

  const lastRun = appendedLastAssistant
    ? deriveRunOutcome([{ role: "assistant", ...appendedLastAssistant }], new Date(lastActivityMs).toISOString())
    : prev.info.lastRun;
  return {
    info: {
      ...prev.info,
      cwd: liveCwd, // the header may be rewritten in place by move (same-length replacement bypasses the mtime/size check); header wins
      name,
      messageCount,
      firstMessage,
      modified: new Date(lastActivityMs),
      ...(lastRun ? { lastRun } : {}),
    },
    parsedEnd: end,
  };
}

function tryParseEntryLine(line: string): SessionEntry | null {
  try {
    return JSON.parse(line) as SessionEntry;
  } catch {
    return null;
  }
}

function readListCache(root: string): ListCacheFile | null {
  const p = join(root, LIST_CACHE_FILENAME);
  try {
    let diskMtimeMs: number;
    try {
      diskMtimeMs = statSync(p).mtimeMs;
    } catch {
      memListCache = null;
      return null;
    }
    // In-memory layer: synchronously parsing a 1.5MB+ JSON on every scan is
    // costly (when dev/prod instances share the sessions dir, the other side's
    // writes change the mtime → automatic invalidation and re-read, which is
    // semantically safe).
    if (memListCache?.root === root && memListCache.diskMtimeMs === diskMtimeMs) {
      return memListCache.cache;
    }
    const raw = JSON.parse(readFileSync(p, "utf8")) as ListCacheFile;
    if (raw?.version !== LIST_CACHE_VERSION) return null;
    // JSON round-trip turns Dates into strings — restore them.
    for (const entry of Object.values(raw.files)) {
      entry.info.created = new Date(entry.info.created);
      entry.info.modified = new Date(entry.info.modified);
    }
    memListCache = { root, cache: raw, diskMtimeMs };
    return raw;
  } catch {
    return null;
  }
}

let memListCache: { root: string; cache: ListCacheFile; diskMtimeMs: number } | null = null;

function writeListCache(root: string, cache: ListCacheFile): void {
  try {
    writePrivateFileAtomicSync(join(root, LIST_CACHE_FILENAME), JSON.stringify(cache));
    // Synchronously point the in-memory layer at the version just written (avoids a disk re-read next scan from the mtime change).
    try {
      memListCache = { root, cache, diskMtimeMs: statSync(join(root, LIST_CACHE_FILENAME)).mtimeMs };
    } catch {
      memListCache = null;
    }
  } catch {
    // Non-fatal: the in-memory result is still correct; next scan rebuilds.
  }
}

/**
 * Changed-file parsing: incremental first (append-only segments, KB-scale per
 * pass), falling back to a full parse when the baseline is missing or invalid.
 * Yields the event loop in batches by parsed bytes (setImmediate) — a cold
 * scan of a large store (1500+ files, active sessions 10-20MB) no longer
 * freezes other dev-server requests (server hard rule: no long blocking).
 */
async function parseChangedEntries(
  items: Array<{ path: string; st: Stats; prev: ListCacheEntry | null }>,
): Promise<Array<{ info: SessionFileInfo; mtimeMs: number; size: number; offset?: number }>> {
  const out: Array<{ info: SessionFileInfo; mtimeMs: number; size: number; offset?: number }> = [];
  let parsedBytesSinceYield = 0;
  let filesSinceYield = 0;
  for (const item of items) {
    const appended = item.prev ? await deriveSessionFileInfoAppended(item.path, item.prev, item.st) : null;
    const full = appended ?? deriveSessionFileInfoFull(item.path);
    if (full) {
      out.push({ info: full.info, mtimeMs: item.st.mtimeMs, size: item.st.size, offset: full.parsedEnd });
    }
    // Yield budget: incremental segments count only the bytes actually parsed; full parses count the whole file (one synchronous block).
    parsedBytesSinceYield += appended
      ? Math.max(0, item.st.size - (item.prev?.offset ?? 0))
      : item.st.size;
    if (++filesSinceYield >= 16 || parsedBytesSinceYield >= 1_000_000) {
      filesSinceYield = 0;
      parsedBytesSinceYield = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return out;
}

/**
 * List session files under a sessions root (same layout the SDK scans:
 * <root>/<encoded-cwd>/*.jsonl). Additionally discovers pi-subagents nested
 * run artifacts: <root>/<cwdDir>/<parentDir>/<runUuid>/run-N/session.jsonl
 * (bounded depth + fixed names — no arbitrary recursion).
 */
export function listSessionFiles(root: string): string[] {
  const files: string[] = [];
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => join(root, e.name));
  } catch {
    return files;
  }
  for (const dir of dirs) {
    try {
      for (const f of readdirSync(dir)) {
        if (f.endsWith(".jsonl")) files.push(join(dir, f));
      }
    } catch {
      // unreadable dir — skip
    }
    // pi-subagents nested artifacts: the parent dir name matches the parent
    // session file, and the next two levels are fixed as
    // <runUuid>/run-N/session.jsonl. Only fixed names are probed — no arbitrary recursion.
    try {
      for (const sub of readdirSync(dir, { withFileTypes: true })) {
        if (!sub.isDirectory() && !sub.isSymbolicLink()) continue;
        const subDir = join(dir, sub.name);
        // pi fork subagents (forked in-process, persisted to disk):
        // <parentDir>/forks/<date>_<id>.jsonl, one flat layer with names shaped
        // like top-level sessions (<date>_<uuid>.jsonl); the parent/child
        // relation is derived at parse time from header parentSession (the
        // parent session file path) — here we only scan the files into the list.
        // Orthogonal to the run-N artifact probe above (the forks dir only
        // exists under fork parent dirs).
        try {
          const forksDir = join(subDir, "forks");
          if (statSync(forksDir).isDirectory()) {
            for (const f of readdirSync(forksDir)) {
              if (f.endsWith(".jsonl")) files.push(join(forksDir, f));
            }
          }
        } catch {
          // no forks dir — skip
        }
        let runDirs: Dirent[];
        try {
          runDirs = readdirSync(subDir, { withFileTypes: true }).filter((e) => e.isDirectory());
        } catch {
          continue;
        }
        for (const run of runDirs) {
          const runDir = join(subDir, run.name);
          let ns: Dirent[];
          try {
            ns = readdirSync(runDir, { withFileTypes: true }).filter((e) => e.isDirectory() && /^run-\d+$/.test(e.name));
          } catch {
            continue;
          }
          for (const n of ns) {
            const f = join(runDir, n.name, "session.jsonl");
            try {
              if (statSync(f).isFile()) files.push(f);
            } catch {
              // no session.jsonl here — skip
            }
          }
        }
      }
    } catch {
      // dir unreadable — skip nested probe
    }
  }
  return files;
}

/**
 * Incremental scan: stat-compare against the disk cache, re-parse only changed
 * files, drop entries for deleted files, persist the cache when anything
 * changed. Sorted by modified desc (same as SessionManager.listAll).
 */
export async function scanSessionsFromRoot(root: string): Promise<SessionFileInfo[]> {
  const files = listSessionFiles(root);
  const cache = readListCache(root);
  const knownKeys = new Set<string>();
  const changed: Array<{ path: string; st: Stats; prev: ListCacheEntry | null }> = [];
  const merged: Array<{ info: SessionFileInfo; entry: { mtimeMs: number; size: number; offset?: number } }> = [];

  for (const f of files) {
    const key = sessionPathKey(f);
    knownKeys.add(key);
    let st;
    try {
      st = statSync(f);
    } catch {
      continue;
    }
    const hit = cache?.files[key];
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      merged.push({ info: hit.info, entry: hit });
    } else {
      changed.push({ path: f, st, prev: hit ?? null });
    }
  }

  const fresh = changed.length > 0 ? await parseChangedEntries(changed) : [];
  merged.push(...fresh.map((x) => ({ info: x.info, entry: x })));

  // Rebuild cache: reused entries + freshly parsed ones; drop deleted paths.
  // (Assembled directly from this round's stat/parse results; no second statSync across all files.)
  const stale = cache ? Object.keys(cache.files).filter((k) => !knownKeys.has(k)).length : 0;
  if (changed.length > 0 || stale > 0) {
    const files2: ListCacheFile = { version: LIST_CACHE_VERSION, updatedAt: new Date().toISOString(), files: {} };
    for (const m of merged) {
      files2.files[sessionPathKey(m.info.path)] = { mtimeMs: m.entry.mtimeMs, size: m.entry.size, offset: m.entry.offset, info: m.info };
    }
    writeListCache(root, files2);
  }

  return merged
    // Tie-break on the file mtime, then reverse filename, matching the incremental
    // scanner (and the SDK's newest-mtime-first read order). Without the mtime step
    // the first `?summary=1` paint and the full list disagree when sessions share
    // an activity timestamp, and the sidebar reorders its rows on the second load.
    .sort((a, b) => b.info.modified.getTime() - a.info.modified.getTime()
      || b.entry.mtimeMs - a.entry.mtimeMs
      || basename(b.info.path).localeCompare(basename(a.info.path)))
    .map((m) => m.info);
}

/** Production entry: scan ~/.pi/agent/sessions incrementally. */
type SessionScanFn = () => Promise<SessionFileInfo[]>;
const productionSessionScan: SessionScanFn = () => scanSessionsFromRoot(join(getAgentDir(), "sessions"));
let activeSessionScan: SessionScanFn = productionSessionScan;

/** Test seam: replace the incremental disk scan; returns a restore function. */
export function __stubSessionScanForTests(stub: SessionScanFn | null): () => void {
  const previous = activeSessionScan;
  activeSessionScan = stub ?? productionSessionScan;
  return () => {
    activeSessionScan = previous;
  };
}

const SESSION_HEADER_MAX_BYTES = 64 * 1024;
const SESSION_RELATION_MAX_BYTES = 256 * 1024;
const SESSION_RELATION_MAX_LINES = 2;
const SESSION_RESULT_MAX_BYTES = 256 * 1024;
// Bounded probe for the newest entry id; never reads a whole session file.
const SESSION_TAIL_PROBE_MAX_BYTES = 64 * 1024;

function readBoundedLines(filePath: string, maxBytes: number, maxLines: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let position = 0;
    let newlineCount = 0;
    let reachedEof = false;

    while (position < maxBytes && newlineCount < maxLines) {
      const buffer = Buffer.allocUnsafe(Math.min(4096, maxBytes - position));
      const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) {
        reachedEof = true;
        break;
      }
      position += bytesRead;
      const data = buffer.subarray(0, bytesRead);
      let end = data.length;
      for (let index = 0; index < data.length; index += 1) {
        if (data[index] !== 0x0a) continue;
        newlineCount += 1;
        if (newlineCount === maxLines) {
          end = index + 1;
          break;
        }
      }
      chunks.push(data.subarray(0, end));
    }

    const source = Buffer.concat(chunks).toString("utf8");
    const lines = source.split("\n");
    if (!reachedEof && !source.endsWith("\n")) lines.pop();
    if (lines.at(-1) === "") lines.pop();
    return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  } finally {
    closeSync(fd);
  }
}

function readBoundedTailLines(filePath: string, maxBytes: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const fileSize = fstatSync(fd).size;
    const start = Math.max(0, fileSize - maxBytes);
    const buffer = Buffer.allocUnsafe(fileSize - start);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    if (bytesRead === 0) return [];

    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start > 0) {
      const previousByte = Buffer.allocUnsafe(1);
      readSync(fd, previousByte, 0, 1, start - 1);
      if (previousByte[0] !== 0x0a) lines.shift();
    }
    if (lines.at(-1) === "") lines.pop();
    return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  } finally {
    closeSync(fd);
  }
}

function parseSessionEntries(lines: readonly string[]): SessionEntry[] {
  return lines.flatMap((line) => {
    try {
      const entry = JSON.parse(line) as SessionEntry;
      return [entry];
    } catch {
      return [];
    }
  });
}

/**
 * Entry id carried by one serialized JSONL line, or undefined when the line is
 * the session header, malformed, or a torn trailing write mid-append.
 *
 * The header carries the session id rather than an entry id, and the SDK's entry
 * index excludes it — treating it as an entry would evict a fresh wrapper.
 */
function readEntryId(line: string): string | undefined {
  try {
    const entry = JSON.parse(line) as { type?: unknown; id?: unknown };
    if (entry.type === "session") return undefined;
    return typeof entry.id === "string" && entry.id ? entry.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Newest entry id recorded on disk, read from a bounded tail so large sessions
 * stay cheap. Undefined when the file is absent (a wrapper that has not flushed
 * its first message yet) or unreadable.
 *
 * Used only on ?force=1 session reads (mount / page refresh). An id the
 * in-memory wrapper never saw means another pi process appended to the file.
 */
export function readLatestSessionEntryId(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  let lines: string[];
  try {
    lines = readBoundedTailLines(filePath, SESSION_TAIL_PROBE_MAX_BYTES);
  } catch {
    return undefined;
  }
  // Walk backwards so a torn trailing line falls back to the previous entry.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entryId = readEntryId(lines[index]);
    if (entryId) return entryId;
  }
  return undefined;
}

/**
 * What readSubagentRun() takes from a subagent's tail is its last result or
 * status entry, so only a line holding one of these is parsed: parsing every
 * line of the 256 KB tail was over a third of a cold list's ~400 ms on 1,195
 * subagent files. The type alone, whatever spaces another tool wrote before it.
 */
const SUBAGENT_LIFECYCLE_MARKERS = [SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE].map((type) => JSON.stringify(type));

function readSessionRelationEntries(filePath: string): SessionEntry[] {
  const prefixEntries = parseSessionEntries(
    readBoundedLines(filePath, SESSION_RELATION_MAX_BYTES, SESSION_RELATION_MAX_LINES).slice(1),
  );
  const isSubagent = prefixEntries.some((entry) => (
    entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE
  ));
  if (!isSubagent) return prefixEntries;

  return [
    ...prefixEntries,
    ...parseSessionEntries(readBoundedTailLines(filePath, SESSION_RESULT_MAX_BYTES)
      .filter((line) => SUBAGENT_LIFECYCLE_MARKERS.some((marker) => line.includes(marker)))),
  ];
}
/** Single SessionInfo (used by the P0-A lightweight meta endpoint): goes
 *  through the same incremental scan cache (mtime/size — a cache hit costs zero
 *  disk IO), assembled from exactly the same source as the list (relation /
 *  project info / extension annotations are attached by the outer layer). */
export async function getSessionMeta(id: string): Promise<SessionInfo | null> {
  const scanned: SessionFileInfo[] = await activeSessionScan();
  const s = scanned.find((x) => x.id === id);
  if (!s) return null;
  const pathToId = new Map<string, string>();
  for (const x of scanned) pathToId.set(sessionPathKey(x.path), x.id);
  const [info] = await attachSessionProjectInfo([sessionInfoFromScan(s, pathToId)]);
  return info ?? null;
}

/**
 * A session file's header, and the session it hangs under when it is a subagent's or a side
 * chat's. Reads two lines, not the file: pi-web writes the entry that names the parent right after
 * the header. A subagent's holds its prompt too, so that line is read whole however long it is.
 */
export function readSessionHead(filePath: string): { header: SessionHeader; familyParentId: string | null } | null {
  const [header, ...entries] = parseSessionEntries(
    readBoundedLines(filePath, Number.POSITIVE_INFINITY, SESSION_RELATION_MAX_LINES),
  ) as [SessionHeader | undefined, ...SessionEntry[]];
  if (header?.type !== "session" || typeof header.id !== "string") return null;
  const familyParentId = readSubagentParentSessionId(entries) ?? readSideRelation(entries)?.parentSessionId ?? null;
  return { header, familyParentId };
}

export async function attachSessionProjectInfo(sessions: SessionInfo[]): Promise<SessionInfo[]> {
  // Lazy import: keeps session-reader importable without the git/worktree
  // chain in node tests (same rationale as loadAllSessions above).
  const { resolveProject } = await import("./worktree.ts");
  // A subagent runner transcript (…/run-N/session.jsonl) belongs to the project of
  // the session that launched it: its header cwd is the runner's own workdir (often
  // a worktree), which would file the run under a project the parent's sidebar never
  // groups under. Project resolution inherits the parent session's cwd when it is in
  // the same batch; the row keeps its own cwd for display. Sessions without a
  // resolvable parent resolve by their own cwd, exactly as before.
  const cwdById = new Map(sessions.map((s) => [s.id, s.cwd] as const));
  const effectiveCwds = sessions.map((s) => {
    if (s.parentSessionId && /\/run-\d+\/session\.jsonl$/.test(s.path)) {
      const parent = cwdById.get(s.parentSessionId);
      if (parent) return parent;
    }
    return s.cwd;
  });
  const uniqueCwds = [...new Set(effectiveCwds.filter(Boolean))];
  const projectByCwd = new Map<string, ProjectInfo>();
  // Batched concurrency: on a cold start a wave of dozens of git spawns would queue for seconds on a busy event loop; yield between batches.
  const RESOLVE_BATCH = 8;
  for (let i = 0; i < uniqueCwds.length; i += RESOLVE_BATCH) {
    const batch = uniqueCwds.slice(i, i + RESOLVE_BATCH);
    await Promise.all(batch.map(async (cwd) => {
      projectByCwd.set(cwd, await resolveProject(cwd));
    }));
    if (i + RESOLVE_BATCH < uniqueCwds.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  return sessions.map((session, i) => {
    const project = effectiveCwds[i] ? projectByCwd.get(effectiveCwds[i]) : undefined;
    const projectRoot = project?.projectRoot ?? session.cwd;
    return {
      ...session,
      projectRoot,
      projectKey: projectIdentityKey(projectRoot),
      ...(project?.branch ? { branch: project.branch } : {}),
      ...(project?.isWorktree ? { isWorktree: true } : {}),
    };
  });
}

export function mergeSessionLists(
  persistedSessions: SessionInfo[],
  supplementalSessions: SessionInfo[],
): SessionInfo[] {
  const byId = new Map(supplementalSessions.map((session) => [session.id, session]));
  // A disk scan is authoritative once the JSONL exists. In particular, this
  // replaces a transient registry snapshot without briefly rendering two rows.
  for (const session of persistedSessions) byId.set(session.id, session);
  return [...byId.values()].sort((a, b) => b.modified.localeCompare(a.modified));
}

async function loadAllSessions(): Promise<SessionInfo[]> {
  // Our incremental disk scan (mtime/size cache, only changed files re-parsed)
  // replaces SessionManager.listAll()'s full line-by-line re-parse; the
  // enrichment logic matches upstream.
  const scanned: SessionFileInfo[] = await activeSessionScan();
  const pathToId = new Map<string, string>();
  for (const s of scanned) pathToId.set(sessionPathKey(s.path), s.id);

  const sessions = scanned.map((s) => sessionInfoFromScan(s, pathToId));
  return attachSessionProjectInfo(sessions);
}

/** One scan record → SessionInfo (shared assembly for loadAllSessions / getSessionMeta). */
function sessionInfoFromScan(s: SessionFileInfo, pathToId: Map<string, string>) {
  {
    cacheSessionPath(s.id, s.path);
    const originSessionId = s.parentSessionPath ? pathToId.get(sessionPathKey(s.parentSessionPath)) : undefined;
    let subagent: ReturnType<typeof readSubagentRun> = null;
    let side: ScannedSide | null = null;
    if (s.parentSessionPath) {
      const relationEntries = readSessionRelationEntries(s.path);
      try {
        subagent = readSubagentRun(relationEntries, s.id, s.path)
          ?? synthesizeExternalSubagentRun(s, originSessionId);
      } catch { /* malformed or concurrently removed session */ }
      // Merge note (#1469 side chats): the side relation rides the same relation
      // entries as the subagent one (upstream reads both in resolveScannedSessionRelation).
      if (!side && !subagent) {
        try { side = readSideRelation(relationEntries); } catch { /* malformed */ }
      }
    }
    return {
      path: s.path,
      id: s.id,
      cwd: s.cwd,
      name: s.name,
      created: s.created.toISOString(),
      modified: s.modified.toISOString(),
      messageCount: s.messageCount,
      firstMessage: s.firstMessage || "(no messages)",
      parentSessionId: originSessionId,
      ...(s.lastRun ? { lastRun: s.lastRun } : {}),
      ...(subagent
        ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: subagent.status } }
        : side
          ? { relation: { kind: "side" as const, ...side } }
          : s.parentSessionPath
            ? { relation: { kind: "fork" as const, ...(originSessionId ? { originSessionId } : {}) } }
            : {}),
      transient: false,
    };
  }
}

type ScannedSubagent = NonNullable<ReturnType<typeof readSubagentRun>>;
type ScannedSide = NonNullable<ReturnType<typeof readSideRelation>>;

type ScannedRelation = { subagent: ScannedSubagent | null; side: ScannedSide | null };

/**
 * Synthesize the subagent relation of a pi-subagents run artifact (spawn or
 * workflow child persisted by the detached runner): the file carries no pi-web
 * subagent relation entries, so the on-disk nested layout plus the header
 * parentSession are the parent/child source of truth (see the externalSubagent
 * inference in deriveSessionFileInfoFull). The synthesized run keeps the
 * frontend badge / parent-child tree / Agents panel treating it exactly like a
 * first-class subagent session instead of a plain fork row.
 */
function synthesizeExternalSubagentRun(
  row: Pick<SessionFileInfo, "id" | "path" | "name" | "firstMessage" | "messageCount" | "created" | "externalSubagent">,
  originSessionId: string | undefined,
): ScannedSubagent | null {
  if (!row.externalSubagent) return null;
  return {
    sessionId: row.id,
    sessionPath: row.path,
    parentSessionId: originSessionId ?? row.externalSubagent.parentId,
    parentToolCallId: "",
    profile: row.externalSubagent.profile || "external",
    description: row.name || (row.firstMessage !== "(no messages)" ? row.firstMessage.slice(0, 80) : "external subagent"),
    task: "",
    runInBackground: true,
    // Spawn-mode subagents are frozen once on disk: with real conversation content treat as completed, otherwise interrupted
    status: row.messageCount > 1 ? "completed" as const : "interrupted" as const,
    createdAt: row.created instanceof Date ? row.created.toISOString() : String(row.created),
  };
}

/**
 * A subagent's run or a side chat's parent, read from its file, per scanned
 * row. The scanner hands back the same row object while the file's size and
 * mtime stay the same and a new one once they change, so the row is the cache
 * key: every list rebuild re-read ~140 subagent files synchronously (~36 ms of
 * blocked event loop) though only the session that just ran had changed.
 */
const scannedSubagentRuns = new WeakMap<ScannedSessionInfo, ScannedRelation>();

/**
 * The same, by path, size and mtime, for a row the scanner made anew over an
 * unchanged file: the summary listing's header-only row and the full listing's
 * row after it are two objects, and a cold start read every subagent file twice.
 */
const relationsByPath = new Map<string, ScannedRelation & { size: number; mtimeMs: number }>();

function resolveScannedSessionRelation(
  scanned: ScannedSessionInfo,
  pathToId: Map<string, string>,
): { originSessionId?: string; subagent: ScannedSubagent | null; side: ScannedSide | null } {
  const originSessionId = scanned.parentSessionPath
    ? pathToId.get(sessionPathKey(scanned.parentSessionPath))
    : undefined;
  if (!scanned.parentSessionPath) return { originSessionId, subagent: null, side: null };

  const cached = scannedSubagentRuns.get(scanned);
  if (cached !== undefined) return { originSessionId, ...cached };
  try {
    const { size, mtimeMs } = statSync(scanned.path);
    const known = relationsByPath.get(scanned.path);
    let resolved: ScannedRelation;
    if (known && known.size === size && known.mtimeMs === mtimeMs) {
      resolved = { subagent: known.subagent, side: known.side };
    } else {
      const relationEntries = readSessionRelationEntries(scanned.path);
      const subagent = readSubagentRun(relationEntries, scanned.id, scanned.path)
        ?? synthesizeExternalSubagentRun(scanned, originSessionId);
      resolved = { subagent, side: subagent ? null : readSideRelation(relationEntries) };
      relationsByPath.set(scanned.path, { ...resolved, size, mtimeMs });
    }
    scannedSubagentRuns.set(scanned, resolved);
    return { originSessionId, ...resolved };
  } catch {
    // Malformed or concurrently removed session: read it again next time.
    return { originSessionId, subagent: null, side: null };
  }
}

/** Forget the relations of files a whole listing no longer holds. */
function pruneRelationsByPath(scanned: readonly ScannedSessionInfo[]): void {
  if (relationsByPath.size === 0) return;
  const present = new Set(scanned.map((session) => session.path));
  for (const path of relationsByPath.keys()) {
    if (!present.has(path)) relationsByPath.delete(path);
  }
}

/**
 * The list's first message is for the row title and the subagent filter, never
 * the whole prompt: a pasted document or an expanded skill made one row 300 KB
 * and the list several MB, fetched again by every open tab after each run. A
 * skill expansion goes as the /skill: command its row shows, a quoted session
 * (`#` reference) as `#title` in place of its transcript; any other text is cut
 * to CATALOG_FIRST_MESSAGE_MAX code units, never splitting a surrogate pair.
 */
const CATALOG_FIRST_MESSAGE_MAX = 500;

export function catalogFirstMessage(text: string): string {
  const display = skillExpansionToCommand(text) ?? sessionReferencesAsMentions(text);
  if (display.length <= CATALOG_FIRST_MESSAGE_MAX) return display;
  const last = display.charCodeAt(CATALOG_FIRST_MESSAGE_MAX - 1);
  return display.slice(0, last >= 0xd800 && last <= 0xdbff ? CATALOG_FIRST_MESSAGE_MAX - 1 : CATALOG_FIRST_MESSAGE_MAX);
}

function mapScannedSession(
  scanned: ScannedSessionInfo,
  pathToId: Map<string, string>,
): SessionInfo {
  cacheSessionPath(scanned.id, scanned.path);
  const { originSessionId, subagent, side } = resolveScannedSessionRelation(scanned, pathToId);
  const detailsPending = scanned.detailsPending === true;
  return {
    path: scanned.path,
    id: scanned.id,
    cwd: scanned.cwd,
    name: scanned.name,
    created: scanned.created.toISOString(),
    modified: scanned.modified.toISOString(),
    messageCount: scanned.messageCount,
    // A pending row has no first message yet; the placeholder would read as a
    // real "(no messages)" session until the details arrive.
    firstMessage: detailsPending && !scanned.firstMessage
      ? ""
      : catalogFirstMessage(scanned.firstMessage || "(no messages)"),
    parentSessionId: originSessionId,
    ...(subagent
      ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: subagent.status } }
      : side
        ? { relation: { kind: "side" as const, ...side } }
        : scanned.parentSessionPath
          ? { relation: { kind: "fork" as const, ...(originSessionId ? { originSessionId } : {}) } }
          : {}),
    transient: false,
    ...(detailsPending ? { detailsPending: true } : {}),
  };
}

async function buildSessionList(scanned: ScannedSessionInfo[]): Promise<SessionInfo[]> {
  const pathToId = new Map<string, string>();
  for (const session of scanned) pathToId.set(sessionPathKey(session.path), session.id);
  return attachSessionProjectInfo(scanned.map((session) => mapScannedSession(session, pathToId)));
}

/**
 * One session's catalogue row, read the way listAllSessions() reads it
 * (project info, `modified` as the last message time), so the row a caller
 * shows at once is not moved by the next list refresh. Only the file itself
 * is scanned: a fork's `originSessionId` is the caller's to add.
 */
export async function readSessionInfo(filePath: string): Promise<SessionInfo | null> {
  const scanned = await scanSessionFileInfo(filePath);
  return scanned ? (await buildSessionList([scanned]))[0] ?? null : null;
}

/**
 * Return a cheap catalogue for the first paint. Changed files contribute only
 * header/stat metadata; a normal listAllSessions() call hydrates the exact
 * counts, names, and first messages afterwards.
 */
export async function listSessionSummaries(): Promise<SessionInfo[]> {
  const scanned = await listSessionsIncremental({ deferDetails: true });
  pruneRelationsByPath(scanned);
  return buildSessionList(scanned);
}

export async function listAllSessions(options: { force?: boolean; allowStale?: boolean } = {}): Promise<SessionInfo[]> {
  if (options.force) invalidateSessionListCache();
  ensureSessionWatcher();
  const generation = globalThis.__piSessionListGeneration ?? 0;

  // Return cached result if still fresh (avoids re-scanning session files
  // and re-spawning git processes on every page load). The generation guard is
  // required because invalidateSessionListCache() keeps the previous scan
  // (upstream semantics) — a fresh-TTL hit from a bumped generation would
  // serve a catalogue that no longer contains just-created sessions.
  const cache = globalThis.__piSessionListCache;
  if (cache && cache.generation === generation && Date.now() - cache.ts < sessionListCacheTtlMs) {
    return cache.data;
  }

  // Callers that only need session metadata — mapping search hits onto sidebar
  // rows, for example — can take the previous scan and let the rebuild happen in
  // the background. A rebuild costs hundreds of milliseconds because it re-reads
  // every forked and subagent session, and it is triggered by ordinary agent
  // activity rather than by anything the caller did.
  if (options.allowStale && cache) {
    void listAllSessions().catch(() => undefined);
    return cache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation.
  if (globalThis.__piSessionListPromise && globalThis.__piSessionListPromiseGeneration === generation) {
    return globalThis.__piSessionListPromise;
  }

  const loadPromise = loadAllSessions().then((data) => {
    // If a mutation invalidated this scan, make this caller join (or start) a
    // scan for the current generation. Returning the stale result here made a
    // refresh race indistinguishable from a successful refresh.
    if ((globalThis.__piSessionListGeneration ?? 0) !== generation) {
      return listAllSessions();
    }
    globalThis.__piSessionListCache = { data, ts: Date.now(), generation };
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
    }
  });

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  return trackedPromise;
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number; generation: number } | undefined;
  var __piSessionWatcher: { close(): void } | null | undefined;
  var __piSessionWatcherInit: boolean | undefined;
  var __piSessionWatchDebounce: ReturnType<typeof setTimeout> | undefined;
}

// P1 (session-list server triage/watch plan doc): cache invalidation switched
// to watch-event driven. The TTL is only a fallback — when no watch is
// established / the inotify queue overflows / FSEvents drops events, a forced
// rescan happens after at most 10min; if the watch cannot be established
// (unsupported platform / permissions), degrade to a 60s TTL.
const SESSION_LIST_CACHE_TTL_FALLBACK_MS = 10 * 60_000;
const SESSION_LIST_CACHE_TTL_DEGRADED_MS = 60_000;
let sessionListCacheTtlMs = SESSION_LIST_CACHE_TTL_DEGRADED_MS;

/**
 * Lazily starts the sessions-dir watcher (established on the first
 * listAllSessions, lives for the whole process). Event → 300ms debounce →
 * invalidateSessionListCache(). eventType is not distinguished: Linux
 * rename/change, Windows case-insensitivity, macOS FSEvents batch delays — all
 * treated as "possibly changed" and invalidated; the debounce absorbs the
 * event storms of active-session streaming appends and editor atomic writes
 * (temp file → rename). The watch is only an invalidation signal; rescans stay
 * incremental (mtime/size fingerprints).
 *
 * Before pi's first write the sessions folder does not exist, and a watch on it
 * cannot be opened. The agent folder above it can be watched instead: creating
 * the sessions folder is then the event that moves the watch down to it.
 */
function ensureSessionWatcher(): void {
  if (globalThis.__piSessionWatcher) {
    // HMR module reload: the watcher survived in globalThis, so just reset the
    // TTL tier to the fallback tier (module-level let resets to the degraded
    // tier on reload; it must not stay at 60s).
    sessionListCacheTtlMs = SESSION_LIST_CACHE_TTL_FALLBACK_MS;
    return;
  }
  if (globalThis.__piSessionWatcherInit) return; // failed to establish once → TTL stays on the degraded tier permanently
  // Under the Node test runner the watch has no value (no long-lived cache to keep
  // fresh) and it keeps the process alive: on Linux `fs.watch(recursive)` is emulated
  // with ONE FSWatcher per subdirectory, and unref() on the wrapper does not reach
  // them — `node --test` then never exits (observed: 368 handles for a 368-dir tree).
  // Test processes skip the watch unless a test opts in (PI_SESSION_WATCH=1) and closes
  // it in `after()`: the recursive watch keeps the runner from exiting (see below).
  if (process.env.NODE_TEST_CONTEXT && process.env.PI_SESSION_WATCH !== "1") return;
  globalThis.__piSessionWatcherInit = true;
  startSessionWatcher();
}

function scheduleSessionListInvalidation(): void {
  if (globalThis.__piSessionWatchDebounce) clearTimeout(globalThis.__piSessionWatchDebounce);
  const t = setTimeout(() => {
    globalThis.__piSessionWatchDebounce = undefined;
    invalidateSessionListCache();
  }, 300);
  t.unref?.(); // keep the debounce from holding the process open (prod is kept alive by the HTTP server)
  globalThis.__piSessionWatchDebounce = t;
}

function startSessionWatcher(): void {
  const dir = defaultSessionsDir();
  const hasDir = existsSync(dir);
  const target = hasDir ? dir : dirname(dir);
  let watcher: ReturnType<typeof watch>;
  try {
    watcher = watch(target, { recursive: hasDir }, () => {
      // A missing sessions folder is watched through its parent; once it
      // appears, watch it directly so later writes inside it reach the watch.
      if (!hasDir) startSessionWatcher();
      scheduleSessionListInvalidation();
    });
  } catch {
    // unsupported platform / insufficient permissions → stay on the degraded tier,
    // keeping any ancestor watch that is already running.
    if (!globalThis.__piSessionWatcher) sessionListCacheTtlMs = SESSION_LIST_CACHE_TTL_DEGRADED_MS;
    return;
  }
  watcher.on("error", () => { /* watch dying just means falling back to the fallback TTL, not a crash */ });
  watcher.unref?.(); // keep the watcher from holding the process open (tests / one-off scripts); prod stays alive via the HTTP server handle
  // A retry that lands back on the same ancestor replaces one watch with an
  // equivalent one; closing first keeps a single watcher per target.
  globalThis.__piSessionWatcher?.close();
  globalThis.__piSessionWatcher = watcher;
  sessionListCacheTtlMs = SESSION_LIST_CACHE_TTL_FALLBACK_MS;
}

/**
 * Close the sessions-dir watcher (tests, or a caller that wants the watch gone).
 * unref() is not enough on Linux: `fs.watch(recursive)` is emulated with one FSWatcher
 * per subdirectory and only close() releases them, so a process that created the watch
 * otherwise cannot exit.
 */
export function closeSessionWatcher(): void {
  const watcher = globalThis.__piSessionWatcher;
  globalThis.__piSessionWatcher = undefined;
  globalThis.__piSessionWatcherInit = undefined;
  if (globalThis.__piSessionWatchDebounce) {
    clearTimeout(globalThis.__piSessionWatchDebounce);
    globalThis.__piSessionWatchDebounce = undefined;
  }
  try { watcher?.close(); } catch { /* already closed */ }
}

function defaultSessionsDir(): string {
  return join(getAgentDir(), "sessions");
}

function resolvePathWithinDefaultSessions(
  filePath: string,
  sessionsDir = resolvePath(defaultSessionsDir()),
): string | null {
  const candidatePath = resolvePath(filePath);
  const relativePath = relative(sessionsDir, candidatePath);
  return relativePath !== ""
    && relativePath !== ".."
    && !relativePath.startsWith(`..${sep}`)
    && !isAbsolute(relativePath)
    ? candidatePath
    : null;
}

/**
 * Locate a session JSONL by id across every project bucket under the sessions
 * root (the bucket name is a directory-encoding detail, not part of the id).
 * Bounded: only files whose name carries the id are opened, and their header is
 * authoritative. Returns null when nothing matches or when two buckets hold the
 * same id (callers then fall back to the full catalogue semantics).
 *
 * Exported for spawn-time resolution: a provider that resumes a pi JSONL should
 * be handed the file instead of guessing a directory from cwd.
 */
export async function findSessionPathById(sessionId: string): Promise<string | null> {
  // The filename is only a candidate hint; the bounded header check remains
  // authoritative so future layouts and malformed files use the full fallback.
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;

  let projectDirs: Dirent[];
  const sessionsDir = resolvePath(defaultSessionsDir());
  try {
    projectDirs = await readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const suffix = `_${sessionId}.jsonl`;
  let match: string | undefined;
  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory() && !projectDir.isSymbolicLink()) continue;
    const projectPath = resolvePathWithinDefaultSessions(
      join(sessionsDir, projectDir.name),
      sessionsDir,
    );
    if (!projectPath) continue;

    let files: string[];
    try {
      files = await readdir(projectPath);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith(suffix)) continue;
      const candidate = resolvePathWithinDefaultSessions(
        join(projectPath, file),
        sessionsDir,
      );
      if (!candidate) continue;
      try {
        if (readSessionHeader(candidate)?.id !== sessionId) continue;
      } catch {
        continue;
      }
      // Do not choose between duplicate candidates; retain the existing
      // catalogue fallback for its current resolution semantics.
      if (match && match !== candidate) return null;
      match = candidate;
    }
  }

  return match ?? null;
}

function findSessionIdByPath(filePath: string): string | undefined {
  if (!filePath.endsWith(".jsonl")) return undefined;
  const candidate = resolvePathWithinDefaultSessions(filePath);
  if (!candidate) return undefined;
  try {
    const sessionId = readSessionHeader(candidate)?.id;
    if (!sessionId) return undefined;
    cacheSessionPath(sessionId, candidate);
    return sessionId;
  } catch {
    return undefined;
  }
}

export function invalidateSessionListCache(): void {
  globalThis.__piSessionListGeneration = (globalThis.__piSessionListGeneration ?? 0) + 1;
  // The previous scan is kept, not discarded: it is no longer fresh, but it is
  // still a complete catalogue apart from sessions created moments ago. Callers
  // that pass `allowStale` read it instead of paying for a rebuild.
}

export function getSessionListVersion(): number {
  // Session files another process (the pi CLI) creates or deletes bump no
  // version. Every poll of the version may start a filename check instead.
  void checkSessionMembership(defaultSessionsDir(), invalidateSessionListCache);
  return globalThis.__piSessionListGeneration ?? 0;
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  return globalThis.__piPathToSessionIdCache;
}

// ---------------------------------------------------------------------------
// Read-only SessionManager cache.
//
// Opening a large session (SessionManager.open -> full JSONL parse + index
// build) costs 150ms for a small session and ~1.1s for an 82MB one. Detail/
// context/pagination routes re-open the same file on every request whenever no
// live runtime wrapper exists, so a fingerprint-validated cache turns repeat
// opens into ~1ms map hits.
//
// Budget: a count cap alone is not enough. Parsed entries retain 1.1 to
// 1.5 times the file's size in heap (measured: 94MB for 82MB, 22MB for 15MB),
// so twelve large sessions would pin over 1GB. Entries are therefore also capped by the
// summed on-disk size of the cached files, and a single session larger than
// SM_CACHE_LIMITS.maxFileBytes is served fresh instead of being cached — one
// oversize session must not evict every useful entry. What nobody read for
// SM_CACHE_LIMITS.idleMs is dropped too: a glance at a few long sessions held
// up to ~370MB until the server stopped, and slowed every full GC.
//
// Safety: cached managers are READ-ONLY views. Any write path must go through
// a live wrapper or SessionManager.open directly — call openSessionManager
// with { mutable: true } (bypasses the cache) for those. The fingerprint
// (size + mtimeMs + inode) invalidates on external appends (TUI writes) and
// replacements, and invalidateSessionManagerCache(filePath) is called on
// delete/rename.
//
// A session's start takes the manager a read just parsed (takeSessionManager()),
// a file over maxFileBytes included, which waits for it in a one-slot handoff.
// ---------------------------------------------------------------------------

interface SmCacheEntry {
  sm: unknown;
  fingerprint: string;
  /** On-disk size, the proxy for this entry's retained heap. */
  bytes: number;
  usedAt: number;
}

declare global {
  var __piSmCache: Map<string, SmCacheEntry> | undefined;
  var __piSmCacheTimer: ReturnType<typeof setTimeout> | undefined;
  var __piSmHandoff: (Omit<SmCacheEntry, "usedAt"> & { pathKey: string; timer: ReturnType<typeof setTimeout> }) | undefined;
}

/** How long an oversize read keeps its manager for the start that usually follows it. */
const SM_HANDOFF_MS = 10_000;

/**
 * Cache budget. Exported so tests can shrink it to values they can actually
 * produce on disk; production never reassigns these.
 */
export const SM_CACHE_LIMITS = {
  /** Most sessions held at once. */
  maxEntries: 12,
  /** Summed on-disk size of cached sessions. */
  maxTotalBytes: 256 * 1024 * 1024,
  /** A session larger than this is never cached — it would evict everything else. */
  maxFileBytes: 64 * 1024 * 1024,
  /** An entry nobody read for this long is dropped. */
  idleMs: 10 * 60_000,
};

function getSmCache(): Map<string, SmCacheEntry> {
  if (!globalThis.__piSmCache) globalThis.__piSmCache = new Map();
  return globalThis.__piSmCache;
}

function sessionFileStats(filePath: string): { fingerprint: string; bytes: number } | null {
  try {
    const stats = statSync(filePath);
    return { fingerprint: `${stats.size}:${stats.mtimeMs}:${stats.ino}`, bytes: stats.size };
  } catch {
    return null;
  }
}

/** Drops what nobody read for SM_CACHE_LIMITS.idleMs, and looks again while anything is held. */
function scheduleSmCacheExpiry(cache: Map<string, SmCacheEntry>): void {
  if (globalThis.__piSmCacheTimer !== undefined) return;
  // Least recently used first (see the touch in openSessionManager()).
  const oldest = cache.values().next().value;
  if (!oldest) return;
  globalThis.__piSmCacheTimer = setTimeout(() => {
    globalThis.__piSmCacheTimer = undefined;
    for (const [pathKey, entry] of cache) {
      if (Date.now() - entry.usedAt < SM_CACHE_LIMITS.idleMs) break;
      cache.delete(pathKey);
    }
    scheduleSmCacheExpiry(cache);
  }, Math.max(1, oldest.usedAt + SM_CACHE_LIMITS.idleMs - Date.now()));
  globalThis.__piSmCacheTimer.unref?.();
}

/** Evict least-recently-used entries until both the count and byte caps hold. */
function evictSmCache(cache: Map<string, SmCacheEntry>): void {
  let total = 0;
  for (const entry of cache.values()) total += entry.bytes;
  while (cache.size > SM_CACHE_LIMITS.maxEntries || total > SM_CACHE_LIMITS.maxTotalBytes) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    total -= cache.get(oldestKey)?.bytes ?? 0;
    cache.delete(oldestKey);
  }
}

function clearSmHandoff(pathKey?: string): void {
  const handoff = globalThis.__piSmHandoff;
  if (!handoff || (pathKey !== undefined && handoff.pathKey !== pathKey)) return;
  clearTimeout(handoff.timer);
  globalThis.__piSmHandoff = undefined;
}

/** Holds one oversize manager briefly: the page's read of a session comes just before its start. */
function stashSmHandoff(pathKey: string, sm: SessionManager, stats: { fingerprint: string; bytes: number }): void {
  clearSmHandoff();
  const timer = setTimeout(() => clearSmHandoff(pathKey), SM_HANDOFF_MS);
  timer.unref?.();
  globalThis.__piSmHandoff = { pathKey, sm, ...stats, timer };
}

export function invalidateSessionManagerCache(filePath?: string): void {
  const cache = getSmCache();
  if (filePath === undefined) {
    cache.clear();
    clearSmHandoff();
    return;
  }
  const pathKey = sessionPathKey(filePath);
  cache.delete(pathKey);
  clearSmHandoff(pathKey);
}

/**
 * The manager a read parsed, for the session's start to write through instead of parsing the
 * file again: only while the file is unchanged since that parse, and for the same path, since
 * `SessionManager.open(path, undefined)` is how both open it. It leaves the cache whether taken
 * or not, as the wrapper appends to it. Handing it over is safe because every reader takes what
 * it needs synchronously (`getEntries()` copies) and keeps no manager across an await.
 */
export function takeSessionManager(filePath: string): SessionManager | undefined {
  const pathKey = sessionPathKey(filePath);
  const cache = getSmCache();
  const cached = cache.get(pathKey);
  cache.delete(pathKey);
  const handoff = globalThis.__piSmHandoff?.pathKey === pathKey ? globalThis.__piSmHandoff : undefined;
  clearSmHandoff(pathKey);
  const stats = sessionFileStats(filePath);
  const resolved = resolvePath(filePath);
  for (const candidate of [cached, handoff]) {
    const sm = candidate?.sm as SessionManager | undefined;
    if (sm && candidate?.fingerprint === stats?.fingerprint && sm.getSessionFile() === resolved) return sm;
  }
  return undefined;
}

/**
 * Open a session file, reusing a cached read-only SessionManager when the
 * on-disk fingerprint is unchanged. Pass { mutable: true } when the caller
 * intends to append/branch/rewrite — that path always opens fresh.
 */
export function openSessionManager(
  filePath: string,
  options: { mutable?: boolean } = {},
): SessionManager {
  if (options.mutable) return SessionManager.open(filePath, undefined);

  const cache = getSmCache();
  const pathKey = sessionPathKey(filePath);
  const stats = sessionFileStats(filePath);
  if (stats === null) {
    cache.delete(pathKey);
    return SessionManager.open(filePath, undefined);
  }

  const cached = cache.get(pathKey);
  if (cached && cached.fingerprint === stats.fingerprint) {
    // LRU touch.
    cache.delete(pathKey);
    cached.usedAt = Date.now();
    cache.set(pathKey, cached);
    return cached.sm as SessionManager;
  }

  const sm = SessionManager.open(filePath, undefined);
  if (stats.bytes > SM_CACHE_LIMITS.maxFileBytes) {
    // Too large to hold: drop any stale entry for this path and serve fresh.
    cache.delete(pathKey);
    stashSmHandoff(pathKey, sm, stats);
    return sm;
  }
  cache.set(pathKey, { sm, fingerprint: stats.fingerprint, bytes: stats.bytes, usedAt: Date.now() });
  evictSmCache(cache);
  scheduleSmCacheExpiry(cache);
  return sm;
}

/** The read cache's fingerprint of a session file (size, mtime, inode); null when it is gone. */
export function sessionFileFingerprint(filePath: string): string | null {
  return sessionFileStats(filePath)?.fingerprint ?? null;
}

/**
 * A read that leaves the cache as it was: its manager when current, else a parse nobody keeps.
 * For a poll over many settled sessions, which would otherwise evict every session being read.
 */
export function peekSessionManager(filePath: string): SessionManager {
  const cached = getSmCache().get(sessionPathKey(filePath));
  return cached && cached.fingerprint === sessionFileFingerprint(filePath)
    ? cached.sm as SessionManager
    : SessionManager.open(filePath, undefined);
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  const cached = getPathCache().get(sessionId);
  // A cached path can outlive the file: a migration or a manual move relocated it on
  // disk while this process kept the old string. Returning it makes callers resume a
  // path that no longer exists — pi then recreates the session there, headerless, next
  // to the real history (2026-11-29: a migrated session grew a second file this way).
  if (cached && existsSync(cached)) return cached;
  if (cached) invalidateSessionPathCache(sessionId);

  const targetedPath = await findSessionPathById(sessionId);
  if (targetedPath) {
    cacheSessionPath(sessionId, targetedPath);
    return getPathCache().get(sessionId) ?? null;
  }

  // Unknown layouts, malformed candidates, and duplicate IDs retain the
  // existing authoritative catalogue scan instead of negative-caching a miss.
  await listAllSessions();
  return getPathCache().get(sessionId) ?? null;
}

/**
 * Bounded header lookup by id (project-bucket scan, NO catalogue fallback): reads the
 * session header of the matching file, or null. Purpose-built for callers that only
 * want a session's metadata (e.g. its workspace cwd) and must not pay the full
 * catalogue scan / incremental watcher startup for ids that have no local file
 * (external-backend sessions).
 */
export async function findSessionHeaderById(sessionId: string): Promise<SessionHeader | null> {
  const path = await findSessionPathById(sessionId);
  return path ? readSessionHeader(path) : null;
}

/**
 * For empty sessions (file lazily not yet written), look up the TUI bridge
 * registry by id and return the registry key (= sessionFile path). Attach
 * detection prioritizes the socket (bridge-registry.json); the file is only
 * for history replay. A live bridge is enough to attach — no need to wait for
 * the file to appear on disk.
 */
export async function findBridgeSessionFileById(sessionId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
  const registryPath = piBridgeRegistryPath();
  try {
    const raw = readFileSync(registryPath, "utf8");
    const reg = JSON.parse(raw) as Record<string, unknown>;
    const suffix = `_${sessionId}.jsonl`;
    for (const key of Object.keys(reg)) {
      if (key.endsWith(suffix)) return key;
    }
  } catch {
    // no registry / parse failure → no bridge
  }
  return null;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) return cached;

  const targetedId = findSessionIdByPath(filePath);
  if (targetedId) return targetedId;

  await listAllSessions();
  return getPathToIdCache().get(pathKey);
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

export function readSessionHeader(filePath: string): SessionHeader | null {
  const firstLine = readBoundedLines(filePath, SESSION_HEADER_MAX_BYTES, 1)[0]?.trimEnd();
  if (!firstLine) return null;
  try {
    const header = JSON.parse(firstLine) as SessionHeader;
    return header.type === "session" ? header : null;
  } catch {
    return null;
  }
}

/**
 * Async twin of {@link readSessionHeader} (same bounded 64KB first line, no blocking read).
 * Hot paths that only need the header identity — e.g. validating a path a live wrapper
 * reported — must not stall the event loop while a sessions store is being scanned.
 */
export async function readSessionHeaderAsync(filePath: string): Promise<SessionHeader | null> {
  let handle;
  try {
    handle = await openFileAsync(filePath, "r");
    const buffer = Buffer.allocUnsafe(SESSION_HEADER_MAX_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0]?.trimEnd();
    if (!firstLine) return null;
    const header = JSON.parse(firstLine) as SessionHeader;
    return header.type === "session" ? header : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Responses to a full `get_entries`/`get_messages` RPC travel as ONE JSONL line sized
 *  like the whole session. Past this size the line is doomed before it is sent: the
 *  wrapper tears the client down at 8MB (CLIENT_BUFFER_LIMIT) and the wire line reader
 *  marks the handle dead at 10MB (DEFAULT_MAX_LINE_BYTES) — the handle dies, the UI
 *  shows zero history, and the reattach cycle surfaces as spurious BridgeOccupiedError
 *  noise (2026-11-22 blank-history incident, 10MB/82MB sessions). Above this threshold
 *  routes must serve history from the paged disk read instead of the handle dump. */
export const RPC_HISTORY_DUMP_MAX_BYTES = 6 * 1024 * 1024;

/** True when `filePath` is a real local pi session large enough that its history must
 *  come from the paged disk read rather than an agent RPC full dump. External anchors
 *  (placeholder headers carrying an extId) are excluded — they must keep handle routing
 *  even when big, since the local file is not the real history for them. */
export function preferDiskHistory(filePath: string): boolean {
  try {
    if (statSync(filePath).size < RPC_HISTORY_DUMP_MAX_BYTES) return false;
    const header = readSessionHeader(filePath);
    if (!header?.id) return false;
    const loose = header as SessionHeader & { extId?: string };
    return !loose.extId;
  } catch {
    return false;
  }
}

export function getSessionEntries(filePath: string): SessionEntry[] {
  const entries = openSessionManager(filePath).getEntries();
  return entries;
}

const SESSION_ENTRY_SCAN_CHUNK_BYTES = 1024 * 1024;

/**
 * One entry of a session file by id, for routes that answer from a single entry (a deferred
 * thinking block or tool-result image).
 *
 * A file the read-only cache can hold goes through it, as every other read does. A larger one
 * is never cached, so opening it again for each lazy image re-parsed the whole file into the heap
 * (#1812); it is scanned line by line instead and only a line that contains the id as a JSON
 * string is parsed. A legacy file (header version below pi's current one) still goes through
 * `SessionManager`, whose migration gives entries their ids and rewrites the file.
 */
export async function readSessionEntry(filePath: string, entryId: string): Promise<SessionEntry | undefined> {
  if (!entryId) return undefined;
  const stats = sessionFileStats(filePath);
  if (stats === null || stats.bytes <= SM_CACHE_LIMITS.maxFileBytes) {
    return openSessionManager(filePath).getEntry(entryId) as SessionEntry | undefined;
  }
  const header = readSessionHeader(filePath);
  if (!header || (header.version ?? 1) < CURRENT_SESSION_VERSION) {
    return openSessionManager(filePath).getEntry(entryId) as SessionEntry | undefined;
  }
  return scanSessionEntry(filePath, entryId);
}

async function scanSessionEntry(filePath: string, entryId: string): Promise<SessionEntry | undefined> {
  // pi writes each entry with JSON.stringify, so its id appears as exactly this literal. Other
  // lines may hold it too (a child's parentId, a label's targetId, text): the parse decides.
  const needle = Buffer.from(JSON.stringify(entryId));
  const handle = await openFileAsync(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(SESSION_ENTRY_SCAN_CHUNK_BYTES);
    // Copies of the current line's earlier pieces when it spans reads (the next read reuses `chunk`).
    let pending: Buffer[] = [];
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      const data = chunk.subarray(0, bytesRead);
      let lineStart = 0;
      for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, lineStart)) {
        const entry = matchSessionEntryLine(pending, data.subarray(lineStart, newline), needle, entryId);
        if (entry) return entry;
        pending = [];
        lineStart = newline + 1;
      }
      if (lineStart < data.length) pending.push(Buffer.from(data.subarray(lineStart)));
    }
    return matchSessionEntryLine(pending, Buffer.alloc(0), needle, entryId);
  } finally {
    await handle.close();
  }
}

function matchSessionEntryLine(
  pending: readonly Buffer[],
  rest: Buffer,
  needle: Buffer,
  entryId: string,
): SessionEntry | undefined {
  const line = pending.length === 0 ? rest : Buffer.concat([...pending, rest]);
  if (line.indexOf(needle) === -1) return undefined;
  try {
    // Malformed lines are skipped, as pi's loader skips them.
    const entry: unknown = JSON.parse(line.toString("utf8"));
    return isRecord(entry) && entry.type !== "session" && entry.id === entryId
      ? entry as unknown as SessionEntry
      : undefined;
  } catch {
    return undefined;
  }
}

export function getLatestModelChange(entries: readonly SessionEntry[]): SessionContext["model"] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "model_change") {
      return { provider: entry.provider, modelId: entry.modelId };
    }
  }
  return null;
}

/** An entry by id: a live `SessionManager`'s `getEntry()`, which needs no index of every entry. */
export type EntryLookup = (id: string) => SessionEntry | undefined;

function entryLookup(entries: readonly SessionEntry[], getEntry: EntryLookup | undefined): EntryLookup {
  if (getEntry) return getEntry;
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) byId.set(e.id, e);
  return (id) => byId.get(id);
}

/** The nearest of each on the path from the root down to an entry. */
interface BranchSettings {
  thinkingLevel?: string;
  modelChange?: NonNullable<SessionContext["model"]>;
  responseModel?: NonNullable<SessionContext["model"]>;
  /** The nearest assistant stamp sits below the nearest model_change (closer to the leaf). */
  stampCloser?: boolean;
  /** A user message lies strictly between that stamp and that model_change. */
  userBetween?: boolean;
  /** A user message has been seen since the nearest model_change. */
  userSinceMc?: boolean;
}

// Keyed by the entry object, which pi never changes: a reloaded file gets new ones.
const settingsAtEntry = new WeakMap<SessionEntry, BranchSettings>();

/** One entry's contribution on top of what was found above it (closer to the root). */
function applySettingsEntry(entry: SessionEntry, above: BranchSettings): BranchSettings {
  const out: BranchSettings = { ...above };
  if (entry.type === "thinking_level_change") out.thinkingLevel = entry.thinkingLevel;
  if (entry.type === "model_change") {
    out.modelChange = { provider: entry.provider, modelId: entry.modelId };
    out.stampCloser = false;
    out.userBetween = false;
    out.userSinceMc = false;
  } else if (entry.type === "message" && entry.message.role === "assistant") {
    const message = entry.message as { provider?: unknown; model?: unknown };
    const provider = message.provider;
    const model = message.model;
    if (typeof provider === "string" && typeof model === "string") {
      out.responseModel = { provider, modelId: model };
      out.stampCloser = Boolean(above.modelChange);
      out.userBetween = Boolean(above.modelChange) && Boolean(above.userSinceMc);
    }
  } else if (entry.type === "message" && entry.message.role === "user") {
    if (above.modelChange) out.userSinceMc = true;
  }
  return out;
}

/**
 * The settings on the branch down to `leaf`, from the leaf up: it stops at an
 * entry read before (the previous read's leaf, a few entries up while a run
 * appends). The model change is usually the session's first entry, so a walk
 * without that would cover the whole branch on every read.
 */
function branchSettings(leaf: SessionEntry, getEntry: EntryLookup): BranchSettings {
  const cached = settingsAtEntry.get(leaf);
  if (cached) return cached;
  const path: SessionEntry[] = [];
  let above: BranchSettings = {};
  for (let current: SessionEntry | undefined = leaf; current; current = current.parentId ? getEntry(current.parentId) : undefined) {
    const known = settingsAtEntry.get(current);
    if (known) {
      above = known;
      break;
    }
    path.push(current);
  }
  // Top-down: the cached ancestor (or the root) is the base every entry adds to.
  for (let i = path.length - 1; i >= 0; i--) {
    above = applySettingsEntry(path[i], above);
    settingsAtEntry.set(path[i], above);
  }
  return above;
}

export function getSessionSettings(
  entries: readonly SessionEntry[],
  leafId?: string | null,
  getEntry?: EntryLookup,
): Pick<SessionContext, "thinkingLevel" | "model"> {
  if (leafId === null) return { thinkingLevel: "off", model: null };
  const byId = entryLookup(entries, getEntry);
  const leaf = leafId === undefined ? entries[entries.length - 1] : byId(leafId);
  if (!leaf) return { thinkingLevel: "off", model: null };
  const found = branchSettings(leaf, byId);
  // Fork semantics: model_change wins over a closer assistant stamp, except a
  // stamp on a new branch — a user message in between and a different model —
  // where the stamp names the model actually run (see the branch-correction
  // note in the fork history). With the same model both choices agree.
  if (
    found.modelChange && found.responseModel && found.stampCloser && found.userBetween
    && (found.responseModel.provider !== found.modelChange.provider || found.responseModel.modelId !== found.modelChange.modelId)
  ) {
    return { thinkingLevel: found.thinkingLevel ?? "off", model: found.responseModel };
  }
  return { thinkingLevel: found.thinkingLevel ?? "off", model: found.modelChange ?? found.responseModel ?? null };
}


export interface BuildSessionContextOptions {
  deferThinking?: boolean;
  deferToolResultImages?: boolean;
  deferUploads?: boolean;
  tail?: number;
  excludeLeaf?: boolean;
  /** An older entry on the branch the page must reach (a search hit): `tail` counts from it. */
  through?: string;
  /** Session id used to build lazy URLs for historical images. */
  sessionId?: string;
  /** The live manager's `getEntry()`: the page walks only its own part of the branch. */
  getEntry?: EntryLookup;
}

export function buildSessionContext(
  entries: readonly SessionEntry[],
  leafId?: string | null,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const { tail, excludeLeaf, through } = options;
  // History pages retain the original branch order, including compacted messages.
  // SDK context filtering can drop a page's messages when firstKeptEntryId is outside it.
  const getEntry = entryLookup(entries, options.getEntry);
  const sliced = leafId === null ? [] : sliceActiveBranch(
    entries, leafId ?? null, tail && tail > 0 ? tail : entries.length, excludeLeaf, through, getEntry,
  );
  const hasMore = Boolean(tail && tail > 0 && sliced[0]?.parentId);
  const turnsBefore = hasMore ? countTurnsBefore(sliced, getEntry) : 0;

  // Convert messages and their IDs together to keep fork/navigation targets aligned.
  const converted: { message: AgentMessage; entryId: string }[] = [];
  for (const entry of sliced) {
    const message = entryToUiMessage(entry, options);
    if (message) converted.push({ message, entryId: entry.id });
  }
  const blank = getBlankExchanges(converted.map(({ message }) => message));
  const shown = converted.filter((_, idx) => !blank[idx]);

  return {
    messages: shown.map(({ message }) => message),
    entryIds: shown.map(({ entryId }) => entryId),
    oldestEntryId: sliced[0]?.id ?? null,
    hasMore,
    turnsBefore,
    ...getSessionSettings(entries, leafId, getEntry),
  };
}

/**
 * The fields of entryToUiMessage()'s result that getTurnAnchors() reads,
 * without converting the entry's body.
 */
function turnAnchorShape(entry: SessionEntry): TurnAnchorMessage | null {
  switch (entry.type) {
    case "message":
      return entry.message.role === "system" ? null : entry.message as AgentMessage;
    case "compaction":
      return { role: "custom", customType: "compaction", display: true };
    case "branch_summary":
      return entry.summary ? { role: "user" } : null;
    case "custom_message":
      return { role: "custom", customType: entry.customType, display: entry.display };
    default:
      return null;
  }
}

/**
 * Turns on the branch above a page (`page[0]` is its oldest entry): the anchors
 * the chat would group by (#791), from getTurnAnchors() over the branch down to
 * the page's end. The minimap numbers loaded turns from it, so a turn keeps its
 * number as older pages load. An anchor at the page's start that only the reply
 * above it makes one (an extension's message that opened a run) counts too:
 * the chat has no reply above its first message, so it shows that turn as the
 * page's leading segment, like a turn whose anchor is on the page above.
 */
function countTurnsBefore(page: readonly SessionEntry[], getEntry: EntryLookup): number {
  // Up to the nearest user message counted before, or the root: see turnsBeforeUser.
  const aboveEntries: SessionEntry[] = [];
  let base = 0;
  let current = page[0]?.parentId ? getEntry(page[0].parentId) : undefined;
  while (current) {
    aboveEntries.push(current);
    const known = turnsBeforeUser.get(current);
    if (known !== undefined) {
      base = known;
      break;
    }
    current = current.parentId ? getEntry(current.parentId) : undefined;
  }
  aboveEntries.reverse();
  const shaped = (list: readonly SessionEntry[]) => list.flatMap((entry) => {
    const shape = turnAnchorShape(entry);
    return shape ? [{ entry, shape }] : [];
  });
  const above = shaped(aboveEntries);
  const shown = shaped(page);
  // Left out as buildSessionContext() leaves them out of the pages.
  const blank = getBlankExchanges([...above, ...shown].map(({ shape }) => shape));
  const aboveShown = above.filter((_, idx) => !blank[idx]);
  const pageShown = shown.filter((_, idx) => !blank[above.length + idx]);
  const branchShown = [...aboveShown, ...pageShown];
  const onBranch = getTurnAnchors(branchShown.map(({ shape }) => shape));
  const onPage = getTurnAnchors(pageShown.map(({ shape }) => shape));
  let turns = 0;
  let anchors = 0;
  for (let idx = 0; idx < onBranch.length; idx++) {
    const { entry, shape } = branchShown[idx];
    if (shape.role === "user" && !isBlankUserMessage(shape)) turnsBeforeUser.set(entry, base + anchors);
    if (onBranch[idx]) anchors++;
    if (onBranch[idx] && (idx < aboveShown.length || !onPage[idx - aboveShown.length])) turns++;
  }
  return base + turns;
}

/**
 * The turns on the branch before a user message with words (`role: "user"`,
 * not blank), by its entry object. Such a message never belongs to a blank
 * exchange and closes every stretch getTurnAnchors() weighs before it, so
 * nothing below it changes the anchors above it: the count holds for good, and
 * a later page counts on from it instead of from the root. Opening a long
 * session read its whole branch for every page and every read at a run's end
 * (11 ms at 33k entries).
 */
const turnsBeforeUser = new WeakMap<SessionEntry, number>();

/**
 * Entry that renders as a standalone visible message in the chat window:
 * user / assistant messages plus the compaction divider. toolResult entries,
 * hidden custom messages and session meta render as attachments or nothing,
 * so they must not consume the `tail` budget — counting raw entries starves
 * user messages out of the window in agent-heavy sessions (a 50-entry window
 * over a tool-heavy session can hold a single user message).
 */
function countsTowardTail(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return true;
  if (entry.type !== "message") return false;
  const role = (entry as { message?: { role?: string } }).message?.role;
  return role === "user" || role === "assistant";
}

/**
 * Raw-entry ceiling for one page, so a span of tool traffic with few visible
 * anchors cannot balloon the payload. Scaled with `tail`; older history still
 * pages in via `before`.
 */
const MIN_RAW_WINDOW_ENTRIES = 200;
const rawWindowCap = (tail: number) => Math.max(MIN_RAW_WINDOW_ENTRIES, tail * 6);

/**
 * Extract the ancestor chain from `leafId` back toward the root, capped at
 * `tail` visible entries (most-recent first after the final reverse).
 * Iterative: a linear session's chain length equals its entry count, so a
 * recursive walk would overflow the stack. The result is still a valid prefix
 * of the active branch — older history is loaded on demand via pagination.
 */
export function sliceActiveBranch(
  entries: readonly SessionEntry[],
  leafId: string | null,
  tail: number,
  excludeLeaf = false,
  through?: string,
  getEntry?: EntryLookup,
): readonly SessionEntry[] {
  if (tail <= 0) return entries;
  const byId = entryLookup(entries, getEntry);

  let leaf = leafId ? byId(leafId) : entries[entries.length - 1];
  // Pagination: `before` is the oldest entry already loaded, so the next page
  // must start at its parent to avoid duplicating `before` when prepended.
  if (excludeLeaf) leaf = leaf?.parentId ? byId(leaf.parentId) : undefined;
  if (!leaf) return [];
  const chain: SessionEntry[] = [];
  let current: SessionEntry | undefined = leaf;
  let visible = 0;
  const rawCap = rawWindowCap(tail);
  // With `through`, the page goes down to that entry whatever its size, and the window counts from there.
  let reached = !through;
  let windowStart = 0;
  while (current) {
    if (current.id === through) {
      reached = true;
      visible = 0;
      windowStart = chain.length;
    }
    chain.push(current);
    if (countsTowardTail(current)) visible++;
    // Never between an empty reply and what it answers: getBlankExchanges() reads the two together.
    const splitsExchange = current.type === "message" && isEmptyReply(current.message as AgentMessage);
    if (reached && (visible >= tail || chain.length - windowStart >= rawCap) && !splitsExchange) break;
    current = current.parentId ? byId(current.parentId) : undefined;
  }
  chain.reverse();
  return chain;
}
/** Whether `entryId` is `fromId` or one of its ancestors. */
export function branchHolds(
  entries: readonly SessionEntry[],
  fromId: string | null,
  entryId: string,
  getEntry?: EntryLookup,
): boolean {
  const byId = entryLookup(entries, getEntry);
  for (let id = fromId; id; id = byId(id)?.parentId ?? null) {
    if (id === entryId) return true;
  }
  return false;
}

function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  return { bytes: base64DecodedBytes(data), mime };
}

function deferHistoryImages(
  message: AgentMessage,
  sessionId: string | undefined,
  entryId: string,
): AgentMessage {
  if (message.role !== "toolResult" && message.role !== "user") return message;
  if (typeof message.content === "string") return message;
  const endpoint = message.role === "user" ? "user-image" : "tool-result-image";

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  const content = message.content.flatMap((block, blockIndex) => {
    const image = base64ImageInfo(block);
    if (!image) return [block];

    // The original block index must match the raw entry, including its text blocks.
    if (
      sessionId &&
      image.mime &&
      TOOL_RESULT_IMAGE_MIMES.has(image.mime) &&
      image.bytes > 0 &&
      image.bytes <= MAX_TOOL_RESULT_IMAGE_BYTES
    ) {
      const source: SourceImageContent["source"] = {
        type: "url",
        media_type: image.mime,
        ...(message.role === "user" ? { uploadBytes: image.bytes } : {}),
        // A sub-path deployment (/dev, /win, ...) serves the route below the base path: a bare
        // /api/... URL 404s there. withBasePath is empty on root deployments.
        url: withBasePath(`/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/${endpoint}?blockIndex=${blockIndex}`),
      };
      return [{ type: "image", source } satisfies SourceImageContent];
    }

    if (message.role === "user") return [block];
    // Retain the old bounded fallback for callers that do not have a session id.
    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
    return [];
  });
  if (omitted === 0) return { ...message, content };

  const mimeText = mimes.size > 0 ? `: ${[...mimes].join(", ")}` : "";
  content.push({
    type: "text",
    text: `[${omitted} tool result image${omitted === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`,
  });
  return { ...message, content };
}

/**
 * Convert a session entry on the active branch into a UI message.
 * Returns null for entries that do not map to chat history (metadata, non-message types).
 *
 * Exported for reuse by the handle channel (lib/session/handle-adapter.ts):
 * provider backends' getMessages (pi get_entries / omp wrapper) return entries
 * of the same shape and must go through the same unwrapping, otherwise the
 * frontend gets no top-level role and the message area renders empty.
 */
export function entryToUiMessage(
  entry: SessionEntry,
  options: BuildSessionContextOptions,
): AgentMessage | null {
  // Supported message roles: user, assistant, toolResult, bashExecution.
  // bashExecution messages enter the case "message" branch (entry.type === "message").
  // The early return at line below ("!options.deferThinking || message.role !== "assistant"")
  // passes non-assistant messages — including bashExecution — through unchanged.
  // normalizeToolCalls is a secondary guard (returns non-assistant messages as-is).
  switch (entry.type) {
    case "message": {
      // Transcript system messages carry the prompt and tool loadout (Pi >= 0.86).
      // They are provider input, not conversation, so they never render.
      if (entry.message.role === "system") return null;
      // pi stores summaries as entries of their own (below); `appendMessage()` takes no summary message.
      if (entry.message.role === "branchSummary" || entry.message.role === "compactionSummary") return null;
      // Session files are parsed without validation; old versions, forks, or
      // hand-edited files can contain messages with null/missing content.
      // Mirror the SDK's sessionEntryToContextMessages guard so the
      // deferThinking content.map() below cannot throw on null.
      const displayMessage = withoutRepeatedToolDetails(withoutMessageSignatures(entry.message));
      const safe = (displayMessage as { content?: unknown }).content == null
        ? { ...displayMessage, content: [] }
        : displayMessage;
      let message = normalizeToolCalls(safe);
      if ((message.role === "user" && options.deferUploads) ||
          (message.role === "toolResult" && options.deferToolResultImages)) {
        message = deferHistoryImages(message, options.sessionId, entry.id);
      }
      const legacyContent = message.role === "assistant" ? (message as { content: unknown }).content : undefined;
      if (typeof legacyContent === "string") {
        message = { ...message, content: [{ type: "text", text: legacyContent }] } as AgentMessage;
      }
      if (!options.deferThinking || message.role !== "assistant") return message;
      const content = message.content;
      return {
        ...message,
        content: content.map((block) => (
          block.type === "thinking" && block.thinking.trim() !== ""
            ? { ...block, thinking: getThinkingPreview(block.thinking), deferred: true }
            : block
        )),
      };
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content ?? [],
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}
