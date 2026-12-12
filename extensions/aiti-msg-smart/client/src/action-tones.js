/**
 * action-tones — semantic tone (visual family) for the popover action buttons.
 *
 * Pure data + pure functions: no React, no DOM, no requests, no deploy assets.
 * Every button in a card resolves one tone, which is applied as a delta over the
 * base `actionBtnStyle` (defined in index.js):
 *
 *   content   text operations that keep you in place (copy / quote / bookmark …)
 *             → the ORIGINAL pill look, zero delta (the base style is the content tone)
 *   outbound  push the content somewhere else (share / new session / open url …)
 *             → accent outline, transparent fill
 *   navigate  open or locate a local object, read-only (file / folder / reveal)
 *             → muted text, plain border
 *   command   execute something on the host (aiti-cmd actions)
 *             → monospace label, neutral text-tinted fill
 *   toggle    expand / collapse a tool card
 *             → ghost button (no border)
 *
 * Orthogonal modifiers, applied after the tone (priority: tone → unavailable → danger):
 *   unavailable  muted + faded (the action cannot run right now)
 *   danger       red text/border/tint (destructive command; keeps the command font)
 *
 * Provider contract (all optional, backward compatible): a topic item may carry
 * `tone: "content" | "outbound" | "navigate" | "command" | "toggle"`. When absent the
 * semantic `type` decides; unknown types fall back to the caller's row default, so
 * existing providers keep their current look unless they declare a known type.
 *
 * Colors are theme variables only (accent / text / text-muted / border / danger), so
 * every pi-web theme skin adapts automatically.
 */

/** Tones a provider may declare explicitly. */
export const TONE_NAMES = ["content", "outbound", "navigate", "command", "toggle"];

const isTone = (v) => typeof v === "string" && TONE_NAMES.includes(v);

/**
 * Semantic `type` (the same vocabulary action-icons.js resolves glyphs from)
 * → tone. Unknown types are intentionally absent (fallback, not content).
 */
export const TYPE_TONE = Object.freeze({
  // content
  copy: "content",
  quote: "content",
  "quote-line": "content",
  bookmark: "content",
  code: "content",
  // outbound
  "new-session": "outbound",
  share: "outbound",
  url: "outbound",
  // navigate
  file: "navigate",
  "folder-open": "navigate",
  reveal: "navigate",
  // command
  command: "command",
  // toggle
  "chevron-down": "toggle",
  "chevron-up": "toggle",
});

/**
 * Per-tone style delta over the base action button style.
 * `content` is empty on purpose: the base style IS the original content pill.
 */
export const TONE_STYLE = Object.freeze({
  content: Object.freeze({}),
  outbound: Object.freeze({
    background: "transparent",
    borderColor: "color-mix(in srgb, var(--accent) 45%, var(--border))",
  }),
  navigate: Object.freeze({
    color: "var(--text-muted)",
    background: "transparent",
  }),
  command: Object.freeze({
    color: "var(--text)",
    background: "color-mix(in srgb, var(--text) 6%, transparent)",
    fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)",
  }),
  toggle: Object.freeze({
    color: "var(--text-muted)",
    background: "transparent",
    borderColor: "transparent",
  }),
});

/** Danger modifier: wins over the tone's text/fill/border (font stays). */
export const DANGER_STYLE = Object.freeze({
  color: "var(--danger, #ef4444)",
  background: "color-mix(in srgb, var(--danger, #ef4444) 8%, transparent)",
  borderColor: "color-mix(in srgb, var(--danger, #ef4444) 45%, var(--border))",
});

/** Unavailable modifier: muted and faded, above the tone but below danger. */
export const UNAVAILABLE_STYLE = Object.freeze({
  color: "var(--text-muted)",
  background: "transparent",
  borderColor: "var(--border)",
  opacity: 0.75,
});

/**
 * Resolve the tone of one action.
 * Priority: explicit item.tone → item.type table → fallbackTone → "content".
 * @param {any} item provider/topic item ({ tone?, type? })
 * @param {string} [fallbackTone] row default when nothing is declared
 * @returns {string} one of TONE_NAMES
 */
export function resolveActionTone(item, fallbackTone = "content") {
  const it = item || {};
  if (isTone(it.tone)) return it.tone;
  if (typeof it.type === "string" && Object.prototype.hasOwnProperty.call(TYPE_TONE, it.type)) {
    return TYPE_TONE[it.type];
  }
  return isTone(fallbackTone) ? fallbackTone : "content";
}

/** Style delta for a tone (a fresh copy; unknown tones degrade to content). */
export function toneStyle(tone) {
  return { ...(TONE_STYLE[isTone(tone) ? tone : "content"] || {}) };
}

/**
 * Full style delta for an action item: tone + modifiers.
 * @returns {{ tone: string, style: Record<string, any> }}
 */
export function actionToneStyle(item, fallbackTone) {
  const it = item || {};
  const tone = resolveActionTone(it, fallbackTone);
  const style = toneStyle(tone);
  if (it.unavailable) Object.assign(style, UNAVAILABLE_STYLE);
  if (it.danger) Object.assign(style, DANGER_STYLE);
  return { tone, style };
}
