/**
 * pi-cmd-log store: append-only JSONL index per session, tee output files,
 * persistence of pi's own truncated-output temp files, lazy retention cleanup,
 * and multi-level readback.
 *
 * Layout (all under cmdLogsDir(), 0700 dirs / 0600 files):
 *   index/<sessionId>.jsonl   one JSON line per finalized bash call
 *   outputs/<id>.log          tee captures and persisted pi temp files
 *   live/<hash>.json          in-flight bash calls (tee paths, removed on end)
 *   .last-clean               cleanup marker (epoch ms)
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, promises as fsp } from "node:fs";
import { join } from "node:path";
import { cmdLogsDir, indexDir, liveDir, outputsDir } from "./paths.ts";
import { shellQuote } from "./wrap.ts";

export interface TeeLog {
  path: string;
  bytes: number;
}

/** A file the command redirected its own output into, persisted into outputs/. */
export interface RedirectLog extends TeeLog {
  /** Where the command wrote it (e.g. /tmp/build.log); the copy above outlives it. */
  source: string;
}

export interface CmdLogEntry {
  ts: string;
  sessionId: string;
  /** pi session display name, when the manager exposes one. */
  sessionName?: string;
  cwd: string;
  toolCallId: string;
  /** What the model asked for. */
  command: string;
  /**
   * What actually ran (tee-rewritten, or equal to command). Not persisted in
   * the index line: it duplicated `command` for most rows (~20% of the index)
   * and only the running call needs it (the live registry keeps it).
   */
  wrapped?: string;
  exitCode: number | null;
  isError: boolean;
  durationMs?: number;
  truncated: boolean;
  teeLogs: TeeLog[];
  /** Copies of the command's own output-redirect files (`cmd > log`), in command order. */
  redirectLogs?: RedirectLog[];
  /** pi's own temp file with the full output, when it truncated. */
  piTempFile?: string;
  /** Persistent copy of piTempFile made by this plugin. */
  savedOutput?: string;
  /** First part of the model-visible output. */
  outputPreview: string;
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const CLEAN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INDEX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OUTPUTS_MAX_BYTES = 500 * 1024 * 1024;
const OUTPUTS_MIN_KEEP = 50;
/** Per-tee-file cap; one huge command must not fill the disk. Env override wins. */
export const DEFAULT_MAX_TEE_BYTES = 100 * 1024 * 1024;

function maxTeeBytes(): number {
  const raw = process.env.PI_CMD_LOG_MAX_TEE_BYTES?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_TEE_BYTES;
}

/**
 * Bounded tee: stdin -> stdout unchanged, and at most <max> bytes into <file>.
 * A plain `tee` has no size limit, and capping with `head -c` upstream would
 * truncate what the model sees. Generated into the store's bin/ directory and
 * invoked with the pi runtime's own executable, so no extra dependency.
 */
const TEE_HELPER = `/**
 * Bounded tee for pi-cmd-log (generated file, do not edit).
 * Usage: <runtime> tee-capped.mjs <file> <maxBytes>
 * Passes stdin through to stdout unchanged; keeps at most <maxBytes> in <file>.
 */
import { openSync, writeSync, closeSync, statSync } from "node:fs";
const file = process.argv[2];
const max = Math.max(0, Number(process.argv[3]) || 0);
let kept = 0;
try { kept = statSync(file).size; } catch { kept = 0; }
let fd = -1;
if (max <= 0 || kept < max) { try { fd = openSync(file, "a"); } catch { fd = -1; } }
function closeLog() { if (fd >= 0) { try { closeSync(fd); } catch {} fd = -1; } }
process.stdin.on("data", (chunk) => {
  process.stdout.write(chunk);
  if (fd < 0) return;
  const take0 = max > 0 ? Math.min(chunk.length, max - kept) : chunk.length;
  let take = take0;
  let stop = max > 0 && kept + take0 >= max;
  if (stop && take0 > 0) {
    // UTF-8 boundary backoff: never end the file mid-character — walk back
    // over continuation bytes to the sequence lead and cut before it (the
    // withheld 1-3 bytes belong to the truncated character only).
    let lead = take0 - 1;
    let steps = 0;
    while (lead >= 0 && (chunk[lead] & 0xC0) === 0x80 && steps < 3) { lead--; steps++; }
    if (lead < 0) { take = 0; }
    else {
      const b = chunk[lead];
      const len = b >= 0xF0 ? 4 : b >= 0xE0 ? 3 : b >= 0xC0 ? 2 : 1;
      if (lead + len > take0) take = lead;
    }
    if (take < take0) stop = true;
  }
  if (take > 0) {
    try { writeSync(fd, chunk, 0, take); kept += take; } catch { closeLog(); }
  }
  if (stop) closeLog();
  if (max > 0 && kept >= max) closeLog();
});
process.stdin.on("end", closeLog);
process.stdin.on("error", closeLog);
process.stdout.on("error", () => { closeLog(); process.exit(0); });
`;

const TEE_HELPER_HASH = createHash("sha1").update(TEE_HELPER).digest("hex").slice(0, 12);

/** Versioned helper path: a new template lands in a NEW file, so long-running
 *  children holding an old in-memory template can never overwrite the new one
 *  (the write-back race that kept stale helpers alive across upgrades). */
export function teeHelperPath(): string {
  return join(cmdLogsDir(), "bin", `tee-capped.${TEE_HELPER_HASH}.mjs`);
}

/** The tee stage injected into a command: bounded, one file per insertion. */
export function boundedTeeCommand(logPath: string): string {
  return `${shellQuote(process.execPath)} ${shellQuote(teeHelperPath())} ${shellQuote(logPath)} ${maxTeeBytes()}`;
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return cleaned || "unknown";
}

let teeHelperReadyFor = "";

export async function ensureDirs(): Promise<void> {
  await fsp.mkdir(indexDir(), { recursive: true, mode: DIR_MODE });
  await fsp.mkdir(outputsDir(), { recursive: true, mode: DIR_MODE });
  await fsp.mkdir(liveDir(), { recursive: true, mode: DIR_MODE });
  await fsp.mkdir(join(cmdLogsDir(), "bin"), { recursive: true, mode: DIR_MODE });
  const helper = teeHelperPath();
  if (teeHelperReadyFor === helper) return;
  let current = "";
  try { current = await fsp.readFile(helper, "utf8"); } catch { /* absent */ }
  if (current !== TEE_HELPER) await fsp.writeFile(helper, TEE_HELPER, { mode: FILE_MODE });
  teeHelperReadyFor = helper;
}

// ── live registry: what is running right now ────────────────────────────────
// One JSON file per in-flight bash call, written on tool_call. It is NOT
// removed on tool_execution_end: the same TTL cleanup that drops crashed
// leftovers also drops finished ones, so there is exactly one reclamation
// path (a reader only consults it while the command is running).
// Readers (the aiti-cmd viewer) resolve the file by the same hash, so a
// running command's tee logs are discoverable before any index line exists.

export interface LiveEntry {
  ts: string;
  sessionId: string;
  toolCallId: string;
  command: string;
  wrapped: string;
  teePaths: string[];
  /** Output-redirect files of the command (`cmd > log`), read live while it runs. */
  redirectPaths?: string[];
}

const LIVE_TTL_MS = 24 * 60 * 60 * 1000;

/** Stable file name for a toolCallId (readers compute the same hash). */
export function liveFileName(toolCallId: string): string {
  return `${createHash("sha1").update(String(toolCallId)).digest("hex").slice(0, 16)}.json`;
}

export function livePath(toolCallId: string): string {
  return join(liveDir(), liveFileName(toolCallId));
}

export async function writeLive(entry: LiveEntry): Promise<void> {
  await ensureDirs();
  await fsp.writeFile(livePath(entry.toolCallId), JSON.stringify(entry), { mode: FILE_MODE });
}

/** Live entries of one session (running commands; TTL-reclaimed, so stale ones may linger). */
export async function readLiveEntries(sessionId: string): Promise<LiveEntry[]> {
  const out: LiveEntry[] = [];
  const names = await fsp.readdir(liveDir()).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const entry = JSON.parse(await fsp.readFile(join(liveDir(), name), "utf8")) as LiveEntry;
      if (String(entry.sessionId) === sessionId) out.push(entry);
    } catch {
      /* torn or vanished */
    }
  }
  return out;
}

