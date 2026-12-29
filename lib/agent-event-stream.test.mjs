import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  countAgentEventStreams,
  createAgentEventStream,
  createPendingAgentSessionHandle,
  DELTA_COALESCE_MS,
  listAgentEventStreams,
  TOOL_UPDATE_COALESCE_MS,
} = await jiti.import("./agent-event-stream.ts");const { hasActiveSessionLivenessProvider } = await jiti.import("./session-liveness.ts");
const decoder = new TextDecoder();

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function readWithin(reader, timeoutMs = 1_000) {
  let timeout;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Timed out reading SSE chunk")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function decodeData(chunk) {
  const text = decoder.decode(chunk.value);
  assert.match(text, /^(?:id: \d+\n)?data: /);
  return JSON.parse(text.slice(text.indexOf("data: ") + "data: ".length));
}

/** One SSE frame as written: the optional `id:` resume cursor and the parsed data. */
function decodeFrame(chunk) {
  const text = decoder.decode(chunk.value);
  const match = /^(?:id: (\d+)\n)?data: (.*)\n\n$/s.exec(text);
  assert.ok(match, `unexpected frame: ${JSON.stringify(text)}`);
  return { id: match[1] === undefined ? undefined : Number(match[1]), data: JSON.parse(match[2]) };
}

test("extension shutdown forwards its terminal event before closing the stream", async () => {
  let listener;
  let unsubscribed = false;
  const stream = createAgentEventStream(new Request("http://localhost/events"), "ended", Promise.resolve({
    isStreaming: false,
    isAlive: () => true,
    onEvent(callback) { listener = callback; return () => { unsubscribed = true; }; },
  }));
  const reader = stream.getReader();
  await readWithin(reader); // transport
  await readWithin(reader); // connected
  listener({ type: "extension_ui_request", id: "cleanup", method: "notify", message: "File retained", notifyType: "warning" });
  listener({ type: "session_ended", sessionId: "ended" });
  assert.equal(decodeData(await readWithin(reader)).message, "File retained");
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "session_ended", sessionId: "ended" });
  assert.equal((await readWithin(reader)).done, true);
  assert.equal(unsubscribed, true);
});

test("a dead backend is forwarded, then the stream closes (client reconnects to the current handle)", async () => {
  // 2026-11-23: a liveness probe on an old wrapper superseded the live handle.
  // The stream kept a healthy transport to the dead handle, so the page never
  // saw another queue_update until a reload. Forward the frame and end the
  // response: the EventSource reconnects and the route re-resolves the session.
  let listener;
  const stream = createAgentEventStream(new Request("http://localhost/events"), "dead", Promise.resolve({
    isStreaming: true,
    isAlive: () => true,
    onEvent(callback) { listener = callback; return () => {}; },
  }));
  const reader = stream.getReader();
  await readWithin(reader); // transport
  await readWithin(reader); // connected
  listener({ type: "session_backend_dead", reason: "superseded" });
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "session_backend_dead", reason: "superseded" });
  assert.equal((await readWithin(reader)).done, true);
});

test("opens the transport before a slow session is ready and snapshots after subscribing", async () => {
  const startup = deferred();
  const abortController = new AbortController();
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "session-id",
    startup.promise,
  );
  const reader = stream.getReader();

  const transport = await readWithin(reader);
  assert.equal(decoder.decode(transport.value), ":\n\n");

  const snapshot = { role: "assistant", content: [{ type: "text", text: "Hello" }] };
  let listener;
  let subscribeCount = 0;
  let unsubscribeCount = 0;
  startup.resolve({
    isStreaming: true,
    streamingMessage: snapshot,
    onEvent(nextListener) {
      subscribeCount += 1;
      listener = nextListener;
      nextListener({
        type: "message_update",
        message: snapshot,
        assistantMessageEvent: { type: "text_delta", delta: "ignored" },
      });
      nextListener({ type: "agent_start" });
      return () => { unsubscribeCount += 1; };
    },
  });

  const connected = decodeData(await readWithin(reader));
  const messageStart = decodeData(await readWithin(reader));
  const replayedEvent = decodeData(await readWithin(reader));
  assert.equal(subscribeCount, 1);
  assert.deepEqual(connected, {
    type: "connected",
    sessionId: "session-id",
    isStreaming: true,
    // Authoritative busy flag: mock has no isRunning() -> falls back to isStreaming
    isRunning: true,
    pendingExtensionUiIds: [],
  });
  assert.deepEqual(messageStart, { type: "agent_start" });
  assert.deepEqual(replayedEvent, { type: "message_start", message: snapshot });
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-id" }), true);

  listener({
    type: "message_update",
    message: { ...snapshot },
    assistantMessageEvent: {
      type: "text_delta",
      delta: "!",
      partial: { ...snapshot },
    },
  });
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "!" },
  });

  abortController.abort();
  assert.equal(unsubscribeCount, 1);
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-id" }), false);
  assert.equal((await readWithin(reader)).done, true);
});

