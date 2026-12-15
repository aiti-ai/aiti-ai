/**
 * providers — the built-in search sources: commands, sessions, files.
 *
 * Every source is an ordinary provider of the public registry; the palette
 * treats built-ins and third-party ones the same. Network sources pass the
 * query's AbortSignal into fetch, so a new keystroke cancels the old request.
 */

import { apiUrl, extSvc, openFile, openFolder } from "./host-shim";
import { baseName, joinPath } from "./search-logic";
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
