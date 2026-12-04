/**
 * _shared/file-name.ts — display-name abbreviation shared by aiti-editor / aiti-folder
 * / host TabBar (plan aiti-dev docs/aiti-filename-abbrev-and-filetype-icons-plan.md §3.1).
 *
 * Replaces the old tail-only CSS ellipsis: keeps the head AND the tail of the name,
 * with the extension guaranteed visible in the tail. Pure functions, no DOM — callers
 * keep `title` tooltips with the full name and CSS overflow:hidden as a last-resort
 * narrow-container guard.
 */

/** Extension of a display name: ".tsx" for "a.tsx", "" for dotfiles (".gitignore")
 *  and trailing-dot names; the last dot wins for multi-dot names ("a.tar.gz" -> ".gz"). */
export function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
}

/** Head + "…" + tail of a file/dir display name; when an extension exists and fits,
 *  the tail always ends with it. `max` is a character budget (CJK chars count as one;
 *  the CSS guard above covers the visual-width drift). Head keeps 60% of the stem
 *  budget (prefix identifies better), tail 40% + extension. */
export function middleEllipsisName(name: string, max = 24): string {
  if (!name || name.length <= max) return name;
  const ext = extOf(name);
  const stem = ext ? name.slice(0, name.length - ext.length) : name;
  // Stem budget after reserving the ellipsis and the extension.
  const budget = max - 1 - ext.length;
  if (budget < 2) {
    // Degenerate: the extension barely/almost fills the budget — keep "…" + ext when
    // possible, otherwise a plain head cut is the best we can do.
    if (ext.length <= max - 1) return "…" + ext;
    return name.slice(0, Math.max(1, max - 1)) + "…";
  }
  const head = Math.max(1, Math.ceil(budget * 0.6));
  const tail = budget - head;
  return stem.slice(0, head) + "…" + (tail > 0 ? stem.slice(-tail) : "") + ext;
}

/** Path form: keep as many leading segments as fit beside the whole filename
 *  ("components/…/EditorPanel.tsx"); when even the first segment does not fit,
 *  abbreviate the name beside the first segment; as a last resort abbreviate the
 *  whole path like a name (tail keeps the extension). Single-segment input degrades
 *  to middleEllipsisName. */
export function middleEllipsisPath(path: string, max = 28): string {
  if (!path || path.length <= max) return path;
  const segs = path.split(/[\\/]/).filter(Boolean);
  if (segs.length <= 1) return middleEllipsisName(path, max);
  const last = segs[segs.length - 1];
  // Greedy: keep as many leading segments as fit beside the whole filename (4 = "/…/").
  for (let k = segs.length - 1; k >= 1; k--) {
    const head = segs.slice(0, k).join("/");
    if (head.length + 4 + last.length <= max) return head + "/…/" + last;
  }
  // Filename alone barely fits: keep the first segment + an abbreviated name.
  const first = segs[0];
  if (first.length + 4 + 8 <= max) return first + "/…/" + middleEllipsisName(last, max - first.length - 4);
  // Extreme: abbreviate the whole path as a name (the tail still ends with the extension).
  return middleEllipsisName(path, max);
}

/** Pixel-fitting variant of middleEllipsisName: return the full name while it
 *  measures within maxWidthPx, and only when it really overflows find the largest
 *  character budget whose abbreviated form still fits. `measure` returns the
 *  rendered px width of a string (the caller owns the font — usually canvas
 *  measureText with the row's computed style). The plain function uses a fixed
 *  character budget, which abbreviates names even in wide containers; use this
 *  variant on surfaces whose real width is known at render time. */
export function middleEllipsisNameToFit(
  name: string,
  maxWidthPx: number,
  measure: (s: string) => number,
): string {
  return fitByBudget(name, maxWidthPx, measure, (s, max) => middleEllipsisName(s, max));
}

/** Same fitting loop for the path form (middleEllipsisPath). */
export function middleEllipsisPathToFit(
  path: string,
  maxWidthPx: number,
  measure: (s: string) => number,
): string {
  return fitByBudget(path, maxWidthPx, measure, (s, max) => middleEllipsisPath(s, max));
}

function fitByBudget(
  text: string,
  maxWidthPx: number,
  measure: (s: string) => number,
  abbrev: (s: string, max: number) => string,
): string {
  if (!text || !(maxWidthPx > 0)) return text;
  if (measure(text) <= maxWidthPx) return text;
  // Binary search the largest budget that still fits: the abbreviated output
  // grows with the budget, so the predicate is monotonic. Floor the budget at 4
  // so even ultra-narrow containers keep a readable head+tail form.
  let lo = 4;
  let hi = text.length;
  let best = abbrev(text, lo);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const out = abbrev(text, mid);
    if (measure(out) <= maxWidthPx) {
      best = out;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** CSS fallback for narrow containers: the JS abbreviation has a fixed character
 *  budget, and on narrow surfaces (mobile tabs, compact toolbars) the container may
 *  still be too small for it — a plain ellipsis would then cut the TAIL again and
 *  hide the extension we just preserved. Flipping the box to RTL with a plaintext
 *  bidi inner span keeps visual LTR ordering while overflow now clips the LEFT side:
 *  the tail (extension included) always stays visible. Same trick as aiti-folder's
 *  PathLabel. Apply to the outer box; wrap the text in an inner span with
 *  TAIL_KEEP_INNER_STYLE. Only safe on leaf text boxes, not on containers with
 *  multiple element children (flex order would flip). */
export const TAIL_KEEP_STYLE: Record<string, string> = { direction: "rtl", textAlign: "left" };
export const TAIL_KEEP_INNER_STYLE: Record<string, string> = { unicodeBidi: "plaintext" };
