/**
 * Search Everywhere source: CodeHub work items and pull requests.
 *
 * Search Everywhere owns the palette and exposes its sources through the
 * `aiti-search-everywhere.providers` service; this module registers into it
 * when both extensions are loaded (event-driven: the service may appear after
 * CodeHub because it is prefetched on idle). Without Search Everywhere nothing
 * happens. Opening a hit reuses the work-item detail dialog, which fetches the
 * full item from a stub.
 */
import { t } from "./host-shim";
import { searchAllWorkItems, type WorkItem } from "./api";
import { openWorkItem, type DetailTarget } from "./detail";
import { openFloat, present, presentState } from "../../../_shared/ext-float-dock";
import { WORKITEMS_KEY } from "./keys";

const SERVICE = "aiti-search-everywhere.providers";

interface SearchQueryContext {
  query: string;
  signal: AbortSignal;
  limit: number;
}

interface SearchResult {
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  recent?: unknown;
  run: () => void | Promise<void>;
}

interface SearchProvider {
  id: string;
  label: string;
  prefix?: string;
  priority?: number;
  search(ctx: SearchQueryContext): Promise<SearchResult[]> | SearchResult[];
  openRecent?(target: unknown): void | Promise<void>;
}

interface SearchProviderRegistry {
  register(provider: SearchProvider): () => void;
}

/** Open the CodeHub work-items surface (same modes as the toolbar button). */
function openWorkitemsSurface(): void {
  const state = presentState(WORKITEMS_KEY);
  if (state === "closed" || state === "floating") present(WORKITEMS_KEY, "float");
  else openFloat(WORKITEMS_KEY);
}

function itemBadge(item: WorkItem): string {
  if (item.kind === "pr") return "pr";
  if (item.kind === "discussion") return "disc";
  return "issue";
}

function hintResult(provider: string, label: string): SearchResult {
  return {
      id: `codehub:hint:${provider}`,
      title: t("ch.search.openCodehub"),
      subtitle: t("ch.search.noScopes", { provider: label }),
      badge: "codehub",
      run: () => openWorkitemsSurface(),
  };
}

function createProvider(): SearchProvider {
  return {
    id: "codehub-workitems",
    label: t("ch.search.provider"),
    prefix: "w",
    priority: 70,
    async search({ query, signal, limit }) {
      if (!query.trim()) return [];
      const data = await searchAllWorkItems(query, { signal, limit, includePrs: true });
      const results: SearchResult[] = data.items.map((hit) => {
        const target: DetailTarget = {
          provider: hit.provider,
          scope: hit.scope,
          // The detail dialog fetches the full item; the stub only carries what it shows first.
          item: {
            id: hit.item.id,
            key: hit.item.key,
            title: hit.item.title,
            type: hit.item.type,
            status: hit.item.status,
            state: hit.item.state,
            tags: [],
            ...(hit.item.kind ? { kind: hit.item.kind } : {}),
            scope: hit.scope,
          },
        };
        const subtitle = [hit.scope.label, hit.item.status].filter(Boolean).join(" · ");
        return {
          id: `codehub:${hit.provider}:${hit.scope.kind}:${hit.scope.id}:${hit.item.kind || "issue"}:${hit.item.id}`,
          title: `#${hit.item.key} ${hit.item.title}`,
          subtitle,
          badge: itemBadge(hit.item),
          recent: target,
          run: () => openWorkItem(target),
        };
      });
      for (const skip of data.skipped.slice(0, 3)) results.push(hintResult(skip.provider, skip.label));
      return results;
    },
    openRecent(target) {
      if (!target || typeof target !== "object") return;
      const detail = target as DetailTarget;
      if (!detail.provider || !detail.scope?.id || !detail.item?.id) return;
      openWorkItem(detail);
    },
  };
}

/**
 * Register the provider into Search Everywhere. Returns a disposer; the
 * registration follows the service up/down so load order does not matter.
 */
export function registerSearchProvider(ctx: Record<string, unknown> | null): () => void {
  const host = ctx as {
    getExtService?: <T>(key: string) => T | undefined;
    onExtServiceChange?: (cb: (key: string, phase: "up" | "down") => void) => () => void;
  } | null;
  let dispose: (() => void) | null = null;

  const attach = (): void => {
    if (dispose) return;
    const registry = host?.getExtService?.<SearchProviderRegistry>(SERVICE);
    if (!registry?.register) return;
    try {
      dispose = registry.register(createProvider());
    } catch {
      dispose = null;
    }
  };

  attach();
  const off = host?.onExtServiceChange?.((key, phase) => {
    if (key !== SERVICE) return;
    if (phase === "up") {
      attach();
    } else {
      try { dispose?.(); } finally { dispose = null; }
    }
  });

  return () => {
    off?.();
    try { dispose?.(); } finally { dispose = null; }
  };
}