test("does not replay buffered content events when a snapshot exists (no duplicate deltas client-side)", async () => {
  // [Duplicate-first-chunk regression] mid-stream attach: the session has already streamed
  // part of its content (the snapshot contains the streamed content) while equivalent events
  // (message_start / message_update delta, non-identical references) also arrive during the
  // subscribe window. Before the fix: the buffer was replayed first and then the snapshot
  // sent, so the client concatenated the replayed deltas on top of the snapshot again,
  // duplicating the opening content during streaming (e.g. "PacificPacific") until
  // thinking_end overwrote it in full. After the fix: content events in the buffer are not
  // replayed -- the snapshot is authoritative; non-content events (agent_start) still replay.
  const startup = deferred();
  const abortController = new AbortController();
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "session-id",
    startup.promise,
  );
  const reader = stream.getReader();

  await readWithin(reader); // transport preamble

  const snapshot = { role: "assistant", content: [{ type: "thinking", thinking: "Pacific" }] };
  startup.resolve({
    isStreaming: true,
    streamingMessage: snapshot,
    onEvent(listener) {
      listener({
        type: "message_start",
        message: { ...snapshot },
      });
      listener({
        type: "message_update",
        message: { ...snapshot },
        assistantMessageEvent: { type: "thinking_delta", delta: "Pacific" },
      });
      listener({ type: "agent_start" });
      return () => {};
    },
  });

  const connected = decodeData(await readWithin(reader));
  assert.equal(connected.type, "connected");
  // Non-content events still replay
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "agent_start" });
  // Immediately followed by the snapshot's message_start: content events in the buffer are
  // not replayed, so the client never concatenates "Pacific" on top of the snapshot again
  const messageStart = decodeData(await readWithin(reader));
  assert.equal(messageStart.type, "message_start");
  assert.equal(messageStart.message.content[0].thinking, "Pacific");

  abortController.abort();
  await readWithin(reader);
});

test("replays buffered content events when no snapshot exists yet", async () => {
  // streamingMessage not yet established (stream just started): there is no snapshot to send,
  // so buffer replay is the only way to rebuild -- behavior unchanged.
  const startup = deferred();
  const abortController = new AbortController();
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "session-id",
    startup.promise,
  );
  const reader = stream.getReader();

  await readWithin(reader); // transport preamble

  startup.resolve({
    isStreaming: true,
    streamingMessage: undefined,
    onEvent(listener) {
      listener({
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: "Hi" },
      });
      return () => {};
    },
  });

  const connected = decodeData(await readWithin(reader));
  assert.equal(connected.type, "connected");
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "Hi" },
  });

  abortController.abort();
  await readWithin(reader);
});

test("connected frame separates the busy flag from streaming (manual compaction)", async () => {
  // Manual compaction aborts the current run first (isStreaming=false) while the session is
  // still busy -- the connected frame must carry isRunning independently, otherwise a
  // reconnect/newly opened page would show idle forever (regression guard for the 2026-09-14 fix).
  const abortController = new AbortController();
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "session-id",
    Promise.resolve({
      isStreaming: false,
      streamingMessage: undefined,
      isRunning: () => true,
      onEvent() { return () => {}; },
    }),
  );
  const reader = stream.getReader();

  await readWithin(reader); // transport preamble
  const connected = decodeData(await readWithin(reader));
  assert.deepEqual(connected, {
    type: "connected",
    sessionId: "session-id",
    isStreaming: false,
    isRunning: true,
    // 合并：上游新增（重连客户端据此丢弃已关闭的扩展 UI 请求）
    pendingExtensionUiIds: [],
  });

  abortController.abort();
  await readWithin(reader);
});

test("reports a startup failure in-band after opening the transport", async () => {
  const stream = createAgentEventStream(
    new Request("http://localhost/events"),
    "session-id",
    Promise.reject(new Error("broken config")),
  );
  const reader = stream.getReader();

  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "startup_error",
    errorMessage: "Failed to start agent: broken config",
  });
  assert.equal((await readWithin(reader)).done, true);
});

