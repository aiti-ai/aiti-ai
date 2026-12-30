/**
 * app-center-keyboard — pure keyboard helpers for the App Center.
 *
 * Kept JSX-free so node --test exercises grid navigation, Escape layering and
 * type-to-search rules without a DOM. Arrow navigation uses the measured item
 * boxes: Up/Down walk one visual row (nearest horizontal position), Left/Right
 * walk within the row and cross to the previous row's end / next row's start at
 * row edges (row-major order, clamped at the overall ends). At the first row
 * ArrowUp behaves like ArrowLeft; at the last row ArrowDown behaves like
 * ArrowRight (a single-row grid therefore uses Up/Down as Left/Right too).
 * PageUp/PageDown/Home/End follow the row-major visual order.
 */
import { nextListIndex } from "@aiti-ai/ext-shared/list-nav";

export type AppCenterNavKey = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "PageUp" | "PageDown" | "Home" | "End";

const NAV_KEYS: ReadonlySet<string> = new Set<AppCenterNavKey>([
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
]);

/** The keys that move the active App Center item. */
export function isAppCenterNavKey(key: string): key is AppCenterNavKey {
  return NAV_KEYS.has(key);
}

/** One navigable item's viewport box (from getBoundingClientRect). */
export interface NavItemBox {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Group boxes into visual rows by top coordinate (tolerant of sub-pixel differences). */
function buildRows(items: readonly NavItemBox[]): NavItemBox[][] {
  const sorted = [...items].sort((a, b) => (a.top - b.top) || (a.left - b.left));
  const rows: NavItemBox[][] = [];
  const rowTops: number[] = [];
  for (const item of sorted) {
    const h = Math.max(1, item.bottom - item.top);
    const last = rows.length - 1;
    if (last >= 0) {
      const refTop = rowTops[last];
      const refH = Math.max(1, rows[last][0].bottom - rows[last][0].top);
      const tolerance = Math.max(4, Math.min(h, refH) * 0.35);
      if (Math.abs(item.top - refTop) <= tolerance) {
        rows[last].push(item);
        continue;
      }
    }
    rows.push([item]);
    rowTops.push(item.top);
  }
  for (const row of rows) row.sort((a, b) => a.left - b.left);
  return rows;
}

function nearestInRow(row: readonly NavItemBox[], current: NavItemBox): NavItemBox {
  const currentCenter = (current.left + current.right) / 2;
  let best = row[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const item of row) {
    const center = (item.left + item.right) / 2;
    const distance = Math.abs(center - currentCenter);
    if (distance < bestDistance - 0.01) {
      best = item;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Next active item id for a navigation key. `null` means "no highlight / still
 * in the input": Down/Right with no active item selects the first item,
 * Up/Left stays unselected (Search Everywhere semantics).
 */
export function nextActiveId(
  items: readonly NavItemBox[],
  activeId: string | null,
  key: string,
  pageSize = 8,
): string | null {
  if (!isAppCenterNavKey(key) || items.length === 0) return activeId;
  const rows = buildRows(items);
  const flat = rows.flat();
  const currentIndex = activeId ? flat.findIndex((item) => item.id === activeId) : -1;

  if (currentIndex < 0) {
    if (key === "ArrowDown" || key === "ArrowRight" || key === "Home") return flat[0]?.id ?? null;
    if (key === "End") return flat[flat.length - 1]?.id ?? null;
    if (key === "PageDown") {
      const next = nextListIndex(-1, flat.length, "PageDown", pageSize);
      return next < 0 ? null : flat[next]?.id ?? null;
    }
    return null;
  }

  if (key === "Home") return flat[0]?.id ?? null;
  if (key === "End") return flat[flat.length - 1]?.id ?? null;
  if (key === "PageDown" || key === "PageUp") {
    const next = nextListIndex(currentIndex, flat.length, key, pageSize);
    return next < 0 ? null : flat[next]?.id ?? null;
  }

  const current = flat[currentIndex];
  let rowIndex = 0;
  for (let r = 0; r < rows.length; r += 1) {
    if (rows[r].some((item) => item.id === current.id)) {
      rowIndex = r;
      break;
    }
  }
  // Row-major neighbours: Left at a row start crosses to the previous row's end,
  // Right at a row end crosses to the next row's start (clamped at the ends).
  const moveLeft = (): string => flat[Math.max(0, currentIndex - 1)]?.id ?? current.id;
  const moveRight = (): string => flat[Math.min(flat.length - 1, currentIndex + 1)]?.id ?? current.id;

  if (key === "ArrowLeft") return moveLeft();
  if (key === "ArrowRight") return moveRight();
  if (key === "ArrowUp") {
    if (rowIndex <= 0) return moveLeft();
    return nearestInRow(rows[rowIndex - 1], current).id;
  }
  if (key === "ArrowDown") {
    if (rowIndex >= rows.length - 1) return moveRight();
    return nearestInRow(rows[rowIndex + 1], current).id;
  }
  return current.id;
}

export type EscapeLayer = "history" | "info" | "query" | "edit" | "close" | "release";

export interface EscapeState {
  historyOpen: boolean;
  infoOpen: boolean;
  query: string;
  edit: boolean;
  /** Whether the host gave this mount a way to close (topbar panel). */
  canClose: boolean;
}

/**
 * Escape is layered instead of closing the panel outright: close the history
 * popover, close the info sheet, clear the query, leave edit mode, then ask the
 * host to close the panel (or release focus on the always-visible sidebar mount).
 */
export function nextEscapeLayer(state: EscapeState): EscapeLayer {
  if (state.historyOpen) return "history";
  if (state.infoOpen) return "info";
  if (state.query.length > 0) return "query";
  if (state.edit) return "edit";
  return state.canClose ? "close" : "release";
}

export interface SearchRedirectKeyLike {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * Whether a key pressed outside the search input should be typed into it:
 * one printable character, no Ctrl/Alt/Meta (Shift is allowed for uppercase
 * and symbols), no IME composition. Space is left to native button activation
 * so Space on a focused card/button keeps its standard meaning.
 */
export function isSearchRedirectKey(event: SearchRedirectKeyLike): boolean {
  if (event.ctrlKey || event.altKey || event.metaKey) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  const key = event.key;
  if (typeof key !== "string" || key.length !== 1) return false;
  return key !== " ";
}

const EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable='']",
  "[contenteditable='true']",
  "[contenteditable='plaintext-only']",
].join(", ");

/** Whether the event target is a text-editing field that owns keyboard input. */
export function isEditableTarget(target: unknown): boolean {
  if (!target) return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable === true) return true;
  try {
    return typeof el.closest === "function" && Boolean(el.closest(EDITABLE_SELECTOR));
  } catch {
    return false;
  }
}

const INTERACTIVE_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "summary",
  "[role='button']",
  "[role='switch']",
  "[role='tab']",
  "[role='menuitem']",
  "[contenteditable='']",
  "[contenteditable='true']",
  "[contenteditable='plaintext-only']",
].join(", ");

/** Whether the event target is a native/interactive control with its own Enter/Space semantics. */
export function isInteractiveTarget(target: unknown): boolean {
  if (!target) return false;
  const el = target as { tagName?: string; closest?: (selector: string) => unknown };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "SUMMARY") return true;
  try {
    return typeof el.closest === "function" && Boolean(el.closest(INTERACTIVE_SELECTOR));
  } catch {
    return false;
  }
}
