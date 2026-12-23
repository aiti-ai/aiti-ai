/**
 * Pure content helpers of the draft pad (no React, no host):
 * file classification, image merge and caret insertion.
 * Unit-tested in pad-content.test.mjs.
 */

export interface PadImage {
  data: string;
  mimeType: string;
}

const TEXT_EXTENSIONS =
  /\.(txt|md|markdown|mdx|json|jsonl|ndjson|ya?ml|toml|xml|csv|tsv|log|ts|tsx|js|jsx|mjs|cjs|css|scss|less|html?|py|rb|go|rs|java|kt|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|ini|cfg|conf|env|gitignore)$/i;

/**
 * Files the pad reads as text: a text MIME, a structured-text MIME, or a text
 * extension (also for nameless/octet-stream uploads). Images and binaries are
 * not text-like.
 */
export function isTextLikeFile(file: { name: string; type: string }): boolean {
  if (file.type.startsWith("text/")) return true;
  if (/[+/](json|xml|yaml|x-yaml|javascript|ecmascript|x-sh|x-httpd-php)$/.test(file.type)) return true;
  if (file.type && !file.type.startsWith("application/")) return false;
  return TEXT_EXTENSIONS.test(file.name);
}

/**
 * Append images de-duplicated by content and capped at `max`.
 * Returns `current` untouched when nothing new was added.
 */
export function mergePadImages(current: PadImage[], added: PadImage[], max: number): PadImage[] {
  const out = current.slice(0, max);
  const seen = new Set(out.map((image) => image.mimeType + ":" + image.data));
  let changed = false;
  for (const image of added) {
    if (out.length >= max) break;
    const id = image.mimeType + ":" + image.data;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(image);
    changed = true;
  }
  return changed || current.length > max ? out : current;
}

/** Insert `insert` over [start, end]; the caret lands right after the inserted text. */
export function insertAtSelection(
  text: string,
  start: number,
  end: number,
  insert: string,
): { text: string; caret: number } {
  const from = Math.max(0, Math.min(start, text.length));
  const to = Math.max(from, Math.min(end, text.length));
  return { text: text.slice(0, from) + insert + text.slice(to), caret: from + insert.length };
}
