/**
 * Read-only first paint — turn a text buffer into the first screenfuls plus a
 * line-number ruler that lines up with it.
 *
 * Why: the buffer is already in memory once the file request finishes, while the
 * Monaco AMD chain (~4.5MB) can still be seconds away. editor-app.tsx renders this
 * slice as a plain read-only document and hands over to Monaco when it mounts.
 * The plain view is NOT virtualized, so both bounds matter: a huge document must
 * never turn the first paint itself into a multi-second layout.
 */

/** Matches Monaco's default line height at fontSize 13 (EditorOption.lineHeight). */
export const PLAIN_LINE_HEIGHT = 18;
export const PLAIN_MAX_LINES = 3000;
export const PLAIN_MAX_CHARS = 400_000;

export interface PlainSlice {
  /** Text body; ends with "…" when the buffer was cut. */
  body: string;
  /** Line-number column text (one number per rendered line, "…" on the cut line). */
  gutter: string;
  /** Number of rendered source lines (excluding the "…" marker). */
  lines: number;
  truncated: boolean;
}

/**
 * Slice `text` to at most `maxLines` lines / `maxChars` characters.
 * Line endings are kept as-is (a trailing "\r" renders as a zero-width space).
 */
export function plainSlice(text: string, maxLines = PLAIN_MAX_LINES, maxChars = PLAIN_MAX_CHARS): PlainSlice {
  let cut = 0;
  let lines = 0;
  while (lines < maxLines && cut < text.length) {
    const nl = text.indexOf("\n", cut);
    if (nl === -1) { cut = text.length; break; }
    cut = nl + 1;
    lines += 1;
  }
  let truncated = cut < text.length;
  if (cut > maxChars) { cut = maxChars; truncated = true; }

  let body = text.slice(0, cut);
  // Count what will actually be rendered (the char cap may cut mid-line).
  let count = 0;
  for (let i = body.indexOf("\n"); i !== -1; i = body.indexOf("\n", i + 1)) count += 1;
  if (body.length > 0 && !body.endsWith("\n")) count += 1;

  let gutter = "";
  for (let i = 1; i <= count; i++) gutter += i + "\n";
  if (truncated) {
    // The marker replaces the pending (cut) line so body and ruler stay aligned.
    body = body.replace(/\n$/, "") + "\n…";
    gutter += "…";
  }
  return { body, gutter, lines: count, truncated };
}