/**
 * suggest-place unit tests — popup placement (pure logic).
 *
 * Run: node --experimental-strip-types --test extensions/aiti-ai-input/client/src/suggest-place.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { placeSuggestPopup } from "./suggest-place.ts";

const base = { anchorTop: 300, anchorBottom: 420, popupHeight: 150, viewportHeight: 900 };

test("fits below the anchor in the viewport", () => {
  const p = placeSuggestPopup(base);
  assert.deepEqual(p, { top: 424, side: "below" });
});

test("an action row under the anchor pushes the popup above", () => {
  // The session draft pad: the Send row sits right under the textarea, but there
  // is plenty of room above inside the dialog.
  const p = placeSuggestPopup({ ...base, belowLimit: 440 });
  assert.equal(p.side, "above");
  assert.equal(p.top, 300 - 150 - 4);
});

test("belowLimit at the viewport bottom changes nothing", () => {
  const p = placeSuggestPopup({ ...base, belowLimit: 2000 });
  assert.equal(p.side, "below");
});

test("neither side fits: overlay the composer box, bottom-aligned", () => {
  const p = placeSuggestPopup({ anchorTop: 60, anchorBottom: 400, popupHeight: 250, viewportHeight: 600, belowLimit: 410 });
  assert.deepEqual(p, { top: 150, side: "overlay" });
});

test("overlay is clamped to the viewport edge", () => {
  const p = placeSuggestPopup({ anchorTop: 40, anchorBottom: 120, popupHeight: 250, viewportHeight: 600, belowLimit: 130 });
  assert.deepEqual(p, { top: 8, side: "overlay" });
});

test("zero-height popup stays below", () => {
  const p = placeSuggestPopup({ ...base, popupHeight: 0, belowLimit: 425 });
  assert.equal(p.side, "below");
});
