/**
 * List navigation shared by search-style lists (the directory picker's filtered folder
 * list). The semantics mirror the search-everywhere palette so ↑/↓/Page/Home/End feel
 * the same everywhere; pure (no DOM) so every list surface can unit-test it.
 *
 * Consumers: extensions/_shared/directory-picker.tsx (path bar edit mode).
 */

/** Keys that move a list's active row. */
export type ListNavKey = "ArrowDown" | "ArrowUp" | "PageDown" | "PageUp" | "Home" | "End";

/** True when the key is one of the list-navigation keys above. */
export function isListNavKey(key: string): key is ListNavKey {
  return key === "ArrowDown" || key === "ArrowUp" || key === "PageDown" || key === "PageUp" || key === "Home" || key === "End";
}

/**
 * The next row index. `-1` means "no row active, back in the input", so ArrowUp
 * from the first row leaves the list instead of sticking to it. Page moves use
 * the visible page size; Home/End jump to the ends.
 */
export function nextListIndex(current: number, count: number, key: ListNavKey, pageSize = 10): number {
  if (count <= 0) return -1;
  const last = count - 1;
  const page = Math.max(1, Math.floor(pageSize));
  switch (key) {
    case "ArrowDown":
      return current < 0 ? 0 : Math.min(current + 1, last);
    case "ArrowUp":
      return current <= 0 ? -1 : current - 1;
    case "PageDown":
      return Math.min((current < 0 ? -1 : current) + page, last);
    case "PageUp":
      return current <= 0 ? -1 : Math.max(0, current - page);
    case "Home":
      return 0;
    case "End":
      return last;
  }
}

/**
 * Case-insensitive needle filter that keeps the input order except for ranking:
 * names starting with the needle come first, names merely containing it after.
 * An empty needle returns the list untouched (copy, so callers never alias it).
 */
export function filterByNeedle<T>(items: readonly T[], needle: string, nameOf: (item: T) => string): T[] {
  const q = needle.trim().toLowerCase();
  if (!q) return items.slice();
  const prefix: T[] = [];
  const inner: T[] = [];
  for (const item of items) {
    const name = nameOf(item).toLowerCase();
    if (name.startsWith(q)) prefix.push(item);
    else if (name.includes(q)) inner.push(item);
  }
  return [...prefix, ...inner];
}
