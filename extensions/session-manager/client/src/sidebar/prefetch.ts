/**
 * Session-view prefetch for the rows (hover / press ahead of a pick).
 *
 * The host's chat reads a session through its own view cache; the host exposes
 * `pi-web.session.prefetch(id)` (components/AppShell.tsx) so a row can warm
 * that cache: a row hovered for HOVER_PREFETCH_MS is read ahead (the pointer
 * crossing rows reads none), a pressed row reads at once. A pick then paints
 * from the cache instead of a loading frame. An older host without the member
 * degrades to nothing — the pick reads the session itself, as before.
 */
import { getExtService } from "../host-shim";

/** Same pace as the host's own rows (lib/session-view-prefetch.ts). */
export const HOVER_PREFETCH_MS = 100;

type PrefetchService = { prefetch?: (id: string) => unknown };

let hoverTimer: ReturnType<typeof setTimeout> | undefined;

export function prefetchSessionNow(sessionId: string): void {
  try {
    const service = getExtService<PrefetchService>("pi-web.session");
    if (service?.prefetch) void service.prefetch(sessionId);
  } catch {
    /* older host or no service: the pick reads on its own */
  }
}

export function prefetchSessionOnHover(sessionId: string): void {
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => prefetchSessionNow(sessionId), HOVER_PREFETCH_MS);
}

export function cancelHoverPrefetch(): void {
  clearTimeout(hoverTimer);
}