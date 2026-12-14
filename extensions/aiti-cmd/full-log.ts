/**
 * aiti-cmd · full-log: the complete on-disk output of an agent bash command.
 *
 * pi-cmd-log (a pi package) records bash calls under <cmd-logs>:
 *   live/<sha1(toolCallId)>.json   in-flight call: tee capture paths
 *   index/<sessionId>.jsonl       finished call: tee logs, saved temp copy, pi temp file
 *
 * Sources for one command, in order:
 *   1. index line     (tee captures → persisted pi temp file → pi's temp file)
 *   2. live registry  (running command's tee captures, appended while it runs)
 *   3. memory         (the rolling window held by pi-commands, last resort)
 *
 * The index is consulted first for a command not known to be running: live
 * registry files outlive their command (reclaimed only by the 24 h TTL
 * cleanup), so a live file alone must not imply "still running". A running
 * call has no index line yet, so it resolves through the live registry.
 *
 * Follow mode reuses aiti-cmd's existing `cmd-{id}` event stream: whenever an
 * output event arrives, readIncrement() returns what grew in the tee files and
 * the caller publishes it on that same topic (no extra watcher, no new topic).
 *
 * Directory resolution: PI_CMD_LOG_DIR wins, else <pi agent dir>/cmd-logs. This
 * file is the single resolution point on the aiti-cmd side.
 */
import { createHash } from "node:crypto";
import { createReadStream, promises as fsp } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { agentDir } from "@aiti-ai/ext-shared/paths";

export interface IndexEntry {
  ts?: string;
  sessionId?: string;
  toolCallId?: string;
  command?: string;
  wrapped?: string;
  exitCode?: number | null;
  isError?: boolean;
  truncated?: boolean;
  teeLogs?: { path: string; bytes?: number }[];
  /** Persisted copies of the command's own output-redirect files (`cmd > log`). */
  redirectLogs?: { path: string; bytes?: number; source?: string }[];
  piTempFile?: string;
  savedOutput?: string;
  outputPreview?: string;
}

/**
 * Unified command-matching rule (keep in sync with aiti-cmd-log's lookup.ts and
 * cmdlog-app.tsx): commands are compared on their first CMD_MATCH_CHARS
 * characters, because the client only sends that prefix to stay under proxy
 * URL limits. Shorter commands keep exact-match semantics.
 */
export const CMD_MATCH_CHARS = 500;

interface LiveEntry {
  ts?: string;
  sessionId?: string;
  toolCallId?: string;
  command?: string;
  wrapped?: string;
  teePaths?: string[];
  /** Output-redirect files of the command, readable while it runs. */
  redirectPaths?: string[];
}

export interface FullLogRef {
  id: string;
  sessionId: string;
  /** In-memory rolling window (fallback source). */
  memoryText: string;
  /** Still running (only then is the live registry consulted first). */
  running: boolean;
  /** Command text shown by the UI; lets a drifted id be recovered from the session transcript. */
  command?: string;
}

export interface FullLogSource {
  kind: "live" | "index" | "memory";
  paths: string[];
  command?: string;
  wrapped?: string;
}

export interface FullLogWindow {
  source: FullLogSource["kind"];
  paths: string[];
  /** Per-file pieces of this window (same order as paths), for segmented views. */
  segments: { path: string; bytes: number; start: number; content: string }[];
  content: string;
  total: number;
  offset: number;
  nextOffset: number | null;
  /** Per-file read position after this window (follow mode starts there). */
  offsets: Record<string, number>;
}

export function cmdLogsDir(): string {
  const env = process.env.PI_CMD_LOG_DIR?.trim();
  return env ? env : join(agentDir(), "cmd-logs");
}

/** Bounded memos; entries are invalidated by the file's stat signature. */
const CACHE_LIMIT = 32;
const indexCache = new Map<string, { stamp: string; entries: IndexEntry[] }>();
const transcriptCache = new Map<string, { stamp: string; byCommand: Map<string, string[]> }>();

function remember<T>(cache: Map<string, T>, key: string, value: T): T {
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  return value;
}

