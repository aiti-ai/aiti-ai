/**
 * Motion constants for this extension's views.
 *
 * The host's own sidebar moves at 180ms (hooks/useSidebarMotion.ts); the
 * extension's panels and viewers use the same phase, and
 * `prefers-reduced-motion: reduce` removes the motion entirely (entry.tsx
 * injects the guard once, keyed on `[data-sm-motion]`).
 */
export const SM_MOTION_MS = 180;
export const SM_REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" && !!window.matchMedia?.(SM_REDUCED_MOTION_QUERY).matches;
  } catch {
    return false;
  }
}