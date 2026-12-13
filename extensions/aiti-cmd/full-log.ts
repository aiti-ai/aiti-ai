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
  piTempFile?: string;
  savedOutput?: string;
  outputPreview?: string;
}

interface LiveEntry {
  ts?: string;
  sessionId?: string;
  toolCallId?: string;
  command?: string;
  wrapped?: string;
  teePaths?: string[];
}

export interface FullLogRef {
  id: string;
  sessionId: string;
  /** In-memory rolling window (fallback source). */
  memoryText: string;
  /** Still running (only then is the live registry consulted first). */
  running: boolean;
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

/** Same hash the pi-cmd-log plugin uses for its live registry file names. */
export function liveFileName(toolCallId: string): string {
  return `${createHash("sha1").update(String(toolCallId)).digest("hex").slice(0, 16)}.json`;
}

async function isFile(path: string): Promise<boolean> {
  const st = await fsp.stat(path).catch(() => null);
  return !!st?.isFile();
}

/** Parse one session index file; malformed/partial lines are skipped. */
export async function readSessionIndex(sessionId: string): Promise<IndexEntry[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(join(cmdLogsDir(), "index", `${sessionId.replace(/[^a-zA-Z0-9._-]/g, "_")}.jsonl`), "utf8");
  } catch {
    return [];
  }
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
  return entries;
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
    for (const e of entries) if (e.toolCallId === toolCallId) return e;
  }
  return undefined;
}

/** Resolve where a command's full output lives right now. */
export async function resolveSource(ref: FullLogRef): Promise<FullLogSource> {
  // Index first unless the command is known to be running (see the file header).
  if (!ref.running) {
    const hit = await findIndexEntry(ref.sessionId, ref.id);
    const paths = hit ? await pathsFromIndex(hit) : null;
    if (hit && paths) return { kind: "index", paths, command: hit.command, wrapped: hit.wrapped };
  }
  const livePath = join(cmdLogsDir(), "live", liveFileName(ref.id));
  try {
    const live = JSON.parse(await fsp.readFile(livePath, "utf8")) as LiveEntry;
    if (String(live.toolCallId ?? "") === ref.id) {
      const paths: string[] = [];
      for (const p of live.teePaths ?? []) if (await isFile(p)) paths.push(p);
      if (paths.length) return { kind: "live", paths, command: live.command, wrapped: live.wrapped };
    }
  } catch {
    /* no live entry */
  }
  // Late index write, or a running call whose live capture has no usable path.
  if (ref.running) {
    const hit = await findIndexEntry(ref.sessionId, ref.id);
    const paths = hit ? await pathsFromIndex(hit) : null;
    if (hit && paths) return { kind: "index", paths, command: hit.command, wrapped: hit.wrapped };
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

/** A readable copy for one index line (tee captures, then persisted temp copies). */
async function pathsFromIndex(hit: IndexEntry): Promise<string[] | null> {
  const tee: string[] = [];
  for (const t of hit.teeLogs ?? []) if (t.path && (await isFile(t.path))) tee.push(t.path);
  if (tee.length) return tee;
  const saved: string[] = [];
  if (hit.savedOutput && (await isFile(hit.savedOutput))) saved.push(hit.savedOutput);
  else if (hit.piTempFile && (await isFile(hit.piTempFile))) saved.push(hit.piTempFile);
  return saved.length ? saved : null;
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
