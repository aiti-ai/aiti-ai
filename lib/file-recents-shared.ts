/**
 * Pure MRU rules for the right-dock "recent files / folders" list.
 *
 * The server owns the list (pi-web-file-recents.json); the browser only keeps
 * the response in memory. Everything here is side-effect free so the same
 * rules can be unit-tested without touching the filesystem.
 */

export type RecentKind = "file" | "folder";

export interface RecentEntry {
  path: string;
  kind: RecentKind;
  at: number;
  /** Reserved for a future "current workspace first" ordering; not written in v1. */
  cwd?: string;
}

export type RecentInput = Pick<RecentEntry, "path" | "kind"> & { cwd?: string };

export const FILE_RECENTS_CAP = 40;
export const FILE_RECENTS_MAX_PATH = 4096;
export const FILE_RECENTS_MAX_BYTES = 256 * 1024;
export const FILE_RECENTS_VERSION = 1;

export interface FileRecentsDocument {
  version: number;
  entries: RecentEntry[];
}

/** Separator-agnostic comparison form; the original path is kept for display. */
export function normalizeRecentPath(path: string): string {
  const normalized = String(path || "").trim().replace(/[\\/]+/g, "/");
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

/**
 * Comparison form: Windows drive letters are case-insensitive, POSIX paths
 * are not. Lowercasing the whole path would merge two distinct Linux files.
 */
function comparisonPath(path: string): string {
  const normalized = normalizeRecentPath(path);
  // Windows paths (drive or UNC) are case-insensitive throughout; POSIX is not.
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized;
}

/** One entry per path per kind. */
export function recentKey(kind: RecentKind, path: string): string {
  return `${kind}\u0000${comparisonPath(path)}`;
}

export function isRecentKind(value: unknown): value is RecentKind {
  return value === "file" || value === "folder";
}

export function isValidRecentInput(value: unknown): value is RecentInput {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.path === "string"
    && item.path.length > 0
    && item.path.length <= FILE_RECENTS_MAX_PATH
    && isRecentKind(item.kind)
    && (item.cwd === undefined || (typeof item.cwd === "string" && item.cwd.length <= FILE_RECENTS_MAX_PATH));
}

/** Missing, corrupt or from a newer/older shape: start from an empty list. */
export function parseRecentDocument(text: string | undefined): FileRecentsDocument {
  if (!text) return { version: FILE_RECENTS_VERSION, entries: [] };
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== "object") return { version: FILE_RECENTS_VERSION, entries: [] };
    const doc = raw as Record<string, unknown>;
    if (!Array.isArray(doc.entries)) return { version: FILE_RECENTS_VERSION, entries: [] };
    const parsed: RecentEntry[] = [];
    for (const item of doc.entries) {
      if (!isValidRecentInput(item)) continue;
      const record = item as RecentInput & { at?: unknown };
      if (typeof record.at !== "number" || !Number.isFinite(record.at)) continue;
      parsed.push({
        path: normalizeRecentPath(record.path),
        kind: record.kind,
        at: record.at,
        ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
      });
    }
    // Duplicates from a hand-edited file keep the newest timestamp.
    const seen = new Set<string>();
    const entries = sortRecents(parsed).filter((entry) => {
      const key = recentKey(entry.kind, entry.path);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { version: FILE_RECENTS_VERSION, entries: entries.slice(0, FILE_RECENTS_CAP) };
  } catch {
    return { version: FILE_RECENTS_VERSION, entries: [] };
  }
}

export function sortRecents(entries: readonly RecentEntry[]): RecentEntry[] {
  return [...entries].sort((a, b) => b.at - a.at || a.path.localeCompare(b.path));
}

/** MRU upsert: a hit is refreshed in place at the head; a miss is prepended. */
export function applyRecent(entries: readonly RecentEntry[], input: RecentInput, now = Date.now()): RecentEntry[] {
  const key = recentKey(input.kind, input.path);
  const entry: RecentEntry = {
    path: normalizeRecentPath(input.path),
    kind: input.kind,
    at: now,
    ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
  };
  return [entry, ...entries.filter((old) => recentKey(old.kind, old.path) !== key)].slice(0, FILE_RECENTS_CAP);
}

/** path alone removes both kinds; kind narrows the removal. */
export function forgetRecent(
  entries: readonly RecentEntry[],
  path: string,
  kind?: RecentKind,
): RecentEntry[] {
  const key = comparisonPath(path);
  return entries.filter((entry) =>
    comparisonPath(entry.path) !== key || (kind !== undefined && entry.kind !== kind));
}

export function serializeRecents(entries: readonly RecentEntry[]): string {
  return `${JSON.stringify({ version: FILE_RECENTS_VERSION, entries }, null, 2)}\n`;
}

/** Never let a hand-edited file grow past the cap; drop oldest entries first. */
export function trimRecentsToBytes(entries: readonly RecentEntry[]): RecentEntry[] {
  const result = sortRecents(entries);
  while (result.length > 0 && Buffer.byteLength(serializeRecents(result), "utf8") > FILE_RECENTS_MAX_BYTES) {
    result.pop();
  }
  return result;
}
