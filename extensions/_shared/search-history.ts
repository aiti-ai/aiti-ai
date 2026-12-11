/**
 * search-history.ts — recent queries of a search box (the VS Code search-box analogue),
 * kept twice: in localStorage (instant, offline) and in the host's generic KV (`/api/kv`)
 * so another browser sees them too. Shared by the folder search box (per project + global)
 * and the session search (global): the caller supplies its storage key and KV category.
 *
 * One list per project root plus one global list. The visible list is the project's
 * entries, newest first, then the global entries it does not already hold. A web app
 * is never useful offline for long, so the server stays authoritative once it has any
 * revision; local entries written before the first sync seed it.
 */

export const SEARCH_HISTORY_GLOBAL_KEY = "global";
export const SEARCH_HISTORY_PROJECT_PREFIX = "project:";
/** Most entries one list keeps (the merged view is capped separately). */
export const SEARCH_HISTORY_MAX = 20;
export const SEARCH_HISTORY_VISIBLE_MAX = 30;
export const SEARCH_HISTORY_MAX_PROJECTS = 50;
const QUERY_MAX = 200;
/** The host refuses longer map keys; a root beyond it falls back to the global list. */
export const SEARCH_HISTORY_KV_KEY_MAX = 256;

export interface SearchHistoryStore {
  version: 1;
  global: string[];
  /** Keyed by the trailing-slash-free project root. */
  projects: Record<string, string[]>;
}

export interface HistoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface HistoryWalk {
  index: number;
  draft: string;
}

export type SearchHistoryKvOp =
  | { op: "set"; key: string; value: unknown }
  | { op: "delete"; key: string };

function defaultStorage(): HistoryStorage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null; // private mode / sandboxed frame
  }
}

function normalizeQuery(query: unknown): string {
  if (typeof query !== "string") return "";
  return query.replace(/\s+/g, " ").trim().slice(0, QUERY_MAX);
}

/** Trailing separators dropped; the same root text keys the project list everywhere. */
export function normalizeRoot(root: unknown): string {
  if (typeof root !== "string") return "";
  let out = root.trim();
  // linear loop instead of /[\\/]+$/ replace (polynomial backtracking on long separator runs)
  while (out.endsWith("/") || out.endsWith("\\")) out = out.slice(0, -1);
  return out;
}

function capList(list: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const item of list) {
    const q = normalizeQuery(item);
    if (!q || out.includes(q)) continue;
    out.push(q);
    if (out.length >= SEARCH_HISTORY_MAX) break;
  }
  return out;
}

function emptyStore(): SearchHistoryStore {
  return { version: 1, global: [], projects: {} };
}

function normalizeStore(raw: unknown): SearchHistoryStore {
  // Legacy shape: a plain string[] of queries.
  if (Array.isArray(raw)) return { version: 1, global: capList(raw), projects: {} };
  if (!raw || typeof raw !== "object") return emptyStore();
  const record = raw as Record<string, unknown>;
  const store = emptyStore();
  store.global = capList(Array.isArray(record.global) ? record.global : []);
  const projects = record.projects;
  if (projects && typeof projects === "object" && !Array.isArray(projects)) {
    for (const [key, value] of Object.entries(projects as Record<string, unknown>)) {
      const root = normalizeRoot(key);
      if (!root || !Array.isArray(value)) continue;
      const list = capList(value);
      if (list.length === 0) continue;
      store.projects[root] = list;
      if (Object.keys(store.projects).length >= SEARCH_HISTORY_MAX_PROJECTS) break;
    }
  }
  return store;
}

/** Local copy; malformed data reads as empty. */
export function readSearchHistoryStore(storageKey: string, storage: HistoryStorage | null = defaultStorage()): SearchHistoryStore {
  if (!storage || !storageKey) return emptyStore();
  try {
    return normalizeStore(JSON.parse(storage.getItem(storageKey) ?? "null"));
  } catch {
    return emptyStore();
  }
}

/** Persists the store; returns what was written (fails soft when storage is blocked). */
export function writeSearchHistoryStore(storageKey: string, store: SearchHistoryStore, storage: HistoryStorage | null = defaultStorage()): SearchHistoryStore {
  try { storage?.setItem(storageKey, JSON.stringify(store)); } catch { /* quota / private mode */ }
  return store;
}

/** Project entries first, then global entries the project does not already hold. */
export function visibleSearchHistory(store: SearchHistoryStore, root?: string): string[] {
  const project = store.projects[normalizeRoot(root)] ?? [];
  const merged: string[] = [];
  for (const q of project) if (!merged.includes(q)) merged.push(q);
  for (const q of store.global) if (!merged.includes(q)) merged.push(q);
  return merged.slice(0, SEARCH_HISTORY_VISIBLE_MAX);
}

