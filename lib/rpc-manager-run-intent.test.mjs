/**
 * Run-intent regression (2026-11-30): "the session looks stopped while it is not".
 *
 * Root cause: the wrapper's busy flag was `pendingPromptCount || promptRunning ||
 * isStreaming || isCompacting || shellRunning`. The SDK clears isStreaming before
 * the run is truly settled (post-run teardown, boundary hooks) and pendingPromptCount
 * reaches zero in the same window, so both the sidebar running set and the chat's
 * state reads said idle — while the run was still unwinding or about to retry. The
 * opposite failure mode (pinning "running" on a session that really stopped) is just
 * as bad, so the window is bounded by the real frames: agent_start opens it,
 * agent_settled (the run loop's only terminal frame) closes it, and a lost settled
 * frame cannot pin it past PI_WEB_RUN_INTENT_MAX_MS.
 *
 * Runs real wrappers with a fake inner session (no source scanning).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function makeInner() {
  const listeners = new Set();
  return {
    sessionId: "run-intent-1",
    isBashRunning: false,
    isStreaming: false,
    isCompacting: false,
    extensionRunner: {},
    agent: { state: {} },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (event) => {
      for (const listener of [...listeners]) listener(event);
    },
    dispose() {},
    clearQueue: () => ({ steering: [], followUp: [] }),
  };
}

test("the run window follows agent_start → agent_settled, not the SDK's isStreaming flag", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const inner = makeInner();
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();

  assert.equal(wrapper.isRunning(), false, "an idle session never claims a run");

  inner.emit({ type: "agent_start" });
  // The SDK reports not-streaming while the run is still unwinding (this is the
  // window that used to make the sidebar and the chat flip to idle mid-run).
  inner.isStreaming = false;
  assert.equal(wrapper.isRunning(), true, "agent_start keeps the run open without isStreaming");

  inner.emit({ type: "agent_end" });
  assert.equal(wrapper.isRunning(), true, "agent_end is a turn boundary; the run continues to settled");

  inner.emit({ type: "agent_settled" });
  assert.equal(wrapper.isRunning(), false, "agent_settled closes the run");
});

test("a lost agent_settled cannot pin the running marker forever", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warn = t.mock.method(console, "warn", () => {});
  const inner = makeInner();
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();

  inner.emit({ type: "agent_start" });
  assert.equal(wrapper.isRunning(), true);

  t.mock.timers.tick(30 * 60 * 1000 - 1);
  await nextTurn();
  assert.equal(wrapper.isRunning(), true, "the real run window is not cut short");

  t.mock.timers.tick(1);
  await nextTurn();
  assert.equal(wrapper.isRunning(), false, "the bounded window clears instead of sticking");
  assert.match(String(warn.mock.calls.at(-1)?.arguments?.[0] ?? ""), /without agent_settled/);
});

test("a settled run leaves no intent behind for the next prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const inner = makeInner();
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();

  for (let round = 0; round < 3; round++) {
    inner.emit({ type: "agent_start" });
    inner.emit({ type: "turn_start" });
    assert.equal(wrapper.isRunning(), true);
    inner.emit({ type: "agent_settled" });
    assert.equal(wrapper.isRunning(), false, `round ${round} settles cleanly`);
  }

  // destroy() must clear an open window rather than leak the timer.
  inner.emit({ type: "agent_start" });
  wrapper.destroy();
  assert.equal(wrapper.isRunning(), false);
  t.mock.timers.tick(30 * 60 * 1000);
  await nextTurn();
});
