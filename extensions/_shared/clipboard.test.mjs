import assert from "node:assert/strict";
import test from "node:test";

import { copyText, isFramed, execCopyText } from "./clipboard.ts";

/**
 * Minimal document/window stand-ins: `copyText` only needs createElement,
 * body.appendChild, execCommand and a defaultView carrying navigator.clipboard.
 */
function stubDoc({ execResult = true, clipboard } = {}) {
  const calls = { exec: [], appended: 0, removed: 0, select: 0 };
  const textarea = {
    value: "",
    style: {},
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    select() { calls.select += 1; },
    setSelectionRange() {},
    remove() { calls.removed += 1; },
  };
  const doc = {
    activeElement: null,
    createElement: (tag) => {
      assert.equal(tag, "textarea");
      return textarea;
    },
    body: { appendChild: () => { calls.appended += 1; } },
    execCommand: (command) => { calls.exec.push(command); return execResult; },
    defaultView: { navigator: { clipboard } },
  };
  return { doc, calls, textarea };
}

test("isFramed: a top-level window is false, an embedded one is true", () => {
  const self = {};
  assert.equal(isFramed({ top: self, self }), false);
  assert.equal(isFramed({ top: {}, self: {} }), true);
  assert.equal(isFramed(undefined), false);
  // Cross-origin access to `top` throws — that is a frame too.
  const hostile = {};
  Object.defineProperty(hostile, "top", { get() { throw new Error("cross-origin"); } });
  hostile.self = hostile;
  assert.equal(isFramed(hostile), true);
});

test("a framed document copies through execCommand and never calls the Clipboard API", async () => {
  const handed = [];
  const { doc, calls, textarea } = stubDoc({
    clipboard: { writeText: (text) => { handed.push(text); return Promise.resolve(); } },
  });
  doc.defaultView.top = {};
  doc.defaultView.self = {};
  const ok = await copyText("framed", doc);
  assert.equal(ok, true);
  assert.deepEqual(handed, [], "clipboard-write is blocked by policy inside a frame");
  assert.equal(textarea.value, "framed");
  assert.deepEqual(calls.exec, ["copy"]);
  assert.equal(calls.removed, 1);
});

test("a top-level document prefers the Clipboard API", async () => {
  const handed = [];
  const win = { navigator: { clipboard: { writeText: (text) => { handed.push(text); return Promise.resolve(); } } } };
  win.top = win;
  win.self = win;
  const { doc, calls } = stubDoc({ clipboard: win.navigator.clipboard });
  doc.defaultView = win;
  const ok = await copyText("top", doc);
  assert.equal(ok, true);
  assert.deepEqual(handed, ["top"]);
  assert.deepEqual(calls.exec, []);
});

test("a refused Clipboard API call falls back to execCommand", async () => {
  const win = { navigator: { clipboard: { writeText: () => Promise.reject(new Error("blocked")) } } };
  win.top = win;
  win.self = win;
  const { doc, calls, textarea } = stubDoc({ clipboard: win.navigator.clipboard });
  doc.defaultView = win;
  const ok = await copyText("blocked", doc);
  assert.equal(ok, true);
  assert.equal(textarea.value, "blocked");
  assert.deepEqual(calls.exec, ["copy"]);
});

test("a refused execCommand reports failure instead of claiming a copy", async () => {
  const { doc } = stubDoc({ execResult: false });
  assert.equal(await copyText("refused", doc), false);
  assert.equal(execCopyText("refused", doc), false);
});

test("empty text is not a copy", async () => {
  const { doc, calls } = stubDoc({});
  assert.equal(await copyText("", doc), false);
  assert.deepEqual(calls.exec, []);
});
