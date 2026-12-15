import assert from "node:assert/strict";
import test from "node:test";

import { attachEntryMeta } from "./file-entry-meta.ts";

const entry = (name, isDir = false) => ({ name, isDir, size: 0, modified: "" });

test("attachEntryMeta: files get bytes, directories keep size 0 and get an ISO mtime", async () => {
  const entries = [entry("a.txt"), entry("sub", true)];
  const stamp = Date.UTC(2025, 0, 2, 3, 4, 5);
  const out = await attachEntryMeta("/tmp/dir", entries, {
    stat: async () => ({ size: 42, mtimeMs: stamp }),
  });
  assert.equal(out[0].size, 42);
  assert.equal(out[0].modified, "2025-01-02T03:04:05.000Z");
  assert.equal(out[1].size, 0);
  assert.equal(out[1].modified, "2025-01-02T03:04:05.000Z");
});

test("attachEntryMeta: a failing stat leaves that entry's placeholders intact", async () => {
  const entries = [entry("ok.txt"), entry("gone.txt")];
  const out = await attachEntryMeta("/tmp/dir", entries, {
    stat: async (filePath) => {
      if (filePath.endsWith("gone.txt")) throw new Error("ENOENT");
      return { size: 7, mtimeMs: 0 };
    },
  });
  assert.equal(out[0].size, 7);
  assert.equal(out[0].modified, "1970-01-01T00:00:00.000Z");
  assert.equal(out[1].size, 0);
  assert.equal(out[1].modified, "");
});

test("attachEntryMeta: bound concurrency and stop at the time budget", async () => {
  const entries = Array.from({ length: 40 }, (_, i) => entry(`f${i}`));
  let inFlight = 0;
  let peak = 0;
  const started = Date.now();
  const out = await attachEntryMeta("/tmp/dir", entries, {
    concurrency: 4,
    budgetMs: 20,
    stat: async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 50));
      inFlight--;
      return { size: 1, mtimeMs: 0 };
    },
  });
  const elapsed = Date.now() - started;
  assert.ok(peak <= 4, `peak concurrency ${peak} exceeded 4`);
  assert.ok(elapsed < 1000, `budget not honoured: ${elapsed}ms`);
  // Every entry still exists so the caller keeps the listing; unfilled ones stay placeholders.
  assert.equal(out.length, entries.length);
  assert.ok(out.some((item) => item.modified === ""));
});
