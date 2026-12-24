#!/usr/bin/env node
/**
 * test-retry.mjs — timeout retry pre-check (node --test --test-force-exit tools/test-retry.mjs)
 *
 * Background (2026-12-14): after a one-shot session times out the engine retries once, but
 * abort does not guarantee the old session stops; the old session keeps running and pushes
 * again → the same schedule runs twice a day. Check the old session state before retrying:
 *   running  → skip the retry
 *   finished → skip the retry (completed after the timeout)
 *   unknown  → skip the retry (cannot tell, be conservative)
 *   gone     → safe to retry
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { Engine } = await import("../sched/engine.ts");

function mkEngine() {
  const dir = mkdtempSync(join(tmpdir(), "sched-retry-"));
  const engine = new Engine(dir, { emit() {} }, null);
  return { engine, dir };
}

function cleanup(engine, dir) {
  engine.stop();
  rmSync(dir, { recursive: true, force: true });
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("checkTimedOutSession：仍在 running 集合 → running（跳过重试）", async () => {
  const { engine, dir } = mkEngine();
  globalThis.fetch = async () => json({ runningSessionIds: ["s-running"] });
  engine.timedOutSessions.set("s-running", { settled: false });
  assert.equal(await engine.checkTimedOutSession("s-running"), "running");
  cleanup(engine, dir);
});

test("checkTimedOutSession：超时后已 settle → finished，且不再发请求", async () => {
  const { engine, dir } = mkEngine();
  let called = 0;
  globalThis.fetch = async () => { called++; return json({ runningSessionIds: [] }); };
  engine.timedOutSessions.set("s-done", { settled: true });
  assert.equal(await engine.checkTimedOutSession("s-done"), "finished");
  assert.equal(called, 0);
  cleanup(engine, dir);
});

test("checkTimedOutSession：不在 running 集合且 backend 404 → gone（唯一允许重试的状态）", async () => {
  const { engine, dir } = mkEngine();
  globalThis.fetch = async (url) => String(url).includes("/api/agent/running")
    ? json({ runningSessionIds: [] })
    : json({ error: "not found" }, 404);
  engine.timedOutSessions.set("s-gone", { settled: false });
  assert.equal(await engine.checkTimedOutSession("s-gone"), "gone");
  cleanup(engine, dir);
});

test("checkTimedOutSession：backend 存活但不在跑 → finished（保守跳过）", async () => {
  const { engine, dir } = mkEngine();
  globalThis.fetch = async (url) => String(url).includes("/api/agent/running")
    ? json({ runningSessionIds: [] })
    : json({ running: false, alive: true });
  engine.timedOutSessions.set("s-idle", { settled: false });
  assert.equal(await engine.checkTimedOutSession("s-idle"), "finished");
  cleanup(engine, dir);
});

test("checkTimedOutSession：查询失败 → unknown（保守跳过，不盲目重做）", async () => {
  const { engine, dir } = mkEngine();
  globalThis.fetch = async () => { throw new Error("ECONNREFUSED"); };
  engine.timedOutSessions.set("s-unknown", { settled: false });
  assert.equal(await engine.checkTimedOutSession("s-unknown"), "unknown");
  cleanup(engine, dir);
});

test("settle：超时会话在超时后完成会被标记 settled", () => {
  const { engine, dir } = mkEngine();
  engine.timedOutSessions.set("s-late", { settled: false });
  engine.settle("s-late", "done");
  assert.equal(engine.timedOutSessions.get("s-late").settled, true);
  cleanup(engine, dir);
});
