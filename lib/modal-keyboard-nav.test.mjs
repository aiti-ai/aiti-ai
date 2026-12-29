/**
 * Tests for the global modal-dialog keyboard navigation engine.
 * Uses jsdom for real DOM semantics (focus, bubbling keydown, querySelectorAll).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  collectFocusables,
  findTopModal,
  handleModalEscape,
  handleModalNavKey,
  installModalKeyboardNav,
  registerModalEscapeHandler,
  visibleModalStack,
} from "./modal-keyboard-nav.ts";

function makeDom(bodyHtml = "") {
  const dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const win = dom.window;
  Object.defineProperty(win, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(win, "innerHeight", { value: 768, configurable: true });
  Object.defineProperty(win.HTMLElement.prototype, "getClientRects", {
    configurable: true,
    value() {
      const style = win.getComputedStyle(this);
      return style.display === "none" || this.hidden || this.closest("[hidden],[aria-hidden='true'],[inert]") ? [] : [{ width: 10, height: 10 }];
    },
  });
  Object.defineProperty(win.HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value() {
      return { x: 0, y: 0, width: 100, height: 100, top: 0, left: 0, right: 100, bottom: 100 };
    },
  });
  return { dom, win, doc: win.document };
}

function setFullscreenRect(el, win, width = 1024, height = 768) {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ x: 0, y: 0, width, height, top: 0, left: 0, right: width, bottom: height }),
  });
}

function press(win, target, key, init = {}) {
  const event = new win.KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    shiftKey: !!init.shiftKey,
    ctrlKey: !!init.ctrlKey,
    metaKey: !!init.metaKey,
    altKey: !!init.altKey,
  });
  if (init.isComposing !== undefined) {
    Object.defineProperty(event, "isComposing", { configurable: true, value: init.isComposing });
  }
  target.dispatchEvent(event);
  return event;
}

function basicDialog(doc, { attrs = 'role="dialog" aria-modal="true"', buttons = ["a", "b", "c"] } = {}) {
  const dialog = doc.createElement("div");
  dialog.setAttribute("tabindex", "-1");
  for (const pair of attrs.split(/\s+/)) {
    if (!pair) continue;
    const [name, raw] = pair.split("=");
    dialog.setAttribute(name, raw ? raw.replace(/^"|"$/g, "") : "");
  }
  for (const label of buttons) {
    const btn = doc.createElement("button");
    btn.textContent = label;
    dialog.appendChild(btn);
  }
  doc.body.appendChild(dialog);
  return dialog;
}

test("Tab / Shift+Tab cycle through the dialog and trap focus at both ends", () => {
  const { win, doc } = makeDom();
  const outside = doc.createElement("button");
  outside.textContent = "outside";
  doc.body.appendChild(outside);
  const dialog = basicDialog(doc);
  const [a, b, c] = collectFocusables(dialog, win);
  const off = installModalKeyboardNav(doc);

  dialog.focus();
  assert.equal(doc.activeElement, dialog);

  let ev = press(win, dialog, "Tab");
  assert.equal(doc.activeElement, a, "Tab from the container enters the first control");
  assert.equal(ev.defaultPrevented, true);

  press(win, a, "Tab");
  assert.equal(doc.activeElement, b);
  press(win, b, "Tab");
  assert.equal(doc.activeElement, c);
  press(win, c, "Tab");
  assert.equal(doc.activeElement, a, "Tab from the last control wraps to the first");

  press(win, a, "Tab", { shiftKey: true });
  assert.equal(doc.activeElement, c, "Shift+Tab from the first wraps to the last");
  press(win, c, "Tab", { shiftKey: true });
  assert.equal(doc.activeElement, b);
  off();
});

test("Tab from an unfocused/outside element enters the dialog instead of the page behind", () => {
  const { win, doc } = makeDom();
  const outside = doc.createElement("button");
  doc.body.appendChild(outside);
  const dialog = basicDialog(doc);
  const [a, , c] = collectFocusables(dialog, win);
  const off = installModalKeyboardNav(doc);

  outside.focus();
  assert.equal(doc.activeElement, outside);
  press(win, outside, "Tab");
  assert.equal(doc.activeElement, a);

  outside.focus();
  press(win, outside, "Tab", { shiftKey: true });
  assert.equal(doc.activeElement, c);
  off();
});

test("arrow keys cycle focus forward/backward and Home/End jump to the ends", () => {
  const { win, doc } = makeDom();
  const dialog = basicDialog(doc);
  const [a, b, c] = collectFocusables(dialog, win);
  const off = installModalKeyboardNav(doc);

  dialog.focus();
  press(win, dialog, "ArrowRight");
  assert.equal(doc.activeElement, a);
  press(win, a, "ArrowDown");
  assert.equal(doc.activeElement, b);
  press(win, b, "ArrowRight");
  assert.equal(doc.activeElement, c);
  press(win, c, "ArrowDown");
  assert.equal(doc.activeElement, a, "arrow right/down wraps");

  press(win, a, "ArrowLeft");
  assert.equal(doc.activeElement, c, "arrow left wraps to last");
  press(win, c, "ArrowUp");
  assert.equal(doc.activeElement, b);
  press(win, b, "End");
  assert.equal(doc.activeElement, c);
  press(win, c, "Home");
  assert.equal(doc.activeElement, a);

  dialog.focus();
  press(win, dialog, "ArrowLeft");
  assert.equal(doc.activeElement, c, "left/up from the container enters the last control");
  off();
});

test("disabled, hidden, aria-hidden and tabindex=-1 controls are skipped", () => {
  const { win, doc } = makeDom();
  const dialog = doc.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.tabIndex = -1;
  const html = `
    <button id="one">1</button>
    <button id="disabled" disabled>d</button>
    <button id="hidden" hidden>h</button>
    <button id="ariahidden" aria-hidden="true">a</button>
    <button id="ti" tabindex="-1">t</button>
    <div aria-hidden="true"><button id="in-ariahidden">x</button></div>
    <input id="checkbox" type="checkbox">
    <button id="two">2</button>`;
  dialog.innerHTML = html;
  doc.body.appendChild(dialog);

  assert.deepEqual(
    collectFocusables(dialog, win).map((el) => el.id),
    ["one", "checkbox", "two"],
  );
  const off = installModalKeyboardNav(doc);
  dialog.focus();
  press(win, dialog, "Tab");
  assert.equal(doc.activeElement.id, "one");
  press(win, doc.activeElement, "ArrowRight");
  assert.equal(doc.activeElement.id, "checkbox");
  press(win, doc.activeElement, "ArrowRight");
  assert.equal(doc.activeElement.id, "two");
  press(win, doc.activeElement, "ArrowRight");
  assert.equal(doc.activeElement.id, "one");
  off();
});

test("native arrow-key consumers keep their keys (text input, textarea, select, contenteditable, composites)", () => {
  const { win, doc } = makeDom();
  const dialog = doc.createElement("div");
  dialog.innerHTML = `
    <button id="first">first</button>
    <input id="text" type="text" value="hello">
    <input id="check" type="checkbox">
    <input id="radio" type="radio" name="r">
    <input id="range" type="range">
    <textarea id="ta"></textarea>
    <select id="sel"><option>a</option><option>b</option></select>
    <div id="edit" contenteditable="true" tabindex="0"></div>
    <div id="list" role="listbox" tabindex="0"><div role="option">opt</div></div>
    <div id="menu" role="menu" tabindex="-1"><button id="menuitem" role="menuitem">m</button></div>
    <button id="last">last</button>`;
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  doc.body.appendChild(dialog);
  const off = installModalKeyboardNav(doc);

  const consumers = ["text", "radio", "range", "ta", "sel", "edit", "list"];
  for (const id of consumers) {
    const el = doc.getElementById(id);
    el.focus();
    assert.equal(doc.activeElement, el, `can focus ${id}`);
    const ev = press(win, el, "ArrowDown");
    assert.equal(ev.defaultPrevented, false, `${id} keeps ArrowDown natively`);
    assert.equal(doc.activeElement, el, `${id} focus did not move`);
    const home = press(win, el, "Home");
    assert.equal(home.defaultPrevented, false, `${id} keeps Home natively`);
  }
  // Checkbox is not a caret/selection widget: arrows move focus like buttons.
  const check = doc.getElementById("check");
  check.focus();
  press(win, check, "ArrowRight");
  assert.equal(doc.activeElement.id, "radio", "checkbox participates in arrow focus navigation");
  off();
});

test("modifier keys, IME composition, already-handled events and non-navigation keys are left alone", () => {
  const { win, doc } = makeDom();
  const dialog = basicDialog(doc);
  const [a, b] = collectFocusables(dialog, win);
  const off = installModalKeyboardNav(doc);

  a.focus();
  for (const init of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }]) {
    const ev = press(win, a, "ArrowRight", init);
    assert.equal(ev.defaultPrevented, false);
    assert.equal(doc.activeElement, a);
  }
  const ime = press(win, a, "ArrowRight", { isComposing: true });
  assert.equal(ime.defaultPrevented, false);
  assert.equal(doc.activeElement, a);

  for (const key of ["Enter", " ", "Escape", "a"]) {
    const ev = press(win, a, key);
    assert.equal(ev.defaultPrevented, false, key + " is not consumed");
    assert.equal(doc.activeElement, a);
  }

  const handled = new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
  handled.preventDefault();
  a.dispatchEvent(handled);
  assert.equal(doc.activeElement, a);
  // Sanity: the engine still works once the event is not pre-handled.
  press(win, a, "ArrowRight");
  assert.equal(doc.activeElement, b);
  off();
});

test("a modal with no focusable controls still keeps Tab inside (no focus escape)", () => {
  const { win, doc } = makeDom();
  const dialog = doc.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.tabIndex = -1;
  doc.body.appendChild(dialog);
  const off = installModalKeyboardNav(doc);
  dialog.focus();
  const ev = press(win, dialog, "Tab");
  assert.equal(ev.defaultPrevented, true);
  assert.equal(doc.activeElement, dialog);
  off();
});

test("findTopModal recognises standard dialog markers", () => {
  const { win, doc } = makeDom();
  assert.equal(findTopModal(doc), null);

  const native = doc.createElement("dialog");
  native.setAttribute("open", "");
  native.innerHTML = "<button>ok</button>";
  doc.body.appendChild(native);
  assert.equal(findTopModal(doc), native);
  native.remove();

  const bare = doc.createElement("div");
  bare.setAttribute("role", "dialog");
  bare.innerHTML = "<button>ok</button>";
  doc.body.appendChild(bare);
  assert.equal(findTopModal(doc), null, "bare role=dialog without aria-modal is a non-modal surface");
  bare.remove();

  const panel = doc.createElement("div");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.innerHTML = "<button>ok</button>";
  doc.body.appendChild(panel);
  assert.equal(findTopModal(doc), panel);
  panel.remove();

  const keep = doc.createElement("div");
  keep.setAttribute("data-ext-float", "1");
  keep.setAttribute("data-ext-float-keepmask", "1");
  keep.innerHTML = "<button>ok</button>";
  doc.body.appendChild(keep);
  assert.equal(findTopModal(doc), keep);
  keep.remove();

  const custom = doc.createElement("div");
  custom.setAttribute("data-modal-dialog", "1");
  custom.innerHTML = "<button>ok</button>";
  doc.body.appendChild(custom);
  assert.equal(findTopModal(doc), custom);
  custom.remove();

  const overlay = doc.createElement("div");
  overlay.setAttribute("data-ui-dialog-overlay", "1");
  overlay.innerHTML = '<div tabindex="-1"><button>ok</button></div>';
  doc.body.appendChild(overlay);
  assert.equal(findTopModal(doc), overlay);
  void win;
});

test("hidden modals and non-modal floating panels are not picked", () => {
  const { win, doc } = makeDom();
  const hidden = doc.createElement("div");
  hidden.setAttribute("role", "dialog");
  hidden.hidden = true;
  hidden.innerHTML = "<button>h</button>";
  doc.body.appendChild(hidden);
  assert.equal(findTopModal(doc), null);

  const float = doc.createElement("div");
  float.setAttribute("data-ext-float", "1");
  float.style.position = "fixed";
  float.style.backgroundColor = "rgba(0,0,0,0.4)";
  setFullscreenRect(float, win);
  float.innerHTML = "<button>x</button>";
  doc.body.appendChild(float);
  assert.equal(findTopModal(doc), null, "non-modal floating panels are not modal dialogs");
  void hidden;
});

test("fallback recognises an unmarked fixed fullscreen dim backdrop with controls", () => {
  const { win, doc } = makeDom();
  const backdrop = doc.createElement("div");
  backdrop.style.position = "fixed";
  backdrop.style.inset = "0";
  backdrop.style.background = "rgba(0,0,0,0.45)";
  backdrop.style.zIndex = "999";
  setFullscreenRect(backdrop, win);
  const panel = doc.createElement("div");
  panel.innerHTML = "<button>cancel</button><button>ok</button>";
  backdrop.appendChild(panel);
  doc.body.appendChild(backdrop);

  assert.equal(findTopModal(doc), backdrop);
  const off = installModalKeyboardNav(doc);
  const [cancel, ok] = collectFocusables(backdrop, win);
  cancel.focus();
  press(win, cancel, "ArrowRight");
  assert.equal(doc.activeElement, ok);
  off();
});

test("fallback skips pointer-events:none veils, transparent overlays and backdrops without controls", () => {
  const { win, doc } = makeDom();
  const make = (styles) => {
    const el = doc.createElement("div");
    Object.assign(el.style, { position: "fixed", inset: "0" }, styles);
    setFullscreenRect(el, win);
    return el;
  };
  const veil = make({ backgroundColor: "rgba(0,0,0,0.4)", pointerEvents: "none" });
  veil.innerHTML = "<button>x</button>";
  doc.body.appendChild(veil);
  assert.equal(findTopModal(doc), null, "click-through veil excluded");
  veil.remove();

  const clear = make({ backgroundColor: "transparent" });
  clear.innerHTML = "<button>x</button>";
  doc.body.appendChild(clear);
  assert.equal(findTopModal(doc), null, "transparent overlay excluded");
  clear.remove();

  const empty = make({ backgroundColor: "rgba(0,0,0,0.4)" });
  empty.innerHTML = "<div>loading…</div>";
  doc.body.appendChild(empty);
  assert.equal(findTopModal(doc), null, "backdrop without focusable controls excluded");
  empty.remove();

  const opaque = make({ backgroundColor: "rgb(20, 20, 20)" });
  opaque.innerHTML = "<button>x</button>";
  doc.body.appendChild(opaque);
  assert.equal(findTopModal(doc), null, "opaque full-page layer is not a modal mask");
  opaque.remove();
});

test("topmost selection: higher z-index wins, inner panel wins over its own wrapper", () => {
  const { win, doc } = makeDom();
  const lower = basicDialog(doc, { attrs: 'role="dialog" aria-modal="true"', buttons: ["l1"] });
  lower.style.position = "fixed";
  lower.style.zIndex = "10";
  const upper = basicDialog(doc, { attrs: 'role="dialog" aria-modal="true"', buttons: ["u1"] });
  upper.style.position = "fixed";
  upper.style.zIndex = "50";
  assert.equal(findTopModal(doc), upper, "higher z-index dialog is on top");

  // A wrapper backdrop with the aria-modal panel inside: the panel is the dialog surface.
  upper.remove();
  lower.remove();
  const wrapper = doc.createElement("div");
  wrapper.style.position = "fixed";
  wrapper.style.inset = "0";
  wrapper.style.zIndex = "5000";
  wrapper.style.backgroundColor = "rgba(0,0,0,0.4)";
  setFullscreenRect(wrapper, win);
  const panel = doc.createElement("div");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.innerHTML = "<button>a</button>";
  wrapper.appendChild(panel);
  doc.body.appendChild(wrapper);
  assert.equal(findTopModal(doc), panel, "the inner dialog panel beats the backdrop wrapper");
});

test("installModalKeyboardNav cleanup removes the listener", () => {
  const { win, doc } = makeDom();
  const dialog = basicDialog(doc);
  const [a, b] = collectFocusables(dialog, win);
  const off = installModalKeyboardNav(doc);
  a.focus();
  press(win, a, "ArrowRight");
  assert.equal(doc.activeElement, b);
  off();
  a.focus();
  press(win, a, "ArrowRight");
  assert.equal(doc.activeElement, a);
});

test("handleModalNavKey ignores events when no modal is open", () => {
  const { win, doc } = makeDom();
  const outside = doc.createElement("button");
  doc.body.appendChild(outside);
  const ev = new win.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  assert.equal(handleModalNavKey(ev, doc), false);
  assert.equal(ev.defaultPrevented, false);
});


// --- initial focus assist -----------------------------------------------------------------

test("opening a modal with no own focus moves focus to its dialog container", async () => {
  const { doc } = makeDom();
  const off = installModalKeyboardNav(doc);
  const dialog = doc.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.innerHTML = "<button>ok</button>";
  doc.body.appendChild(dialog);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(doc.activeElement, dialog, "container receives initial focus");
  assert.equal(dialog.getAttribute("tabindex"), "-1", "container becomes focusable");
  off();
});

test("a modal that already focused its input keeps that input", async () => {
  const { doc } = makeDom();
  const off = installModalKeyboardNav(doc);
  const dialog = doc.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  const input = doc.createElement("input");
  dialog.appendChild(input);
  doc.body.appendChild(dialog);
  input.focus();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(doc.activeElement, input, "explicit dialog focus is not stolen");
  off();
});

test("container initial focus targets the inner dialog panel, not its mask wrapper", async () => {
  const { win, doc } = makeDom();
  const off = installModalKeyboardNav(doc);
  const wrapper = doc.createElement("div");
  wrapper.style.position = "fixed";
  wrapper.style.inset = "0";
  wrapper.style.backgroundColor = "rgba(0,0,0,0.4)";
  setFullscreenRect(wrapper, win);
  const panel = doc.createElement("div");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.innerHTML = "<button>x</button>";
  wrapper.appendChild(panel);
  doc.body.appendChild(wrapper);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(findTopModal(doc), panel);
  assert.equal(doc.activeElement, panel, "inner dialog panel receives focus");
  off();
});

// --- stacked Escape semantics ------------------------------------------------------------

test("visibleModalStack counts a mask wrapper + inner panel as one dialog", () => {
  const { win, doc } = makeDom();
  const wrapper = doc.createElement("div");
  wrapper.style.position = "fixed";
  wrapper.style.inset = "0";
  wrapper.style.backgroundColor = "rgba(0,0,0,0.4)";
  setFullscreenRect(wrapper, win);
  const panel = doc.createElement("div");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.innerHTML = "<button>x</button>";
  wrapper.appendChild(panel);
  doc.body.appendChild(wrapper);
  assert.equal(visibleModalStack(doc).length, 1);

  const second = basicDialog(doc, { attrs: 'role="dialog" aria-modal="true"', buttons: ["y"] });
  assert.equal(visibleModalStack(doc).length, 2);
  assert.equal(visibleModalStack(doc)[1], second);
  assert.equal(findTopModal(doc), second);
});

test("stacked Escape closes only the top dialog through its close control", () => {
  const { win, doc } = makeDom();
  const lower = basicDialog(doc, { attrs: 'role="dialog" aria-modal="true"', buttons: ["lower-close"] });
  const top = doc.createElement("div");
  top.setAttribute("role", "dialog");
  top.setAttribute("aria-modal", "true");
  top.tabIndex = -1;
  const topClose = doc.createElement("button");
  topClose.textContent = "✕";
  top.appendChild(topClose);
  doc.body.appendChild(top);
  let lowerClicked = false;
  let topClicked = false;
  lower.querySelector("button").addEventListener("click", () => { lowerClicked = true; });
  topClose.addEventListener("click", () => { topClicked = true; });
  const off = installModalKeyboardNav(doc);

  const ev = press(win, topClose, "Escape");
  assert.equal(ev.defaultPrevented, true, "stacked Escape is consumed at window capture");
  assert.equal(topClicked, true, "top dialog close control clicked");
  assert.equal(lowerClicked, false, "lower dialog is untouched");
  off();
});

test("stacked Escape prefers a registered dialog handler over clicking a button", () => {
  const { win, doc } = makeDom();
  basicDialog(doc, { attrs: 'role="dialog" aria-modal="true"', buttons: ["lower"] });
  const top = doc.createElement("div");
  top.setAttribute("role", "dialog");
  top.setAttribute("aria-modal", "true");
  const btn = doc.createElement("button");
  btn.textContent = "✕";
  top.appendChild(btn);
  doc.body.appendChild(top);
  let clicked = false;
  let handled = 0;
  btn.addEventListener("click", () => { clicked = true; });
  const unregister = registerModalEscapeHandler(top, () => { handled += 1; });
  const off = installModalKeyboardNav(doc);

  const ev = press(win, btn, "Escape");
  assert.equal(ev.defaultPrevented, true);
  assert.equal(handled, 1);
  assert.equal(clicked, false, "registered handler replaces the button fallback");
  off();
  unregister();
});

test("single-dialog Escape is left to the dialog's own handler", () => {
  const { win, doc } = makeDom();
  const dialog = basicDialog(doc, { attrs: 'role="dialog" aria-modal="true"', buttons: ["✕"] });
  const btn = dialog.querySelector("button");
  let clicked = false;
  btn.addEventListener("click", () => { clicked = true; });
  const off = installModalKeyboardNav(doc);

  const ev = press(win, btn, "Escape");
  assert.equal(ev.defaultPrevented, false);
  assert.equal(clicked, false);
  off();
});

test("stacked Escape yields to an open menu/transient overlay inside the top dialog", () => {
  const { win, doc } = makeDom();
  basicDialog(doc, { attrs: 'role="dialog" aria-modal="true"', buttons: ["lower"] });
  const top = doc.createElement("div");
  top.setAttribute("role", "dialog");
  top.setAttribute("aria-modal", "true");
  top.innerHTML = '<div role="menu"><button id="menu-item" role="menuitem">item</button></div><button id="top-close">✕</button>';
  doc.body.appendChild(top);
  const menuItem = doc.getElementById("menu-item");
  menuItem.focus();
  const off = installModalKeyboardNav(doc);
  const ev = press(win, menuItem, "Escape");
  assert.equal(ev.defaultPrevented, false, "menu keeps Escape");
  assert.equal(doc.querySelectorAll('[role="dialog"]').length, 2);
  off();
});

test("stacked IME-composing Escape is swallowed without closing the top dialog", () => {
  const { win, doc } = makeDom();
  basicDialog(doc, { attrs: 'role="dialog" aria-modal="true"', buttons: ["lower"] });
  const top = doc.createElement("div");
  top.setAttribute("role", "dialog");
  top.setAttribute("aria-modal", "true");
  top.innerHTML = '<button id="top-close">✕</button>';
  doc.body.appendChild(top);
  let clicked = false;
  top.querySelector("button").addEventListener("click", () => { clicked = true; });
  const off = installModalKeyboardNav(doc);
  const ev = press(win, doc.getElementById("top-close"), "Escape", { isComposing: true });
  assert.equal(ev.defaultPrevented, true, "event stays inside the modal stack");
  assert.equal(clicked, false, "IME composition Escape does not close the dialog");
  off();
});


// --- opt-in non-modal float arrow navigation + modal-over-float Escape ---------------

test("data-float-arrow-nav panel cycles arrows/Home/End without trapping Tab", () => {
  const { win, doc } = makeDom();
  const panel = doc.createElement("div");
  panel.setAttribute("data-ext-float", "1");
  panel.setAttribute("data-float-arrow-nav", "1");
  panel.innerHTML = "<button>a</button><button>b</button><input type='text'>";
  doc.body.appendChild(panel);
  const [a, b, input] = collectFocusables(panel, win);
  const off = installModalKeyboardNav(doc);

  a.focus();
  assert.equal(press(win, a, "ArrowRight").defaultPrevented, true);
  assert.equal(doc.activeElement, b);
  b.focus();
  press(win, b, "ArrowLeft");
  assert.equal(doc.activeElement, a, "arrow cycles backward inside the opt-in panel");
  press(win, a, "ArrowLeft");
  assert.equal(doc.activeElement, input, "arrow wraps to the last focusable (the input)");
  input.focus();
  assert.equal(press(win, input, "ArrowLeft").defaultPrevented, false, "input keeps its arrows");
  b.focus();
  press(win, b, "End");
  assert.equal(doc.activeElement, input);
  b.focus();
  press(win, b, "Home");
  assert.equal(doc.activeElement, a);
  b.focus();
  press(win, b, "ArrowDown");
  assert.equal(doc.activeElement, input, "arrows can move focus onto a neighboring input");

  // Tab is not trapped.
  a.focus();
  const tab = press(win, a, "Tab");
  assert.equal(tab.defaultPrevented, false);
  assert.equal(doc.activeElement, a, "Tab is left to the browser");
  off();
});

test("float arrow navigation is off by default and respects native arrow consumers", () => {
  const { win, doc } = makeDom();
  const plain = doc.createElement("div");
  plain.setAttribute("data-ext-float", "1");
  plain.innerHTML = "<button>a</button><button>b</button>";
  doc.body.appendChild(plain);
  const [pa] = collectFocusables(plain, win);
  const off = installModalKeyboardNav(doc);
  pa.focus();
  assert.equal(press(win, pa, "ArrowRight").defaultPrevented, false, "not enabled without the attribute");
  assert.equal(doc.activeElement, pa);
  off();

  const enabled = doc.createElement("div");
  enabled.setAttribute("data-float-arrow-nav", "1");
  enabled.innerHTML = '<div role="menu"><button role="menuitem">item</button></div><button>btn</button>';
  doc.body.appendChild(enabled);
  const menuItem = enabled.querySelector('[role="menuitem"]');
  menuItem.focus();
  const ev = press(win, menuItem, "ArrowDown");
  assert.equal(ev.defaultPrevented, false, "menu keeps its own arrow handling");
  assert.equal(doc.activeElement, menuItem);
});

test("a modal dialog over a non-modal float panel consumes Escape so the float is untouched", () => {
  const { win, doc } = makeDom();
  const float = doc.createElement("div");
  float.setAttribute("data-ext-float", "1");
  float.innerHTML = "<button>float-button</button>";
  doc.body.appendChild(float);
  const modal = doc.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.innerHTML = '<button id="modal-close">✕</button>';
  doc.body.appendChild(modal);
  const closeBtn = doc.getElementById("modal-close");
  let modalClosed = false;
  let docCaptureSaw = 0;
  closeBtn.addEventListener("click", () => { modalClosed = true; });
  const listener = (e) => { if (e.key === "Escape") docCaptureSaw += 1; };
  doc.addEventListener("keydown", listener, true);
  const off = installModalKeyboardNav(doc);

  const ev = press(win, closeBtn, "Escape");
  assert.equal(ev.defaultPrevented, true, "modal over float intercepts Escape");
  assert.equal(modalClosed, true, "top modal closes");
  assert.equal(docCaptureSaw, 0, "lower float's document listener never sees Escape");
  doc.removeEventListener("keydown", listener, true);
  off();
});
