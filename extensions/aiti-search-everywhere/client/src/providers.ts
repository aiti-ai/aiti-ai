/**
 * providers — the built-in search sources: commands, sessions, files.
 *
 * Every source is an ordinary provider of the public registry; the palette
 * treats built-ins and third-party ones the same. Network sources pass the
 * query's AbortSignal into fetch, so a new keystroke cancels the old request.
 */

import { apiUrl, extSvc, insertIntoComposer, openFile, openFolder, t } from "./host-shim";
import { baseName, joinPath, mergeByKey, promptMatches } from "./search-logic";
import type { SearchProvider, SearchResult } from "./provider-api";

interface SessionSnapshot {
  session?: { id?: string; cwd?: string } | null;
}

/** The active session's workspace directory, from the host session service. */
function currentCwd(): string | undefined {
  try {
    const svc = extSvc<{ get?: () => SessionSnapshot }>("pi-web.session");
    return svc?.get?.()?.session?.cwd;
  } catch {
    return undefined;
  }
}

interface CommandHint {
  id: string;
  label: string;
  category?: string;
  run: () => void;
}

/** App Center command catalog (the same items the palette in the composer shows). */
export const commandsProvider: SearchProvider = {
  id: "commands",
  label: "Commands",
  prefix: ">",
  priority: 100,
  async search({ query, limit }) {
    const service = extSvc<{ query?: (q: string, limit?: number) => Promise<CommandHint[]> }>("aiti-app-center.commands");
    if (!service?.query) return [];
    const hints = await service.query(query, limit);
    return hints.slice(0, limit).map((hint): SearchResult => ({
      id: `cmd:${hint.id}`,
      title: hint.label,
      subtitle: hint.category,
      badge: "cmd",
      run: () => { hint.run(); },
    }));
  },
};

interface SessionSearchHit {
  session: {
    id: string;
    cwd?: string;
    projectRoot?: string;
    name?: string;
    firstMessage?: string;
    relation?: { kind?: string } | null;
  };
  entryId?: string;
  blockIndex: number;
  titleMatch?: boolean;
  before: string;
  match: string;
  after: string;
}

function openSession(detail: { id: string; entryId?: string; blockIndex?: number }): void {
  window.dispatchEvent(new CustomEvent("pi-web:open-session", { detail }));
}

/** Full-text session search; a hit carries the message entry to reveal. */
export const sessionsProvider: SearchProvider = {
  id: "sessions",
  label: "Sessions",
  prefix: "s",
  priority: 90,
  async search({ query, signal, limit }) {
    if (!query.trim()) return [];
    const response = await fetch(apiUrl(`/api/sessions/search?${new URLSearchParams({ q: query })}`), { signal });
    if (!response.ok) return [];
    const data = (await response.json()) as { results?: SessionSearchHit[] };
    return (data.results ?? [])
      .filter((hit) => hit.session.relation?.kind !== "side")
      .slice(0, limit)
      .map((hit): SearchResult => {
        const target = hit.entryId
          ? { id: hit.session.id, entryId: hit.entryId, blockIndex: hit.blockIndex }
          : { id: hit.session.id };
        const snippet = hit.titleMatch ? "" : `${hit.before}${hit.match}${hit.after}`;
        return {
          id: `session:${hit.session.id}:${hit.entryId ?? ""}:${hit.blockIndex}`,
          title: hit.session.name || hit.session.firstMessage || hit.session.id,
          subtitle: [hit.session.projectRoot ?? hit.session.cwd, snippet].filter(Boolean).join(" · "),
          badge: "session",
          recent: target,
          run: () => openSession(target),
        };
      });
  },
  openRecent(target) {
    if (target && typeof target === "object" && typeof (target as { id?: unknown }).id === "string") {
      openSession(target as { id: string; entryId?: string; blockIndex?: number });
    }
  },
};

interface FileMatch { path: string; isDir?: boolean }

/** The host @mention grammar: `@path ` and `@"path with space" `, a folder ending in `/`. */
function atMention(path: string, isDir: boolean): string {
  const p = isDir ? `${path.replace(/[\\/]+$/, "")}/` : path;
  return p.includes(" ") ? `@"${p}" ` : `@${p} `;
}

