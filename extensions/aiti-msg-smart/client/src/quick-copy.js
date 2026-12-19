/**
 * aiti-msg-smart · quick copy first, smart popover second (pure helpers, unit-testable).
 *
 * The common intent when clicking a code line or a file path is "copy it". The rich
 * popover (quote / fill / open / reveal / providers) is the rarer intent. So the first
 * click copies right away and a second click on the same target within a short window
 * opens the full popover instead of copying twice. No modifier key needed, and the
 * transient "copied · click again for more" chip teaches the second step.
 */
import { extractFilePaths } from "./recognize.js";

/** How long after a copy the next click in the same region counts as "open the popover".
 *  Matches the lifetime of the "copied · more" pill so the affordance is visible the
 *  whole time the second click works. */
export const QUICK_COPY_WINDOW_MS = 4000;

/**
 * Per-target click memory. hit(key) → "copy" (first click: caller copies) or
 * "open" (same target inside the window: caller opens the smart popover).
 * The "open" click is consumed, so a later click starts a fresh copy cycle.
 */
export function createQuickCopyTracker(windowMs = QUICK_COPY_WINDOW_MS) {
  let last = null;
  return {
    hit(key, now = Date.now()) {
      const second = !!last && last.key === key && now - last.at <= windowMs;
      last = second ? null : { key, at: now };
      return second ? "open" : "copy";
    },
    clear() { last = null; },
  };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Regex source matching one normalized path in raw text. Extracted candidates use
 * "/" separators (recognize.js normalizes), while the message may spell a Windows
 * path with "\" — every separator therefore matches both forms.
 */
export function pathPattern(path) {
  return String(path).split("/").map(escapeRegExp).join("[\\\\/]");
}

/** All occurrences of a path in the raw text, as { start, end } ranges. */
export function pathRanges(text, path) {
  const src = text == null ? "" : String(text);
  if (!src || !path) return [];
  const re = new RegExp(pathPattern(path), "gu");
  const out = [];
  for (const m of src.matchAll(re)) out.push({ start: m.index, end: m.index + m[0].length });
  return out;
}

/**
 * The extracted path under a caret offset (offset is a character index into text),
 * as { path, start, end, isDir } with path sliced verbatim from text (original
 * separators preserved). Overlapping candidates resolve to the longest match
 * ("x.md" inside "docs/x.md" never wins). null when the offset is not on a path.
 */
export function pathAtOffset(text, offset) {
  if (!Number.isFinite(offset) || offset < 0) return null;
  const src = text == null ? "" : String(text);
  let best = null;
  for (const cand of extractFilePaths(src)) {
    for (const r of pathRanges(src, cand.path)) {
      if (offset < r.start || offset > r.end) continue;
      if (!best || r.end - r.start > best.end - best.start) {
        best = { ...r, path: src.slice(r.start, r.end), isDir: cand.isDir };
      }
    }
  }
  return best;
}