test("does not subscribe when the client cancels during startup", async () => {
  const startup = deferred();
  let subscribeCount = 0;
  const stream = createAgentEventStream(
    new Request("http://localhost/events"),
    "session-id",
    startup.promise,
  );
  const reader = stream.getReader();

  await readWithin(reader);
  await reader.cancel();
  startup.resolve({
    isStreaming: false,
    streamingMessage: undefined,
    onEvent() {
      subscribeCount += 1;
      return () => {};
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(subscribeCount, 0);
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-id" }), false);
});

test("session_shutdown from a live wrapper closes the SSE stream", async () => {
  const abortController = new AbortController();
  let listener;
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "session-id",
    Promise.resolve({
      isStreaming: false,
      streamingMessage: undefined,
      isAlive: () => true,
      onEvent(nextListener) {
        listener = nextListener;
        return () => {};
      },
    }),
  );
  const reader = stream.getReader();
  await readWithin(reader);
  decodeData(await readWithin(reader));
  listener({ type: "session_shutdown" });
  assert.equal((await readWithin(reader)).done, true);
});

test("does not subscribe when the wrapper died before the snapshot", async () => {
  let subscribeCount = 0;
  const stream = createAgentEventStream(
    new Request("http://localhost/events"),
    "session-id",
    Promise.resolve({
      isStreaming: false,
      streamingMessage: undefined,
      isAlive: () => false,
      onEvent() {
        subscribeCount += 1;
        return () => {};
      },
    }),
  );
  const reader = stream.getReader();
  await readWithin(reader);
  assert.equal((await readWithin(reader)).done, true);
  assert.equal(subscribeCount, 0);
});

test("closes an already-aborted request and handles a later startup rejection", async () => {
  const abortController = new AbortController();
  abortController.abort();
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "session-id",
    Promise.reject(new Error("startup failed after disconnect")),
  );

  assert.equal((await readWithin(stream.getReader())).done, true);
  await new Promise((resolve) => setImmediate(resolve));
});

test("lazy pending handle: ready in idle form immediately, attaches and forwards once the wrapper appears, and cleans up fully on unsubscribe", async () => {
  const abortController = new AbortController();
  let onReady = null;
  let stopWaitingCalls = 0;
  const handle = createPendingAgentSessionHandle((ready) => {
    onReady = ready;
    return () => { stopWaitingCalls += 1; };
  });
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "lazy-session",
    Promise.resolve(handle),
  );
  const reader = stream.getReader();

  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  // Opening a session just to view it: connected becomes ready in idle form first (otherwise the client hits its 60s ready timeout).
  const connected = decodeData(await readWithin(reader));
  assert.equal(connected.type, "connected");
  assert.equal(connected.isRunning, false);
  assert.equal(connected.isStreaming, false);
  assert.equal(typeof onReady, "function");

  // Real interaction brings the wrapper up: once attached, its events are forwarded through this handle.
  let wrapperListener = null;
  let wrapperUnsubscribes = 0;
  onReady({
    isStreaming: false,
    streamingMessage: undefined,
    onEvent(listener) {
      wrapperListener = listener;
      return () => { wrapperUnsubscribes += 1; };
    },
  });
  wrapperListener({ type: "agent_start" });
  const forwarded = decodeData(await readWithin(reader));
  assert.equal(forwarded.type, "agent_start");

  // Stream cancelled: both the wait stop and the wrapper unsubscribe happen.
  await reader.cancel();
  assert.equal(stopWaitingCalls, 1);
  assert.equal(wrapperUnsubscribes, 1);
});

test("lazy pending handle: stream stays usable when the wrapper never appears (heartbeat channel); cancelling stops the wait", async () => {
  const abortController = new AbortController();
  let stopWaitingCalls = 0;
  const handle = createPendingAgentSessionHandle(() => () => { stopWaitingCalls += 1; });
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "lazy-idle-session",
    Promise.resolve(handle),
  );
  const reader = stream.getReader();
  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  const connected = decodeData(await readWithin(reader));
  assert.equal(connected.type, "connected");
  assert.equal(connected.isRunning, false);
  await reader.cancel();
  assert.equal(stopWaitingCalls, 1);
});

test("a backend replaying its pending ask at subscribe time still delivers it over SSE (card restored after refresh)", async () => {
  const { HandleSessionAdapter } = await jiti.import("./session/handle-adapter.ts");
  const handle = {
    id: "qodercn:1",
    source: "aiti-qoder-agent",
    capabilities: {},
    prompt: async () => {},
    abort: async () => {},
    subscribe: (listener) => {
      // qoder/claude 族 agent-interaction 账本契约：subscribe 同 tick 补发未决应答
      listener({ type: "interaction_request", requestId: "r1", kind: "plan_approval", capability: "respondInteraction", toolName: "ExitPlanMode", input: { allowedPrompts: [] } });
      return () => {};
    },
    dispose: async () => {},
    alive: () => true,
    isRunning: () => false,
    getModel: () => undefined,
  };
  // SSE 路由就是这样两步：先解析出（新构造的）适配器，再把事件消费者挂上去
  const adapter = new HandleSessionAdapter(handle);
  const stream = createAgentEventStream(
    new Request("http://localhost/events"),
    "qodercn:1",
    Promise.resolve(adapter),
  );
  const reader = stream.getReader();
  const frames = [];
  try {
    for (let i = 0; i < 6; i += 1) {
      const chunk = await readWithin(reader, 500).catch(() => null);
      if (!chunk?.value) break;
      frames.push(chunk.value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
  let offset = 0;
  for (const f of frames) { bytes.set(f, offset); offset += f.length; }
  assert.match(decoder.decode(bytes), /"type":"interaction_request"[^}]*"requestId":"r1"/);
});

async function connectedStream(sessionId) {
  const abortController = new AbortController();
  let listener;
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    sessionId,
    Promise.resolve({
      isStreaming: true,
      streamingMessage: undefined,
      onEvent(nextListener) {
        listener = nextListener;
        return () => {};
      },
    }),
  );
  const reader = stream.getReader();
  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "connected",
    sessionId,
    isStreaming: true,
    // 合并：本地 added isRunning（compaction busy 态恢复）——stub 无 isRunning()，回落 isStreaming
    isRunning: true,
    pendingExtensionUiIds: [],
  });
  return { reader, listener, abortController };
}

