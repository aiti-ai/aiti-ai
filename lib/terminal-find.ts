/**
 * Terminal find: matching over the buffer's lines (pure, so it is tested in
 * Node). The panel reads xterm's buffer into plain strings, calls this, and
 * turns a match into a selection + scroll.
 *
 * Decorations would highlight every match, but xterm's decoration API is
 * proposed-only (`allowProposedApi`) and the terminal does not opt in; the
 * current match is shown as a real selection instead.
 */

export interface TerminalFindOptions {
  caseSensitive?: boolean;
  regex?: boolean;
}

export interface TerminalFindMatch {
  /** 0-based buffer line (scrollback included). */
  row: number;
  column: number;
  length: number;
}

/** Cap: a huge scrollback with a one-letter query must not build an unbounded list. */
export const TERMINAL_FIND_MAX_MATCHES = 5000;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every non-empty match, in buffer order. A malformed regular expression matches nothing. */
export function findTerminalMatches(lines: readonly string[], query: string, options: TerminalFindOptions = {}): TerminalFindMatch[] {
  if (!query) return [];
  let pattern: RegExp;
  try {
    pattern = new RegExp(options.regex ? query : escapeRegExp(query), options.caseSensitive ? "g" : "gi");
  } catch {
    return [];
  }
  const matches: TerminalFindMatch[] = [];
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row];
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(line)) !== null) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      matches.push({ row, column: match.index, length: match[0].length });
      if (matches.length >= TERMINAL_FIND_MAX_MATCHES) return matches;
    }
  }
  return matches;
}

/**
 * The match to go to: the first one at or after `row` (wrapping) when going
 * forward, the last one at or before it (wrapping) when going backward.
 */
export function nextTerminalMatch(matches: readonly TerminalFindMatch[], row: number, direction: "next" | "prev" = "next"): number {
  if (matches.length === 0) return -1;
  if (direction === "next") {
    const index = matches.findIndex((match) => match.row >= row);
    return index === -1 ? 0 : index;
  }
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    if (matches[index].row <= row) return index;
  }
  return matches.length - 1;
}
