/**
 * ticketed editor API call — the one place a request to the aiti-editor service leaves the page.
 *
 * Why it exists: the server keeps file-path tickets in memory, so an extension reload / dev
 * HMR drops every one of them while an open page still holds its ticket (up to 55min, the
 * server's sliding TTL). Every endpoint then answers 403 "ticket is invalid or expired" and
 * the editor stays pinned to a stale cached copy — `/raw`, `/stat` and the save all fail.
 * A single retry with a forced-fresh ticket recovers without a page reload.
 *
 * Kept as its own module so the retry is unit-testable: the page passes its fetch and the
 * ticket rewriter, the test passes fakes. Extracted from editor-app.tsx unchanged.
 */

/** The server's answer when the ticket it was handed is gone (reload / HMR / TTL). */
export const EXPIRED_TICKET_ERROR = "ticket is invalid or expired";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** True when a response is the server's expired-ticket refusal (and not some other 403). */
export async function isExpiredTicket(r: Response): Promise<boolean> {
  if (r.status !== 403) return false;
  // clone(): the caller still needs the body when this is not the retry case.
  const d = await r.clone().json().catch(() => null);
  return !!d && (d as { error?: unknown }).error === EXPIRED_TICKET_ERROR;
}

/**
 * Builds the page's `api(path, init)` helper: rewrite the path into its ticketed form, call
 * the service, and on an expired-ticket refusal retry exactly once with a fresh ticket.
 * A second refusal is returned as-is (no loop); any other status is returned untouched.
 */
export function createTicketedApi(opts: {
  /** Service base URL, read per request (basePath / instance can change under one page). */
  base: () => string;
  /** Pre-rewrite path → ticketed path; `force` asks for a fresh ticket. */
  rewrite: (path: string, force: boolean) => Promise<string>;
  fetchImpl?: FetchLike;
}) {
  const doFetch: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  return async (p: string, init?: RequestInit): Promise<Response> => {
    const send = (force: boolean) => opts.rewrite(p, force)
      .then((pp) => doFetch(opts.base() + pp, { cache: "no-store", ...init }));
    const r = await send(false);
    return (await isExpiredTicket(r)) ? send(true) : r;
  };
}