test("connected names the extension UI requests the session replays, so a client can drop the rest", async () => {
  const abortController = new AbortController();
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "ui-session",
    Promise.resolve({
      isStreaming: true,
      streamingMessage: undefined,
      onEvent(nextListener) {
        // What AgentSessionWrapper.onEvent() replays: pending UI requests, then running tools.
        nextListener({ type: "extension_ui_request", id: "dialog-b", method: "confirm", title: "Run?" });
        nextListener({ type: "extension_ui_request", id: "panel-c", method: "custom", lines: [] });
        nextListener({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash" });
        return () => {};
      },
    }),
  );
  const reader = stream.getReader();
  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");

  const connected = decodeData(await readWithin(reader));
  assert.deepEqual(connected.pendingExtensionUiIds, ["dialog-b", "panel-c"]);
  // The replayed requests follow it, so the client re-queues what it had dropped.
  assert.equal(decodeData(await readWithin(reader)).id, "dialog-b");
  assert.equal(decodeData(await readWithin(reader)).id, "panel-c");
  abortController.abort();
});

const BIG_PAYLOAD = "x".repeat(30_000);

function toolUpdate(toolCallId = "call-1", partialResult = BIG_PAYLOAD) {
  return {
    type: "tool_execution_update",
    toolCallId,
    toolName: "bash",
    partialResult,
  };
}

/** Non-droppable, so it always survives and marks the end of the queued batch. */
function sentinelEvent() {
  return { type: "agent_end" };
}

/** Wait until the stream has flushed the tool updates it was coalescing. */
function afterCoalesceWindow() {
  return new Promise((resolve) => setTimeout(resolve, TOOL_UPDATE_COALESCE_MS * 2));
}

test("terminates the stream when an unread, non-rebuildable backlog exceeds the limit", async () => {
  const previousLimit = process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
  process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = String(64 * 1024);
  try {
    const { reader, listener } = await connectedStream("backlog-session");

    // Stop reading here: message snapshots cannot be rebuilt client-side, so
    // they must hit the hard limit instead of being dropped.
    const message = { role: "assistant", content: [{ type: "text", text: BIG_PAYLOAD }] };
    for (let index = 0; index < 8; index += 1) {
      listener({ type: "message_start", message });
    }

    let queuedChunks = 0;
    await assert.rejects(async () => {
      for (;;) {
        const next = await readWithin(reader);
        if (next.done) return;
        queuedChunks += 1;
        assert.ok(queuedChunks < 8, "stream kept queueing past the backlog limit");
      }
    }, /client backlog exceeded/);
    assert.equal(hasActiveSessionLivenessProvider({ sessionId: "backlog-session" }), false);
  } finally {
    if (previousLimit === undefined) delete process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
    else process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = previousLimit;
  }
});

test("drops rebuildable deltas while the client is behind instead of disconnecting it", async () => {
  const previousLimit = process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
  process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = String(8 * 1024 * 1024);
  try {
    const { reader, listener, abortController } = await connectedStream("behind-session");

    // Updates of different tool calls survive coalescing and are written in one flush.
    const emitted = 60;
    for (let index = 0; index < emitted; index += 1) listener(toolUpdate(`call-${index}`));
    await afterCoalesceWindow();
    listener(sentinelEvent());

    // Whatever was queued before the water mark is still delivered…
    let delivered = 0;
    let sawSentinel = false;
    while (!sawSentinel) {
      const next = await readWithin(reader);
      assert.equal(next.done, false);
      const event = decodeData(next);
      if (event.type === "agent_end") sawSentinel = true;
      else delivered += 1;
    }
    assert.ok(delivered > 0 && delivered < emitted, `expected drops, delivered ${delivered} of ${emitted}`);
    assert.equal(hasActiveSessionLivenessProvider({ sessionId: "behind-session" }), true);

    // …and the stream stays usable once the client catches up.
    listener(toolUpdate());
    const afterCatchUp = await readWithin(reader);
    assert.equal(afterCatchUp.done, false);
    assert.equal(decodeData(afterCatchUp).type, "tool_execution_update");
    abortController.abort();
  } finally {
    if (previousLimit === undefined) delete process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
    else process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = previousLimit;
  }
});

test("keeps the start and end of a streamed block while dropping its deltas", async (t) => {
  const previousLimit = process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
  process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = String(8 * 1024 * 1024);
  try {
    const { reader, listener, abortController } = await connectedStream("block-session");
    t.after(() => abortController.abort());
    const update = (assistantMessageEvent) => ({
      type: "message_update",
      message: { role: "assistant", content: [] },
      assistantMessageEvent,
    });

    listener(update({ type: "text_start", contentIndex: 0 }));
    for (let index = 0; index < 60; index += 1) {
      listener(update({ type: "text_delta", contentIndex: 0, delta: BIG_PAYLOAD }));
    }
    // The client's reducer replaces the block with this content, repairing any dropped delta.
    listener(update({ type: "text_end", contentIndex: 0, content: "final text" }));
    listener(sentinelEvent());

    const kinds = [];
    for (;;) {
      const event = decodeData(await readWithin(reader));
      if (event.type === "agent_end") break;
      kinds.push(event.assistantMessageEvent.type);
    }
    assert.equal(kinds[0], "text_start");
    assert.equal(kinds.at(-1), "text_end");
    assert.ok(kinds.length < 62, `expected dropped deltas, got ${kinds.length} events`);
  } finally {
    if (previousLimit === undefined) delete process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
    else process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = previousLimit;
  }
});

function assistantUpdate(assistantMessageEvent) {
  return { type: "message_update", message: { role: "assistant", content: [] }, assistantMessageEvent };
}

async function readUpdatesUntilEnd(reader) {
  const events = [];
  for (;;) {
    const event = decodeData(await readWithin(reader));
    if (event.type === "agent_end") return events;
    events.push(event.assistantMessageEvent);
  }
}

test("sends a block's first delta at once and joins the rest of a window, in order", async (t) => {
  const { reader, listener, abortController } = await connectedStream("delta-session");
  t.after(() => abortController.abort());

  listener(assistantUpdate({ type: "text_start", contentIndex: 0, partial: {} }));
  listener(assistantUpdate({ type: "text_delta", contentIndex: 0, delta: "He", partial: {} }));
  // Nothing waits for the window: the first token is on its way before the next arrives.
  assert.deepEqual(decodeData(await readWithin(reader)).assistantMessageEvent, { type: "text_start", contentIndex: 0 });
  assert.deepEqual(decodeData(await readWithin(reader)).assistantMessageEvent, { type: "text_delta", contentIndex: 0, delta: "He" });

  for (const delta of ["l", "lo", " wor"]) listener(assistantUpdate({ type: "text_delta", contentIndex: 0, delta }));
  // Another block's delta goes after what gathered for this one; the block's end after both.
  listener(assistantUpdate({ type: "thinking_delta", contentIndex: 1, delta: "hm" }));
  listener(assistantUpdate({ type: "text_end", contentIndex: 0, content: "Hello wor" }));
  listener(sentinelEvent());
  assert.deepEqual(await readUpdatesUntilEnd(reader), [
    { type: "text_delta", contentIndex: 0, delta: "llo wor" },
    { type: "thinking_delta", contentIndex: 1, delta: "hm" },
    { type: "text_end", contentIndex: 0, content: "Hello wor" },
  ]);
});

test("a long reply costs one event per window, not one per delta, and keeps tool-call ids", async (t) => {
  const { reader, listener, abortController } = await connectedStream("delta-count");
  t.after(() => abortController.abort());
  listener(assistantUpdate({ type: "toolcall_start", contentIndex: 0, id: "call-1", toolName: "bash" }));
  let input = "";
  // 400 deltas in 4 windows' time: 100 per window.
  for (let window = 0; window < 4; window += 1) {
    for (let index = 0; index < 100; index += 1) {
      const delta = `${window}.${index},`;
      input += delta;
      listener(assistantUpdate({ type: "toolcall_delta", contentIndex: 0, delta, id: "call-1", toolName: "bash" }));
    }
    await new Promise((resolve) => setTimeout(resolve, DELTA_COALESCE_MS + 5));
  }
  listener(sentinelEvent());
  const events = await readUpdatesUntilEnd(reader);
  const deltas = events.filter((event) => event.type === "toolcall_delta");
  assert.ok(deltas.length <= 8, `expected a few events per window, got ${deltas.length}`);
  assert.equal(deltas.map((event) => event.delta).join(""), input);
  for (const event of deltas) assert.equal(event.id, "call-1");
  for (const event of deltas) assert.equal(event.toolName, "bash");
});

test("a graceful close delivers the deltas still gathering", async () => {
  const { reader, listener } = await connectedStream("delta-close");
  listener(assistantUpdate({ type: "text_delta", contentIndex: 0, delta: "a" }));
  listener(assistantUpdate({ type: "text_delta", contentIndex: 0, delta: "b" }));
  listener({ type: "session_shutdown" });
  assert.equal(decodeData(await readWithin(reader)).assistantMessageEvent.delta, "a");
  assert.equal(decodeData(await readWithin(reader)).assistantMessageEvent.delta, "b");
  assert.equal((await readWithin(reader)).done, true);
});

test("delivers every update to a client that reads promptly", async () => {
  const { reader, listener, abortController } = await connectedStream("prompt-session");
  for (let index = 0; index < 5; index += 1) {
    listener(toolUpdate("call-1", `${index}:${BIG_PAYLOAD}`));
    const next = await readWithin(reader);
    assert.equal(next.done, false);
    const event = decodeData(next);
    assert.equal(event.type, "tool_execution_update");
    assert.equal(event.partialResult, `${index}:${BIG_PAYLOAD}`);
  }
  abortController.abort();
});

test("coalesces a burst of tool updates into the latest one per tool call", async (t) => {
  const { reader, listener, abortController } = await connectedStream("coalesce-session");
  t.after(() => abortController.abort());

  // A codemode script publishes a snapshot each time a nested call starts.
  for (let index = 0; index < 50; index += 1) {
    if (index % 10 === 0) {
      listener({
        type: "tool_execution_start",
        toolCallId: `call-codemode/${index + 1}`,
        toolName: "read",
        args: { path: `file-${index}` },
        parentToolCallId: "call-codemode",
      });
      // The nested call's own progress never reaches the client.
      listener({
        ...toolUpdate(`call-codemode/${index + 1}`, `nested ${index}`),
        toolName: "read",
        parentToolCallId: "call-codemode",
      });
    }
    listener({ ...toolUpdate("call-codemode", `snapshot ${index}`), toolName: "codemode" });
  }
  listener(toolUpdate("call-bash", "bash tail"));

  // Starts are never held back for the updates around them.
  const starts = [];
  for (let index = 0; index < 5; index += 1) starts.push(decodeData(await readWithin(reader)));
  assert.deepEqual(starts.map((event) => event.toolCallId), [
    "call-codemode/1",
    "call-codemode/11",
    "call-codemode/21",
    "call-codemode/31",
    "call-codemode/41",
  ]);
  assert.deepEqual(starts[0], {
    type: "tool_execution_start",
    toolCallId: "call-codemode/1",
    toolName: "read",
    parentToolCallId: "call-codemode",
  });

  const updates = [decodeData(await readWithin(reader)), decodeData(await readWithin(reader))];
  assert.deepEqual(
    updates.map((event) => [event.type, event.toolCallId, event.partialResult]),
    [
      ["tool_execution_update", "call-codemode", "snapshot 49"],
      ["tool_execution_update", "call-bash", "bash tail"],
    ],
  );

  await afterCoalesceWindow();
  listener(sentinelEvent());
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "agent_end" });
});

