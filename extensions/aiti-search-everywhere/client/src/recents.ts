/**
 * recents — the "recently opened" list behind the palette's empty state
 * (VS Code Quick Open / IDEA recent files). Entries are serializable targets;
 * a provider can only appear here when it implements `openRecent`.
 */

import type { RecentEntry } from "./provider-api";

export const RECENTS_KEY = "aiti-search-everywhere:recent";
export const RECENTS_MAX = 8;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function isRecentEntry(value: unknown): value is RecentEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.providerId === "string"
    && typeof entry.id === "string"
    && typeof entry.title === "string"
    && typeof entry.at === "number"
    && Number.isFinite(entry.at)
    && "target" in entry;
}

/** Reads the list, dropping corrupt entries one by one (never throws). */
export function loadRecents(storage: StorageLike | null, key = RECENTS_KEY): RecentEntry[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecentEntry).slice(0, RECENTS_MAX);
  } catch {
    return [];
  }
}

/** Newest first, deduplicated by provider+id, capped. */
export function pushRecent(list: RecentEntry[], entry: RecentEntry, max = RECENTS_MAX): RecentEntry[] {
  return [entry, ...list.filter((item) => !(item.providerId === entry.providerId && item.id === entry.id))].slice(0, max);
}

export function saveRecents(storage: StorageLike | null, list: RecentEntry[], key = RECENTS_KEY): void {
  try {
    storage?.setItem(key, JSON.stringify(list.slice(0, RECENTS_MAX)));
  } catch {
    // Quota/private mode: recents are best-effort.
  }
}
