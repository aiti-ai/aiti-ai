import assert from "node:assert/strict";
import test from "node:test";
import {
  baseName,
  createDoubleShiftDetector,
  groupLimit,
  joinPath,
  nextRange,
  parsePrefix,
  rangeInput,
} from "./search-logic.ts";

test("double Shift needs two bare presses inside the window", () => {
  const feed = createDoubleShiftDetector(400);
  assert.equal(feed({ key: "Shift" }, 1000), false);
  assert.equal(feed({ key: "Shift" }, 1300), true);
  // The pair is consumed: a third press starts over.
  assert.equal(feed({ key: "Shift" }, 1400), false);
});

test("double Shift rejects slow, interleaved, modified, repeated and IME presses", () => {
  let feed = createDoubleShiftDetector(400);
  assert.equal(feed({ key: "Shift" }, 1000), false);
  assert.equal(feed({ key: "Shift" }, 1500), false, "too slow");

  feed = createDoubleShiftDetector(400);
  assert.equal(feed({ key: "Shift" }, 1000), false);
  assert.equal(feed({ key: "a" }, 1100), false);
  assert.equal(feed({ key: "Shift" }, 1200), false, "a letter in between resets");

  feed = createDoubleShiftDetector(400);
  assert.equal(feed({ key: "Shift" }, 1000), false);
  assert.equal(feed({ key: "Shift", ctrlKey: true }, 1100), false);
  assert.equal(feed({ key: "Shift" }, 1200), false);

  feed = createDoubleShiftDetector(400);
  assert.equal(feed({ key: "Shift" }, 1000), false);
  assert.equal(feed({ key: "Shift", repeat: true }, 1100), false);

  feed = createDoubleShiftDetector(400);
  assert.equal(feed({ key: "Shift" }, 1000), false);
  assert.equal(feed({ key: "Shift", isComposing: true }, 1100), false);
});

test("prefix parsing: operators, spaced ranges and plain text", () => {
  assert.deepEqual(parsePrefix(">terminal"), { prefix: ">", query: "terminal" });
  assert.deepEqual(parsePrefix("/src/app"), { prefix: "/", query: "src/app" });
  assert.deepEqual(parsePrefix("s pi-web"), { prefix: "s", query: "pi-web" });
  assert.deepEqual(parsePrefix("d plan"), { prefix: "d", query: "plan" });
  assert.deepEqual(parsePrefix("w issue"), { prefix: "w", query: "issue" });
  assert.deepEqual(parsePrefix("? "), { prefix: "?", query: "" });
  // "search" is a query, not the session range: the space is required.
  assert.deepEqual(parsePrefix("search"), { prefix: "", query: "search" });
});

test("range chips and Tab agree on the same state", () => {
  assert.equal(rangeInput("s"), "s ");
  assert.equal(rangeInput("/"), "/");
  assert.equal(parsePrefix(rangeInput(">")).prefix, ">");
  assert.equal(nextRange("", 1), ">");
  assert.equal(nextRange("", -1), "w");
  assert.equal(nextRange("w", 1), "");
});

test("everything mode caps each group, a range goes deep", () => {
  assert.equal(groupLimit(""), 5);
  assert.equal(groupLimit("s"), 20);
});

test("joinPath follows the base separator and keeps absolute paths", () => {
  assert.equal(joinPath("/home/demo/workspace/aiti-ai", "lib/ext/actions.ts"), "/home/demo/workspace/aiti-ai/lib/ext/actions.ts");
  assert.equal(joinPath("/home/demo/workspace/aiti-ai/", "lib/ext/actions.ts"), "/home/demo/workspace/aiti-ai/lib/ext/actions.ts");
  assert.equal(joinPath("D:\\workspace\\aiti-ai", "lib/ext/actions.ts"), "D:\\workspace\\aiti-ai\\lib\\ext\\actions.ts");
  assert.equal(joinPath("D:\\workspace", "C:\\other\\file.ts"), "C:\\other\\file.ts");
});

test("baseName reads both separators", () => {
  assert.equal(baseName("/a/b/c.ts"), "c.ts");
  assert.equal(baseName("D:\\a\\b\\c.ts"), "c.ts");
});
