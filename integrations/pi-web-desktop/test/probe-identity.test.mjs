import assert from "node:assert/strict";
import test from "node:test";
import { probePiWeb, waitUntilReachable } from "../src/profiles.mjs";

const DEV = "http://127.0.0.1:30142/dev/";
const noRequest = async () => {
  throw new Error("must not send an HTTP request");
};

test("nothing accepting on the port is down, without an HTTP request", async () => {
  assert.equal(await probePiWeb(DEV, { tcp: async () => false, request: noRequest }), "down");
});

test("api/ping answering {ok:true} identifies pi-web (basePath respected)", async () => {
  const asked = [];
  const identity = await probePiWeb(DEV, {
    tcp: async () => true,
    request: async (ping) => {
      asked.push(ping.href);
      return { status: 200, body: JSON.stringify({ ok: true }) };
    },
  });
  assert.equal(identity, "pi-web");
  assert.deepEqual(asked, ["http://127.0.0.1:30142/dev/api/ping"]);
  assert.equal(await probePiWeb("http://127.0.0.1:30141", { tcp: async () => true, request: async () => ({ status: 200, body: '{"ok":true}' }) }), "pi-web");
});

test("another service on the port is foreign", async () => {
  const html = { tcp: async () => true, request: async () => ({ status: 200, body: "<html>it works</html>" }) };
  assert.equal(await probePiWeb(DEV, html), "foreign");
  assert.equal(await probePiWeb(DEV, { tcp: async () => true, request: async () => ({ status: 404, body: "not found" }) }), "foreign");
  assert.equal(await probePiWeb(DEV, { tcp: async () => true, request: async () => ({ status: 200, body: '{"ok":false}' }) }), "foreign");
});

test("no verdict (timeout, connection error, proxy redirect, auth, 5xx) stays attachable", async () => {
  const cases = [
    { error: Object.assign(new Error("probe timeout"), { name: "TimeoutError" }) },
    { error: new Error("ECONNRESET") },
    { status: 302, body: "" },
    { status: 401, body: "" },
    { status: 403, body: "" },
    { status: 503, body: "" },
  ];
  for (const result of cases) {
    assert.equal(await probePiWeb(DEV, { tcp: async () => true, request: async () => result }), "unknown", JSON.stringify(result));
  }
});

test("an unparsable URL is not a verdict either", async () => {
  assert.equal(await probePiWeb("not a url", { tcp: async () => true, request: noRequest }), "unknown");
});

test("the attach wait only resolves on pi-web or no verdict, never on a TCP-open foreign port", async () => {
  const dev = { profile: "dev", url: DEV };
  // TCP says up (true), identity says foreign (false): the wait must give up.
  const foreign = await waitUntilReachable([dev], {
    waitMs: 0,
    sleep: async () => {},
    probe: async () => false,
  }).catch((error) => error.message);
  assert.match(foreign, /no reachable instance \(dev\)/);
  // An identity-aware probe that accepts "unknown" lets a cold dev server through.
  const cold = await waitUntilReachable([dev], { waitMs: 10, sleep: async () => {}, probe: async () => true });
  assert.equal(cold, dev);
  // Default probe stays TCP-level (readiness of a server we just started);
  // bind our own listener instead of assuming the machine runs an instance.
  const { createServer } = await import("node:net");
  const listening = await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
  try {
    const url = `http://127.0.0.1:${listening.address().port}/`;
    const ready = await waitUntilReachable([{ profile: "desktop", url }], { waitMs: 2000 });
    assert.equal(ready.url, url, "a bound listener answers the TCP-level readiness probe");
  } finally {
    listening.close();
  }
});