/** Same hash the pi-cmd-log plugin uses for its live registry file names. */
export function liveFileName(toolCallId: string): string {
  return `${createHash("sha1").update(String(toolCallId)).digest("hex").slice(0, 16)}.json`;
}

async function isFile(path: string): Promise<boolean> {
  const st = await fsp.stat(path).catch(() => null);
  return !!st?.isFile();
}

/** Parse one session index file; malformed/partial lines are skipped. Cached per stat signature. */
export async function readSessionIndex(sessionId: string): Promise<IndexEntry[]> {
  const file = join(cmdLogsDir(), "index", `${sessionId.replace(/[^a-zA-Z0-9._-]/g, "_")}.jsonl`);
  const st = await fsp.stat(file).catch(() => null);
  if (!st) return [];
  const stamp = `${st.mtimeMs}:${st.size}`;
  const cached = indexCache.get(file);
  if (cached?.stamp === stamp) return cached.entries;
  const raw = await fsp.readFile(file, "utf8").catch(() => "");
  const entries: IndexEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") entries.push(parsed);
    } catch {
      /* crash-torn half line */
    }
  }
  return remember(indexCache, file, { stamp, entries }).entries;
}

/**
 * Scan every session index for a toolCallId. Ids are globally unique, and a
 * command may be indexed under another session than the one showing it
 * (subagent child pi, forked session, or a chat row whose session id differs
 * from the process that ran the command).
 */
export async function findIndexEntryAcrossSessions(toolCallId: string): Promise<IndexEntry | undefined> {
  let names: string[];
  try {
    names = await fsp.readdir(join(cmdLogsDir(), "index"));
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const entries = await readSessionIndex(name.slice(0, -".jsonl".length));
    let hit: IndexEntry | undefined;
    for (const e of entries) if (e.toolCallId === toolCallId) hit = e; // last line wins
    if (hit) return hit;
  }
  return undefined;
}

/** The live registry entry of one id (tee captures and own redirect files of a running command). */
async function readLiveSource(id: string): Promise<FullLogSource | null> {
  const livePath = join(cmdLogsDir(), "live", liveFileName(id));
  try {
    const live = JSON.parse(await fsp.readFile(livePath, "utf8")) as LiveEntry;
    if (String(live.toolCallId ?? "") !== id) return null;
    const paths: string[] = [];
    for (const p of live.teePaths ?? []) if (await isFile(p)) paths.push(p);
    for (const p of live.redirectPaths ?? []) if (await isFile(p)) paths.push(p);
    return paths.length ? { kind: "live", paths, command: live.command, wrapped: live.wrapped } : null;
  } catch {
    return null;
  }
}

/** On-disk source for one id: index line first, then the live registry. */
async function sourceForId(sessionId: string, id: string): Promise<FullLogSource | null> {
  const hit = await findIndexEntry(sessionId, id);
  const paths = hit ? await pathsFromIndex(hit) : null;
  if (hit && paths) return { kind: "index", paths, command: hit.command, wrapped: hit.wrapped };
  return readLiveSource(id);
}

/** Resolve where a command's full output lives right now. */
export async function resolveSource(ref: FullLogRef): Promise<FullLogSource> {
  // A running call has no index line yet: the live registry is authoritative.
  if (ref.running) {
    const live = await readLiveSource(ref.id);
    if (live) return live;
  }
  const source = await sourceForId(ref.sessionId, ref.id);
  if (source) return source;
  // Last resort: the id carried by the UI may have drifted from the recorded
  // call; the session transcript still knows which id ran this command text.
  if (ref.command) {
    for (const id of await findToolCallIdsByCommand(ref.sessionId, ref.command)) {
      if (id === ref.id) continue;
      const recovered = await sourceForId(ref.sessionId, id);
      if (recovered) return recovered;
    }
  }
  return { kind: "memory", paths: [], command: undefined, wrapped: undefined };
}

/** One command's index line: the given session first, then every session. */
async function findIndexEntry(sessionId: string, toolCallId: string): Promise<IndexEntry | undefined> {
  const entries = await readSessionIndex(sessionId);
  let hit: IndexEntry | undefined;
  for (const e of entries) if (e.toolCallId === toolCallId) hit = e;
  return hit ?? (await findIndexEntryAcrossSessions(toolCallId));
}

