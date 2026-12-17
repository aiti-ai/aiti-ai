/**
 * session-manager — index DB path resolution (instance split).
 *
 * Run: node --experimental-strip-types --test extensions/session-manager/lib/index-db-path.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { indexDbPath } = await import("./index-db-path.ts");

const KEYS = ["PI_WEB_DEV_DIST", "PI_SM_INDEX_DB"];

function withEnv(env, fn) {
  const saved = {};
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, env);
  try { return fn(); } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("defaults to <configDir>/../cache/index.sqlite (prod)", () => {
  withEnv({}, () => {
    assert.equal(indexDbPath("/data/session-manager/config"), "/data/session-manager/cache/index.sqlite");
  });
});

test("host-provided cacheDir wins over the configDir-derived default", () => {
  withEnv({}, () => {
    assert.equal(indexDbPath("/data/session-manager/config", "/custom/cache"), "/custom/cache/index.sqlite");
  });
});

test("dev dist uses index-dev.sqlite next to prod's index.sqlite", () => {
  withEnv({ PI_WEB_DEV_DIST: "1" }, () => {
    assert.equal(indexDbPath("/data/session-manager/config"), "/data/session-manager/cache/index-dev.sqlite");
  });
});

test("PI_SM_INDEX_DB explicit override wins over every heuristic", () => {
  withEnv({ PI_SM_INDEX_DB: "/isolated/index.sqlite" }, () => {
    assert.equal(indexDbPath("/data/session-manager/config"), "/isolated/index.sqlite");
    assert.equal(indexDbPath("/data/session-manager/config", "/custom/cache"), "/isolated/index.sqlite");
  });
  withEnv({ PI_SM_INDEX_DB: "/isolated/index.sqlite", PI_WEB_DEV_DIST: "1" }, () => {
    assert.equal(indexDbPath("/data/session-manager/config"), "/isolated/index.sqlite");
  });
});

test("blank PI_SM_INDEX_DB falls back to the instance heuristic", () => {
  withEnv({ PI_SM_INDEX_DB: "   ", PI_WEB_DEV_DIST: "1" }, () => {
    assert.equal(indexDbPath("/data/session-manager/config"), "/data/session-manager/cache/index-dev.sqlite");
  });
});
