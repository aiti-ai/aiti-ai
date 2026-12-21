/**
 * git-menu-core · unit tests for the pure unified-menu builder (node --test, zero deps).
 *
 * Covers the menu-unify plan contract: engine gating (view/write/refresh groups only with
 * engine), extras pass-through (host-injected items render whenever provided), changes toggle
 * active flag, and stable ordering (graph first, refresh last).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildGitMenuGroups, countMenuItems } from "./git-menu-core.mjs";
import { panelDict } from "./i18n.mjs";

const extra = [
  { key: "gr", label: "Git Review", accent: true, onSelect: () => {} },
  { key: "gh", label: "Git History", accent: true, onSelect: () => {} },
  { key: "tab", label: "Open as folder tab", onSelect: () => {} },
];

test("engine off: no engine groups, extras only", () => {
  const g = buildGitMenuGroups({ engine: false, extraItems: extra });
  assert.equal(g.length, 1);
  assert.equal(g[0].key, "extra");
  assert.deepEqual(g[0].items, extra);
});

test("engine off and no extras: empty menu", () => {
  assert.deepEqual(buildGitMenuGroups({ engine: false }), []);
  assert.deepEqual(buildGitMenuGroups(), []);
});

test("engine on: view → write → extra → refresh, graph first, refresh last", () => {
  const g = buildGitMenuGroups({ engine: true, changesOpen: false, extraItems: extra });
  assert.deepEqual(g.map((x) => x.key), ["view", "write", "extra", "refresh"]);
  assert.equal(g[0].items[0].action, "graph");
  assert.equal(g[0].items[1].action, "branchPanel");
  assert.equal(g[g.length - 1].items[0].action, "refresh");
  const actions = g.flatMap((x) => x.items).map((it) => ("action" in it ? it.action : "extra:" + it.key));
  assert.deepEqual(actions, ["graph", "branchPanel", "plan", "changes", "commit", "extra:gr", "extra:gh", "extra:tab", "refresh"]);
});

test("remotes entry: engine + onRemotes → remote group between write and extra", () => {
  const g = buildGitMenuGroups({ engine: true, remotes: true, extraItems: extra });
  assert.deepEqual(g.map((x) => x.key), ["view", "write", "remote", "extra", "refresh"]);
  assert.equal(g[2].items[0].action, "remotes");
  assert.equal(g[2].items[0].labelKey, "menuRemotes");
  // engine off: no remote group even when the host passes the flag
  assert.deepEqual(buildGitMenuGroups({ engine: false, remotes: true }), []);
});

test("changes toggle carries the active flag", () => {
  const on = buildGitMenuGroups({ engine: true, changesOpen: true });
  const changes = on.flatMap((g) => g.items).find((it) => it.key === "changes");
  assert.equal(changes.active, true);
  const off = buildGitMenuGroups({ engine: true, changesOpen: false });
  assert.equal(off.flatMap((g) => g.items).find((it) => it.key === "changes").active, false);
});

test("core items map labelKeys to the i18n dict (all three locales resolve, no raw key fallback)", () => {
  const g = buildGitMenuGroups({ engine: true, remotes: true });
  const keys = g.flatMap((grp) => grp.items).filter((it) => "labelKey" in it).map((it) => it.labelKey);
  for (const loc of ["cn", "en", "tw"]) {
    const d = panelDict(loc);
    for (const k of keys) {
      assert.ok(d[k] !== undefined, `dict[${loc}][${k}] missing`);
    }
  }
});

test("countMenuItems sums across groups", () => {
  const g = buildGitMenuGroups({ engine: true, extraItems: extra });
  assert.equal(countMenuItems(g), 9); // view 2 + write 3 + extra 3 + refresh 1
});
