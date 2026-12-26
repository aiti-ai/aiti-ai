import assert from "node:assert/strict";
import test from "node:test";
import {
  diffBindings,
  isBrowserReserved,
  mergeBindings,
  specFromEvent,
} from "./bindings-diff.ts";

function press(patch = {}) {
  return {
    key: "",
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...patch,
  };
}

test("a combination needs a non-character modifier", () => {
  assert.equal(specFromEvent(press({ key: "m" }), "linux"), null);
  assert.equal(specFromEvent(press({ key: "m", shiftKey: true }), "linux"), null);
  assert.equal(specFromEvent(press({ key: "m", ctrlKey: true }), "linux"), "mod+m");
  assert.equal(specFromEvent(press({ key: "m", altKey: true }), "linux"), "alt+m");
});

test("mod follows the platform and modifiers are written once", () => {
  assert.equal(specFromEvent(press({ key: "M", metaKey: true, shiftKey: true }), "mac"), "mod+shift+m");
  assert.equal(specFromEvent(press({ key: "M", ctrlKey: true, shiftKey: true }), "win"), "mod+shift+m");
  // Ctrl on macOS is a modifier of its own, not `mod`.
  assert.equal(specFromEvent(press({ key: "m", ctrlKey: true }), "mac"), "ctrl+m");
});

test("named keys and function keys are accepted, modifiers alone are not", () => {
  assert.equal(specFromEvent(press({ key: "ArrowUp", ctrlKey: true }), "linux"), "mod+up");
  assert.equal(specFromEvent(press({ key: " ", ctrlKey: true }), "linux"), "mod+space");
  assert.equal(specFromEvent(press({ key: "F2", altKey: true }), "linux"), "alt+f2");
  assert.equal(specFromEvent(press({ key: "Shift", shiftKey: true }), "linux"), null);
  assert.equal(specFromEvent(press({ key: "Escape", ctrlKey: true }), "linux"), null);
});

test("browser-reserved combinations are refused, chords with Alt are not reserved", () => {
  for (const spec of ["mod+w", "mod+t", "mod+n", "mod+shift+t", "mod+r", "mod+tab", "meta+q"]) {
    assert.equal(isBrowserReserved(spec), true, spec);
  }
  for (const spec of ["mod+alt+w", "alt+w", "mod+shift+m", "ctrl+k", "mod+1"]) {
    assert.equal(isBrowserReserved(spec), false, spec);
  }
  // Shift variants are free except the tab/window keys (measured: mod+shift+p
  // reaches the page in Chrome; Firefox keeps it for private browsing).
  for (const spec of ["mod+shift+p", "mod+shift+a", "mod+shift+s"]) {
    assert.equal(isBrowserReserved(spec), false, spec);
  }
  for (const spec of ["mod+shift+n", "mod+shift+w"]) {
    assert.equal(isBrowserReserved(spec), true, spec);
  }
  // A chord is judged by its first stroke only: mod+k starts it, so the
  // reserved-looking second stroke (mod+s) is the page's once the chord began.
  assert.equal(isBrowserReserved("mod+k mod+s"), false);
  assert.equal(isBrowserReserved("mod+w mod+s"), true);
});

test("merge replaces the same command+chord and keeps the rest", () => {
  const current = [
    { command: "a", key: "mod+j" },
    { command: "b", key: "mod+k" },
  ];
  const incoming = [{ command: "a", key: "mod+j", when: "x" }];
  const merged = mergeBindings(current, incoming);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].command, "b", "the untouched entry stays, in place");
  assert.equal(merged[1].when, "x", "the incoming entry wins");
});

test("merge stacks a different chord of the same command", () => {
  const merged = mergeBindings([{ command: "a", key: "mod+j" }], [{ command: "a", key: "mod+shift+j" }]);
  assert.deepEqual(merged.map((binding) => binding.key), ["mod+j", "mod+shift+j"]);
});

test("a diff lists what changes per command and nothing else", () => {
  const current = [
    { command: "a", signature: "ctrl+j", source: "core" },
    { command: "b", signature: "ctrl+k", source: "ext" },
    { command: "c", signature: "ctrl+l", source: "core" },
  ];
  const next = [
    { command: "a", signature: "ctrl+shift+j", source: "user" },
    { command: "b", signature: "ctrl+k", source: "ext" },
  ];
  const diff = diffBindings(current, next);
  assert.deepEqual(diff, [
    { command: "a", from: ["ctrl+j"], to: ["ctrl+shift+j"] },
    { command: "c", from: ["ctrl+l"], to: [] },
  ], "b is unchanged and stays out; c lost its only chord");
});

test("a diff of identical tables is empty and multi-chord commands show both sides", () => {
  const table = [{ command: "a", signature: "ctrl+j", source: "user" }];
  assert.deepEqual(diffBindings(table, table), []);
  const diff = diffBindings(
    [{ command: "a", signature: "ctrl+j", source: "user" }],
    [
      { command: "a", signature: "ctrl+j", source: "user" },
      { command: "a", signature: "alt+j", source: "user" },
    ],
  );
  assert.deepEqual(diff, [{ command: "a", from: ["ctrl+j"], to: ["alt+j", "ctrl+j"] }]);
});