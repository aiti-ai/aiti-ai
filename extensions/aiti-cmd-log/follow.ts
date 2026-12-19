/**
 * aiti-cmd-log · live follow for the follow window.
 *
 * Reads the same on-disk sources as the output API (the index line of a finished
 * command, the live registry of a running one) and publishes increment frames on
 * the command's existing `cmd-<id>` topic:
 *
 *   { evt: "fulllog", path, offset, data }   new bytes of one file
 *   { evt: "fulllog-end" }                   the command finished, stop following
 *
 * fs.watch is the clock (inotify / FSEvents / ReadDirectoryChangesW): event
 * driven, no polling. Owning the pump HERE - in the pi-web instance serving the
 * page - is what makes following work for detached agent sessions (the agent
 * host never dispatches agent-session hooks for them) and for a page on another
 * pi-web instance: only the shared cmd-logs files are needed.
 *
 * Paths are always resolved server-side from the store, never taken from the
 * client. Watches close on unfollow, shutdown and a lifetime cap.
 */
import { createHash } from "node:crypto";
import { promises as fsp, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { cmdLogsDir, indexDir, readSessionIndex } from "./lookup.ts";

const CHUNK = 64 * 1024;
/** Concurrent follows per instance (one follow window each; generous headroom). */
const MAX_FOLLOWS = 16;
/** A follow never outlives this even if its client vanished without unfollowing. */
const MAX_LIFETIME_MS = 30 * 60 * 1000;

export interface FollowRequest {
  /** Empty when the window was opened off the running list (live registry only). */
  session: string;
  toolCallId: string;
}

export interface FollowResult {
  following: boolean;
  /** Already finished: the window's archive view is the full log. */
  finished?: boolean;
  /** No on-disk source (memory-only command) or resource limit. */
  reason?: string;
  /** Number of files already followed. */
  paths?: number;
}

export type FramePublisher = (topic: string, data: Record<string, unknown>) => void;

interface Follow {
  id: string;
  session: string;
  /** Every file the command may write (existing or not yet created). */
  candidates: string[];
  /** Byte cursor per file that exists. */
  offsets: Map<string, number>;
  watchers: Map<string, FSWatcher>;
  subs: number;
  pumping: boolean;
  dirty: boolean;
  done: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface FollowManager {
  start(req: FollowRequest): Promise<FollowResult>;
  stop(toolCallId: string): void;
  stopAll(): void;
}

/** Same hash the pi-cmd-log plugin uses for its live registry file names. */
function liveFileName(toolCallId: string): string {
  return `${createHash("sha1").update(String(toolCallId)).digest("hex").slice(0, 16)}.json`;
}

interface LiveEntry {
  toolCallId?: string;
  command?: string;
  teePaths?: string[];
  redirectPaths?: string[];
}

async function isFile(path: string): Promise<boolean> {
  const st = await fsp.stat(path).catch(() => null);
  return !!st?.isFile();
}

async function liveEntryOf(id: string): Promise<LiveEntry | null> {
  try {
    const live = JSON.parse(await fsp.readFile(join(cmdLogsDir(), "live", liveFileName(id)), "utf8")) as LiveEntry;
    return String(live.toolCallId ?? "") === id ? live : null;
  } catch {
    return null;
  }
}

/** The index line of this command: own session first, then every other index. */
async function indexEntry(sessionId: string, toolCallId: string) {
  const scan = async (id: string) => {
    const entries = await readSessionIndex(id);
    let hit;
    for (const e of entries) if (e.toolCallId === toolCallId) hit = e; // last line wins
    return hit;
  };
  const own = await scan(sessionId);
  if (own) return own;
  for (const name of await fsp.readdir(indexDir()).catch(() => [] as string[])) {
    if (!name.endsWith(".jsonl")) continue;
    const hit = await scan(name.slice(0, -".jsonl".length));
    if (hit) return hit;
  }
  return null;
}

/** Files the output API would serve for this command right now. */
async function resolveSource(req: FollowRequest): Promise<{ paths: string[]; finished: boolean }> {
  const entry = await indexEntry(req.session, req.toolCallId);
  if (entry) {
    const paths: string[] = [];
    for (const t of entry.teeLogs ?? []) if (t.path) paths.push(t.path);
    for (const r of entry.redirectLogs ?? []) if (r.path) paths.push(r.path);
    if (!paths.length) {
      if (entry.savedOutput) paths.push(entry.savedOutput);
      else if (entry.piTempFile) paths.push(entry.piTempFile);
    }
    return { paths, finished: true };
  }
  const live = await liveEntryOf(req.toolCallId);
  return { paths: [...(live?.teePaths ?? []), ...(live?.redirectPaths ?? [])], finished: false };
}

/**
 * Length of the complete UTF-8 prefix of buf. At EOF an invalid tail is kept
 * (it is the file's real end, not a chunk split), so trailing bytes are never
 * withheld forever.
 */
function utf8CompleteLength(buf: Buffer, atEof: boolean): number {
  let end = buf.length;
  let steps = 0;
  while (end > 0 && steps < 3 && (buf[end - 1] & 0xc0) === 0x80) { end -= 1; steps += 1; }
  if (end === 0) return atEof ? buf.length : 0;
  const lead = buf[end - 1];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  const have = buf.length - (end - 1);
  if (have >= need) return buf.length;
  return atEof ? buf.length : end - 1;
}

export function createFollowManager(publish: FramePublisher): FollowManager {
  const follows = new Map<string, Follow>();

  const closeWatchers = (f: Follow) => {
    for (const w of f.watchers.values()) {
      try { w.close(); } catch { /* already gone */ }
    }
    f.watchers.clear();
  };

  const stop = (id: string) => {
    const f = follows.get(id);
    if (!f) return;
    f.done = true;
    if (f.timer) clearTimeout(f.timer);
    closeWatchers(f);
    follows.delete(id);
  };

  /** What grew in f's files since the last read (chunked, byte positions). */
  const readIncrements = async (f: Follow): Promise<void> => {
    for (const [path, from0] of [...f.offsets]) {
      const st = await fsp.stat(path).catch(() => null);
      if (!st?.isFile()) continue;
      let from = from0;
      if (st.size < from) from = 0; // rotated/truncated: start over
      if (st.size <= from) { f.offsets.set(path, st.size); continue; }
      const fh = await fsp.open(path, "r");
      try {
        let pos = from;
        while (pos < st.size) {
          const len = Math.min(st.size - pos, CHUNK);
          const buf = Buffer.alloc(len);
          const { bytesRead } = await fh.read(buf, 0, len, pos);
          if (!bytesRead) break;
          // Cut at a UTF-8 boundary: a character split by the chunk edge is read
          // with the next chunk instead of turning into a replacement char.
          const keep = utf8CompleteLength(buf.subarray(0, bytesRead), pos + bytesRead >= st.size);
          if (keep <= 0) break;
          // bytes = raw size: the client advances by it even if decoding replaced
          // an invalid sequence (binary logs keep exact offsets).
          publish(`cmd-${f.id}`, { evt: "fulllog", path, offset: pos, bytes: keep, data: buf.subarray(0, keep).toString("utf8") });
          pos += keep; // an incomplete tail is read (whole) by the next iteration
        }
        f.offsets.set(path, pos);
      } finally {
        await fh.close();
      }
    }
  };

  const attachWatchers = async (f: Follow): Promise<void> => {
    for (const path of f.candidates) {
      if (f.watchers.has(path)) continue;
      try {
        const w = watch(path, () => { void pump(f.id); });
        w.on?.("error", () => { try { w.close(); } catch { /* ignore */ } f.watchers.delete(path); });
        f.watchers.set(path, w);
        continue;
      } catch { /* not created yet */ }
      const dirKey = `dir:${dirname(path)}`;
      if (f.watchers.has(dirKey)) continue;
      const base = basename(path);
      try {
        const w = watch(dirname(path), (_evt, name) => { if (name && name !== base) return; void pump(f.id); });
        w.on?.("error", () => { try { w.close(); } catch { /* ignore */ } f.watchers.delete(dirKey); });
        f.watchers.set(dirKey, w);
      } catch { /* nothing to watch */ }
    }
    // End detection: the index line is written at command end. Until the
    // session's index file exists, watch the index directory instead.
    const indexFile = join(indexDir(), `${f.session.replace(/[^a-zA-Z0-9._-]/g, "_")}.jsonl`);
    const indexDirKey = `dir:${indexDir()}`;
    if (!f.watchers.has(indexFile)) {
      try {
        const w = watch(indexFile, () => { void pump(f.id); });
        w.on?.("error", () => { try { w.close(); } catch { /* ignore */ } f.watchers.delete(indexFile); });
        f.watchers.set(indexFile, w);
        const dirWatch = f.watchers.get(indexDirKey);
        if (dirWatch) { try { dirWatch.close(); } catch { /* ignore */ } f.watchers.delete(indexDirKey); }
      } catch {
        if (!f.watchers.has(indexDirKey)) {
          const indexName = `${f.session.replace(/[^a-zA-Z0-9._-]/g, "_")}.jsonl`;
          try {
            const w = watch(indexDir(), (_evt, name) => { if (name && name !== indexName) return; void pump(f.id); });
            w.on?.("error", () => { try { w.close(); } catch { /* ignore */ } f.watchers.delete(indexDirKey); });
            f.watchers.set(indexDirKey, w);
          } catch { /* index dir gone: nothing to watch */ }
        }
      }
    }
  };

  const pump = async (id: string): Promise<void> => {
    const f = follows.get(id);
    if (!f || f.done) return;
    if (f.pumping) { f.dirty = true; return; }
    f.pumping = true;
    try {
      // A redirect target may have been created since the last event.
      for (const path of f.candidates) {
        if (!f.offsets.has(path) && (await isFile(path))) f.offsets.set(path, 0);
      }
      await attachWatchers(f);
      await readIncrements(f);
      const entries = await readSessionIndex(f.session);
      if (entries.some((e) => e.toolCallId === f.id)) {
        publish(`cmd-${id}`, { evt: "fulllog-end" });
        stop(id);
      }
    } catch { /* follow is best effort */ } finally {
      const cur = follows.get(id);
      if (cur) {
        cur.pumping = false;
        if (cur.dirty) { cur.dirty = false; void pump(id); }
      }
    }
  };

  const start = async (req: FollowRequest): Promise<FollowResult> => {
    const existing = follows.get(req.toolCallId);
    if (existing) { existing.subs += 1; return { following: true, paths: existing.offsets.size }; }
    const { paths, finished } = await resolveSource(req);
    if (finished) return { following: false, finished: true };
    // No disk log (nothing tee'd, no redirect) is not a reason to give up: the
    // index line written at command end is still worth watching, so the window
    // gets its fulllog-end and stops. The follow simply has no file offsets.
    if (follows.size >= MAX_FOLLOWS) return { following: false, reason: "too-many-follows" };
    const offsets = new Map<string, number>();
    for (const path of paths) {
      const st = await fsp.stat(path).catch(() => null);
      if (st?.isFile()) offsets.set(path, st.size); // the window already shows what exists
    }
    const f: Follow = {
      id: req.toolCallId, session: req.session, candidates: paths,
      offsets, watchers: new Map(), subs: 1, pumping: false, dirty: false, done: false,
    };
    follows.set(f.id, f);
    f.timer = setTimeout(() => stop(f.id), MAX_LIFETIME_MS);
    (f.timer as unknown as { unref?: () => void }).unref?.();
    await attachWatchers(f);
    return { following: true, paths: offsets.size };
  };

  return {
    start,
    stop: (id: string) => {
      const f = follows.get(id);
      if (!f) return;
      f.subs -= 1;
      if (f.subs <= 0) stop(id);
    },
    stopAll: () => { for (const id of [...follows.keys()]) stop(id); },
  };
}
