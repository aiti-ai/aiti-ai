import assert from "node:assert/strict";
import test from "node:test";
import {
  applyShortcutHint,
  forgetShortcutHint,
  hintedTitle,
  installShortcutHints,
  restoreShortcutHint,
  SHORTCUT_HINT_ATTR,
} from "./shortcut-hints.ts";

/** The part of an element the binder touches. */
class FakeElement {
  constructor(attributes = {}) {
    this.attributes = { ...attributes };
    this.nodeType = 1;
    this.children = [];
  }
  getAttribute(name) {
    return name in this.attributes ? this.attributes[name] : null;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  hasAttribute(name) {
    return name in this.attributes;
  }
  title() {
    return this.getAttribute("title");
  }
}

test("a hint appends in parentheses and replaces a previous one", () => {
  const button = new FakeElement({ title: "Change model" });
  applyShortcutHint(button, "composer.openModelSelector", "Ctrl+Shift+M");
  assert.equal(button.title(), "Change model (Ctrl+Shift+M)");
  // A rebind replaces the suffix instead of stacking.
  applyShortcutHint(button, "composer.openModelSelector", "Ctrl+Alt+M");
  assert.equal(button.title(), "Change model (Ctrl+Alt+M)");
  // Disabling drops it and keeps the page's title.
  applyShortcutHint(button, "composer.openModelSelector", undefined);
  assert.equal(button.title(), "Change model");
});

test("applying the same hint twice changes nothing", () => {
  const button = new FakeElement({ title: "New session" });
  applyShortcutHint(button, "core.session.new", "Ctrl+Alt+N");
  const once = button.title();
  applyShortcutHint(button, "core.session.new", "Ctrl+Alt+N");
  assert.equal(button.title(), once);
});

test("a page that rewrote its title keeps both the new text and the hint", () => {
  const button = new FakeElement({ title: "Stop" });
  applyShortcutHint(button, "core.agent.stop", "Esc");
  assert.equal(button.title(), "Stop (Esc)");
  // The component re-renders with a new state word.
  button.setAttribute("title", "Stopping…");
  applyShortcutHint(button, "core.agent.stop", "Esc");
  assert.equal(button.title(), "Stopping… (Esc)");
});

test("an element with no title gets the hint alone", () => {
  const button = new FakeElement({});
  applyShortcutHint(button, "core.session.new", "Ctrl+Alt+N");
  assert.equal(button.title(), "Ctrl+Alt+N");
  applyShortcutHint(button, "core.session.new", undefined);
  assert.equal(button.title(), "");
});

test("restore puts the page's own title back", () => {
  const button = new FakeElement({ title: "Compact the context" });
  applyShortcutHint(button, "composer.compact", "Ctrl+Alt+C");
  restoreShortcutHint(button);
  assert.equal(button.title(), "Compact the context");
  // Restoring twice is harmless.
  restoreShortcutHint(button);
  assert.equal(button.title(), "Compact the context");
});

test("changing the command on the same element reuses the base", () => {
  const button = new FakeElement({ title: "Action" });
  applyShortcutHint(button, "a.one", "Ctrl+1");
  applyShortcutHint(button, "a.two", "Ctrl+2");
  assert.equal(button.title(), "Action (Ctrl+2)");
});

test("hintedTitle is the one formatting rule", () => {
  assert.equal(hintedTitle("Change model", "⇧⌘M"), "Change model (⇧⌘M)");
  assert.equal(hintedTitle("Change model", undefined), "Change model");
  assert.equal(hintedTitle("", "⇧⌘M"), "⇧⌘M");
});

test("the binder scans, observes and follows the registry", () => {
  // A minimal document: one bound element, one added later, one unbound.
  const existing = new FakeElement({ [SHORTCUT_HINT_ATTR]: "core.session.new", title: "New" });
  const added = new FakeElement({ [SHORTCUT_HINT_ATTR]: "composer.compact", title: "Compact" });
  const plain = new FakeElement({ title: "Untouched" });

  const observers = [];
  const previousMutationObserver = globalThis.MutationObserver;
  const previousDocument = globalThis.document;
  const previousBroadcast = globalThis.BroadcastChannel;
  globalThis.MutationObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  };
  globalThis.document = {
    documentElement: {},
    querySelectorAll: (selector) => (selector.includes(SHORTCUT_HINT_ATTR) ? [existing, plain] : []),
  };
  void previousBroadcast;

  let notify = () => {};
  const labels = { "core.session.new": "Ctrl+Alt+N", "composer.compact": "Ctrl+Alt+C" };
  const dispose = installShortcutHints({
    labelFor: (command) => labels[command],
    subscribe: (listener) => {
      notify = listener;
      return () => { notify = () => {}; };
    },
    root: globalThis.document,
  });
  try {
    assert.equal(existing.title(), "New (Ctrl+Alt+N)", "the first scan binds what is already there");
    assert.equal(plain.title(), "Untouched", "elements without the attribute are never touched");

    // A later element (React render, extension DOM) is found through the observer.
    const addedNode = new FakeElement({});
    addedNode.children = [added];
    addedNode.querySelectorAll = () => [added];
    observers[0].callback([{ type: "childList", addedNodes: [addedNode] }]);
    assert.equal(added.title(), "Compact (Ctrl+Alt+C)");

    // A registry change rewrites every bound title at once.
    labels["core.session.new"] = "Ctrl+Alt+S";
    notify();
    assert.equal(existing.title(), "New (Ctrl+Alt+S)");

    // Removing the attribute gives the page its title back.
    existing.removeAttribute(SHORTCUT_HINT_ATTR);
    observers[0].callback([{ type: "attributes", target: existing, attributeName: SHORTCUT_HINT_ATTR }]);
    assert.equal(existing.title(), "New");
  } finally {
    dispose();
    assert.equal(observers[0].disconnected, true, "the last disposer disconnects the observer");
    globalThis.MutationObserver = previousMutationObserver;
    globalThis.document = previousDocument;
    forgetShortcutHint(existing);
  }
});