test("never delivers a tool update after that tool call's end", async (t) => {
  const { reader, listener, abortController } = await connectedStream("end-session");
  t.after(() => abortController.abort());

  listener(toolUpdate("call-1", "partial"));
  listener(toolUpdate("call-2", "still running"));
  listener({
    type: "tool_execution_end",
    toolCallId: "call-1",
    toolName: "bash",
    result: { content: [{ type: "text", text: BIG_PAYLOAD }] },
    isError: false,
  });

  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "tool_execution_end",
    toolCallId: "call-1",
    toolName: "bash",
    result: { content: [{ type: "text", text: BIG_PAYLOAD }] },
    isError: false,
  });
  // Only the ended call's pending update is discarded.
  const other = decodeData(await readWithin(reader));
  assert.equal(other.toolCallId, "call-2");
  assert.equal(other.partialResult, "still running");

  await afterCoalesceWindow();
  listener(sentinelEvent());
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "agent_end" });
});

test("discards pending tool updates when the run ends", async (t) => {
  const { reader, listener, abortController } = await connectedStream("run-end-session");
  t.after(() => abortController.abort());

  listener(toolUpdate("call-1", "no end ever came"));
  listener(sentinelEvent());
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "agent_end" });

  await afterCoalesceWindow();
  listener({ type: "agent_settled" });
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "agent_settled" });
});

