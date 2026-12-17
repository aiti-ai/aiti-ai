/**
 * use-search-history — the React side of the shared search-box history.
 *
 * Wraps the local store (`search-history`) and the host KV transport
 * (`search-history-sync`): the local copy is instant, the server copy follows the
 * user across browsers, and every call fails soft (an older host without `/api/kv`
 * simply leaves the local copy in charge). A search box supplies its storage key,
 * KV category and `apiUrl`; a per-project list can be selected with `root` (omit it
 * for a global-only box such as the session search).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  readSearchHistoryStore,
  writeSearchHistoryStore,
  visibleSearchHistory,
  recordSearchHistory,
  removeSearchHistory,
  clearSearchHistory,
  searchHistoryFromKv,
  mergeSearchHistory,
  searchHistoryKvOps,
  type SearchHistoryStore,
} from "./search-history.ts";
import { fetchSearchHistoryKv, writeSearchHistoryKv, clearSearchHistoryKv } from "./search-history-sync.ts";

export interface UseSearchHistoryOptions {
  /** The extension's `apiUrl` (host-shim); used for `/api/kv`. */
  apiUrl: (path: string) => string;
  /** localStorage key of this box's local copy. */
  storageKey: string;
  /** Host KV category (see `search-history-categories`). */
  category: string;
  /** Fetch/sync only while the surface is open (default true). */
  active?: boolean;
  /** Project root for the per-project list; omit for a global-only list. */
  root?: string;
}

export interface SearchHistoryApi {
  /** Visible list: the project's entries first, then global-only ones (or global only). */
  history: string[];
  /** Record a query (Enter / opening a result / closing the search). */
  remember: (query: string) => void;
  remove: (query: string) => void;
  clear: () => void;
}

export function useSearchHistory({ apiUrl, storageKey, category, active = true, root }: UseSearchHistoryOptions): SearchHistoryApi {
  const [store, setStore] = useState<SearchHistoryStore>(() => readSearchHistoryStore(storageKey));
  const storeRef = useRef(store);
  storeRef.current = store;
  const revRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);

  const apply = useCallback((next: SearchHistoryStore) => {
    storeRef.current = next;
    setStore(writeSearchHistoryStore(storageKey, next));
  }, [storageKey]);

  const push = useCallback(async (next: SearchHistoryStore) => {
    const res = await writeSearchHistoryKv(apiUrl, category, searchHistoryKvOps(next, root), revRef.current ?? 0);
    if (res?.ok) { revRef.current = res.rev; dirtyRef.current = false; return; }
    if (res && res.ok === false && res.conflict) {
      revRef.current = res.rev;
      const merged = mergeSearchHistory(storeRef.current, searchHistoryFromKv(res.values), "local");
      apply(merged);
      const retry = await writeSearchHistoryKv(apiUrl, category, searchHistoryKvOps(merged, root), res.rev);
      if (retry?.ok) { revRef.current = retry.rev; dirtyRef.current = false; return; }
      if (retry && retry.ok === false && retry.conflict) revRef.current = retry.rev;
    }
    dirtyRef.current = true;
  }, [apiUrl, category, root, apply]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void (async () => {
      const snapshot = await fetchSearchHistoryKv(apiUrl, category, controller.signal);
      if (!snapshot || controller.signal.aborted) return;
      revRef.current = snapshot.rev;
      if (snapshot.rev === 0) {
        // First use: seed the server from the local copy (if this box has anything).
        if (searchHistoryKvOps(storeRef.current, root).some((op) => op.op === "set")) void push(storeRef.current);
        return;
      }
      const server = searchHistoryFromKv(snapshot.values);
      if (dirtyRef.current) {
        const merged = mergeSearchHistory(storeRef.current, server, "local");
        apply(merged);
        void push(merged);
        return;
      }
      apply(server);
    })();
    return () => controller.abort();
  }, [active, apiUrl, category, root, apply, push]);

  const history = visibleSearchHistory(store, root);
  const remember = useCallback((query: string) => {
    const text = String(query ?? "").trim();
    if (!text) return;
    const next = recordSearchHistory(storeRef.current, text, root);
    if (next === storeRef.current) return;
    apply(next);
    void push(next);
  }, [apply, push, root]);
  const remove = useCallback((query: string) => {
    const next = removeSearchHistory(storeRef.current, query, root);
    if (next === storeRef.current) return;
    apply(next);
    void push(next);
  }, [apply, push, root]);
  const clear = useCallback(() => {
    apply(clearSearchHistory());
    revRef.current = 0;
    dirtyRef.current = false;
    void clearSearchHistoryKv(apiUrl, category).then((rev) => { if (rev !== null) revRef.current = rev; });
  }, [apiUrl, category, apply]);

  return { history, remember, remove, clear };
}