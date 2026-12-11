import assert from "node:assert/strict";
import test from "node:test";
import {
  ariaKeyShortcut,
  chordSignature,
  collectWhenIdentifiers,
  evaluateWhen,
  findConflicts,
  formatChord,
  parseKeySpec,
  parseWhen,
  resolveKeybindings,
  resolveStroke,
} from "./keybindings.ts";

function parsed(spec) {
  const result = parseKeySpec(spec);
  assert.ok(!("error" in result), `expected "${spec}" to parse: ${result.error ?? ""}`);
  return result.chord;
}

function stroke(spec) {
  return parsed(spec).strokes[0];
}

// ---------------------------------------------------------------------------
// Grammar
// ---------------------------------------------------------------------------

test("mod resolves to Cmd on macOS and Ctrl elsewhere", () => {
  const chord = parsed("mod+shift+m");
  assert.deepEqual(resolveStroke(chord.strokes[0], "mac"), {
    ctrl: false, alt: false, shift: true, meta: true, mod: false, key: "m",
  });
  for (const platform of ["win", "linux"]) {
    assert.deepEqual(resolveStroke(chord.strokes[0], platform), {
      ctrl: true, alt: false, shift: true, meta: false, mod: false, key: "m",
    });
  }
});

test("modifier aliases are accepted and normalized", () => {
  assert.equal(chordSignature(parsed("cmd+shift+m"), "mac"), "shift+meta+m");
  assert.equal(chordSignature(parsed("Control+Alt+M"), "win"), "ctrl+alt+m");
  assert.equal(chordSignature(parsed("option+esc"), "mac"), "alt+escape");
  assert.equal(chordSignature(parsed("mod++"), "win"), "ctrl++");
});

test("scan codes name a physical key", () => {
  assert.equal(chordSignature(parsed("[KeyM]"), "linux"), "[KeyM]");
  assert.equal(chordSignature(parsed("ctrl+[Slash]"), "win"), "ctrl+[Slash]");
});

test("a chord is one or two strokes", () => {
  assert.equal(parsed("ctrl+k ctrl+s").strokes.length, 2);
  assert.equal(chordSignature(parsed("ctrl+k ctrl+s"), "win"), "ctrl+k ctrl+s");
  const tooLong = parseKeySpec("ctrl+k ctrl+s ctrl+x");
  assert.ok("error" in tooLong);
});

test("invalid specs are errors, never throws", () => {
  assert.ok("error" in parseKeySpec(""));
  assert.ok("error" in parseKeySpec("ctrl+nosuchkey"));
  assert.ok("error" in parseKeySpec("hyper+m"));
  assert.ok("error" in parseKeySpec("ctrl+shift"));
});

test("formatting follows the platform", () => {
  // macOS modifier order follows Apple's HIG (Control, Option, Shift, Command),
  // so Command sits next to the key: ⇧⌘M.
  assert.equal(formatChord(parsed("mod+shift+m"), "mac"), "⇧⌘M");
  assert.equal(formatChord(parsed("mod+shift+m"), "win"), "Ctrl+Shift+M");
  assert.equal(formatChord(parsed("ctrl+k ctrl+s"), "linux"), "Ctrl+K Ctrl+S");
});

test("aria-keyshortcuts names follow the W3C spelling", () => {
  // Signatures are display formatted per platform: "Ctrl+Shift+M" here and
  // "⇧⌘M" on macOS. ARIA wants the modifier names spelled out, and key names in
  // their KeyboardEvent.key form.
  assert.equal(ariaKeyShortcut("Ctrl+Shift+M"), "Control+Shift+M");
  assert.equal(ariaKeyShortcut("⇧⌘M"), "Shift+Meta+M");
  assert.equal(ariaKeyShortcut("Ctrl+K Ctrl+S"), "Control+K", "a chord announces its first stroke");
  assert.equal(ariaKeyShortcut("Ctrl+↑"), "Control+ArrowUp");
  assert.equal(ariaKeyShortcut("Ctrl+Esc"), "Control+Escape");
  assert.equal(ariaKeyShortcut(""), "");
});

// ---------------------------------------------------------------------------
// `when` clauses
// ---------------------------------------------------------------------------

function evaluates(source, contexts) {
  const parsedWhen = parseWhen(source);
  assert.ok(!("error" in parsedWhen), `expected "${source}" to parse`);
  return evaluateWhen(parsedWhen.expression, (key) => contexts[key]);
}

test("boolean operators and parentheses", () => {
  assert.equal(evaluates("a && b", { a: true, b: true }), true);
  assert.equal(evaluates("a && b", { a: true, b: false }), false);
  assert.equal(evaluates("a || b", { a: false, b: true }), true);
  assert.equal(evaluates("!a", { a: false }), true);
  assert.equal(evaluates("(a || b) && c", { a: false, b: true, c: true }), true);
  assert.equal(evaluates("a && (b || c)", { a: true, b: false, c: false }), false);
});

test("an unknown identifier is false in a boolean position (fail closed)", () => {
  assert.equal(evaluates("typoContext", {}), false);
  assert.equal(evaluates("!typoContext", {}), true);
});

test("comparisons: platform == mac works without declaring `mac` as a context", () => {
  assert.equal(evaluates("platform == mac", { platform: "mac" }), true);
  assert.equal(evaluates("platform == mac", { platform: "win" }), false);
  assert.equal(evaluates("platform != mac", { platform: "linux" }), true);
});

