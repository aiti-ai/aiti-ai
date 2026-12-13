import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./ansi.ts");
}

test("strips ANSI escape sequences", async () => {
  const { stripAnsi } = await loadSubject();

  assert.equal(stripAnsi("\x1b[31mred\x1b[0m plain"), "red plain");
  assert.equal(stripAnsi("answer\x1b_pi:c\x07"), "answer");
});

test("normalizes boxed custom panel lines while preserving ANSI codes", async () => {
  const { normalizeCustomPanelLines, stripAnsi } = await loadSubject();
  const lines = [
    "┌──────┐",
    "│ \x1b[32mOK\x1b[0m   │",
    "└──────┘",
  ];

  const normalized = normalizeCustomPanelLines(lines);

  assert.equal(normalized.length, 1);
  assert.equal(stripAnsi(normalized[0]), "OK");
  assert.match(normalized[0], /\x1b\[32m/);
});

test("removes pi-tui cursor markers from custom panel output", async () => {
  const { normalizeCustomPanelLines } = await loadSubject();

  assert.deepEqual(normalizeCustomPanelLines(["> value\x1b_pi:c\x07"]), ["> value"]);
  assert.deepEqual(
    normalizeCustomPanelLines(["> \x1b_pi:c\x07\x1b_pi:fc\x07中\x1b_pi:/fc\x07"]),
    ["> 中"],
  );
  assert.deepEqual(
    normalizeCustomPanelLines(["> \x1b_pi:c\x07\x1b_pi:fc\x07 \x1b_pi:/fc\x07"]),
    [">"],
  );
});

test("strips pi-tui fake cursor markers alongside cursor position markers", async () => {
  const { stripAnsi, normalizeCustomPanelLines } = await loadSubject();

  assert.equal(stripAnsi("answer\x1b_pi:fc\x07中\x1b_pi:/fc\x07"), "answer中");
  assert.equal(stripAnsi("input\x1b_pi:c\x07\x1b_pi:fc\x07 \x1b_pi:/fc\x07"), "input ");

  const lines = [
    "┌────────────────────────────┐",
    "│ > \x1b_pi:c\x07\x1b_pi:fc\x07中\x1b_pi:/fc\x07                    │",
    "└────────────────────────────┘",
  ];
  assert.deepEqual(normalizeCustomPanelLines(lines), ["> 中"]);
});

test("keeps a component's own box art (a grid is not a frame)", async () => {
  const { normalizeCustomPanelLines, stripAnsi } = await loadSubject();
  const cell = (mark) => ` ${mark || " "} `;
  const row = (a, b, c) => `  ${cell(a)}│${cell(b)}│${cell(c)}`;
  const sep = "  ───┼───┼───";
  const lines = ["Tic-Tac-Toe", "", row("", "", ""), sep, row("O", "", ""), sep, row("", "X", ""), "", "X to play."];

  const out = normalizeCustomPanelLines(lines).map(stripAnsi);

  // Both column separators of every row survive: the old per-line "right border" strip
  // ate the middle `│` whenever the last cell was empty, which is what made the board
  // render ragged in the page while the terminal looked fine.
  assert.deepEqual(out, [
    "Tic-Tac-Toe",
    "",
    "     │   │",
    "  ───┼───┼───",
    "   O │   │",
    "  ───┼───┼───",
    "     │ X │",
    "",
    "X to play.",
  ]);
});

test("still strips a real frame that wraps a grid", async () => {
  const { normalizeCustomPanelLines, stripAnsi } = await loadSubject();
  const lines = [
    "┌─────────────┐",
    "│             │",
    "│  O │   │    │",
    "│ ───┼───┼─── │",
    "│    │ X │    │",
    "│             │",
    "└─────────────┘",
  ];
  const out = normalizeCustomPanelLines(lines).map(stripAnsi);
  assert.deepEqual(out, [" O │   │", "───┼───┼───", "   │ X │"]);
});

test("a painted cell at the end of a row keeps its spaces (and so its highlight)", async () => {
  const { normalizeCustomPanelLines, stripAnsi } = await loadSubject();
  const bg = (text) => `\x1b[48;5;24m\x1b[38;5;231m${text}\x1b[0m`;
  // The cursor in the last column: the cell is the last thing on the line, and its three
  // spaces are the only pixels the background has to paint. Trimming them left an empty
  // span, which is why the highlight vanished exactly there.
  const [out] = normalizeCustomPanelLines([`     │   │${bg("   ")}`]);
  assert.equal(stripAnsi(out), "     │   │   ");
  assert.match(out, /\x1b\[48;5;24m\x1b\[38;5;231m   \x1b\[0m$/);

  // Padding outside any styling is still padding.
  assert.equal(stripAnsi(normalizeCustomPanelLines(["value   "])[0]), "value");
});
