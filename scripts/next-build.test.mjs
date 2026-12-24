// Heap-ceiling policy for `npm run build` (scripts/next-build.mjs). The numbers are a
// compatibility surface: CI runners (16 GB) must keep their headroom, while the big
// workstations need room past the 4 GB default that used to abort the build.
import test from "node:test";
import assert from "node:assert/strict";
import { webpackHeapMb } from "./next-build.mjs";

const GB = 2 ** 30;
const gb = (n) => webpackHeapMb(n * GB) / 1024;

test("small hosts keep V8's default-ish ceiling", () => {
  assert.equal(gb(4), 4);
  assert.equal(gb(8), 4);
  assert.equal(gb(16), 8); // GitHub's ubuntu-latest runners
});

test("large hosts scale up to 60% of RAM, capped at 24 GB", () => {
  assert.equal(gb(32), 19);
  assert.equal(gb(58), 24); // 0.6 × 58 = 34.8 → capped
  assert.equal(gb(128), 24);
});

test("an explicit NODE_OPTIONS wins over the policy", async () => {
  const { buildEnv } = await import("./next-build.mjs");
  const pinned = { NODE_OPTIONS: "--max-old-space-size=2048" };
  assert.equal(buildEnv(pinned).NODE_OPTIONS, "--max-old-space-size=2048");
  const merged = buildEnv({ NODE_OPTIONS: "--trace-warnings" }).NODE_OPTIONS;
  assert.match(merged, /^--trace-warnings --max-old-space-size=\d+$/);
});