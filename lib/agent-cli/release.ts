/**
 * Latest-release lookup for agent CLIs: where each source publishes, the URL to
 * read, and strict parsers. Network access is injected by the caller so the
 * parsing stays testable and every lookup gets one timeout.
 */
import type { AgentCliReleaseSource } from "./types.ts";
import { AGENT_CLI_LIMITS } from "./types.ts";
import { normalizeVersion } from "./version.ts";

export const ACP_REGISTRY_LATEST =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
export const GITHUB_RELEASES_LATEST = "https://api.github.com/repos";
export const NPM_REGISTRY = "https://registry.npmjs.org";

/** The JSON endpoint for one source; null for none. */
export function releaseUrl(source: AgentCliReleaseSource | undefined): string | null {
  if (!source) return null;
  switch (source.kind) {
    case "npm":
      // Always the public registry: this is a read-only lookup of a public
      // release, independent of the machine's configured install registry.
      return `${NPM_REGISTRY}/${source.package.replaceAll("/", "%2f")}/${source.tag ?? "latest"}`;
    case "github":
      return `${GITHUB_RELEASES_LATEST}/${source.repo}/releases/latest`;
    case "acp-registry":
      return ACP_REGISTRY_LATEST;
    default:
      return null;
  }
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : null;

export function parseNpmLatest(json: unknown): string | null {
  const version = asRecord(json)?.version;
  return typeof version === "string" ? normalizeVersion(version) : null;
}

export function parseGithubLatest(json: unknown, tagPrefix?: string): string | null {
  const tag = asRecord(json)?.tag_name;
  if (typeof tag !== "string") return null;
  const version = (tagPrefix && tag.startsWith(tagPrefix) ? tag.slice(tagPrefix.length) : tag).trim();
  // The whole tag must be the version: "rust-v1.2.3" is not 1.2.3 unless the
  // declaration knows the prefix.
  return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)
    ? normalizeVersion(version)
    : null;
}

export function parseAcpRegistry(json: unknown, id: string): string | null {
  const agents = asRecord(json)?.agents;
  if (!Array.isArray(agents)) return null;
  for (const entry of agents) {
    const row = asRecord(entry);
    if (row && row.id === id && typeof row.version === "string") {
      return normalizeVersion(row.version);
    }
  }
  return null;
}

/** Parse one source's answer; null when the shape or version is not usable. */
export function parseRelease(source: AgentCliReleaseSource | undefined, json: unknown): string | null {
  if (!source) return null;
  switch (source.kind) {
    case "npm":
      return parseNpmLatest(json);
    case "github":
      return parseGithubLatest(json, source.tagPrefix);
    case "acp-registry":
      return parseAcpRegistry(json, source.id);
    default:
      return null;
  }
}

export interface ReleaseCacheEntry {
  version: string | null;
  at: number;
  error?: string;
}

/** Latest answers are cached for an hour; a miss or failure is retried after five minutes. */
export class ReleaseCache {
  private readonly entries = new Map<string, ReleaseCacheEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries;
  }

  get(key: string): ReleaseCacheEntry | undefined {
    return this.entries.get(key);
  }

  set(key: string, entry: ReleaseCacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  toJSON(): Record<string, ReleaseCacheEntry> {
    return Object.fromEntries(this.entries);
  }

  static fromJSON(raw: unknown): ReleaseCache {
    const cache = new ReleaseCache();
    if (raw && typeof raw === "object") {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const entry = value as ReleaseCacheEntry;
        if (entry && typeof entry.at === "number") {
          cache.set(key, { version: entry.version ?? null, at: entry.at, ...(entry.error ? { error: entry.error } : {}) });
        }
      }
    }
    return cache;
  }
}

/** One JSON read of a public release endpoint, bounded by the shared timeout. */
export async function fetchReleaseJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "pi-web-agent-cli" },
    signal: AbortSignal.timeout(AGENT_CLI_LIMITS.releaseTimeoutMs),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${url} answered ${response.status}`);
  }
  return response.json();
}

/**
 * Cached latest release (single caller owns concurrency; every answer is bounded
 * by the cache TTL). Returns null for "no source", "lookup failed" and "unknown",
 * which the state layer renders as unknown rather than as an update.
 */
export async function latestRelease(
  source: AgentCliReleaseSource | undefined,
  cache: ReleaseCache,
  deps: { fetchJson: (url: string) => Promise<unknown>; now: () => number },
): Promise<string | null> {
  const url = releaseUrl(source);
  if (!url) return null;
  const hit = cache.get(url);
  if (hit) {
    const ttl = hit.version ? AGENT_CLI_LIMITS.releaseTtlMs : AGENT_CLI_LIMITS.releaseFailureTtlMs;
    if (deps.now() - hit.at < ttl) return hit.version;
  }
  try {
    const version = parseRelease(source, await deps.fetchJson(url));
    cache.set(url, { version, at: deps.now() });
    return version;
  } catch (error) {
    cache.set(url, {
      version: null,
      at: deps.now(),
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
