import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const {
  CONTEXT_MENU_EVENT,
  collectMenuItems,
  openHostContextMenu,
  openHostContextMenuAtElement,
} = await createJiti(import.meta.url).import("./context-menu.ts");
const source = await readFile(new URL("./context-menu.ts", import.meta.url), "utf8");

function fakeService() {
  const calls = [];
  return {
    calls,
    open(request) { calls.push(["open", request]); },
    openAtElement(element, request) { calls.push(["openAtElement", element, request]); },
    close() { calls.push(["close"]); },
  };
}

const item = { id: "open", label: "Open", onSelect: () => {} };

test("the enrichment event name matches the host's", () => {
  assert.equal(CONTEXT_MENU_EVENT, "pi-web:contextmenu");
});

test("collectMenuItems matches the surface and an optional subject selector", () => {
  const subject = {
    closest(selector) {
      return selector === "[data-file-path]" ? { tagName: "A" } : null;
    },
  };
  const detail = { surface: "file-chip", subject, items: [], add() {} };
  assert.equal(collectMenuItems(detail, "file-chip"), true);
  assert.equal(collectMenuItems(detail, "file-chip", "[data-file-path]"), true);
  assert.equal(collectMenuItems(detail, "file-chip", "[data-message]"), false);
  assert.equal(collectMenuItems(detail, "message"), false);
  assert.equal(collectMenuItems({ surface: "message", subject: null, items: [], add() {} }, "message"), true);
});

test("openHostContextMenu forwards to the host service and degrades without it", () => {
  const service = fakeService();
  assert.equal(openHostContextMenu({ clientX: 12, clientY: 34 }, [item], { ariaLabel: "File actions" }, () => service), true);
  assert.deepEqual(service.calls, [["open", { x: 12, y: 34, items: [item], ariaLabel: "File actions" }]]);
  assert.equal(openHostContextMenu({ clientX: 0, clientY: 0 }, [item], { ariaLabel: "x" }), false);
  assert.equal(openHostContextMenu({ clientX: 0, clientY: 0 }, [], { ariaLabel: "x" }, () => service), false);
});

test("openHostContextMenuAtElement anchors the host menu on the element", () => {
  const service = fakeService();
  const element = { tagName: "BUTTON" };
  assert.equal(openHostContextMenuAtElement(element, [item], { ariaLabel: "Tab actions" }, () => service), true);
  assert.deepEqual(service.calls, [["openAtElement", element, { items: [item], ariaLabel: "Tab actions" }]]);
});

test("attachContextMenu intercepts only a resolved event and falls back to a bare menu", () => {
  // The DOM is absent in Node: hold the wiring by source.
  assert.match(source, /export function attachContextMenu\(/);
  assert.match(source, /el\.addEventListener\("contextmenu", onContextMenu\)/);
  assert.match(source, /if \(!resolved \|\| resolved\.items\.length === 0\) return;/);
  assert.match(source, /event\.preventDefault\(\);\s*event\.stopPropagation\(\);/);
  assert.match(source, /if \(!openHostContextMenu\(event, resolved\.items, resolved, getService\)\) \{/);
  assert.match(source, /showFallbackMenu\(event\.clientX, event\.clientY, resolved\.items, resolved\.ariaLabel, closeFallback\)/);
  assert.match(source, /clampToViewport\(\(x - origin\.x\) \/ zoom, \(y - origin\.y\) \/ zoom, rect\.width, rect\.height\)/);
});
