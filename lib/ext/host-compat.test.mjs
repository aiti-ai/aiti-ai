/**
 * Host-side host-version requirement tests.
 *
 * Two jobs:
 *   1. pin the host adjudication matrix (same expectations as the extension-side twin);
 *   2. cross-check the host TS copy against the canonical `extensions/_shared/host-compat.mjs`
 *      over the same inputs — the host npm package cannot import the shared module, so a
 *      drift test is the only thing keeping the two copies honest.
 *
 * Run: npm test (full host suite) or node --experimental-strip-types --test lib/ext/host-compat.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compareHostVersions,
  satisfiesHostRange,
  parseHostVersion,
  hostCompatInfo,
  readHostCompatDeclaration,
  HOST_COMPAT_STRICT_BLOCKED,
} from "./host-compat.ts";

// The extension-side twin is plain ESM; import it in the tests only (never from lib code).
const shared = await import("../../extensions/_shared/host-compat.mjs");

test("constants and parsing match the shared twin", () => {
  assert.deepEqual(HOST_COMPAT_STRICT_BLOCKED, ["host_too_old", "host_too_new", "invalid"]);
  const inputs = ["0.22.1", "0.22", "v0.22.1-aiti.3", "0.22.1+build.7", "1", "x", "", "0.22.1.2", 22];
  for (const input of inputs) {
    assert.deepEqual(parseHostVersion(input), shared.parseHostVersion(input), `parse ${String(input)}`);
  }
});

test("ordering matrix is dpkg-ish and shared", () => {
  const asc = [
    "0.21.9",
    "0.22.0",
    "0.22.1",
    "0.22.1-aiti.1",
    "0.22.1-aiti.2",
    "0.22.1-aiti.9",
    "0.22.1-aiti.10",
    "0.22.2",
    "0.23.0-aiti.1",
  ];
  for (let i = 0; i < asc.length - 1; i += 1) {
    assert.equal(compareHostVersions(asc[i], asc[i + 1]), -1);
    assert.equal(shared.compareHostVersions(asc[i], asc[i + 1]), -1);
  }
  assert.equal(compareHostVersions("nope", "0.22.0"), null);
});

test("range matrix is shared", () => {
  const ranges = [
    ">=0.22.0", "^0.22.0", "~0.22", "1.x", "0.22", ">=0.22.0 <0.24.0",
    "<0.24.0 || >=0.29.0", "0.22.0 - 0.23.0", "*", "garbage >", "",
  ];
  const versions = ["0.21.9-aiti.9", "0.22.0", "0.22.1-aiti.1", "0.23.9", "0.24.0", "0.30.0", "1.9.0", "2.0.0", "nope"];
  for (const range of ranges) {
    for (const version of versions) {
      assert.equal(
        satisfiesHostRange(version, range),
        shared.satisfiesHostRange(version, range),
        `${version} in "${range}"`,
      );
    }
  }
  assert.equal(satisfiesHostRange("0.22.1-aiti.1", ">=0.22.0"), true);
  assert.equal(satisfiesHostRange("0.23.0", "^0.22.0"), false);
});

test("declaration + state matrix", () => {
  const pkg = (host, hostFeatures) => ({
    piWeb: { ...(host !== undefined ? { host } : {}), ...(hostFeatures ? { hostFeatures } : {}) },
  });
  const cases = [
    [{}, "0.22.1-aiti.1"],
    [pkg(">=0.22.0"), "0.22.1-aiti.1"],
    [pkg(">=0.22.0"), "0.21.9"],
    [pkg(">=0.22.0"), null],
    [pkg("<0.24.0"), "0.24.1"],
    [pkg("garbage"), "0.22.0"],
    [pkg(undefined, { "new-api": "0.23.0" }), "0.22.1-aiti.4"],
    [pkg(">=0.21.0", { "old-api": "0.21.0" }), "0.22.1-aiti.4"],
    [pkg(undefined, { bad: "x" }), "0.22.0"],
  ];
  for (const [pkgInput, hostVersion] of cases) {
    assert.deepEqual(
      hostCompatInfo(pkgInput, hostVersion),
      shared.hostCompatInfo(pkgInput, hostVersion),
      JSON.stringify(pkgInput),
    );
  }
  assert.equal(hostCompatInfo(pkg(">=0.22.0"), "0.21.9").state, "host_too_old");
  assert.equal(hostCompatInfo(pkg("<0.24.0"), "0.24.1").state, "host_too_new");
  assert.equal(hostCompatInfo(pkg(">=0.22.0"), "0.22.1-aiti.1").state, "ok");
  assert.equal(hostCompatInfo({}, "0.22.0").state, "missing");

  assert.deepEqual(
    readHostCompatDeclaration({ piWeb: { host: " >=0.22.0 ", hostFeatures: { alpha: "0.22.0" } } }),
    { host: ">=0.22.0", features: [{ name: "alpha", since: "0.22.0" }], errors: [] },
  );
});