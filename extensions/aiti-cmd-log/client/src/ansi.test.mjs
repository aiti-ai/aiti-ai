/**
 * aiti-cmd-log · ANSI run parser.
 *
 * Run: node --experimental-strip-types --test client/src/ansi.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { ansiRuns, ansiRunStyle, ansiColorCss, incompleteEscapeTail, stripAnsi } = await import("./ansi.ts");

const text = (runs) => runs.map((r) => r.text).join("");

test("plain text is one unstyled run", () => {
  assert.deepEqual(ansiRuns("hello"), [{ text: "hello", style: null }]);
  assert.deepEqual(ansiRuns(""), []);
});

test("SGR colors become semantic styles and reset back to default", () => {
  const runs = ansiRuns("a\x1b[31mb\x1b[0mc");
  assert.equal(text(runs), "abc");
  assert.equal(runs[0].style, null);
  assert.equal(runs[1].style.fg.index, 1);
  assert.equal(runs[2].style, null);
});

test("256-color and truecolor keep their exact values", () => {
  const [ext] = ansiRuns("\x1b[38;5;196mX");
  assert.deepEqual(ext.style.fg, { index: 196 });
  const [rgb] = ansiRuns("\x1b[38;2;1;2;3mX");
  assert.deepEqual(rgb.style.fg, { r: 1, g: 2, b: 3 });
  // colon form
  const [colon] = ansiRuns("\x1b[38:2::10:20:30mX");
  assert.deepEqual(colon.style.fg, { r: 10, g: 20, b: 30 });
});

test("base colors map to theme variables; bold brightens the basic eight", () => {
  assert.equal(ansiColorCss({ index: 1 }), "var(--cmdlog-ansi-red)");
  assert.equal(ansiColorCss({ index: 1 }, true), "var(--cmdlog-ansi-bright-red)");
  assert.equal(ansiColorCss({ index: 9 }), "var(--cmdlog-ansi-bright-red)");
  assert.equal(ansiColorCss({ index: 196 }), "rgb(255, 0, 0)");
  assert.equal(ansiColorCss({ index: 232 }), "rgb(8, 8, 8)");
});

test("carriage return overwrites the line like a terminal", () => {
  assert.equal(text(ansiRuns("10%\r20%\r100%\n")), "100%\n");
  assert.equal(text(ansiRuns("abcdef\rXY\n")), "XYcdef\n");
});

test("backspace moves the cursor back before writing", () => {
  assert.equal(text(ansiRuns("abc\b\bX")), "aXc");
});

test("erase-in-line truncates", () => {
  assert.equal(text(ansiRuns("abcdef\rXY\x1b[K")), "XY");
  assert.equal(text(ansiRuns("abcdef\x1b[2K")), "");
});

test("newline count is always preserved (row mapping depends on it)", () => {
  const input = "a\rb\nc\x1b[2K\nd";
  const out = text(ansiRuns(input));
  assert.equal((out.match(/\n/g) || []).length, (input.match(/\n/g) || []).length);
});

test("non-SGR CSI and OSC sequences are dropped, not printed", () => {
  assert.equal(text(ansiRuns("\x1b[2J\x1b[Hclean")), "clean");
  assert.equal(text(ansiRuns("\x1b]0;title\x07after")), "after");
  assert.equal(text(ansiRuns("\x1b]8;;https://x\x1b\\link\x1b]8;;\x1b\\")), "link");
});

test("an escape cut by the window end is dropped and reported as the tail", () => {
  const cut = "abc\x1b[38;5";
  assert.equal(text(ansiRuns(cut)), "abc");
  assert.equal(incompleteEscapeTail(cut), "\x1b[38;5");
  assert.equal(incompleteEscapeTail("abc"), "");
  // the next window completes it: carried prefix + text renders the color
  const runs = ansiRuns(incompleteEscapeTail(cut) + ";196mred");
  assert.equal(text(runs), "red");
  assert.deepEqual(runs[0].style.fg, { index: 196 });
});

test("run styles resolve to CSS, including inverse", () => {
  const [red] = ansiRuns("\x1b[31mX");
  assert.deepEqual(ansiRunStyle(red.style), { color: "var(--cmdlog-ansi-red)" });
  const [inv] = ansiRuns("\x1b[7mX");
  assert.deepEqual(ansiRunStyle(inv.style), {
    color: "var(--cmdlog-ansi-bg)",
    background: "var(--cmdlog-ansi-fg)",
  });
});

test("stripAnsi keeps text and newlines for the oversized fallback", () => {
  assert.equal(stripAnsi("\x1b[31mred\x1b[0m\nnext"), "red\nnext");
  assert.equal(stripAnsi("a\rb"), "ab");
});
