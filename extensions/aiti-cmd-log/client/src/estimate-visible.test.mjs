/**
 * aiti-cmd-log · estimate-action visibility.
 *
 * Run: node --experimental-strip-types --test estimate-visible.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { ESTIMATE_ACTION_MIN_MS, estimateActionVisible } = await import("./estimate-visible.ts");

test("estimate action only for a running command past the fixed 5s gate", () => {
  assert.equal(ESTIMATE_ACTION_MIN_MS, 5_000);
  assert.equal(estimateActionVisible({ running: true, startedAt: 1, elapsedMs: 5_000 }), true);
  assert.equal(estimateActionVisible({ running: true, startedAt: 1, elapsedMs: 4_999 }), false);
  assert.equal(estimateActionVisible({ running: false, startedAt: 1, elapsedMs: 90_000 }), false);
  assert.equal(estimateActionVisible({ running: true, startedAt: undefined, elapsedMs: 90_000 }), false);
});
