import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The store resolves <dataRoot> per call (PI_WEB_DATA_DIR), so one temp root isolates the suite.
const root = mkdtempSync(join(tmpdir(), "pi-web-kv-"));
process.env.PI_WEB_DATA_DIR = root;

const {
  KV_CATEGORY_PATTERN,
  KV_MAX_KEYS,
  KvConflictError,
  KvError,
  kvCategoryPath,
  readKv,
  updateKv,
} = await import("./kv-store.ts");

const dir = join(root, "pi-web-core", "kv");
const fileOf = (category) => kvCategoryPath(category);

test.after(() => {
  delete process.env.PI_WEB_DATA_DIR;
  rmSync(root, { recursive: true, force: true });
});

test("a missing category reads as revision 0 with no values", () => {
  assert.deepEqual(readKv("empty-one"), { rev: 0, values: {} });
});

test("set creates the file, delete removes a key, and an unchanged set does not bump the revision", async () => {
  const first = await updateKv("ui.prefs", { ops: [{ op: "set", key: "theme", value: "dark" }, { op: "set", key: "wrap", value: true }] });
  assert.equal(first.rev, 1);
  assert.deepEqual(first.values, { theme: "dark", wrap: true });
  assert.deepEqual(readKv("ui.prefs"), first);

  const same = await updateKv("ui.prefs", { ifRev: 1, ops: [{ op: "set", key: "theme", value: "dark" }] });
  assert.equal(same.rev, 1, "a no-op set leaves the revision alone");

  const removed = await updateKv("ui.prefs", { ifRev: 1, ops: [{ op: "delete", key: "wrap" }] });
  assert.equal(removed.rev, 2);
  assert.deepEqual(removed.values, { theme: "dark" });

  // The file is one JSON document per category, private and atomically replaced.
  const document = JSON.parse(readFileSync(fileOf("ui.prefs"), "utf8"));
  assert.deepEqual(document, { version: 1, rev: 2, values: { theme: "dark" } });
});

test("a stale ifRev answers with the current snapshot and writes nothing", async () => {
  await updateKv("race", { ops: [{ op: "set", key: "a", value: 1 }] });
  await assert.rejects(
    updateKv("race", { ifRev: 0, ops: [{ op: "set", key: "b", value: 2 }] }),
    (error) => {
      assert.ok(error instanceof KvConflictError);
      assert.equal(error.status, 409);
      assert.deepEqual(error.snapshot, { rev: 1, values: { a: 1 } });
      return true;
    },
  );
  assert.deepEqual(readKv("race"), { rev: 1, values: { a: 1 } });
});

test("clear drops every value and bumps the revision once", async () => {
  await updateKv("clear-me", { ops: [{ op: "set", key: "a", value: 1 }, { op: "set", key: "b", value: 2 }] });
  const cleared = await updateKv("clear-me", { clear: true });
  assert.equal(cleared.rev, 2);
  assert.deepEqual(cleared.values, {});
  // Clearing an already empty category changes nothing.
  assert.equal((await updateKv("clear-me", { clear: true })).rev, 2);
});

test("categories and keys are checked before anything is read or written", async () => {
  for (const category of ["", "Upper", "../escape", "a/b", "x".repeat(65)]) {
    await assert.rejects(updateKv(category, { clear: true }), KvError);
  }
  assert.ok(KV_CATEGORY_PATTERN.test("folder.search-history"));
  for (const key of ["", "__proto__", "constructor", "a".repeat(257), "line\nbreak"]) {
    await assert.rejects(updateKv("keys", { ops: [{ op: "set", key, value: 1 }] }), KvError);
  }
});

test("values must be JSON and bounded, and a category has a key budget", async () => {
  await assert.rejects(updateKv("limits", { ops: [{ op: "set", key: "fn", value: () => 1 }] }), /JSON-serializable/);
  await assert.rejects(updateKv("limits", { ops: [{ op: "set", key: "big", value: "x".repeat(17 * 1024) }] }), /larger than/);
  const huge = Array.from({ length: KV_MAX_KEYS + 1 }, (_, i) => ({ op: "set", key: "k" + i, value: i }));
  await assert.rejects(updateKv("limits", { ops: huge }), /at most/);
});

test("an unparsable file reads as empty and the next write sets it aside", async () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(fileOf("corrupt"), "{not json");
  assert.deepEqual(readKv("corrupt"), { rev: 0, values: {} });
  const next = await updateKv("corrupt", { ops: [{ op: "set", key: "a", value: 1 }] });
  assert.deepEqual(next.values, { a: 1 });
  const backups = readdirSync(dir).filter((name) => name.startsWith("corrupt.json.corrupt-"));
  assert.equal(backups.length, 1, "the unreadable file was moved aside, not overwritten");
});

test("a hand-edited file with too many keys is read capped", async () => {
  mkdirSync(dir, { recursive: true });
  const values = Object.fromEntries(Array.from({ length: KV_MAX_KEYS + 20 }, (_, i) => ["k" + i, i]));
  writeFileSync(fileOf("overfull"), JSON.stringify({ version: 1, rev: 1, values }));
  const snapshot = readKv("overfull");
  assert.equal(Object.keys(snapshot.values).length, KV_MAX_KEYS);
});

test("prototype-hazardous keys in a hand-edited file are not loaded", async () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(fileOf("hand-edited"), JSON.stringify({ version: 1, rev: 3, values: { ok: 1, __proto__: { polluted: true } } }));
  const snapshot = readKv("hand-edited");
  assert.deepEqual(snapshot.values, { ok: 1 });
  assert.equal({}.polluted, undefined);
});