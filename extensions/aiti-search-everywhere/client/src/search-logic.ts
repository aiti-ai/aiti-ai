/**
 * search-logic — the pure half of Search Everywhere: the double-Shift gesture,
 * prefix parsing (IDEA ranges and VS Code operators are one state), range
 * cycling and cross-platform path joining.
 *
 * No JSX and no host calls, so `node --test` exercises exactly what the palette
 * runs.
 */

/** One range of the palette; `""` is "everything". */
export type SearchPrefix = "" | ">" | "/" | "s" | "p" | "d" | "w" | "?";

/** The ranges Tab cycles through (help is not a range: `?` opens the help). */
export const RANGE_ORDER: Exclude<SearchPrefix, "?">[] = ["", ">", "s", "p", "/", "d", "w"];

export interface TapLike {
  pointerType?: string;
  clientX?: number;
  clientY?: number;
  button?: number;
  isPrimary?: boolean;
}

/**
 * The double-tap / double-click gesture (a touch screen has no keyboard for Tab
 * or Shift Shift; a mouse double-click is the same gesture on a big screen):
 * two taps of the same pointer within the window and `distancePx`. The mouse
 * window follows the OS double-click default more loosely than touch. Returns
 * a stateful predicate; the returned true consumes the pair.
 */
export function createDoubleTapDetector(opts: { windowMs?: number; distancePx?: number } = {}): (tap: TapLike, now?: number) => boolean {
  const distancePx = opts.distancePx ?? 32;
  let last: { at: number; x: number; y: number } | null = null;
  return (tap, now = Date.now()) => {
    const kind = tap.pointerType;
    if ((kind !== "touch" && kind !== "pen" && kind !== "mouse")
      || (tap.button !== undefined && tap.button !== 0) || tap.isPrimary === false) {
      last = null;
      return false;
    }
    const windowMs = opts.windowMs ?? (kind === "mouse" ? 500 : 350);
    const x = Number(tap.clientX ?? 0);
    const y = Number(tap.clientY ?? 0);
    if (last && now - last.at <= windowMs && Math.hypot(x - last.x, y - last.y) <= distancePx) {
      last = null;
      return true;
    }
    last = { at: now, x, y };
    return false;
  };
}

export interface KeyLike {
  key: string;
  type?: string;
  keyCode?: number;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}

/**
 * The double-Shift gesture, shaped like IntelliJ's ModifierKeyDoubleClickHandler:
 * a complete Shift down -> up -> down -> up sequence where every step follows the
 * previous one within `windowMs` (IDEA uses 300 ms), with no other key between,
 * no other modifier, no auto-repeat and no IME-owned event. Firing on the second
 * release (not the second press) gives an intervening key the chance to cancel
 * the gesture first. Returns a stateful predicate; the returned true consumes
 * the pair.
 */
export function createDoubleShiftDetector(windowMs = 300): (event: KeyLike, now?: number) => boolean {
  let firstPressed = false;
  let firstReleased = false;
  let secondPressed = false;
  let lastAt = 0;
  const reset = () => {
    firstPressed = false;
    firstReleased = false;
    secondPressed = false;
    lastAt = 0;
  };
  return (event, now = Date.now()) => {
    // IME-owned keys: composing text, the legacy Chrome marker, and the
    // placeholder keys an input method reports for keys it consumed.
    const imeOwned = event.isComposing || event.keyCode === 229
      || event.key === "Process" || event.key === "Unidentified";
    if (event.key !== "Shift" || imeOwned || event.repeat
      || event.ctrlKey || event.altKey || event.metaKey) {
      reset();
      return false;
    }
    if (firstPressed && now - lastAt > windowMs) {
      reset();
      return false;
    }
    if (event.type !== "keyup") {
      if (!firstPressed) {
        firstPressed = true;
        lastAt = now;
      } else if (firstReleased && !secondPressed) {
        secondPressed = true;
        lastAt = now;
      } else {
        // A repeat while the first Shift is still held: not a tap pair.
        reset();
      }
      return false;
    }
    if (firstPressed && !firstReleased) {
      firstReleased = true;
      lastAt = now;
      return false;
    }
    const fired = firstPressed && firstReleased && secondPressed;
    reset();
    return fired;
  };
}

