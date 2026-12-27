import test from "node:test";
import assert from "node:assert/strict";
import { piWebToastService as svc, getToasts, dismissToast, pauseToast, resumeToast, subscribeToasts } from "./pi-web-toast-store.ts";

/** The store is a module singleton; each test starts from an empty queue. */
function drain() {
  for (const toast of getToasts()) dismissToast(toast.id);
}

test("show: plain vs structured; tone, detail and actions are kept", () => {
  drain();
  const plainId = svc.show("hello", { ms: 0 });
  const plain = getToasts().find((t) => t.id === plainId);
  assert.ok(plain);
  assert.equal(plain.structured, undefined);
  assert.equal(plain.tone, undefined);

  const action = { id: "undo", label: "Undo", onClick: () => {} };
  const structuredId = svc.show("archived", { ms: 0, tone: "warn", detail: "session name", actions: [action] });
  const structured = getToasts().find((t) => t.id === structuredId);
  assert.ok(structured);
  assert.equal(structured.structured, true);
  assert.equal(structured.tone, "warn");
  assert.equal(structured.detail, "session name");
  assert.deepEqual(structured.actions, [action]);

  // Actions alone make a toast structured (they need the multi-line layout).
  const actionsOnly = svc.show("act", { ms: 0, actions: [action] });
  assert.equal(getToasts().find((t) => t.id === actionsOnly)?.structured, true);

  drain();
  assert.equal(getToasts().length, 0);
});

test("default durations: plain 3s, structured 6s, error 10s", () => {
  drain();
  const plain = svc.show("plain");
  const structured = svc.show("structured", { tone: "success" });
  const error = svc.show("error", { tone: "error" });
  const msOf = (id) => getToasts().find((t) => t.id === id)?.ms;
  assert.equal(msOf(plain), 3000);
  assert.equal(msOf(structured), 6000);
  assert.equal(msOf(error), 10000);
  drain();
});

test("dismiss removes one toast and leaves the rest", () => {
  drain();
  const a = svc.show("a", { ms: 0 });
  const b = svc.show("b", { ms: 0 });
  dismissToast(a);
  assert.deepEqual(getToasts().map((t) => t.id), [b]);
  dismissToast(a); // harmless when it does not exist
  drain();
});

test("pause holds the countdown; resume restarts it in full", (t) => {
  drain();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = svc.show("timed", { ms: 1000, tone: "info" });
  t.mock.timers.tick(400);
  pauseToast(id);
  t.mock.timers.tick(5000);
  assert.ok(getToasts().some((x) => x.id === id), "still there while paused");
  resumeToast(id);
  t.mock.timers.tick(999);
  assert.ok(getToasts().some((x) => x.id === id), "not yet dismissed");
  t.mock.timers.tick(1);
  assert.ok(!getToasts().some((x) => x.id === id), "gone after the full duration");
  t.mock.timers.reset();
});

test("subscribers hear adds and dismissals; unsubscribing stops them", () => {
  drain();
  let calls = 0;
  const off = subscribeToasts(() => { calls += 1; });
  const id = svc.show("x", { ms: 0 });
  assert.ok(calls >= 1);
  const afterAdd = calls;
  dismissToast(id);
  assert.ok(calls > afterAdd);
  off();
  const afterOff = calls;
  svc.show("y", { ms: 0 });
  assert.equal(calls, afterOff);
  drain();
});
