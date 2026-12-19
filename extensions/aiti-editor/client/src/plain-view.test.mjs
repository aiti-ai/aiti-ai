/**
 * plain-view.ts — read-only first paint slice.
 *
 * Background (2026-12-10): the editor pane stayed blank behind a spinner until the
 * whole Monaco AMD chain (~4.5MB) landed, even though the buffer was already in
 * memory. The plain view renders the first screenfuls right away; these tests pin
 * the slice bounds, the body/ruler alignment and the truncation marker.
 *
 * Run: node --test extensions/aiti-editor/client/src/plain-view.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { plainSlice, PLAIN_LINE_HEIGHT, PLAIN_MAX_LINES, PLAIN_MAX_CHARS } = await import("./plain-view.ts");

/** Rendered line count of a text block (a trailing newline does not open a new line). */
const renderedLines = (s) => {
  if (!s.length) return 0;
  const n = (s.match(/\n/g) || []).length;
  return s.endsWith("\n") ? n : n + 1;
};

test("short text: full body, one ruler entry per line, no marker", () => {
  const r = plainSlice("a\nb\nc");
  assert.equal(r.body, "a\nb\nc");
  assert.deepEqual(r.gutter.split("\n").slice(0, 3), ["1", "2", "3"]);
  assert.equal(r.lines, 3);
  assert.equal(r.truncated, false);
});

test("trailing newline keeps the empty last line without inventing a number", () => {
  const r = plainSlice("a\nb\n");
  assert.equal(r.body, "a\nb\n");
  assert.deepEqual(r.gutter.split("\n").slice(0, 2), ["1", "2"]);
  assert.equal(r.lines, 2);
  assert.equal(r.truncated, false);
});

test("body and ruler always render the same number of lines", () => {
  for (const text of ["", "x", "x\n", "x\ny", "x\ny\n", "x\r\ny\r\n", "\n\n\n"]) {
    const r = plainSlice(text);
    const bodyLines = renderedLines(r.body);
    const gutterLines = r.gutter ? renderedLines(r.gutter) : 0;
    assert.equal(bodyLines, gutterLines, JSON.stringify(text));
  }
});

test("line bound: cuts after maxLines and appends the … marker", () => {
  const text = Array.from({ length: 10 }, (_, i) => "L" + (i + 1)).join("\n");
  const r = plainSlice(text, 4);
  assert.equal(r.truncated, true);
  assert.equal(r.lines, 4);
  assert.equal(r.body.endsWith("\n…"), true);
  assert.equal(r.gutter, "1\n2\n3\n4\n…");
  assert.equal(renderedLines(r.body), renderedLines(r.gutter));
  assert.equal(r.body.split("\n")[3], "L4");
});

test("line bound with a trailing newline in the source", () => {
  const text = "a\nb\nc\nd\n";
  const r = plainSlice(text, 2);
  assert.equal(r.truncated, true);
  assert.equal(r.body, "a\nb\n…");
  assert.equal(r.gutter, "1\n2\n…");
});

test("char bound: cuts inside a huge line and still aligns", () => {
  const text = "x".repeat(1000) + "\nsecond";
  const r = plainSlice(text, PLAIN_MAX_LINES, 100);
  assert.equal(r.truncated, true);
  assert.equal(r.lines, 1);
  assert.equal(r.body, "x".repeat(100) + "\n…");
  assert.equal(r.gutter, "1\n…");
});

test("char bound wins over the line bound when lines are very long", () => {
  const text = ("y".repeat(500) + "\n").repeat(10);
  const r = plainSlice(text, PLAIN_MAX_LINES, 1200);
  assert.equal(r.truncated, true);
  assert.equal(r.lines, 3); // 2 full lines + the cut partial line
  assert.equal(r.body.endsWith("\n…"), true);
  assert.equal(renderedLines(r.body), renderedLines(r.gutter));
});

test("CRLF text keeps the \\r (Monaco normalizes it on handover)", () => {
  const r = plainSlice("a\r\nb\r\n");
  assert.equal(r.body, "a\r\nb\r\n");
  assert.deepEqual(r.gutter.split("\n").slice(0, 2), ["1", "2"]);
  assert.equal(r.lines, 2);
});

test("default bounds match the documented plain-view contract", () => {
  assert.equal(PLAIN_LINE_HEIGHT, 18); // Monaco lineHeight at fontSize 13
  assert.equal(PLAIN_MAX_LINES, 3000);
  assert.equal(PLAIN_MAX_CHARS, 400_000);
  const big = ("line\n").repeat(5000);
  const r = plainSlice(big);
  assert.equal(r.truncated, true);
  assert.equal(r.lines, 3000);
});