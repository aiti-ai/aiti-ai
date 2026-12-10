import { apiUrl } from "@/lib/base-path";
import type { RecentEntry, RecentKind } from "@/lib/file-recents-shared";

/**
 * Browser side of the server-owned recent list. Every mutation returns the
 * authoritative list from the route, so the UI updates from that response;
 * there is no polling and no localStorage mirror.
 */

export const FILE_RECENTS_EVENT = "pi-web:file-recents-changed";

/**
 * An explicit open can be reported twice: once by the host handler and once
 * by the editor/folder dock face it delegates to. Collapse identical writes
 * inside a short window so one user action means one server write.
 */
const DEDUPE_MS = 1000;
// The dedupe slot is installed before the fetch starts: host + dock-face
// reports arrive in the same tick, so waiting for the response would let both
// through. Callers of a repeated open share the in-flight promise.
const recentWrites = new Map<string, { at: number; promise: Promise<RecentEntry[] | null> }>();
function writeKey(path: string, kind: RecentKind): string {
  const normalized = path.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  // Match the server's comparison rule: Windows paths fold case, POSIX do not.
  const comparable = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized;
  return `${kind}\u0000${comparable}`;
}

function publish(entries: RecentEntry[]): RecentEntry[] {
  try {
    window.dispatchEvent(new CustomEvent(FILE_RECENTS_EVENT, { detail: { entries } }));
  } catch {
    // No window (SSR) or a restricted host: the caller still gets the list.
  }
  return entries;
}

export async function fetchRecents(): Promise<RecentEntry[] | null> {
  try {
    const res = await fetch(apiUrl("/api/file-recents"), { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json() as { entries?: RecentEntry[] };
    return Array.isArray(data.entries) ? data.entries : null;
  } catch {
    return null;
  }
}

export function recordRecent(path: string, kind: RecentKind): Promise<RecentEntry[] | null> {
  const key = writeKey(path, kind);
  const prior = recentWrites.get(key);
  if (prior && Date.now() - prior.at < DEDUPE_MS) return prior.promise;
  const promise = (async () => {
    try {
      const res = await fetch(apiUrl("/api/file-recents"), {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path, kind }),
      });
      if (!res.ok) return null;
      const data = await res.json() as { entries?: RecentEntry[] };
      return Array.isArray(data.entries) ? publish(data.entries) : null;
    } catch {
      return null;
    }
  })();
  recentWrites.set(key, { at: Date.now(), promise });
  return promise;
}

export async function forgetRecent(path: string, kind?: RecentKind): Promise<RecentEntry[] | null> {
  recentWrites.clear();
  try {
    const res = await fetch(apiUrl("/api/file-recents"), {
      method: "DELETE",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(kind ? { path, kind } : { path }),
    });
    if (!res.ok) return null;
    const data = await res.json() as { entries?: RecentEntry[] };
    return Array.isArray(data.entries) ? publish(data.entries) : null;
  } catch {
    return null;
  }
}

export async function clearRecents(): Promise<RecentEntry[] | null> {
  recentWrites.clear();
  try {
    const res = await fetch(apiUrl("/api/file-recents"), { method: "DELETE", cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json() as { entries?: RecentEntry[] };
    return Array.isArray(data.entries) ? publish(data.entries) : null;
  } catch {
    return null;
  }
}
