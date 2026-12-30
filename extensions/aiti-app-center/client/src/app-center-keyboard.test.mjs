/**
 * app-center-keyboard tests — pure grid navigation, Escape layering and type-to-search rules.
 *
 * Run: node --experimental-strip-types --test client/src/app-center-keyboard.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  isAppCenterNavKey,
  isEditableTarget,
  isInteractiveTarget,
  isSearchRedirectKey,
  nextActiveId,
  nextEscapeLayer,
} from "./app-center-keyboard.ts";

// A 3-column grid: row0 a b c, row1 d e f, row2 g h (uneven last row).
function box(id, col, row, cols = 3) {
  return { id, left: col * 60, top: row * 80, right: col * 60 + 52, bottom: row * 80 + 60 };
}
const GRID = [
  box("a", 0, 0), box("b", 1, 0), box("c", 2, 0),
  box("d", 0, 1), box("e", 1, 1), box("f", 2, 1),
  box("g", 0, 2), box("h", 1, 2),
];

test("grid: Left/Right move within the row and cross row edges continuously", () => {
  assert.equal(nextActiveId(GRID, "a", "ArrowRight"), "b");
  assert.equal(nextActiveId(GRID, "b", "ArrowRight"), "c");
  assert.equal(nextActiveId(GRID, "c", "ArrowRight"), "d"); // row end -> next row start
  assert.equal(nextActiveId(GRID, "f", "ArrowRight"), "g");
  assert.equal(nextActiveId(GRID, "b", "ArrowLeft"), "a");
  assert.equal(nextActiveId(GRID, "d", "ArrowLeft"), "c"); // row start -> previous row end
  assert.equal(nextActiveId(GRID, "g", "ArrowLeft"), "f");
  assert.equal(nextActiveId(GRID, "a", "ArrowLeft"), "a");
  assert.equal(nextActiveId(GRID, "h", "ArrowRight"), "h");
  assert.equal(nextActiveId(GRID, "e", "ArrowRight"), "f");
});

test("grid: Up/Down move one row keeping the column (nearest x on uneven rows)", () => {
  assert.equal(nextActiveId(GRID, "b", "ArrowDown"), "e");
  assert.equal(nextActiveId(GRID, "e", "ArrowDown"), "h");
  assert.equal(nextActiveId(GRID, "b", "ArrowUp"), "a");
  assert.equal(nextActiveId(GRID, "e", "ArrowUp"), "b");
  assert.equal(nextActiveId(GRID, "c", "ArrowDown"), "f");
  assert.equal(nextActiveId(GRID, "f", "ArrowDown"), "h");
  assert.equal(nextActiveId(GRID, "h", "ArrowUp"), "e");
});

test("grid: first row ArrowUp acts as ArrowLeft; last row ArrowDown acts as ArrowRight", () => {
  assert.equal(nextActiveId(GRID, "b", "ArrowUp"), "a");
  assert.equal(nextActiveId(GRID, "a", "ArrowUp"), "a");
  assert.equal(nextActiveId(GRID, "g", "ArrowDown"), "h");
  assert.equal(nextActiveId(GRID, "h", "ArrowDown"), "h");
});

test("single-row grid: Up/Down become Left/Right", () => {
  const row = [box("a", 0, 0), box("b", 1, 0), box("c", 2, 0)];
  assert.equal(nextActiveId(row, "b", "ArrowUp"), "a");
  assert.equal(nextActiveId(row, "b", "ArrowDown"), "c");
  assert.equal(nextActiveId(row, "c", "ArrowDown"), "c");
});

test("grid: no active item selects first on Down/Right/Home, last on End", () => {
  assert.equal(nextActiveId(GRID, null, "ArrowDown"), "a");
  assert.equal(nextActiveId(GRID, null, "ArrowRight"), "a");
  assert.equal(nextActiveId(GRID, null, "ArrowUp"), null);
  assert.equal(nextActiveId(GRID, null, "ArrowLeft"), null);
  assert.equal(nextActiveId(GRID, null, "Home"), "a");
  assert.equal(nextActiveId(GRID, null, "End"), "h");
  assert.equal(nextActiveId([], null, "ArrowDown"), null);
});

test("grid: PageUp/PageDown jump in visual row-major order; Home/End reach ends", () => {
  const ids = Array.from({ length: 30 }, (_, index) => box(`i${index}`, index % 5, Math.floor(index / 5), 5));
  assert.equal(nextActiveId(ids, "i0", "PageDown", 10), "i10");
  assert.equal(nextActiveId(ids, "i15", "PageUp", 10), "i5");
  assert.equal(nextActiveId(ids, null, "PageDown", 10), "i9");
  assert.equal(nextActiveId(ids, "i20", "Home"), "i0");
  assert.equal(nextActiveId(ids, "i5", "End"), "i29");
  assert.equal(isAppCenterNavKey("ArrowLeft"), true);
  assert.equal(isAppCenterNavKey("Tab"), false);
});

test("nextEscapeLayer: history -> info -> query -> edit -> close/release", () => {
  assert.equal(nextEscapeLayer({ historyOpen: true, infoOpen: true, query: "q", edit: true, canClose: true }), "history");
  assert.equal(nextEscapeLayer({ historyOpen: false, infoOpen: true, query: "q", edit: true, canClose: true }), "info");
  assert.equal(nextEscapeLayer({ historyOpen: false, infoOpen: false, query: "q", edit: true, canClose: true }), "query");
  assert.equal(nextEscapeLayer({ historyOpen: false, infoOpen: false, query: "", edit: true, canClose: true }), "edit");
  assert.equal(nextEscapeLayer({ historyOpen: false, infoOpen: false, query: "", edit: false, canClose: true }), "close");
  assert.equal(nextEscapeLayer({ historyOpen: false, infoOpen: false, query: "", edit: false, canClose: false }), "release");
});

test("isSearchRedirectKey: printable keys only, modifiers/IME/Space stay native", () => {
  assert.equal(isSearchRedirectKey({ key: "a" }), true);
  assert.equal(isSearchRedirectKey({ key: "A", shiftKey: true }), true);
  assert.equal(isSearchRedirectKey({ key: "/" }), true);
  assert.equal(isSearchRedirectKey({ key: "中" }), true);
  assert.equal(isSearchRedirectKey({ key: " " }), false);
  assert.equal(isSearchRedirectKey({ key: "a", ctrlKey: true }), false);
  assert.equal(isSearchRedirectKey({ key: "a", altKey: true }), false);
  assert.equal(isSearchRedirectKey({ key: "a", metaKey: true }), false);
  assert.equal(isSearchRedirectKey({ key: "a", isComposing: true }), false);
  assert.equal(isSearchRedirectKey({ key: "a", keyCode: 229 }), false);
  assert.equal(isSearchRedirectKey({ key: "ArrowDown" }), false);
  assert.equal(isSearchRedirectKey({ key: "Enter" }), false);
});

test("target classification: editable fields and native controls", () => {
  assert.equal(isEditableTarget({ tagName: "INPUT" }), true);
  assert.equal(isEditableTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: "BUTTON" }), false);
  assert.equal(isEditableTarget(null), false);
  assert.equal(isInteractiveTarget({ tagName: "BUTTON" }), true);
  assert.equal(isInteractiveTarget({ tagName: "DIV", closest: () => ({}) }), true);
  assert.equal(isInteractiveTarget({ tagName: "DIV" }), false);
});
