/**
 * reveal-line tests — the search-hit / line-link request channel between the host (or a
 * folder click) and an already-open file face.
 *
 * Run: node --test extensions/aiti-editor/client/src/reveal-line.test.mjs
 * (node 24 native TS strip-types imports the neighbouring .ts directly)
 */
import assert from "node:assert/strict";
import test from "node:test";

// Minimal window: the channel only needs event listener bookkeeping (no DOM).
const listeners = [];
globalThis.window = {
  addEventListener(type, fn) { listeners.push({ type, fn }); },
  removeEventListener(type, fn) {
    const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
    if (i >= 0) listeners.splice(i, 1);
  },
  dispatchEvent(event) {
    for (const l of listeners.slice()) if (l.type === event.type) l.fn(event);
    return true;
  },
};

const { requestLineReveal, takePendingLineReveal, onLineReveal } = await import("./reveal-line.ts");

test("a request is consumed once, under the same trailing-slash-free key", () => {
  requestLineReveal("/p/src/a.ts", { start: 42, end: 42 });
  assert.deepEqual(takePendingLineReveal("/p/src/a.ts/"), { start: 42, end: 42 });
  assert.equal(takePendingLineReveal("/p/src/a.ts"), undefined);
});

test("windows paths normalize like the face instance list (trailing separator dropped)", () => {
  requestLineReveal("C:\\p\\src\\a.ts\\", { start: 7, end: 9 });
  assert.deepEqual(takePendingLineReveal("C:\\p\\src\\a.ts"), { start: 7, end: 9 });
});

test("a request reaches subscribers with the normalized path, and unsubscribe stops it", () => {
  const seen = [];
  const off = onLineReveal((path, lines) => seen.push({ path, lines }));
  requestLineReveal("/p/b.ts/", { start: 3, end: 5 });
  off();
  requestLineReveal("/p/b.ts", { start: 9, end: 9 });
  assert.deepEqual(seen, [{ path: "/p/b.ts", lines: { start: 3, end: 5 } }]);
  // The second request stayed pending (no listener); consume it so later tests start clean.
  takePendingLineReveal("/p/b.ts");
  takePendingLineReveal("/p/src/a.ts");
});

test("invalid ranges never create a pending entry", () => {
  requestLineReveal("/p/c.ts", { start: 0, end: 2 });
  requestLineReveal("", { start: 1, end: 1 });
  assert.equal(takePendingLineReveal("/p/c.ts"), undefined);
});