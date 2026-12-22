/**
 * session-manager · viewer message windowing helpers (pure, no DOM / no host access; unit tested).
 *
 * The archived / external viewer used to mount every message of a session at once. Sessions with
 * thousands of rows (archived agent sessions routinely reach 2k-13k) then blocked the main thread
 * for seconds on open — the main chat window already renders a window and grows it page by page.
 * The viewer now uses the same shape:
 *
 *   - browsing  : the window is anchored to the newest message (tail) and grows BACKWARDS when the
 *                 top sentinel scrolls into view (the reading direction is "latest first")
 *   - searching : the window starts at the first hit and grows FORWARDS, so the top match stays on
 *                 screen and further hits load as the user scrolls down
 */

/** Rows mounted per page (chat layout: ~2-3 screens incl. overscan). */
export const VIEWER_PAGE_SIZE = 60;

export interface ViewerWindowRange {
  /** First rendered index in the filtered list (inclusive). */
  start: number;
  /** End index in the filtered list (exclusive). */
  end: number;
  /** Rows hidden before the window (browse mode sentinel side). */
  hiddenEarlier: number;
  /** Rows hidden after the window (search mode sentinel side). */
  hiddenLater: number;
}

/**
 * Slice bounds for the mounted window. `visibleCount` is clamped to [0, total]; a non-positive
 * count renders nothing (the empty state takes over), so callers can keep a single render path.
 */
export function viewerWindow(total: number, visibleCount: number, fromTop: boolean): ViewerWindowRange {
  const count = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  const requested = Number.isFinite(visibleCount) ? Math.floor(visibleCount) : 0;
  const visible = Math.min(Math.max(requested, 0), count);
  if (fromTop) {
    return { start: 0, end: visible, hiddenEarlier: 0, hiddenLater: count - visible };
  }
  const start = count - visible;
  return { start, end: count, hiddenEarlier: start, hiddenLater: 0 };
}

/** One page wider on every growth step (also used when re-arming a stuck sentinel). */
export function nextVisibleCount(current: number, pageSize = VIEWER_PAGE_SIZE): number {
  const base = Number.isFinite(current) ? Math.max(0, Math.floor(current)) : 0;
  const step = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : VIEWER_PAGE_SIZE;
  return base + step;
}

/** Distance from the scroll position to the bottom — captured before growing backwards. */
export function tailDistance(scrollHeight: number, scrollTop: number): number {
  return Math.max(0, scrollHeight - scrollTop);
}

/** scrollTop that preserves the captured bottom distance after prepending earlier rows. */
export function restoreFromTail(scrollHeight: number, distance: number): number {
  const dist = Number.isFinite(distance) ? Math.max(0, distance) : 0;
  return Math.max(0, scrollHeight - dist);
}
