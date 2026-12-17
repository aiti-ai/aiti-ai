import assert from "node:assert/strict";
import test from "node:test";
import {
  baseName,
  createDoubleShiftDetector,
  createDoubleTapDetector,
  groupLimit,
  joinPath,
  mergeByKey,
  nextRange,
  nextSelection,
  parsePrefix,
  promptMatches,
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

test("double tap needs two touch taps inside the window and distance", () => {
  const feed = createDoubleTapDetector({ windowMs: 350, distancePx: 32 });
  assert.equal(feed({ pointerType: "touch", clientX: 10, clientY: 10 }, 1000), false);
  assert.equal(feed({ pointerType: "touch", clientX: 20, clientY: 20 }, 1300), true);
  // The pair is consumed: a third tap starts over.
  assert.equal(feed({ pointerType: "touch", clientX: 20, clientY: 20 }, 1400), false);
});

test("double tap accepts touch, pen and mouse, and rejects slow, far, non-primary and non-left taps", () => {
  let feed = createDoubleTapDetector();
  assert.equal(feed({ pointerType: "mouse", clientX: 1, clientY: 1 }, 1000), false);
  assert.equal(feed({ pointerType: "mouse", clientX: 1, clientY: 1 }, 1400), true, "the mouse window is looser");

  feed = createDoubleTapDetector();
  assert.equal(feed({ pointerType: "pen", clientX: 1, clientY: 1 }, 1000), false);
  assert.equal(feed({ pointerType: "pen", clientX: 1, clientY: 1 }, 1200), true);

  feed = createDoubleTapDetector({ windowMs: 350 });
  assert.equal(feed({ pointerType: "touch", clientX: 1, clientY: 1 }, 1000), false);
  assert.equal(feed({ pointerType: "touch", clientX: 1, clientY: 1 }, 1500), false, "too slow");

  feed = createDoubleTapDetector({ distancePx: 32 });
  assert.equal(feed({ pointerType: "touch", clientX: 0, clientY: 0 }, 1000), false);
  assert.equal(feed({ pointerType: "touch", clientX: 100, clientY: 0 }, 1100), false, "too far");

  feed = createDoubleTapDetector();
  assert.equal(feed({ pointerType: "touch", clientX: 0, clientY: 0, isPrimary: false }, 1000), false);
  assert.equal(feed({ pointerType: "touch", clientX: 0, clientY: 0, isPrimary: false }, 1100), false);

  feed = createDoubleTapDetector();
  assert.equal(feed({ pointerType: "pen", clientX: 0, clientY: 0, button: 2 }, 1000), false);
  assert.equal(feed({ pointerType: "pen", clientX: 0, clientY: 0, button: 2 }, 1100), false);
});

test("everything mode caps each group, a range goes deep", () => {
  assert.equal(groupLimit(""), 5);
  assert.equal(groupLimit("s"), 20);
  assert.equal(groupLimit("p"), 500);
});

test("joinPath follows the base separator and keeps absolute paths", () => {
  assert.equal(joinPath("/home/user/app", "lib/ext/actions.ts"), "/home/user/app/lib/ext/actions.ts");
  assert.equal(joinPath("/home/user/app/", "lib/ext/actions.ts"), "/home/user/app/lib/ext/actions.ts");
  assert.equal(joinPath("D:\\workspace\\aiti-ai", "lib/ext/actions.ts"), "D:\\workspace\\aiti-ai\\lib\\ext\\actions.ts");
  assert.equal(joinPath("D:\\workspace", "C:\\other\\file.ts"), "C:\\other\\file.ts");
});

test("baseName reads both separators", () => {
  assert.equal(baseName("/a/b/c.ts"), "c.ts");
  assert.equal(baseName("D:\\a\\b\\c.ts"), "c.ts");
});

test("promptMatches: empty query matches, text/name/tags are case-insensitive", () => {
  assert.equal(promptMatches("  ", "anything"), true);
  assert.equal(promptMatches("FIX", "fix the bug", "repair"), true);
  assert.equal(promptMatches("repair", "fix the bug", "repair"), true);
  assert.equal(promptMatches("deploy", "fix the bug", "repair", "deploy"), true);
  assert.equal(promptMatches("nope", "fix the bug", "repair"), false);
});

test("mergeByKey: first list wins, duplicate/empty keys dropped, order kept", () => {
  const first = [{ text: "a" }, { text: "b" }];
  const second = [{ text: "b" }, { text: "c" }, { text: "  " }, { text: "a" }];
  assert.deepEqual(mergeByKey(first, second, (item) => item.text).map((item) => item.text), ["a", "b", "c"]);
});

test("nextSelection: ArrowUp from the first row returns to the input", () => {
  assert.equal(nextSelection(0, 3, "ArrowUp"), -1);
  assert.equal(nextSelection(-1, 3, "ArrowDown"), 0);
  assert.equal(nextSelection(1, 3, "ArrowUp"), 0);
  assert.equal(nextSelection(2, 3, "ArrowDown"), 2);
});

test("nextSelection: page moves and home/end", () => {
  assert.equal(nextSelection(-1, 30, "PageDown", 10), 9);
  assert.equal(nextSelection(9, 30, "PageDown", 10), 19);
  assert.equal(nextSelection(19, 30, "PageUp", 10), 9);
  assert.equal(nextSelection(0, 30, "PageUp", 10), -1);
  assert.equal(nextSelection(12, 30, "Home"), 0);
  assert.equal(nextSelection(12, 30, "End"), 29);
  assert.equal(nextSelection(0, 0, "ArrowDown"), -1);
});
