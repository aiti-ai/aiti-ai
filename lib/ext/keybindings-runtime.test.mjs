import assert from "node:assert/strict";
import test from "node:test";
import {
  getKeybindingSnapshot,
  previewChord,
  registerRuntimeKeybinding,
  resetKeybindingRuntime,
  setKeybindingSources,
  setKeybindingsEnabled,
  subscribeKeybindings,
} from "./keybindings-runtime.ts";

test("sources resolve into the snapshot the manager reads", (t) => {
  resetKeybindingRuntime();
  t.after(() => resetKeybindingRuntime());
  setKeybindingSources({
    core: [{ command: "core.session.new", key: "ctrl+alt+n" }],
    ext: [{ owner: "aiti-hotkeys", bindings: [{ command: "composer.openModelSelector", key: "mod+shift+m" }] }],
  });
  const snapshot = getKeybindingSnapshot();
  assert.deepEqual(snapshot.bindings.map((binding) => binding.command), [
    "core.session.new",
    "composer.openModelSelector",
  ]);
  assert.equal(snapshot.bindings[1].owner, "aiti-hotkeys");
  assert.equal(snapshot.resolution.errors.length, 0);
});

test("a runtime registration adds and removes its binding", (t) => {
  resetKeybindingRuntime();
  t.after(() => resetKeybindingRuntime());
  const dispose = registerRuntimeKeybinding("aiti-x", { command: "ext.aiti-x.reveal", key: "shift+f2" });
  assert.equal(getKeybindingSnapshot().bindings.length, 1);
  dispose();
  assert.equal(getKeybindingSnapshot().bindings.length, 0);
});

test("user overrides land in the snapshot with their source", (t) => {
  resetKeybindingRuntime();
  t.after(() => resetKeybindingRuntime());
  setKeybindingSources({
    core: [{ command: "core.session.new", key: "ctrl+alt+n" }],
    user: [{ command: "core.session.new", key: "mod+shift+n" }],
  });
  const snapshot = getKeybindingSnapshot();
  assert.equal(snapshot.bindings.length, 2);
  assert.equal(snapshot.bindings.at(-1).source, "user");
  assert.equal(snapshot.bindings.at(-1).signature, "ctrl+shift+n");
});

test("the master switch is reflected in the snapshot and notifies", (t) => {
  resetKeybindingRuntime();
  t.after(() => resetKeybindingRuntime());
  let calls = 0;
  const off = subscribeKeybindings(() => { calls += 1; });
  setKeybindingsEnabled(false);
  assert.equal(getKeybindingSnapshot().enabled, false);
  setKeybindingsEnabled(false);
  assert.equal(calls, 1, "setting the same value does not notify");
  setKeybindingsEnabled(true);
  off();
  assert.equal(calls, 2);
});

test("previewChord resolves a spec for the platform", (t) => {
  resetKeybindingRuntime();
  t.after(() => resetKeybindingRuntime());
  assert.equal(previewChord("mod+shift+m", "mac"), "shift+meta+m");
  assert.equal(previewChord("mod+shift+m", "win"), "ctrl+shift+m");
  assert.equal(previewChord("hyper+m", "win"), null);
});