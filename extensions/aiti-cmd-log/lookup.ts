/**
 * aiti-cmd-log · command index lookup over the pi-cmd-log store.
 *
 * Resolution for one chat row's command, in order:
 *   1. index/<sessionId>.jsonl   the row's own session
 *   2. every other session index  toolCallIds are globally unique: the command may
 *                                 have run in a subagent child pi or a forked /
 *                                 resumed session while the row shows another id
 *   3. session transcript(s)      when the id itself drifted, recover the recorded
 *                                 ids by exact command text (own session file plus
 *                                 its subagent artifact transcripts)
 *
 * Directory resolution: PI_CMD_LOG_DIR wins, else <pi agent dir>/cmd-logs; the
 * session transcripts live under <pi agent dir>/sessions.
 */
import { createReadStream, promises as fsp } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { agentDir } from "@aiti-ai/ext-shared/paths";

export interface IndexEntry {
  ts?: string;
  sessionId?: string;
  sessionName?: string;
  cwd?: string;
  toolCallId?: string;
  command?: string;
  wrapped?: string;
  exitCode?: number | null;
  isError?: boolean;
  durationMs?: number;
  truncated?: boolean;
  teeLogs?: { path: string; bytes: number }[];
  /** Persisted copies of the command's own output-redirect files (`cmd > log`). */
  redirectLogs?: { path: string; bytes: number; source?: string }[];
  piTempFile?: string;
  savedOutput?: string;
  outputPreview?: string;
}

/**
 * Unified command-matching rule (keep in sync with aiti-cmd's full-log.ts and
 * the client's cmdlog-app.tsx): commands are compared on their first
 * CMD_MATCH_CHARS characters, because the client only sends that prefix to
 * stay under proxy URL limits. Shorter commands keep exact-match semantics.
 */
export const CMD_MATCH_CHARS = 500;

/** Bounded memos; entries are invalidated by the file's stat signature. */
const CACHE_LIMIT = 32;
const indexCache = new Map<string, { stamp: string; entries: IndexEntry[] }>();
const transcriptCache = new Map<string, { stamp: string; byCommand: Map<string, string[]> }>();

function remember<T>(cache: Map<string, T>, key: string, value: T): T {
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  return value;
}

export function cmdLogsDir(): string {
  const env = process.env.PI_CMD_LOG_DIR?.trim();
  return env ? env : join(agentDir(), "cmd-logs");
}

export function indexDir(): string {
  return join(cmdLogsDir(), "index");
}

/** Parse one session index; malformed/partial lines are skipped. Cached per stat signature. */
export async function readSessionIndex(sessionId: string): Promise<IndexEntry[]> {
  const file = join(indexDir(), `${sessionId.replace(/[^a-zA-Z0-9._-]/g, "_")}.jsonl`);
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
 * Last entry of one index file, read from its tail only: the most recent
 * timestamp and the most recent non-empty session name. Used by the session
 * picker, which needs those two values and nothing from the file's body.
 *
 * A torn last line (a crash mid-write) is skipped; when the file is larger
 * than the tail the first fragment is cut by the read start and ignored.
 * Returns null when the tail holds no parseable entry.
 */
export async function readIndexTail(file: string, size: number): Promise<{ ts?: string; name?: string } | null> {
  const tail = Math.min(size, 64 * 1024);
  if (tail <= 0) return null;
  const fh = await fsp.open(file, "r").catch(() => null);
  if (!fh) return null;
  try {
    const buf = Buffer.alloc(tail);
    await fh.read(buf, 0, tail, size - tail);
    const lines = buf.toString("utf8").split("\n");
    const first = size > tail ? 1 : 0;
    let ts: string | undefined;
    let name: string | undefined;
    for (let i = lines.length - 1; i >= first; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let parsed: any;
      try { parsed = JSON.parse(line); } catch { continue; }
      if (typeof parsed?.ts === "string" && ts === undefined) ts = parsed.ts;
      const n = typeof parsed?.sessionName === "string" ? parsed.sessionName.trim() : "";
      if (n) { name = n; break; } // the most recent name wins: scan back until one is found
    }
    return ts !== undefined || name !== undefined ? { ts, name } : null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/** One command's index entry in any session index. */
async function entryById(toolCallId: string): Promise<IndexEntry | null> {
  const names = await fsp.readdir(indexDir()).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const entries = await readSessionIndex(name.slice(0, -".jsonl".length));
    let hit: IndexEntry | undefined;
    for (const e of entries) if (e.toolCallId === toolCallId) hit = e; // last line wins
    if (hit) return hit;
  }
  return null;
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
        if (await fsp.stat(transcript).then((s) => s.isFile()).catch(() => false)) out.push(transcript);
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

/**
 * Resolve one command's index entry. The given session is tried first, then
 * every session index, then the command text recovers a drifted id from the
 * session transcript(s).
 */
export async function resolveEntry(sessionId: string, toolCallId: string, command?: string): Promise<IndexEntry | null> {
  const own = await readSessionIndex(sessionId);
  const hit = own.find((e) => e.toolCallId === toolCallId);
  if (hit) return hit;
  const byId = await entryById(toolCallId);
  if (byId) return byId;
  if (command) {
    for (const id of await findToolCallIdsByCommand(sessionId, command)) {
      if (id === toolCallId) continue;
      const recovered = await entryById(id);
      if (recovered) return recovered;
    }
  }
  return null;
}
