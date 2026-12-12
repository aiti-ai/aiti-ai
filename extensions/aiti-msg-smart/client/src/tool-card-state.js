/**
 * tool-card-state — the state the popover's expand/collapse action mirrors.
 *
 * The tool card's header button remains the single toggle (core remembers expanded cards
 * by toolCallId in `lib/tool-call-expansion.ts`), so the popover never touches React
 * state: it reads what the rendered header says and clicks that same button.
 *
 * State sources, in order:
 *   1. `data-tool-expanded` on the card root — additive marker a future core may carry;
 *   2. the header chevron's inline `rotate(180deg)` — the current core's expanded glyph;
 *   3. an expanded card mounts at least one body block after the header row.
 * A card that matches none reads as collapsed; toggling still works (core decides).
 */

/** Pure read of a card root's expanded state. Never throws, never touches React. */
export function readToolCardExpanded(root) {
  if (!root) return false;
  try {
    const marked = typeof root.getAttribute === "function" ? root.getAttribute("data-tool-expanded") : null;
    if (marked === "1" || marked === "true") return true;
    if (marked === "0" || marked === "false") return false;
    const row = root.firstElementChild;
    const button = row && row.firstElementChild;
    const chevron = button && typeof button.querySelector === "function" ? button.querySelector("svg") : null;
    const transform = chevron && chevron.style ? chevron.style.transform : "";
    if (transform && /rotate\(\s*180deg\s*\)/.test(transform)) return true;
    return !!(root.children && root.children.length > 1);
  } catch {
    return false;
  }
}

/** Icon of the action the button offers: expand (chevron down) or collapse (chevron up). */
export function toolToggleIconName(expanded) {
  return expanded ? "chevron-up" : "chevron-down";
}