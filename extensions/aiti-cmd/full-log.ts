/**
 * aiti-cmd · full-log: the complete on-disk output of an agent bash command.
 *
 * pi-cmd-log (a pi package) records bash calls under <cmd-logs>:
 *   live/<sha1(toolCallId)>.json   in-flight call: tee capture paths
 *   index/<sessionId>.jsonl       finished call: tee logs, saved temp copy, pi temp file
 *
 * Sources for one command, in order:
 *   1. live registry  (running command's tee captures, appended while it runs)
 *   2. index line     (tee captures → persisted pi temp file → pi's temp file)
 *   3. memory         (the rolling window held by pi-commands, last resort)
 *
 * The watcher turns a running command's tee files into event-bus append frames
 * (`cmd-fulllog-<id>`), so the viewer can follow like `tail -f` and stop when the
 * command ends. fs.watch is event-driven; there is no polling anywhere.
 *
 * Directory resolution: PI_CMD_LOG_DIR wins, else <pi agent dir>/cmd-logs. This
 * file is the single resolution point on the aiti-cmd side.
 */
import { createHash } from "node:crypto";
import { createReadStream, promises as fsp, watch, type FSWatcher } from "node:fs";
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
  /** Still running: start the tail watcher when the viewer asks. */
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
  content: string;
  total: number;
  offset: number;
  nextOffset: number | null;
  /** Per-file read position after this window (the watcher starts there). */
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

/** Resolve where a command's full output lives right now. */
export async function resolveSource(ref: FullLogRef): Promise<FullLogSource> {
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
  const entries = await readSessionIndex(ref.sessionId);
  let hit: IndexEntry | undefined;
  for (const e of entries) if (e.toolCallId === ref.id) hit = e;
  if (hit) {
    const tee: string[] = [];
    for (const t of hit.teeLogs ?? []) if (t.path && (await isFile(t.path))) tee.push(t.path);
    if (tee.length) return { kind: "index", paths: tee, command: hit.command, wrapped: hit.wrapped };
    const saved: string[] = [];
    if (hit.savedOutput && (await isFile(hit.savedOutput))) saved.push(hit.savedOutput);
    else if (hit.piTempFile && (await isFile(hit.piTempFile))) saved.push(hit.piTempFile);
    if (saved.length) return { kind: "index", paths: saved, command: hit.command, wrapped: hit.wrapped };
  }
  return { kind: "memory", paths: [], command: undefined, wrapped: undefined };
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
  let total = 0;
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
      parts.push(buf.subarray(0, bytesRead).toString("utf8"));
      budget -= bytesRead;
    } finally {
      await fh.close();
    }
  }
  let content = parts.join("");
  if (!paths.length) {
    content = ref.memoryText.slice(offset, offset + maxChars);
    total = ref.memoryText.length;
  }
  const read = offset + content.length;
  return { source: paths.length ? source.kind : "memory", paths, content, total, offset, nextOffset: read < total ? read : null, offsets };
}

// ── tail watcher ────────────────────────────────────────────────────────────

interface WatchState {
  offsets: Map<string, number>;
  watchers: Map<string, FSWatcher>;
  stopped: boolean;
}

const CHUNK = 64 * 1024;

export interface FullLog {
  ensureWatcher(id: string, paths: string[], offsets: Record<string, number>): void;
  stop(id: string): void;
  dispose(): void;
}

export function createFullLog(deps: { publish: (type: string, data: Record<string, unknown>) => void }): FullLog {
  const states = new Map<string, WatchState>();
  const topic = (id: string) => `cmd-fulllog-${id}`;

  async function drain(id: string, path: string): Promise<void> {
    const state = states.get(id);
    if (!state || state.stopped) return;
    const from = state.offsets.get(path) ?? 0;
    const fh = await fsp.open(path, "r").catch(() => null);
    if (!fh) return;
    try {
      const st = await fh.stat();
      let pos = from;
      while (pos < st.size) {
        const len = Math.min(st.size - pos, CHUNK);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, pos);
        if (!bytesRead) break;
        deps.publish(topic(id), { evt: "append", path, offset: pos, data: buf.subarray(0, bytesRead).toString("utf8") });
        pos += bytesRead;
      }
      state.offsets.set(path, pos);
    } finally {
      await fh.close();
    }
  }

  function ensureWatcher(id: string, paths: string[], offsets: Record<string, number>): void {
    let state = states.get(id);
    if (!state) {
      state = { offsets: new Map(), watchers: new Map(), stopped: false };
      states.set(id, state);
    }
    if (state.stopped) return;
    for (const path of paths) {
      if (!state.offsets.has(path)) state.offsets.set(path, offsets[path] ?? 0);
      if (state.watchers.has(path)) continue;
      try {
        const watcher = watch(path, { persistent: false }, () => {
          void drain(id, path).catch(() => {});
        });
        watcher.on("error", () => {});
        state.watchers.set(path, watcher);
      } catch {
        /* file vanished between resolve and watch */
      }
    }
  }

  function stop(id: string): void {
    const state = states.get(id);
    if (!state) return;
    state.stopped = true;
    for (const watcher of state.watchers.values()) {
      try {
        watcher.close();
      } catch {
        /* already closed */
      }
    }
    state.watchers.clear();
    states.delete(id);
    deps.publish(topic(id), { evt: "end" });
  }

  function dispose(): void {
    for (const id of [...states.keys()]) stop(id);
  }

  return { ensureWatcher, stop, dispose };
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
