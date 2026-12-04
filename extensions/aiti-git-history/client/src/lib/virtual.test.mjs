import test from "node:test";
import assert from "node:assert/strict";
import { computeWindow } from "./virtual.ts";

test("computeWindow: basic slice + overscan", () => {
  const w = computeWindow({ count: 100, viewport: 280, scrollTop: 0, rowHeight: 28 });
  assert.equal(w.start, 0);
  assert.equal(w.end, 10 + 10); // ceil(280/28) + overscan 10
  assert.equal(w.totalHeight, 2800);
  assert.equal(w.nearEnd, false);
});

test("computeWindow: scrolled mid-list", () => {
  const w = computeWindow({ count: 100, viewport: 280, scrollTop: 1400, rowHeight: 28, overscan: 5 });
  assert.equal(w.start, 50 - 5); // floor(1400/28)=50 − overscan
  assert.equal(w.end, Math.min(100, 60 + 5));
});

test("computeWindow: nearEnd at the bottom (onEndReached hint)", () => {
  const w = computeWindow({ count: 20, viewport: 280, scrollTop: 2800, rowHeight: 28 });
  assert.equal(w.nearEnd, true);
  assert.equal(w.end, 20);
});

test("computeWindow: scrollTop clamped, empty list safe", () => {
  const w = computeWindow({ count: 3, viewport: 280, scrollTop: 9999, rowHeight: 28 });
  assert.equal(w.start, 0);
  assert.equal(w.end, 3);
  const e = computeWindow({ count: 0, viewport: 280, scrollTop: 0, rowHeight: 28 });
  assert.equal(e.totalHeight, 0);
  assert.equal(e.end, 0);
});
