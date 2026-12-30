/** Pure helpers for the shared PPT AI composer (no React, no host). */

export interface ComposerImage {
  data: string;
  mimeType: string;
}

export const MAX_COMPOSER_IMAGES = 10;
export const MAX_COMPOSER_IMAGE_BYTES = 10 * 1024 * 1024;
export const COMPOSITION_END_ENTER_GRACE_MS = 100;

export interface UploadResponse {
  uploaded?: string[];
  skipped?: string[];
  errors?: Array<{ name: string; error: string }>;
  error?: string;
}

/** Append images de-duplicated by content and capped at `max`. Returns `current` unchanged when nothing was added. */
export function mergeComposerImages(
  current: ComposerImage[],
  added: ComposerImage[],
  max = MAX_COMPOSER_IMAGES,
): ComposerImage[] {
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

/** One @file token, quoted like the chat composer's when the path needs it. */
export function atMentionText(path: string): string {
  const text = path.startsWith("!") ? `./${path}` : path;
  return (/\s/.test(text) || /^\/[^/]+$/.test(text) ? `"${text}"` : text) + " ";
}

/** Parse a data URL into the `{data, mimeType}` shape the chat attachment pipeline expects. */
export function dataUrlToImage(url: string, fallbackMime: string): ComposerImage | null {
  const raw = String(url || "");
  const comma = raw.indexOf(",");
  if (comma <= 0) return null;
  const head = raw.slice(0, comma);
  const data = raw.slice(comma + 1);
  if (!data) return null;
  const mimeMatch = /^data:([^;,]+)/i.exec(head);
  const mimeType = (mimeMatch && mimeMatch[1]) || String(fallbackMime || "").trim();
  if (!mimeType || !mimeType.startsWith("image/")) return null;
  return { data, mimeType };
}

export function isImageFile(file: { type?: string } | null | undefined): boolean {
  return !!file && String(file.type || "").startsWith("image/");
}

/** Sum of uploaded + skipped names as @file mentions (server `skipped` = already present). */
export function attachmentMentionsFromUpload(result: UploadResponse | null | undefined): string {
  if (!result) return "";
  const names = [...(result.uploaded ?? []), ...(result.skipped ?? [])];
  return names.map((name) => atMentionText(`.pi-attachments/${name}`)).join("");
}

/** Readable error summary from an upload response (empty string when there are no errors). */
export function uploadErrorsText(result: UploadResponse | null | undefined): string {
  if (!result) return "";
  const errors = result.errors ?? [];
  if (errors.length > 0) return errors.map((e) => `${e.name}: ${e.error}`).join(", ");
  return result.error ? String(result.error) : "";
}

export type ComposerEnterAction = "ignore" | "swallow" | "newline" | "send";

/**
 * Keyboard decision for Enter in the AI composer:
 * - IME composition owns Enter (including the Safari grace window after compositionend).
 * - Shift+Enter inserts a newline; plain Enter (and Ctrl/Cmd+Enter) sends.
 */
export function composerEnterAction(params: {
  key: string;
  shiftKey?: boolean;
  composing?: boolean;
  nativeComposing?: boolean;
  keyCode?: number;
  msSinceCompositionEnd?: number;
  graceMs?: number;
}): ComposerEnterAction {
  if (params.key !== "Enter") return "ignore";
  if (params.composing || params.nativeComposing || params.keyCode === 229) return "ignore";
  const grace = params.graceMs ?? COMPOSITION_END_ENTER_GRACE_MS;
  if (typeof params.msSinceCompositionEnd === "number" && params.msSinceCompositionEnd >= 0 && params.msSinceCompositionEnd < grace) {
    return "swallow";
  }
  if (params.shiftKey) return "newline";
  return "send";
}
