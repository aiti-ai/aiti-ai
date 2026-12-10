/**
 * viewer-window.pure unit tests (node --test): windowed rendering bounds of the archived /
 * external viewer message list.
 *
 * Field report: opening a 2000-message archived session froze the browser — the viewer mounted
 * every row at once, while the main chat window only mounts a page and grows it on demand.
 *
 * Run: node --experimental-strip-types --test client/src/viewer-window.pure.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  VIEWER_PAGE_SIZE,
  nextVisibleCount,
  restoreFromTail,
  tailDistance,
  viewerWindow,
} from "./viewer-window.ts";

test("browse mode renders the newest page first", () => {
  assert.deepEqual(viewerWindow(2000, VIEWER_PAGE_SIZE, false), {
    start: 2000 - VIEWER_PAGE_SIZE,
    end: 2000,
    hiddenEarlier: 2000 - VIEWER_PAGE_SIZE,
    hiddenLater: 0,
  });
});

test("browse mode with a short session mounts everything and shows no sentinel", () => {
  assert.deepEqual(viewerWindow(12, VIEWER_PAGE_SIZE, false), { start: 0, end: 12, hiddenEarlier: 0, hiddenLater: 0 });
  assert.deepEqual(viewerWindow(0, VIEWER_PAGE_SIZE, false), { start: 0, end: 0, hiddenEarlier: 0, hiddenLater: 0 });
});

test("search mode reads top-down and grows forwards", () => {
  assert.deepEqual(viewerWindow(2000, VIEWER_PAGE_SIZE, true), {
    start: 0,
    end: VIEWER_PAGE_SIZE,
    hiddenEarlier: 0,
    hiddenLater: 2000 - VIEWER_PAGE_SIZE,
  });
});

test("visibleCount is clamped against the result count", () => {
  assert.deepEqual(viewerWindow(30, 500, true), { start: 0, end: 30, hiddenEarlier: 0, hiddenLater: 0 });
  assert.deepEqual(viewerWindow(30, 500, false), { start: 0, end: 30, hiddenEarlier: 0, hiddenLater: 0 });
  // A stale count from a longer result set must not produce a negative start index.
  assert.deepEqual(viewerWindow(10, -5, false), { start: 10, end: 10, hiddenEarlier: 10, hiddenLater: 0 });
  assert.deepEqual(viewerWindow(Number.NaN, 10, true), { start: 0, end: 0, hiddenEarlier: 0, hiddenLater: 0 });
});

test("paging always widens the window by one page", () => {
  assert.equal(nextVisibleCount(VIEWER_PAGE_SIZE), VIEWER_PAGE_SIZE * 2);
  assert.equal(nextVisibleCount(VIEWER_PAGE_SIZE, 10), VIEWER_PAGE_SIZE + 10);
  // A corrupt/zeroed counter still advances, otherwise the sentinel would load nothing forever.
  assert.equal(nextVisibleCount(0), VIEWER_PAGE_SIZE);
  assert.equal(nextVisibleCount(Number.NaN, 0), VIEWER_PAGE_SIZE);
});

test("prepending earlier rows keeps the reading position (tail anchoring)", () => {
  // Reading 400px above the bottom of a 4000px list, one page loads above → the distance to the
  // bottom is unchanged, so the viewport stays on the same message.
  const distance = tailDistance(4000, 1200); // 2800
  assert.equal(distance, 2800);
  assert.equal(restoreFromTail(4000 + 900, distance), 2100);
  // Growing beyond the previous bottom (short list, sentinel already at the end) never goes negative.
  assert.equal(restoreFromTail(300, 5000), 0);
});
