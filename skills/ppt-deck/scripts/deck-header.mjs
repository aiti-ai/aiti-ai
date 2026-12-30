/**
 * Shared `.ppt.html` header helpers (deck marker + AI authoring note).
 *
 * The deck marker must stay at byte 0 (file-type detection / lazy deck index).
 * The AI hint is a versioned HTML comment placed right after <!DOCTYPE html>;
 * see https://aiti.pw/guide/ppt-html-spec.html for the full format spec.
 */

export const DECK_MARKER_PREFIX = "<!-- aiti-ppt-deck:";
export const DECK_MARKER_VERSION = 1;
export const DECK_AI_HINT_PREFIX = "<!-- aiti-ppt-deck-ai:";
export const DECK_AI_HINT_VERSION = 2;
export const DECK_AI_HINT_SPEC_URL = "https://aiti.pw/guide/ppt-html-spec.html";

export function deckMarkerLine(version = DECK_MARKER_VERSION) {
  return `${DECK_MARKER_PREFIX}${version} -->`;
}

export function deckAiHintBlock(version = DECK_AI_HINT_VERSION) {
  return `${DECK_AI_HINT_PREFIX}${version}
  AI authoring note: this is a .ppt.html slide deck (aiti-ppt v1). Each slide is one .slide
  block, fixed 1920x1080 px (or the imported native size), position:relative; overflow:hidden.
  Use fixed-px layout, real text elements and data-pptx-notes="..." for speaker notes.
  Images: https (CORS), relative asset paths or data: URI. Narration: per-slide <ppt-narration>
  custom elements (script text + timing/subtitle + audio source).
  Elements (optional): ppt-background / ppt-header / ppt-footer / ppt-page-number / ppt-narration
  in slides (attributes are the config); run scripts/ppt-elements.mjs sync after manual edits.
  Keep this note and the byte-0 deck marker; leave the data-aiti-player block untouched.
  Full spec: ${DECK_AI_HINT_SPEC_URL}
-->`;
}

/** Normalize a deck header: byte-0 marker + one current AI hint right after the doctype. */
export function withDeckHeader(html, version = DECK_MARKER_VERSION) {
  let s = String(html ?? "");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (!s.startsWith(DECK_MARKER_PREFIX)) s = `${deckMarkerLine(version)}\n${s}`;
  s = s.replace(/<!-- aiti-ppt-deck-ai:[\s\S]*?-->[ \t]*\r?\n?/g, "");
  const hint = deckAiHintBlock();
  const doctype = /<!DOCTYPE\s+html[^>]*>/i.exec(s);
  // Fall back to the line after the byte-0 marker when the doctype is missing.
  const at = doctype ? doctype.index + doctype[0].length : s.indexOf("-->") + 3;
  const rest = s.slice(at).replace(/^\r?\n/, "");
  return `${s.slice(0, at)}\n${hint}${rest ? `\n${rest}` : ""}`;
}