/** Fuzzy file index of the active workspace. */
export const filesProvider: SearchProvider = {
  id: "files",
  label: "Files",
  prefix: "/",
  priority: 80,
  async search({ query, signal, limit }) {
    const cwd = currentCwd();
    if (!cwd) return [];
    const response = await fetch(apiUrl("/api/file-index"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, q: query }),
      signal,
    });
    if (!response.ok) return [];
    const data = (await response.json()) as { matches?: FileMatch[] };
    return (data.matches ?? []).slice(0, limit).map((match): SearchResult => {
      const absolute = joinPath(cwd, match.path);
      const name = baseName(match.path);
      const target = { path: absolute, name, dir: Boolean(match.isDir) };
      return {
        id: `file:${absolute}`,
        title: match.path,
        subtitle: cwd,
        badge: match.isDir ? "dir" : "file",
        insert: atMention(match.path, Boolean(match.isDir)),
        recent: target,
        run: () => { if (match.isDir) openFolder(absolute, name); else openFile(absolute, name); },
      };
    });
  },
  openRecent(target) {
    if (!target || typeof target !== "object") return;
    const entry = target as { path?: unknown; name?: unknown; dir?: unknown };
    if (typeof entry.path !== "string") return;
    const name = typeof entry.name === "string" ? entry.name : baseName(entry.path);
    if (entry.dir) openFolder(entry.path, name);
    else openFile(entry.path, name);
  },
};

interface DocHit {
  root: string;
  relpath: string;
  title: string;
  snippet?: string;
}

/** Workspace documents from the doc-center full-text index; absent extension → empty group. */
export const docsProvider: SearchProvider = {
  id: "docs",
  label: "Documents",
  prefix: "d",
  priority: 70,
  async search({ query, signal, limit }) {
    if (!query.trim()) return [];
    const cwd = currentCwd();
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (cwd) params.set("under", cwd);
    const response = await fetch(apiUrl(`/api/extensions/aiti-doc-center/search?${params}`), { signal });
    if (!response.ok) return [];
    const data = (await response.json()) as { items?: DocHit[] };
    return (data.items ?? []).slice(0, limit).map((hit): SearchResult => {
      const absolute = joinPath(hit.root, hit.relpath);
      const name = hit.title || baseName(hit.relpath);
      return {
        id: `doc:${absolute}`,
        title: name,
        subtitle: hit.relpath,
        badge: "doc",
        recent: { path: absolute, name },
        run: () => { openFile(absolute, name); },
      };
    });
  },
  openRecent(target) {
    if (!target || typeof target !== "object") return;
    const entry = target as { path?: unknown; name?: unknown };
    if (typeof entry.path !== "string") return;
    openFile(entry.path, typeof entry.name === "string" ? entry.name : baseName(entry.path));
  },
};

interface PromptHit {
  sessionId: string;
  entryId: string;
  text: string;
  ts?: string | number | null;
  sessionTitle?: string;
  cwd?: string;
  modified?: string;
  archived?: boolean;
}

function shortTime(value?: string | number | null): string {
  if (value === null || value === undefined || value === "") return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Prompt history: the user's own messages, from this session (live, full
 * history) or from the session-manager index (all / archived). Server side
 * lives in extensions/aiti-search-everywhere/server/prompt-history.ts.
 */
interface FavoritePrompt {
  id: string;
  name?: string;
  text: string;
  groupId?: string | null;
  tags?: string[];
}

interface FavoriteCache {
  at: number;
  prompts: FavoritePrompt[];
  groups: Map<string, string>;
}

let favoriteCache: FavoriteCache | null = null;
const FAVORITES_TTL_MS = 5000;

/**
 * The aiti-prompts favorites (the prompt library), cached briefly: the palette
 * queries on every keystroke and the library changes rarely. A missing
 * extension returns null (or the stale cache) and the history still works.
 */
async function loadFavoritePrompts(signal: AbortSignal): Promise<FavoriteCache | null> {
  if (favoriteCache && Date.now() - favoriteCache.at < FAVORITES_TTL_MS) return favoriteCache;
  try {
    const response = await fetch(apiUrl("/api/extensions/aiti-prompts/prompts"), { signal });
    if (!response.ok) return favoriteCache;
    const data = (await response.json()) as {
      prompts?: FavoritePrompt[];
      groups?: Array<{ id?: string; name?: string }>;
    };
    const groups = new Map<string, string>();
    for (const group of data.groups ?? []) {
      if (typeof group?.id === "string" && typeof group?.name === "string") groups.set(group.id, group.name);
    }
    favoriteCache = { at: Date.now(), prompts: Array.isArray(data.prompts) ? data.prompts : [], groups };
    return favoriteCache;
  } catch {
    return signal.aborted ? null : favoriteCache;
  }
}

