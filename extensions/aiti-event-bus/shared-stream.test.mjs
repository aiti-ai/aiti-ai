/**
 * aiti-event-bus · client host shared-stream transport test.
 *
 * When the host ctx exposes openEventStream (scheme A: one physical /api/streams
 * SharedWorker connection for agent streams, terminal and the bus), the broker must
 * open its SSE through it instead of constructing a direct EventSource.
 */
import test from "node:test";
import assert from "node:assert/strict";

class HostStreamSource {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = {};
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  close() { this.readyState = 2; }
  emitHello(conn) {
    this.readyState = 1;
    for (const fn of this.listeners.hello ?? []) fn({ data: JSON.stringify({ conn }) });
  }
}

globalThis.window = { addEventListener() {}, dispatchEvent() {} };
globalThis.EventSource = class {
  constructor(url) {
    throw new Error(`direct EventSource must not be used when host openEventStream exists: ${url}`);
  }
};
const subscribeBodies = [];
globalThis.fetch = async (url, opts) => {
  if (String(url).includes("/subscribe")) {
    subscribeBodies.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, count: 1 }) };
  }
  return { ok: false, status: 404, json: async () => ({ ok: false }) };
};

const drain = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the bus SSE opens through the host shared event stream", async () => {
  const opened = [];
  let source = null;
  const mod = await import(`./dist/aiti-event-bus-client.mjs?shared=${Date.now()}-${Math.random()}`);
  mod.default({
    apiUrl: (path) => path,
    openEventStream: (url) => {
      opened.push(url);
      source = new HostStreamSource(url);
      return source;
    },
  });
  const ready = mod.subscribeTopics(() => {}, ["t1"]).ready.then(() => "ready", (e) => `error:${e.message}`);
  await drain();
  assert.deepEqual(opened, ["/api/extensions/aiti-event-bus/events"]);
  assert.ok(source, "host openEventStream returned the stream");
  source.emitHello("conn-host");
  await drain();
  await drain();
  assert.equal(await ready, "ready");
  assert.deepEqual(subscribeBodies.at(-1), { conn: "conn-host", types: ["t1"] });
});
