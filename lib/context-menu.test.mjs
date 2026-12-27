import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  contextMenuAnchor,
  createLongPress,
  dispatchContextMenuEnrich,
  isTextEntryTarget,
  hasTextSelection,
  selectedText,
  LONG_PRESS_MS,
  LONG_PRESS_MOVE_TOLERANCE,
  CONTEXT_MENU_EVENT,
} = await createJiti(import.meta.url).import("./context-menu.ts");

function fakeTimers() {
  let nextId = 0;
  const pending = new Map();
  return {
    setTimer(callback) {
      const id = ++nextId;
      pending.set(id, callback);
      return id;
    },
    clearTimer(id) {
      pending.delete(id);
    },
    fire() {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
    },
    get size() {
      return pending.size;
    },
  };
}

function rectElement(rect) {
  return { getBoundingClientRect: () => rect };
}

test("a pointer position anchors at the point", () => {
  assert.deepEqual(contextMenuAnchor({ clientX: 120, clientY: 80 }), { kind: "point", x: 120, y: 80 });
});

test("the keyboard's context-menu key (0,0) anchors on the element's rect", () => {
  const element = rectElement({ left: 10, top: 20, right: 110, bottom: 50 });
  assert.deepEqual(contextMenuAnchor({ clientX: 0, clientY: 0 }, element), {
    kind: "rect",
    rect: { left: 10, top: 20, right: 110, bottom: 50 },
    align: "start",
  });
  // No element to hang it on: the point (the viewport corner) is all there is.
  assert.deepEqual(contextMenuAnchor({ clientX: 0, clientY: 0 }), { kind: "point", x: 0, y: 0 });
});

test("long press fires once after the delay", () => {
  const timers = fakeTimers();
  let fired = 0;
  const press = createLongPress({ onTrigger: () => { fired += 1; }, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  press.start(10, 10);
  assert.equal(press.active, true);
  timers.fire();
  assert.equal(fired, 1);
  assert.equal(press.active, false);
  // A second fire of the same timer cannot happen: the handle was cleared.
  timers.fire();
  assert.equal(fired, 1);
});

test("long press is cancelled by movement past the tolerance, release or cancel", () => {
  const timers = fakeTimers();
  let fired = 0;
  const press = createLongPress({ onTrigger: () => { fired += 1; }, setTimer: timers.setTimer, clearTimer: timers.clearTimer });

  press.start(0, 0);
  press.move(LONG_PRESS_MOVE_TOLERANCE, LONG_PRESS_MOVE_TOLERANCE); // within: still armed
  assert.equal(press.active, true);
  press.move(LONG_PRESS_MOVE_TOLERANCE + 1, 0); // past: a scroll or drag
  assert.equal(press.active, false);
  timers.fire();
  assert.equal(fired, 0);

  press.start(0, 0);
  press.end();
  timers.fire();
  assert.equal(fired, 0);

  press.start(0, 0);
  press.cancel();
  press.cancel(); // idempotent
  timers.fire();
  assert.equal(fired, 0);
});

test("the default long-press delay and tolerance are exported constants", () => {
  assert.equal(LONG_PRESS_MS, 500);
  assert.equal(LONG_PRESS_MOVE_TOLERANCE, 8);
  const timers = fakeTimers();
  const delays = [];
  const press = createLongPress({
    onTrigger: () => {},
    setTimer: (callback, ms) => { delays.push(ms); return timers.setTimer(callback); },
    clearTimer: timers.clearTimer,
  });
  press.start(1, 1);
  assert.deepEqual(delays, [LONG_PRESS_MS]);
});

test("the enrichment event lets listeners append items or take the surface over", () => {
  assert.equal(CONTEXT_MENU_EVENT, "pi-web:contextmenu");
  const target = new EventTarget();
  const items = [{ type: "item", id: "host", label: "Host", onSelect: () => {} }];
  const detail = {
    surface: "message",
    items,
    subject: null,
    add(added) { items.push(...added); },
  };
  const appended = [];
  target.addEventListener(CONTEXT_MENU_EVENT, (event) => {
    appended.push(event.detail.surface);
    event.detail.add([{ type: "item", id: "ext", label: "Extension", onSelect: () => {} }]);
  });
  assert.equal(dispatchContextMenuEnrich(detail, target), false);
  assert.deepEqual(appended, ["message"]);
  assert.deepEqual(items.map((item) => item.id), ["host", "ext"]);

  target.addEventListener(CONTEXT_MENU_EVENT, (event) => event.preventDefault());
  assert.equal(dispatchContextMenuEnrich(detail, target), true);
});

test("text-entry targets are recognised by tag and input type", () => {
  assert.equal(isTextEntryTarget(null), false);
  assert.equal(isTextEntryTarget({ tagName: "DIV" }), false);
  assert.equal(isTextEntryTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(isTextEntryTarget({ tagName: "INPUT", type: "text" }), true);
  assert.equal(isTextEntryTarget({ tagName: "INPUT", type: "search" }), true);
  assert.equal(isTextEntryTarget({ tagName: "INPUT", type: "checkbox" }), false);
  assert.equal(isTextEntryTarget({ tagName: "INPUT", type: "button" }), false);
  assert.equal(isTextEntryTarget({ tagName: "DIV", isContentEditable: true }), true);
});

test("selection helpers are safe without a browser window", () => {
  assert.equal(hasTextSelection(), false);
  assert.equal(selectedText(), "");
});
