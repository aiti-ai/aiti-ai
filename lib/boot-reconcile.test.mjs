/**
 * Client-side boot-reconcile reload predicate.
 *
 * The gate only reloads when it catches the install `running`. A page whose hydration
 * is slower than the install sees `idle` on its first status read and would otherwise
 * keep rendering the pre-install manifest until the user reloads by hand.
 */
import assert from "node:assert/strict";
import test from "node:test";

const moduleUrl = new URL("./boot-reconcile.ts", import.meta.url).pathname;
const imported = await import(moduleUrl);
const { needsReloadAfterReconcile } = imported.default ?? imported;

const pageStart = Date.parse("2026-12-10T02:53:00.000Z");

test("an install finishing after the page started needs one reload", () => {
  assert.equal(
    needsReloadAfterReconcile({ state: "idle", at: "2026-12-10T02:53:11.861Z" }, pageStart),
    true,
  );
});

test("an install that finished before the page started needs no reload", () => {
  assert.equal(
    needsReloadAfterReconcile({ state: "idle", at: "2026-12-10T02:52:59.000Z" }, pageStart),
    false,
  );
  assert.equal(
    needsReloadAfterReconcile({ state: "idle", at: "2026-12-10T02:53:00.000Z" }, pageStart),
    false,
    "same instant: the page already read the post-install state",
  );
});

test("only a terminal idle snapshot can trigger the reload", () => {
  assert.equal(needsReloadAfterReconcile({ state: "running", at: "2026-12-10T02:53:11.861Z" }, pageStart), false);
  assert.equal(needsReloadAfterReconcile({ state: "failed", at: "2026-12-10T02:53:11.861Z" }, pageStart), false);
});

test("missing or unparsable timestamps never reload", () => {
  assert.equal(needsReloadAfterReconcile({ state: "idle" }, pageStart), false);
  assert.equal(needsReloadAfterReconcile({ state: "idle", at: "not-a-date" }, pageStart), false);
  assert.equal(needsReloadAfterReconcile(null, pageStart), false);
  assert.equal(needsReloadAfterReconcile(undefined, pageStart), false);
  assert.equal(
    needsReloadAfterReconcile({ state: "idle", at: "2026-12-10T02:53:11.861Z" }, Number.NaN),
    false,
  );
});