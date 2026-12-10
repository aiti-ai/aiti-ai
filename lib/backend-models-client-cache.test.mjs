import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  readBackendModels,
  writeBackendModels,
  clearBackendModels,
  BACKEND_MODELS_CACHE_MAX_AGE_MS,
  BACKEND_MODELS_CACHE_MAX_ENTRIES,
  BACKEND_MODELS_CACHE_MAX_BYTES,
} = await jiti.import("./backend-models-client-cache.ts");

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

const catalog = (id = "model-a", provider = "claude-code") => [
  { id, provider, label: `Label ${id}` },
  { id: `${id}-2`, provider, label: `Label ${id}-2`, hint: "hint", disabled: true },
];

test("round-trips a catalog for the same provider type", () => {
  const storage = createStorage();
  writeBackendModels("aiti-acp-agent/claude-code", catalog(), storage);
  const hit = readBackendModels("aiti-acp-agent/claude-code", storage);
  assert.equal(hit.length, 2);
  assert.equal(hit[0].id, "model-a");
  assert.equal(hit[0].label, "Label model-a");
  assert.equal(hit[1].hint, "hint");
  assert.equal(hit[1].disabled, true);
});

test("keeps provider slots independent; misses read as [] (never null)", () => {
  const storage = createStorage();
  writeBackendModels("aiti-acp-agent/claude-code", catalog("a"), storage);
  writeBackendModels("aiti-qoder-agent/qoder", catalog("b", "qoder"), storage);
  assert.equal(readBackendModels("aiti-acp-agent/claude-code", storage)[0].id, "a");
  assert.equal(readBackendModels("aiti-qoder-agent/qoder", storage)[0].id, "b");
  assert.deepEqual(readBackendModels("aiti-acp-agent/cursor", storage), []);
});

test("never writes an empty catalog (empty = probe-in-flight, not a catalog)", () => {
  const storage = createStorage();
  writeBackendModels("aiti-acp-agent/claude-code", [], storage);
  assert.deepEqual(readBackendModels("aiti-acp-agent/claude-code", storage), []);
  assert.equal(storage.getItem("pi-web:backend-models-cache:aiti-acp-agent/claude-code"), null);
});

test("returns [] and removes the slot when older than max age", () => {
  const storage = createStorage({
    "pi-web:backend-models-cache:aiti-acp-agent/old": JSON.stringify({
      savedAt: Date.now() - BACKEND_MODELS_CACHE_MAX_AGE_MS - 1,
      data: catalog(),
    }),
  });
  assert.deepEqual(readBackendModels("aiti-acp-agent/old", storage), []);
  assert.equal(storage.getItem("pi-web:backend-models-cache:aiti-acp-agent/old"), null);
  // expired slots in the index are cleared too
  assert.equal(storage.getItem("pi-web:backend-models-cache:__index__"), JSON.stringify({}));
});

test("ignores corrupt JSON and unusable rows", () => {
  const storage = createStorage({
    "pi-web:backend-models-cache:x": "{not json",
    "pi-web:backend-models-cache:y": JSON.stringify({ savedAt: Date.now(), data: [{ id: "a", provider: "p" }, { no: "shape" }] }),
    "pi-web:backend-models-cache:z": JSON.stringify({ savedAt: Date.now(), data: "not-an-array" }),
  });
  assert.deepEqual(readBackendModels("x", storage), []);
  assert.deepEqual(readBackendModels("y", storage), [{ id: "a", provider: "p" }]);
  assert.deepEqual(readBackendModels("z", storage), []);
});

test("filters unusable rows out of writes", () => {
  const storage = createStorage();
  writeBackendModels("aiti-acp-agent/claude-code", [{ id: "ok", provider: "p" }, { no: "shape" }], storage);
  const hit = readBackendModels("aiti-acp-agent/claude-code", storage);
  assert.deepEqual(hit, [{ id: "ok", provider: "p" }]);
});

test("evicts the least recently written slot beyond the entry cap", () => {
  const storage = createStorage();
  for (let i = 0; i < BACKEND_MODELS_CACHE_MAX_ENTRIES; i++) {
    writeBackendModels(`ext-${i}`, catalog(`model-${i}`), storage);
  }
  assert.ok(readBackendModels("ext-0", storage).length > 0);
  writeBackendModels("ext-fresh", catalog("model-fresh"), storage);
  assert.ok(readBackendModels("ext-fresh", storage).length > 0);
  assert.deepEqual(readBackendModels("ext-0", storage), []);
  const index = JSON.parse(storage.getItem("pi-web:backend-models-cache:__index__"));
  assert.ok(Object.keys(index).length <= BACKEND_MODELS_CACHE_MAX_ENTRIES);
});

test("skips writes beyond the byte cap", () => {
  const storage = createStorage();
  const huge = [{ id: "x".repeat(BACKEND_MODELS_CACHE_MAX_BYTES), provider: "p" }];
  writeBackendModels("ext-huge", huge, storage);
  assert.deepEqual(readBackendModels("ext-huge", storage), []);
});

test("clearBackendModels removes every slot and the index", () => {
  const storage = createStorage();
  writeBackendModels("ext-a", catalog(), storage);
  writeBackendModels("ext-b", catalog(), storage);
  clearBackendModels(storage);
  assert.deepEqual(readBackendModels("ext-a", storage), []);
  assert.deepEqual(readBackendModels("ext-b", storage), []);
  assert.equal(storage.getItem("pi-web:backend-models-cache:__index__"), null);
});

test("silently degrades without storage", () => {
  assert.deepEqual(readBackendModels("ext-a", null), []);
  writeBackendModels("ext-a", catalog(), null);
  clearBackendModels(null);
});

test("survives a storage whose setItem throws (quota/private mode)", () => {
  const storage = {
    values: new Map(),
    getItem(key) {
      return this.values.get(key) ?? null;
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
    removeItem(key) {
      this.values.delete(key);
    },
  };
  writeBackendModels("ext-a", catalog(), storage);
  assert.deepEqual(readBackendModels("ext-a", storage), []);
});