/** A readable copy for one index line (tee captures, own redirect files, then persisted temp copies). */
async function pathsFromIndex(hit: IndexEntry): Promise<string[] | null> {
  const tee: string[] = [];
  for (const t of hit.teeLogs ?? []) if (t.path && (await isFile(t.path))) tee.push(t.path);
  for (const r of hit.redirectLogs ?? []) if (r.path && (await isFile(r.path))) tee.push(r.path);
  if (tee.length) return tee;
  const saved: string[] = [];
  if (hit.savedOutput && (await isFile(hit.savedOutput))) saved.push(hit.savedOutput);
  else if (hit.piTempFile && (await isFile(hit.piTempFile))) saved.push(hit.piTempFile);
  return saved.length ? saved : null;
}

/** Session transcript files for one session id (normally exactly one). */
async function sessionFilesOf(sessionId: string): Promise<string[]> {
  if (!/^[\w.-]+$/.test(sessionId)) return [];
  const root = join(agentDir(), "sessions");
  const suffix = `_${sessionId}.jsonl`;
  const out: string[] = [];
  for (const dir of await fsp.readdir(root).catch(() => [] as string[])) {
    const names = await fsp.readdir(join(root, dir)).catch(() => [] as string[]);
    for (const name of names) if (name.endsWith(suffix)) out.push(join(root, dir, name));
  }
  return out;
}

/** Subagent artifact transcripts whose run meta names this parent session. */
async function subagentTranscriptsOf(sessionId: string): Promise<string[]> {
  const root = join(agentDir(), "sessions");
  const out: string[] = [];
  for (const dir of await fsp.readdir(root).catch(() => [] as string[])) {
    const artifacts = join(root, dir, "subagent-artifacts");
    for (const name of await fsp.readdir(artifacts).catch(() => [] as string[])) {
      if (!name.endsWith("_meta.json")) continue;
      try {
        const meta = JSON.parse(await fsp.readFile(join(artifacts, name), "utf8")) as { parentSessionId?: unknown };
        if (String(meta?.parentSessionId ?? "") !== sessionId) continue;
        const transcript = join(artifacts, `${name.slice(0, -"_meta.json".length)}_transcript.jsonl`);
        if (await isFile(transcript)) out.push(transcript);
      } catch {
        /* unreadable meta: skip */
      }
    }
  }
  return out;
}

/** Append the bash toolCall ids of one parsed transcript entry matching the command. */
function collectToolCallIds(entry: unknown, command: string, out: string[]): void {
  const content = (entry as { message?: { content?: unknown } } | null)?.message?.content;
  if (!Array.isArray(content)) return;
  const wanted = command.slice(0, CMD_MATCH_CHARS);
  for (const block of content) {
    const b = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: { command?: unknown } };
    if (b?.type !== "toolCall" || b?.name !== "bash") continue;
    if (String(b.arguments?.command ?? "").slice(0, CMD_MATCH_CHARS) !== wanted) continue;
    if (typeof b.id === "string" && b.id) out.push(b.id);
  }
}

/** Stream one JSONL transcript and collect matching toolCall ids in file order. Cached per command. */
async function scanTranscript(file: string, command: string): Promise<string[]> {
  const st = await fsp.stat(file).catch(() => null);
  if (!st) return [];
  const stamp = `${st.mtimeMs}:${st.size}`;
  let memo = transcriptCache.get(file);
  if (!memo || memo.stamp !== stamp) memo = remember(transcriptCache, file, { stamp, byCommand: new Map() });
  const cached = memo.byCommand.get(command);
  if (cached) return cached;
  const ids: string[] = [];
  const input = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes("toolCall")) continue;
      try {
        collectToolCallIds(JSON.parse(line), command, ids);
      } catch {
        /* torn line */
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  memo.byCommand.set(command, ids);
  return ids;
}

/**
 * Recover the toolCall ids that ran a command, from the session transcript and
 * its subagent transcripts. Last resort when the id carried by the UI no
 * longer matches the recorded call (bridge / external agent rows, rewritten
 * ids, resumed sessions). Most recently written transcript first, newest call
 * first within each.
 */
