/**
 * git-ops-client · shared helper: open aiti-git-review on a base..ref2 range (branch-row-menu plan §3.2).
 *
 * Extracted verbatim from commit-card.tsx `openInReview` so both the commit card and the new
 * branch-row menu share one lazy-materialize / race-safe present pipeline (single behavior source).
 * `aiti-git-review` is a lazy extension: ".open" registers at materialize, ".work" only after its
 * review UI's first mount — callers pass the panel's extSvc/ensureMaterialized/onExtServiceChange
 * and this helper handles materialize + subscribe-once.
 *
 * Plain .mjs (JSDoc only) — both TSX consumers (vite bundle) and node tests resolve it as JS.
 *
 * @param {{
 *   extSvc?: (key: string) => any;
 *   ensureMaterialized?: (extId: string) => Promise<boolean> | Promise<void> | undefined;
 *   onExtServiceChange?: (cb: (key: string, phase: string) => (() => void) | null | undefined) => void;
 *   open: { path: string; base: string; ref2: string; files?: string[] };
 * }} p
 * @returns {Promise<boolean>} true when the open opts were handed to the service
 */
export async function openGitReviewRange(p) {
  let openSvc = p.extSvc?.("aiti-git-review.open");
  let workSvc = p.extSvc?.("aiti-git-review.work");
  if (!openSvc && p.ensureMaterialized) {
    // aiti-git-review is lazy: materialize deterministically (idempotent), then re-read
    try { await p.ensureMaterialized("aiti-git-review"); } catch { /* old host / provider disabled — degrade below */ }
    openSvc = p.extSvc?.("aiti-git-review.open");
    workSvc = p.extSvc?.("aiti-git-review.work");
  }
  const opts = p.open;
  if (!openSvc) return false;
  if (!opts?.base || !opts?.ref2) return false;
  openSvc(opts);
  // Present the UI: ".open" may still be the early stub (records G.open only — the real
  // presenter registers in the review UI's first-mount effect). ".work" = applyOpen(G.open),
  // idempotent; if not registered yet, subscribe once (no polling) and present on "up".
  const presentWork = () => { const w = p.extSvc?.("aiti-git-review.work"); try { typeof w === "function" && w(); } catch { /* ignore */ } };
  if (typeof workSvc === "function") { try { workSvc(); } catch { /* open already set the state */ } return true; }
  if (p.onExtServiceChange) {
    let off = null;
    off = p.onExtServiceChange((key, phase) => {
      if (key !== "aiti-git-review.work" || phase !== "up") return;
      try { off && off(); } catch { /* ignore */ }
      presentWork();
    });
    // Re-check after subscribing (race: "up" fired between the read and the subscribe)
    const wNow = p.extSvc?.("aiti-git-review.work");
    if (typeof wNow === "function") { try { off && off(); } catch { /* ignore */ } try { wNow(); } catch { /* ignore */ } }
  }
  return true;
}
