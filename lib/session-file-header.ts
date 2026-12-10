/**
 * Session-file header guard.
 *
 * pi discovers sessions by reading the **first line** of each `.jsonl` and treating it as a
 * `{"type":"session"}` header. A file whose first line is anything else (a message, a title, a
 * tool result) is invisible to discovery: the sidebar cannot list it, `--session <path>` refuses
 * to resume it, and the next open creates a blank same-id shell instead. We hit that twice —
 * once with a title written before the header (2026-11-29) and once with a detached wrapper's
 * file starting mid-stream (2026-12-10).
 *
 * This module is the fallback, not the fix: writers should emit the header themselves (that work
 * lives in the session writers). Where a file ended up headerless anyway, prepend one — but only
 * for files that are demonstrably not being written right now, because prepending is a
 * read-modify-rename and a live appender holds the old inode.
 *
 *   skipped-live   modified within `minIdleMs` (or between our stat and our read)
 *   missing        no such file
 *   ok             first line is already a session header
 *   repaired       header written, original bytes preserved after it
 *   skipped-unknown-id  filename carries no session id, so there is nothing to write
 *   failed         filesystem error (reported, never thrown)
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";

export interface EnsureSessionHeaderOptions {
  /** Reject files touched within this window (default 30s): a live appender owns the inode. */
  minIdleMs?: number;
  /** Clock injection for tests. */
  now?: () => number;
}

export type EnsureSessionHeaderResult =
  | "ok"
  | "repaired"
  | "skipped-live"
  | "skipped-unknown-id"
  | "missing"
  | "failed";

const DEFAULT_MIN_IDLE_MS = 30_000;
/** Enough for the header line of any real session file (ids, cwd, version). */
const HEAD_BYTES = 64 * 1024;
/** `2026-12-10T14-23-17-381Z_01a26056-4985-716f-ab5e-fd2bdec6568e.jsonl` */
const SESSION_ID_IN_NAME = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** The session id a pi-web/pi session file name carries, or null. */
export function sessionIdFromFileName(file: string): string | null {
  return SESSION_ID_IN_NAME.exec(file)?.[1]?.toLowerCase() ?? null;
}

/** Parse a session header out of a first line, or null when it is not one. */
export function parseSessionHeaderLine(line: string): { id: string; cwd?: string } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; id?: unknown; cwd?: unknown };
    if (parsed.type !== "session" || typeof parsed.id !== "string" || !parsed.id) return null;
    return { id: parsed.id, cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined };
  } catch {
    return null;
  }
}

/** First line of a file without reading the whole thing. */
function readFirstLine(file: string): string | null {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(HEAD_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    if (read <= 0) return "";
    const slice = buffer.subarray(0, read);
    const newline = slice.indexOf(0x0a);
    return (newline === -1 ? slice : slice.subarray(0, newline)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function ensureSessionHeader(file: string, options: EnsureSessionHeaderOptions = {}): EnsureSessionHeaderResult {
  const minIdleMs = options.minIdleMs ?? DEFAULT_MIN_IDLE_MS;
  const now = options.now ?? Date.now;

  let before;
  try {
    before = statSync(file);
  } catch {
    return "missing";
  }
  let firstLine: string | null;
  try {
    firstLine = readFirstLine(file);
  } catch {
    return "failed";
  }
  if (firstLine === null) return "failed";
  // A file that already carries its header is fine no matter how fresh it is — checking the
  // idle window first would report every live session as "skipped-live" and hide the answer.
  if (firstLine === "") return "skipped-unknown-id";
  if (parseSessionHeaderLine(firstLine)) return "ok";
  if (now() - before.mtimeMs < minIdleMs) return "skipped-live";

  const id = sessionIdFromFileName(file);
  if (!id) return "skipped-unknown-id";

  // Re-check the mtime: an appender may have written between our stat and our read, and a
  // rename under a live writer loses everything it appends afterwards.
  let body: Buffer;
  try {
    const after = statSync(file);
    if (after.mtimeMs !== before.mtimeMs || now() - after.mtimeMs < minIdleMs) return "skipped-live";
    // Keep the inode we measured: read through a fresh fd and confirm it is the same file.
    const fd = openSync(file, "r");
    try {
      if (fstatSync(fd).ino !== after.ino) return "skipped-live";
      body = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    return "failed";
  }

  const header = JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: new Date(before.mtimeMs).toISOString(),
  });
  // The cwd cannot be recovered from the bytes; pi treats a missing cwd as "unknown" and the
  // host resolves it from the directory name, which is strictly better than an invisible file.
  const temp = join(dirname(file), `.header-repair-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`);
  try {
    writeFileSync(temp, Buffer.concat([Buffer.from(header + "\n", "utf8"), body]), { mode: 0o600 });
    renameSync(temp, file);
    return "repaired";
  } catch {
    try {
      unlinkSync(temp);
    } catch {
      // Best effort; a stray temp file is harmless next to the session files.
    }
    return "failed";
  }
}

export interface RepairSessionHeadersOptions extends EnsureSessionHeaderOptions {
  /** Upper bound per run, so a boot never stalls on a large directory. */
  limit?: number;
}

export interface RepairSessionHeadersReport {
  scanned: number;
  repaired: string[];
  skippedLive: number;
  failed: string[];
}

/**
 * Walk `sessions/<project>/<file>.jsonl` and repair headerless files.
 *
 * Deliberately shallow (project dir + file) and bounded: this runs at boot, next to work that
 * matters more, and every file it touches is one pi would otherwise never see again.
 */
export function repairSessionHeaders(sessionsRoot: string, options: RepairSessionHeadersOptions = {}): RepairSessionHeadersReport {
  const limit = options.limit ?? 200;
  const report: RepairSessionHeadersReport = { scanned: 0, repaired: [], skippedLive: 0, failed: [] };

  let projects: string[];
  try {
    projects = readdirSync(sessionsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(sessionsRoot, e.name));
  } catch {
    return report;
  }

  for (const projectDir of projects) {
    let files: string[];
    try {
      files = readdirSync(projectDir).filter((name) => name.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const name of files) {
      if (report.scanned >= limit) return report;
      report.scanned += 1;
      const file = join(projectDir, name);
      const result = ensureSessionHeader(file, options);
      if (result === "repaired") report.repaired.push(file);
      else if (result === "skipped-live") report.skippedLive += 1;
      else if (result === "failed") report.failed.push(file);
    }
  }
  return report;
}