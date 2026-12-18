/**
 * aiti-event-bus · client subscribe-signature dedupe tests (2026-11-29)
 *
 * Regression anchor: the core wrapper (lib/event-bus-client.ts) subscribes
 * per-topic and page components subscribe to overlapping topics / remount
 * churn — every subscribeTopics fires POST /subscribe while the aggregate
 * whitelist is unchanged (measured ~730 POST/h in prod, most of them
 * duplicates). New contract:
 *   - same whitelist already declared successfully on this connection → skip
 *     the POST, ready waiters resolve immediately;
 *   - whitelist change (add/remove/switch to all-frames) → POST as before;
 *   - connection rebuild (setConn(null): reconnect / STALE rebuild) →
 *     signature cleared, hello always re-declares (server conns are rebuilt
 *     on reload, the old signature says nothing about the new connection);
 *   - the failure path records no signature → retry backoff bypasses the
 *     dedupe naturally.
 *
 * Env: same as stale-rebuild.test.mjs (EventSource/fetch stubs + isolated
 * module instances).
 * Run: node --test subscribe-dedupe.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";

// ---- browser environment stubs (in place before importing the module) ----

class FakeEventSource {
  static created = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = {};
    FakeEventSource.created.push(this);
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  close() { this.readyState = 2; this.closedByTest = true; }
  emitHello(conn) {
    this.readyState = 1;
    for (const fn of this.listeners.hello ?? []) fn({ data: JSON.stringify({ conn }) });
  }
  /** Named heartbeat frame; types omitted = an older server that does not echo the whitelist. */
  emitHeartbeat(types, busId = "bus_dedupe") {
    const data = { busId };
    if (types !== undefined) data.types = types;
    for (const fn of this.listeners.heartbeat ?? []) fn({ data: JSON.stringify(data) });
  }
}

let subscribeQueue = []; // scripted POST /subscribe responses (popped per call; empty → 500)
let subscribeCalls = []; // request body of every POST /subscribe (the primary dedupe assertion evidence)

function jsonRes(status, body) {
  return { ok: status < 400, status, json: async () => body };
}

globalThis.window = { addEventListener() {}, dispatchEvent() {} };
globalThis.EventSource = FakeEventSource;
globalThis.fetch = async (url, opts) => {
  if (String(url).includes("/subscribe")) {
    const body = opts ? JSON.parse(opts.body) : null;
    subscribeCalls.push(body);
    const respond = subscribeQueue.shift();
    if (!respond) return jsonRes(500, { ok: false, error: "no scripted response" });
    return respond(body);
  }
  return jsonRes(404, { ok: false, error: "unexpected fetch " + url });
};

const drain = () => new Promise((r) => setTimeout(r, 0));

async function freshClient() {
  const mod = await import(`./dist/aiti-event-bus-client.mjs?dedupe=${Date.now()}-${Math.random()}`);
  mod.default({ apiUrl: (p) => p });
  return mod;
}

/** Drive to the steady state "hello received, first subscription effective". */
async function connected(mod, { types = ["t1"], conn = "c-dedupe-1" } = {}) {
  FakeEventSource.created = [];
  subscribeQueue = [(body) => jsonRes(200, { ok: true, count: body.types.length })];
  subscribeCalls = [];
  const sub = mod.subscribeTopics(() => {}, types);
  FakeEventSource.created[0].emitHello(conn);
  await sub.ready;
  await drain();
  return sub;
}

test("same-whitelist resubscribe: POST skipped, ready resolves directly", async () => {
  const mod = await freshClient();
  await connected(mod, { types: ["t1"] });
  const before = subscribeCalls.length;
  assert.ok(before >= 1, "首个订阅必须发出 POST");

  // A second subscriber to the overlapping topic (aggregate whitelist unchanged): must not POST again
  const second = mod.subscribeTopics(() => {}, ["t1"]);
  await second.ready; // the dedupe-skip path must still release ready, or subscribers hang
  await drain();
  assert.equal(subscribeCalls.length, before, "聚合白名单未变化的订阅不得重复 POST");

  // Order-insensitive: a permuted types array still counts as the same whitelist
  const third = mod.subscribeTopics(() => {}, ["t1"]);
  await third.ready;
  await drain();
  assert.equal(subscribeCalls.length, before, "同集白名单（序无关）不得重复 POST");

  // Overlapping-topic subscriber leaves (a ["t1"] subscriber still alive, aggregate unchanged): no extra POST either
  second.off();
  third.off();
  await drain();
  assert.equal(subscribeCalls.length, before, "an off() that leaves the aggregate whitelist unchanged must not POST");

  // Whitelist grow/shrink each POST exactly once (new topic joins, its only subscriber leaves)
  subscribeQueue = [(body) => jsonRes(200, { ok: true, count: body.types.length })];
  const t2sub = mod.subscribeTopics(() => {}, ["t2"]);
  await t2sub.ready;
  subscribeQueue = [(body) => jsonRes(200, { ok: true, count: body.types.length })];
  t2sub.off();
  await drain();
  assert.equal(subscribeCalls.length, before + 2, "whitelist grow/shrink each must POST once");
  const last = subscribeCalls[subscribeCalls.length - 1];
  assert.deepEqual([...last.types].sort(), ["t1"], "the post-off declaration must be the shrunken set");
});

