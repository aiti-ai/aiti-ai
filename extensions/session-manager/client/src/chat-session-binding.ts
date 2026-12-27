/**
 * Tracks which session the chat surface currently shows, so long-lived popovers can
 * invalidate themselves when the user switches sessions.
 *
 * Motivation (2026-12-22 incident): the archive options popover keeps module-level state
 * that deliberately survives row unmounts and hover-out. That persistence must
 * not cross a session switch — a popover opened on session A stayed interactive after the
 * user had moved to session B, and its "archive" option then archived A while B was on
 * screen. The composer (always mounted under the input, live `sessionId` props) publishes
 * every change here; popover hosts subscribe and close when the binding goes stale.
 *
 * Module-level singleton; no DOM, no host access — safe to import from any chunk without
 * pulling the lazy popover code into the main bundle.
 */

let current = "";
const subs = new Set<(id: string) => void>();

/** Called by the chat surface (composer slot) whenever the visible session id changes. */
export function noteChatSession(id: string): void {
  if (typeof id !== "string" || id === "" || id === current) return;
  const had = current !== "";
  current = id;
  // First report is the initial mount — nothing was visible before, nothing to invalidate.
  if (!had) return;
  for (const fn of subs) {
    try { fn(id); } catch { /* a listener must never break the others */ }
  }
}

/** Subscribe to visible-session changes; returns an unsubscribe function. */
export function onChatSessionChange(fn: (id: string) => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}
