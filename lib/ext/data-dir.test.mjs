/**
 * data-dir tests — host directory resolution must match ext-shared/paths.ts.
 *
 * Run: node --test lib/ext/data-dir.test.mjs
 *
 * The host cannot import @aiti-ai/ext-shared (extension layer), so the two modules
 * are separate implementations. This test is the contract: the same env matrix must
 * produce the same directories on both sides. A drift here is exactly how an
 * isolated instance ends up writing into the real home.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

const host = await import("./data-dir.ts");
const shared = await import("../../extensions/_shared/paths.ts");

const ENV_KEYS = [
  "PI_CODING_AGENT_DIR",
  "PI_WEB_DEV_DIST",
  "PI_WEB_DEV_DIR",
  "PI_WEB_DATA_DIR",
  "PI_WEB_EXTENSIONS_DIR",
  "PI_WEB_JITI_CACHE_DIR",
  "PI_WEB_PKG_DIR",
  "PI_WEB_BUNDLED_EXTENSIONS_DIR",
  "PI_WEB_EXTRA_EXTENSIONS_DIRS",
];

function withEnv(values, run) {
  const saved = new Map();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  try {
    return run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function pairs(env) {
  return withEnv(env, () => [
    ["webRoot", host.webRoot(), shared.webRoot()],
    ["extensionsRoot", host.extensionsRoot(), shared.extensionsRoot()],
    ["dataRoot", host.dataRoot(), shared.dataRoot()],
    ["jitiCacheDir", host.jitiCacheDir(), shared.jitiCacheDir()],
    ["pkgDir", host.pkgDir(), shared.pkgDir()],
    ["bundledExtensionsRoot", host.bundledExtensionsRoot(), shared.bundledExtensionsRoot()],
    ["devWebRoot", host.devWebRoot(), shared.devWebRoot()],
  ]);
}

const MATRIX = [
  ["defaults (prod)", {}],
  ["dev instance", { PI_WEB_DEV_DIST: "1" }],
  ["dev with custom suffix", { PI_WEB_DEV_DIST: "1", PI_WEB_DEV_DIR: "b" }],
  ["prod with dev suffix set", { PI_WEB_DEV_DIR: "b" }],
  [
    "all explicit overrides",
    {
      PI_WEB_DEV_DIST: "1",
      PI_WEB_DEV_DIR: "b",
      PI_WEB_DATA_DIR: "/srv/data",
      PI_WEB_EXTENSIONS_DIR: "/srv/ext",
      PI_WEB_JITI_CACHE_DIR: "/srv/jiti",
      PI_WEB_PKG_DIR: "/srv/pkg",
      PI_WEB_BUNDLED_EXTENSIONS_DIR: "/srv/bundled",
    },
  ],
  ["blank overrides do not shadow defaults", { PI_WEB_DATA_DIR: "  ", PI_WEB_EXTENSIONS_DIR: " " }],
];

for (const [label, env] of MATRIX) {
  test(`host and ext-shared agree: ${label}`, () => {
    for (const [name, hostValue, sharedValue] of pairs(env)) {
      assert.equal(hostValue, sharedValue, `${name} drifted: host=${hostValue} shared=${sharedValue}`);
    }
  });
}

test("devRootSuffix honours PI_WEB_DEV_DIR and blanks", () => {
  withEnv({}, () => assert.equal(host.devRootSuffix(), "web-dev"));
  withEnv({ PI_WEB_DEV_DIR: "b" }, () => assert.equal(host.devRootSuffix(), "web-b"));
  withEnv({ PI_WEB_DEV_DIR: "  " }, () => assert.equal(host.devRootSuffix(), "web-dev"));
});

test("host devWebRoot is independent of PI_WEB_DEV_DIST", () => {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  withEnv({}, () => {
    const expected = join(home, ".pi", "web-dev");
    assert.equal(host.devWebRoot(), expected);
    assert.equal(host.prodWebRoot(), join(home, ".pi", "web"));
  });
});

test("extraExtensionsRoots matches on order, blanks and duplicates", () => {
  const value = " /a , ,/b,/a ";
  const hostRoots = withEnv({ PI_WEB_EXTRA_EXTENSIONS_DIRS: value }, () => host.extraExtensionsRoots());
  assert.deepEqual(hostRoots, shared.extraExtensionsRoots({ PI_WEB_EXTRA_EXTENSIONS_DIRS: value }));
  assert.equal(hostRoots.length, 2);
});
