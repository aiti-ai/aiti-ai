import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchExtManifest, resetExtManifestInflight } from "./ext-manifest-client.ts";

// localStorage stub (per-test state) — the module touches it lazily inside try/catch.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const HOST_KEY = "pi-web:ext-manifest-cache";
const SHARED_KEY = "pi-web:ext-manifest-shared";

let fetchCalls = [];
let responseQueue = [];
function stubFetch() {
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url, inm: init.headers?.["if-none-match"] ?? null });
    const s = responseQueue.shift();
    if (!s) throw new Error("unexpected fetch");
    return {
      ok: s.status === 200,
      status: s.status,
      headers: { get: (k) => (k.toLowerCase() === "etag" ? s.etag ?? null : null) },
      json: async () => s.body,
    };
  };
}

function manifest(n) {
  return { extensions: [{ id: "e" + n, name: "ext" + n }] };
}

test("200 response is cached under the shared key; a second call within the TTL skips the network", async () => {
  stubFetch();
  resetExtManifestInflight();
  store.clear();
  fetchCalls = [];
  responseQueue = [{ status: 200, body: manifest(1), etag: '"m1"' }];
  const d1 = await fetchExtManifest({ apiUrl: (p) => p });
  assert.equal(d1.extensions[0].id, "e1");
  assert.equal(fetchCalls.length, 1);
  const shared = JSON.parse(store.get(SHARED_KEY));
  assert.equal(shared.etag, '"m1"');
  const d2 = await fetchExtManifest({ apiUrl: (p) => p });
  assert.equal(fetchCalls.length, 1, "TTL window reuse, zero network");
  assert.equal(d2.extensions[0].id, "e1");
});

test("force skips the TTL window and sends the stored etag", async () => {
  resetExtManifestInflight();
  fetchCalls = [];
  responseQueue = [{ status: 200, body: manifest(2), etag: '"m2"' }];
  const d = await fetchExtManifest({ apiUrl: (p) => p, force: true });
  assert.equal(d.extensions[0].id, "e2");
  assert.equal(fetchCalls[0].inm, '"m1"', "the previously stored etag rides along");
  assert.equal(JSON.parse(store.get(SHARED_KEY)).etag, '"m2"');
});

test("no shared copy: the host cache etag is borrowed; a 304 serves the host data and seeds the shared cache", async () => {
  resetExtManifestInflight();
  store.clear();
  store.set(HOST_KEY, JSON.stringify({ etag: '"host1"', data: manifest(9), locale: "en" }));
  fetchCalls = [];
  responseQueue = [{ status: 304, body: null, etag: null }];
  const d = await fetchExtManifest({ apiUrl: (p) => p });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].inm, '"host1"', "first extension fetch reuses the host's etag");
  assert.equal(d.extensions[0].id, "e9", "304 serves the host-cached data");
  const shared = JSON.parse(store.get(SHARED_KEY));
  assert.equal(shared.etag, '"host1"');
  assert.equal(shared.data.extensions[0].id, "e9");
});

test("failures fall back to the stale shared copy", async () => {
  resetExtManifestInflight();
  // The shared cache from the previous test still holds manifest(9) / etag "host1".
  fetchCalls = [];
  responseQueue = []; // fetch throws
  const d = await fetchExtManifest({ apiUrl: (p) => p, force: true });
  assert.equal(d.extensions[0].id, "e9", "stale copy served on network failure");
});

test("host copy stamped fresh (< TTL) is served directly — zero network (race closer)", async () => {
  resetExtManifestInflight();
  store.clear();
  store.set(HOST_KEY, JSON.stringify({ etag: '"hostFresh"', data: manifest(7), at: Date.now(), locale: "en" }));
  fetchCalls = [];
  responseQueue = [{ status: 200, body: manifest(99), etag: '"x"' }]; // must never be consumed
  const d = await fetchExtManifest({ apiUrl: (p) => p });
  assert.equal(fetchCalls.length, 0, "no network when the host copy is fresh");
  assert.equal(d.extensions[0].id, "e7");
  const shared = JSON.parse(store.get(SHARED_KEY));
  assert.equal(shared.etag, '"hostFresh"', "fresh host copy seeds the shared cache");
});

test("a host copy pruned for another locale is ignored (fresh fetch for this locale)", async () => {
  resetExtManifestInflight();
  store.clear();
  store.set(HOST_KEY, JSON.stringify({ etag: '"zh"', data: manifest(5), at: Date.now(), locale: "zh-CN" }));
  fetchCalls = [];
  responseQueue = [{ status: 200, body: manifest(6), etag: '"en"' }];
  const d = await fetchExtManifest({ apiUrl: (p) => p });
  assert.equal(fetchCalls.length, 1, "no zero-network reuse across locales");
  assert.equal(fetchCalls[0].inm, null, "another locale's ETag must not be sent");
  assert.match(fetchCalls[0].url, /locale=en/);
  assert.equal(d.extensions[0].id, "e6");
  assert.equal(JSON.parse(store.get(SHARED_KEY)).locale, "en");
});

test("304 without a usable local copy retries without the etag", async () => {
  resetExtManifestInflight();
  store.clear();
  // Malformed host cache (etag without data): the module borrows the etag, the
  // server answers 304, no local copy can serve it → a plain retry must run.
  store.set(HOST_KEY, JSON.stringify({ etag: '"broken"', data: null, locale: "en" }));
  fetchCalls = [];
  responseQueue = [
    { status: 304, body: null, etag: null },
    { status: 200, body: manifest(3), etag: '"m3"' },
  ];
  const d = await fetchExtManifest({ apiUrl: (p) => p });
  assert.equal(fetchCalls.length, 2, "304 dead-end falls through to a plain refetch");
  assert.equal(fetchCalls[1].inm, null, "the retry sends no If-None-Match");
  assert.equal(d.extensions[0].id, "e3");
  assert.equal(JSON.parse(store.get(SHARED_KEY)).etag, '"m3"');
});
