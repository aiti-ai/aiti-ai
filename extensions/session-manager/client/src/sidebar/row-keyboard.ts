/**
 * Keyboard navigation shared by every session row surface: the dock's tree and
 * the All Sessions panel (the flat list). ↓/↑ move the focus between the rows
 * that are actually on the page (the tree virtualizes, so folded-away rows are
 * not here), and ↑ on the first row goes back to the search box.
 *
 * Scope: a row's list is its nearest `[data-sm-session-list]` ancestor, so the
 * dock and the panel never steal each other's focus; the search box is the
 * `[data-sm-session-search]` input inside the surface (falling back to the
 * first one on the page for surfaces that do not carry it).
 */
export const SESSION_ROW_SELECTOR = "[data-sm-session-row]";
export const SESSION_SEARCH_SELECTOR = "[data-sm-session-search]";

function scopeOf(from: HTMLElement): ParentNode {
  return from.closest("[data-sm-session-list]") ?? document;
}

function visibleRows(from: HTMLElement): HTMLElement[] {
  return Array.from(scopeOf(from).querySelectorAll<HTMLElement>(SESSION_ROW_SELECTOR))
    .filter((row) => row.getClientRects().length > 0);
}

export function focusSessionRow(row: HTMLElement): void {
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: "nearest" });
}

/** ↑/↓: the row before/after `from` in its list; ↑ past the first row is the search box. */
export function focusAdjacentSessionRow(from: HTMLElement, direction: 1 | -1): void {
  const rows = visibleRows(from);
  const index = rows.indexOf(from);
  const next = rows[index + direction];
  if (next) {
    focusSessionRow(next);
    return;
  }
  if (direction < 0) focusSessionSearch(from);
}

/** The search box's ↓: the list's first row (the one just under the box). */
export function focusFirstSessionRow(from: HTMLElement): void {
  const first = visibleRows(from)[0];
  if (first) focusSessionRow(first);
}

export function focusSessionSearch(from: HTMLElement): void {
  const scope = from.closest("[data-sm-session-surface]") ?? document;
  const search = scope.querySelector<HTMLElement>(SESSION_SEARCH_SELECTOR)
    ?? document.querySelector<HTMLElement>(SESSION_SEARCH_SELECTOR);
  search?.focus();
}