/** New tee log path for one insertion. */
export function newTeePath(seq: number): string {
  const id = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}-${seq}`;
  return join(outputsDir(), `${id}.log`);
}

/** New managed log path for one rewritten /dev/null output redirect. */
export function newDevNullPath(seq: number): string {
  const id = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}-${seq}`;
  return join(outputsDir(), `devnull-${id}.log`);
}

/**
 * Seed a fresh tee log with its annotation header; the captured stream is
 * appended after it. Everything after the separator line stays byte-raw, so a
 * binary capture is recoverable by cutting at the separator.
 */
export async function seedTeeLog(path: string, header: string): Promise<void> {
  await fsp.writeFile(path, header, { mode: FILE_MODE, flag: "w" });
}

/** Deterministic persistent path for a pi temp file copy. */
export function plannedPersistPath(toolCallId: string): string {
  const hash = createHash("sha1").update(toolCallId).digest("hex").slice(0, 12);
  return join(outputsDir(), `pi-${Date.now().toString(36)}-${hash}.log`);
}

/** Persistent copy path for the seq-th output-redirect file of one command. */
export function plannedRedirectPath(toolCallId: string, seq: number): string {
  const hash = createHash("sha1").update(`${toolCallId}:${seq}`).digest("hex").slice(0, 12);
  return join(outputsDir(), `redirect-${Date.now().toString(36)}-${hash}.log`);
}

