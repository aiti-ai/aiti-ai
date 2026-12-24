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

const shiftDown = (feed, at, extra = {}) => feed({ key: "Shift", type: "keydown", ...extra }, at);
const shiftUp = (feed, at, extra = {}) => feed({ key: "Shift", type: "keyup", ...extra }, at);

test("double Shift needs two complete taps inside the window", () => {
  const feed = createDoubleShiftDetector(300);
  assert.equal(shiftDown(feed, 1000), false);
  assert.equal(shiftUp(feed, 1050), false);
  assert.equal(shiftDown(feed, 1100), false);
  assert.equal(shiftUp(feed, 1150), true, "fires on the second release");
  // The pair is consumed: a third press starts over.
  assert.equal(shiftDown(feed, 1200), false);
});

test("double Shift rejects slow, incomplete, interleaved, modified, repeated and IME events", () => {
  let feed = createDoubleShiftDetector(300);
  assert.equal(shiftDown(feed, 1000), false);
  assert.equal(shiftUp(feed, 1050), false);
  assert.equal(shiftDown(feed, 1400), false, "too slow after the first release");
  assert.equal(shiftUp(feed, 1450), false);

  // A held Shift is not a tap: the second press while the first is down resets.
  feed = createDoubleShiftDetector(300);
  assert.equal(shiftDown(feed, 1000), false);
  assert.equal(shiftDown(feed, 1050), false);
  assert.equal(shiftUp(feed, 1100), false);
  assert.equal(shiftDown(feed, 1150), false);
  assert.equal(shiftUp(feed, 1200), false);

  // A letter between the taps cancels before the second release can fire.
  feed = createDoubleShiftDetector(300);
  assert.equal(shiftDown(feed, 1000), false);
  assert.equal(shiftUp(feed, 1050), false);
  assert.equal(shiftDown(feed, 1100), false);
  assert.equal(feed({ key: "a" }, 1150), false);
  assert.equal(shiftUp(feed, 1200), false, "a letter in between resets");

  feed = createDoubleShiftDetector(300);
  assert.equal(shiftDown(feed, 1000), false);
  assert.equal(shiftUp(feed, 1050), false);
  assert.equal(shiftDown(feed, 1100, { ctrlKey: true }), false);
  assert.equal(shiftUp(feed, 1150), false);

  feed = createDoubleShiftDetector(300);
  assert.equal(shiftDown(feed, 1000), false);
  assert.equal(shiftUp(feed, 1050), false);
  assert.equal(shiftDown(feed, 1100, { repeat: true }), false);
  assert.equal(shiftUp(feed, 1150), false);

  feed = createDoubleShiftDetector(300);
  assert.equal(shiftDown(feed, 1000, { isComposing: true }), false);
  assert.equal(shiftDown(feed, 1100), false);
  assert.equal(shiftUp(feed, 1150, { keyCode: 229 }), false, "the legacy IME marker");
  assert.equal(shiftDown(feed, 1200), false);
  assert.equal(shiftUp(feed, 1250), false);
  assert.equal(feed({ key: "Process", type: "keydown" }, 1300), false);
});

test("double Shift defaults to IDEA's 300 ms window", () => {
  const feed = createDoubleShiftDetector();
  assert.equal(shiftDown(feed, 1000), false);
  assert.equal(shiftUp(feed, 1050), false);
  assert.equal(shiftDown(feed, 1340), false, "290 ms after the release is fine");
  assert.equal(shiftUp(feed, 1650), false, "but 310 ms after the second press is not");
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
