/**
 * use-search-history — the session search box's query history.
 *
 * The search spans every project, so it keeps a single global list (the shared store's
 * project buckets stay empty). The local copy is instant/offline; the host KV mirrors
 * it across browsers (`session.search-history`), with the same merge-on-409 policy as
 * the folder search box.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiUrl } from "../host-shim";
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
} from "@aiti-ai/ext-shared/search-history";
import { fetchSearchHistoryKv, writeSearchHistoryKv, clearSearchHistoryKv } from "@aiti-ai/ext-shared/search-history-sync";

const STORAGE_KEY = "session-manager:search-history";
const CATEGORY = "session.search-history";

export function useSearchHistory(active: boolean) {
  const [store, setStore] = useState<SearchHistoryStore>(() => readSearchHistoryStore(STORAGE_KEY));
  const storeRef = useRef(store);
  storeRef.current = store;
  const revRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);

  const apply = useCallback((next: SearchHistoryStore) => {
    storeRef.current = next;
    setStore(writeSearchHistoryStore(STORAGE_KEY, next));
  }, []);

  const push = useCallback(async (next: SearchHistoryStore) => {
    const res = await writeSearchHistoryKv(apiUrl, CATEGORY, searchHistoryKvOps(next), revRef.current ?? 0);
    if (res?.ok) { revRef.current = res.rev; dirtyRef.current = false; return; }
    if (res && res.conflict) {
      revRef.current = res.rev;
      const merged = mergeSearchHistory(storeRef.current, searchHistoryFromKv(res.values), "local");
      apply(merged);
      const retry = await writeSearchHistoryKv(apiUrl, CATEGORY, searchHistoryKvOps(merged), res.rev);
      if (retry?.ok) { revRef.current = retry.rev; dirtyRef.current = false; return; }
      if (retry && retry.conflict) revRef.current = retry.rev;
    }
    dirtyRef.current = true;
  }, [apply]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void (async () => {
      const snapshot = await fetchSearchHistoryKv(apiUrl, CATEGORY, controller.signal);
      if (!snapshot || controller.signal.aborted) return;
      revRef.current = snapshot.rev;
      if (snapshot.rev === 0) {
        if (searchHistoryKvOps(storeRef.current).some((op) => op.op === "set")) void push(storeRef.current);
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
  }, [active, apply, push]);

  const history = visibleSearchHistory(store);
  const remember = useCallback((query: string) => {
    const text = String(query ?? "").trim();
    if (!text) return;
    const next = recordSearchHistory(storeRef.current, text);
    if (next === storeRef.current) return;
    apply(next);
    void push(next);
  }, [apply, push]);
  const remove = useCallback((query: string) => {
    const next = removeSearchHistory(storeRef.current, query);
    if (next === storeRef.current) return;
    apply(next);
    void push(next);
  }, [apply, push]);
  const clear = useCallback(() => {
    apply(clearSearchHistory());
    revRef.current = 0;
    dirtyRef.current = false;
    void clearSearchHistoryKv(apiUrl, CATEGORY).then((rev) => { if (rev !== null) revRef.current = rev; });
  }, [apply]);

  return { history, remember, remove, clear };
}