/**
 * Splits the input into range + query. `>`/`/`/`?` are one-character operators
 * (VS Code style); `s `, `d ` and `w ` need the space so a session titled
 * "search" is still searchable without being read as a range.
 */
export function parsePrefix(input: string): { prefix: SearchPrefix; query: string } {
  const text = input;
  if (text.startsWith(">")) return { prefix: ">", query: text.slice(1).trimStart() };
  if (text.startsWith("/")) return { prefix: "/", query: text.slice(1).trimStart() };
  if (text.startsWith("?")) return { prefix: "?", query: text.slice(1).trimStart() };
  for (const prefix of ["s", "p", "d", "w"] as const) {
    if (text.startsWith(`${prefix} `)) return { prefix, query: text.slice(2) };
  }
  return { prefix: "", query: text };
}

/** The input text a range chip writes (the inverse of parsePrefix). */
export function rangeInput(prefix: SearchPrefix): string {
  if (prefix === ">") return ">";
  if (prefix === "/") return "/";
  if (prefix === "s" || prefix === "p" || prefix === "d" || prefix === "w") return `${prefix} `;
  return "";
}

/** Tab / Shift+Tab over the ranges. */
export function nextRange(prefix: SearchPrefix, direction: 1 | -1): SearchPrefix {
  const current = RANGE_ORDER.indexOf(prefix as Exclude<SearchPrefix, "?">);
  const index = current === -1 ? 0 : current;
  return RANGE_ORDER[(index + direction + RANGE_ORDER.length) % RANGE_ORDER.length];
}

/** Per-provider cap: everything mode stays a summary, a chosen range goes deep
 *  (prompt history wants the whole session, so it gets a much larger cap). */
export function groupLimit(prefix: SearchPrefix): number {
  if (prefix === "p") return 500;
  return prefix === "" ? 5 : 20;
}

/**
 * Joins a relative index path onto the workspace directory. The separator
 * follows the base (Windows drive paths keep `\`), and an already-absolute
 * relative path is returned as-is.
 */
export function joinPath(base: string, relative: string): string {
  if (/^(?:[a-zA-Z]:[\\/]|[\\/])/.test(relative)) return relative;
  const sep = base.includes("\\") ? "\\" : "/";
  const trimmedBase = base.replace(/[\\/]+$/, "");
  const trimmedRel = relative.replace(/^[\\/]+/, "");
  // The index speaks "/" even on Windows; align it with the base's separator.
  const normalizedRel = sep === "\\" ? trimmedRel.replace(/\//g, "\\") : trimmedRel.replace(/\\/g, "/");
  return `${trimmedBase}${sep}${normalizedRel}`;
}

/** Case-insensitive prompt match over the text plus optional name/tag fields. */
export function promptMatches(query: string, ...fields: Array<string | undefined | null>): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(needle));
}

/** Concatenates two lists, dropping later items whose key already appeared (favorites win over history). */
export function mergeByKey<T>(first: readonly T[], second: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of [...first, ...second]) {
    const k = key(item).trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/** Keys that move the palette's result selection. */
export type ListNavKey = "ArrowDown" | "ArrowUp" | "PageDown" | "PageUp" | "Home" | "End";

/**
 * The next list selection. `-1` means "no row selected, back in the input",
 * so ArrowUp from the first result leaves the list instead of sticking to it.
 * Page moves use the visible page size; Home/End jump to the ends.
 */
export function nextSelection(current: number, count: number, key: ListNavKey, pageSize = 10): number {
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

/** The final path segment, for a file/tab title. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
