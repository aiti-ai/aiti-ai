/**
 * search-history tests — the local store (projects + global), the KV mapping and the
 * Up/Down walk of the folder search box.
 *
 * Run: node --test extensions/_shared/search-history.test.mjs
 * (node 24 native TS strip-types imports the neighbouring .ts directly)
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  SEARCH_HISTORY_MAX,
  SEARCH_HISTORY_VISIBLE_MAX,
  readSearchHistoryStore,
  writeSearchHistoryStore,
  visibleSearchHistory,
  recordSearchHistory,
  removeSearchHistory,
  clearSearchHistory,
  searchHistoryFromKv,
  mergeSearchHistory,
  searchHistoryKvOps,
  normalizeRoot,
  stepSearchHistory,
} = await import("./search-history.ts");

const STORAGE_KEY = "test.search-history";

function memoryStorage(seed) {
  const map = new Map(seed === undefined ? [] : [[STORAGE_KEY, JSON.stringify(seed)]]);
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    raw: () => map.get(STORAGE_KEY),
  };
}

test("the legacy string[] shape reads as the global list", () => {
  const store = readSearchHistoryStore(STORAGE_KEY, memoryStorage(["old", "older"]));
  assert.deepEqual(store, { version: 1, global: ["old", "older"], projects: {} });
  assert.deepEqual(visibleSearchHistory(store, "/p/one"), ["old", "older"]);
});

test("malformed local data reads as an empty store", () => {
  assert.deepEqual(readSearchHistoryStore(STORAGE_KEY, null), { version: 1, global: [], projects: {} });
  const broken = { getItem: () => "not json", setItem: () => {} };
  assert.deepEqual(readSearchHistoryStore(STORAGE_KEY, broken), { version: 1, global: [], projects: {} });
});

test("recording leads both the project list and the global list, and the visible list leads with the project", () => {
  let store = { version: 1, global: ["other-project-query"], projects: { "/p/one": ["one-old"] } };
  store = recordSearchHistory(store, "  one   new ", "/p/one/");
  assert.deepEqual(store.projects["/p/one"], ["one new", "one-old"]);
  assert.deepEqual(store.global, ["one new", "other-project-query"]);
  assert.deepEqual(visibleSearchHistory(store, "/p/one"), ["one new", "one-old", "other-project-query"]);
  // Another project sees the query through the global list only.
  assert.deepEqual(visibleSearchHistory(store, "/p/two"), ["one new", "other-project-query"]);
  assert.equal(normalizeRoot("/p/one///"), "/p/one");
});

test("entries dedupe, cap, and removing one takes it out of both lists", () => {
  let store = { version: 1, global: [], projects: {} };
  for (let i = 0; i < SEARCH_HISTORY_MAX + 5; i++) store = recordSearchHistory(store, "q" + i, "/p/one");
  assert.equal(store.projects["/p/one"].length, SEARCH_HISTORY_MAX);
  assert.equal(store.global.length, SEARCH_HISTORY_MAX);
  assert.equal(store.projects["/p/one"][0], "q" + (SEARCH_HISTORY_MAX + 4));

  const removed = removeSearchHistory(store, "q24", "/p/one");
  assert.equal(removed.projects["/p/one"].includes("q24"), false);
  assert.equal(removed.global.includes("q24"), false);
  // A query in neither list is a no-op (same reference).
  assert.equal(removeSearchHistory(removed, "absent", "/p/one"), removed);
});

test("clear drops every list", () => {
  const store = recordSearchHistory({ version: 1, global: [], projects: {} }, "x", "/p/one");
  assert.deepEqual(clearSearchHistory(), { version: 1, global: [], projects: {} });
  assert.notEqual(store, clearSearchHistory());
});

test("the visible list is capped independently of the per-list cap", () => {
  const store = {
    version: 1,
    global: Array.from({ length: 20 }, (_, i) => "g" + i),
    projects: { "/p": Array.from({ length: 20 }, (_, i) => "p" + i) },
  };
  assert.equal(visibleSearchHistory(store, "/p").length, SEARCH_HISTORY_VISIBLE_MAX);
  assert.equal(visibleSearchHistory(store, "/p")[0], "p0");
});

test("server values map back to the store and merge with either side leading", () => {
  const server = searchHistoryFromKv({ global: ["a", "b"], "project:/p/one": ["a", "p"], unrelated: ["x"] });
  assert.deepEqual(server, { version: 1, global: ["a", "b"], projects: { "/p/one": ["a", "p"] } });
  const local = { version: 1, global: ["c", "a"], projects: { "/p/one": ["c"] } };
  const localFirst = mergeSearchHistory(local, server, "local");
  assert.deepEqual(localFirst.global, ["c", "a", "b"]);
  assert.deepEqual(localFirst.projects["/p/one"], ["c", "a", "p"]);
  const serverFirst = mergeSearchHistory(local, server, "server");
  assert.deepEqual(serverFirst.global, ["a", "b", "c"]);
});

test("KV ops write the global list and this project's list, deleting empty ones", () => {
  const store = { version: 1, global: ["g"], projects: { "/p/one": ["p"], "/p/two": [] } };
  assert.deepEqual(searchHistoryKvOps(store, "/p/one"), [
    { op: "set", key: "global", value: ["g"] },
    { op: "set", key: "project:/p/one", value: ["p"] },
  ]);
  assert.deepEqual(searchHistoryKvOps({ version: 1, global: [], projects: {} }, "/p/one"), [
    { op: "delete", key: "global" },
    { op: "delete", key: "project:/p/one" },
  ]);
  // A root too long for the host's key cap falls back to the global list only.
  const longRoot = "/p/" + "x".repeat(300);
  assert.deepEqual(searchHistoryKvOps(store, longRoot).map((op) => op.key), ["global"]);
});

test("writing the store round-trips through storage", () => {
  const storage = memoryStorage();
  const store = recordSearchHistory({ version: 1, global: [], projects: {} }, "q", "/p/one");
  writeSearchHistoryStore(STORAGE_KEY, store, storage);
  assert.deepEqual(readSearchHistoryStore(STORAGE_KEY, storage), store);
});

test("Up from the draft walks to the newest query, Down past it restores the draft", () => {
  const h = ["newest", "older"];
  const first = stepSearchHistory(h, "draft", null, "up");
  assert.deepEqual(first, { walk: { index: 0, draft: "draft" }, value: "newest" });
  const second = stepSearchHistory(h, "newest", first.walk, "up");
  assert.deepEqual(second, { walk: { index: 1, draft: "draft" }, value: "older" });
  assert.equal(stepSearchHistory(h, "older", second.walk, "up").value, "older");
  const back = stepSearchHistory(h, "older", { index: 1, draft: "draft" }, "down");
  assert.deepEqual(back, { walk: { index: 0, draft: "draft" }, value: "newest" });
  const restore = stepSearchHistory(h, "newest", back.walk, "down");
  assert.deepEqual(restore, { walk: { index: -1, draft: "draft" }, value: "draft" });
  assert.equal(stepSearchHistory([], "x", null, "up"), null);
  assert.equal(stepSearchHistory(["a"], "x", null, "down"), null);
});