import assert from "node:assert/strict";
import test from "node:test";
import {
  compareVersions,
  isBehind,
  isValidVersion,
  normalizeVersion,
  parseVersion,
  parseVersionOutput,
  stripAnsi,
} from "./version.ts";

test("strips ANSI colour codes from version banners", () => {
  assert.equal(stripAnsi("\u001b[32m1.2.3\u001b[0m"), "1.2.3");
  assert.equal(stripAnsi("plain"), "plain");
});

test("parses the first semver out of multi-line CLI output", () => {
  assert.equal(parseVersion("claude 2.0.1 (build abc)")?.raw, "2.0.1");
  assert.equal(parseVersion("v0.16.1")?.raw, "0.16.1");
  assert.equal(parseVersion("no version here"), null);
  assert.equal(parseVersion("node v22.19.0")?.raw, "22.19.0");
});

test("normalizes v prefixes and build metadata away", () => {
  assert.equal(normalizeVersion("v1.2.3+build.7"), "1.2.3");
  assert.equal(normalizeVersion("1.2.3-beta.1"), "1.2.3-beta.1");
  assert.equal(normalizeVersion("nope"), null);
  assert.equal(isValidVersion("1.2.3"), true);
  assert.equal(isValidVersion("1.2"), false);
});

test("prefers the extension parser and degrades a throwing one to null", () => {
  assert.equal(parseVersionOutput("Version: 9.9.9", (t) => t.replace("Version: ", "")), "9.9.9");
  assert.equal(parseVersionOutput("9.9.9", () => { throw new Error("boom"); }), null);
  assert.equal(parseVersionOutput("9.9.9", () => "not-a-version"), null);
});

test("compares releases and prereleases with semver precedence", () => {
  assert.equal(compareVersions("1.2.3", "1.2.4"), -1);
  assert.equal(compareVersions("2.0.0", "1.99.99"), 1);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("1.2.3-alpha", "1.2.3"), -1);
  assert.equal(compareVersions("1.2.3-alpha.2", "1.2.3-alpha.10"), -1);
  assert.equal(compareVersions("1.2.3-beta", "1.2.3-alpha"), 1);
  assert.equal(compareVersions("1.2.3-1", "1.2.3-alpha"), -1);
  assert.equal(compareVersions("nope", "1.0.0"), null);
});

test("only a strictly older installed version counts as behind", () => {
  assert.equal(isBehind("1.2.2", "1.2.3"), true);
  assert.equal(isBehind("1.2.3", "1.2.3"), false);
  assert.equal(isBehind("1.2.4", "1.2.3"), false);
  assert.equal(isBehind(null, "1.2.3"), false);
  assert.equal(isBehind("1.2.3", null), false);
});
