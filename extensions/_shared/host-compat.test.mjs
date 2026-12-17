/**
 * host-compat unit tests (pure functions).
 * Run: node scripts/test-web-ext.mjs --only _shared  (or node --test this file)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseHostVersion,
  compareHostVersions,
  parseHostRange,
  satisfiesHostRange,
  rangeFloor,
  rangeCeiling,
  readHostCompatDeclaration,
  hostCompatInfo,
  HOST_COMPAT_STRICT_BLOCKED,
} from "./host-compat.mjs";

test("parseHostVersion: partials, suffixes, build metadata", () => {
  assert.deepEqual(parseHostVersion("0.22.1"), { raw: "0.22.1", parts: [0, 22, 1], specified: 3, suffix: null });
  assert.deepEqual(parseHostVersion("0.22"), { raw: "0.22", parts: [0, 22, 0], specified: 2, suffix: null });
  assert.deepEqual(parseHostVersion("v0.22.1-aiti.3"), {
    raw: "v0.22.1-aiti.3", parts: [0, 22, 1], specified: 3, suffix: "aiti.3",
  });
  assert.equal(parseHostVersion("0.22.1+build.7").suffix, null);
  assert.equal(parseHostVersion(0.22), null);
  assert.equal(parseHostVersion(""), null);
  assert.equal(parseHostVersion("0.22.1.2"), null);
});

test("compareHostVersions: dpkg-ish fork ordering", () => {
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
    assert.equal(compareHostVersions(asc[i], asc[i + 1]), -1, `${asc[i]} < ${asc[i + 1]}`);
    assert.equal(compareHostVersions(asc[i + 1], asc[i]), 1, `${asc[i + 1]} > ${asc[i]}`);
  }
  assert.equal(compareHostVersions("0.22.1-aiti.1", "0.22.1-aiti.1"), 0);
  assert.equal(compareHostVersions("0.22", "0.22.0"), 0);
  assert.equal(compareHostVersions("nope", "0.22.0"), null);
});

test("satisfiesHostRange: comparators and npm-style sugar", () => {
  assert.equal(satisfiesHostRange("0.22.1-aiti.1", ">=0.22.0"), true);
  assert.equal(satisfiesHostRange("0.21.9-aiti.9", ">=0.22.0"), false);
  assert.equal(satisfiesHostRange("0.22.1-aiti.1", "^0.22.0"), true);
  assert.equal(satisfiesHostRange("0.23.0", "^0.22.0"), false);
  assert.equal(satisfiesHostRange("0.22.5", "~0.22.0"), true);
  assert.equal(satisfiesHostRange("0.22.5", "~0.22"), true);
  assert.equal(satisfiesHostRange("0.23.0", "~0.22.0"), false);
  assert.equal(satisfiesHostRange("1.4.0", "^1.2.3"), true);
  assert.equal(satisfiesHostRange("2.0.0", "^1.2.3"), false);
  assert.equal(satisfiesHostRange("1.9.0", "1.x"), true);
  assert.equal(satisfiesHostRange("2.0.0", "1.x"), false);
  assert.equal(satisfiesHostRange("0.22.3", "0.22"), true);
  assert.equal(satisfiesHostRange("0.23.0", "0.22"), false);
  assert.equal(satisfiesHostRange("0.24.0", ">=0.22.0 <0.24.0"), false);
  assert.equal(satisfiesHostRange("0.23.9", ">=0.22.0 <0.24.0"), true);
  assert.equal(satisfiesHostRange("0.30.0", "<0.24.0 || >=0.29.0"), true);
  assert.equal(satisfiesHostRange("0.25.0", "<0.24.0 || >=0.29.0"), false);
  assert.equal(satisfiesHostRange("0.23.5", "0.22.0 - 0.23.0"), false);
  assert.equal(satisfiesHostRange("0.23.0", "0.22.0 - 0.23.0"), true);
  assert.equal(satisfiesHostRange("0.1.0", "*"), true);
  assert.equal(satisfiesHostRange("0.22.0", "garbage >"), null);
  assert.equal(satisfiesHostRange("not-a-version", ">=0.22.0"), null);
  assert.equal(parseHostRange(""), null);
});

test("rangeFloor / rangeCeiling", () => {
  assert.deepEqual(rangeFloor(">=0.22.0 <0.24.0"), { version: "0.22.0", exclusive: false });
  assert.deepEqual(rangeFloor(">0.22.0"), { version: "0.22.0", exclusive: true });
  assert.deepEqual(rangeFloor("^0.22.0"), { version: "0.22.0", exclusive: false });
  assert.equal(rangeFloor("<0.24.0"), null);
  assert.deepEqual(rangeFloor(">=99.0.0 || 0.1.x"), { version: "0.1.0", exclusive: false });
  assert.deepEqual(rangeCeiling("<0.24.0"), { version: "0.24.0", exclusive: true });
  assert.deepEqual(rangeCeiling("<=0.24.0"), { version: "0.24.0", exclusive: false });
  assert.equal(rangeCeiling(">=0.22.0"), null);
});

test("readHostCompatDeclaration: shapes and errors", () => {
  assert.deepEqual(readHostCompatDeclaration(null), { host: null, features: [], errors: [] });
  assert.deepEqual(
    readHostCompatDeclaration({ piWeb: { host: " >=0.22.0 ", hostFeatures: { alpha: "0.22.0" } } }),
    { host: ">=0.22.0", features: [{ name: "alpha", since: "0.22.0" }], errors: [] },
  );
  assert.equal(readHostCompatDeclaration({ piWeb: { host: "" } }).errors.length, 1);
  assert.equal(readHostCompatDeclaration({ piWeb: { host: 22 } }).errors.length, 1);
  assert.equal(readHostCompatDeclaration({ piWeb: "nope" }).errors.length, 1);
  assert.equal(readHostCompatDeclaration({ piWeb: { hostFeatures: { x: 1 } } }).errors.length, 1);
  assert.equal(readHostCompatDeclaration({ piWeb: { hostFeatures: [] } }).errors.length, 1);
});

test("hostCompatInfo: state matrix", () => {
  const pkg = (host, hostFeatures) => ({ piWeb: { host, ...(hostFeatures ? { hostFeatures } : {}) } });

  assert.equal(hostCompatInfo({}, "0.22.1-aiti.1").state, "missing");
  assert.equal(hostCompatInfo(pkg(">=0.22.0"), "0.22.1-aiti.1").state, "ok");
  assert.equal(hostCompatInfo(pkg(">=0.22.0"), "0.21.9").state, "host_too_old");
  assert.equal(hostCompatInfo(pkg(">=0.22.0"), "0.22.0").state, "ok");
  assert.equal(hostCompatInfo(pkg("<0.24.0"), "0.24.1").state, "host_too_new");
  assert.equal(hostCompatInfo(pkg("garbage"), "0.22.0").state, "invalid");
  assert.equal(hostCompatInfo(pkg(">=0.22.0"), "not-a-version").state, "unknown");
  assert.equal(hostCompatInfo(pkg(">=0.22.0"), null).state, "unknown");
  assert.equal(hostCompatInfo(pkg(undefined, { "needs-22": "nope" }), "0.22.0").state, "invalid");

  const featureTooNew = hostCompatInfo(pkg(">=0.21.0", { "new-api": "0.23.0" }), "0.22.1-aiti.4");
  assert.equal(featureTooNew.state, "host_too_old");
  assert.equal(featureTooNew.effectiveMin, "0.23.0");
  assert.deepEqual(featureTooNew.features, [{ name: "new-api", since: "0.23.0" }]);
  assert.match(featureTooNew.detail, /new-api@0\.23\.0/);

  const featureOk = hostCompatInfo(pkg(">=0.22.0", { "old-api": "0.21.0" }), "0.22.1-aiti.4");
  assert.equal(featureOk.state, "ok");
  assert.equal(featureOk.effectiveMin, "0.22.0");

  assert.deepEqual(HOST_COMPAT_STRICT_BLOCKED, ["host_too_old", "host_too_new", "invalid"]);
});