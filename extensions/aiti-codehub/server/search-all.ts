/**
 * Global work-item search behind GET /workitems/search-all.
 *
 * Strategy (aiti-search-everywhere plan §4.4): use a platform's optional
 * `searchGlobal` hook when it has one; otherwise search only the instance's
 * favorite scopes, or its recent ones when nothing is starred (at most five,
 * never a full listScopes fan-out). Results merge across accounts, rank by
 * title hit > body hit > update time, and one slow or failing account never
 * hides the others: the budget returns what finished and marks it partial.
 */
import type { ForgeProvider, ForgeWorkItem, ForgeWorkItemScope, ProviderConfig } from "./contract.ts";
import { getRegistry, getStore } from "./runtime.ts";

export interface SearchAllHit {
  provider: string;
  scope: ForgeWorkItemScope;
  item: ForgeWorkItem;
}

export interface SearchAllSkip {
  provider: string;
  label: string;
}

export interface SearchAllPayload {
  ok: true;
  items: SearchAllHit[];
  partial: boolean;
  stats: { ms: number; calls: number; scopes: number };
  errors: Array<{ provider: string; error: string }>;
  /** Configured instances with neither favorites nor recent scopes to search. */
  skipped: SearchAllSkip[];
}

export interface SearchAllOptions {
  keyword: string;
  limit: number;
  providers?: string[];
  includePrs: boolean;
  budgetMs: number;
  /** Instance config (OAuth refresh / gh token) comes from the route layer. */
  cfgOf: (inst: { id: string; platform: string; adapter: ForgeProvider }) => Promise<ProviderConfig>;
}

const CACHE_TTL_MS = 30_000;
const FALLBACK_SCOPES = 5;
const PER_SCOPE_LIMIT = 5;
const inflight = new Map<string, Promise<SearchAllPayload>>();

class BudgetError extends Error {
  override name = "BudgetError";
}

