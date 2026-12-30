/**
 * tree-keyboard.test.mjs — pure folder-tree keyboard logic.
 * Run: node --experimental-strip-types --test extensions/aiti-folder/client/src/tree-keyboard.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TYPEAHEAD_TIMEOUT_MS,
  backspaceTypeAhead,
  firstPrefixIndex,
  nextRepeatedIndex,
  nextRowIndex,
  nextSearchSelection,
  stepTypeAhead,
  typeAheadAlive,
} from "./tree-keyboard.ts";

const ROWS = [
  { path: "/w/Cougar", name: "Cougar" },
  { path: "/w/Leopard", name: "Leopard" },
  { path: "/w/Lemur", name: "Lemur" },
  { path: "/w/Lion", name: "Lion" },
  { path: "/w/Llama", name: "Llama" },
  { path: "/w/Tiger", name: "Tiger" },
];

test("classic Explorer example: L selects Leopard, second L cycles to Lemur, A narrows to Llama", () => {
  let state = null;
  let index = -1;
  let now = 10_000;
  let step = stepTypeAhead(state, "L", ROWS, index, now);
  state = step.state; index = step.index;
  assert.equal(index, 1); // Leopard
  assert.equal(state.buffer, "L");

  now += 200;
  step = stepTypeAhead(state, "L", ROWS, index, now);
  state = step.state; index = step.index;
  assert.equal(index, 2); // Lemur (first L item was already selected, cycle to next)
  assert.equal(state.buffer, "LL");

  now += 200;
  step = stepTypeAhead(state, "A", ROWS, index, now);
  state = step.state; index = step.index;
  assert.equal(index, 4); // Llama, prefix "LLA"
  assert.equal(state.buffer, "LLA");
});

test("prefix mode matches case-insensitively from the top", () => {
  const rows = [{ name: "README.md" }, { name: "readme-old.md" }, { name: "src" }].map((r) => ({ path: r.name, ...r }));
  const step = stepTypeAhead(null, "r", rows, 2, 1000);
  assert.equal(step.index, 0);
  const lower = stepTypeAhead(step.state, "e", rows, step.index, 1100);
  assert.equal(lower.index, 0);
  assert.equal(lower.state.buffer, "re");
});

test("timeout of one second starts a fresh buffer", () => {
  const first = stepTypeAhead(null, "T", ROWS, -1, 1000);
  assert.equal(first.index, 5); // Tiger
  const stillAlive = typeAheadAlive(first.state, 1000 + TYPEAHEAD_TIMEOUT_MS);
  assert.equal(stillAlive, true);
  // After the window, typing L starts from scratch and finds the first L row.
  const next = stepTypeAhead(first.state, "L", ROWS, first.index, 1000 + TYPEAHEAD_TIMEOUT_MS + 1);
  assert.equal(next.state.buffer, "L");
  assert.equal(next.index, 1);
  assert.equal(typeAheadAlive(first.state, 1000 + TYPEAHEAD_TIMEOUT_MS + 1), false);
});

test("no match keeps the current selection and retains the buffer", () => {
  const step = stepTypeAhead(null, "z", ROWS, 3, 1000);
  assert.equal(step.index, 3);
  assert.equal(step.state.buffer, "z");
});

test("repeated character cycles and wraps around", () => {
  // only one match stays there
  const single = stepTypeAhead(null, "t", ROWS, -1, 1000);
  assert.equal(single.index, 5);
  const again = stepTypeAhead(single.state, "t", ROWS, 5, 1100);
  assert.equal(again.index, 5);

  // cycle among L rows: Leopard(1) -> Lemur(2) -> Lion(3) -> Llama(4) -> Leopard(1)
  let state = null;
  let index = 0; // start before Leopard: next repeated index finds 1
  let now = 1000;
  for (let i = 0; i < 4; i += 1) {
    const step = stepTypeAhead(state, "l", ROWS, index, now);
    state = step.state; index = step.index; now += 50;
  }
  assert.deepEqual([state.buffer, index], ["llll", 4]);
  const wrapped = stepTypeAhead(state, "l", ROWS, index, now);
  assert.equal(wrapped.index, 1);
});

test("different letter after repeated letters accumulates the whole buffer as prefix", () => {
  let step = stepTypeAhead(null, "L", ROWS, -1, 1000);
  step = stepTypeAhead(step.state, "L", ROWS, step.index, 1100);
  assert.equal(step.index, 2); // Lemur
  // "LLI" matches no row: the combined buffer is a prefix, not a fresh single-char search.
  step = stepTypeAhead(step.state, "i", ROWS, step.index, 1200);
  assert.equal(step.state.buffer, "LLi");
  assert.equal(step.index, 2);
});

test("Llama via LLA and mismatch after LLi keeps selection", () => {
  let step = stepTypeAhead(null, "L", ROWS, -1, 1000);
  step = stepTypeAhead(step.state, "L", ROWS, step.index, 1100);
  step = stepTypeAhead(step.state, "a", ROWS, step.index, 1200);
  assert.equal(step.index, 4); // Llama

  let bad = stepTypeAhead(null, "L", ROWS, -1, 1000);
  bad = stepTypeAhead(bad.state, "i", ROWS, bad.index, 1100);
  assert.equal(bad.index, 3); // Lion via "Li"
  const mismatch = stepTypeAhead(bad.state, "z", ROWS, bad.index, 1200);
  assert.equal(mismatch.index, 3);
});

test("backspace trims the buffer and re-matches; empty clears", () => {
  let step = stepTypeAhead(null, "L", ROWS, -1, 1000);
  step = stepTypeAhead(step.state, "L", ROWS, step.index, 1100);
  assert.equal(step.index, 2); // Lemur
  const back = backspaceTypeAhead(step.state, ROWS, step.index, 1200);
  assert.equal(back.state.buffer, "L");
  assert.equal(back.index, 1); // first L row from top = Leopard
  const cleared = backspaceTypeAhead(back.state, ROWS, back.index, 1300);
  assert.equal(cleared.state, null);
  assert.equal(cleared.index, 1);
  assert.equal(backspaceTypeAhead(null, ROWS, 2, 1400).index, 2);
});

test("backspace after timeout does not edit a stale buffer", () => {
  const step = stepTypeAhead(null, "L", ROWS, 1, 1000);
  const back = backspaceTypeAhead(step.state, ROWS, step.index, 1000 + TYPEAHEAD_TIMEOUT_MS + 1);
  assert.equal(back.state, null);
  assert.equal(back.index, 1);
});

test("firstPrefixIndex / nextRepeatedIndex handle empty input and missing names", () => {
  assert.equal(firstPrefixIndex(ROWS, ""), -1);
  assert.equal(firstPrefixIndex([], "l"), -1);
  assert.equal(nextRepeatedIndex(ROWS, "l", -1), 1);
  assert.equal(nextRepeatedIndex(ROWS, "l", 4), 1); // wrap
  assert.equal(nextRepeatedIndex([], "l", 0), -1);
});

test("tree row navigation clamps at ends and pages by viewport", () => {
  assert.equal(nextRowIndex(-1, 10, "ArrowDown"), 0);
  assert.equal(nextRowIndex(-1, 10, "ArrowUp"), 9);
  assert.equal(nextRowIndex(-1, 10, "Home"), 0);
  assert.equal(nextRowIndex(-1, 10, "End"), 9);
  assert.equal(nextRowIndex(3, 10, "ArrowDown"), 4);
  assert.equal(nextRowIndex(9, 10, "ArrowDown"), 9);
  assert.equal(nextRowIndex(0, 10, "ArrowUp"), 0);
  assert.equal(nextRowIndex(5, 10, "PageDown", 3), 8);
  assert.equal(nextRowIndex(5, 10, "PageUp", 3), 2);
  assert.equal(nextRowIndex(9, 10, "PageDown", 3), 9);
  assert.equal(nextRowIndex(0, 10, "PageUp", 3), 0);
  assert.equal(nextRowIndex(5, 0, "ArrowDown"), -1);
});

test("search result selection returns to the input on ArrowUp from row 0", () => {
  assert.equal(nextSearchSelection(-1, 5, "ArrowDown"), 0);
  assert.equal(nextSearchSelection(-1, 5, "ArrowUp"), -1);
  assert.equal(nextSearchSelection(0, 5, "ArrowUp"), -1);
  assert.equal(nextSearchSelection(0, 5, "ArrowDown"), 1);
  assert.equal(nextSearchSelection(4, 5, "ArrowDown"), 4);
  assert.equal(nextSearchSelection(2, 5, "Home"), 0);
  assert.equal(nextSearchSelection(2, 5, "End"), 4);
  assert.equal(nextSearchSelection(0, 5, "PageDown", 2), 2);
  assert.equal(nextSearchSelection(3, 5, "PageUp", 2), 1);
  assert.equal(nextSearchSelection(3, 0, "ArrowDown"), -1);
});
