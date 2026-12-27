/**
 * Client-side backend model catalog cache (localStorage, slotted by provider type).
 *
 * Motivation (2026-11-30): the new-session page fetches the selected backend's
 * static catalog (`GET /api/session-backends?provider=<type>`) on every mount.
 * Over the public internet the round trip measures 0.6~5.8s (same numbers that
 * motivated lib/models-client-cache.ts), and the server may additionally be
 * running a background availability probe — meanwhile the model picker sat on
 * "loading". Same stale-while-revalidate contract: loadModels replays the cached
 * catalog synchronously on mount, then overwrites it when the network result
 * arrives. Server-empty answers never clobber a replayed cache (an empty
 * catalog usually means the background probe has not landed yet; the manual
 * "refresh models" button stays the authoritative escape).
 *
 * Cached content is display data only (model id/provider/label/hint/badge, the
 * same shape as the route's models array; no keys, no local paths). Best-effort
 * storage: unavailable storage/quota overrun/corruption all degrade silently;
 * a slot over MAX_BYTES is not written (guards against abnormal bloat).
 *
 * Invalidation: MAX_ENTRIES full → LRU eviction by last-write; slots older than
 * MAX_AGE_MS read as missing (and are removed on the spot); only non-empty
 * catalogs are ever written.
 */

const KEY_PREFIX = "pi-web:backend-models-cache:";
const INDEX_KEY = `${KEY_PREFIX}__index__`;
/** A slot older than this is considered invalid (matches lib/models-client-cache.ts). */
export const BACKEND_MODELS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Maximum number of provider slots kept (LRU eviction). */
export const BACKEND_MODELS_CACHE_MAX_ENTRIES = 8;
/** Per-slot serialization cap: nothing larger is written. */
export const BACKEND_MODELS_CACHE_MAX_BYTES = 128 * 1024;

/** Display-only catalog row (same shape as GET /api/session-backends?provider= models). */
export interface CachedBackendModel {
  id: string;
  provider: string;
  label?: string;
  hint?: string;
  disabled?: boolean;
  badge?: { en: string; zh: string };
  contextWindow?: number;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function cacheKeyFor(providerType: string): string {
  return `${KEY_PREFIX}${providerType}`;
}

function readIndex(storage: StorageLike): Record<string, number> {
  try {
    const raw = storage.getItem(INDEX_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function removeSlot(storage: StorageLike, providerType: string, index: Record<string, number>): void {
  try {
    storage.removeItem(cacheKeyFor(providerType));
  } catch {
    // ignore
  }
  delete index[providerType];
}

function pruneIndex(storage: StorageLike, index: Record<string, number>): void {
  const keys = Object.keys(index);
  if (keys.length <= BACKEND_MODELS_CACHE_MAX_ENTRIES) return;
  keys
    .sort((a, b) => (index[a] ?? 0) - (index[b] ?? 0))
    .slice(0, keys.length - BACKEND_MODELS_CACHE_MAX_ENTRIES)
    .forEach((key) => removeSlot(storage, key, index));
}

/** Minimal per-row shape validation: callers always get usable rows. */
function isUsableRow(value: unknown): value is CachedBackendModel {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<CachedBackendModel>;
  return typeof row.id === "string" && row.id !== "" && typeof row.provider === "string" && row.provider !== "";
}

/**
 * Reads and replays the cached catalog for a provider type.
 * Missing/expired/corrupt/empty → [] (never null: callers just check length).
 */
export function readBackendModels(providerType: string, storage: StorageLike | null = getBrowserStorage()): CachedBackendModel[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(cacheKeyFor(providerType));
    if (!raw) return [];
    const entry = JSON.parse(raw) as { savedAt?: unknown; data?: unknown };
    const savedAt = typeof entry?.savedAt === "number" ? entry.savedAt : 0;
    if (!Array.isArray(entry?.data)) return [];
    if (Date.now() - savedAt > BACKEND_MODELS_CACHE_MAX_AGE_MS) {
      const index = readIndex(storage);
      removeSlot(storage, providerType, index);
      try {
        storage.setItem(INDEX_KEY, JSON.stringify(index));
      } catch {
        // ignore
      }
      return [];
    }
    const rows = (entry.data as unknown[]).filter(isUsableRow);
    return rows.length ? rows : [];
  } catch {
    return [];
  }
}

/**
 * Writes the cache for a provider type (overwrites the old value). Empty
 * catalogs are never written (an empty answer is a probe-in-flight state, not a
 * catalog worth replaying). Quota overrun/unavailable storage are silently
 * ignored.
 */
export function writeBackendModels(
  providerType: string,
  models: CachedBackendModel[],
  storage: StorageLike | null = getBrowserStorage(),
): void {
  if (!storage) return;
  const rows = models.filter(isUsableRow);
  if (!rows.length) return;
  try {
    const payload = JSON.stringify({ savedAt: Date.now(), data: rows });
    if (payload.length > BACKEND_MODELS_CACHE_MAX_BYTES) return;
    storage.setItem(cacheKeyFor(providerType), payload);
    const index = readIndex(storage);
    index[providerType] = Date.now();
    pruneIndex(storage, index);
    storage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    // quota / private mode / unavailable — the cache is best-effort
  }
}

/** Clears all slots (used on explicit "the cache is wrong" surfaces, e.g. backend rescan). */
export function clearBackendModels(storage: StorageLike | null = getBrowserStorage()): void {
  if (!storage) return;
  try {
    const index = readIndex(storage);
    for (const key of Object.keys(index)) {
      try {
        storage.removeItem(cacheKeyFor(key));
      } catch {
        // ignore
      }
    }
    storage.removeItem(INDEX_KEY);
  } catch {
    // ignore
  }
}
