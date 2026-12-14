/**
 * git-trace blacklist: when git calls on a work-tree time out (default 5s, configurable
 * in extman), blacklist that directory. The directory **and all of its parent dirs
 * (ancestors)** no longer qualify as trace roots; subdirectories/projects below it are
 * unaffected.
 *
 * Why ancestors: the root cause is an oversized work-tree, and a parent containing it
 * can only be bigger (~/repo already timed out, so ~/ and / certainly will); normal small
 * projects underneath should stay traceable.
 *
 * Persistence: <dataDir>/aiti-git-trace/state/blacklist.json (effective across sessions;
 * a corrupt file = empty list, so tracing may run at most once more and be re-blacklisted
 * instead of failing wholesale).
 */
import fs from "node:fs";
import path from "node:path";

export interface BlacklistEntry {
  /** Blacklisted work-tree root (absolute path) */
  path: string;
  /** Reason: git-timeout | manual | ... */
  reason: string;
  /** Elapsed ms that triggered it */
  ms?: number;
  /** Triggering command (truncated, for triage) */
  cmd?: string;
  sessionId?: string;
  ts: number;
}

const MAX_ENTRIES = 200;

export function blacklistFileFor(dataDir: string): string {
  return path.join(dataDir, "aiti-git-trace", "state", "blacklist.json");
}

function normalizeEntry(e: any): BlacklistEntry | null {
  if (!e || typeof e.path !== "string" || !e.path.trim()) return null;
  try {
    return {
      path: path.resolve(e.path),
      reason: String(e.reason || "unknown"),
      ...(Number.isFinite(Number(e.ms)) ? { ms: Number(e.ms) } : {}),
      ...(e.cmd ? { cmd: String(e.cmd).slice(0, 200) } : {}),
      ...(e.sessionId ? { sessionId: String(e.sessionId) } : {}),
      ts: Number(e.ts) || 0,
    };
  } catch {
    return null;
  }
}

export function readBlacklist(dataDir: string): BlacklistEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(blacklistFileFor(dataDir), "utf8"));
    const arr = Array.isArray(raw) ? raw : raw?.entries;
    if (!Array.isArray(arr)) return [];
    return arr.map(normalizeEntry).filter((e: BlacklistEntry | null): e is BlacklistEntry => !!e);
  } catch {
    return [];
  }
}

export function writeBlacklist(dataDir: string, entries: BlacklistEntry[]): void {
  const file = blacklistFileFor(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: entries.slice(-MAX_ENTRIES) }, null, 2));
  fs.renameSync(tmp, file);
}

/** Add/update one entry (deduped by path, newest wins); returns the updated list. Write errors propagate to the caller. */
export function addBlacklistEntry(
  dataDir: string,
  root: string,
  entry: Omit<BlacklistEntry, "path" | "ts"> & { ts?: number },
): BlacklistEntry[] {
  const p = path.resolve(root);
  const cur = readBlacklist(dataDir).filter((e) => e.path !== p);
  cur.push({ ...entry, path: p, ts: entry.ts ?? Date.now() });
  writeBlacklist(dataDir, cur);
  return cur;
}

/** Whether root is excluded: root equals a blacklisted dir, or root is an ancestor of one (parent chain). */
export function blacklistCovers(root: string, entries: BlacklistEntry[]): boolean {
  let r: string;
  try {
    r = path.resolve(root);
  } catch {
    return false;
  }
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  for (const e of entries) {
    const d = e.path;
    if (d === r || d.startsWith(prefix)) return true; // d is under r → r is an ancestor of d
  }
  return false;
}