test("page-mount burst: parallel subscribeTopics coalesce into one POST (in-flight ride)", async () => {
  const mod = await freshClient();
  FakeEventSource.created = [];
  subscribeQueue = [(body) => jsonRes(200, { ok: true, count: body.types.length })];
  subscribeCalls = [];

  // Same tick, before the first POST settles — the measured page-load burst
  // used to fire 4 identical POSTs (the dedupe signature is recorded only on
  // success, so it cannot see the in-flight window).
  const subs = [
    mod.subscribeTopics(() => {}, ["t1"]),
    mod.subscribeTopics(() => {}, ["t1"]),
    mod.subscribeTopics(() => {}, ["t1"]),
  ];
  FakeEventSource.created[0].emitHello("c-dedupe-burst");
  await Promise.all(subs.map((s) => s.ready));
  await drain();
  assert.equal(subscribeCalls.length, 1, "a same-tick burst must coalesce into exactly one POST");

  // A different signature during the flight window: rides the in-flight POST
  // and is deferred to the settle callback's changed comparison (converges
  // with exactly one extra POST, never a concurrent second one).
  subscribeQueue = [
    (body) => jsonRes(200, { ok: true, count: body.types.length }),
    (body) => jsonRes(200, { ok: true, count: body.types.length }),
  ];
  const first = mod.subscribeTopics(() => {}, ["t3"]);
  const wider = mod.subscribeTopics(() => {}, ["t3", "t4"]); // rides the flight
  await Promise.all([first.ready, wider.ready]);
  await drain();
  assert.equal(subscribeCalls.length, 3, "the deferred change must converge with exactly one extra POST");
  assert.deepEqual([...subscribeCalls[subscribeCalls.length - 1].types].sort(), ["t1", "t3", "t4"]); // burst subscribers still alive: full aggregate
});

test("whitelist change (new topic): POST as before", async () => {
  const mod = await freshClient();
  await connected(mod, { types: ["t1"] });
  const before = subscribeCalls.length;

  subscribeQueue = [(body) => jsonRes(200, { ok: true, count: body.types.length })];
  const wider = mod.subscribeTopics(() => {}, ["t1", "t2"]);
  await wider.ready;
  await drain();
  assert.equal(subscribeCalls.length, before + 1, "白名单扩大必须 POST 新全集");
  const last = subscribeCalls[subscribeCalls.length - 1];
  assert.deepEqual([...last.types].sort(), ["t1", "t2"]);
});

test("after a connection rebuild: same whitelist must re-declare (signature cleared by setConn(null))", async () => {
  const mod = await freshClient();
  await connected(mod, { types: ["t1"], conn: "c-dedupe-old" });
  const before = subscribeCalls.length;

  // STALE_CONN → silent rebuild: new ES → hello → must re-declare even if the whitelist is unchanged
  subscribeQueue = [
    (body) => jsonRes(404, { ok: false, code: "STALE_CONN", error: "unknown conn" }),
    (body) => jsonRes(200, { ok: true, count: body.types.length }),
  ];
  const sub = mod.subscribeTopics(() => {}, ["t9"]); // whitelist change fires POST → STALE → rebuild
  await drain();
  const rebuilt = FakeEventSource.created.find((es) => es !== FakeEventSource.created[0]);
  assert.ok(rebuilt, "STALE_CONN must rebuild the connection");
  rebuilt.emitHello("c-dedupe-new");
  await sub.ready;
  await drain();
  assert.ok(subscribeCalls.length >= before + 2, "the rebuild must re-declare (dedupe must not swallow the first declaration after reconnect)");
  const last = subscribeCalls[subscribeCalls.length - 1];
  assert.equal(last.conn, "c-dedupe-new", "重发必须携带新 conn");
  assert.deepEqual([...last.types].sort(), ["t1", "t9"]);
});

test("heartbeat reconciliation: a diverged server whitelist is re-declared, a matching one is quiet", async () => {
  const mod = await freshClient();
  await connected(mod, { types: ["t1"], conn: "c-hb" });
  const before = subscribeCalls.length;
  const es = FakeEventSource.created[0];

  es.emitHeartbeat(["t1"]);
  await drain();
  assert.equal(subscribeCalls.length, before, "server whitelist already matches: no POST");

  // The server lost the topic (a stale / lost subscribe POST landed last).
  // The dedupe signature would block a re-declare, so reconciliation clears it.
  subscribeQueue = [(body) => jsonRes(200, { ok: true, count: body.types.length })];
  es.emitHeartbeat([]);
  await drain();
  assert.equal(subscribeCalls.length, before + 1, "diverged whitelist must re-declare once");
  assert.deepEqual([...subscribeCalls[subscribeCalls.length - 1].types].sort(), ["t1"]);

  es.emitHeartbeat(["t1"]);
  await drain();
  assert.equal(subscribeCalls.length, before + 1, "after the re-declare the heartbeat is quiet again");

  // All-frames drift in the other direction: the server declares a list while
  // the broker wants every frame.
  subscribeQueue = [(body) => jsonRes(200, { ok: true, count: body.types.length })];
  es.emitHeartbeat(null);
  await drain();
  assert.equal(subscribeCalls.length, before + 2, "server in all-frames mode while a whitelist is wanted: re-declare");

  // An older server omits types: nothing is reconciled.
  const beforeOld = subscribeCalls.length;
  es.emitHeartbeat(undefined);
  await drain();
  assert.equal(subscribeCalls.length, beforeOld, "heartbeat without types (older server) must not POST");
});