test("replays a running tool's start and latest update after the snapshot", async () => {
  const abortController = new AbortController();
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "replay-session",
    Promise.resolve({
      isStreaming: true,
      streamingMessage: undefined,
      onEvent(listener) {
        // AgentSessionWrapper.onEvent() replays active tool calls synchronously.
        listener({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "make" } });
        listener(toolUpdate("call-1", "latest output"));
        return () => {};
      },
    }),
  );
  const reader = stream.getReader();
  await readWithin(reader);

  assert.equal(decodeData(await readWithin(reader)).type, "connected");
  assert.deepEqual(decodeData(await readWithin(reader)), {
    type: "tool_execution_start",
    toolCallId: "call-1",
    toolName: "bash",
  });
  assert.deepEqual(decodeData(await readWithin(reader)), toolUpdate("call-1", "latest output"));
  abortController.abort();
});

test("reconnect snapshots and live completions omit signatures without changing the snapshot", async (t) => {
  const abortController = new AbortController();
  t.after(() => abortController.abort());
  const snapshot = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "思考🙂", thinkingSignature: "opaque-provider-state" },
      { type: "text", text: "回答", textSignature: "message-id" },
    ],
  };
  const original = JSON.stringify(snapshot);
  let listener;
  let unsubscribed = false;
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "signed-snapshot",
    Promise.resolve({
      isStreaming: true,
      streamingMessage: snapshot,
      onEvent(nextListener) {
        listener = nextListener;
        nextListener({ type: "message_start", message: snapshot });
        return () => { unsubscribed = true; };
      },
    }),
  );
  const reader = stream.getReader();
  await readWithin(reader);
  assert.equal(decodeData(await readWithin(reader)).type, "connected");
  const displayMessage = { role: "assistant", content: [
    { type: "thinking", thinking: "思考🙂" },
    { type: "text", text: "回答" },
  ] };
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "message_start", message: displayMessage });
  listener({ type: "message_end", message: snapshot });
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "message_end", message: displayMessage });
  assert.equal(JSON.stringify(snapshot), original);
  abortController.abort();
  assert.equal(unsubscribed, true);
  assert.equal((await readWithin(reader)).done, true);
})

