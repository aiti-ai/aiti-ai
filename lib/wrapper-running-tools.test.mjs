import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// Nothing here starts an SDK session; the agent dir is kept out of ~/.pi all the same.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-wrapper-running-tools-agent-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

/** Minimal inner: the wrapper's get_state reads a fixed set of fields off it. */
function makeInner(sessionId, { subscribe, ...overrides } = {}) {
  return {
    sessionId,
    sessionFile: null,
    isBashRunning: false,
    isStreaming: false,
    isCompacting: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: false,
    model: null,
    pendingMessageCount: 0,
    getContextUsage: () => null,
    agent: { state: {} },
    extensionRunner: {},
    sessionManager: { getEntries: () => [] },
    subscribe: () => () => {},
    dispose() {},
    ...overrides,
    ...(subscribe ? { subscribe } : {}),
  };
}

test("get_state.runningTools lists the calls still running and clears with their ends", async () => {
  let emit = () => {};
  const subscribe = (cb) => { emit = cb; return () => {}; };
  const wrapper = new AgentSessionWrapper(makeInner("rt-1", { subscribe }), {});
  wrapper.start();
  try {
    emit({ type: "tool_execution_start", toolCallId: "call_a", toolName: "bash" });
    let state = await wrapper.send({ type: "get_state" });
    assert.deepEqual(
      state.runningTools?.map((tool) => ({ id: tool.id, name: tool.name })),
      [{ id: "call_a", name: "bash" }],
      "the active call is in the snapshot with its name",
    );
    assert.ok(state.runningTools[0].elapsedMs >= 0, "elapsedMs is a non-negative number");

    emit({ type: "tool_execution_end", toolCallId: "call_a", toolName: "bash", result: { content: [] } });
    state = await wrapper.send({ type: "get_state" });
    assert.deepEqual(state.runningTools, [], "the ended call leaves the snapshot");
  } finally {
    wrapper.destroy?.();
  }
});

test("get_state.runningTools excludes nested calls and clears on agent_end", async () => {
  let emit = () => {};
  const subscribe = (cb) => { emit = cb; return () => {}; };
  const wrapper = new AgentSessionWrapper(makeInner("rt-2", { subscribe }), {});
  wrapper.start();
  try {
    emit({ type: "tool_execution_start", toolCallId: "call_top", toolName: "codemode" });
    emit({ type: "tool_execution_start", toolCallId: "call_top/1", toolName: "bash", parentToolCallId: "call_top" });
    let state = await wrapper.send({ type: "get_state" });
    assert.deepEqual(
      state.runningTools?.map((tool) => tool.id),
      ["call_top"],
      "nested calls belong to their parent: only the top-level call is listed",
    );

    emit({ type: "agent_end" });
    state = await wrapper.send({ type: "get_state" });
    assert.deepEqual(state.runningTools, [], "the run's end clears the snapshot");
  } finally {
    wrapper.destroy?.();
  }
});

test("get_state.runStartedAt records the run's origin and clears at agent_settled", async () => {
  let emit = () => {};
  const subscribe = (cb) => { emit = cb; return () => {}; };
  const wrapper = new AgentSessionWrapper(makeInner("rt-3", { subscribe }), {});
  wrapper.start();
  try {
    let state = await wrapper.send({ type: "get_state" });
    assert.equal(state.runStartedAt, undefined, "no run → no origin");

    emit({ type: "agent_start", sessionId: "rt-3" });
    state = await wrapper.send({ type: "get_state" });
    assert.ok(typeof state.runStartedAt === "number" && state.runStartedAt > 0, "origin recorded at agent_start");

    emit({ type: "agent_settled", stopReason: "end_turn" });
    state = await wrapper.send({ type: "get_state" });
    assert.equal(state.runStartedAt, undefined, "cleared at settle");
  } finally {
    wrapper.destroy?.();
  }
});
