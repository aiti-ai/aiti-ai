import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { findTerminalMatches, nextTerminalMatch, TERMINAL_FIND_MAX_MATCHES } = await createJiti(import.meta.url).import("./terminal-find.ts");

const LINES = [
  "hello world",
  "Hello again",
  "nothing here",
  "world of terminals",
];

test("finds every occurrence, case-insensitively by default", () => {
  assert.deepEqual(findTerminalMatches(LINES, "hello"), [
    { row: 0, column: 0, length: 5 },
    { row: 1, column: 0, length: 5 },
  ]);
  assert.deepEqual(findTerminalMatches(LINES, "world"), [
    { row: 0, column: 6, length: 5 },
    { row: 3, column: 0, length: 5 },
  ]);
});

test("case sensitivity is a flag", () => {
  assert.deepEqual(findTerminalMatches(LINES, "hello", { caseSensitive: true }), [
    { row: 0, column: 0, length: 5 },
  ]);
});

test("regex mode uses the pattern; a malformed one matches nothing", () => {
  assert.deepEqual(findTerminalMatches(LINES, "w[a-z]+d", { regex: true }), [
    { row: 0, column: 6, length: 5 },
    { row: 3, column: 0, length: 5 },
  ]);
  assert.deepEqual(findTerminalMatches(LINES, "(", { regex: true }), []);
  // A plain query is literal: "." does not match any character.
  assert.deepEqual(findTerminalMatches(["a.b", "axb"], "."), [{ row: 0, column: 1, length: 1 }]);
});

test("empty and zero-length matches are dropped (no endless loop)", () => {
  assert.deepEqual(findTerminalMatches(LINES, ""), []);
  assert.deepEqual(findTerminalMatches(["abc"], "x*", { regex: true }), []);
});

test("the match list is capped", () => {
  const many = Array.from({ length: TERMINAL_FIND_MAX_MATCHES + 10 }, () => "a");
  assert.equal(findTerminalMatches(many, "a").length, TERMINAL_FIND_MAX_MATCHES);
});

test("next/prev start at the viewport row and wrap", () => {
  const matches = [{ row: 2, column: 0, length: 1 }, { row: 10, column: 0, length: 1 }, { row: 20, column: 0, length: 1 }];
  assert.equal(nextTerminalMatch(matches, 0, "next"), 0);
  assert.equal(nextTerminalMatch(matches, 5, "next"), 1);
  assert.equal(nextTerminalMatch(matches, 21, "next"), 0); // wraps
  assert.equal(nextTerminalMatch(matches, 15, "prev"), 1);
  assert.equal(nextTerminalMatch(matches, 1, "prev"), 2); // wraps to the last
  assert.equal(nextTerminalMatch([], 0), -1);
});