test("sends a heartbeat data event the browser's EventSource can see", async (t) => {
  const { AGENT_EVENT_HEARTBEAT_MS } = await jiti.import("./agent-event-wire.ts");
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { reader, abortController } = await connectedStream("heartbeat-session");
  t.after(() => abortController.abort());

  t.mock.timers.tick(AGENT_EVENT_HEARTBEAT_MS);
  // An SSE comment (":") never reaches EventSource, so a dead stream could not be told apart.
  assert.deepEqual(decodeData(await readWithin(reader)), { type: "heartbeat" });
});

// ── Debug panel: the stream registry ─────────────────────────────────────────

const listedStreams = (sessionId) => listAgentEventStreams().filter((stream) => stream.sessionId === sessionId);

test("lists a stream from its start with its holder and client, then when it connected and last wrote", async (t) => {
  let now = 5_000_000;
  t.mock.method(Date, "now", () => now);
  const startup = deferred();
  const abortController = new AbortController();
  const totalBefore = countAgentEventStreams();
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "debug-listed",
    startup.promise,
    { holder: "page-1", address: "10.203.10.20", client: "Safari · iOS" },
  );
  const reader = stream.getReader();
  await readWithin(reader);

  // Counted while the session is still starting, before `connected`.
  assert.deepEqual(listedStreams("debug-listed"), [{
    sessionId: "debug-listed",
    holder: "page-1",
    address: "10.203.10.20",
    client: "Safari · iOS",
    openedAt: 5_000_000,
    connectedAt: null,
    lastWriteAt: 5_000_000,
    droppedEvents: 0,
    queuedBytes: 0,
  }]);
  assert.equal(countAgentEventStreams(), totalBefore + 1);

  now += 1_000;
  startup.resolve({ isStreaming: false, streamingMessage: undefined, onEvent: () => () => {} });
  assert.equal(decodeData(await readWithin(reader)).type, "connected");
  const [connected] = listedStreams("debug-listed");
  assert.equal(connected.connectedAt, 5_001_000);
  assert.equal(connected.lastWriteAt, 5_001_000);

  abortController.abort();
  assert.deepEqual(listedStreams("debug-listed"), []);
  assert.equal(countAgentEventStreams(), totalBefore);
});

test("a stream opened without a holder is listed with none", async () => {
  const { abortController } = await connectedStream("debug-no-holder");
  assert.equal(listedStreams("debug-no-holder")[0]?.holder, null);
  assert.equal(listedStreams("debug-no-holder")[0]?.address, null);
  assert.equal(listedStreams("debug-no-holder")[0]?.client, null);
  abortController.abort();
  assert.deepEqual(listedStreams("debug-no-holder"), []);
});