/** Reject when the shared budget runs out; the underlying call keeps running but its result is dropped. */
function withBudget<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const remaining = Math.max(0, deadline - Date.now());
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BudgetError("search budget exceeded")), remaining);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function recentScopes(instance: string): ForgeWorkItemScope[] {
  const out: ForgeWorkItemScope[] = [];
  const seen = new Set<string>();
  for (const entry of getStore().state().recents) {
    if (entry.provider !== instance) continue;
    if (entry.kind !== "project" && entry.kind !== "repo") continue;
    const key = `${entry.kind}:${entry.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: entry.kind, id: entry.id, label: entry.label || entry.id });
    if (out.length >= FALLBACK_SCOPES) break;
  }
  return out;
}

function favoriteScopes(instance: string): ForgeWorkItemScope[] {
  const bucket = getStore().state().favorites[instance];
  if (!bucket) return [];
  const out: ForgeWorkItemScope[] = [];
  for (const id of bucket.projects || []) out.push({ kind: "project", id, label: id });
  for (const id of bucket.repos || []) out.push({ kind: "repo", id, label: id });
  return out.slice(0, FALLBACK_SCOPES);
}

function rank(hit: SearchAllHit, keyword: string): [number, number, number] {
  const needle = keyword.toLowerCase();
  const title = hit.item.title.toLowerCase().includes(needle) ? 1 : 0;
  const body = String(hit.item.description || "").toLowerCase().includes(needle) ? 1 : 0;
  return [title, body, hit.item.updatedAt || 0];
}

function compare(a: SearchAllHit, b: SearchAllHit, keyword: string): number {
  const ra = rank(a, keyword);
  const rb = rank(b, keyword);
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i];
  return 0;
}

async function collect(opts: SearchAllOptions): Promise<SearchAllPayload> {
  const started = Date.now();
  const deadline = started + opts.budgetMs;
  const store = getStore();
  const registry = getRegistry();
  const wanted = opts.providers;
  const instances = store.instances().filter((inst) => !wanted || wanted.includes(inst.id) || wanted.includes(inst.platform));
  const tasks: Array<Promise<SearchAllHit[]>> = [];
  const errors: Array<{ provider: string; error: string }> = [];
  const skipped: SearchAllSkip[] = [];
  let calls = 0;
  let scopes = 0;
  let timedOut = false;

  const track = <T>(promise: Promise<T>): Promise<T> => withBudget(promise, deadline).catch((error) => {
    if (error instanceof BudgetError) timedOut = true;
    throw error;
  });

  for (const inst of instances) {
    const adapter = registry.get(inst.platform);
    if (!adapter?.workItems) continue;
    let cfg: ProviderConfig;
    try {
      cfg = await opts.cfgOf({ id: inst.id, platform: inst.platform, adapter });
    } catch (error) {
      errors.push({ provider: inst.id, error: (error as Error).message });
      continue;
    }
    const http = adapter.httpFor(cfg);

    if (adapter.workItems.searchGlobal) {
      calls++;
      const searchGlobal = adapter.workItems.searchGlobal;
      tasks.push(track(searchGlobal(cfg, http, { keyword: opts.keyword, limit: opts.limit }))
        .then((hits) => hits.map((hit) => ({ provider: inst.id, ...hit })))
        .catch((error) => {
          errors.push({ provider: inst.id, error: (error as Error).message });
          return [];
        }));
      continue;
    }

    const scopesToUse = favoriteScopes(inst.id);
    const fallback = scopesToUse.length ? scopesToUse : recentScopes(inst.id);
    if (!fallback.length) {
      skipped.push({ provider: inst.id, label: adapter.label });
      continue;
    }
    for (const scope of fallback) {
      scopes++;
      calls++;
      tasks.push((async (): Promise<SearchAllHit[]> => {
        const page = await track(adapter.workItems!.list(cfg, http, scope, { keyword: opts.keyword }, { pageSize: PER_SCOPE_LIMIT }));
        const hits = page.items.map((item) => ({ provider: inst.id, scope, item }));
        if (opts.includePrs && scope.kind === "repo" && adapter.code?.listPullRequests) {
          calls++;
          try {
            const prs = await track(adapter.code.listPullRequests(cfg, http, { id: scope.id, name: scope.label || scope.id, path: scope.id }, { state: "open", keyword: opts.keyword, pageSize: PER_SCOPE_LIMIT }));
            hits.push(...prs.items.map((item) => ({ provider: inst.id, scope, item })));
          } catch (error) {
            if (error instanceof BudgetError) timedOut = true;
            /* PRs are best effort: an issue hit still stands. */
          }
        }
        return hits;
      })().catch((error) => {
        errors.push({ provider: `${inst.id}:${scope.id}`, error: (error as Error).message });
        return [];
      }));
    }
  }

  const settled = await Promise.all(tasks);
  const seen = new Set<string>();
  const items: SearchAllHit[] = [];
  for (const hit of settled.flat()) {
    const key = `${hit.provider}:${hit.scope.kind}:${hit.scope.id}:${hit.item.kind || "issue"}:${hit.item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(hit);
  }
  items.sort((a, b) => compare(a, b, opts.keyword));

  return {
    ok: true,
    items: items.slice(0, opts.limit),
    partial: timedOut,
    stats: { ms: Date.now() - started, calls, scopes },
    errors,
    skipped,
  };
}

/**
 * Cached + coalesced entry point: the same query within 30s reuses the result,
 * concurrent identical queries share one run. Partial (timed-out) results are
 * returned but not cached.
 */
export async function searchAllWorkItems(opts: SearchAllOptions): Promise<SearchAllPayload> {
  const keyword = opts.keyword.trim();
  if (!keyword) {
    return { ok: true, items: [], partial: false, stats: { ms: 0, calls: 0, scopes: 0 }, errors: [], skipped: [] };
  }
  const key = JSON.stringify([
    getStore().instances().map((inst) => inst.id).sort(),
    keyword,
    opts.limit,
    opts.includePrs,
    opts.providers ? [...opts.providers].sort() : null,
  ]);
  const cached = getStore().cacheGet<SearchAllPayload>("search-all", undefined, key, CACHE_TTL_MS);
  if (cached) return cached;
  const running = inflight.get(key);
  if (running) return running;

  const run = collect({ ...opts, keyword }).then((payload) => {
    if (!payload.partial) getStore().cacheSet("search-all", undefined, key, payload);
    return payload;
  }).finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}
