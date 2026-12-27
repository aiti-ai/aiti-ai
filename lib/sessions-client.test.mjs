import { test } from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

// The client module is browser-facing (apiUrl/base-path reads env only, so a
// bare node run is fine). jiti resolves the "@/lib/*" imports it makes.
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });

// Minimal fetch stub: records calls, replays scripted responses per URL.
const calls = [];
let responses = {};
function stubFetch() {
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? null });
    const script = responses[url];
    if (!script) throw new Error("unexpected fetch: " + url);
    return {
      ok: script.status === 200,
      status: script.status,
      headers: { get: (k) => (k.toLowerCase() === "etag" ? script.etag ?? null : null) },
      json: async () => script.body,
    };
  };
}

function payload(n) {
  return { sessions: [{ id: "s" + n }], sessionListVersion: n };
}

test("concurrent same-URL triggers share one fetch; TTL reuse follows; force bypasses", async () => {
  stubFetch();
  // Fresh module instance per test: the dedupe state is module-level.
  const { fetchSessionsList } = await jiti.import("./sessions-client.ts");
  responses = { "/api/sessions": { status: 200, body: payload(1), etag: '"v1"' } };
  const [a, b, c] = await Promise.all([
    fetchSessionsList("/api/sessions"),
    fetchSessionsList("/api/sessions"),
    fetchSessionsList("/api/sessions"),
  ]);
  assert.equal(calls.length, 1, "one network round for three concurrent triggers");
  assert.equal(a.sessionListVersion, 1);
  assert.deepEqual(b.sessions, a.sessions);
  assert.deepEqual(c.sessions, a.sessions);

  // Within the 3s TTL a repeat trigger reuses the last result.
  const d = await fetchSessionsList("/api/sessions");
  assert.equal(calls.length, 1, "no additional fetch within TTL");
  assert.equal(d.sessionListVersion, 1);

  // forceRefresh bypasses the TTL entirely (no etag reuse — it must see fresh data).
  responses = { "/api/sessions": { status: 200, body: payload(2), etag: '"v2"' } };
  const f = await fetchSessionsList("/api/sessions", true);
  assert.equal(f.sessionListVersion, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers, null, "a forced refresh sends no If-None-Match");
});

test("summary=1 is never served from the full-list cache", async () => {
  stubFetch();
  calls.length = 0;
  const { fetchSessionsList } = await jiti.import("./sessions-client.ts");
  responses = { "/api/sessions?summary=1": { status: 200, body: payload(3), etag: '"s1"' } };
  const d = await fetchSessionsList("/api/sessions?summary=1");
  assert.equal(d.sessionListVersion, 3);
  assert.equal(calls[0].headers, null, "no etag reuse across distinct payloads");
  // A second summary fetch must hit the network again (no TTL entry for summaries).
  await fetchSessionsList("/api/sessions?summary=1");
  assert.equal(calls.length, 2);
});

test("past the TTL a non-forced trigger sends If-None-Match; a 304 serves the cached data", async () => {
  stubFetch();
  const { fetchSessionsList } = await jiti.import("./sessions-client.ts");
  responses = { "/api/sessions?etag-flow": { status: 200, body: payload(10), etag: '"e10"' } };
  await fetchSessionsList("/api/sessions?etag-flow");
  // Jump past the 3s TTL: the next non-forced trigger revalidates with the etag.
  const realNow = Date.now;
  Date.now = () => realNow() + 10_000;
  try {
    responses["/api/sessions?etag-flow"] = { status: 304, body: null, etag: null };
    const d = await fetchSessionsList("/api/sessions?etag-flow");
    assert.equal(d.sessionListVersion, 10, "304 serves the last known list");
    assert.equal(calls.at(-1).headers?.["if-none-match"], '"e10"');
  } finally {
    Date.now = realNow;
  }
});

test("non-OK responses throw", async () => {
  stubFetch();
  const { fetchSessionsList } = await jiti.import("./sessions-client.ts");
  responses = { "/api/sessions?boom": { status: 500, body: null } };
  await assert.rejects(() => fetchSessionsList("/api/sessions?boom"), /HTTP 500/);
});
