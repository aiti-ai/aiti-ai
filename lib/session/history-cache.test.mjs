import assert from "node:assert/strict";
import test from "node:test";
import { clearSessionHistory, cachedSessionHistory, preferCachedHistory, rememberSessionHistory } from "./history-cache.ts";

const page = (total) => ({
  messages: Array.from({ length: Math.min(total, 50) }, (_, i) => `live-${total - Math.min(total, 50) + i}`),
  entryIds: Array.from({ length: Math.min(total, 50) }, (_, i) => `ext-${total - Math.min(total, 50) + i}`),
  oldestEntryId: `ext-${Math.max(0, total - 50)}`,
  hasMore: total > 50,
  totalCount: total,
});

test("a switch-time snapshot never shadows a live handle that has caught up or grown", () => {
  const live = page(2558);
  const kept = preferCachedHistory(Array.from({ length: 2233 }, (_, i) => `old-${i}`), live);
  assert.equal(kept, live, "paged live history (50 of 2558) beats the shorter 2233-entry snapshot");
  assert.equal(kept.totalCount, 2558);
  assert.equal(kept.messages.at(-1), "live-2557");
});

test("the snapshot is still used while the live handle's full history is shorter", () => {
  const cached = Array.from({ length: 120 }, (_, i) => `old-${i}`);
  const preferred = preferCachedHistory(cached, page(30));
  assert.deepEqual(preferred.messages, cached);
  assert.equal(preferred.entryIds[0], "cached-0");
  assert.equal(preferred.entryIds[119], "cached-119");
  assert.equal(preferred.hasMore, false);
  assert.equal(preferred.oldestEntryId, null);
  assert.equal(preferred.totalCount, 120);
});

test("equal counts prefer the live handle copy", () => {
  const live = page(80);
  assert.equal(preferCachedHistory(Array.from({ length: 80 }, (_, i) => `old-${i}`), live), live);
  assert.equal(preferCachedHistory(undefined, live), live);
});

test("history cache lookups prefer the longest snapshot across id spellings", () => {
  rememberSessionHistory(["native:abc"], ["one"]);
  rememberSessionHistory(["composite:abc"], ["one", "two"]);
  try {
    assert.deepEqual(cachedSessionHistory(["plain", "native:abc", "composite:abc"]), ["one", "two"]);
    assert.deepEqual(cachedSessionHistory(["native:abc"]), ["one"]);
  } finally {
    clearSessionHistory(["native:abc", "composite:abc"]);
  }
});
