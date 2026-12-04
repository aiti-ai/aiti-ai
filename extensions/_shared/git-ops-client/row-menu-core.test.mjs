/**
 * row-menu-core · unit tests for the pure branch-row menu builder (node --test, zero deps).
 *
 * Covers the branch-row-menu plan contract: per-kind item sets (branch / remote / tag),
 * gating flags (hasWt / hasExtSvc / hasComposer / canReview / isCurrent), the v2 style contract
 * (icon keys on every item; well-known icon-speak actions collapse into a trailing icon-only
 * `quick` group) and labelKeys resolving in all three locales.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildBranchRowMenu } from "./row-menu-core.mjs";
import { panelDict } from "./i18n.mjs";

const groups = (o) => buildBranchRowMenu(o);
const flat = (o) => buildBranchRowMenu(o).flatMap((g) => g.items);
const actions = (o) => flat(o).map((it) => it.action);
const keys = (o) => flat(o).map((it) => it.labelKey);

test("local branch: full op set, delete/rename hidden when current, wt only with surface", () => {
  const full = actions({ kind: "branch", hasWt: true, hasExtSvc: true, hasComposer: true, canReview: true });
  assert.deepEqual(full, ["at", "review", "view", "checkout", "wt", "createFrom", "push", "rename", "delete", "chat", "copy"]);
  // no worktree surface → no wt item
  assert.ok(!actions({ kind: "branch", hasExtSvc: true }).includes("wt"));
  // no extSvc → AI items (at/review) hidden
  assert.ok(!actions({ kind: "branch", hasWt: true }).includes("at"));
  assert.ok(!actions({ kind: "branch", hasWt: true, canReview: true }).includes("review"));
  // review requires canReview even with extSvc
  assert.ok(!actions({ kind: "branch", hasExtSvc: true }).includes("review"));
  // current branch → rename/delete hidden
  const cur = actions({ kind: "branch", isCurrent: true, hasExtSvc: true, hasComposer: true, canReview: true });
  assert.ok(!cur.includes("rename"));
  assert.ok(!cur.includes("delete"));
  // push always present (user decision 2026-12-04)
  assert.ok(cur.includes("push"));
  // "@ to chat" requires the composer service
  assert.ok(!actions({ kind: "branch", hasExtSvc: true }).includes("chat"));
  assert.ok(actions({ kind: "branch", hasExtSvc: true, hasComposer: true }).includes("chat"));
});

test("remote branch: checkout-local-first semantics, no write ops", () => {
  const a = actions({ kind: "remote", hasWt: true, hasExtSvc: true, hasComposer: true });
  assert.deepEqual(a, ["at", "checkout", "wt", "view", "chat", "copy"]);
  assert.ok(!a.includes("push"));
  assert.ok(!a.includes("delete"));
  assert.ok(!a.includes("rename"));
  const noWt = actions({ kind: "remote" });
  assert.ok(!noWt.includes("wt") && !noWt.includes("at") && !noWt.includes("chat"));
});

test("tag: view/createFrom/at + quick row, detached checkout stays row-click", () => {
  assert.deepEqual(actions({ kind: "tag", hasExtSvc: true, hasComposer: true }), ["at", "view", "createFrom", "chat", "copy"]);
});

test("v2 style: every item carries an icon key; quick group is last, icon-only", () => {
  const g = groups({ kind: "branch", hasWt: true, hasExtSvc: true, hasComposer: true, canReview: true });
  assert.deepEqual(g.map((x) => x.key), ["ai", "ops", "quick"]);
  assert.deepEqual(g.map((x) => x.kind), ["rows", "rows", "quick"]);
  for (const it of g.flatMap((x) => x.items)) {
    assert.ok(typeof it.icon === "string" && it.icon.length > 0, `item ${it.key} missing icon key`);
  }
  // copy/chat live only in the quick group (single icon-only row), not as text rows
  const opsActions = g.find((x) => x.key === "ops").items.map((it) => it.action);
  assert.ok(!opsActions.includes("copy") && !opsActions.includes("chat"));
  const quickActions = g.find((x) => x.key === "quick").items.map((it) => it.action);
  assert.deepEqual(quickActions, ["chat", "copy"]);
});

test("groups: ai group first when present; empty flags still render ops (+quick copy)", () => {
  const g = groups({ kind: "branch", hasExtSvc: true });
  assert.deepEqual(g.map((x) => x.key), ["ai", "ops", "quick"]);
  const g2 = groups({ kind: "tag" });
  assert.deepEqual(g2.map((x) => x.key), ["ops", "quick"]);
});

test("labelKeys resolve in cn/en/tw (no raw-key fallback)", () => {
  for (const o of [{ kind: "branch", hasWt: true, hasExtSvc: true, hasComposer: true, canReview: true }, { kind: "remote", hasWt: true, hasExtSvc: true, hasComposer: true }, { kind: "tag", hasExtSvc: true, hasComposer: true }]) {
    for (const loc of ["cn", "en", "tw"]) {
      const d = panelDict(loc);
      for (const k of keys(o)) {
        assert.ok(d[k] !== undefined, `dict[${loc}][${k}] missing`);
      }
    }
  }
});

test("delete item carries the danger flag (branch kind, non-current)", () => {
  const del = groups({ kind: "branch" }).flatMap((g) => g.items).find((it) => it.action === "delete");
  assert.equal(del.danger, true);
});
