/**
 * Suggest popup placement (pure logic, no DOM).
 *
 * The popup is anchored to the composer textarea. Comparing only against the
 * viewport ("below if it fits, else above") is blind to the box the composer
 * lives in: the session draft pad keeps its action row (Send, …) right under
 * the textarea, so a viewport-sized popup covered those buttons. The caller
 * measures a `belowLimit` (top of the nearest interactive element below the
 * box); when neither side fits fully, the popup overlays the composer box
 * itself, bottom-aligned, so the action row stays visible and clickable.
 */

export type SuggestPlacementSide = "below" | "above" | "overlay";

export interface SuggestPlacementInput {
  /** Textarea viewport rect (top/bottom only). */
  anchorTop: number;
  anchorBottom: number;
  /** Rendered popup height (already capped by its CSS max-height). */
  popupHeight: number;
  viewportHeight: number;
  /** Lowest y the popup may reach from above (nearest button below the box). Defaults to the viewport bottom. */
  belowLimit?: number;
  /** Keep this far from the viewport top. */
  edge?: number;
  /** Gap between the popup and the anchor. */
  gap?: number;
}

export interface SuggestPlacement {
  top: number;
  side: SuggestPlacementSide;
}

export function placeSuggestPopup(input: SuggestPlacementInput): SuggestPlacement {
  const edge = input.edge ?? 8;
  const gap = input.gap ?? 4;
  const height = Math.max(0, input.popupHeight);
  const below = input.anchorBottom + gap;
  const limit = Math.min(input.viewportHeight, input.belowLimit ?? input.viewportHeight);
  if (height <= limit - below) return { top: below, side: "below" };
  if (height <= input.anchorTop - gap - edge) return { top: input.anchorTop - height - gap, side: "above" };
  return { top: Math.max(edge, input.anchorBottom - height), side: "overlay" };
}
