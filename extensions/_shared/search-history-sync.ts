/**
 * search-history-sync.ts — the search history's host-KV transport, shared by the folder
 * and session search boxes (the caller supplies its category).
 *
 * Small on purpose: GET/POST wrapper types plus a fail-soft policy. Every call is
 * optional to the caller — an unreachable route, a disabled host feature or a full
 * category simply leaves the local copy in charge (the panel never blocks on it).
 */
import type { SearchHistoryKvOp } from "./search-history.ts";

export interface KvSnapshot {
  rev: number;
  values: Record<string, unknown>;
}

export type KvWriteResult =
  | { ok: true; rev: number; values: Record<string, unknown> }
  | { ok: false; conflict: true; rev: number; values: Record<string, unknown> }
  | null;

type ApiUrl = (path: string) => string;

function snapshotOf(data: unknown): KvSnapshot | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (record.ok !== true || typeof record.rev !== "number" || !record.values || typeof record.values !== "object") return null;
  return { rev: record.rev, values: record.values as Record<string, unknown> };
}

/** The category as the server has it, or null (route absent / network / malformed). */
export async function fetchSearchHistoryKv(apiUrl: ApiUrl, category: string, signal?: AbortSignal): Promise<KvSnapshot | null> {
  try {
    const response = await fetch(apiUrl(`/api/kv?category=${encodeURIComponent(category)}`), { cache: "no-store", signal });
    if (!response.ok) return null;
    return snapshotOf(await response.json());
  } catch {
    return null;
  }
}

/** One optimistic write; a 409 answers with the current snapshot to merge and retry. */
export async function writeSearchHistoryKv(
  apiUrl: ApiUrl,
  category: string,
  ops: SearchHistoryKvOp[],
  ifRev?: number,
  signal?: AbortSignal,
): Promise<KvWriteResult> {
  if (ops.length === 0) return null;
  try {
    const response = await fetch(apiUrl("/api/kv"), {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category, ifRev, ops }),
      signal,
    });
    const data = await response.json().catch(() => null);
    if (response.ok) {
      const snapshot = snapshotOf(data);
      return snapshot ? { ok: true, ...snapshot } : null;
    }
    if (response.status === 409) {
      const snapshot = snapshotOf({ ...data, ok: true });
      if (snapshot) return { ok: false, conflict: true, ...snapshot };
    }
    return null;
  } catch {
    return null;
  }
}

/** Drops the whole category (every project and the global list). */
export async function clearSearchHistoryKv(apiUrl: ApiUrl, category: string, signal?: AbortSignal): Promise<number | null> {
  try {
    const response = await fetch(apiUrl("/api/kv"), {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category, clear: true }),
      signal,
    });
    if (!response.ok) return null;
    const snapshot = snapshotOf(await response.json());
    return snapshot ? snapshot.rev : null;
  } catch {
    return null;
  }
}