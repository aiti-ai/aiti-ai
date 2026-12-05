/**
 * Dialog corner-button cluster (data-ext-corner-group) — one contract shared by
 * aiti-helper's 🤖/🔧 injector and aiti-float's ⛶/⇱ injector.
 *
 * Bare buttons injected straight into a dialog title bar (usually a
 * justify-content:space-between flex that assumes only title + ✕) become independent
 * flex items and get spread evenly across the row — big uneven gaps, worst on small
 * screens where data-ext-float-full stretches the dialog fullscreen. Everything goes
 * into one cluster span hugging the close button instead, so the row always reads
 * "title …… [cluster][✕]".
 *
 * Cluster positioning, two cases:
 *   - flow ✕ (the common case): the cluster is a flex item with margin-left:auto —
 *     the auto margin absorbs the free space under both space-between and plain flex
 *     headers, gluing the cluster to the ✕;
 *   - absolute/fixed ✕ (host InfoSheet, pinned close icons): a flow cluster would
 *     slide right under the ✕ and cover it. The cluster mirrors the ✕'s positioning
 *     instead — same offset parent, same top/height, hugging its left edge with a 4px
 *     gap (both anchor to the same edges, so this stays glued under resizes).
 *
 * Build-time import only (client bundles inline this file) — no runtime dependency,
 * no ext-shared version floor needed on the importers.
 */

export const CORNER_GROUP_ATTR = "data-ext-corner-group";

const CLUSTER_CSS = "display:inline-flex;align-items:center;gap:2px;flex:0 0 auto;";

/** Find an existing cluster among the close button's previous siblings (up to 3 —
 * tolerates a stray element slipping between the cluster and the ✕ after re-renders). */
function findCornerGroup(closeBtn: HTMLElement): HTMLElement | null {
  let prev = closeBtn.previousElementSibling;
  for (let i = 0; prev && i < 3; i++) {
    if (prev.hasAttribute && prev.hasAttribute(CORNER_GROUP_ATTR)) return prev as HTMLElement;
    prev = prev.previousElementSibling;
  }
  return null;
}

/** Reuse the cluster before `closeBtn`, else create one (absolute-✕ aware).
 * Returns null when no cluster can be attached — callers fall back to bare insertion
 * next to the close button. */
export function ensureCornerGroup(closeBtn: HTMLElement): HTMLElement | null {
  const existing = findCornerGroup(closeBtn);
  if (existing) return existing;
  try {
    const grp = document.createElement("span");
    grp.setAttribute(CORNER_GROUP_ATTR, "1");
    let absPos = false;
    try { absPos = getComputedStyle(closeBtn).position === "absolute"; } catch { /* stub env */ }
    const parent = closeBtn.offsetParent as HTMLElement | null;
    if (absPos && parent) {
      grp.style.cssText = "position:absolute;" + CLUSTER_CSS + "margin:0;";
      grp.style.top = closeBtn.offsetTop + "px";
      grp.style.height = closeBtn.offsetHeight + "px";
      // Cluster's right edge = the ✕'s left edge minus a 4px gap. offsetLeft/offsetTop
      // are measured from the shared offset parent, so the cluster tracks the ✕.
      grp.style.right = Math.max(0, parent.clientWidth - closeBtn.offsetLeft + 4) + "px";
      closeBtn.parentNode!.insertBefore(grp, closeBtn);
      return grp;
    }
    grp.style.cssText = CLUSTER_CSS + "margin-left:auto;";
    closeBtn.parentNode!.insertBefore(grp, closeBtn);
    return grp;
  } catch {
    return null;
  }
}

/** Insert a corner button next to `anchor` (the ✕ / ⛶): into the cluster hosting or
 * immediately preceding the anchor, else create one; no anchor → append to the handle
 * end (legacy fallback for handleless headers). */
export function insertCornerBtn(btn: HTMLElement, anchor: HTMLElement | null, handle: HTMLElement): void {
  const hostGrp = anchor ? anchor.closest(`[${CORNER_GROUP_ATTR}]`) : null;
  if (hostGrp) { try { hostGrp.appendChild(btn); return; } catch { /* fall through */ } }
  try {
    if (anchor && anchor.parentElement) {
      const prev = anchor.previousElementSibling;
      if (prev && prev.hasAttribute(CORNER_GROUP_ATTR)) { prev.appendChild(btn); return; }
      const grp = ensureCornerGroup(anchor);
      if (grp) { grp.appendChild(btn); return; }
    }
    handle.appendChild(btn);
  } catch { try { handle.appendChild(btn); } catch { /* ignore */ } }
}

/** In-place check for an injected corner button. Any of these counts as settled:
 *   - directly left of the anchor;
 *   - inside the cluster hosting the anchor (dock btn anchored on the max btn);
 *   - inside a cluster sitting within 3 siblings before the anchor (cluster created by
 *     the other injector — the ✕ itself lives outside the cluster).
 * Strict adjacency alone would fail the helper-cluster + float-⛶ pairing and re-insert
 * on every enhance pass — an infinite mutation loop. */
export function cornerBtnInPlace(existing: HTMLElement, anchor: Element | null): boolean {
  if (!anchor) return true;
  if (existing.parentElement === anchor.parentElement && existing.nextElementSibling === anchor) return true;
  const anchorGrp = anchor.closest ? anchor.closest(`[${CORNER_GROUP_ATTR}]`) : null;
  if (anchorGrp && anchorGrp.contains(existing)) return true;
  let prev = anchor.previousElementSibling;
  for (let i = 0; prev && i < 3; i++) {
    if (prev.hasAttribute(CORNER_GROUP_ATTR) && prev.contains(existing)) return true;
    prev = prev.previousElementSibling;
  }
  return false;
}
