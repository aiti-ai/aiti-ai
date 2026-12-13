import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

// Opening a session while a long tool runs: the stream replays the running tool,
// then the mount's state read arrives. It reports only isStreaming, which cannot
// say what the run is waiting on, so it must not replace the running tool with
// "waiting for model" — the tool can run for minutes and sends no further events.
// `connected` is another matter: the server replays every call still running
// right after it, so it starts from none and the replay is the whole list.
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jsxRuntimeShimPath = fileURLToPath(new URL("./__fixtures__/react-jsx-runtime-shim.mjs", import.meta.url));
const i18nStubPath = fileURLToPath(new URL("./__fixtures__/use-i18n-stub.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, alias: { react: shimPath, "react/jsx-runtime": jsxRuntimeShimPath, "@/hooks/useI18n": i18nStubPath, "@": process.cwd() } }); // jsx 选项 → jiti 强制转译（useAgentSession 传递依赖 useI18n.tsx）
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");

globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(0), 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
globalThis.window ??= new EventTarget();

// useSessionEventStream's EVENT_STREAM_RECONNECT_DELAY_MS.
const RECONNECT_DELAY_MS = 1_000;

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };

const sessionData = {
  sessionId: "s1",
  filePath: "",
  totalActiveMs: 0,
  tree: [],
  leafId: null,
  context: {
    messages: [], entryIds: [], oldestEntryId: null, hasMore: false, turnsBefore: 0,
    thinkingLevel: "off", model: null,
  },
};

// Mutable lease reply the setup's fetch reads: the phase tests flip it to simulate
// the server's authoritative view (idle = the settled frame was lost upstream).
const leaseReply = { success: true, running: true, awaitingInput: false, subagentsActive: false };

// What a reconnecting client receives for a call that is still running.
const runningCodemode = {
  type: "tool_execution_update",
  toolCallId: "call_1",
  toolName: "codemode",
  partialResult: {
    content: [],
    details: { calls: [{ id: "call_1/1", name: "bash", args: "{\"command\":\"sleep 600\"}", status: "running" }] },
  },
};

async function setup(options = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const sources = [];
  const stateRead = Promise.withResolvers();
  globalThis.EventSource = class {
    readyState = 0;
    onmessage = null;
    onerror = null;
    constructor(url) { this.url = url; sources.push(this); }
    close() { this.readyState = 2; }
    emit(event) {
      this.readyState = 1;
      this.onmessage?.({ data: JSON.stringify(event) });
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    if (url.startsWith("/api/models")) return json({ models: {}, modelList: [] });
    if (url.startsWith("/api/sessions/s1?")) return json(sessionData);
    if (url === "/api/sessions/s1/state") return stateRead.promise;
    if (url.startsWith("/api/agent/s1/lease")) return json(leaseReply);
    if (url === "/api/agent/s1" && init.body) return json({ success: true, data: [] });
    if (url.startsWith("/api/agent/s1")) return json({ running: true, state: { isStreaming: true } });
    throw new Error(`unexpected fetch ${url} ${init.body ?? ""}`);
  };

  const hook = renderHook(useAgentSession, { session: { id: "s1", name: "S", cwd: "/project" }, ...options });
  await settle();
  hook.flush();
  const stream = () => sources.find((source) => source.readyState !== 2);
  const emit = async (...events) => {
    for (const event of events) stream().emit(event);
    await settle();
    hook.flush();
  };
  // The mount's own state read, reporting only that the run streams.
  const landStateRead = async () => {
    stateRead.resolve(json({ running: true, state: { isStreaming: true, isPromptRunning: false } }));
    await settle();
    hook.flush();
  };
  // The stream breaks and the connection opens a new one after its delay.
  const reconnect = async () => {
    const broken = stream();
    broken.onerror?.();
    mock.timers.tick(RECONNECT_DELAY_MS);
    await settle();
    hook.flush();
    assert.notEqual(stream(), broken, "a new stream opened");
  };
  const phase = () => hook.result.agentPhase;
  const toolNames = () => phase()?.tools?.map((tool) => tool.name);
  return { hook, emit, landStateRead, reconnect, phase, toolNames, sources, stateRead };
}

function teardown(state) {
  state.hook.unmount();
  mock.timers.reset();
}

test("a state read carrying runningTools repairs the phase without any replay", async () => {
  const state = await setup();
  try {
    // The stream never connects (a half-dead mobile browser): the mount's state read
    // is all the page has. The server's authoritative snapshot of the calls still
    // running (fork-new field) fills the phase in from it alone — this is the exact
    // shape behind "Waiting for model...(48s)" with a bash card visibly running.
    state.stateRead.resolve(json({
      running: true,
      state: { isStreaming: true, isPromptRunning: false, runningTools: [{ id: "call_1", name: "bash", elapsedMs: 48_000 }] },
    }));
    await settle();
    state.hook.flush();

    assert.equal(state.hook.result.agentRunning, true);
    assert.deepEqual(state.phase(), { kind: "running_tools", tools: [{ id: "call_1", name: "bash" }] });
    assert.deepEqual(state.toolNames(), ["bash"]);

    // A later snapshot without the call (the tool ended between reads) must not
    // overwrite a stream-built list; with none built it falls back by streaming.
    await state.landStateRead();
    assert.equal(state.phase()?.kind, "running_tools", "the stream-built list is kept");
  } finally {
    teardown(state);
  }
});

test("an extension's session end hands the session back and never reconnects", async () => {
  const ended = [];
  const state = await setup({ onSessionEnded: (id) => ended.push(id) });
  try {
    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true });
    await state.emit({ type: "session_ended", sessionId: "s1" });
    assert.deepEqual(ended, ["s1"]);
    assert.equal(state.sources[0].readyState, 2);
    mock.timers.tick(90_000);
    await settle();
    state.hook.flush();
    assert.equal(state.sources.length, 1, "no reconnect after end");
  } finally {
    teardown(state);
  }
});

