// models.json `disabledModels` denylist: explicit refs only (no globs), filter, read/write.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "models-disabled-"));
process.env.PI_CODING_AGENT_DIR = dir;
writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { pa: { baseUrl: "https://pa/v1" } } }, null, 2));

const mod = await import("./models-disabled.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const models = [
  { id: "ma", name: "A", provider: "pa" },
  { id: "mb", name: "B", provider: "pa" },
  { id: "mc", name: "C", provider: "pb" },
];

test("normalizeDisabledModels: explicit provider/model refs only", () => {
  const list = mod.normalizeDisabledModels([
    "pa/ma", " pa/ma ", "pb/mc", "pa/*", "*", "pa", "pa/", "/ma", 7, null,
  ]);
  assert.deepEqual(list, ["pa/ma", "pb/mc"]);
});

test("normalizeDisabledModels: corrupt input → empty", () => {
  for (const raw of [null, undefined, "x", 42, [], {}]) assert.deepEqual(mod.normalizeDisabledModels(raw), []);
});

test("matchesDisabledPattern: exact provider/model only", () => {
  assert.equal(mod.matchesDisabledPattern("pa/ma", "pa", "ma"), true);
  assert.equal(mod.matchesDisabledPattern("pa/ma", "pa", "mb"), false);
  assert.equal(mod.matchesDisabledPattern("pa/ma", "pb", "ma"), false);
  assert.equal(mod.matchesDisabledPattern("pa/*", "pa", "ma"), false, "globs are not matched");
});

test("isModelDisabled/applyDisabledModels: filters exactly the listed models", () => {
  const patterns = mod.normalizeDisabledModels(["pa/mb", "pb/mc"]);
  assert.deepEqual(mod.applyDisabledModels(models, patterns).map((m) => m.id), ["ma"]);
  assert.equal(mod.isModelDisabled(patterns, "pa", "ma"), false);
  assert.equal(mod.isModelDisabled(patterns, "pa", "mb"), true);
  assert.deepEqual(mod.applyDisabledModels(models, []), models);
});

test("staleDisabledPatterns: refs matching no current model", () => {
  const patterns = mod.normalizeDisabledModels(["pa/ma", "pa/gone", "pb/mc"]);
  assert.deepEqual(mod.staleDisabledPatterns(patterns, models), ["pa/gone"]);
});

test("read/write: disabledModels lives in models.json and keeps other keys", () => {
  const w = mod.writeDisabledModels(["pa/mb", "pa/*", "pa/ma"]);
  assert.equal(w.ok, true);
  assert.deepEqual(w.patterns, ["pa/ma", "pa/mb"]);
  const onDisk = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
  assert.deepEqual(onDisk.disabledModels, ["pa/ma", "pa/mb"]);
  assert.ok(onDisk.providers.pa, "providers survive the write");
  assert.deepEqual(mod.readDisabledModels(), ["pa/ma", "pa/mb"]);

  const cleared = mod.writeDisabledModels([]);
  assert.equal(cleared.ok, true);
  assert.equal(JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).disabledModels, undefined);
  assert.deepEqual(mod.readDisabledModels(), []);
});

test("mutateDisabledModels: add/remove explicit refs", () => {
  const added = mod.mutateDisabledModels({ add: ["pa/ma", "pb/mc"] });
  assert.equal(added.ok, true);
  assert.deepEqual(added.patterns, ["pa/ma", "pb/mc"]);
  const removed = mod.mutateDisabledModels({ remove: ["pa/ma"] });
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.patterns, ["pb/mc"]);
});

