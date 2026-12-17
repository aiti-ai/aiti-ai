import assert from "node:assert/strict";
import test from "node:test";
import { PRESET_ACTIONS, presetBindings } from "./keymap-presets.ts";

test("both is the shipped state: an empty document", () => {
  assert.deepEqual(presetBindings("both"), []);
});

test("a style keeps its own chord for every differing action", () => {
  const vscode = presetBindings("vscode");
  const idea = presetBindings("idea");
  assert.equal(vscode.length, PRESET_ACTIONS.length);
  assert.equal(idea.length, PRESET_ACTIONS.length);
  assert.deepEqual(vscode.find((entry) => entry.command === "core.sidebar.toggle"), {
    command: "core.sidebar.toggle", key: "mod+b",
  });
  assert.deepEqual(idea.find((entry) => entry.command === "core.sidebar.toggle"), {
    command: "core.sidebar.toggle", key: "alt+1",
  });
  // No duplicate commands: one removal+addition pair per action at apply time.
  assert.equal(new Set(vscode.map((entry) => entry.command)).size, vscode.length);
  assert.equal(new Set(idea.map((entry) => entry.command)).size, idea.length);
});

test("the two styles never share an action's chord by accident", () => {
  const vscode = new Map(presetBindings("vscode").map((entry) => [entry.command, entry.key]));
  for (const entry of presetBindings("idea")) {
    assert.notEqual(vscode.get(entry.command), entry.key, entry.command);
  }
});
