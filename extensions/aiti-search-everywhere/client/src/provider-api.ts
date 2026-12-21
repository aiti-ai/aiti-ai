/**
 * provider-api — the search-source contract and its registry.
 *
 * The registry is published as the client service
 * `aiti-search-everywhere.providers`, so another extension adds a source
 * without touching this bundle. Built-in sources use the same API.
 */

export interface SearchQueryContext {
  query: string;
  signal: AbortSignal;
  limit: number;
  /** Workspace directory of the active session, when one is open. */
  cwd?: string;
  sessionId?: string;
  /** Prompt history bucket; only the prompts provider reads it. */
  scope?: PromptScope;
  /** Prompt history: also merge the aiti-prompts favorites (checked by default). */
  includeFavorites?: boolean;
}

/** Prompt history buckets: the open session, live sessions, archived ones. */
export type PromptScope = "current" | "all" | "archived";

export interface SearchResult {
  /** Stable id inside the provider. */
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  score?: number;
  /** Text the palette appends to the composer on Ctrl+2 / Ctrl+I. */
  insert?: string;
  /** Render the title over two lines (prompt history reads better than one ellipsis). */
  multiline?: boolean;
  /** Informational row: rendered in the group but never selectable or runnable. */
  hint?: boolean;
  /** Serializable target for the recent list; recorded after a successful run. */
  recent?: unknown;
  run: () => void | Promise<void>;
}

export interface SearchProvider {
  id: string;
  label: string;
  /** Range id (`>`, `/`, `s`, …); absent = only listed in "everything". */
  prefix?: string;
  /** Group order, higher first. */
  priority?: number;
  search(ctx: SearchQueryContext): Promise<SearchResult[]> | SearchResult[];
  /** Re-open a recent entry; providers without it keep their rows out of recents. */
  openRecent?(target: unknown): void | Promise<void>;
}

export interface RecentEntry {
  providerId: string;
  id: string;
  title: string;
  subtitle?: string;
  at: number;
  target: unknown;
}

export interface SearchProviderRegistry {
  register(provider: SearchProvider): () => void;
  list(): SearchProvider[];
  subscribe(cb: () => void): () => void;
}

export function createProviderRegistry(): SearchProviderRegistry {
  const providers: SearchProvider[] = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.warn("[search-everywhere] provider listener failed:", error);
      }
    }
  };
  return {
    register(provider) {
      providers.push(provider);
      notify();
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        const index = providers.indexOf(provider);
        if (index !== -1) providers.splice(index, 1);
        notify();
      };
    },
    list() {
      return [...providers].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
}