/** Copy pi's temp file; failures are swallowed (the index still points at the source). */
export async function copyPiTempFile(src: string, dest: string): Promise<void> {
  try {
    await fsp.copyFile(src, dest);
    await fsp.chmod(dest, FILE_MODE);
  } catch {
    /* best effort: /tmp may already be gone, disk may be full */
  }
}

/**
 * Persist the command's own output-redirect files into outputs/ (the originals
 * may live in /tmp and vanish). Missing or unreadable sources are skipped; a
 * failed copy keeps the original path so the log is still readable now.
 */
export async function persistRedirectLogs(toolCallId: string, sources: string[]): Promise<RedirectLog[]> {
  const out: RedirectLog[] = [];
  for (const [i, source] of sources.entries()) {
    const st = await fsp.stat(source).catch(() => null);
    if (!st?.isFile()) continue;
    const dest = plannedRedirectPath(toolCallId, i);
    try {
      await fsp.copyFile(source, dest);
      await fsp.chmod(dest, FILE_MODE);
      out.push({ path: dest, bytes: st.size, source });
    } catch {
      out.push({ path: source, bytes: st.size, source });
    }
  }
  return out;
}

export async function statTeeLogs(paths: string[]): Promise<TeeLog[]> {
  const out: TeeLog[] = [];
  for (const path of paths) {
    try {
      const st = await fsp.stat(path);
      out.push({ path, bytes: st.size });
    } catch {
      out.push({ path, bytes: 0 });
    }
  }
  return out;
}

// One writer chain per process: parallel tool calls must not interleave lines.
let writeChain: Promise<void> = Promise.resolve();

export function appendIndex(entry: CmdLogEntry): Promise<void> {
  const file = join(indexDir(), `${safeSegment(entry.sessionId)}.jsonl`);
  // `wrapped` is live-only (see CmdLogEntry): drop it from the persisted line.
  const persisted: CmdLogEntry = { ...entry };
  delete persisted.wrapped;
  const line = `${JSON.stringify(persisted)}\n`;
  writeChain = writeChain
    .then(async () => {
      await ensureDirs();
      await fsp.appendFile(file, line, { mode: FILE_MODE });
    })
    .catch(() => {
      /* logging must never break the tool call */
    });
  return writeChain;
}

