import assert from "node:assert/strict";
import test from "node:test";

import {
  USER_NAV_FOCUS_RATIO,
  userNavScrollTop,
  userNavTarget,
} from "../extensions/aiti-msg-nav/client/src/nav-anchor.ts";

// The scroll-nav extension's prev/next user-message buttons. These pin the
// regressions behind the "previous keeps scrolling back / next skips a question"
// reports (2026-12-09). Navigation follows ChatMinimap's anchor model: every
// question is measured in content coordinates and lands on a focus line a third
// down the viewport, and "the question being read" is the last question at or
// above that line — so prev/next step exactly one question per press.
//   - prev anchored on the viewport top used to fight history expansion and
//     keep loading older pages backward;
//   - next anchored on the first message of *any role* below the viewport top,
//     which is the next question itself when the viewport sits in the previous
//     turn's final answer — so next skipped that question.

const CH = 800;
const FOCUS = CH * USER_NAV_FOCUS_RATIO;

test("prev targets the question being read when the viewport sits inside its answer", () => {
  // Q0 top 0, Q1 400, Q2 1200; reading Q1's answer from 1000, where Q2 already
  // sits on the focus line (1000 + 240). prev steps back to Q1's turn.
  assert.equal(userNavTarget([0, 400, 1200], 1000, CH, -1), 1);
});

test("prev steps off the question a jump parked on the focus line", () => {
  assert.equal(userNavTarget([0, 1000 + FOCUS], 1000, CH, -1), 0);
});

test("prev asks for older history when no rendered question is above the focus line", () => {
  assert.equal(userNavTarget([1024], 1000, CH, -1), -1);
  assert.equal(userNavTarget([], 1000, CH, -1), -1);
});

test("next takes the question below the focus line instead of skipping it", () => {
  // Q1 at 1200 is the next question; the viewport is parked in Q0's tall final
  // answer at 500, so the focus line (740) is still inside that answer.
  assert.equal(userNavTarget([0, 1200, 2000], 500, CH, 1), 1);
});

test("next moves past the question a previous jump parked on the focus line", () => {
  assert.equal(userNavTarget([0, 1000 + FOCUS, 2000], 1000, CH, 1), 2);
});

test("next moves past a parked question left off the focus line by pixel snapping", () => {
  // Scroll positions snap to device pixels; a landed question measures ~0.3px
  // outside the focus line and next must still treat it as current.
  assert.equal(userNavTarget([0, 1000 + FOCUS + 0.34375, 2000], 1000, CH, 1), 2);
});

test("next takes a question just below the focus line instead of skipping it", () => {
  assert.equal(userNavTarget([0, 1000 + FOCUS + 30, 2000], 1000, CH, 1), 1);
});

test("next from above the first rendered question takes that question", () => {
  assert.equal(userNavTarget([450, 1200], 0, CH, 1), 0);
});

test("disconnected rows are skipped in both directions", () => {
  assert.equal(userNavTarget([0, -1, 1000 + FOCUS], 1000, CH, -1), 0);
  assert.equal(userNavTarget([0, -1, 2000], 500, CH, 1), 2);
});

test("next reports the end when there is no later question", () => {
  assert.equal(userNavTarget([0, 400], 1000, CH, 1), -1);
  assert.equal(userNavTarget([], 1000, CH, 1), -1);
});

test("a landing puts the question on the focus line, clamped at the content top", () => {
  assert.equal(userNavScrollTop(1200, CH), 1200 - FOCUS);
  assert.equal(userNavScrollTop(100, CH), 0);
});
