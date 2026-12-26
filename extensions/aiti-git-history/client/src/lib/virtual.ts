/**
 * aiti-git-history · pure windowing math for the commit list (unit-tested; no DOM).
 *
 * The commit list renders a windowed slice of an append-only paged array: rows scroll in a
 * fixed-height viewport (rowHeight fixed), overscan keeps rows above/below the fold, and
 * onEndReached fires once per approach so the caller appends the next engine page (cursor
 * pagination — never re-fetches already-loaded rows).
 */

export interface WindowSpec {
  /** total row count currently loaded */
  count: number;
  /** viewport height in px */
  viewport: number;
  scrollTop: number;
  rowHeight: number;
  overscan?: number;
}

export interface WindowSlice {
  start: number;
  end: number; // exclusive
  /** total list height (scrollTop clamp + scrollbar size) */
  totalHeight: number;
  /** true when the viewport bottom is within threshold of the loaded end → caller appends */
  nearEnd: boolean;
}

const END_THRESHOLD_ROWS = 8;

export function computeWindow(s: WindowSpec): WindowSlice {
  const overscan = Math.max(0, s.overscan ?? 10);
  const totalHeight = s.count * s.rowHeight;
  const maxScroll = Math.max(0, totalHeight - s.viewport);
  const top = Math.max(0, Math.min(s.scrollTop, maxScroll));
  const start = Math.max(0, Math.floor(top / s.rowHeight) - overscan);
  const end = Math.min(s.count, Math.ceil((top + s.viewport) / s.rowHeight) + overscan);
  const nearEnd = s.scrollTop + s.viewport >= totalHeight - END_THRESHOLD_ROWS * s.rowHeight;
  return { start, end, totalHeight, nearEnd };
}