/** Read one session's index; malformed/partial lines are skipped. */
export async function readIndex(sessionId: string): Promise<CmdLogEntry[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(join(indexDir(), `${safeSegment(sessionId)}.jsonl`), "utf8");
  } catch {
    return [];
  }
  const entries: CmdLogEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") entries.push(parsed as CmdLogEntry);
    } catch {
      /* crash-torn half line */
    }
  }
  return entries;
}

export interface Readback {
  content: string;
  source: "tee" | "pi-temp" | "preview";
  paths: string[];
}

/** Three-level readback: tee captures > persisted pi temp file > preview. */
export async function readback(entry: CmdLogEntry): Promise<Readback> {
  const teePaths = (entry.teeLogs ?? []).map((t) => t.path).filter((p) => existsSync(p));
  if (teePaths.length) {
    const parts: string[] = [];
    for (const path of teePaths) {
      try {
        parts.push(await fsp.readFile(path, "utf8"));
      } catch {
        /* unreadable file: skip */
      }
    }
    if (parts.length) return { content: parts.join(""), source: "tee", paths: teePaths };
  }
  if (entry.savedOutput && existsSync(entry.savedOutput)) {
    try {
      return { content: await fsp.readFile(entry.savedOutput, "utf8"), source: "pi-temp", paths: [entry.savedOutput] };
    } catch {
      /* fall through */
    }
  }
  // Before the async copy lands (or when it failed), pi's own temp file may still exist.
  if (entry.piTempFile && existsSync(entry.piTempFile)) {
    try {
      return { content: await fsp.readFile(entry.piTempFile, "utf8"), source: "pi-temp", paths: [entry.piTempFile] };
    } catch {
      /* fall through */
    }
  }
  return { content: entry.outputPreview ?? "", source: "preview", paths: [] };
}

/** Lazy retention: at most once per CLEAN_INTERVAL_MS, triggered by index writes. */
export async function cleanupIfDue(now = Date.now()): Promise<boolean> {
  const marker = join(cmdLogsDir(), ".last-clean");
  try {
    const last = Number(await fsp.readFile(marker, "utf8"));
    if (Number.isFinite(last) && now - last < CLEAN_INTERVAL_MS) return false;
  } catch {
    /* first run */
  }
  await ensureDirs();
  await fsp.writeFile(marker, String(now), { mode: FILE_MODE });

  // Stale-version helpers: keep only the file for the CURRENT template hash —
  // old children may have written older hashes back over time.
  const binDir = join(cmdLogsDir(), "bin");
  const currentHelper = `tee-capped.${TEE_HELPER_HASH}.mjs`;
  for (const name of await fsp.readdir(binDir).catch(() => [] as string[])) {
    if (name.startsWith("tee-capped.") && name !== currentHelper) {
      await fsp.rm(join(binDir, name), { force: true }).catch(() => {});
    }
  }

  // Index files older than the TTL.
  for (const name of await fsp.readdir(indexDir()).catch(() => [] as string[])) {
    const path = join(indexDir(), name);
    const st = await fsp.stat(path).catch(() => null);
    if (st && now - st.mtimeMs > INDEX_TTL_MS) await fsp.rm(path, { force: true });
  }

  // Stale live entries (crashed processes never removed them).
  for (const name of await fsp.readdir(liveDir()).catch(() => [] as string[])) {
    const path = join(liveDir(), name);
    const st = await fsp.stat(path).catch(() => null);
    if (st && now - st.mtimeMs > LIVE_TTL_MS) await fsp.rm(path, { force: true });
  }

  // Outputs over the size budget: oldest first, always keep the newest N.
  const files: { path: string; size: number; mtimeMs: number }[] = [];
  for (const name of await fsp.readdir(outputsDir()).catch(() => [] as string[])) {
    const path = join(outputsDir(), name);
    const st = await fsp.stat(path).catch(() => null);
    if (st?.isFile()) files.push({ path, size: st.size, mtimeMs: st.mtimeMs });
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let total = files.reduce((sum, f) => sum + f.size, 0);
  let idx = 0;
  while (total > OUTPUTS_MAX_BYTES && files.length - idx > OUTPUTS_MIN_KEEP) {
    await fsp.rm(files[idx].path, { force: true });
    total -= files[idx].size;
    idx++;
  }
  return true;
}