test("every way a stream ends takes it off the list", async () => {
  const ends = {
    async cancel() {
      const { reader } = await connectedStream("debug-end-cancel");
      await reader.cancel();
      return "debug-end-cancel";
    },
    async shutdown() {
      const { reader, listener } = await connectedStream("debug-end-shutdown");
      listener({ type: "session_shutdown" });
      assert.equal((await readWithin(reader)).done, true);
      return "debug-end-shutdown";
    },
    async startupError() {
      const stream = createAgentEventStream(
        new Request("http://localhost/events"),
        "debug-end-startup",
        Promise.reject(new Error("broken config")),
      );
      const reader = stream.getReader();
      await readWithin(reader);
      assert.equal(decodeData(await readWithin(reader)).type, "startup_error");
      assert.equal((await readWithin(reader)).done, true);
      return "debug-end-startup";
    },
    async deadWrapper() {
      const stream = createAgentEventStream(
        new Request("http://localhost/events"),
        "debug-end-dead",
        Promise.resolve({ isStreaming: false, streamingMessage: undefined, isAlive: () => false, onEvent: () => () => {} }),
      );
      const reader = stream.getReader();
      await readWithin(reader);
      assert.equal((await readWithin(reader)).done, true);
      return "debug-end-dead";
    },
    async alreadyAborted() {
      const abortController = new AbortController();
      abortController.abort();
      createAgentEventStream(
        new Request("http://localhost/events", { signal: abortController.signal }),
        "debug-end-aborted",
        new Promise(() => {}),
      );
      return "debug-end-aborted";
    },
    async backlog() {
      const previousLimit = process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
      process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = String(64 * 1024);
      try {
        const { reader, listener } = await connectedStream("debug-end-backlog");
        const message = { role: "assistant", content: [{ type: "text", text: BIG_PAYLOAD }] };
        for (let index = 0; index < 8; index += 1) listener({ type: "message_start", message });
        await assert.rejects(async () => {
          for (;;) if ((await readWithin(reader)).done) return;
        }, /client backlog exceeded/);
      } finally {
        if (previousLimit === undefined) delete process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
        else process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = previousLimit;
      }
      return "debug-end-backlog";
    },
  };
  for (const [name, end] of Object.entries(ends)) {
    const sessionId = await end();
    assert.deepEqual(listedStreams(sessionId), [], `${name} leaves no entry`);
  }
});

test("counts dropped deltas and the bytes the client has not read", async () => {
  const previousLimit = process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
  process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = String(8 * 1024 * 1024);
  try {
    const { listener, abortController } = await connectedStream("debug-behind");
    // Unread messages fill the queue past the water mark; the deltas after them are dropped.
    const message = { role: "assistant", content: [{ type: "text", text: BIG_PAYLOAD }] };
    for (let index = 0; index < 20; index += 1) listener({ type: "message_start", message });
    for (let index = 0; index < 3; index += 1) {
      listener({ type: "message_update", message, assistantMessageEvent: { type: "text_delta", delta: "x" } });
    }
    const [behind] = listedStreams("debug-behind");
    assert.equal(behind.droppedEvents, 3);
    assert.ok(behind.queuedBytes > 512 * 1024, `queued ${behind.queuedBytes}`);
    abortController.abort();
  } finally {
    if (previousLimit === undefined) delete process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
    else process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = previousLimit;
  }
});

test("a stream resuming from a cursor replays the missed events first, ids included", async () => {
  const abortController = new AbortController();
  let live;
  let replayedSince = null;
  const stream = createAgentEventStream(
    new Request("http://localhost/events", { signal: abortController.signal }),
    "resume-session",
    Promise.resolve({
      isStreaming: false,
      streamingMessage: undefined,
      onEvent(nextListener) {
        live = nextListener;
        return () => {};
      },
      replayEventsSince(since, listener) {
        replayedSince = since;
        // What the wrapper replays: an event the page missed (a one-shot composer command).
        listener({ type: "extension_ui_request", id: "clear", method: "set_editor_text", text: "" }, 42);
      },
    }),
    { since: 41 },
  );
  const reader = stream.getReader();
  assert.equal(decoder.decode((await readWithin(reader)).value), ":\n\n");
  const connected = decodeFrame(await readWithin(reader));
  assert.equal(connected.id, undefined, "the connected frame is not a session event");
  assert.equal(connected.data.type, "connected");
  const missed = decodeFrame(await readWithin(reader));
  assert.deepEqual(missed, { id: 42, data: { type: "extension_ui_request", id: "clear", method: "set_editor_text", text: "" } });
  live({ type: "agent_start" }, 43);
  assert.deepEqual(decodeFrame(await readWithin(reader)), { id: 43, data: { type: "agent_start" } });
  assert.equal(replayedSince, 41);
  abortController.abort();
});

test("a pending handle runs a resume cursor queued before its session attached", async () => {
  let ready;
  const handle = createPendingAgentSessionHandle((onReady) => {
    ready = onReady;
    return () => {};
  });
  const live = [];
  handle.onEvent((event, seq) => live.push([event.type, seq]));
  const replayed = [];
  handle.replayEventsSince(41, (event, seq) => replayed.push([event.type, seq]));
  ready({
    isStreaming: false,
    onEvent(callback) {
      callback({ type: "agent_start" }, 43);
      return () => {};
    },
    replayEventsSince(since, listener) {
      assert.equal(since, 41);
      listener({ type: "agent_end" }, 42);
    },
  });
  assert.deepEqual(live, [["agent_start", 43]]);
  assert.deepEqual(replayed, [["agent_end", 42]]);
});
