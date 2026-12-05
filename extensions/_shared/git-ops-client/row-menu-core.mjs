/**
 * git-ops-client · pure builder for the branch-row "…" menu (branch-row-menu plan §3.2 + v2).
 *
 * Zero React, zero DOM — unit-testable under node --test (git-menu-core.mjs pattern).
 * The component (row-menu.tsx) maps `labelKey` through the git-ops dict, `icon` through its
 * inline SVG map, and `action` through the panel's row-action handler; gating flags hide items
 * the current mount cannot serve:
 *   hasWt      = worktree surface injected (consumer)
 *   hasExtSvc  = ext services available (AI items)
 *   hasComposer= pi-web.composer service present ("@ to chat" quick item)
 *   canReview  = a merge-base candidate exists
 *   isCurrent  = row is the checked-out branch
 *
 * v2 (menu style alignment): items carry a stable `icon` key rendered by the component's SVG
 * map (13px currentColor, session-manager row-menu look); well-known icon-speak actions ("@ to
 * chat", "copy name", "rename") collapse into a leading single icon-only header row (`quick`
 * group) that also displays the target ref name on the left — the menu is self-labeling.
 */

/**
 * @typedef {Object} RowMenuItem
 * @property {string} key        stable item key
 * @property {string} labelKey   i18n key in the git-ops dict
 * @property {string} [titleKey] optional longer tooltip key (falls back to labelKey)
 * @property {string} icon       icon key in the component's SVG map
 * @property {string} action     handler discriminator: view|checkout|wt|createFrom|at|review|push|rename|delete|copy|chat
 * @property {boolean} [danger]  danger-colored row (delete)
 */

/**
 * @typedef {Object} RowMenuGroup
 * @property {string} key
 * @property {"rows"|"quick"} kind   rows = icon+text stacked; quick = one horizontal icon-only row
 * @property {RowMenuItem[]} items
 */

/** @param {{ kind?: string, isCurrent?: boolean, hasWt?: boolean, hasExtSvc?: boolean, hasComposer?: boolean, canReview?: boolean }} [o] */
export function buildBranchRowMenu(o = {}) {
  const kind = o.kind === "remote" || o.kind === "tag" ? o.kind : "branch";
  const hasWt = !!o.hasWt;
  const hasExtSvc = !!o.hasExtSvc;
  const hasComposer = !!o.hasComposer;
  /** @type {RowMenuItem[]} */
  const ai = [];
  /** @type {RowMenuItem[]} */
  const ops = [];
  /** @type {RowMenuItem[]} */
  const quick = [];
  if (kind === "branch") {
    ops.push({ key: "view", labelKey: "menuViewTip", icon: "commit", action: "view" });
    ops.push({ key: "checkout", labelKey: "menuCheckout", icon: "checkout", action: "checkout" });
    if (hasWt) ops.push({ key: "wt", labelKey: "menuOpenWt", icon: "worktree", action: "wt" });
    ops.push({ key: "createFrom", labelKey: "menuCreateFrom", icon: "branchPlus", action: "createFrom" });
    if (hasExtSvc) ai.push({ key: "at", labelKey: "commitAtNew", icon: "newSession", action: "at" });
    if (hasExtSvc && o.canReview) ai.push({ key: "review", labelKey: "commitReview", icon: "review", action: "review" });
    ops.push({ key: "push", labelKey: "menuPush", icon: "push", action: "push" });
    if (!o.isCurrent) {
      ops.push({ key: "delete", labelKey: "menuDelete", icon: "delete", action: "delete", danger: true });
    }
    // Well-known icon-speak actions collapse into the leading icon-only header row (v2 user decision);
    // rename joins them (v2.2) — pencil is icon-speak too, and sits last before the destructive delete.
    if (hasComposer) quick.push({ key: "chat", labelKey: "menuChat", titleKey: "branchChatTitle", icon: "chat", action: "chat" });
    quick.push({ key: "copy", labelKey: "menuCopyName", icon: "copy", action: "copy" });
    if (!o.isCurrent) quick.push({ key: "rename", labelKey: "menuRename", icon: "rename", action: "rename" });
  } else if (kind === "remote") {
    ops.push({ key: "checkout", labelKey: "menuCheckoutRemote", icon: "checkout", action: "checkout" });
    if (hasWt) ops.push({ key: "wt", labelKey: "menuOpenWt", icon: "worktree", action: "wt" });
    ops.push({ key: "view", labelKey: "menuViewTip", icon: "commit", action: "view" });
    if (hasExtSvc) ai.push({ key: "at", labelKey: "commitAtNew", icon: "newSession", action: "at" });
    if (hasComposer) quick.push({ key: "chat", labelKey: "menuChat", titleKey: "branchChatTitle", icon: "chat", action: "chat" });
    quick.push({ key: "copy", labelKey: "menuCopyName", icon: "copy", action: "copy" });
  } else {
    ops.push({ key: "view", labelKey: "menuViewTip", icon: "commit", action: "view" });
    ops.push({ key: "createFrom", labelKey: "createFromRef", icon: "branchPlus", action: "createFrom" });
    if (hasExtSvc) ai.push({ key: "at", labelKey: "commitAtNew", icon: "newSession", action: "at" });
    if (hasComposer) quick.push({ key: "chat", labelKey: "menuChat", icon: "chat", action: "chat" });
    quick.push({ key: "copy", labelKey: "menuCopyName", icon: "copy", action: "copy" });
  }
  /** @type {RowMenuGroup[]} */
  const groups = [];
  // Quick (well-known icon-speak) row leads the menu (v2.1 user decision); titleKey carries a
  // longer descriptive tooltip than the short label where one exists.
  if (quick.length > 0) groups.push({ key: "quick", kind: "quick", items: quick });
  if (ai.length > 0) groups.push({ key: "ai", kind: "rows", items: ai });
  if (ops.length > 0) groups.push({ key: "ops", kind: "rows", items: ops });
  return groups;
}
