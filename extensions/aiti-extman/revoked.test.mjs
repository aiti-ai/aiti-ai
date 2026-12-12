/**
 * aiti-extman revoked-version / auto-heal unit tests.
 *
 * Pinned incidents:
 *   · @aiti-ai/aiti-codehub@0.1.6 shipped a client bundle whose `apiUrl` had no binding (missing
 *     import) — the work-items panel threw ReferenceError on open. Nothing rebuilt that install:
 *     the shared-deps reconcile only satisfies ranges, so a version already inside its range is
 *     never replaced. This module is the missing "replace the broken version" path.
 *
 * revoked.ts is pure/injected on purpose, so these tests need no esbuild wrapper or installer stub:
 * the module is imported from source through the repo's TypeScript stripping (same runner the
 * extension's own `npm test` uses).
 *
 * Run: node --experimental-strip-types --test revoked.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mod = await import(pathToFileURL(join(here, "revoked.ts")).href);
const {
  versionGt,
  normalizeBrokenVersions,
  planHeal,
  recordsFromCatalog,
  mergeRecords,
  deprecationRecords,
  parseState,
  recordTried,
  emptyState,
  runHeal,
} = mod;

const rec = (id, broken, fixedIn) => ({
  id,
  brokenVersions: broken.map((b) => (typeof b === "string" ? { version: b } : b)),
  ...(fixedIn ? { fixedIn } : {}),
});

test("versionGt: core dominates, fork suffix breaks ties dpkg-style", () => {
  assert.equal(versionGt("0.1.7", "0.1.6"), true);
  assert.equal(versionGt("0.1.6", "0.1.7"), false);
  assert.equal(versionGt("0.1.6", "0.1.6"), false);
  assert.equal(versionGt("0.22.1", "0.22.1-aiti.1"), true, "bare build is newer than its fork rebuild");
  assert.equal(versionGt("0.22.1-aiti.2", "0.22.1-aiti.1"), true);
  assert.equal(versionGt("0.22.1-aiti.1", "0.22.1"), false);
});

test("normalizeBrokenVersions: accepts the object form, drops dupes, keeps bare strings", () => {
  const out = normalizeBrokenVersions([
    { version: "0.1.6", reason: "missing import" },
    "0.1.8",
    { version: "0.1.6", reason: "duplicate" },
    { version: "   " },
    { reason: "no version" },
    42,
  ]);
  assert.deepEqual(out, [
    { version: "0.1.6", reason: "missing import" },
    { version: "0.1.8" },
  ]);
  assert.deepEqual(normalizeBrokenVersions(null), []);
  assert.deepEqual(normalizeBrokenVersions("0.1.6"), []);
});

test("planHeal: heals the installed broken version and carries that version's reason", () => {
  const actions = planHeal({
    records: [
      {
        id: "aiti-codehub",
        brokenVersions: [
          { version: "0.1.6", reason: "apiUrl ReferenceError" },
          { version: "0.1.8", reason: "migration crash" },
        ],
        fixedIn: "0.1.9",
      },
    ],
    installed: { "aiti-codehub": { version: "0.1.6", source: "user", enabled: true } },
    tried: {},
  });
  assert.deepEqual(actions, [
    { id: "aiti-codehub", from: "0.1.6", to: "0.1.9", reason: "apiUrl ReferenceError" },
  ]);
});

test("planHeal: never downgrades, never guesses without fixedIn, never retries a version", () => {
  const base = { installed: { x: { version: "0.1.6", source: "user" } }, tried: {} };
  assert.deepEqual(planHeal({ ...base, records: [rec("x", ["0.1.6"], "0.1.5")] }), [], "fixedIn older → skip");
  assert.deepEqual(planHeal({ ...base, records: [rec("x", ["0.1.6"])] }), [], "no fixedIn → report only");
  assert.deepEqual(planHeal({ ...base, tried: { x: ["0.1.6"] }, records: [rec("x", ["0.1.6"], "0.1.7")] }), []);
  assert.deepEqual(planHeal({ ...base, records: [rec("x", ["0.1.5"], "0.1.7")] }), [], "other version → untouched");
});

test("planHeal: healable() vetoes dev copies, disabled entries and pinned sources", () => {
  const healable = (id, entry) => entry.source === "user" && entry.enabled !== false;
  const records = [rec("a", ["1.0.0"], "1.0.1"), rec("b", ["1.0.0"], "1.0.1"), rec("c", ["1.0.0"], "1.0.1")];
  const actions = planHeal({
    records,
    installed: {
      a: { version: "1.0.0", source: "user", enabled: true },
      b: { version: "1.0.0", source: "dev", enabled: true },
      c: { version: "1.0.0", source: "user", enabled: false },
    },
    tried: {},
    healable,
  });
  assert.deepEqual(actions.map((a) => a.id), ["a"]);
});

test("mergeRecords: union of broken versions, newer fixedIn wins, older one never regresses it", () => {
  const merged = mergeRecords(
    [{ id: "x", brokenVersions: [{ version: "0.1.6", reason: "snapshot" }], fixedIn: "0.1.9" }],
    [{ id: "x", brokenVersions: [{ version: "0.1.8", reason: "catalog" }], fixedIn: "0.1.7", source: "catalog" }],
  );
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].brokenVersions.map((b) => b.version).sort(), ["0.1.6", "0.1.8"]);
  assert.equal(merged[0].fixedIn, "0.1.9", "catalog's older fix must not undo the snapshot's newer one");
  assert.equal(merged[0].source, "catalog", "diagnostics follow the later source");
});

test("recordsFromCatalog: reads the docs-site catalog, ignores entries without brokenVersions", () => {
  const records = recordsFromCatalog({
    extensions: [
      { id: "aiti-codehub", brokenVersions: [{ version: "0.1.6", reason: "apiUrl" }], fixedIn: "0.1.7" },
      { id: "aiti-folder", brokenVersions: [], fixedIn: "1.0.0" },
      { id: "aiti-href", brokenVersions: [{ version: "2.0.0" }] },
      { brokenVersions: [{ version: "1.0.0" }] },
      null,
    ],
  });
  assert.deepEqual(records.map((r) => r.id), ["aiti-codehub", "aiti-href"]);
  assert.equal(records[0].source, "catalog");
  assert.equal(records[0].fixedIn, "0.1.7");
  assert.deepEqual(recordsFromCatalog({ integrations: [] }), []);
  assert.deepEqual(recordsFromCatalog(null), []);
});

test("deprecationRecords: npm deprecate becomes a record, hint parsed out of the message", () => {
  const records = deprecationRecords("aiti-codehub", {
    versions: {
      "0.1.5": {},
      "0.1.6": { deprecated: "broken panel (apiUrl ReferenceError), fixed in 0.1.7" },
      "0.1.7": {},
    },
  });
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].brokenVersions.map((b) => b.version), ["0.1.6"]);
  assert.equal(records[0].fixedIn, "0.1.7");
  assert.equal(records[0].source, "deprecate");

  const noHint = deprecationRecords("x", { versions: { "1.0.0": { deprecated: "do not use" } } });
  assert.equal(noHint[0].fixedIn, undefined, "without a hint we report but never auto-heal");
  assert.deepEqual(deprecationRecords("x", { versions: {} }), []);
});

test("state: parse tolerates junk, recordTried accumulates without duplicates", () => {
  assert.deepEqual(parseState(null), emptyState());
  assert.deepEqual(parseState({ tried: { x: ["1.0.0", 5, ""], y: "nope" } }), { version: 1, tried: { x: ["1.0.0"] } });
  const once = recordTried(emptyState(), "x", "1.0.0");
  const twice = recordTried(once, "x", "1.0.0");
  assert.deepEqual(twice.tried.x, ["1.0.0"]);
});

test("runHeal: backs up before installing, persists each attempt, keeps going after a failure", async () => {
  const order = [];
  const persisted = [];
  const result = await runHeal({
    actions: [
      { id: "a", from: "1.0.0", to: "1.0.1", reason: "boom" },
      { id: "b", from: "2.0.0", to: "2.0.1" },
    ],
    backup: (action) => order.push(`backup:${action.id}`),
    persist: (action) => persisted.push(`${action.id}@${action.from}`),
    install: async (action) => {
      order.push(`install:${action.id}`);
      if (action.id === "a") throw new Error("registry down");
    },
  });
  assert.deepEqual(order, ["backup:a", "install:a", "backup:b", "install:b"]);
  assert.deepEqual(persisted, ["a@1.0.0", "b@2.0.0"]);
  assert.deepEqual(result.healed, ["b"]);
  assert.deepEqual(result.failed.map((f) => f.id), ["a"]);
});