/** Favorite prompts as palette rows: Enter inserts them, Ctrl+2 / Ctrl+I insert too. */
function favoriteResults(cache: FavoriteCache, query: string, limit: number): SearchResult[] {
  const out: SearchResult[] = [];
  for (const prompt of cache.prompts) {
    if (!prompt || typeof prompt.text !== "string" || !prompt.text.trim()) continue;
    if (!promptMatches(query, prompt.text, prompt.name, ...(prompt.tags ?? []))) continue;
    out.push({
      id: `fav:${prompt.id}`,
      title: prompt.text,
      subtitle: [cache.groups.get(prompt.groupId ?? "") ?? "", t("se.favorite")].filter(Boolean).join(" · "),
      badge: "fav",
      insert: prompt.text,
      multiline: true,
      run: () => { insertIntoComposer(prompt.text, "text"); },
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Merges the favorites (when enabled) in front of the history rows, deduplicated by text. */
async function withFavorites(rows: SearchResult[], query: string, limit: number, signal: AbortSignal, include: boolean): Promise<SearchResult[]> {
  if (!include) return rows;
  const favorites = await loadFavoritePrompts(signal);
  if (!favorites) return rows;
  // Favorites first (curated, and the reason the checkbox exists), history
  // after; identical texts collapse into one row.
  return mergeByKey(favoriteResults(favorites, query, limit), rows, (row) => (row.insert ?? row.title)).slice(0, limit);
}

/**
 * Prompt history: the user's own messages, from this session (live, full
 * history) or from the session-manager index (all / archived), optionally
 * merged with the aiti-prompts favorites.
 */
export const promptsProvider: SearchProvider = {
  id: "prompts",
  label: "Prompts",
  prefix: "p",
  priority: 95,
  async search({ query, signal, limit, sessionId, scope = "current", includeFavorites = true }) {
    if (scope === "current" && !sessionId) {
      return withFavorites([{ id: "prompt:no-session", title: t("se.noSession"), badge: "!", hint: true, run: () => {} }], query, limit, signal, includeFavorites);
    }
    const params = new URLSearchParams({ scope, q: query, limit: String(limit) });
    if (sessionId) params.set("session", sessionId);
    const response = await fetch(apiUrl(`/api/extensions/aiti-search-everywhere/prompt-history?${params}`), { signal });
    if (!response.ok) {
      // A stale/unknown session id (the service can lag behind the welcome page) reads as no session.
      return withFavorites(
        scope === "current" ? [{ id: "prompt:no-session", title: t("se.noSession"), badge: "!", hint: true, run: () => {} }] : [],
        query, limit, signal, includeFavorites,
      );
    }
    const data = (await response.json()) as { ok?: boolean; error?: string; items?: PromptHit[] };
    if (data.ok === false) {
      const rows: SearchResult[] = data.error === "index-unavailable"
        ? [{ id: "prompt:index-unavailable", title: t("se.indexUnavailable"), badge: "!", hint: true, run: () => {} }]
        : [];
      return withFavorites(rows, query, limit, signal, includeFavorites);
    }
    const history = (data.items ?? []).map((item, index): SearchResult => {
      const when = shortTime(item.modified || item.ts);
      return {
        id: `prompt:${item.sessionId}:${item.entryId || index}`,
        title: item.text,
        subtitle: [item.sessionTitle || item.sessionId, when].filter(Boolean).join(" · "),
        badge: "prompt",
        insert: item.text,
        multiline: true,
        recent: { sessionId: item.sessionId, ...(item.entryId ? { entryId: item.entryId } : {}) },
        run: () => openSession({ id: item.sessionId, ...(item.entryId ? { entryId: item.entryId } : {}) }),
      };
    });
    return withFavorites(history, query, limit, signal, includeFavorites);
  },
  openRecent(target) {
    if (!target || typeof target !== "object") return;
    const entry = target as { sessionId?: unknown; entryId?: unknown };
    if (typeof entry.sessionId !== "string") return;
    openSession({
      id: entry.sessionId,
      ...(typeof entry.entryId === "string" && entry.entryId ? { entryId: entry.entryId } : {}),
    });
  },
};
