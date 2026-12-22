/**
 * lib-entries-cache.test.mjs — directory listing cache invalidation (lib.ts).
 * Run: node --experimental-strip-types --test extensions/aiti-folder/client/src/lib-entries-cache.test.mjs
 *
 * Covers invalidateEntriesUnder: a nested git write drops the whole subtree (both show-ignored
 * variants) while sibling prefixes and ancestors keep their cache.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
const { fetchList, peekList, invalidateEntriesUnder } = await import("./lib.ts");

const fetchMock = mock.method(globalThis, "fetch", async () => ({
  ok: true,
  status: 200,
  json: async () => ({ entries: [{ name: "a.txt", isDir: false, size: 1, modified: "" }], parentPath: null }),
}));
const api = (p) => "http://local" + p;

test("invalidateEntriesUnder: drops the subtree only, both show-ignored variants", async () => {
  await fetchList(api, "/w/repo", { force: true });
  await fetchList(api, "/w/repo", { force: true, showIgnored: true });
  await fetchList(api, "/w/repo/sub", { force: true });
  await fetchList(api, "/w/repo-other", { force: true });
  await fetchList(api, "/w", { force: true });
  invalidateEntriesUnder("/w/repo/"); // trailing separator tolerated
  assert.equal(peekList("/w/repo"), null);
  assert.equal(peekList("/w/repo", true), null, "show-ignored variant must go too");
  assert.equal(peekList("/w/repo/sub"), null);
  assert.ok(peekList("/w/repo-other"), "sibling sharing the name prefix must survive");
  assert.ok(peekList("/w"), "ancestor must survive");
  fetchMock.mock.restore();
});
