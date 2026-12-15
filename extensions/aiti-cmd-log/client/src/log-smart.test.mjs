/**
 * aiti-cmd-log · log-smart pure helpers.
 *
 * Run: node --experimental-strip-types --test client/src/log-smart.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { splitLines, rowAtOffset, fileLineOf, buildLogAtText, rowRange } = await import("./log-smart.ts");

test("splitLines keeps pre.textContent indexing (trailing newline = last empty row)", () => {
  assert.deepEqual(splitLines("a\nb\n"), ["a", "b", ""]);
  assert.deepEqual(splitLines(""), [""]);
  assert.deepEqual(splitLines(undefined), [""]);
});

test("rowAtOffset counts newlines before the offset and clamps", () => {
  const text = "one\ntwo\nthree";
  assert.equal(rowAtOffset(text, 0), 0);
  assert.equal(rowAtOffset(text, 3), 0);
  assert.equal(rowAtOffset(text, 4), 1);
  assert.equal(rowAtOffset(text, 8), 2);
  assert.equal(rowAtOffset(text, 999), 2);
  assert.equal(rowAtOffset(text, -5), 0);
  assert.equal(rowAtOffset(text, NaN), 0);
});

test("rowAtOffset uses UTF-16 offsets (CJK / emoji count like the caret does)", () => {
  const text = "日志🙂\nnext";
  const nl = text.indexOf("\n");
  assert.equal(rowAtOffset(text, nl), 0);
  assert.equal(rowAtOffset(text, nl + 1), 1);
});

test("fileLineOf only answers when the window starts at byte 0", () => {
  assert.equal(fileLineOf(0, 0), 1);
  assert.equal(fileLineOf(0, 41), 42);
  assert.equal(fileLineOf(1024, 41), null);
  assert.equal(fileLineOf(NaN, 1), null);
  assert.equal(fileLineOf(0, -1), null);
});

test("buildLogAtText mirrors the host @ mention format", () => {
  assert.equal(buildLogAtText("/tmp/a.log"), "@/tmp/a.log ");
  assert.equal(buildLogAtText("/tmp/my logs/a.log"), '@"/tmp/my logs/a.log" ');
  assert.equal(buildLogAtText("/tmp/a.log", 12), "@/tmp/a.log:12 ");
  assert.equal(buildLogAtText("/tmp/a.log", 12, 18), "@/tmp/a.log:12-18 ");
  assert.equal(buildLogAtText("/tmp/a.log", 18, 12), "@/tmp/a.log:12-18 ");
  assert.equal(buildLogAtText("/tmp/a.log", 0, 0), "@/tmp/a.log ");
  assert.equal(buildLogAtText(""), "");
});

test("rowRange orders and clamps rows", () => {
  assert.deepEqual(rowRange(5, 2), { start: 2, end: 5 });
  assert.deepEqual(rowRange(-3, 4.9), { start: 0, end: 4 });
  assert.deepEqual(rowRange(NaN, 1), { start: 0, end: 1 });
});
