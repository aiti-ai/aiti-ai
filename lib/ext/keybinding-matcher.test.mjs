import assert from "node:assert/strict";
import test from "node:test";
import { parseKeySpec, resolveStroke } from "./keybindings.ts";
import {
  codeForKey,
  describeChord,
  describeEvent,
  matchChord,
  shouldIgnoreKeyEvent,
  strokeMatches,
} from "./keybinding-matcher.ts";

function strokeOf(spec) {
  const parsed = parseKeySpec(spec);
  assert.ok(!("error" in parsed), parsed.error);
  return parsed.chord.strokes[0];
}

function event(patch = {}) {
  return {
    key: "",
    code: "",
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...patch,
  };
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

test("composition, an IME's 229 and an already-handled event are ignored", () => {
  assert.equal(shouldIgnoreKeyEvent(event({ key: "m", isComposing: true })), true);
  assert.equal(shouldIgnoreKeyEvent(event({ key: "m", keyCode: 229 })), true);
  assert.equal(shouldIgnoreKeyEvent(event({ key: "m", defaultPrevented: true })), true);
  assert.equal(shouldIgnoreKeyEvent(event({ key: "m" })), false);
});

// ---------------------------------------------------------------------------
// Strokes
// ---------------------------------------------------------------------------

test("modifiers must match exactly", () => {
  const stroke = strokeOf("ctrl+shift+m");
  assert.equal(strokeMatches(stroke, event({ key: "m", ctrlKey: true, shiftKey: true }), "win"), true);
  assert.equal(strokeMatches(stroke, event({ key: "m", ctrlKey: true }), "win"), false);
  assert.equal(strokeMatches(stroke, event({ key: "m", ctrlKey: true, shiftKey: true, altKey: true }), "win"), false);
});

test("the logical key follows the layout", () => {
  const stroke = strokeOf("ctrl+m");
  assert.equal(strokeMatches(stroke, event({ key: "m", ctrlKey: true }), "linux"), true);
  assert.equal(strokeMatches(stroke, event({ key: "M", ctrlKey: true }), "linux"), true);
  assert.equal(strokeMatches(stroke, event({ key: "n", ctrlKey: true }), "linux"), false);
});

test("macOS: Option turning the letter into a character still matches by physical key", () => {
  const stroke = resolveStroke(strokeOf("ctrl+alt+m"), "mac");
  const optionM = event({ key: "µ", code: "KeyM", ctrlKey: true, altKey: true });
  assert.equal(strokeMatches(stroke, optionM, "mac"), true);

  // A dead key (Option+N in the U.S. layout) reports `key: "Dead"`.
  const deadN = event({ key: "Dead", code: "KeyN", ctrlKey: true, altKey: true });
  assert.equal(strokeMatches(strokeOf("ctrl+alt+n"), deadN, "mac"), true);
});

test("Windows/Linux: AltGr (Ctrl+Alt) typing a character never matches", () => {
  // German AltGr+M is µ; Polish AltGr+N is ń. Those are the user's text.
  const altGrM = event({ key: "µ", code: "KeyM", ctrlKey: true, altKey: true });
  assert.equal(strokeMatches(strokeOf("ctrl+alt+m"), altGrM, "win"), false);
  assert.equal(strokeMatches(strokeOf("ctrl+alt+m"), altGrM, "linux"), false);
  // The Windows key is meta, not mod.
  assert.equal(strokeMatches(strokeOf("mod+m"), event({ key: "m", ctrlKey: true }), "win"), true);
  assert.equal(strokeMatches(strokeOf("mod+m"), event({ key: "m", metaKey: true }), "win"), false);
});

test("a scan-code stroke matches the physical key on every platform", () => {
  const stroke = strokeOf("ctrl+[KeyM]");
  // Russian layout: the same physical key reports `ь`.
  assert.equal(strokeMatches(stroke, event({ key: "ь", code: "KeyM", ctrlKey: true }), "linux"), true);
  assert.equal(strokeMatches(stroke, event({ key: "m", code: "KeyN", ctrlKey: true }), "linux"), false);
});

test("named keys match by name", () => {
  assert.equal(strokeMatches(strokeOf("escape"), event({ key: "Escape", code: "Escape" }), "linux"), true);
  assert.equal(strokeMatches(strokeOf("escape"), event({ key: "Esc", code: "Escape" }), "linux"), false);
});

test("codeForKey covers the layout-sensitive shapes only", () => {
  assert.equal(codeForKey("m"), "KeyM");
  assert.equal(codeForKey("5"), "Digit5");
  assert.equal(codeForKey("enter"), null);
});

// ---------------------------------------------------------------------------
// Chords
// ---------------------------------------------------------------------------

function binding(command, spec, when) {
  const parsed = parseKeySpec(spec);
  assert.ok(!("error" in parsed), parsed.error);
  return { command, chord: parsed.chord, when, repeat: false, owner: "core", source: "core", signature: spec };
}

test("matchChord separates complete bindings from prefixes", () => {
  const bindings = [binding("a", "ctrl+k"), binding("b", "ctrl+k ctrl+s")];
  const first = matchChord(bindings, 0, event({ key: "k", ctrlKey: true }), "win");
  assert.deepEqual(first.complete.map((entry) => entry.command), ["a"]);
  assert.deepEqual(first.prefix.map((entry) => entry.command), ["b"]);

  const second = matchChord(first.prefix, 1, event({ key: "s", ctrlKey: true }), "win");
  assert.deepEqual(second.complete.map((entry) => entry.command), ["b"]);
  assert.deepEqual(second.prefix, []);
});

test("a stroke that continues nothing returns nothing", () => {
  const bindings = [binding("b", "ctrl+k ctrl+s")];
  const match = matchChord(bindings, 1, event({ key: "x", ctrlKey: true }), "win");
  assert.deepEqual(match.complete, []);
  assert.deepEqual(match.prefix, []);
});

test("matchChord walks the list backwards so the last binding wins", () => {
  const bindings = [binding("low", "ctrl+m"), binding("high", "ctrl+m")];
  const match = matchChord(bindings, 0, event({ key: "m", ctrlKey: true }), "win");
  assert.deepEqual(match.complete.map((entry) => entry.command), ["high", "low"]);
});

test("debug helpers describe what was pressed", () => {
  assert.equal(describeChord(parseKeySpec("mod+shift+m").chord), "shift+m");
  assert.equal(describeEvent(event({ key: "µ", code: "KeyM", ctrlKey: true, altKey: true }), "mac"), "mac ctrl+alt+µ/KeyM");
});