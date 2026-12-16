/**
 * aiti-cmd-log · long-command timing tests (threshold resolution, aggregation,
 * failure split, estimate, index lookup).
 *
 * Run: node --experimental-strip-types --test timing.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const timing = await import("./timing.ts");

let seq = 0;
function entry(over = {}) {
  seq += 1;
  return {
    ts: "2026-01-01T00:00:00.000Z",
    cwd: "/repo",
    command: "npm run build",
    durationMs: 30_000,
    exitCode: 0,
    isError: false,
    toolCallId: `call-${seq}`,
    ...over,
  };
}

function run(over = {}) {
  return { cwd: "/repo", command: "build", durationMs: 20_000, failed: false, ts: "2026-01-01T00:00:00.000Z", ...over };
}

test("normalizeCommand / normalizeCwd", () => {
  assert.equal(timing.normalizeCommand("a\r\nb\r\n  "), "a\nb");
  assert.equal(timing.normalizeCwd("D:\\workspace\\aiti-ai\\"), "D:/workspace/aiti-ai");
  assert.equal(timing.normalizeCwd("/repo//"), "/repo");
  assert.equal(timing.normalizeCwd("/"), "/");
});

test("collectLongRuns: threshold filter, dedupe by toolCallId, failure flag", () => {
  const runs = timing.collectLongRuns([
    entry({ toolCallId: "short", durationMs: 19_999 }),
    entry({ toolCallId: "edge", durationMs: 20_000 }),
    entry({ toolCallId: "no-duration", durationMs: undefined }),
    entry({ toolCallId: "crlf", durationMs: 25_000, command: "x\r\ny  " }),
    entry({ toolCallId: "crlf", durationMs: 25_000, command: "x\r\ny  " }), // duplicate line
    entry({ toolCallId: "failed-exit", durationMs: 21_000, exitCode: 2 }),
    entry({ toolCallId: "failed-error", durationMs: 22_000, exitCode: 0, isError: true }),
  ], 20_000);
  assert.deepEqual(runs.map((r) => r.toolCallId), ["edge", "crlf", "failed-exit", "failed-error"]);
  assert.equal(runs[1].command, "x\ny");
  assert.deepEqual(runs.map((r) => r.failed), [false, false, true, true]);
});

test("summarizeRuns: failures are counted separately and never enter the average", () => {
  const stats = timing.summarizeRuns([
    run({ durationMs: 20_000, ts: "2026-01-01T00:00:00Z" }),
    run({ durationMs: 40_000, ts: "2026-01-02T00:00:00Z" }),
    run({ durationMs: 100_000, failed: true, ts: "2026-01-03T00:00:00Z" }),
  ], "cwd+command").get("/repo\u0000build");
  assert.equal(stats.count, 3);
  assert.deepEqual(stats.success, { count: 2, minMs: 20_000, maxMs: 40_000, totalMs: 60_000, avgMs: 30_000 });
  assert.deepEqual(stats.failure, { count: 1, minMs: 100_000, maxMs: 100_000, totalMs: 100_000, avgMs: 100_000 });
  assert.equal(stats.estimateMs, 36_000); // success average 30s + 20%
  assert.equal(stats.recent.length, 3);
  assert.equal(stats.recent[0].failed, true);
});

test("summarizeRuns: no successful run means no estimate", () => {
  const stats = timing.summarizeRuns([run({ durationMs: 90_000, failed: true })], "cwd+command").get("/repo\u0000build");
  assert.equal(stats.success.count, 0);
  assert.equal(stats.failure.count, 1);
  assert.equal(stats.estimateMs, null);
});

test("summarizeRuns: command scope merges cwds and drops the cwd", () => {
  const global = timing.summarizeRuns([
    run({ cwd: "/a", durationMs: 20_000 }),
    run({ cwd: "/b", durationMs: 40_000 }),
  ], "command").get("build");
  assert.equal(global.count, 2);
  assert.equal(global.cwd, undefined);
  assert.equal(global.success.avgMs, 30_000);
});

test("resolveLongMs: env > config > default, invalid values fall back", () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-cmd-log-timing-config-"));
  try {
    assert.deepEqual(timing.resolveLongMs(dir, {}), { longMs: 20_000, source: "default" });
    writeFileSync(join(dir, "timing.json"), JSON.stringify({ longMs: 5_000 }));
    assert.deepEqual(timing.resolveLongMs(dir, {}), { longMs: 5_000, source: "config" });
    assert.deepEqual(timing.resolveLongMs(dir, { AITI_CMD_LOG_LONG_MS: "3000" }), { longMs: 3_000, source: "env" });
    writeFileSync(join(dir, "timing.json"), "{broken");
    assert.deepEqual(timing.resolveLongMs(dir, {}), { longMs: 20_000, source: "default" });
    writeFileSync(join(dir, "timing.json"), JSON.stringify({ longMs: -1 }));
    assert.deepEqual(timing.resolveLongMs(dir, {}), { longMs: 20_000, source: "default" });
    assert.deepEqual(timing.saveLongMs(dir, 12_000, {}), { longMs: 12_000, source: "config" });
    assert.throws(() => timing.saveLongMs(dir, -1, {}));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lookupTiming: exact cwd match, global fallback, failure split", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-cmd-log-timing-index-"));
  const prev = process.env.PI_CMD_LOG_DIR;
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    mkdirSync(join(dir, "index"), { recursive: true });
    const rows = [
      entry({ toolCallId: "t1", cwd: "/repo", durationMs: 20_000, exitCode: 0 }),
      entry({ toolCallId: "t2", cwd: "/repo", durationMs: 40_000, exitCode: 1 }),
      entry({ toolCallId: "t3", cwd: "/other", durationMs: 60_000, exitCode: 0 }),
      entry({ toolCallId: "t4", cwd: "/repo", durationMs: 5_000, exitCode: 0 }),
    ];
    writeFileSync(join(dir, "index", "s1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    timing.resetTimingCache();

    const found = await timing.lookupTiming({ command: "npm run build", cwd: "/repo", env: {} });
    assert.equal(found.longMs, 20_000);
    assert.equal(found.exact.count, 2);
    assert.equal(found.exact.success.count, 1);
    assert.equal(found.exact.failure.count, 1);
    assert.equal(found.exact.estimateMs, 24_000); // 20s + 20%
    assert.equal(found.global.count, 3);
    assert.equal(found.global.success.avgMs, 40_000); // (20s + 60s) / 2

    const miss = await timing.lookupTiming({ command: "npm run build", cwd: "/nowhere", env: {} });
    assert.equal(miss.exact, null);
    assert.equal(miss.global.count, 3);
  } finally {
    timing.resetTimingCache();
    if (prev === undefined) delete process.env.PI_CMD_LOG_DIR;
    else process.env.PI_CMD_LOG_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
