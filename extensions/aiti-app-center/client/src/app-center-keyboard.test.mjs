/**
 * app-center-keyboard tests — pure selection, Escape layering and type-to-search rules.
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

test("nextActiveId: arrows walk items and ArrowUp from the first clears the selection", () => {
  const ids = ["a", "b", "c"];
  assert.equal(nextActiveId(ids, null, "ArrowDown"), "a");
  assert.equal(nextActiveId(ids, "a", "ArrowDown"), "b");
  assert.equal(nextActiveId(ids, "c", "ArrowDown"), "c");
  assert.equal(nextActiveId(ids, "b", "ArrowUp"), "a");
  assert.equal(nextActiveId(ids, "a", "ArrowUp"), null);
  assert.equal(nextActiveId([], null, "ArrowDown"), null);
  assert.equal(nextActiveId(ids, "missing", "ArrowDown"), "a");
});

test("nextActiveId: page moves use pageSize, Home/End jump to the ends", () => {
  const ids = Array.from({ length: 30 }, (_, index) => `i${index}`);
  assert.equal(nextActiveId(ids, "i0", "PageDown", 10), "i10");
  assert.equal(nextActiveId(ids, "i15", "PageUp", 10), "i5");
  assert.equal(nextActiveId(ids, null, "PageDown", 10), "i9");
  assert.equal(nextActiveId(ids, null, "End"), "i29");
  assert.equal(nextActiveId(ids, "i20", "Home"), "i0");
  assert.equal(nextActiveId(ids, "i5", "ArrowLeft"), "i5");
  assert.equal(isAppCenterNavKey("ArrowDown"), true);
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
