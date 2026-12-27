/**
 * conflict-text.test.mjs — conflict marker parsing / resolution (tests conflict-text.ts directly).
 * Run: node --experimental-strip-types --test extensions/aiti-folder/client/src/conflict-text.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { parseConflictBlocks, resolveConflictBlocks } = await import("./conflict-text.ts");

const SAMPLE = [
  "line before",
  "<<<<<<< HEAD",
  "ours one",
  "ours two",
  "=======",
  "theirs one",
  ">>>>>>> feature/x",
  "middle",
  "<<<<<<< HEAD",
  "ours B",
  "||||||| base",
  "base B",
  "=======",
  "theirs B",
  ">>>>>>> 1234abc",
  "after",
  "",
].join("\n");

test("parseConflictBlocks: standard + diff3 markers, labels and content", () => {
  const blocks = parseConflictBlocks(SAMPLE);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].startLine, 1);
  assert.equal(blocks[0].oursLabel, "HEAD");
  assert.equal(blocks[0].theirsLabel, "feature/x");
  assert.deepEqual(blocks[0].ours, ["ours one", "ours two"]);
  assert.deepEqual(blocks[0].theirs, ["theirs one"]);
  assert.deepEqual(blocks[0].base, []);
  assert.equal(blocks[1].oursLabel, "HEAD");
  assert.equal(blocks[1].theirsLabel, "1234abc");
  assert.equal(blocks[1].baseLabel, "base");
  assert.deepEqual(blocks[1].ours, ["ours B"]);
  assert.deepEqual(blocks[1].base, ["base B"]);
  assert.deepEqual(blocks[1].theirs, ["theirs B"]);
});

test("resolveConflictBlocks: ours / theirs / both choices, surrounding text untouched", () => {
  assert.equal(resolveConflictBlocks(SAMPLE, ["ours", "theirs"]), [
    "line before",
    "ours one",
    "ours two",
    "middle",
    "theirs B",
    "after",
    "",
  ].join("\n"));
  assert.equal(resolveConflictBlocks(SAMPLE, ["theirs", "both"]), [
    "line before",
    "theirs one",
    "middle",
    "ours B",
    "theirs B",
    "after",
    "",
  ].join("\n"));
  // Missing choice keeps both sides.
  assert.equal(resolveConflictBlocks(SAMPLE, ["ours"]), [
    "line before",
    "ours one",
    "ours two",
    "middle",
    "ours B",
    "theirs B",
    "after",
    "",
  ].join("\n"));
});

test("parseConflictBlocks: no markers / unterminated marker is not a block", () => {
  assert.deepEqual(parseConflictBlocks("plain text\nno conflicts\n"), []);
  assert.deepEqual(parseConflictBlocks("<<<<<<< HEAD\nbroken\n"), []);
  const unresolved = "<<<<<<< HEAD\nbroken\n";
  assert.equal(resolveConflictBlocks(unresolved, ["ours"]), unresolved);
});
