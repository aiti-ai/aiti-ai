import assert from "node:assert/strict";
import test from "node:test";
import { loadRecents, pushRecent, RECENTS_KEY, RECENTS_MAX, saveRecents } from "./recents.ts";

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => { data[key] = value; },
    data,
  };
}

const entry = (id, at = 1) => ({ providerId: "files", id, title: id, at, target: { path: `/x/${id}` } });

test("round-trips and keeps newest first with a cap", () => {
  const storage = memoryStorage();
  let list = [];
  for (let i = 0; i < RECENTS_MAX + 3; i++) list = pushRecent(list, entry(`f${i}`, i));
  saveRecents(storage, list);
  const loaded = loadRecents(storage);
  assert.equal(loaded.length, RECENTS_MAX);
  assert.equal(loaded[0].id, `f${RECENTS_MAX + 2}`);
});

test("re-opening an entry moves it to the front without duplicating it", () => {
  const list = pushRecent(pushRecent([], entry("a")), entry("b"));
  assert.deepEqual(pushRecent(list, entry("a")).map((item) => item.id), ["a", "b"]);
});

test("corrupt JSON and malformed entries are dropped, not thrown", () => {
  assert.deepEqual(loadRecents(memoryStorage({ [RECENTS_KEY]: "{not json" })), []);
  const mixed = JSON.stringify([entry("ok"), { providerId: "x", id: 3 }, null, "nope"]);
  assert.deepEqual(loadRecents(memoryStorage({ [RECENTS_KEY]: mixed })).map((item) => item.id), ["ok"]);
});

test("no storage degrades to empty", () => {
  assert.deepEqual(loadRecents(null), []);
  assert.doesNotThrow(() => saveRecents(null, [entry("a")]));
});
