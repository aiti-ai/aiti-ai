import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  applyTerminalModifiers,
  NO_TERMINAL_MODIFIERS,
  terminalExtraKeyCells,
  terminalExtraKeySequence,
} = await jiti.import("./terminal-extra-keys.ts");

const ctrl = { ctrl: true, alt: false };
const alt = { ctrl: false, alt: true };
const both = { ctrl: true, alt: true };

test("cursor keys follow xterm's normal and application cursor modes", () => {
  assert.equal(terminalExtraKeySequence("ArrowUp", NO_TERMINAL_MODIFIERS, false), "\x1b[A");
  assert.equal(terminalExtraKeySequence("ArrowLeft", NO_TERMINAL_MODIFIERS, false), "\x1b[D");
  assert.equal(terminalExtraKeySequence("Home", NO_TERMINAL_MODIFIERS, false), "\x1b[H");
  assert.equal(terminalExtraKeySequence("ArrowDown", NO_TERMINAL_MODIFIERS, true), "\x1bOB");
  assert.equal(terminalExtraKeySequence("End", NO_TERMINAL_MODIFIERS, true), "\x1bOF");
});

test("modified cursor and page keys carry xterm's modifier parameter", () => {
  assert.equal(terminalExtraKeySequence("ArrowRight", ctrl, true), "\x1b[1;5C");
  assert.equal(terminalExtraKeySequence("ArrowUp", alt, false), "\x1b[1;3A");
  assert.equal(terminalExtraKeySequence("Home", both, false), "\x1b[1;7H");
  assert.equal(terminalExtraKeySequence("PageUp", NO_TERMINAL_MODIFIERS, false), "\x1b[5~");
  assert.equal(terminalExtraKeySequence("PageDown", ctrl, false), "\x1b[6;5~");
});

test("Escape, Tab and the character keys take ALT as an ESC prefix", () => {
  assert.equal(terminalExtraKeySequence("Escape", NO_TERMINAL_MODIFIERS, false), "\x1b");
  assert.equal(terminalExtraKeySequence("Escape", alt, false), "\x1b\x1b");
  assert.equal(terminalExtraKeySequence("Tab", NO_TERMINAL_MODIFIERS, false), "\t");
  assert.equal(terminalExtraKeySequence("Tab", alt, false), "\x1b\t");
  assert.equal(terminalExtraKeySequence("/", NO_TERMINAL_MODIFIERS, false), "/");
  assert.equal(terminalExtraKeySequence("-", alt, false), "\x1b-");
  assert.equal(terminalExtraKeySequence("/", ctrl, false), "\x1f");
  assert.equal(terminalExtraKeySequence("Enter", NO_TERMINAL_MODIFIERS, false), "\r");
  assert.equal(terminalExtraKeySequence("Enter", alt, false), "\x1b\r");
});

test("the backspace, delete, insert, space and enter keys send the bytes a terminal sends", () => {
  assert.equal(terminalExtraKeySequence("Backspace", NO_TERMINAL_MODIFIERS, false), "\x7f");
  assert.equal(terminalExtraKeySequence("Delete", NO_TERMINAL_MODIFIERS, false), "\x1b[3~");
  assert.equal(terminalExtraKeySequence("Insert", NO_TERMINAL_MODIFIERS, false), "\x1b[2~");
  assert.equal(terminalExtraKeySequence("Space", NO_TERMINAL_MODIFIERS, false), " ");
  assert.equal(terminalExtraKeySequence("Enter", NO_TERMINAL_MODIFIERS, false), "\r");
  assert.equal(terminalExtraKeySequence("Enter", alt, false), "\x1b\r");
  assert.equal(terminalExtraKeySequence("Backspace", alt, false), "\x1b\x7f");
  assert.equal(terminalExtraKeySequence("Space", ctrl, false), "\x00");
  assert.equal(terminalExtraKeySequence("Delete", ctrl, false), "\x1b[3;5~");
});

test("a one-shot modifier changes one typed character only", () => {
  assert.equal(applyTerminalModifiers("c", ctrl), "\x03");
  assert.equal(applyTerminalModifiers("C", ctrl), "\x03");
  assert.equal(applyTerminalModifiers("[", ctrl), "\x1b");
  assert.equal(applyTerminalModifiers(" ", ctrl), "\x00");
  assert.equal(applyTerminalModifiers("x", alt), "\x1bx");
  assert.equal(applyTerminalModifiers("x", both), "\x1b\x18");
  assert.equal(applyTerminalModifiers("ab", ctrl), "ab");
  assert.equal(applyTerminalModifiers("é", alt), "\x1bé");
  assert.equal(applyTerminalModifiers("c", NO_TERMINAL_MODIFIERS), "c");
});

test("the pad's cells fill the grid row by row, Enter closing the last one", () => {
  const rows = [
    ["Escape", "Backspace", "Delete", "Home", "ArrowUp", "End", "PageUp"],
    ["Tab", "ctrl", "alt", "ArrowLeft", "ArrowDown", "ArrowRight", "PageDown"],
  ];
  // The keys a TUI is driven with lead the first row; `/` and `-` moved down to make room.
  assert.deepEqual(terminalExtraKeyCells(false), [...rows.flat(), "/", "-", "Space", "Insert", "Enter"]);
  // PASTE is the last row's cell right before Enter, and only a terminal has one.
  assert.deepEqual(terminalExtraKeyCells(true), [...rows.flat(), "/", "-", "Space", "Insert", "paste", "Enter"]);
  // Enter fills what is left of the row (styles: `.is-enter`, span 3 / span 2 with PASTE).
  for (const withPaste of [false, true]) {
    const lastRow = terminalExtraKeyCells(withPaste).slice(rows.flat().length);
    assert.equal(lastRow.at(-1), "Enter");
    assert.ok(lastRow.length < 7, `lastRow=${lastRow.length}`);
  }
});
