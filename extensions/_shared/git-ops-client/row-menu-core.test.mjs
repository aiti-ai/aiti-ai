/**
 * row-menu-core · unit tests for the pure branch-row menu builder (node --test, zero deps).
 *
 * Covers the branch-row-menu plan contract: per-kind item sets (branch / remote / tag),
 * gating flags (hasWt / hasExtSvc / canReview / isCurrent), stable ordering (ai group first,
 * copy last) and labelKeys resolving in all three locales.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildBranchRowMenu } from "./row-menu-core.mjs";
import { panelDict } from "./i18n.mjs";

const actions = (o) => buildBranchRowMenu(o).flatMap((g) => g.items).map((it) => it.action);
const keys = (o) => buildBranchRowMenu(o).flatMap((g) => g.items).map((it) => it.labelKey);

test("local branch: full op set, delete/rename hidden when current, wt only with surface", () => {
  const full = actions({ kind: "branch", hasWt: true, hasExtSvc: true, canReview: true });
  assert.deepEqual(full, ["at", "review", "view", "checkout", "wt", "createFrom", "push", "rename", "delete", "copy"]);
  // no worktree surface → no wt item
  assert.ok(!actions({ kind: "branch", hasExtSvc: true }).includes("wt"));
  // no extSvc → AI items (at/review) hidden
  assert.ok(!actions({ kind: "branch", hasWt: true }).includes("at"));
  assert.ok(!actions({ kind: "branch", hasWt: true, canReview: true }).includes("review"));
  // review requires canReview even with extSvc
  assert.ok(!actions({ kind: "branch", hasExtSvc: true }).includes("review"));
  // current branch → rename/delete hidden
  const cur = actions({ kind: "branch", isCurrent: true, hasExtSvc: true, canReview: true });
  assert.ok(!cur.includes("rename"));
  assert.ok(!cur.includes("delete"));
  // push always present (user decision 2026-12-04)
  assert.ok(cur.includes("push"));
});

test("remote branch: checkout-local-first semantics, no write ops", () => {
  const a = actions({ kind: "remote", hasWt: true, hasExtSvc: true });
  assert.deepEqual(a, ["at", "checkout", "wt", "view", "copy"]);
  assert.ok(!a.includes("push"));
  assert.ok(!a.includes("delete"));
  assert.ok(!a.includes("rename"));
  const noWt = actions({ kind: "remote" });
  assert.ok(!noWt.includes("wt") && !noWt.includes("at"));
});

test("tag: view/createFrom/at/copy, detached checkout stays row-click", () => {
  assert.deepEqual(actions({ kind: "tag", hasExtSvc: true }), ["at", "view", "createFrom", "copy"]);
});

test("groups: ai group first when present, ops follow; empty flags still render ops", () => {
  const g = buildBranchRowMenu({ kind: "branch", hasExtSvc: true });
  assert.deepEqual(g.map((x) => x.key), ["ai", "ops"]);
  const g2 = buildBranchRowMenu({ kind: "tag" });
  assert.deepEqual(g2.map((x) => x.key), ["ops"]);
});

test("labelKeys resolve in cn/en/tw (no raw-key fallback)", () => {
  for (const o of [{ kind: "branch", hasWt: true, hasExtSvc: true, canReview: true }, { kind: "remote", hasWt: true, hasExtSvc: true }, { kind: "tag", hasExtSvc: true }]) {
    for (const loc of ["cn", "en", "tw"]) {
      const d = panelDict(loc);
      for (const k of keys(o)) {
        assert.ok(d[k] !== undefined, `dict[${loc}][${k}] missing`);
      }
    }
  }
});

test("delete item carries the danger flag (branch kind, non-current)", () => {
  const del = buildBranchRowMenu({ kind: "branch" }).flatMap((g) => g.items).find((it) => it.action === "delete");
  assert.equal(del.danger, true);
});
