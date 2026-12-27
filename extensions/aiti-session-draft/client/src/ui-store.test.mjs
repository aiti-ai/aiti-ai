import assert from "node:assert/strict";
import test from "node:test";

// The module reads localStorage at import time: install the fake before importing it.
const slots = new Map();
globalThis.localStorage = {
  getItem: (key) => slots.get(key) ?? null,
  setItem: (key, value) => slots.set(key, String(value)),
  removeItem: (key) => slots.delete(key),
};
const store = await import("./ui-store.ts");

test("minimized state is persisted, broadcast once per change, unsubscribable", () => {
  const seen = [];
  const off = store.subscribeUi(() => seen.push(store.isMinimized()));
  assert.equal(store.isMinimized(), false);

  store.setMinimized(true);
  assert.equal(store.isMinimized(), true);
  assert.equal(globalThis.localStorage.getItem("aiti-session-draft:minimized"), "1");

  store.setMinimized(true); // same value: no broadcast
  assert.deepEqual(seen, [true]);

  off();
  store.setMinimized(false);
  assert.deepEqual(seen, [true]); // unsubscribed
  assert.equal(globalThis.localStorage.getItem("aiti-session-draft:minimized"), "0");
});
