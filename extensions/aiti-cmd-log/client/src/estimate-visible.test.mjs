/**
 * aiti-cmd-log · estimate-action visibility.
 *
 * Run: node --experimental-strip-types --test estimate-visible.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { estimateActionVisible } = await import("./estimate-visible.ts");

test("estimate action only for a running command past the threshold", () => {
  assert.equal(estimateActionVisible({ running: true, startedAt: 1, elapsedMs: 20_000, thresholdMs: 20_000 }), true);
  assert.equal(estimateActionVisible({ running: true, startedAt: 1, elapsedMs: 19_999, thresholdMs: 20_000 }), false);
  assert.equal(estimateActionVisible({ running: false, startedAt: 1, elapsedMs: 90_000, thresholdMs: 20_000 }), false);
  assert.equal(estimateActionVisible({ running: true, startedAt: undefined, elapsedMs: 90_000, thresholdMs: 20_000 }), false);
});
