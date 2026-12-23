import assert from "node:assert/strict";
import test from "node:test";
import { shouldProbe, stampOf, VersionCache } from "./stamp.ts";

test("stamps combine file identity fields", () => {
  assert.equal(stampOf({ dev: 1, ino: 2, mtimeMs: 3, size: 4 }), "1:2:3:4");
});

test("probing is skipped only for a known version on an unchanged file", () => {
  const entry = { stamp: "s1", version: "1.2.3", at: 1000 };
  assert.equal(shouldProbe(entry, "s1", 2000), false);
  assert.equal(shouldProbe(entry, "s2", 2000), true);
  assert.equal(shouldProbe(entry, "s1", 2000, { force: true }), true);
  assert.equal(shouldProbe(undefined, "s1", 2000), true);
  assert.equal(shouldProbe(entry, null, 2000), true);
});

test("an unread version is retried after the retry window, not on every check", () => {
  const entry = { stamp: "s1", version: null, at: 1000 };
  assert.equal(shouldProbe(entry, "s1", 1000 + 60_000), false);
  assert.equal(shouldProbe(entry, "s1", 1000 + 600_000), true);
  assert.equal(shouldProbe(entry, "s1", 1000 + 60_000, { unreadRetryMs: 30_000 }), true);
});

test("the cache is bounded and survives a JSON round-trip", () => {
  const cache = new VersionCache(2);
  cache.set("a", { stamp: "1", version: "1.0.0", at: 1 });
  cache.set("b", { stamp: "2", version: null, at: 2 });
  cache.set("c", { stamp: "3", version: "3.0.0", at: 3 });
  assert.equal(cache.get("a"), undefined);
  const restored = VersionCache.fromJSON(cache.toJSON());
  assert.deepEqual(restored.get("c"), { stamp: "3", version: "3.0.0", at: 3 });
  assert.deepEqual(VersionCache.fromJSON({ bad: { stamp: 1 } }).toJSON(), {});
});
