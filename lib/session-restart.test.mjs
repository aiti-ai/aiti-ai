import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { restartStuckSession } = await jiti.import("./session-restart.ts");

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("a live process is stopped and the session resumed with the recovery prompt", async () => {
  const calls = [];
  const outcome = await restartStuckSession("s1", "please continue", {
    stopHosting: async (id) => { calls.push(["stop", id]); return json({ ok: true }); },
    prompt: async (id, message) => { calls.push(["prompt", id, message]); return { ok: true }; },
  });
  assert.deepEqual(outcome, { ok: true, via: "process" });
  assert.deepEqual(calls, [["stop", "s1"], ["prompt", "s1", "please continue"]]);
});

test("a cold session (not_alive) is simply resumed", async () => {
  const calls = [];
  const outcome = await restartStuckSession("s2", "go", {
    stopHosting: async () => json({ ok: false, error: "no live process", code: "not_alive" }, 409),
    prompt: async (id, message) => { calls.push([id, message]); return {}; },
  });
  assert.deepEqual(outcome, { ok: true, via: "process" });
  assert.deepEqual(calls, [["s2", "go"]]);
});

test("a TUI-owned session is restarted by aborting its turn", async () => {
  const calls = [];
  const outcome = await restartStuckSession("s3", "go", {
    stopHosting: async () => json({ ok: false, error: "owned by a TUI terminal", code: "tui_bridge" }, 409),
    abort: async (id) => { calls.push(["abort", id]); return null; },
    prompt: async (id) => { calls.push(["prompt", id]); return {}; },
  });
  assert.deepEqual(outcome, { ok: true, via: "abort" });
  assert.deepEqual(calls, [["abort", "s3"], ["prompt", "s3"]]);
});

test("a TUI-owned session without an abort sender fails without prompting", async () => {
  let prompted = false;
  const outcome = await restartStuckSession("s4", "go", {
    stopHosting: async () => json({ ok: false, code: "tui_bridge" }, 409),
    prompt: async () => { prompted = true; return {}; },
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "tui_bridge");
  assert.equal(prompted, false);
});

test("a failed stop leaves the session alone", async () => {
  let prompted = false;
  const outcome = await restartStuckSession("s5", "go", {
    stopHosting: async () => json({ ok: false, error: "did not stop", code: "stop_failed" }, 503),
    prompt: async () => { prompted = true; return {}; },
  });
  assert.deepEqual(outcome, { ok: false, reason: "stop_failed", message: "did not stop" });
  assert.equal(prompted, false);
});

test("a refused prompt reports prompt_rejected (no silent retry)", async () => {
  const outcome = await restartStuckSession("s6", "go", {
    stopHosting: async () => json({ ok: true }),
    prompt: async () => { throw new Error("Session not found"); },
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "prompt_rejected");
  assert.equal(outcome.message, "Session not found");
});

test("an empty session id does nothing", async () => {
  assert.deepEqual(await restartStuckSession("", "go"), { ok: false, reason: "no_session" });
});