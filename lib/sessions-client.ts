import { apiUrl } from "@/lib/base-path";
import type { SessionInfo } from "@/lib/types";

/**
 * Shared network layer for the session list (`GET /api/sessions`). Trigger
 * points are scattered (sidebar loadSessions, AppShell restore fallback, the
 * welcome page's recent-sessions widget, running snapshot rehydration, SSE
 * change frames) and each used to fire its own bare fetch — the first load
 * could pull the full ~2MB list five times within one page load.
 *
 * Module-level coalescing + short TTL + ETag/304 (aiti fork): concurrent
 * triggers at the same moment share one fetch; repeated triggers within 3s
 * reuse the last result (the server also has a 5s scan cache, so data barely
 * changes within the window); non-forced full requests send If-None-Match,
 * and an unchanged list → 304 empty transfer.
 */

/** Full-list response shape (loadSessions network layer). */
export interface SessionsListPayload {
  sessions: SessionInfo[];
  sessionListVersion: number;
  runningSessionIds?: string[];
  awaitingInputSessionIds?: string[];
  completionNotificationSuppressedSessionIds?: string[];
}

const SESSIONS_LIST_TTL_MS = 3000;
const slInFlight = new Map<string, Promise<SessionsListPayload>>();
const slLastAt = new Map<string, number>();
const slEtag = new Map<string, string>();
const slLastData = new Map<string, SessionsListPayload>();

/**
 * Drop the client-side list caches (TTL, ETag, last payload) after a mutation this page
 * performed (rename / delete / archive of another surface). The refresh that follows then
 * reads the post-mutation list: reusing the pre-mutation snapshot made a rename show the
 * old name again (until a full reload re-scanned) even though the server had it already.
 */
export function invalidateSessionsListCache(): void {
  slLastAt.clear();
  slEtag.clear();
  slLastData.clear();
}

export async function fetchSessionsList(url: string, forceRefresh = false): Promise<SessionsListPayload> {
  const inflight = slInFlight.get(url);
  if (inflight) return inflight;
  const canReuse = !forceRefresh
    && !url.includes("summary=1") // the summary first-paint payload lacks the details fields; never serve it as a full-list cache
    && !url.includes("force=1");
  const lastAt = slLastAt.get(url) ?? 0;
  const lastData = slLastData.get(url);
  if (canReuse && lastData && Date.now() - lastAt < SESSIONS_LIST_TTL_MS) return lastData;
  const etag = slEtag.get(url) ?? "";
  const req = (async (): Promise<SessionsListPayload> => {
    const res = await fetch(apiUrl(url), {
      headers: etag && canReuse ? { "if-none-match": etag } : undefined,
      cache: "no-store",
    });
    if (res.status === 304 && lastData) { slLastAt.set(url, Date.now()); return lastData; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as SessionsListPayload;
    slEtag.set(url, res.headers.get("etag") ?? "");
    slLastData.set(url, data);
    slLastAt.set(url, Date.now());
    return data;
  })();
  slInFlight.set(url, req);
  try { return await req; } finally { slInFlight.delete(url); }
}
