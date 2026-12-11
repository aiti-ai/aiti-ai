/**
 * search-history-sync tests — the fail-soft transport around the host's /api/kv.
 *
 * Run: node --test extensions/aiti-folder/client/src/search-history-sync.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { fetchSearchHistoryKv, writeSearchHistoryKv, clearSearchHistoryKv } = await import("./search-history-sync.ts");

const apiUrl = (path) => path;
const originalFetch = globalThis.fetch;

function stubFetch(handler) {
  globalThis.fetch = async (url, init) => handler(String(url), init);
}
test.after(() => { globalThis.fetch = originalFetch; });

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("GET parses the snapshot and URL-encodes the category", async () => {
  let seen = null;
  stubFetch((url) => { seen = url; return json({ ok: true, rev: 3, values: { global: ["a"] } }); });
  assert.deepEqual(await fetchSearchHistoryKv(apiUrl), { rev: 3, values: { global: ["a"] } });
  assert.equal(seen, "/api/kv?category=folder.search-history");
});

test("GET fails soft on HTTP errors, malformed bodies and network errors", async () => {
  stubFetch(() => json({ ok: false }, 500));
  assert.equal(await fetchSearchHistoryKv(apiUrl), null);
  stubFetch(() => json({ ok: true, rev: "x", values: [] }));
  assert.equal(await fetchSearchHistoryKv(apiUrl), null);
  stubFetch(() => { throw new Error("offline"); });
  assert.equal(await fetchSearchHistoryKv(apiUrl), null);
});

test("POST sends ifRev/ops and reports success, conflict and failure apart", async () => {
  let body = null;
  const ops = [{ op: "set", key: "global", value: ["q"] }];
  stubFetch((_url, init) => { body = JSON.parse(init.body); return json({ ok: true, rev: 4, values: { global: ["q"] } }); });
  assert.deepEqual(await writeSearchHistoryKv(apiUrl, ops, 3), { ok: true, rev: 4, values: { global: ["q"] } });
  assert.deepEqual(body, { category: "folder.search-history", ifRev: 3, ops });

  stubFetch(() => json({ ok: false, reason: "rev", rev: 5, values: { global: ["other"] } }, 409));
  assert.deepEqual(await writeSearchHistoryKv(apiUrl, ops, 3), { ok: false, conflict: true, rev: 5, values: { global: ["other"] } });

  stubFetch(() => json({ ok: false, reason: "full" }, 413));
  assert.equal(await writeSearchHistoryKv(apiUrl, ops, 3), null);
  stubFetch(() => { throw new Error("offline"); });
  assert.equal(await writeSearchHistoryKv(apiUrl, ops, 3), null);
  // No ops: no request at all.
  assert.equal(await writeSearchHistoryKv(apiUrl, [], 3), null);
});

test("clear posts the category-wide clear and answers the new revision", async () => {
  let body = null;
  stubFetch((_url, init) => { body = JSON.parse(init.body); return json({ ok: true, rev: 6, values: {} }); });
  assert.equal(await clearSearchHistoryKv(apiUrl), 6);
  assert.deepEqual(body, { category: "folder.search-history", clear: true });
  stubFetch(() => json({ ok: false }, 503));
  assert.equal(await clearSearchHistoryKv(apiUrl), null);
});