/**
 * git-ops-client · pure builder for the branch-row "…" menu (branch-row-menu plan §3.2).
 *
 * Zero React, zero DOM — unit-testable under node --test (git-menu-core.mjs pattern).
 * The component (row-menu.tsx) maps `labelKey` through the git-ops dict and `action` through
 * the panel's row-action handler; gating flags hide items the current mount cannot serve:
 * hasWt = worktree surface injected (consumer), hasExtSvc = ext services available (AI items),
 * canReview = a merge-base candidate exists, isCurrent = row is the checked-out branch.
 */

/**
 * @typedef {Object} RowMenuItem
 * @property {string} key        stable item key
 * @property {string} labelKey   i18n key in the git-ops dict
 * @property {string} action     handler discriminator: view|checkout|wt|createFrom|at|review|push|rename|delete|copy
 * @property {boolean} [danger]  danger-colored row (delete)
 */

/**
 * @typedef {Object} RowMenuGroup
 * @property {string} key
 * @property {RowMenuItem[]} items
 */

/** @param {{ kind?: string, isCurrent?: boolean, hasWt?: boolean, hasExtSvc?: boolean, canReview?: boolean }} [o] */
export function buildBranchRowMenu(o = {}) {
  const kind = o.kind === "remote" || o.kind === "tag" ? o.kind : "branch";
  const hasWt = !!o.hasWt;
  const hasExtSvc = !!o.hasExtSvc;
  /** @type {RowMenuItem[]} */
  const ai = [];
  /** @type {RowMenuItem[]} */
  const ops = [];
  if (kind === "branch") {
    ops.push({ key: "view", labelKey: "menuViewTip", action: "view" });
    ops.push({ key: "checkout", labelKey: "menuCheckout", action: "checkout" });
    if (hasWt) ops.push({ key: "wt", labelKey: "menuOpenWt", action: "wt" });
    ops.push({ key: "createFrom", labelKey: "menuCreateFrom", action: "createFrom" });
    if (hasExtSvc) ai.push({ key: "at", labelKey: "commitAtNew", action: "at" });
    if (hasExtSvc && o.canReview) ai.push({ key: "review", labelKey: "commitReview", action: "review" });
    ops.push({ key: "push", labelKey: "menuPush", action: "push" });
    if (!o.isCurrent) {
      ops.push({ key: "rename", labelKey: "menuRename", action: "rename" });
      ops.push({ key: "delete", labelKey: "menuDelete", action: "delete", danger: true });
    }
    ops.push({ key: "copy", labelKey: "menuCopyName", action: "copy" });
  } else if (kind === "remote") {
    ops.push({ key: "checkout", labelKey: "menuCheckoutRemote", action: "checkout" });
    if (hasWt) ops.push({ key: "wt", labelKey: "menuOpenWt", action: "wt" });
    ops.push({ key: "view", labelKey: "menuViewTip", action: "view" });
    if (hasExtSvc) ai.push({ key: "at", labelKey: "commitAtNew", action: "at" });
    ops.push({ key: "copy", labelKey: "menuCopyName", action: "copy" });
  } else {
    ops.push({ key: "view", labelKey: "menuViewTip", action: "view" });
    ops.push({ key: "createFrom", labelKey: "createFromRef", action: "createFrom" });
    if (hasExtSvc) ai.push({ key: "at", labelKey: "commitAtNew", action: "at" });
    ops.push({ key: "copy", labelKey: "menuCopyName", action: "copy" });
  }
  /** @type {RowMenuGroup[]} */
  const groups = [];
  if (ai.length > 0) groups.push({ key: "ai", items: ai });
  if (ops.length > 0) groups.push({ key: "ops", items: ops });
  return groups;
}
