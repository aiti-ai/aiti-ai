// Shared /api/extensions/manifest accessor for extension clients (plan
// docs/pi-web-load-perf-request-dedup-cls-plan.md A2; the host-side twin with
// the richer boot logic lives in pi-web components/ExtSlots.tsx).
//
// Why: several eager extension clients fetch the full ~1.1MB manifest purely
// for metadata (icon maps / extension lists) right after the host fetched it
// on boot — measured as 2 extra full 200s per page load (helper's
// primeExtRegistry + app-center's loadExts). Each extension bundle gets its
// own copy of this module, so in-module state cannot span bundles; the
// localStorage layer below does (same origin + tab):
// - reuse the host's cache key (`pi-web:ext-manifest-cache`, written by
//   ExtSlots) for its ETag → our first fetch sends If-None-Match → 304 zero
//   transfer when the manifest is unchanged;
// - keep our own timestamped copy (`pi-web:ext-manifest-shared`) so later
//   consumers within the TTL window skip the network entirely.
// Module-level in-flight merges concurrent callers inside one bundle.

const HOST_CACHE_KEY = "pi-web:ext-manifest-cache";
const SHARED_CACHE_KEY = "pi-web:ext-manifest-shared";
const TTL_MS = 3000;

interface SharedCache {
  etag: string;
  data: ExtManifestData;
  at: number;
  /** UI locale the fetched manifest was pruned for (server `?locale=`). */
  locale: string;
}

const LOCALE_KEY = "pi-locale";
function currentLocale(): string {
  try {
    const v = localStorage.getItem(LOCALE_KEY);
    if (v === "en" || v === "zh-CN" || v === "zh-TW") return v;
  } catch { /* storage unavailable */ }
  return "en";
}

export interface ExtManifestData {
  extensions?: Array<Record<string, unknown> & { id?: string; icon?: string; name?: string }>;
  graph?: { rev?: string; entries?: Array<Record<string, unknown>> };
  [key: string]: unknown;
}

let inflight: Promise<ExtManifestData | null> | null = null;

// The copy above is pruned for one locale. On a locale switch, drop the shared copy
// and any in-flight fetch so the next consumer refetches the new locale's tables
// (the host cache is locale-stamped and is ignored by readHost()).
if (typeof window !== "undefined") {
  window.addEventListener("pi-web:locale-changed", () => {
    inflight = null;
    try { localStorage.removeItem(SHARED_CACHE_KEY); } catch { /* quota/storage */ }
  });
}

function readShared(): SharedCache | null {
  try {
    const raw = localStorage.getItem(SHARED_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SharedCache;
    if (!parsed?.etag || !parsed?.data || typeof parsed?.at !== "number") return null;
    // Manifest i18n tables are pruned per locale — a copy for another locale must
    // not be reused (its strings would resolve to the wrong language).
    return parsed.locale === currentLocale() ? parsed : null;
  } catch { return null; }
}

function writeShared(etag: string, data: ExtManifestData): void {
  try { localStorage.setItem(SHARED_CACHE_KEY, JSON.stringify({ etag, data, at: Date.now(), locale: currentLocale() })); } catch { /* quota */ }
}

function readHost(): { etag: string; data: ExtManifestData | null; at: number } {
  try {
    const raw = localStorage.getItem(HOST_CACHE_KEY);
    if (!raw) return { etag: "", data: null, at: 0 };
    const parsed = JSON.parse(raw) as { etag?: string; data?: ExtManifestData; at?: number; locale?: string };
    if (parsed?.locale !== currentLocale()) return { etag: "", data: null, at: 0 };
    return { etag: parsed?.etag || "", data: parsed?.data ?? null, at: typeof parsed?.at === "number" ? parsed.at : 0 };
  } catch { return { etag: "", data: null, at: 0 }; }
}

/**
 * Fetch the extension manifest through the shared layer:
 * - fresh shared copy (< TTL) → reuse, zero network;
 * - otherwise a real request with If-None-Match (shared etag, falling back to
 *   the host cache's etag) — an unchanged manifest answers 304 and the local
 *   copy is served;
 * - failures return null (never throw — callers degrade the same way they did
 *   with their bare fetches).
 * `apiUrl` is the extension's own host-shim resolver; pass `force` to skip
 * the TTL window (etags still apply).
 */
export function fetchExtManifest(opts?: { apiUrl?: (path: string) => string; force?: boolean }): Promise<ExtManifestData | null> {
  if (inflight) return inflight;
  inflight = (async (): Promise<ExtManifestData | null> => {
    const shared = readShared();
    if (!opts?.force && shared && Date.now() - shared.at < TTL_MS) return shared.data;
    // Host copy stamped fresh (host boot fetch just landed) → serve it directly,
    // zero network. This is the cross-bundle race closer: extension primes can
    // fire before/concurrently with the host's fetch; whoever lands first seeds
    // a timestamped copy (shared or host) that the others reuse.
    const host = readHost();
    if (!opts?.force && host.data && host.at && Date.now() - host.at < TTL_MS) {
      if (host.etag) writeShared(host.etag, host.data);
      return host.data;
    }
    const resolve = opts?.apiUrl ?? ((p: string) => p);
    const etag = shared?.etag || host.etag;
    const manifestUrl = resolve(`/api/extensions/manifest?locale=${encodeURIComponent(currentLocale())}`);
    const plainFetch = () => fetch(manifestUrl, { cache: "no-store" });
    try {
      const res = etag
        ? await fetch(manifestUrl, { cache: "no-store", headers: { "if-none-match": etag } })
        : await plainFetch();
      if (res.status === 304) {
        const data = shared?.data ?? host.data;
        if (data) {
          if (shared && shared.etag === etag) writeShared(shared.etag, shared.data); // refresh the TTL stamp only
          else if (etag) writeShared(etag, data);
          return data;
        }
        // 304 without a usable local copy (malformed host cache): retry once
        // without the etag so the server sends the full body.
        const retry = await plainFetch();
        if (retry.ok) {
          const data2 = await retry.json() as ExtManifestData;
          const freshEtag = retry.headers.get("etag") ?? "";
          if (freshEtag) writeShared(freshEtag, data2);
          return data2;
        }
        return null;
      }
      if (res.ok) {
        const data = await res.json() as ExtManifestData;
        const freshEtag = res.headers.get("etag") ?? "";
        if (freshEtag) writeShared(freshEtag, data);
        return data;
      }
      // Non-OK and non-304: keep any stale copy as a best-effort answer.
      return shared?.data ?? null;
    } catch {
      return shared?.data ?? null;
    }
  })();
  const settled = inflight;
  void settled.finally(() => { if (inflight === settled) inflight = null; });
  return settled;
}

/** Test hook: clears the module in-flight only (localStorage mirrors persist by design). */
export function resetExtManifestInflight(): void {
  inflight = null;
}
