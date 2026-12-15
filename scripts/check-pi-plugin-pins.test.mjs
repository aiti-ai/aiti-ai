// Tests for scripts/check-pi-plugin-pins.mjs — pure decision table + pack closure.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrokenImports, parseArgs, planUpdates, planVendorPins, resolveRegistry, semverCmp, vendorPins } from "./check-pi-plugin-pins.mjs";

const reg = (versions, latest) => ({ versions: new Set(versions), latest, tarballs: new Map() });

test("parseArgs defaults and validation", () => {
  assert.deepEqual(parseArgs([]), { target: "official", write: false, strict: false, json: false });
  assert.equal(parseArgs(["--target", "staging", "--write", "--strict", "--json"]).target, "staging");
  assert.throws(() => parseArgs(["--target", "aliyun"]), /unknown --target/);
  assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
});

test("resolveRegistry: official is public, staging needs private config", () => {
  const emptyHome = mkdtempSync(join(tmpdir(), "pins-home-"));
  assert.equal(resolveRegistry("official", {}, emptyHome), "https://registry.npmjs.org/");
  assert.throws(() => resolveRegistry("staging", {}, emptyHome), /staging registry not configured/);
  assert.equal(
    resolveRegistry("staging", { AITI_RELEASE_REDACT: JSON.stringify({ stagingRegistry: "https://npm.example/" }) }, emptyHome),
    "https://npm.example/",
  );
  rmSync(emptyHome, { recursive: true, force: true });
});

test("planUpdates: pin on registry, matching latest and local → ok", () => {
  const rows = planUpdates(
    [{ pkg: "@x/a", version: "1.2.3" }],
    new Map([["@x/a", reg(["1.2.3"], "1.2.3")]]),
    new Map([["@x/a", "1.2.3"]]),
  );
  assert.equal(rows[0].status, "ok");
  assert.equal(rows[0].nextPin, "1.2.3");
});

test("planUpdates: pin missing on the registry → unpublished, next pin = latest", () => {
  const rows = planUpdates(
    [{ pkg: "@x/a", version: "9.9.9" }],
    new Map([["@x/a", reg(["1.2.3"], "1.2.3")]]),
    new Map(),
  );
  assert.equal(rows[0].status, "unpublished");
  assert.equal(rows[0].nextPin, "1.2.3");
});

test("planUpdates: local bump not published yet → pending-release, pin untouched", () => {
  const rows = planUpdates(
    [{ pkg: "@x/a", version: "1.2.2" }],
    new Map([["@x/a", reg(["1.2.2"], "1.2.2")]]),
    new Map([["@x/a", "1.2.3"]]),
  );
  assert.equal(rows[0].status, "pending-release");
  assert.equal(rows[0].nextPin, "1.2.2");
});

test("planUpdates: published local version ahead of the pin → drift to the newest", () => {
  const rows = planUpdates(
    [{ pkg: "@x/a", version: "1.2.2" }],
    new Map([["@x/a", reg(["1.2.2", "1.2.3"], "1.2.3")]]),
    new Map([["@x/a", "1.2.3"]]),
  );
  assert.equal(rows[0].status, "drift");
  assert.equal(rows[0].nextPin, "1.2.3");
});

test("planUpdates: pin already at registry latest while the repo lags → ok (never downgrade)", () => {
  const rows = planUpdates(
    [{ pkg: "@x/a", version: "0.4.14" }],
    new Map([["@x/a", reg(["0.4.13", "0.4.14"], "0.4.14")]]),
    new Map([["@x/a", "0.4.13"]]),
  );
  assert.equal(rows[0].status, "ok");
  assert.equal(rows[0].nextPin, "0.4.14");
});

test("planUpdates: local version published but not tagged latest → follow the local one", () => {
  const rows = planUpdates(
    [{ pkg: "@x/a", version: "1.2.3" }],
    new Map([["@x/a", reg(["1.2.3", "1.2.4"], "1.2.3")]]),
    new Map([["@x/a", "1.2.4"]]),
  );
  assert.equal(rows[0].status, "drift");
  assert.equal(rows[0].nextPin, "1.2.4");
});

