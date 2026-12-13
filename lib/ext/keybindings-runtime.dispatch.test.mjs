import assert from "node:assert/strict";
import test from "node:test";
import {
  activeKeybindings,
  CHORD_TIMEOUT_MS,
  dispatchKeyEvent,
  resetKeybindingRuntime,
  setKeybindingExtensionLoader,
  setKeybindingSources,
  setKeybindingsEnabled,
  keybindingLabel,
  keybindingDefaults,
  keybindingDefaultChords,
  keybindingRemovalFor,
} from "./keybindings-runtime.ts";
import { registerKeyAction, resetKeyActions } from "./actions.ts";
import { resetContexts, setContextValue } from "./contexts.ts";

/** A press the dispatcher reads, as the browser would hand it over. */
function press(patch = {}) {
  const event = {
    key: "",
    code: "",
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...patch,
  };
  return event;
}

let ran = [];

function action(id, extra = {}) {
  return registerKeyAction("core", {
    id,
    title: id,
    category: [],
    run: () => {
      ran.push(id);
      return true;
    },
    ...extra,
  });
}

function reset() {
  resetKeybindingRuntime();
  resetKeyActions();
  resetContexts();
  ran = [];
}

test("a matching binding runs its action and takes the key", () => {
  reset();
  action("a.hit");
  setKeybindingSources({ core: [{ command: "a.hit", key: "ctrl+m" }] });
  const event = press({ key: "m", ctrlKey: true });
  assert.equal(dispatchKeyEvent(event), true);
  assert.deepEqual(ran, ["a.hit"]);
  assert.equal(event.defaultPrevented, true);
});

test("an action that refuses leaves the key to the browser", () => {
  reset();
  registerKeyAction("core", { id: "a.no", title: "a", category: [], run: () => false });
  setKeybindingSources({ core: [{ command: "a.no", key: "ctrl+m" }] });
  const event = press({ key: "m", ctrlKey: true });
  assert.equal(dispatchKeyEvent(event), false);
  assert.equal(event.defaultPrevented, false);
});

test("modifiers must match exactly and the layout decides the letter", () => {
  reset();
  action("a.hit");
  setKeybindingSources({ core: [{ command: "a.hit", key: "ctrl+shift+m" }] });
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true })), false);
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true, shiftKey: true, altKey: true })), false);
  assert.equal(dispatchKeyEvent(press({ key: "M", ctrlKey: true, shiftKey: true })), true);
  assert.deepEqual(ran, ["a.hit"]);
});

test("a handled event, an IME composition and a repeat never reach a binding", () => {
  reset();
  action("a.hit");
  setKeybindingSources({ core: [{ command: "a.hit", key: "ctrl+m" }] });
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true, defaultPrevented: true })), false);
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true, isComposing: true })), false);
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true, keyCode: 229 })), false);
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true, repeat: true })), false);
  assert.deepEqual(ran, []);
});

test("repeat: true opts a binding into key repeat", () => {
  reset();
  action("a.hold");
  setKeybindingSources({ core: [{ command: "a.hold", key: "ctrl+m", repeat: true }] });
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true, repeat: true })), true);
  assert.deepEqual(ran, ["a.hold"]);
});

test("when clauses gate the binding, including the action's own clause", () => {
  reset();
  action("a.gated");
  registerKeyAction("core", { id: "a.actionWhen", title: "a", category: [], run: () => { ran.push("a.actionWhen"); return true; }, when: "never" });
  setKeybindingSources({
    core: [
      { command: "a.gated", key: "ctrl+m", when: "!busy" },
      { command: "a.actionWhen", key: "ctrl+n" },
    ],
  });
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true })), true, "unknown context is false, so !busy holds");
  setContextValue("busy", true);
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true })), false);
  assert.equal(dispatchKeyEvent(press({ key: "n", ctrlKey: true })), false);
  assert.deepEqual(ran, ["a.gated"]);
});

test("a user entry can swallow a chord without running anything", () => {
  reset();
  action("a.hit");
  setKeybindingSources({
    core: [{ command: "a.hit", key: "ctrl+m" }],
    user: [{ command: "", key: "ctrl+shift+m" }],
  });
  const swallowed = press({ key: "m", ctrlKey: true, shiftKey: true });
  assert.equal(dispatchKeyEvent(swallowed), true);
  assert.equal(swallowed.defaultPrevented, true);
  assert.deepEqual(ran, []);
});

