/**
 * list-nav tests — the shared ↑/↓/Page/Home/End semantics and the needle filter
 * the directory picker's listing relies on.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { filterByNeedle, isListNavKey, nextListIndex } from "./list-nav.ts";

test("nextListIndex: arrows walk the rows and leave back to the input", () => {
  assert.equal(nextListIndex(-1, 3, "ArrowDown"), 0);
  assert.equal(nextListIndex(0, 3, "ArrowUp"), -1);
  assert.equal(nextListIndex(0, 3, "ArrowDown"), 1);
  assert.equal(nextListIndex(2, 3, "ArrowDown"), 2);
  assert.equal(nextListIndex(1, 3, "ArrowUp"), 0);
  assert.equal(nextListIndex(-1, 0, "ArrowDown"), -1);
});

test("nextListIndex: page moves use the visible page, Home/End jump to the ends", () => {
  assert.equal(nextListIndex(-1, 30, "PageDown", 10), 9);
  assert.equal(nextListIndex(9, 30, "PageDown", 10), 19);
  assert.equal(nextListIndex(19, 30, "PageUp", 10), 9);
  assert.equal(nextListIndex(0, 30, "PageUp", 10), -1);
  assert.equal(nextListIndex(5, 30, "Home"), 0);
  assert.equal(nextListIndex(5, 30, "End"), 29);
  assert.equal(nextListIndex(-1, 30, "PageDown", 0), 0); // page size clamps to 1
});

test("isListNavKey: only the six navigation keys", () => {
  for (const key of ["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End"]) assert.equal(isListNavKey(key), true);
  for (const key of ["ArrowLeft", "ArrowRight", "Enter", "a", "Escape"]) assert.equal(isListNavKey(key), false);
});

test("filterByNeedle: case-insensitive, prefix matches first, order kept otherwise", () => {
  const items = [{ name: "beta" }, { name: "Alpha" }, { name: "alphabet" }, { name: "gamma" }];
  const names = (needle) => filterByNeedle(items, needle, (item) => item.name).map((item) => item.name);
  assert.deepEqual(names(""), ["beta", "Alpha", "alphabet", "gamma"]);
  assert.deepEqual(names("al"), ["Alpha", "alphabet"]);
  assert.deepEqual(names("ALP"), ["Alpha", "alphabet"]);
  assert.deepEqual(names("ph"), ["Alpha", "alphabet"]);
  assert.deepEqual(names("zzz"), []);
  // The input array is never mutated and an empty needle returns a copy.
  const copy = filterByNeedle(items, "", (item) => item.name);
  assert.notEqual(copy, items);
  assert.equal(items.length, 4);
});
