/**
 * Recommended MCP catalog loader with a 1-hour memory + disk cache. The
 * catalog lives in aiti-docs (`https://aiti.pw/mcp-recommended.json`) and is
 * downloaded on the first MCP page open after expiry; a failed refresh keeps
 * serving the last good copy with `stale: true`. Node-only.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { webRoot } from "./ext/data-dir.ts";
import {
  MCP_RECOMMENDED_MAX_BYTES,
  parseMcpRecommendedPayload,
  type McpRecommendedCatalog,
} from "./mcp-recommended.ts";

export const MCP_RECOMMENDED_DEFAULT_URL = "https://aiti.pw/mcp-recommended.json";
export const MCP_RECOMMENDED_TTL_MS = 60 * 60_000;
export const MCP_RECOMMENDED_FETCH_TIMEOUT_MS = 8_000;

export interface McpRecommendedCatalogLoad {
  catalog: McpRecommendedCatalog;
  fetchedAt: string;
  stale: boolean;
  source: "memory" | "disk" | "network" | "cache";
}

export interface LoadMcpRecommendedOptions {
  url?: string;
  cacheFile?: string;
  ttlMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  env?: Readonly<Record<string, string | undefined>>;
}

interface StoredCatalog {
  at: number;
  fetchedAt: string;
  catalog: McpRecommendedCatalog;
}

let memory: StoredCatalog | null = null;

/** Test hook: forget the in-memory copy. */
export function resetMcpRecommendedStoreForTest(): void {
  memory = null;
}

function envValue(env: Readonly<Record<string, string | undefined>>, key: string): string {
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}

function cacheFileFromEnv(env: Readonly<Record<string, string | undefined>>): string {
  return envValue(env, "MCP_RECOMMENDED_CACHE_FILE") || join(webRoot(), "cache", "mcp-recommended.json");
}

function readStoredCatalog(path: string): StoredCatalog | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as { fetchedAt?: unknown; catalog?: unknown };
    if (typeof record.fetchedAt !== "string") return null;
    const at = Date.parse(record.fetchedAt);
    if (!Number.isFinite(at)) return null;
    const parsed = parseMcpRecommendedPayload(record.catalog);
    if (!parsed.ok) return null;
    return { at, fetchedAt: record.fetchedAt, catalog: parsed.catalog };
  } catch {
    return null;
  }
}

function writeStoredCatalog(path: string, stored: StoredCatalog): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify({ fetchedAt: stored.fetchedAt, catalog: stored.catalog }), "utf8");
    renameSync(tmp, path);
  } catch {
    /* cache writes are best-effort */
  }
}

function fresh(stored: StoredCatalog, now: number, ttlMs: number): boolean {
  const age = now - stored.at;
  return age >= 0 && age < ttlMs;
}

function result(
  stored: StoredCatalog,
  stale: boolean,
  source: McpRecommendedCatalogLoad["source"],
): McpRecommendedCatalogLoad {
  return { catalog: stored.catalog, fetchedAt: stored.fetchedAt, stale, source };
}

export async function loadMcpRecommendedCatalog(
  options: LoadMcpRecommendedOptions = {},
): Promise<McpRecommendedCatalogLoad> {
  const env = options.env ?? process.env;
  const now = options.now ? options.now() : Date.now();
  const ttlMs = options.ttlMs ?? (Number(envValue(env, "MCP_RECOMMENDED_TTL_MS")) >= 0
    ? Number(envValue(env, "MCP_RECOMMENDED_TTL_MS"))
    : MCP_RECOMMENDED_TTL_MS);
  const timeoutMs = options.timeoutMs ?? (Number(envValue(env, "MCP_RECOMMENDED_FETCH_TIMEOUT_MS")) > 0
    ? Number(envValue(env, "MCP_RECOMMENDED_FETCH_TIMEOUT_MS"))
    : MCP_RECOMMENDED_FETCH_TIMEOUT_MS);
  const url = options.url ?? envValue(env, "MCP_RECOMMENDED_URL") ?? MCP_RECOMMENDED_DEFAULT_URL;
  const fetchUrl = url || MCP_RECOMMENDED_DEFAULT_URL;
  const cacheFile = options.cacheFile ?? cacheFileFromEnv(env);
  const fetchImpl = options.fetchImpl ?? fetch;

  if (memory && fresh(memory, now, ttlMs)) return result(memory, false, "memory");
  const disk = readStoredCatalog(cacheFile);
  if (disk && fresh(disk, now, ttlMs)) {
    memory = disk;
    return result(disk, false, "disk");
  }

  try {
    const res = await fetchImpl(fetchUrl, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (new TextEncoder().encode(text).byteLength > MCP_RECOMMENDED_MAX_BYTES) {
      throw new Error("catalog is too large");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error("catalog is not valid JSON");
    }
    const parsed = parseMcpRecommendedPayload(payload);
    if (!parsed.ok) throw new Error(parsed.error);
    const fetchedAt = new Date(now).toISOString();
    const stored: StoredCatalog = { at: now, fetchedAt, catalog: parsed.catalog };
    writeStoredCatalog(cacheFile, stored);
    memory = stored;
    return result(stored, false, "network");
  } catch (error) {
    const fallback = disk ?? memory;
    if (fallback) return result(fallback, true, "cache");
    const message = error instanceof Error && error.name === "TimeoutError"
      ? "MCP recommended catalog fetch timed out"
      : `MCP recommended catalog unavailable: ${error instanceof Error ? error.message : String(error)}`;
    throw new Error(message);
  }
}
