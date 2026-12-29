// Stacked svDialog Esc handling: only the topmost dialog closes on Escape
// (and IME composition Escape is left to the input method).
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Event = dom.window.Event;
globalThis.KeyboardEvent = dom.window.KeyboardEvent;

const client = await import("../client/src/aiti-secret-vault-client.mjs");

function escapeEvent(win, init = {}) {
  const ev = new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  if (init.isComposing !== undefined) Object.defineProperty(ev, "isComposing", { configurable: true, value: init.isComposing });
  return ev;
}

const state = (p) => Promise.race([
  p.then((v) => ({ settled: true, v })),
  new Promise((r) => setImmediate(() => r({ settled: false }))),
]);

test("Escape closes only the topmost svDialog; the dialog below stays open", async () => {
  const doc = dom.window.document;
  const first = client.svConfirm("first confirm");
  const second = client.svConfirm("second confirm");
  assert.equal(doc.querySelectorAll("[data-sv-dialog]").length, 2, "two dialogs stacked");
  const buttons = doc.querySelectorAll("[data-sv-dialog] button");
  assert.ok(buttons.length >= 4);
  for (const b of buttons) assert.equal(b.getAttribute("type"), "button");

  // IME composition Escape does not close anything.
  const ime = escapeEvent(dom.window, { isComposing: true });
  (doc.activeElement || doc.body).dispatchEvent(ime);
  assert.equal(doc.querySelectorAll("[data-sv-dialog]").length, 2, "IME Escape ignored");

  (doc.activeElement || doc.body).dispatchEvent(escapeEvent(dom.window));
  assert.equal(doc.querySelectorAll("[data-sv-dialog]").length, 1, "only the top dialog closed");
  const s2 = await state(second);
  assert.deepEqual(s2, { settled: true, v: false });
  assert.equal((await state(first)).settled, false, "the dialog below is still pending");

  (doc.activeElement || doc.body).dispatchEvent(escapeEvent(dom.window));
  const s1 = await state(first);
  assert.deepEqual(s1, { settled: true, v: false });
  assert.equal(doc.querySelectorAll("[data-sv-dialog]").length, 0);
});