test("a replayed running tool keeps its phase when the mount's state read lands", async () => {
  const state = await setup();
  try {
    // 1. The stream connects mid-run and replays the call that is running.
    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true }, runningCodemode);
    assert.equal(state.phase()?.kind, "running_tools");

    // 2. The mount's own state read lands afterwards, reporting only isStreaming.
    await state.landStateRead();

    assert.equal(state.hook.result.agentRunning, true);
    assert.equal(state.phase()?.kind, "running_tools");
    assert.deepEqual(state.toolNames(), ["codemode"]);
  } finally {
    teardown(state);
  }
});

test("a state read that lands before the stream connects is followed by the replay", async () => {
  const state = await setup();
  try {
    await state.landStateRead();
    assert.deepEqual(state.phase(), { kind: "waiting_model" });

    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true }, runningCodemode);
    assert.equal(state.phase()?.kind, "running_tools");
    assert.deepEqual(state.toolNames(), ["codemode"]);
  } finally {
    teardown(state);
  }
});

test("a reconnect lists only the calls the server replays, not one that ended while the stream was down", async () => {
  const state = await setup();
  try {
    await state.emit(
      { type: "connected", sessionId: "s1", isStreaming: true },
      { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash" },
    );
    await state.landStateRead();
    assert.deepEqual(state.toolNames(), ["bash"]);

    // bash ended and the model called read while the stream was down: its end
    // never reached the page, and the replay holds read alone.
    await state.reconnect();
    await state.emit(
      { type: "connected", sessionId: "s1", isStreaming: true },
      { type: "tool_execution_start", toolCallId: "call_2", toolName: "read" },
    );
    assert.deepEqual(state.toolNames(), ["read"]);

    // Nothing running at the next reconnect: the model is answering.
    await state.reconnect();
    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true });
    assert.deepEqual(state.phase(), { kind: "waiting_model" });
  } finally {
    teardown(state);
  }
});

test("two consecutive idle lease replies settle a run whose settled frame was lost", async () => {
  // An SSE drop after the tool result can swallow agent_settled (replays carry no
  // settled frame): the reply stayed on screen while "Waiting for model" pinned.
  // The lease replies the page renews with anyway are the server's authoritative
  // voice — idle held across two consecutive renewals settles the run. One idle
  // reply alone does not: it can be the send window (prompt POST still in flight).
  const state = await setup();
  try {
    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true });
    assert.equal(state.phase()?.kind, "waiting_model");
    assert.equal(state.hook.result.agentRunning, true);

    // The server went idle behind the page's back.
    leaseReply.running = false;

    // First idle renewal (the 30s tick): recorded, not settled yet.
    mock.timers.tick(30_000);
    await settle();
    state.hook.flush();
    assert.equal(state.hook.result.agentRunning, true, "one idle reply is not enough");

    // Second consecutive idle renewal: settle (same settlement as agent_settled).
    mock.timers.tick(30_000);
    await settle();
    state.hook.flush();
    assert.equal(state.hook.result.agentRunning, false, "settled from the lease reply");
    assert.equal(state.phase(), null);
  } finally {
    teardown(state);
  }
});

test("an idle lease reply does not settle while the server names tools still running", async () => {
  // The fork-new runningTools field wins: with calls still running the reply is NOT
  // idle even when the legacy booleans lag (isStreaming false between model turns).
  const state = await setup();
  try {
    await state.emit({ type: "connected", sessionId: "s1", isStreaming: true });
    assert.equal(state.hook.result.agentRunning, true);

    leaseReply.running = false;
    leaseReply.runningTools = [{ id: "call_1", name: "bash", elapsedMs: 12_000 }];

    mock.timers.tick(90_000);
    await settle();
    state.hook.flush();
    assert.equal(state.hook.result.agentRunning, true, "tools still running: no settle");
    assert.deepEqual(state.toolNames(), ["bash"], "phase repaired from the snapshot");
  } finally {
    teardown(state);
    leaseReply.running = true;
    delete leaseReply.runningTools;
  }
});
