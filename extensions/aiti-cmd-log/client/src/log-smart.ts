/**
 * aiti-cmd-log · log text ↔ aiti-msg-smart popover adapter (pure logic).
 *
 * The follow view hands log lines and selections to aiti-msg-smart's
 * `aiti-msg-smart.popover` service (the same engine chat paragraphs and the
 * aiti-editor preview use). Everything here is DOM-free so it runs in node
 * tests:
 *   - row ↔ character offset over the viewer's text;
 *   - the @ mention text of a log file (same format as the host's
 *     buildFileLineMentionText: `@path:12-18 `, the path quoted when it has
 *     spaces);
 *   - 1-based file line numbers only when the loaded window starts at byte 0:
 *     the viewer loads a tail window of big logs, so a shown row is not a file
 *     line number otherwise.
 */

/** Lines of the viewer text, same indexing as `pre.textContent.split("\n")`. */
export function splitLines(text: string): string[] {
  return String(text ?? "").split("\n");
}

/** 0-based row of a character offset (clamped to the text). */
export function rowAtOffset(text: string, offset: number): number {
  const src = String(text ?? "");
  const n = Number(offset);
  const end = Math.max(0, Math.min(Number.isFinite(n) ? Math.floor(n) : 0, src.length));
  let row = 0;
  for (let i = 0; i < end; i++) if (src.charCodeAt(i) === 10) row++;
  return row;
}

/** 1-based file line of a shown row, or null when the window starts mid-file. */
export function fileLineOf(startByteOffset: number, row: number): number | null {
  const start = Number(startByteOffset);
  const r = Number(row);
  if (!Number.isFinite(start) || start !== 0) return null;
  if (!Number.isFinite(r) || r < 0) return null;
  return Math.floor(r) + 1;
}

/**
 * @ mention of a log file; `@path:12-18 ` when a line range is known.
 * Mirrors the host's buildFileLineMentionText (quotes only the path).
 */
export function buildLogAtText(path: string, startLine?: number | null, endLine?: number | null): string {
  const p = String(path ?? "");
  if (!p) return "";
  const mention = p.includes(" ") ? `@"${p}"` : `@${p}`;
  const s = Number(startLine);
  if (!Number.isFinite(s) || s < 1) return `${mention} `;
  const e = Number(endLine);
  const rawEnd = Number.isFinite(e) ? e : s;
  const first = Math.max(1, Math.floor(Math.min(s, rawEnd)));
  const last = Math.max(first, Math.floor(Math.max(s, rawEnd)));
  return `${mention}:${first === last ? first : `${first}-${last}`} `;
}

/** Ordered inclusive row range from two rows (either order, clamped to 0). */
export function rowRange(a: number, b: number): { start: number; end: number } {
  const x = Math.max(0, Math.floor(Number(a) || 0));
  const y = Math.max(0, Math.floor(Number(b) || 0));
  return { start: Math.min(x, y), end: Math.max(x, y) };
}
