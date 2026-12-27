import test from "node:test";
import assert from "node:assert/strict";
import { createWidgetInteractionChannel, toWidgetInput, widgetInteractionEnabled } from "../server/widget-interaction-channel.ts";

test("enabled by env", () => {
  assert.equal(widgetInteractionEnabled({}), false);
  assert.equal(widgetInteractionEnabled({ AITI_VS_WIDGET_INTERACTION: "1" }), true);
  assert.equal(widgetInteractionEnabled({ AITI_VS_WIDGET_INTERACTION: "true" }), true);
  assert.equal(widgetInteractionEnabled({ AITI_VS_WIDGET_INTERACTION: "no" }), false);
});

test("maps confirm/choose/input", () => {
  const confirm = toWidgetInput({ id: "i1", kind: "confirm", prompt: "Proceed?", detail: "step 3", timeoutSec: 15 });
  assert.equal(confirm.kind, "confirm");
  assert.equal(confirm.message, "Proceed?");
  assert.equal(confirm.timeoutMs, 15000);
  assert.equal(confirm.actions?.length, 2);
  const choose = toWidgetInput({ id: "i2", kind: "choose", prompt: "Pick", options: ["A", "B"] });
  assert.equal(choose.kind, "choose");
  assert.deepEqual(choose.options?.map((o) => o.label), ["A", "B"]);
  const input = toWidgetInput({ id: "i3", kind: "input", prompt: "Name" });
  assert.equal(input.kind, "input");
  assert.ok(input.input);
});

function fakeModule({ spot = { x: 900, y: 40 } } = {}) {
  let currentSpot = spot;
  const pending = new Map();
  const serverOptions = [];
  const windows = [];
  const placements = [];
  return {
    InteractionBroker: class {
      open(input) {
        const id = `w-${pending.size + 1}`;
        let resolve;
        const result = new Promise((r) => { resolve = r; });
        pending.set(id, { input, resolve });
        return { id, result };
      }
      cancel(id) { return pending.delete(id); }
    },
    startInteractionServer: async (options) => { serverOptions.push(options); return { url: "http://127.0.0.1:1/", close: async () => {} }; },
    InteractionWidgetWindow: class {
      constructor(options) { this.options = options; this.moves = []; windows.push(this); }
      async open() { return true; }
      move(x, y) { this.moves.push([x, y]); return true; }
      async close() {}
    },
    placeOutside(avoid, size, options) { placements.push({ avoid, size, options }); return currentSpot; },
    _setSpot(next) { currentSpot = next; },
    _pending: pending,
    _windows: windows,
    _placements: placements,
    _serverOptions: serverOptions,
  };
}

test("ask resolves through the widget broker", async () => {
  const module = fakeModule();
  const channel = createWidgetInteractionChannel({ loadModule: async () => module, openWindow: false });
  const asked = channel.ask({ id: "i1", kind: "confirm", prompt: "Go?" });
  await new Promise((r) => setTimeout(r, 10));
  const [id, entry] = [...module._pending.entries()][0];
  assert.equal(entry.input.kind, "confirm");
  entry.resolve({ status: "answered", approved: true });
  assert.deepEqual(await asked, { approved: true, value: undefined });
  assert.equal(channel.status().state, "ready");
  channel.cancel(id);
});

test("a missing package degrades to panel confirmations", async () => {
  const channel = createWidgetInteractionChannel({ loadModule: async () => { throw new Error("not installed"); }, openWindow: false });
  assert.equal(await channel.ask({ id: "i1", kind: "confirm", prompt: "Go?" }), null);
  assert.equal(channel.status().state, "unavailable");
  assert.match(channel.status().reason || "", /not installed/);
});

test("ask places the window outside the recording rect", async () => {
  const module = fakeModule({ spot: { x: 1000, y: 50 } });
  const channel = createWidgetInteractionChannel({ loadModule: async () => module });
  const capture = { x: 0, y: 0, width: 960, height: 720 };
  const first = channel.ask({ id: "i1", kind: "confirm", prompt: "Go?" }, { avoid: capture });
  await new Promise((r) => setTimeout(r, 20));
  const [win] = module._windows;
  assert.deepEqual(module._placements[0].avoid, capture);
  assert.equal(win.options.x, 1000);
  assert.equal(win.options.y, 50);
  assert.equal(win.options.width, 560);
  // Pinned size: auto-fit would grow the card back into the capture rect.
  assert.equal(module._serverOptions[0].autosize, false);
  const [, entry] = [...module._pending.entries()].at(-1);
  entry.resolve({ status: "answered", approved: false });
  assert.deepEqual(await first, { approved: false, value: undefined });

  // A different capture rect moves the same window instead of opening another one.
  module._placements.length = 0;
  module._setSpot({ x: 1100, y: 60 });
  const second = channel.ask({ id: "i2", kind: "confirm", prompt: "Again?" }, { avoid: { x: 0, y: 0, width: 1200, height: 800 } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(module._windows.length, 1);
  assert.deepEqual(win.moves, [[1100, 60]]);
  const [, next] = [...module._pending.entries()].at(-1);
  next.resolve({ status: "answered", approved: true });
  assert.deepEqual(await second, { approved: true, value: undefined });
});

test("ask without a capture rect keeps the default window position", async () => {
  const module = fakeModule();
  const channel = createWidgetInteractionChannel({ loadModule: async () => module });
  const asked = channel.ask({ id: "i1", kind: "confirm", prompt: "Go?" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(module._placements.length, 0);
  const [win] = module._windows;
  assert.equal(win.options.x, undefined);
  const [, entry] = [...module._pending.entries()][0];
  entry.resolve({ status: "answered", approved: true });
  await asked;
});
