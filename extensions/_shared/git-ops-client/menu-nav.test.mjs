// Arrow / Home / End navigation for vertical popup menus (git-ops shared helper).
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { handleVerticalMenuKey, visibleMenuItems } from "./menu-nav.ts";

function setup(html) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: "http://localhost/" });
  const menu = dom.window.document.querySelector('[role="menu"]');
  for (const el of menu.querySelectorAll("*")) {
    Object.defineProperty(el, "getClientRects", { configurable: true, value: () => [{ width: 10, height: 10 }] });
  }
  return { win: dom.window, doc: dom.window.document, menu };
}

function fire(win, menu, target, key, init = {}) {
  const event = {
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    target,
    currentTarget: menu,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
    ...init,
  };
  handleVerticalMenuKey(event);
  return event;
}

test("menus move focus with Arrow/Home/End and wrap, skipping disabled items", () => {
  const { doc, menu } = setup(`
    <div role="menu">
      <button role="menuitem" id="a">a</button>
      <button role="menuitem" id="b" disabled>b</button>
      <button role="menuitem" id="c">c</button>
      <button role="menuitem" id="d">d</button>
    </div>`);
  assert.deepEqual(visibleMenuItems(menu).map((el) => el.id), ["a", "c", "d"]);
  const a = doc.getElementById("a");
  const c = doc.getElementById("c");
  const d = doc.getElementById("d");

  let ev = fire(doc.defaultView, menu, a, "ArrowDown");
  assert.equal(doc.activeElement, c);
  assert.equal(ev.defaultPrevented, true);
  fire(doc.defaultView, menu, c, "ArrowUp");
  assert.equal(doc.activeElement, a);
  fire(doc.defaultView, menu, a, "ArrowUp");
  assert.equal(doc.activeElement, d, "ArrowUp from the first wraps to the last");
  fire(doc.defaultView, menu, d, "ArrowDown");
  assert.equal(doc.activeElement, a, "ArrowDown from the last wraps to the first");
  fire(doc.defaultView, menu, a, "End");
  assert.equal(doc.activeElement, d);
  fire(doc.defaultView, menu, d, "Home");
  assert.equal(doc.activeElement, a);
});

test("ArrowDown/ArrowUp in a filter input jumps into the list; Home/End keep input editing", () => {
  const { doc, menu } = setup(`
    <div role="menu">
      <input id="filter">
      <button role="menuitem" id="a">a</button>
      <button role="menuitem" id="c">c</button>
    </div>`);
  const input = doc.getElementById("filter");
  input.focus();
  fire(doc.defaultView, menu, input, "ArrowDown");
  assert.equal(doc.activeElement.id, "a");
  input.focus();
  fire(doc.defaultView, menu, input, "ArrowUp");
  assert.equal(doc.activeElement.id, "c");
  input.focus();
  const home = fire(doc.defaultView, menu, input, "Home");
  assert.equal(home.defaultPrevented, false, "Home stays in the input");
  assert.equal(doc.activeElement, input);
});

test("unrelated keys and modifier chords are ignored", () => {
  const { doc, menu } = setup('<div role="menu"><button role="menuitem" id="a">a</button><button role="menuitem" id="c">c</button></div>');
  const a = doc.getElementById("a");
  a.focus();
  assert.equal(fire(doc.defaultView, menu, a, "ArrowDown", { ctrlKey: true }).defaultPrevented, false);
  assert.equal(doc.activeElement, a);
  assert.equal(fire(doc.defaultView, menu, a, "a").defaultPrevented, false);
  assert.equal(doc.activeElement, a);
});