test("a chord needs both strokes; the first one takes the key and waits", () => {
  reset();
  action("a.chord");
  setKeybindingSources({ core: [{ command: "a.chord", key: "ctrl+k ctrl+s" }] });
  const first = press({ key: "k", ctrlKey: true });
  assert.equal(dispatchKeyEvent(first), true);
  assert.equal(first.defaultPrevented, true);
  assert.deepEqual(ran, [], "nothing runs until the second stroke");
  assert.equal(dispatchKeyEvent(press({ key: "s", ctrlKey: true })), true);
  assert.deepEqual(ran, ["a.chord"]);
});

test("a chord that loses its second stroke is retried as a first stroke", () => {
  reset();
  action("a.chord");
  action("a.plain");
  setKeybindingSources({
    core: [
      { command: "a.chord", key: "ctrl+k ctrl+s" },
      { command: "a.plain", key: "ctrl+x" },
    ],
  });
  assert.equal(dispatchKeyEvent(press({ key: "k", ctrlKey: true })), true);
  assert.equal(dispatchKeyEvent(press({ key: "x", ctrlKey: true })), true);
  assert.deepEqual(ran, ["a.plain"]);
});

test("the chord timeout runs the plain binding on the same first stroke", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  reset();
  action("a.plain");
  action("a.chord");
  setKeybindingSources({
    core: [
      { command: "a.plain", key: "ctrl+k" },
      { command: "a.chord", key: "ctrl+k ctrl+s" },
    ],
  });
  assert.equal(dispatchKeyEvent(press({ key: "k", ctrlKey: true })), true);
  assert.deepEqual(ran, [], "the chord is the more specific intent: it waits");
  t.mock.timers.tick(CHORD_TIMEOUT_MS);
  assert.deepEqual(ran, ["a.plain"], "after the timeout the plain binding answers");
});

test("the chord timeout without a plain binding runs nothing", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  reset();
  action("a.chord");
  setKeybindingSources({ core: [{ command: "a.chord", key: "ctrl+k ctrl+s" }] });
  dispatchKeyEvent(press({ key: "k", ctrlKey: true }));
  t.mock.timers.tick(CHORD_TIMEOUT_MS);
  assert.deepEqual(ran, []);
});