test("semverCmp orders releases and prereleases", () => {
  assert.equal(semverCmp("0.1.10", "0.1.9"), 1);
  assert.equal(semverCmp("0.1.9", "0.1.10"), -1);
  assert.equal(semverCmp("1.0.0", "1.0.0"), 0);
  assert.equal(semverCmp("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(semverCmp("0.17.0-aiti.1", "0.17.0"), -1);
});

test("planUpdates: repo version behind the registry → local-stale, pin stays on latest", () => {
  const rows = planUpdates(
    [{ pkg: "@x/a", version: "0.1.1" }],
    new Map([["@x/a", reg(["0.1.1"], "0.1.1")]]),
    new Map([["@x/a", "0.1.0"]]),
  );
  assert.equal(rows[0].status, "local-stale");
  assert.equal(rows[0].nextPin, "0.1.1");
});

test("planUpdates: no local copy → follow registry latest", () => {
  const rows = planUpdates(
    [{ pkg: "@x/a", version: "0.1.7" }],
    new Map([["@x/a", reg(["0.1.7", "0.1.9"], "0.1.9")]]),
    new Map(),
  );
  assert.equal(rows[0].status, "drift");
  assert.equal(rows[0].nextPin, "0.1.9");
});

test("planUpdates: registry lookup failure is reported, not silently ok", () => {
  const rows = planUpdates(
    [{ pkg: "@x/a", version: "1.0.0" }],
    new Map([["@x/a", { error: "boom", versions: new Set(), latest: null, tarballs: new Map() }]]),
    new Map(),
  );
  assert.equal(rows[0].status, "unknown");
});

test("findBrokenImports: dynamic import of an unpacked sibling is caught", () => {
  const files = [
    { path: "src/index.ts", text: 'export const a = 1;\n' },
    { path: "src/recognition.ts", text: 'await import("../lib/recognize.ts");\n' },
  ];
  const problems = findBrokenImports(files);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].spec, "../lib/recognize.ts");
});

test("findBrokenImports: packaged siblings, static imports and require all resolve", () => {
  const files = [
    { path: "src/index.ts", text: 'import { x } from "./ledger.ts";\nimport y from "./types";\nconst z = require("./loose.cjs");\nimport("../lib/recognize.ts");\n' },
    { path: "src/ledger.ts", text: "" },
    { path: "src/types.ts", text: "" },
    { path: "src/loose.cjs", text: "" },
    { path: "lib/recognize.ts", text: "" },
  ];
  assert.deepEqual(findBrokenImports(files), []);
});

test("findBrokenImports: bare package specifiers and binary files are ignored", () => {
  const files = [
    { path: "src/a.ts", text: 'import fs from "node:fs";\nimport x from "@scope/pkg";\n' },
    { path: "dist/bin.js", text: null },
  ];
  assert.deepEqual(findBrokenImports(files), []);
});

test("vendorPins scans extensions/*/vendor/*/package.json", () => {
  const root = mkdtempSync(join(tmpdir(), "pins-vendor-"));
  mkdirSync(join(root, "extensions", "ext-a", "vendor", "pkg-a"), { recursive: true });
  writeFileSync(join(root, "extensions", "ext-a", "vendor", "pkg-a", "package.json"), JSON.stringify({ name: "@x/a", version: "1.2.3" }));
  mkdirSync(join(root, "extensions", "ext-a", "vendor", "assets"), { recursive: true });
  try {
    const pins = vendorPins(root);
    assert.equal(pins.length, 1);
    assert.deepEqual([pins[0].owner, pins[0].pkg, pins[0].version], ["ext-a", "@x/a", "1.2.3"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planVendorPins: unpublished pin and stale copy are errors, matching copy is ok", () => {
  const registry = new Map([
    ["@x/a", reg(["1.2.3", "1.2.4"], "1.2.4")],
    ["@x/b", reg(["2.0.0"], "2.0.0")],
    ["@x/c", reg(["3.0.0"], "3.0.0")],
  ]);
  const local = new Map([["@x/a", "1.2.4"], ["@x/b", "2.0.0"]]);
  const rows = planVendorPins([
    { owner: "e1", pkg: "@x/a", version: "1.2.3" }, // published but behind the source
    { owner: "e2", pkg: "@x/b", version: "2.0.1" }, // never published
    { owner: "e3", pkg: "@x/b", version: "2.0.0" }, // matches the source
    { owner: "e4", pkg: "@x/c", version: "3.0.0" }, // no local source to compare
  ], registry, local);
  assert.deepEqual(rows.map((r) => r.status), ["stale", "unpublished", "ok", "ok"]);
});

test("planVendorPins: registry lookup failure is reported, not silently ok", () => {
  const rows = planVendorPins(
    [{ owner: "e", pkg: "@x/a", version: "1.0.0" }],
    new Map([["@x/a", { error: "boom", versions: new Set(), latest: null, tarballs: new Map() }]]),
    new Map(),
  );
  assert.equal(rows[0].status, "unknown");
});
