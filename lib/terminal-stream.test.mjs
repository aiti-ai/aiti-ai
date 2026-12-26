import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../", import.meta.url)) } });
const { createTerminalStream } = await jiti.import("./terminal-stream.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const sources = [];
  const stream = createTerminalStream((url) => {
    const source = { url, closed: false, close() { this.closed = true; } };
    sources.push(source);
    return source;
  }, () => true);
  const listener = (log, offset) => ({
    offset: () => offset,
    open: () => log.push("open"),
    event: (event) => log.push(event.type),
    down: () => log.push("down"),
  });
  return { sources, stream, listener };
}

test("terminals share one stream, reopened with their offsets when the set changes", async () => {
  const { sources, stream, listener } = harness();
  const a = [], b = [];
  stream.subscribe("a", listener(a, 7));
  stream.subscribe("b", listener(b, undefined));
  await tick();
  assert.equal(sources.length, 1, "a burst opens once");
  assert.deepEqual(new URL(sources[0].url, "http://x").searchParams.getAll("t"), ["a:7", "b"]);
  sources[0].onopen();
  sources[0].onmessage({ data: JSON.stringify({ id: "b", type: "output", data: "x", offset: 1 }) });
  assert.deepEqual([a, b], [["open"], ["open", "output"]]);

  const closeC = stream.subscribe("c", listener([], undefined));
  await tick();
  assert.equal(sources[0].closed, true);
  sources[1].onopen();
  assert.deepEqual([a, b], [["open"], ["open", "output"]], "an attached terminal is not told it reconnected");

  closeC();
  stream.subscribe("b", listener(b, 1))();
  stream.subscribe("a", listener(a, 7))();
  await tick();
  assert.equal(sources.length, 2);
  assert.equal(sources[1].closed, true, "the last terminal gone closes the stream");
});

test("a dropped stream reports down and reopens by itself", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sources, stream, listener } = harness();
  const a = [];
  stream.subscribe("a", listener(a, 3));
  await tick();
  sources[0].onopen();
  sources[0].onerror();
  assert.equal(sources[0].closed, true, "never the browser's own retry with stale offsets");
  t.mock.timers.tick(2_000);
  sources[1].onopen();
  assert.deepEqual(a, ["open", "down", "open"]);
});

test("the default stream carries frames over the event bus and replays the snapshot before queued live frames", async (t) => {
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  let handler;
  let subscribedTypes;
  const closedSubscriptions = [];
  let releaseSnapshot;
  const fetched = [];
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    __piEventBus: {
      subscribeTopics(nextHandler, types) {
        handler = nextHandler;
        subscribedTypes = types;
        return { ready: Promise.resolve(), off: () => closedSubscriptions.push(types) };
      },
    },
  };
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    await new Promise((resolve) => { releaseSnapshot = resolve; });
    return new Response(JSON.stringify({
      output: { type: "output", data: "history", offset: 5, reset: true },
      exited: false,
      exitCode: null,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  });

  const stream = createTerminalStream(undefined, () => true);
  const log = [];
  const unsubscribe = stream.subscribe("term1", {
    offset: () => 3,
    open: () => log.push("open"),
    event: (event) => log.push(`${event.type}:${"data" in event ? event.data : ""}`),
    down: () => log.push("down"),
  });
  await tick();
  assert.deepEqual(log, ["open"]);
  assert.deepEqual(subscribedTypes, ["terminal-term1"]);
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /\/api\/terminal\/term1\/buffered\?after=3$/);

  handler({ type: "terminal-term1", evt: "output", data: "live", offset: 9 });
  handler({ type: "terminal-term1", evt: "output", data: "live2", offset: 12 });
  await Promise.resolve();
  assert.deepEqual(log, ["open"], "live frames wait for the snapshot");
  releaseSnapshot();
  await tick();
  assert.deepEqual(log, ["open", "output:history", "output:live", "output:live2"]);

  unsubscribe();
  await tick();
  assert.equal(closedSubscriptions.length, 1, "closing the last terminal closes the bus subscription");
});