/** The query entered in this project: it leads both lists. */
export function recordSearchHistory(store: SearchHistoryStore, query: string, root?: string): SearchHistoryStore {
  const q = normalizeQuery(query);
  if (!q) return store;
  const next: SearchHistoryStore = { version: 1, global: capList([q, ...store.global]), projects: { ...store.projects } };
  const projectRoot = normalizeRoot(root);
  if (projectRoot) {
    next.projects[projectRoot] = capList([q, ...(store.projects[projectRoot] ?? [])]);
    if (Object.keys(next.projects).length > SEARCH_HISTORY_MAX_PROJECTS) {
      // Oldest inserted project (beyond the current root) gives way.
      for (const key of Object.keys(next.projects)) {
        if (key !== projectRoot) { delete next.projects[key]; break; }
      }
    }
  }
  return next;
}

/** Removes one entry from the project list and the global list. */
export function removeSearchHistory(store: SearchHistoryStore, query: string, root?: string): SearchHistoryStore {
  const q = normalizeQuery(query);
  if (!q) return store;
  const projectRoot = normalizeRoot(root);
  const global = store.global.filter((item) => item !== q);
  const project = projectRoot ? (store.projects[projectRoot] ?? []).filter((item) => item !== q) : [];
  if (global.length === store.global.length && (!projectRoot || project.length === (store.projects[projectRoot] ?? []).length)) return store;
  const projects = { ...store.projects };
  if (projectRoot) {
    if (project.length) projects[projectRoot] = project;
    else delete projects[projectRoot];
  }
  return { version: 1, global, projects };
}

export function clearSearchHistory(): SearchHistoryStore {
  return emptyStore();
}

/** Server values → store: `global` plus `project:<root>` arrays. */
export function searchHistoryFromKv(values: Record<string, unknown>): SearchHistoryStore {
  const store = emptyStore();
  store.global = capList(Array.isArray(values[SEARCH_HISTORY_GLOBAL_KEY]) ? values[SEARCH_HISTORY_GLOBAL_KEY] : []);
  for (const [key, value] of Object.entries(values)) {
    if (!key.startsWith(SEARCH_HISTORY_PROJECT_PREFIX) || !Array.isArray(value)) continue;
    const root = normalizeRoot(key.slice(SEARCH_HISTORY_PROJECT_PREFIX.length));
    if (!root) continue;
    const list = capList(value);
    if (list.length === 0) continue;
    store.projects[root] = list;
    if (Object.keys(store.projects).length >= SEARCH_HISTORY_MAX_PROJECTS) break;
  }
  return store;
}

function mergeLists(local: readonly string[], server: readonly string[]): string[] {
  return capList([...local, ...server]);
}

/** Union of two stores; `prefer` decides which side leads each list. */
export function mergeSearchHistory(
  local: SearchHistoryStore,
  server: SearchHistoryStore,
  prefer: "local" | "server",
): SearchHistoryStore {
  const [first, second] = prefer === "local" ? [local, server] : [server, local];
  const store = emptyStore();
  store.global = mergeLists(first.global, second.global);
  const roots = new Set([...Object.keys(first.projects), ...Object.keys(second.projects)]);
  for (const root of roots) {
    const list = mergeLists(first.projects[root] ?? [], second.projects[root] ?? []);
    if (list.length) store.projects[root] = list;
    if (Object.keys(store.projects).length >= SEARCH_HISTORY_MAX_PROJECTS) break;
  }
  return store;
}

/** KV ops writing the global list and this project's list (empty lists delete their key). */
export function searchHistoryKvOps(store: SearchHistoryStore, root?: string): SearchHistoryKvOp[] {
  const ops: SearchHistoryKvOp[] = [];
  if (store.global.length) ops.push({ op: "set", key: SEARCH_HISTORY_GLOBAL_KEY, value: store.global });
  else ops.push({ op: "delete", key: SEARCH_HISTORY_GLOBAL_KEY });
  const projectRoot = normalizeRoot(root);
  if (projectRoot) {
    const key = SEARCH_HISTORY_PROJECT_PREFIX + projectRoot;
    if (key.length <= SEARCH_HISTORY_KV_KEY_MAX) {
      const list = store.projects[projectRoot] ?? [];
      ops.push(list.length ? { op: "set", key, value: list } : { op: "delete", key });
    }
  }
  return ops;
}

/**
 * One step over `history` (null = not browsing, `index` -1 = past the newest entry).
 * Up from the draft shows the newest entry; Down past the newest restores the draft.
 * Returns null when the walk cannot move (empty history, Down from the draft).
 */
export function stepSearchHistory(
  history: readonly string[],
  current: string,
  walk: HistoryWalk | null,
  dir: "up" | "down",
): { walk: HistoryWalk; value: string } | null {
  if (history.length === 0) return null;
  if (!walk) {
    if (dir === "down") return null;
    return { walk: { index: 0, draft: current }, value: history[0] };
  }
  if (dir === "up") {
    const index = Math.min(walk.index + 1, history.length - 1);
    return { walk: { ...walk, index }, value: history[index] };
  }
  const index = walk.index - 1;
  if (index < 0) return { walk: { index: -1, draft: walk.draft }, value: walk.draft };
  return { walk: { ...walk, index }, value: history[index] };
}