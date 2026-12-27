/**
 * In-process history snapshot for external sessions.
 *
 * A host switch can leave a live wrapper whose newly attached handle replays
 * only part of the session. Preserve the full history captured during the
 * switch and let read routes prefer it while the handle's copy is shorter.
 * Keyed by every id spelling (native / composite); process-local and disposable.
 */
declare global {
  var __sessionHistoryCache: Map<string, unknown[]> | undefined;
}

function cache(): Map<string, unknown[]> {
  if (!globalThis.__sessionHistoryCache) globalThis.__sessionHistoryCache = new Map();
  return globalThis.__sessionHistoryCache;
}

export function rememberSessionHistory(ids: string[], messages: unknown[]): void {
  if (!messages.length) return;
  for (const id of ids) {
    if (id) cache().set(id, messages.slice());
  }
}

export function cachedSessionHistory(ids: string[]): unknown[] | undefined {
  let best: unknown[] | undefined;
  for (const id of ids) {
    if (!id) continue;
    const value = cache().get(id);
    if (value && (!best || value.length > best.length)) best = value;
  }
  return best;
}

export function clearSessionHistory(ids: string[]): void {
  for (const id of ids) {
    if (id) cache().delete(id);
  }
}

/**
 * Prefer a switch-time snapshot only while the live handle's full history is shorter
 * than the snapshot. Comparing against the returned page size instead made a paged
 * tail lose to every snapshot, freezing the detail route on old history after the
 * handle had caught up and appended newer turns.
 */
export function preferCachedHistory<T extends {
  messages: unknown[];
  entryIds: string[];
  oldestEntryId: string | null;
  hasMore: boolean;
  totalCount: number;
}>(cached: unknown[] | undefined, page: T): T {
  if (!cached || cached.length <= page.totalCount) return page;
  return {
    ...page,
    messages: cached as T["messages"],
    entryIds: cached.map((_, index) => `cached-${index}`),
    hasMore: false,
    oldestEntryId: null,
    totalCount: cached.length,
  };
}
