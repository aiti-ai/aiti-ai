/**
 * git-ops-client · pure menu builder for the unified git menu (menu-unify plan M1).
 *
 * Zero React, zero DOM — unit-testable under node --test. The component (git-menu.tsx) maps
 * `labelKey` through the git-ops i18n dict and `action` through consumer handlers; `extraItems`
 * pass through untouched (host-injected entries such as Git Review / Git History / folder-only
 * actions — the shared component knows nothing about them).
 *
 * Group order: [core: graph, branch panel] → [write: plan, changes, commit] → [extra…*] →
 * [refresh]. Every engine-dependent group is present only when `engine` is true; extraItems
 * render whenever provided (host decides their own gating, e.g. lazy-extension probes).
 */

/**
 * @typedef {Object} GitMenuCoreItem
 * @property {string} key            stable item key (menu row key)
 * @property {string} action         handler discriminator: graph|branchPanel|plan|changes|commit|refresh
 * @property {string} labelKey       i18n key in the git-ops dict (menuGraph / menuBranchPanel / …)
 * @property {boolean} [active]      toggle-state display (changes section open)
 */

/**
 * @typedef {Object} GitMenuExtraItem
 * @property {string} key
 * @property {string} label          final label (host i18n already applied)
 * @property {boolean} [active]
 * @property {boolean} [accent]      accent-colored row (review/history family)
 * @property {() => void} onSelect
 */

/**
 * @typedef {Object} GitMenuGroup
 * @property {string} key
 * @property {Array<GitMenuCoreItem | GitMenuExtraItem>} items
 */

/** @param {{ engine?: boolean, changesOpen?: boolean, remotes?: boolean, extraItems?: GitMenuExtraItem[] }} [o] */
export function buildGitMenuGroups(o = {}) {
  const engine = !!o.engine;
  const extraItems = Array.isArray(o.extraItems) ? o.extraItems : [];
  /** @type {GitMenuGroup[]} */
  const groups = [];
  if (engine) {
    groups.push({
      key: "view",
      items: [
        { key: "graph", action: "graph", labelKey: "menuGraph" },
        { key: "branchPanel", action: "branchPanel", labelKey: "menuBranchPanel" },
      ],
    });
    groups.push({
      key: "write",
      items: [
        { key: "plan", action: "plan", labelKey: "menuPlan" },
        { key: "changes", action: "changes", labelKey: "menuChanges", active: !!o.changesOpen },
        { key: "commit", action: "commit", labelKey: "menuCommit" },
      ],
    });
    if (o.remotes) groups.push({ key: "remote", items: [{ key: "remotes", action: "remotes", labelKey: "menuRemotes" }] });
  }
  if (extraItems.length > 0) groups.push({ key: "extra", items: extraItems });
  if (engine) {
    groups.push({ key: "refresh", items: [{ key: "refresh", action: "refresh", labelKey: "menuRefresh" }] });
  }
  return groups;
}

/** Total visible item count across groups (used by the component for aria + tests). */
export function countMenuItems(groups) {
  return groups.reduce((n, g) => n + g.items.length, 0);
}