test("comparisons: numbers, strings and unknown operands", () => {
  assert.equal(evaluates("dialogOpen > 0", { dialogOpen: 2 }), true);
  assert.equal(evaluates("dialogOpen > 0", { dialogOpen: 0 }), false);
  assert.equal(evaluates("dialogOpen <= 1", { dialogOpen: 1 }), true);
  assert.equal(evaluates("mode == plan", { mode: "plan" }), true);
  assert.equal(evaluates("platform == mac", { platform: "mac" }), true);
  assert.equal(evaluates("typo == mac", { platform: "mac" }), false, "an unknown operand compares as its own name");
  assert.equal(evaluates("value > 3", { value: "abc" }), false, "non-numeric comparison is false, not NaN");
});

test("collectWhenIdentifiers lists what a clause reads", () => {
  assert.deepEqual([...collectWhenIdentifiers(parseWhen("a && (b || platform == mac)").expression)].sort(),
    ["a", "b", "mac", "platform"]);
});

test("a malformed when clause reports where it broke", () => {
  assert.ok("error" in parseWhen("a &&"));
  assert.ok("error" in parseWhen("(a"));
  assert.ok("error" in parseWhen("a =="));
});

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

const core = [{ command: "core.agent.stop", key: "escape" }];
const ext = [{ owner: "aiti-hotkeys", bindings: [{ command: "composer.openModelSelector", key: "mod+shift+m" }] }];

test("layers stack: core, extension, runtime, user — last wins", () => {
  const sources = {
    core,
    ext,
    runtime: [{ owner: "x", bindings: [{ command: "composer.other", key: "mod+shift+m" }] }],
    user: [{ command: "composer.openModelSelector", key: "mod+alt+m" }],
  };
  const { bindings } = resolveKeybindings("win", sources);
  const commands = bindings.map((binding) => binding.command);
  // Core first, then the extension's key, then the runtime one, then the user's
  // (a second chord for the same action, which is why both stay).
  assert.deepEqual(commands, ["core.agent.stop", "composer.openModelSelector", "composer.other", "composer.openModelSelector"]);
  // The user entry came last and carries the new chord.
  assert.equal(bindings.at(-1).signature, "ctrl+alt+m");
  assert.equal(bindings.at(-1).source, "user");
});

test("a platform field overrides key", () => {
  const sources = { ext: [{ owner: "e", bindings: [{ command: "composer.openModelSelector", key: "ctrl+shift+m", mac: "mod+shift+m" }] }] };
  assert.equal(resolveKeybindings("mac", sources).bindings[0].signature, "shift+meta+m");
  assert.equal(resolveKeybindings("win", sources).bindings[0].signature, "ctrl+shift+m");
});

test("a user entry replaces the same command on the same chord only", () => {
  const sources = {
    core: [{ command: "core.session.new", key: "ctrl+alt+n" }],
    user: [{ command: "core.session.new", key: "ctrl+alt+n", enabled: true }],
  };
  const { bindings, conflicts } = resolveKeybindings("win", sources);
  assert.equal(bindings.filter((binding) => binding.command === "core.session.new").length, 1);
  assert.equal(bindings[0].source, "user");
  assert.deepEqual(conflicts, []);
});

test("a second chord for the same command is added, not replaced", () => {
  const sources = {
    core: [{ command: "core.session.new", key: "ctrl+alt+n" }],
    user: [{ command: "core.session.new", key: "mod+shift+n" }],
  };
  const { bindings } = resolveKeybindings("win", sources);
  assert.equal(bindings.length, 2);
});

test("-command removes the default, enabled:false disables it", () => {
  const removed = resolveKeybindings("win", { core, user: [{ command: "-core.agent.stop" }] });
  assert.equal(removed.bindings.length, 0);
  assert.deepEqual(removed.errors, []);

  const disabled = resolveKeybindings("win", { core, user: [{ command: "core.agent.stop", enabled: false }] });
  assert.equal(disabled.bindings.length, 0);
});

test("command \"\" swallows the chord", () => {
  const { bindings } = resolveKeybindings("win", { core, user: [{ command: "", key: "mod+shift+m" }] });
  const block = bindings.find((binding) => binding.block);
  assert.ok(block);
  assert.equal(block.command, "");
  assert.equal(block.signature, "ctrl+shift+m");
});

test("a bad declaration is one skipped entry plus a diagnostic", () => {
  const { bindings, errors } = resolveKeybindings("win", {
    core: [{ command: "core.ok", key: "ctrl+m" }],
    ext: [{ owner: "e", bindings: [{ command: "core.bad", key: "hyper+m" }] }],
  });
  assert.equal(bindings.length, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /hyper/);
});

test("conflicts: same chord with the same or absent when clause", () => {
  const same = resolveKeybindings("win", {
    core: [{ command: "a", key: "ctrl+shift+m" }],
    ext: [{ owner: "e", bindings: [{ command: "b", key: "ctrl+shift+m" }] }],
  });
  assert.equal(same.conflicts.length, 1);
  assert.equal(same.conflicts[0].bindings.length, 2);

  const differing = resolveKeybindings("win", {
    core: [{ command: "a", key: "ctrl+shift+m", when: "composerFocus" }],
    ext: [{ owner: "e", bindings: [{ command: "b", key: "ctrl+shift+m", when: "!composerFocus" }] }],
  });
  assert.deepEqual(differing.conflicts, []);
});

test("findConflicts ignores swallow entries", () => {
  const { bindings } = resolveKeybindings("win", {
    core: [{ command: "a", key: "ctrl+shift+m" }],
    user: [{ command: "", key: "ctrl+shift+m" }],
  });
  assert.deepEqual(findConflicts(bindings), []);
});

test("owner and source travel with every binding", () => {
  const { bindings } = resolveKeybindings("win", { core, ext });
  assert.deepEqual(bindings.map((binding) => [binding.command, binding.owner, binding.source]), [
    ["core.agent.stop", "core", "core"],
    ["composer.openModelSelector", "aiti-hotkeys", "ext"],
  ]);
});