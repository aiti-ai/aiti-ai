/**
 * app-center-keyboard — pure keyboard helpers for the App Center.
 *
 * Kept JSX-free so node --test exercises the selection, Escape layering and
 * type-to-search rules without a DOM. The shared list-nav semantics (up/down
 * walk, page moves, Home/End) stay in @aiti-ai/ext-shared/list-nav so App
 * Center and the directory picker feel the same.
 */
import { isListNavKey, nextListIndex, type ListNavKey } from "@aiti-ai/ext-shared/list-nav";

export type AppCenterNavKey = ListNavKey;

/** The keys that move the active App Center item. */
export function isAppCenterNavKey(key: string): key is AppCenterNavKey {
  return isListNavKey(key);
}

/**
 * Next active item id for a navigation key. `null` means "back in the input /
 * no highlight": ArrowUp from the first item leaves the list, matching Search
 * Everywhere. Page moves use the visible page size; Home/End jump to the ends.
 */
export function nextActiveId(
  orderedIds: readonly string[],
  activeId: string | null,
  key: string,
  pageSize = 8,
): string | null {
  if (!isAppCenterNavKey(key) || orderedIds.length === 0) return activeId;
  const current = activeId ? orderedIds.indexOf(activeId) : -1;
  const index = nextListIndex(current, orderedIds.length, key, pageSize);
  return index < 0 ? null : orderedIds[index] ?? null;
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
