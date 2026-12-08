const ANSI_ESCAPE_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const ANSI_ESCAPE_AT_START_RE = /^\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/;
// pi-tui's zero-width APC markers: CURSOR_MARKER `\x1B_pi:c\x07` and the fake cursor's
// FAKE_CURSOR_START / FAKE_CURSOR_END (`\x1B_pi:fc\x07`, `\x1B_pi:/fc\x07`). pi's TUI turns the fake
// cursor into reverse video, which ansi_up does not draw, so all of them are dropped. A marker never
// spans a line: an unterminated one must not swallow the text up to a later BEL.
export const TUI_CURSOR_MARKER_RE = /\x1B_pi:[^\x07\x1B\n]*(?:\x07|\x1B\\)/g;

export function stripAnsi(text: string): string {
  // Called on whole streamed replies: text with no ESC skips both scans.
  if (!text.includes("\x1B")) return text;
  return text.replace(TUI_CURSOR_MARKER_RE, "").replace(ANSI_ESCAPE_RE, "");
}

function visibleCharPositions(text: string): Array<{ start: number; end: number; char: string }> {
  const positions: Array<{ start: number; end: number; char: string }> = [];
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const match = text.slice(i).match(ANSI_ESCAPE_AT_START_RE);
      if (match) {
        i += match[0].length;
        continue;
      }
    }
    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    positions.push({ start: i, end: i + char.length, char });
    i += char.length;
  }
  return positions;
}

function removeVisibleCharAt(text: string, index: number): string {
  const positions = visibleCharPositions(text);
  const pos = positions[index];
  if (!pos) return text;
  return text.slice(0, pos.start) + text.slice(pos.end);
}

function firstVisibleChar(text: string): string | undefined {
  return visibleCharPositions(text)[0]?.char;
}

function lastNonSpaceVisibleCharIndex(text: string): number {
  const positions = visibleCharPositions(text);
  for (let i = positions.length - 1; i >= 0; i--) {
    if (positions[i].char.trim() !== "") return i;
  }
  return -1;
}

/**
 * Drops trailing spaces that carry no styling. A space inside an SGR run is content: a
 * component paints a selected cell as a background-coloured `"   "`, and stripping those
 * spaces leaves an empty span and therefore no highlight at all — which is exactly what
 * happened to a cursor sitting in the last column of a row, where the cell is the last
 * thing on the line. Padding after the last escape is still just padding.
 */
function trimEndVisibleSpaces(text: string): string {
  let lastEscapeEnd = -1;
  for (const match of text.matchAll(/\x1b\[[0-9;]*m/g)) lastEscapeEnd = (match.index ?? 0) + match[0].length;
  let next = text;
  // Backwards, so a removal never shifts the offsets of the characters still to inspect.
  for (const pos of visibleCharPositions(text).reverse()) {
    if (pos.char.trim() !== "") break;
    if (pos.start < lastEscapeEnd) break;   // strictly inside a styled run
    next = next.slice(0, pos.start) + next.slice(pos.end);
  }
  return next;
}

/**
 * A framed block, as pi-tui's Box draws one: a cornered top and bottom line with a solid
 * run of the same border down both sides of what sits between them. Components that draw
 * their own box art (a tic-tac-toe grid, a table) have neither, and stripping a "border"
 * from those eats real content — the middle `│` of an empty last cell, for instance.
 */
function isFramedBlock(plain: readonly string[]): boolean {
  const filled = plain.map((line, index) => (line.trim() ? index : -1)).filter((index) => index >= 0);
  if (filled.length < 3) return false;
  const top = filled[0];
  const bottom = filled[filled.length - 1];
  if (!/^[┌╭][^\n]*[┐╮]$/.test(plain[top].trim())) return false;
  if (!/^[└╰][^\n]*[┘╯]$/.test(plain[bottom].trim())) return false;
  const inside = plain.slice(top + 1, bottom).filter((line) => line.trim());
  if (inside.length === 0) return false;
  const bordered = inside.filter((line) => {
    const text = line.trim();
    return /^[│┃]/.test(text) && /[│┃]$/.test(text);
  }).length;
  return bordered * 10 >= inside.length * 6;
}

export function normalizeCustomPanelLines(lines: string[]): string[] {
  const horizontalFrameLine = /^[┌├└╭╰][─┬┴┼]+[┐┤┘╮╯]$/;
  const withoutCursor = lines.map((line) => line.replace(TUI_CURSOR_MARKER_RE, ""));
  const plainLines = withoutCursor.map((line) => stripAnsi(line).trimEnd());
  const framed = isFramedBlock(plainLines);
  const normalized: string[] = [];

  for (const [index, lineWithoutCursor] of withoutCursor.entries()) {
    const plain = plainLines[index];
    // Frame rules only belong to a frame: inside a component's own art they are content.
    if (framed && horizontalFrameLine.test(plain)) continue;

    let line = lineWithoutCursor;
    if (framed) {
      const first = firstVisibleChar(line);
      if (first === "│" || first === "┃") {
        line = removeVisibleCharAt(line, 0);
        if (firstVisibleChar(line) === " ") line = removeVisibleCharAt(line, 0);
      }
      const rightBorderIndex = lastNonSpaceVisibleCharIndex(line);
      const rightBorder = rightBorderIndex >= 0 ? visibleCharPositions(line)[rightBorderIndex]?.char : undefined;
      if (rightBorder === "│" || rightBorder === "┃") line = removeVisibleCharAt(line, rightBorderIndex);
    }

    normalized.push(trimEndVisibleSpaces(line));
  }

  // A frame's own top and bottom lines disappear with the frame (an empty box included).
  if (framed) {
    const isFrameLine = (line: string): boolean => {
      const text = stripAnsi(line).trim();
      return /^[┌╭][^\n]*[┐╮]$/.test(text) || /^[└╰][^\n]*[┘╯]$/.test(text);
    };
    while (normalized.length > 0 && isFrameLine(normalized[0])) normalized.shift();
    while (normalized.length > 0 && isFrameLine(normalized[normalized.length - 1])) normalized.pop();
  }

  while (normalized.length > 0 && stripAnsi(normalized[0]).trim() === "") normalized.shift();
  while (normalized.length > 0 && stripAnsi(normalized[normalized.length - 1]).trim() === "") normalized.pop();
  return normalized.length ? normalized : withoutCursor;
}