test("an extension's binding materializes its owner before the action runs", async () => {
  reset();
  const loaded = [];
  setKeybindingExtensionLoader((id) => {
    loaded.push(id);
    action(`ext.${id}.go`);
  });
  try {
    setKeybindingSources({
      ext: [{ owner: "aiti-x", bindings: [{ command: "ext.aiti-x.go", key: "ctrl+g" }] }],
    });
    const event = press({ key: "g", ctrlKey: true });
    assert.equal(dispatchKeyEvent(event), true, "the key is taken at once");
    assert.deepEqual(loaded, ["aiti-x"]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(ran, ["ext.aiti-x.go"]);
  } finally {
    setKeybindingExtensionLoader(null);
  }
});

test("the cheat sheet's list is what would fire right now", () => {
  reset();
  action("a.always");
  action("a.scoped");
  setKeybindingSources({
    core: [
      { command: "a.always", key: "ctrl+m" },
      { command: "a.scoped", key: "ctrl+n", when: "composerFocus" },
    ],
  });
  assert.deepEqual(activeKeybindings().map((binding) => binding.command), ["a.always"]);
  setContextValue("composerFocus", true);
  assert.deepEqual(activeKeybindings().map((binding) => binding.command), ["a.always", "a.scoped"]);
  // A swallow entry is not a shortcut anyone can press "for" something.
  setKeybindingSources({ user: [{ command: "", key: "ctrl+j" }] });
  assert.equal(activeKeybindings().some((binding) => binding.block), false);
});

test("the tooltip label is the live chord, and nothing when there is none", () => {
  reset();
  action("a.model");
  setKeybindingSources({
    core: [{ command: "a.model", key: "ctrl+shift+m" }],
  });
  assert.equal(keybindingLabel("a.model"), "Ctrl+Shift+M");
  assert.equal(keybindingLabel("a.unknown"), undefined, "an unbound command has no hint");

  // A user binding on another chord is the one in effect.
  setKeybindingSources({ user: [{ command: "a.model", key: "mod+alt+m" }] });
  assert.equal(keybindingLabel("a.model"), "Ctrl+Alt+M");

  // A chord shows its whole sequence.
  setKeybindingSources({ core: [{ command: "a.model", key: "ctrl+k ctrl+j" }], user: [] });
  assert.equal(keybindingLabel("a.model"), "Ctrl+K Ctrl+J");

  // A `when` that does not hold now promises nothing.
  setKeybindingSources({ core: [{ command: "a.model", key: "ctrl+shift+m", when: "composerFocus" }] });
  assert.equal(keybindingLabel("a.model"), undefined);
  setContextValue("composerFocus", true);
  assert.equal(keybindingLabel("a.model"), "Ctrl+Shift+M");

  // Disabled: the user layer removes it, so the hint disappears with the key.
  setKeybindingSources({ user: [{ command: "a.model", enabled: false }] });
  assert.equal(keybindingLabel("a.model"), undefined);

  // A swallow entry is not a hint either.
  setKeybindingSources({ core: [], user: [{ command: "", key: "ctrl+j" }] });
  assert.equal(keybindingLabel(""), undefined);
});

test("the shipped chords of a command ignore the user layer", () => {
  reset();
  action("a.model");
  setKeybindingSources({
    core: [{ command: "a.model", key: "ctrl+shift+m" }],
    ext: [{ owner: "aiti-hotkeys", bindings: [{ command: "a.model", key: "ctrl+shift+m" }] }],
    user: [{ command: "a.model", key: "mod+alt+m" }],
  });
  assert.deepEqual(keybindingDefaults("a.model"), ["ctrl+shift+m"], "the duplicate default collapses, the user chord is not a default");
  assert.deepEqual(keybindingDefaults("a.unknown"), []);
});

test("moving an action writes a removal that cancels the old chord on every platform", () => {
  reset();
  action("a.model");
  setKeybindingSources({ ext: [{ owner: "aiti-hotkeys", bindings: [{ command: "a.model", key: "mod+shift+m" }] }] });
  const removal = keybindingRemovalFor("a.model", "mod+alt+m");
  assert.deepEqual(removal, {
    mac: "shift+meta+m",
    win: "ctrl+shift+m",
    linux: "ctrl+shift+m",
  }, "the same declaration resolves per platform, so the removal covers all three");

  // Picking the shipped chord back leaves nothing to remove.
  assert.equal(keybindingRemovalFor("a.model", "mod+shift+m"), null);
  // Any other chord moves the action, so the shipped one is cancelled.
  assert.deepEqual(keybindingRemovalFor("a.model", "ctrl+j"), {
    mac: "shift+meta+m", win: "ctrl+shift+m", linux: "ctrl+shift+m",
  });
  // An unparsable spec is the caller's problem, not a removal.
  assert.equal(keybindingRemovalFor("a.model", "hyper+m"), null);
});

test("the default chords list every platform for each binding", () => {
  reset();
  action("a.model");
  setKeybindingSources({
    core: [{ command: "a.model", key: "mod+shift+m" }],
    user: [{ command: "a.model", key: "mod+alt+m" }],
  });
  assert.deepEqual(keybindingDefaultChords("a.model"), [
    { mac: "shift+meta+m", win: "ctrl+shift+m", linux: "ctrl+shift+m" },
  ], "the user layer is not a default");
});

test("the master switch silences the whole registry", () => {
  reset();
  action("a.hit");
  setKeybindingSources({ core: [{ command: "a.hit", key: "ctrl+m" }] });
  setKeybindingsEnabled(false);
  try {
    const event = press({ key: "m", ctrlKey: true });
    assert.equal(dispatchKeyEvent(event), false);
    assert.equal(event.defaultPrevented, false);
    assert.deepEqual(ran, []);
  } finally {
    setKeybindingsEnabled(true);
  }
});

test("a binding of another extension's private action never runs", () => {
  reset();
  registerKeyAction("aiti-a", { id: "ext.aiti-a.private", title: "a", category: [], run: () => { ran.push("private"); return true; } });
  setKeybindingSources({
    ext: [{ owner: "aiti-b", bindings: [{ command: "ext.aiti-a.private", key: "ctrl+m" }] }],
  });
  assert.equal(dispatchKeyEvent(press({ key: "m", ctrlKey: true })), false);
  assert.deepEqual(ran, []);
});