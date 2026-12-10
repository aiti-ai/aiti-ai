/**
 * User-message jump target for the transcript's prev/next buttons, modelled on
 * ChatMinimap's anchors.
 *
 * `tops` are the rendered user messages' tops in container content coordinates
 * (a disconnected row is -1); `scrollTop`/`clientHeight` describe the scroll
 * container. Returns the index to land on, or -1 when the target is outside the
 * rendered window (prev: older history must be expanded/loaded; next: fall
 * through to the end of the transcript).
 *
 * Navigation is relative to a focus line one third down the viewport — the same
 * line the minimap centers its active turn on. A jump lands its question on the
 * focus line (clamped at the content top), and "the question being read" is the
 * last question at or above it, so prev/next step exactly one question per
 * press. The line sits far from the viewport edges, so a landed position snapped
 * to device pixels (measured ~0.3px off) needs only a 2px tolerance — no parked
 * band heuristic. Next deliberately does not anchor on "first message of any
 * role below the viewport top": with the viewport parked inside a turn's final
 * answer that anchor is the *next* question itself, and next skipped it.
 */
export const USER_NAV_FOCUS_RATIO = 0.3;
const FOCUS_TOLERANCE = 2;

/** Scroll top that lands a question's content top on the focus line. */
export function userNavScrollTop(targetTop: number, clientHeight: number): number {
  return Math.max(0, targetTop - clientHeight * USER_NAV_FOCUS_RATIO);
}

export function userNavTarget(
  tops: readonly number[],
  scrollTop: number,
  clientHeight: number,
  dir: -1 | 1,
): number {
  const focusTop = scrollTop + clientHeight * USER_NAV_FOCUS_RATIO + FOCUS_TOLERANCE;
  let current = -1;
  for (let i = 0; i < tops.length; i++) {
    const top = tops[i];
    if (top < 0) continue;
    if (top > focusTop) break;
    current = i;
  }
  if (dir === -1) {
    for (let i = current - 1; i >= 0; i--) if (tops[i] >= 0) return i;
    return -1;
  }
  for (let i = current + 1; i < tops.length; i++) if (tops[i] >= 0) return i;
  return -1;
}
