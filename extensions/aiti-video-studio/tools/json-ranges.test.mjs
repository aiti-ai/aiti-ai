/**
 * json-ranges — step member ranges in raw JSON (structured editor ↔ JSON sync).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { findStepRanges, jsonErrorOffset } from "../client/src/json-ranges.ts";

const scene = JSON.stringify({
  name: "t",
  steps: [
    { action: "goto", url: "{{target.url}}", narration: "括号 } ] 字符串里的花括号 { [ 不算" },
    { action: "click", selector: "a[data-x='}']", overlay: { type: "block", props: { body: "] }" } } },
    { action: "wait", ms: 10 },
  ],
}, null, 2);

test("finds all direct step object ranges", () => {
  const ranges = findStepRanges(scene);
  assert.equal(ranges.length, 3);
  assert.deepEqual(ranges.map((r) => r.index), [0, 1, 2]);
  for (const r of ranges) {
    const text = scene.slice(r.from, r.to);
    assert.ok(text.startsWith("{") && text.endsWith("}"), text.slice(0, 40));
    assert.ok(text.includes('"action"'));
  }
});

test("ranges survive strings containing braces/brackets", () => {
  const ranges = findStepRanges(scene);
  const second = scene.slice(ranges[1].from, ranges[1].to);
  assert.ok(second.includes("a[data-x='}']"));
  assert.ok(second.includes("overlay"));
});

test("no steps array / broken text → empty ranges", () => {
  assert.deepEqual(findStepRanges("{}"), []);
  assert.deepEqual(findStepRanges('{"steps": "no"}'), []);
  assert.deepEqual(findStepRanges("not json"), []);
  assert.deepEqual(findStepRanges('{"steps": [{"action":"wait",'), []);
});

test("jsonErrorOffset extracts V8 position and line/column forms", () => {
  const text = '{\n  "a": 1,\n  "b": ?\n}';
  assert.equal(jsonErrorOffset("Unexpected token ? in JSON at position 20", text), 20);
  const off = jsonErrorOffset("Expected ... in JSON at position 20 (line 3 column 8)", text);
  assert.equal(off, 20);
  assert.ok(jsonErrorOffset("line 2 column 4", text) > 0);
  assert.equal(jsonErrorOffset("unknown error", text), 0);
});
