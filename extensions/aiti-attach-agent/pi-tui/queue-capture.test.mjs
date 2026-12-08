/**
 * The queue capture wraps pi's own InteractiveMode methods. That is the one place this
 * extension touches another program's internals, so the safety contract is pinned here:
 * the wrapped method must behave EXACTLY like the original (return value, thrown error,
 * receiver, arguments), and nothing the capture does may escape into pi's repaint.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-attach-agent/pi-tui/queue-capture.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("./pi-web-bridge.ts", import.meta.url), "utf8");
const start = src.indexOf("export function patchQueueCaptureMethods(");
assert.ok(start >= 0, "patchQueueCaptureMethods must exist in the bridge source");
const end = src.indexOf("\nfunction installQueueCapture(", start);
assert.ok(end > start, "patchQueueCaptureMethods must be complete");
const js = stripTypeScriptTypes(src.slice(start, end).replace(/^export /, ""), { mode: "strip" });
const patchQueueCaptureMethods = new Function(`${js}; return patchQueueCaptureMethods;`)();

/** pi's shape: a class whose repaint methods read/mutate `this.session`. */
function fakeProto() {
  const proto = {
    rows: [],
    getAllQueuedMessages() {
      return { steering: [...this.rows], followUp: [] };
    },
    updatePendingMessagesDisplay(extra) {
      this.rows = ["painted", extra];
      return "painted:" + extra;
    },
  };
  return proto;
}

test("wrapped methods keep the original return value, receiver and arguments", () => {
  const proto = fakeProto();
  patchQueueCaptureMethods(proto, { onInstance() {}, onState() {} });
  const instance = Object.create(proto);
  instance.session = { getSteeringMessages: () => [], clearQueue: () => ({ steering: [], followUp: [] }) };
  assert.deepEqual(instance.getAllQueuedMessages(), { steering: [], followUp: [] });
  assert.equal(instance.updatePendingMessagesDisplay("x"), "painted:x");
  assert.deepEqual(instance.rows, ["painted", "x"], "the original body still ran on the real receiver");
});

test("a throwing original still throws the same error (we never swallow pi's behaviour)", () => {
  const proto = fakeProto();
  proto.updatePendingMessagesDisplay = function () { throw new Error("pi's own failure"); };
  patchQueueCaptureMethods(proto, { onInstance() {}, onState() {} });
  const instance = Object.create(proto);
  instance.session = { getSteeringMessages: () => [], clearQueue: () => ({ steering: [], followUp: [] }) };
  assert.throws(() => instance.updatePendingMessagesDisplay("x"), /pi's own failure/);
});

test("a failure in the capture itself never reaches pi", () => {
  const proto = fakeProto();
  patchQueueCaptureMethods(proto, {
    onInstance() { throw new Error("capture exploded"); },
    onState() { throw new Error("state exploded"); },
  });
  const instance = Object.create(proto);
  instance.session = { getSteeringMessages: () => [], clearQueue: () => ({ steering: [], followUp: [] }) };
  assert.doesNotThrow(() => instance.updatePendingMessagesDisplay("y"));
  assert.equal(instance.updatePendingMessagesDisplay("y"), "painted:y");
});

test("an instance without a session is passed through untouched", () => {
  const proto = fakeProto();
  const seen = [];
  patchQueueCaptureMethods(proto, { onInstance: (i) => seen.push(i), onState() {} });
  const instance = Object.create(proto);
  instance.updatePendingMessagesDisplay("z");
  assert.deepEqual(seen, [], "no session yet → nothing captured");
});

test("swapping the session on the same instance is reported (new / resume)", () => {
  const proto = fakeProto();
  const seen = [];
  patchQueueCaptureMethods(proto, { onInstance: (i) => seen.push(i.session.id), onState() {} });
  const instance = Object.create(proto);
  instance.session = { id: "a" };
  instance.updatePendingMessagesDisplay("1");
  instance.session = { id: "b" };
  instance.updatePendingMessagesDisplay("2");
  assert.deepEqual(seen, ["a", "b"], "the current session is read on every call, never pinned");
});

test("non-writable methods and already-wrapped prototypes are left alone", () => {
  const frozen = fakeProto();
  Object.defineProperty(frozen, "updatePendingMessagesDisplay", { writable: false, value: frozen.updatePendingMessagesDisplay });
  const r1 = patchQueueCaptureMethods(frozen, { onInstance() {}, onState() {} });
  assert.deepEqual(r1.skipped, ["updatePendingMessagesDisplay"]);
  assert.equal(frozen.__aitiQueueCapture, true, "the wrappable one is still installed");

  const again = patchQueueCaptureMethods(frozen, { onInstance() {}, onState() {} });
  assert.deepEqual(again.patched, [], "second load must not double-wrap");
});

test("a failing capture latches once instead of running on every repaint", () => {
  const proto = fakeProto();
  let attempts = 0;
  let states = [];
  patchQueueCaptureMethods(proto, {
    onInstance() { attempts += 1; throw new Error("boom"); },
    onState(s) { states.push(s); },
  });
  const instance = Object.create(proto);
  instance.session = { id: "x" };
  for (let i = 0; i < 5; i += 1) instance.updatePendingMessagesDisplay(String(i));
  assert.equal(attempts, 1, "the capture is attempted once, then latched off");
  assert.deepEqual(states, ["capture-error"]);
  assert.deepEqual(instance.rows, ["painted", "4"], "pi's own method kept running");
});
