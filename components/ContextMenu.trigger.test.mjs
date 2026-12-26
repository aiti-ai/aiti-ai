import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";

// Real react-dom events on a jsdom document: the trigger's behaviour (which
// gestures open the menu) is what these tests exercise, not the source text.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
for (const name of ["HTMLElement", "Node", "Element", "Event", "MouseEvent"]) globalThis[name] = dom.window[name];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { createRoot } = await jiti.import("react-dom/client");
const { useContextMenuTrigger } = await jiti.import("./ContextMenu.tsx");
const h = React.createElement;

/** A surface wired to the trigger; `options` is what the caller passes. */
function Surface({ open, options }) {
  const trigger = useContextMenuTrigger(open, () => ({
    items: [{ type: "item", id: "copy", label: "Copy", onSelect() {} }],
    opts: { ariaLabel: "Message actions", surface: "message" },
  }), options);
  return h("div", { id: "surface", ...trigger });
}

/** Dispatches a bubbling event with the native fields React's synthetic event reads. */
function fire(element, type, init = {}, fields = {}) {
  const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(event, key, { value, configurable: true });
  element.dispatchEvent(event);
}

async function mount(t, options) {
  const calls = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await React.act(async () => root.render(h(Surface, { open: (...args) => calls.push(args), options })));
  const element = container.firstElementChild;
  t.after(async () => {
    await React.act(async () => root.unmount());
    container.remove();
  });
  return { calls, element };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("with touchLongPress off, a touch long press and its contextmenu are left to the browser", async (t) => {
  const { calls, element } = await mount(t, { touchLongPress: false });
  await React.act(async () => {
    fire(element, "pointerdown", { button: 0 }, { pointerType: "touch" });
    await sleep(600);
  });
  assert.equal(calls.length, 0, "the long-press timer must not open the menu");

  // Android also fires contextmenu for the same gesture.
  await React.act(async () => {
    fire(element, "contextmenu", {}, { sourceCapabilities: { firesTouchEvents: true } });
  });
  assert.equal(calls.length, 0, "the touch contextmenu must not open the menu");

  // A mouse right-click still opens it.
  await React.act(async () => {
    fire(element, "pointerup", { button: 0 }, { pointerType: "touch" });
    fire(element, "pointerdown", { button: 2 }, { pointerType: "mouse" });
    fire(element, "contextmenu", { button: 2 }, { sourceCapabilities: { firesTouchEvents: false } });
  });
  assert.equal(calls.length, 1);
});

test("with touchLongPress off, a vendor-synthetic long-press contextmenu stays with the browser", async (t) => {
  const { calls, element } = await mount(t, { touchLongPress: false });

  // The keyboard's context-menu key fires its contextmenu at 0,0 with no press — opens.
  await React.act(async () => {
    fire(element, "contextmenu", {}, {});
  });
  assert.equal(calls.length, 1, "the keyboard contextmenu still opens the menu");

  // HuaweiBrowser synthesizes the long-press contextmenu without coordinates (it
  // reads 0,0 like the keyboard) and without sourceCapabilities — but a touch press
  // always precedes it, and that shadow keeps it with the browser.
  await React.act(async () => {
    fire(element, "pointerdown", { button: 0 }, { pointerType: "touch" });
    fire(element, "pointerup", { button: 0 }, { pointerType: "touch" });
    fire(element, "contextmenu", {}, {});
  });
  assert.equal(calls.length, 1, "the synthetic 0,0 contextmenu after a touch press must not open the menu");

  // One carrying coordinates is treated as touch the same way.
  await React.act(async () => {
    fire(element, "contextmenu", { clientX: 120, clientY: 80 }, {});
  });
  assert.equal(calls.length, 1, "the coordinate-bearing unknown contextmenu must not open the menu");

  // A mouse right-click still opens it.
  await React.act(async () => {
    fire(element, "pointerdown", { button: 2 }, { pointerType: "mouse" });
    fire(element, "contextmenu", { button: 2, clientX: 20, clientY: 20 }, {});
  });
  assert.equal(calls.length, 2, "the mouse right-click still opens the menu");
});

test("by default a touch long press opens the menu", async (t) => {
  const { calls, element } = await mount(t, {});
  await React.act(async () => {
    fire(element, "pointerdown", { button: 0 }, { pointerType: "touch" });
    await sleep(600);
  });
  assert.equal(calls.length, 1);
});