export async function findToolCallIdsByCommand(sessionId: string, command: string): Promise<string[]> {
  if (!sessionId || !command) return [];
  const files = [...(await sessionFilesOf(sessionId)), ...(await subagentTranscriptsOf(sessionId))];
  const stamped = await Promise.all(files.map(async (file) => ({ file, mtime: (await fsp.stat(file).catch(() => null))?.mtimeMs ?? 0 })));
  stamped.sort((a, b) => b.mtime - a.mtime);
  const ids: string[] = [];
  for (const { file } of stamped) {
    const found = await scanTranscript(file, command);
    for (let i = found.length - 1; i >= 0; i--) ids.push(found[i]);
  }
  return [...new Set(ids)];
}

/** Windowed read across an ordered file list (never loads a whole file). */
export async function readWindow(
  source: FullLogSource,
  ref: FullLogRef,
  offset: number,
  maxChars: number,
): Promise<FullLogWindow> {
  const paths = source.paths;
  const offsets: Record<string, number> = {};
  const parts: string[] = [];
  const segments: { path: string; bytes: number; start: number; content: string }[] = [];
  let total = 0;
  let readBytes = 0;
  let skipped = offset;
  let budget = maxChars;
  for (const path of paths) {
    const st = await fsp.stat(path).catch(() => null);
    if (!st?.isFile()) continue;
    total += st.size;
    offsets[path] = st.size;
    if (skipped >= st.size) {
      skipped -= st.size;
      continue;
    }
    if (budget <= 0) continue;
    const start = skipped;
    skipped = 0;
    const length = Math.min(st.size - start, budget);
    const fh = await fsp.open(path, "r");
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, start);
      const content = buf.subarray(0, bytesRead).toString("utf8");
      parts.push(content);
      segments.push({ path, bytes: st.size, start, content });
      readBytes += bytesRead;
      budget -= bytesRead;
    } finally {
      await fh.close();
    }
  }
  let content = parts.join("");
  if (!paths.length) {
    content = ref.memoryText.slice(offset, offset + maxChars);
    total = ref.memoryText.length;
    readBytes = content.length;
  }
  // nextOffset is a BYTE cursor (file positions are bytes): content.length is
  // characters, which would re-read overlapping windows on CJK output.
  const read = offset + readBytes;
  return { source: paths.length ? source.kind : "memory", paths, segments, content, total, offset, nextOffset: read < total ? read : null, offsets };
}

/** Whole logs as a lazy stream (download endpoint; no full-file buffering). */
export function fullLogStream(paths: string[]): ReadableStream<Uint8Array> {
  async function* chunks() {
    for (const path of paths) {
      const stream = createReadStream(path);
      for await (const chunk of stream) yield Buffer.from(chunk as Buffer);
    }
  }
  return Readable.toWeb(Readable.from(chunks())) as ReadableStream<Uint8Array>;
}

const CHUNK = 64 * 1024;

/**
 * What grew in `paths` since `offsets` (follow mode). Returns the new per-file
 * positions and one frame per file that has fresh bytes; a file that shrank or
 * vanished (rotation) restarts from 0.
 */
export async function readIncrement(
  paths: string[],
  offsets: Map<string, number>,
): Promise<{ path: string; offset: number; data: string }[]> {
  const frames: { path: string; offset: number; data: string }[] = [];
  for (const path of paths) {
    const st = await fsp.stat(path).catch(() => null);
    if (!st?.isFile()) continue;
    const from = st.size < (offsets.get(path) ?? 0) ? 0 : (offsets.get(path) ?? st.size);
    if (st.size <= from) {
      offsets.set(path, st.size);
      continue;
    }
    const fh = await fsp.open(path, "r");
    try {
      let pos = from;
      while (pos < st.size) {
        const len = Math.min(st.size - pos, CHUNK);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, pos);
        if (!bytesRead) break;
        frames.push({ path, offset: pos, data: buf.subarray(0, bytesRead).toString("utf8") });
        pos += bytesRead;
      }
      offsets.set(path, pos);
    } finally {
      await fh.close();
    }
  }
  return frames;
}
