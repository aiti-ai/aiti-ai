/**
 * search-history-sync tests — the fail-soft transport around the host's /api/kv.
 *
 * Run: node --test extensions/_shared/search-history-sync.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { fetchSearchHistoryKv, writeSearchHistoryKv, clearSearchHistoryKv } = await import("./search-history-sync.ts");

const apiUrl = (path) => path;
const CATEGORY = "test.search-history";
const originalFetch = globalThis.fetch;

function stubFetch(handler) {
  globalThis.fetch = async (url, init) => handler(String(url), init);
}
test.after(() => { globalThis.fetch = originalFetch; });

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("GET parses the snapshot and URL-encodes the category", async () => {
  let seen = null;
  stubFetch((url) => { seen = url; return json({ ok: true, rev: 3, values: { global: ["a"] } }); });
  assert.deepEqual(await fetchSearchHistoryKv(apiUrl, CATEGORY), { rev: 3, values: { global: ["a"] } });
  assert.equal(seen, `/api/kv?category=${CATEGORY}`);
});

test("GET fails soft on HTTP errors, malformed bodies and network errors", async () => {
  stubFetch(() => json({ ok: false }, 500));
  assert.equal(await fetchSearchHistoryKv(apiUrl, CATEGORY), null);
  stubFetch(() => json({ ok: true, rev: "x", values: [] }));
  assert.equal(await fetchSearchHistoryKv(apiUrl, CATEGORY), null);
  stubFetch(() => { throw new Error("offline"); });
  assert.equal(await fetchSearchHistoryKv(apiUrl, CATEGORY), null);
});

test("POST sends ifRev/ops and reports success, conflict and failure apart", async () => {
  let body = null;
  const ops = [{ op: "set", key: "global", value: ["q"] }];
  stubFetch((_url, init) => { body = JSON.parse(init.body); return json({ ok: true, rev: 4, values: { global: ["q"] } }); });
  assert.deepEqual(await writeSearchHistoryKv(apiUrl, CATEGORY, ops, 3), { ok: true, rev: 4, values: { global: ["q"] } });
  assert.deepEqual(body, { category: CATEGORY, ifRev: 3, ops });

  stubFetch(() => json({ ok: false, reason: "rev", rev: 5, values: { global: ["other"] } }, 409));
  assert.deepEqual(await writeSearchHistoryKv(apiUrl, CATEGORY, ops, 3), { ok: false, conflict: true, rev: 5, values: { global: ["other"] } });

  stubFetch(() => json({ ok: false, reason: "full" }, 413));
  assert.equal(await writeSearchHistoryKv(apiUrl, CATEGORY, ops, 3), null);
  stubFetch(() => { throw new Error("offline"); });
  assert.equal(await writeSearchHistoryKv(apiUrl, CATEGORY, ops, 3), null);
  // No ops: no request at all.
  assert.equal(await writeSearchHistoryKv(apiUrl, CATEGORY, [], 3), null);
});

test("clear posts the category-wide clear and answers the new revision", async () => {
  let body = null;
  stubFetch((_url, init) => { body = JSON.parse(init.body); return json({ ok: true, rev: 6, values: {} }); });
  assert.equal(await clearSearchHistoryKv(apiUrl, CATEGORY), 6);
  assert.deepEqual(body, { category: CATEGORY, clear: true });
  stubFetch(() => json({ ok: false }, 503));
  assert.equal(await clearSearchHistoryKv(apiUrl, CATEGORY), null);
});