/**
 * tree-keyboard.ts — pure keyboard logic for the folder tree and its search results.
 *
 * Mirrors the classic Windows Explorer list-view incremental search:
 * - printable characters build a prefix buffer that expires after one second;
 * - typing a different character extends the prefix (case-insensitive, from the top);
 * - repeating the same character cycles through the rows that start with it;
 * - Backspace trims the buffer, Esc / navigation clears it.
 *
 * No DOM and no JSX so `node --test` exercises exactly what FolderBrowser runs.
 */

/** Windows SDK: the incremental search timeout is fixed at one second. */
export const TYPEAHEAD_TIMEOUT_MS = 1000;

export interface TreeRowLike {
  path: string;
  name: string;
  isDir?: boolean;
}

export interface TypeAheadState {
  buffer: string;
  /** Timestamp (ms) of the last type-ahead key. */
  at: number;
}

export type RowNavKey = "ArrowDown" | "ArrowUp" | "PageUp" | "PageDown" | "Home" | "End";

function allSameChar(text: string): boolean {
  if (!text) return false;
  const first = text[0].toLowerCase();
  for (let i = 1; i < text.length; i += 1) {
    if (text[i].toLowerCase() !== first) return false;
  }
  return true;
}

function startsWithCI(name: string, prefix: string): boolean {
  if (!prefix) return false;
  return name.toLowerCase().startsWith(prefix.toLowerCase());
}

/** First visible row whose name starts with the prefix, scanning from the top. */
export function firstPrefixIndex(rows: readonly TreeRowLike[], prefix: string): number {
  if (!prefix) return -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (startsWithCI(rows[i].name, prefix)) return i;
  }
  return -1;
}

/** Next row (cycling, starting after activeIndex) whose name starts with the character. */
export function nextRepeatedIndex(rows: readonly TreeRowLike[], char: string, activeIndex: number): number {
  const count = rows.length;
  if (count <= 0 || !char) return -1;
  const start = activeIndex >= 0 ? activeIndex + 1 : 0;
  for (let k = 0; k < count; k += 1) {
    const i = ((start + k) % count + count) % count;
    if (startsWithCI(rows[i].name, char)) return i;
  }
  return -1;
}

/** Whether a type-ahead buffer is still inside its one-second window. */
export function typeAheadAlive(state: TypeAheadState | null, now: number): boolean {
  return !!state && now >= state.at && now - state.at <= TYPEAHEAD_TIMEOUT_MS;
}

/**
 * Feed one printable character into the type-ahead buffer.
 * Returns the next buffer state and the row index to select (unchanged when nothing matched).
 */
export function stepTypeAhead(
  prev: TypeAheadState | null,
  char: string,
  rows: readonly TreeRowLike[],
  activeIndex: number,
  now: number,
): { state: TypeAheadState; index: number } {
  const alive = typeAheadAlive(prev, now);
  const base = alive && prev ? prev.buffer : "";
  const buffer = base + char;
  const state: TypeAheadState = { buffer, at: now };
  const typed = char.toLowerCase();

  // Repeated same character: keep the accumulated buffer but cycle through rows
  // starting with that character (Explorer's "press L again for the next L item").
  if (base.length > 0 && allSameChar(base) && typed === base[0].toLowerCase()) {
    const index = nextRepeatedIndex(rows, char, activeIndex);
    return { state, index: index >= 0 ? index : activeIndex };
  }

  // Prefix mode: select the first row from the top that starts with the whole buffer.
  const index = firstPrefixIndex(rows, buffer);
  return { state, index: index >= 0 ? index : activeIndex };
}

/** Backspace inside an active type-ahead buffer: drop the last character and re-match. */
export function backspaceTypeAhead(
  prev: TypeAheadState | null,
  rows: readonly TreeRowLike[],
  activeIndex: number,
  now: number,
): { state: TypeAheadState | null; index: number } {
  if (!typeAheadAlive(prev, now) || !prev) return { state: null, index: activeIndex };
  const buffer = prev.buffer.slice(0, -1);
  if (!buffer) return { state: null, index: activeIndex };
  // A run of repeated letters collapses back to its single letter (first matching row from top).
  const query = allSameChar(buffer) ? buffer[0] : buffer;
  const index = firstPrefixIndex(rows, query);
  return { state: { buffer, at: now }, index: index >= 0 ? index : activeIndex };
}

/** Row navigation for the tree container: arrows clamp at the ends (no cycling). */
export function nextRowIndex(current: number, count: number, key: RowNavKey, pageSize = 10): number {
  if (count <= 0) return -1;
  const last = count - 1;
  const page = Math.max(1, Math.floor(pageSize));
  if (current < 0) {
    switch (key) {
      case "ArrowDown": return 0;
      case "ArrowUp": return last;
      case "Home": return 0;
      case "End": return last;
      case "PageDown": return Math.min(page - 1, last);
      case "PageUp": return Math.max(0, last - page + 1);
    }
  }
  switch (key) {
    case "ArrowDown": return Math.min(current + 1, last);
    case "ArrowUp": return Math.max(current - 1, 0);
    case "PageDown": return Math.min(current + page, last);
    case "PageUp": return Math.max(current - page, 0);
    case "Home": return 0;
    case "End": return last;
  }
}

/**
 * Search-result selection in the search box (Search Everywhere semantics):
 * ArrowUp from the first row returns to the input (-1), ArrowDown re-enters the list.
 */
export function nextSearchSelection(current: number, count: number, key: RowNavKey, pageSize = 10): number {
  if (count <= 0) return -1;
  const last = count - 1;
  const page = Math.max(1, Math.floor(pageSize));
  switch (key) {
    case "ArrowDown": return current < 0 ? 0 : Math.min(current + 1, last);
    case "ArrowUp": return current <= 0 ? -1 : current - 1;
    case "PageDown": return Math.min((current < 0 ? -1 : current) + page, last);
    case "PageUp": return current <= 0 ? -1 : Math.max(0, current - page);
    case "Home": return 0;
    case "End": return last;
  }
}
