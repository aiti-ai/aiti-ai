import assert from "node:assert/strict";
import test from "node:test";
import { HandleSessionAdapter } from "./handle-adapter.ts";

function makeFakeHandle(overrides = {}) {
  const listeners = new Set();
  const handle = {
    id: "test:1",
    source: "test",
    capabilities: { steer: false, followUp: false, getMessages: false, contextUsage: false,
      setModel: false, setThinkingLevel: false, fork: false, renameSession: false,
      compact: false, executeBash: false, listTools: false, setActiveTools: false,
      navigateTree: false, deleteSession: false, getCommands: false },
    prompt: async () => {},
    abort: async () => {},
    subscribe: (l) => { listeners.add(l); return () => listeners.delete(l); },
    dispose: async () => {},
    alive: () => true,
    isRunning: () => false,
    getModel: () => ({ id: "m1", provider: "p1" }),
    emit: (event) => { for (const l of [...listeners]) l(event); },
    ...overrides,
  };
  return handle;
}

test("message_update is synthesized into assistantMessageEvent{text_delta} — the frontend streaming render contract", async () => {
  const handle = makeFakeHandle();
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  const seen = [];
  const unsub = adapter.onEvent((e) => seen.push(e));
  handle.emit({ type: "message_update", delta: "Hel" });
  unsub();
  const ev = seen.find((e) => e.type === "message_update");
  assert.ok(ev, "event forwarded");
  assert.deepEqual(ev.assistantMessageEvent, { type: "text_delta", contentIndex: 0, delta: "Hel" });
});

test("message_end completes the message object — the reducer's append-final-message contract", async () => {
  const handle = makeFakeHandle();
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  const seen = [];
  const unsub = adapter.onEvent((e) => seen.push(e));
  handle.emit({ type: "message_update", delta: "He" });
  handle.emit({ type: "message_update", delta: "llo" });
  handle.emit({ type: "message_end", text: "Hello" });
  unsub();
  const ev = seen.find((e) => e.type === "message_end");
  assert.equal(ev.message.role, "assistant");
  assert.equal(ev.message.content[0].text, "Hello");
});

test("methods whose capability is missing throw UnsupportedCapabilityError (fail-loud)", async () => {
  const handle = makeFakeHandle();
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  await assert.rejects(
    () => adapter.send({ type: "navigate_tree", targetId: "x" }),
    // The refusal names the capability (navigateTree), not the wire command: the mapping
    // routes through cap() now that handles may implement it (pi spawn rewinds in place).
    /Capability "navigateTree"/,
  );
});

test("prompt mapping: text/streamingBehavior passed through", async () => {
  const seen = [];
  const handle = makeFakeHandle({
    prompt: async (text, opts) => { seen.push({ text, opts }); },
  });
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  await adapter.send({ type: "prompt", message: "hi", streamingBehavior: "steer" });
  assert.deepEqual(seen[0], { text: "hi", opts: { streamingBehavior: "steer" } });
});

test("a backend that queued the prompt answers { queued: true } — the page drops its bubble", async () => {
  const handle = makeFakeHandle({ prompt: async () => ({ queued: true }) });
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  assert.deepEqual(await adapter.send({ type: "prompt", message: "hi" }), { queued: true });

  const started = makeFakeHandle({ prompt: async () => undefined });
  const startedAdapter = new HandleSessionAdapter(started);
  assert.equal(await startedAdapter.send({ type: "prompt", message: "hi" }), null);
});

// ---- queue keeper adaptation: queueManage forwarding (backend session queue CRUD) ----

test("queueManage forwarding: move/remove/recall/clear parameter mapping and the removed wrapper", async () => {
  const calls = [];
  let queue = ["a", "b"];
  const handle = makeFakeHandle({
    queueManage: async (req) => {
      calls.push(req);
      if (req.action === "move") { const [m] = queue.splice(req.from, 1); queue.splice(req.to, 0, m); }
      if (req.action === "remove") { const [t] = queue.splice(req.index, 1); return { steering: [], followUp: queue, entry: { text: t } }; }
      if (req.action === "recall") { const [t] = queue.splice(req.index, 1); return { steering: [], followUp: queue, entry: { text: t } }; }
      return { steering: [], followUp: [...queue] };
    },
  });
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);

  const mv = await adapter.send({ type: "move_queue", kind: "followUp", fromIndex: 1, toIndex: 0 });
  assert.deepEqual(mv.followUp, ["b", "a"]);

  const rm = await adapter.send({ type: "remove_queue_item", kind: "followUp", index: 0 });
  assert.equal(rm.removed.text, "b", "removed is in the QueueTrashItem shape");
  assert.equal(rm.removed.kind, "followUp");
  assert.ok(rm.removed.id && rm.removed.queuedAt, "removed metadata complete");
  assert.deepEqual(rm.followUp, ["a"]);

  const rc = await adapter.send({ type: "recall_queue_item", kind: "followUp", index: 0 });
  assert.equal(rc.entry.text, "a");

  // requeue_at keeps the edited entry's attachments (parity with the in-process
  // wrapper path — createQueueEntry(kind, text, rawImages)).
  const fake = makeFakeHandle({
    queueManage: async (req) => {
      calls.push(req);
      return { steering: [], followUp: [req.text] };
    },
  });
  const adapter2 = new HandleSessionAdapter(fake);
  await adapter2.send({
    type: "requeue_at",
    kind: "followUp",
    index: 1,
    text: "edited",
    images: [{ type: "image", data: "Zm9v", mimeType: "image/png" }],
  });
  assert.deepEqual(calls.at(-1), {
    action: "requeue",
    kind: "followUp",
    index: 1,
    text: "edited",
    images: [{ type: "image", data: "Zm9v", mimeType: "image/png" }],
  }, "requeue_at must forward images to queueManage");

  assert.deepEqual(calls[0], { action: "move", kind: "followUp", from: 1, to: 0 });
  assert.deepEqual(calls[2], { action: "recall", kind: "followUp", index: 0 });
});

test("backend queue is mirrored to the sidecar, so a backend restart keeps the entries", async (t) => {
  const { mkdtemp, rm, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pi-web-queue-sidecar-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "s.jsonl");

  const listeners = new Set();
  const handle = {
    id: "bq-sidecar",
    source: "test",
    capabilities: { queueManage: true },
    getModel: () => undefined,
    subscribe: (l) => { listeners.add(l); return () => listeners.delete(l); },
    queueManage: async () => ({ steering: [], followUp: ["persisted"] }),
    queueExport: () => ({ live: [{ kind: "followUp", text: "persisted", images: [{ type: "image", data: "AAA", mimeType: "image/png" }] }], recovery: [] }),
    emit: (event) => { for (const l of [...listeners]) l(event); },
  };
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  new HandleSessionAdapter(handle, sessionFile);
  handle.emit({ type: "queue_update", steering: [], followUp: ["persisted"] });

  // Coalesced async write: let it land.
  for (let i = 0; i < 40; i += 1) {
    const text = await readFile(`${sessionFile}.queue.json`, "utf8").catch(() => "");
    if (text.includes("persisted")) {
      const parsed = JSON.parse(text);
      assert.equal(parsed.entries.length, 1);
      assert.equal(parsed.entries[0].kind, "followUp");
      assert.equal(parsed.entries[0].images?.[0]?.data, "AAA", "attachments ride along");
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail("queue sidecar was never written for the backend-owned queue");
});

test("restore_trash_item: backend-owned queue undo replays the removed text", async () => {
  const calls = [];
  const h = {
    id: "bq-restore",
    source: "test",
    capabilities: { queueManage: true },
    getModel: () => undefined,
    subscribe: () => () => {},
    queueManage: async (req) => {
      calls.push(req);
      // remove reports the entry it took out (the panel builds its undo bar from it)
      if (req.action === "remove") return { steering: [], followUp: [], entry: { text: "hi" } };
      return { steering: [], followUp: [req.text ?? ""] };
    },
  };
  const adapter = new HandleSessionAdapter(h);
  // Remove hands out a trash id the panel can undo...
  const removed = await adapter.send({ type: "remove_queue_item", kind: "followUp", index: 0 });
  const trash = removed?.removed;
  assert.ok(trash?.id, "remove must return a trash item for the undo bar");
  // ...and restore puts the same text back at its position.
  const restored = await adapter.send({ type: "restore_trash_item", id: trash.id });
  // The reply also carries the remaining trash (the panel updates its list from it).
  assert.deepEqual(restored, { steering: [], followUp: [trash.text], queueTrash: [] });
  assert.deepEqual(calls.at(-1), { action: "requeue", kind: "followUp", index: 0, text: trash.text });
});

test("backends without queueManage: queue commands stay no-ops (backward compatible)", async () => {
  const handle = makeFakeHandle({});
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  assert.equal(await adapter.send({ type: "move_queue", kind: "followUp", fromIndex: 0, toIndex: 0 }), null);
  assert.equal(await adapter.send({ type: "remove_queue_item", kind: "followUp", index: 0 }), null);
  const st = await adapter.send({ type: "get_state" });
  assert.deepEqual(st.queuedMessages, { steering: [], followUp: [] });
});

test("get_state projects permissionMode/permissionModes — the composer dropdown's data source", async () => {
  const handle = makeFakeHandle({
    getPermissionMode: () => "bypassPermissions",
    getPermissionModes: () => [
      { id: "default", name: "Default" },
      { id: "bypassPermissions", name: "Bypass" },
      { id: "", name: "dropped: empty id" },
    ],
  });
  const adapter = new HandleSessionAdapter(handle);
  const st = await adapter.send({ type: "get_state" });
  assert.equal(st.permissionMode, "bypassPermissions");
  // Empty ids are dropped (a nameless blank entry would render an unclickable row).
  assert.deepEqual(st.permissionModes, [
    { id: "default", name: "Default" },
    { id: "bypassPermissions", name: "Bypass" },
  ]);
});

test("get_state omits the permission surface for backends that do not report it (behavior unchanged)", async () => {
  const handle = makeFakeHandle();
  const adapter = new HandleSessionAdapter(handle);
  const st = await adapter.send({ type: "get_state" });
  assert.equal("permissionMode" in st, false);
  assert.equal("permissionModes" in st, false);
});

test("get_state.queuedMessages made real — queue keeper panel keeps its content across refresh", async () => {
  const handle = makeFakeHandle({
    queueManage: async (req) => {
      assert.equal(req.action, "list");
      return { steering: ["插队A"], followUp: ["排队一"] };
    },
  });
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  const st = await adapter.send({ type: "get_state" });
  assert.deepEqual(st.queuedMessages, { steering: ["插队A"], followUp: ["排队一"] });
});

test("message_end user bubble (string content) does not throw — backend steer/continuation visibility contract", async () => {
  const handle = makeFakeHandle();
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  const seen = [];
  const unsub = adapter.onEvent((e) => seen.push(e));
  // both legal shapes of a backend user bubble must pass through without throwing (a TypeError from content.find was observed in practice)
  handle.emit({ type: "message_end", message: { role: "user", content: "hi", timestamp: 1 } });
  handle.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 2 } });
  unsub();
  assert.equal(seen.filter((e) => e.type === "message_end").length, 2);
});

test("respond_provider_headers command maps to handle.respondProviderHeaders (capability gated)", async () => {
  const { readFile } = await import("node:fs/promises");
  const adapterSrc = await readFile(new URL("./handle-adapter.ts", import.meta.url), "utf8");
  const typesSrc = await readFile(new URL("./types.ts", import.meta.url), "utf8");
  assert.match(adapterSrc, /case "respond_provider_headers": \{[\s\S]*?h\.respondProviderHeaders[\s\S]*?captchaVerifyParam/);
  assert.match(typesSrc, /respondProviderHeaders: boolean;/);
  assert.match(typesSrc, /respondProviderHeaders\?\(requestId: string, answer: \{[\s\S]*?captchaVerifyParam\?: string;/);
});

// ---- get_entries message-shape normalization (spawn/omp history replay "empty message area" regression) ----

test("get_entries shape adaptation: pi entries unwrapped, non-message entries dropped", async () => {
  const handle = makeFakeHandle({
    capabilities: { ...makeFakeHandle().capabilities, getMessages: true },
    getMessages: async () => [
      { type: "model_change", id: "e1", provider: "p", modelId: "m" },
      { type: "thinking_level_change", id: "e2", thinkingLevel: "off" },
      { type: "message", id: "e3", message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 } },
      { type: "message", id: "e4", message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 } },
      { type: "session_info", id: "e5", name: "x" },
    ],
  });
  const adapter = new HandleSessionAdapter(handle);
  const r = await adapter.send({ type: "get_entries" });
  assert.equal(r.entries.length, 2, "message entries kept, other entries dropped");
  // regression assertion: a top-level role is required (before the fix the entry was passed through as-is, role undefined → blank frontend)
  assert.equal(r.entries[0].role, "user");
  assert.equal(r.entries[0].content[0].text, "hi");
  assert.equal(r.entries[1].role, "assistant");
  assert.equal(r.entries[1].content[0].text, "hello");
});

test("get_entries direct message shape (cursor/claude/codebuddy etc.) passes through untouched", async () => {
  const handle = makeFakeHandle({
    capabilities: { ...makeFakeHandle().capabilities, getMessages: true },
    getMessages: async () => [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "yo" }], model: "m", provider: "p" },
      { role: "toolResult", content: [{ type: "text", text: "ok" }], toolCallId: "t1" },
    ],
  });
  const adapter = new HandleSessionAdapter(handle);
  const r = await adapter.send({ type: "get_entries" });
  assert.equal(r.entries.length, 3, "non-entry shapes are unaffected by unwrapping");
  assert.equal(r.entries[0].role, "user");
  assert.equal(r.entries[2].role, "toolResult");
});

test("get_state.runStartedAt: agent_start records the start, replay does not reset it, agent_settled clears it", async () => {
  const handle = makeFakeHandle();
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);

  // no agent_start seen: no start point delivered (frontend falls back to deriving from message timestamps)
  const idle = await adapter.send({ type: "get_state" });
  assert.equal(idle.runStartedAt, undefined);

  const before = Date.now();
  handle.emit({ type: "agent_start" });
  const started = await adapter.send({ type: "get_state" });
  assert.ok(typeof started.runStartedAt === "number" && started.runStartedAt >= before, "agent_start records the start point");

  // SSE replay / duplicate agent_start must not reset the elapsed timer to zero
  handle.emit({ type: "agent_start" });
  handle.emit({ type: "turn_start" });
  const replay = await adapter.send({ type: "get_state" });
  assert.equal(replay.runStartedAt, started.runStartedAt);

  // agent_end (turn ends but may continue) does not clear early; settle closes it out, reproducible next turn
  handle.emit({ type: "agent_end" });
  const ended = await adapter.send({ type: "get_state" });
  assert.equal(ended.runStartedAt, started.runStartedAt);
  handle.emit({ type: "agent_settled" });
  const settled = await adapter.send({ type: "get_state" });
  assert.equal(settled.runStartedAt, undefined);
});

test("resumed agent_start is an announcement, not a run: an idle backend stays idle in get_state", async () => {
  // Merely OPENING an old backend session emits agent_start{resumed:true} after the
  // bootstrap/adopt replay. Counting it as a run made get_state report a phantom run
  // (isRunning/isPromptRunning true) → the page showed the running chip with a timer
  // that never settled (qodercn, 2026-12-01).
  const handle = makeFakeHandle();
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  handle.emit({ type: "agent_start", resumed: true });
  const st = await adapter.send({ type: "get_state" });
  assert.equal(st.isRunning, false, "no phantom run after an idle adopt");
  assert.equal(st.isPromptRunning, false);
  assert.equal(st.isStreaming, false);
  assert.equal(st.runStartedAt, undefined, "no timer origin either");
  assert.equal(adapter.isStreaming, false, "connected frame's isStreaming stays idle");

  // a real turn after the announcement still counts normally
  handle.emit({ type: "agent_start" });
  const live = await adapter.send({ type: "get_state" });
  assert.equal(live.isStreaming, true);
  assert.ok(typeof live.runStartedAt === "number");
});

test("resumed agent_start still counts when the handle itself is running (zcode adopt-mid-turn)", async () => {
  const handle = makeFakeHandle({ isRunning: () => true });
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  handle.emit({ type: "agent_start", resumed: true });
  const st = await adapter.send({ type: "get_state" });
  assert.equal(st.isStreaming, true, "a turn that was really running at adoption stays visible");
  assert.ok(typeof st.runStartedAt === "number", "timer origin recorded");
});

test("resumed announcement does not open the run-intent window; a plain start does and agent_settled closes it", async () => {
  // Upstream run-intent (94fa434a) holds a running marker from agent_start until
  // agent_settled (bounded). An announcement agent_start must not open that window:
  // with it, merely OPENING an old backend session read isRunning:true from a fresh
  // adapter (which never saw the announcement) for up to the whole window.
  const { isHandleRunIntentActive } = await import("./handle-store.ts");
  const handle = makeFakeHandle();
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);

  handle.emit({ type: "agent_start", resumed: true });
  assert.equal(isHandleRunIntentActive(handle), false, "announcement opens no intent window");
  const announced = await adapter.send({ type: "get_state" });
  assert.equal(announced.isRunning, false, "get_state stays idle after a bare announcement");

  handle.emit({ type: "agent_start" });
  assert.equal(isHandleRunIntentActive(handle), true, "a real run start opens the window");

  // a FRESH adapter (page reopened; per-request throwaway) never saw the start but
  // still reads the shared window — this is the contract that made the phantom
  // visible from every later get_state
  const reopened = new HandleSessionAdapter(handle);
  const busy = await reopened.send({ type: "get_state" });
  assert.equal(busy.isRunning, true, "fresh adapter sees the shared intent window");

  handle.emit({ type: "agent_settled" });
  assert.equal(isHandleRunIntentActive(handle), false, "agent_settled closes the window");
  const idle = await reopened.send({ type: "get_state" });
  assert.equal(idle.isRunning, false);
});

test("get_state.runStartedAt: a new adapter on the same handle (page reopened) does not reset the timer start", async () => {
  const handle = makeFakeHandle();
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  // the adapter that accepted the prompt witnessed agent_start (a per-request temporary object, discarded afterwards)
  const first = new HandleSessionAdapter(handle);
  handle.emit({ type: "agent_start" });
  const started = await first.send({ type: "get_state" });
  assert.ok(typeof started.runStartedAt === "number");
  first.dispose?.();

  // page reopened: resolveAnySession news a fresh adapter on the same live handle — it must see the same start point
  const reopened = new HandleSessionAdapter(handle);
  const state = await reopened.send({ type: "get_state" });
  assert.equal(state.runStartedAt, started.runStartedAt, "reopen does not reset to zero");

  handle.emit({ type: "agent_settled" });
  const after = await reopened.send({ type: "get_state" });
  assert.equal(after.runStartedAt, undefined, "after settle the new instance sees no start point either");
});

// ---- task list (read-only mirror of the agent working plan; aiti-zcode-agent task-list plan) ----

test("get_state.tasks made real + empty array when the backend lacks it; task_update events pass through", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const todos = [{ content: "A", status: "completed", priority: "high" }, { content: "B", status: "in_progress" }];
  const adapter = new HandleSessionAdapter(makeFakeHandle({ taskList: async () => ({ todos }) }));
  const st = await adapter.send({ type: "get_state" });
  assert.deepEqual(st.tasks, todos, "taskList() present → real snapshot (survives refresh)");

  const adapter2 = new HandleSessionAdapter(makeFakeHandle({}));
  const st2 = await adapter2.send({ type: "get_state" });
  assert.deepEqual(st2.tasks, [], "taskList() absent → always empty (zero impact on other backends)");

  // event pass-through (control events outside the toClientAgentEvent whitelist behave like queue_update)
  const todos3 = [todos[0]];
  const handle3 = makeFakeHandle({ taskList: async () => ({ todos: todos3 }) });
  const adapter3 = new HandleSessionAdapter(handle3);
  const seen = [];
  const unsub = adapter3.onEvent((e) => seen.push(e));
  handle3.emit({ type: "task_update", todos: [todos[0]] });
  unsub();
  const ev = seen.find((e) => e.type === "task_update");
  assert.ok(ev, "task_update passes through to the frontend");
  assert.deepEqual(ev.todos, [todos[0]]);
});

// ---- context usage projection (external agent token stats wiring) ----

test("get_state.contextUsage projects handle.getContextUsage() (presence-based, not relying on the capability boolean)", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(makeFakeHandle({
    capabilities: { steer: false, contextUsage: false },
    getContextUsage: () => ({ percent: 37.5, contextWindow: 200000, tokens: 75000 }),
  }));
  const st = await adapter.send({ type: "get_state" });
  assert.deepEqual(st.contextUsage, { percent: 37.5, contextWindow: 200000, tokens: 75000 });
});

test("get_state.contextUsage: no method → null; method returns undefined → null (frontend \"confirms no data\")", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const bare = await new HandleSessionAdapter(makeFakeHandle({})).send({ type: "get_state" });
  assert.equal(bare.contextUsage, null, "no getContextUsage → null");

  const empty = await new HandleSessionAdapter(makeFakeHandle({ getContextUsage: () => undefined }))
    .send({ type: "get_state" });
  assert.equal(empty.contextUsage, null, "no data frame obtained → null");
});

test("get_session_stats: getUsageTotals really accumulates + contextUsage folded in (previously hardcoded to all 0)", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(makeFakeHandle({
    getUsageTotals: () => ({ inputTokens: 100, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 5, costUsd: 0.12, turns: 3 }),
    getContextUsage: () => ({ percent: 12.5, contextWindow: 200000, tokens: 25000 }),
  }));
  const st = await adapter.send({ type: "get_session_stats" });
  assert.deepEqual(st.tokens, { input: 100, output: 40, cacheRead: 30, cacheWrite: 5, total: 175 });
  assert.equal(st.cost, 0.12);
  assert.equal(st.assistantMessages, 3);
  assert.deepEqual(st.contextUsage, { percent: 12.5, contextWindow: 200000, tokens: 25000 });
});

test("get_session_stats: getSessionStats (pi wire stats) wins — full counts + sessionFile + cost, tokens.total kept", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(makeFakeHandle({
    getSessionStats: async () => ({
      sessionFile: "/home/x/.pi/sessions/2026-01-01T00-00-00_abcd.jsonl",
      sessionId: "abcd",
      userMessages: 2,
      assistantMessages: 10,
      toolCalls: 9,
      toolResults: 9,
      totalMessages: 21,
      tokens: { input: 1500, output: 300, cacheRead: 8000, cacheWrite: 0, total: 9800 },
      cost: 0.076,
    }),
    // Superseded: must NOT be consulted when getSessionStats answers
    getUsageTotals: () => ({ inputTokens: 1, outputTokens: 1, costUsd: 9.99, turns: 1 }),
    getContextUsage: () => ({ percent: 13.6, contextWindow: 1_000_000, tokens: 136_000 }),
  }));
  const st = await adapter.send({ type: "get_session_stats" });
  assert.equal(st.sessionFile, "/home/x/.pi/sessions/2026-01-01T00-00-00_abcd.jsonl", "file path surfaces (no more In-memory)");
  assert.equal(st.userMessages, 2);
  assert.equal(st.assistantMessages, 10);
  assert.equal(st.toolCalls, 9);
  assert.equal(st.totalMessages, 21);
  assert.deepEqual(st.tokens, { input: 1500, output: 300, cacheRead: 8000, cacheWrite: 0, total: 9800 });
  assert.equal(st.cost, 0.076, "getUsageTotals value must not leak in");
  assert.deepEqual(st.contextUsage, { percent: 13.6, contextWindow: 1_000_000, tokens: 136_000 });
});

test("get_session_stats: getSessionStats partial shape degrades field-by-field (total computed, contextUsage folded in)", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(makeFakeHandle({
    getSessionStats: async () => ({ userMessages: 1, tokens: { input: 10, output: 5 } }),
    getContextUsage: () => ({ percent: 5, contextWindow: 1000, tokens: 50 }),
  }));
  const st = await adapter.send({ type: "get_session_stats" });
  assert.equal(st.sessionFile, undefined);
  assert.equal(st.sessionId, "test:1", "sessionId falls back to the handle id");
  assert.equal(st.userMessages, 1);
  assert.equal(st.assistantMessages, 0);
  assert.deepEqual(st.tokens, { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, "missing total computed from the four terms");
  assert.deepEqual(st.contextUsage, { percent: 5, contextWindow: 1000, tokens: 50 });
});

test("get_session_stats: getSessionStats failure falls back to getUsageTotals (old behavior)", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(makeFakeHandle({
    getSessionStats: async () => { throw new Error("rpc dead"); },
    getUsageTotals: () => ({ inputTokens: 100, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 5, costUsd: 0.12, turns: 3 }),
    getContextUsage: () => ({ percent: 12.5, contextWindow: 200000, tokens: 25000 }),
  }));
  const st = await adapter.send({ type: "get_session_stats" });
  assert.deepEqual(st.tokens, { input: 100, output: 40, cacheRead: 30, cacheWrite: 5, total: 175 });
  assert.equal(st.cost, 0.12);
  assert.equal(st.assistantMessages, 3);
  assert.equal(st.sessionFile, undefined);
});

test("get_session_stats: no getUsageTotals → stays all 0 (old handle behavior unchanged), no contextUsage key", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const st = await new HandleSessionAdapter(makeFakeHandle({})).send({ type: "get_session_stats" });
  assert.deepEqual(st.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
  assert.equal(st.cost, 0);
  assert.equal(st.contextUsage, undefined);
});

test("get_session_stats: tokensUnreported passes through both stats paths (credits-only backends)", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const viaTotals = await new HandleSessionAdapter(makeFakeHandle({
    getUsageTotals: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turns: 2, credits: 22.08, tokensUnreported: true }),
  })).send({ type: "get_session_stats" });
  assert.equal(viaTotals.tokensUnreported, true, "fallback path keeps the marker");
  assert.equal(viaTotals.credits, 22.08);

  const viaFull = await new HandleSessionAdapter(makeFakeHandle({
    getSessionStats: async () => ({ userMessages: 1, tokens: { input: 0, output: 0 }, cost: 0, credits: 5, tokensUnreported: true }),
  })).send({ type: "get_session_stats" });
  assert.equal(viaFull.tokensUnreported, true, "full-stats path keeps the marker");

  const reported = await new HandleSessionAdapter(makeFakeHandle({
    getUsageTotals: () => ({ inputTokens: 10, outputTokens: 4, turns: 1 }),
  })).send({ type: "get_session_stats" });
  assert.equal(reported.tokensUnreported, undefined, "a token-reporting backend carries no marker");
});

// ── 会话请求卡「刷新后回不来」：构造期补发的未决应答帧必须活到第一个消费者 ──

/** 后端在 subscribe 的同一 tick 同步补发未决 ask（qoder/claude 等 agent-interaction 账本契约）。 */
function makeReplayingHandle(replays) {
  const listeners = new Set();
  return {
    id: "qodercn:1",
    source: "aiti-qoder-agent",
    capabilities: {},
    prompt: async () => {},
    abort: async () => {},
    subscribe: (l) => {
      listeners.add(l);
      for (const e of replays) l(e);
      return () => listeners.delete(l);
    },
    dispose: async () => {},
    alive: () => true,
    isRunning: () => false,
    getModel: () => undefined,
    respondInteraction: async () => true,
  };
}

test("construction-time replayed interaction_request reaches the first onEvent consumer (refresh/reconnect restores the card)", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const handle = makeReplayingHandle([
    { type: "interaction_request", requestId: "r1", kind: "plan_approval", capability: "respondInteraction", toolName: "ExitPlanMode", input: { allowedPrompts: [] } },
  ]);
  const adapter = new HandleSessionAdapter(handle);
  const seen = [];
  adapter.onEvent((e) => seen.push(e));
  const got = seen.find((e) => e.type === "interaction_request" && e.requestId === "r1");
  assert.ok(got, "补发的未决应答帧不得丢：丢了就是 CLI 永久等、前端永久没卡片");
  assert.equal(got.kind, "plan_approval");
});

test("an expiry closes the buffered ask (a turn that already ended must not resurrect its card)", async () => {
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const handle = makeReplayingHandle([
    { type: "interaction_request", requestId: "r1", kind: "tool_auth", capability: "respondInteraction", toolName: "Bash" },
    { type: "interaction_expired", requestId: "r1", reason: "turn_end" },
  ]);
  const adapter = new HandleSessionAdapter(handle);
  const seen = [];
  adapter.onEvent((e) => seen.push(e));
  assert.deepEqual(seen, [], "ask 与其过期帧都不再投递");
});

test("navigate_tree routes to a handle that owns its session file (pi spawn in-place branch)", async () => {
  const seen = [];
  const handle = makeFakeHandle({
    capabilities: { ...makeFakeHandle().capabilities, navigateTree: true },
    navigateTree: async (targetId, options) => { seen.push({ targetId, options }); return { cancelled: false }; },
  });
  const adapter = new HandleSessionAdapter(handle);
  assert.deepEqual(await adapter.send({ type: "navigate_tree", targetId: "as-1" }), { cancelled: false });
  assert.deepEqual(seen[0], { targetId: "as-1", options: { summarize: false } });
});

// ---- forkFileBranch (pi spawn: host-side branch copy, 2026-11-23) --------------
// pi's RPC fork moves the subprocess to a new file while the wrapper registry keeps
// the source id (reopen refused, copy double-writable). The host copies the branch
// itself instead — the backend is never asked.

test("forkFileBranch: fork before a user message copies the branch file and leaves the handle untouched", async () => {
  const { mkdtemp, writeFile, readFile, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "adapter-fork-"));
  const source = join(dir, "2026-11-23T00-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl");
  const entries = [
    { type: "session", version: 3, id: "11111111-1111-4111-8111-111111111111", timestamp: "2026-11-23T00:00:00.000Z", cwd: dir },
    { type: "message", id: "um-1", parentId: null, timestamp: "2026-11-23T00:00:01.000Z", message: { role: "user", content: "first" } },
    { type: "message", id: "as-1", parentId: "um-1", timestamp: "2026-11-23T00:00:02.000Z", message: { role: "assistant", content: [] } },
    { type: "message", id: "um-2", parentId: "as-1", timestamp: "2026-11-23T00:00:03.000Z", message: { role: "user", content: "second" } },
  ];
  await writeFile(source, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const { cacheSessionPath } = await import("../session-reader.ts");
  cacheSessionPath("11111111-1111-4111-8111-111111111111", source);

  let backendForkCalled = false;
  const handle = makeFakeHandle({
    id: "11111111-1111-4111-8111-111111111111",
    capabilities: { ...makeFakeHandle().capabilities, fork: true, forkFileBranch: true },
    fork: async () => { backendForkCalled = true; return { cancelled: false }; },
  });
  const adapter = new HandleSessionAdapter(handle);
  const result = await adapter.send({ type: "fork", entryId: "um-2" });
  assert.equal(result.cancelled, false);
  assert.ok(result.newSessionId && result.newSessionId !== handle.id, "a new session id");
  assert.equal(backendForkCalled, false, "the backend process is never asked");

  const copyName = (await readdir(dir)).find((f) => f.includes(result.newSessionId));
  assert.ok(copyName, "the copy is written next to the source");
  const copied = (await readFile(join(dir, copyName), "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.equal(copied[0].parentSession, source, "header keeps the source reference");
  assert.deepEqual(
    copied.filter((e) => e.type === "message").map((e) => e.id),
    ["um-1", "as-1"],
    "the copy ends at the fork point (um-2 and everything after are dropped)",
  );
  assert.equal((await readFile(source, "utf8")).includes("um-2"), true, "the source file is untouched");
});

test("forkFileBranch: fork_branch without an entry copies the current leaf (composer new session)", async () => {
  const { mkdtemp, writeFile, readFile, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "adapter-fork2-"));
  const source = join(dir, "2026-11-23T00-00-00-000Z_22222222-2222-4222-8222-222222222222.jsonl");
  const entries = [
    { type: "session", version: 3, id: "22222222-2222-4222-8222-222222222222", timestamp: "2026-11-23T00:00:00.000Z", cwd: dir },
    { type: "message", id: "um-1", parentId: null, timestamp: "2026-11-23T00:00:01.000Z", message: { role: "user", content: "first" } },
    { type: "message", id: "as-1", parentId: "um-1", timestamp: "2026-11-23T00:00:02.000Z", message: { role: "assistant", content: [] } },
  ];
  await writeFile(source, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const { cacheSessionPath } = await import("../session-reader.ts");
  cacheSessionPath("22222222-2222-4222-8222-222222222222", source);

  const handle = makeFakeHandle({
    id: "22222222-2222-4222-8222-222222222222",
    capabilities: { ...makeFakeHandle().capabilities, fork: true, forkFileBranch: true },
    fork: async () => { throw new Error("the backend must not be asked"); },
  });
  const adapter = new HandleSessionAdapter(handle);
  const result = await adapter.send({ type: "fork_branch" });
  assert.equal(result.cancelled, false);
  const copyName = (await readdir(dir)).find((f) => f.includes(result.newSessionId));
  const copied = (await readFile(join(dir, copyName), "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(copied.filter((e) => e.type === "message").map((e) => e.id), ["um-1", "as-1"], "full context copied");
});

test("rebind-shaped fork releases the moved wrapper (source stays openable, copy stays detached)", async () => {
  // pi spawn's RPC fork moves the subprocess to the child while the registry key/socket/unit
  // still carry the SOURCE id: the source can never start an agent again and the copy has no
  // entry. The adapter must release the moved wrapper and mark the copy detached-preferred.
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const agentDir = await mkdtemp(join(tmpdir(), "adapter-rebind-agent-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir; // keep the prefs marker out of the real agent dir
  try {
    // A wrapper registry entry for the child id, with a dead pid: describe() finds it, kill()
    // finds no live endpoint and prunes the entry (returns true) — the release path still runs.
    const { mkdirSync } = await import("node:fs");
    const { registryDir } = await import("../agent-starter/registry.ts");
    mkdirSync(registryDir(), { recursive: true });
    await writeFile(join(registryDir(), "pi-child-1.json"), JSON.stringify({
      sessionId: "child-1", agentKey: "pi", key: "pi-child-1",
      socket: join(agentDir, "child-1.sock"), ready: join(agentDir, "child-1.ready"),
      log: join(agentDir, "child-1.log"), runner: "plain", createdAt: Date.now(),
      providerType: "aiti-pi-agent/spawn", cwd: agentDir, unit: "pi-agent-pi-child-1",
    }));
    const handle = makeFakeHandle({
      capabilities: { ...makeFakeHandle().capabilities, fork: true, forkRebindHandoff: true },
      fork: async () => ({ cancelled: false, newSessionFile: "child-1" }),
    });
    const adapter = new HandleSessionAdapter(handle);
    const result = await adapter.send({ type: "fork", entryId: "um-1" });
    assert.equal(result.newSessionId, "child-1");
    const { getDetachedPreference } = await import("../agent-starter/registry.ts");
    assert.equal(getDetachedPreference("child-1")?.mode, "subprocess-detached", "the copy keeps detached hosting");
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(registryDir(), "pi-child-1.json")), false, "the moved wrapper's entry is released");
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
});

test("forkFileBranch inherits the source's detached hosting for the copy", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const agentDir = await mkdtemp(join(tmpdir(), "adapter-inherit-agent-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const { mkdirSync } = await import("node:fs");
    const { registryDir, getDetachedPreference } = await import("../agent-starter/registry.ts");
    mkdirSync(registryDir(), { recursive: true });
    const parentId = "33333333-3333-4333-8333-333333333333";
    await writeFile(join(registryDir(), `pi-${parentId}.json`), JSON.stringify({
      sessionId: parentId, agentKey: "pi", key: `pi-${parentId}`,
      socket: join(agentDir, "p.sock"), ready: join(agentDir, "p.ready"), log: join(agentDir, "p.log"),
      runner: "plain", createdAt: Date.now(), providerType: "aiti-pi-agent/spawn", cwd: agentDir,
      unit: `pi-agent-pi-${parentId}`,
    }));
    const dir = await mkdtemp(join(tmpdir(), "adapter-inherit-"));
    const source = join(dir, `2026-11-23T00-00-00-000Z_${parentId}.jsonl`);
    await writeFile(source, [
      JSON.stringify({ type: "session", version: 3, id: parentId, timestamp: "2026-11-23T00:00:00.000Z", cwd: dir }),
      JSON.stringify({ type: "message", id: "um-1", parentId: null, timestamp: "2026-11-23T00:00:01.000Z", message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "message", id: "as-1", parentId: "um-1", timestamp: "2026-11-23T00:00:02.000Z", message: { role: "assistant", content: [] } }),
      JSON.stringify({ type: "message", id: "um-2", parentId: "as-1", timestamp: "2026-11-23T00:00:03.000Z", message: { role: "user", content: "again" } }),
    ].join("\n") + "\n");
    const { cacheSessionPath } = await import("../session-reader.ts");
    cacheSessionPath(parentId, source);

    const handle = makeFakeHandle({
      id: parentId,
      capabilities: { ...makeFakeHandle().capabilities, fork: true, forkFileBranch: true },
      fork: async () => { throw new Error("the backend must not be asked"); },
    });
    const adapter = new HandleSessionAdapter(handle);
    const result = await adapter.send({ type: "fork", entryId: "um-2" });
    assert.ok(result.newSessionId);
    const pref = getDetachedPreference(result.newSessionId);
    assert.equal(pref?.mode, "subprocess-detached", "the copy inherits detached hosting");
    assert.equal(pref?.agentKey, "pi");
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
});

// ---- projection ids (`ext-<i>`) on file-backed handles ------------------------
// GET /api/sessions/[id] serves bridged/spawn sessions through the handle and synthesizes
// `ext-<i>` position ids for the client (lib/external-session-paging.ts). Fork/tree commands
// echo those ids back; the disk fork needs a real pi entry id, so the adapter maps them
// through the same UI list (non-message entries dropped, like the projection itself).

async function makeProjectionFixture(prefix, parentId, dir) {
  const { writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const source = join(dir, `2026-11-23T00-00-00-000Z_${parentId}.jsonl`);
  const entries = [
    { type: "session", version: 3, id: parentId, timestamp: "2026-11-23T00:00:00.000Z", cwd: dir },
    { type: "model_change", id: "mc-1", timestamp: "2026-11-23T00:00:00.500Z", provider: "p", modelId: "m" },
    { type: "message", id: "um-1", parentId: null, timestamp: "2026-11-23T00:00:01.000Z", message: { role: "user", content: "first" } },
    { type: "message", id: "as-1", parentId: "um-1", timestamp: "2026-11-23T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "one" }] } },
    { type: "message", id: "um-2", parentId: "as-1", timestamp: "2026-11-23T00:00:03.000Z", message: { role: "user", content: "second" } },
    { type: "message", id: "as-2", parentId: "um-2", timestamp: "2026-11-23T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "two" }] } },
  ];
  await writeFile(source, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const { cacheSessionPath } = await import("../session-reader.ts");
  cacheSessionPath(parentId, source);
  return { source, entries: entries.filter((e) => e.type !== "session" && e.type !== "model_change") };
}

test("forkFileBranch resolves a projection id (ext-<i>) to the real entry before copying", async () => {
  const { mkdtemp, readFile, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "adapter-fork-ext-"));
  const parentId = "44444444-4444-4444-8444-444444444444";
  const { entries } = await makeProjectionFixture("fork-ext", parentId, dir);

  const handle = makeFakeHandle({
    id: parentId,
    capabilities: { ...makeFakeHandle().capabilities, fork: true, forkFileBranch: true, getMessages: true },
    getMessages: async () => entries, // what the projection route served the client
    fork: async () => { throw new Error("the backend must not be asked"); },
  });
  const adapter = new HandleSessionAdapter(handle);
  // ext-2 = the second user message (the model_change entry is not part of the UI list).
  const result = await adapter.send({ type: "fork", entryId: "ext-2" });
  assert.equal(result.cancelled, false);
  assert.ok(result.newSessionId);
  const copyName = (await readdir(dir)).find((f) => f.includes(result.newSessionId));
  const copied = (await readFile(join(dir, copyName), "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(
    copied.filter((e) => e.type === "message").map((e) => e.id),
    ["um-1", "as-1"],
    "fork before um-2 — the projection index maps onto the real entry, not the file offset",
  );
});

test("forkFileBranch maps a projection id from the file when the handle cannot list messages", async () => {
  const { mkdtemp, readFile, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "adapter-fork-extfile-"));
  const parentId = "55555555-5555-4555-8555-555555555555";
  await makeProjectionFixture("fork-extfile", parentId, dir);

  const handle = makeFakeHandle({
    id: parentId,
    capabilities: { ...makeFakeHandle().capabilities, fork: true, forkFileBranch: true },
    fork: async () => { throw new Error("the backend must not be asked"); },
  });
  const adapter = new HandleSessionAdapter(handle);
  const result = await adapter.send({ type: "fork", entryId: "ext-1" });
  assert.equal(result.cancelled, false);
  const copyName = (await readdir(dir)).find((f) => f.includes(result.newSessionId));
  const copied = (await readFile(join(dir, copyName), "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(
    copied.filter((e) => e.type === "message").map((e) => e.id),
    ["um-1", "as-1"],
    "ext-1 = the first assistant entry → copied up to itself",
  );
});

test("navigate_tree resolves a projection id (ext-<i>) before handing it to the backend", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "adapter-nav-ext-"));
  const parentId = "66666666-6666-4666-8666-666666666666";
  const { entries } = await makeProjectionFixture("nav-ext", parentId, dir);

  const seen = [];
  const handle = makeFakeHandle({
    id: parentId,
    capabilities: { ...makeFakeHandle().capabilities, navigateTree: true, getMessages: true },
    getMessages: async () => entries,
    navigateTree: async (targetId, options) => { seen.push({ targetId, options }); return { cancelled: false }; },
  });
  const adapter = new HandleSessionAdapter(handle);
  assert.deepEqual(await adapter.send({ type: "navigate_tree", targetId: "ext-1" }), { cancelled: false });
  assert.equal(seen[0].targetId, "as-1", "the backend only ever sees real pi entry ids");
});

test("waitUntilReady delegates to a handle that bootstraps asynchronously (no half-built history)", async () => {
  // ACP/CLI handles answer get_messages long before their bootstrap (initialize + session/load)
  // finishes. The read routes wait on the adapter's seam, so it must not be a no-op.
  let released = false;
  const handle = makeFakeHandle({
    waitUntilReady: async () => { await new Promise((r) => setTimeout(r, 20)); released = true; },
  });
  const adapter = new HandleSessionAdapter(handle);
  await adapter.waitUntilReady();
  assert.equal(released, true);
});

test("waitUntilReady stays a no-op for handles without the seam", async () => {
  const adapter = new HandleSessionAdapter(makeFakeHandle());
  await adapter.waitUntilReady(); // resolves immediately, never throws
});

test("a send that finds the backend dead evicts the stale handle (next request re-attaches)", async () => {
  // The wrapper reaped/restarted under a handle, or its single-client slot was superseded:
  // the store keeps handing out that dead handle, so every read fails and a prompt silently
  // never runs (2026-11-23: page looked blank while the jsonl held the whole conversation).
  const { putHandle, listAllHandles } = await import("./handle-store.ts");
  let dead = false;
  const handle = makeFakeHandle({
    id: "dead:1",
    alive: () => !dead,
    prompt: async () => { throw new Error("[rpc-child] not running"); },
  });
  putHandle(handle);
  const adapter = new HandleSessionAdapter(handle);
  dead = true;
  await assert.rejects(() => adapter.send({ type: "prompt", message: "hi" }), /not running/);
  assert.equal(listAllHandles().some(([, h]) => h === handle), false, "the dead handle is evicted");
});

test("a failing send on a LIVE handle keeps it (transient backend error)", async () => {
  const { putHandle, listAllHandles } = await import("./handle-store.ts");
  const handle = makeFakeHandle({ id: "live:1", prompt: async () => { throw new Error("boom"); } });
  putHandle(handle);
  const adapter = new HandleSessionAdapter(handle);
  await assert.rejects(() => adapter.send({ type: "prompt", message: "hi" }), /boom/);
  assert.equal(listAllHandles().some(([, h]) => h === handle), true);
  const { removeHandle } = await import("./handle-store.ts");
  removeHandle("live:1");
});

// ---------------------------------------------------------------------------
// get_usage pi-family fallback (plan: pi-web-pi-session-provider-quota §4-A3):
// handle-owned getUsage wins; capability-declared pi handles fall back to the
// provider-quota snapshot; capability-off handles keep the fail-loud path.
// The test provider ids ("p1"/"zai-coding-cn") stay out of the network: an id
// outside the usage-adapter catalog short-circuits to null without touching
// ModelRuntime, so no real provider API call ever fires from these tests.
// ---------------------------------------------------------------------------

test("get_usage uses the handle-owned getUsage first (qoder/zcode path unchanged)", async () => {
  let ownedCalls = 0;
  const handle = makeFakeHandle({
    capabilities: { ...makeFakeHandle().capabilities, getUsage: true },
    getUsage: async () => { ownedCalls++; return { provider: "qoder", credits: { remaining: 5 } }; },
  });
  const adapter = new HandleSessionAdapter(handle);
  const result = await adapter.send({ type: "get_usage" });
  assert.equal(ownedCalls, 1);
  assert.equal(result.usage?.provider, "qoder");
});

test("get_usage falls back to the provider-quota snapshot for a capability-declared pi handle", async () => {
  const handle = makeFakeHandle({
    capabilities: { ...makeFakeHandle().capabilities, getUsage: true },
    getModel: () => ({ id: "m1", provider: "p1" }),
    // no getUsage — the fallback answers
  });
  const adapter = new HandleSessionAdapter(handle);
  const result = await adapter.send({ type: "get_usage" });
  // "p1" has no usage adapter → null snapshot → usage null (fail-honest), never a throw.
  assert.equal(result.usage, null);
});

test("get_usage keeps the fail-loud path when the capability is off (UnsupportedCapabilityError)", async () => {
  const handle = makeFakeHandle({
    capabilities: { ...makeFakeHandle().capabilities, getUsage: false },
    getModel: () => ({ id: "m1", provider: "p1" }),
  });
  const adapter = new HandleSessionAdapter(handle);
  await assert.rejects(() => adapter.send({ type: "get_usage" }), /getUsage/);
});

test("run intent follows the real agent_start → agent_settled boundary (never a fake running state)", async () => {
  // The backend flag can go idle early (agent_end / error frame). Only an observed
  // start with no settled frame is a real "still running" signal; a plain end
  // closes the run, and only an explicit willRetry keeps it open.
  const handle = makeFakeHandle({ isRunning: () => false });
  const adapter = new HandleSessionAdapter(handle);

  assert.equal((await adapter.send({ type: "get_state" })).isRunning, false);

  handle.emit({ type: "agent_start" });
  assert.equal(
    (await adapter.send({ type: "get_state" })).isRunning,
    true,
    "agent_start opens the run window even when the backend flag is false",
  );

  handle.emit({ type: "agent_end" });
  assert.equal(
    (await adapter.send({ type: "get_state" })).isRunning,
    false,
    "a plain agent_end is a real terminal boundary",
  );

  handle.emit({ type: "agent_start" });
  handle.emit({ type: "agent_end", willRetry: true });
  assert.equal(
    (await adapter.send({ type: "get_state" })).isRunning,
    true,
    "an explicit willRetry continues the run past agent_end",
  );

  handle.emit({ type: "agent_settled" });
  assert.equal((await adapter.send({ type: "get_state" })).isRunning, false);
});

// ── Fork (chat-phase-accuracy): get_state.runningTools via handle presence probe ──

// ── Fork: adapter-tracked running tools (get_state.runningTools), covering every
// handle backend — zcode/qoder/codebuddy emit pi-native tool_execution_* themselves,
// the ACP driver synthesizes them; both flow through the same dispatch() tracker.

test("get_state.runningTools is tracked from the backend's own tool_execution events", async () => {
  const handle = makeFakeHandle({});
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  const seen = [];
  adapter.onEvent((e) => seen.push(e));
  handle.emit({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash" });
  const st = await adapter.send({ type: "get_state" });
  assert.deepEqual(
    st.runningTools.map((tool) => ({ id: tool.id, name: tool.name })),
    [{ id: "call_1", name: "bash" }],
    "the active call is in the snapshot",
  );
  assert.ok(st.runningTools[0].elapsedMs >= 0);

  handle.emit({ type: "tool_execution_end", toolCallId: "call_1", toolName: "bash" });
  const after = await adapter.send({ type: "get_state" });
  assert.deepEqual(after.runningTools, [], "the ended call leaves the snapshot");
});

test("nested calls are excluded and agent_end clears the tracker", async () => {
  const handle = makeFakeHandle({});
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(handle);
  adapter.onEvent(() => {});
  handle.emit({ type: "tool_execution_start", toolCallId: "call_top", toolName: "codemode" });
  handle.emit({ type: "tool_execution_start", toolCallId: "call_top/1", toolName: "bash", parentToolCallId: "call_top" });
  let st = await adapter.send({ type: "get_state" });
  assert.deepEqual(st.runningTools.map((tool) => tool.id), ["call_top"], "nested calls belong to their parent");

  handle.emit({ type: "agent_end" });
  st = await adapter.send({ type: "get_state" });
  assert.deepEqual(st.runningTools, [], "the run's end clears the snapshot (no phantom calls after an abort)");
});

test("a second adapter instance over the same handle reads the same tracker", async () => {
  // Adapters are per-request throwaways; the tracker lives on a module-level
  // WeakMap keyed by the handle — a state read from a fresh instance must still
  // see what the SSE-side instance tracked.
  const handle = makeFakeHandle({});
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const first = new HandleSessionAdapter(handle);
  first.onEvent(() => {});
  handle.emit({ type: "tool_execution_start", toolCallId: "call_9", toolName: "grep" });
  const second = new HandleSessionAdapter(handle);
  const st = await second.send({ type: "get_state" });
  assert.deepEqual(st.runningTools.map((tool) => tool.id), ["call_9"]);
});

test("get_argument_completions dispatches to the backend method", async () => {
  const calls = [];
  const handle = makeFakeHandle({
    getArgumentCompletions: async (name, prefix) => {
      calls.push([name, prefix]);
      return [{ value: "list", label: "list — aliases" }];
    },
  });
  const adapter = new HandleSessionAdapter(handle);
  const items = await adapter.send({ type: "get_argument_completions", name: "vault", prefix: "l" });
  assert.deepEqual(calls, [["vault", "l"]]);
  assert.deepEqual(items, [{ value: "list", label: "list — aliases" }]);
});

test("get_argument_completions without a backend method stays fail-loud", async () => {
  const handle = makeFakeHandle();
  const adapter = new HandleSessionAdapter(handle);
  await assert.rejects(
    () => adapter.send({ type: "get_argument_completions", name: "vault", prefix: "l" }),
    (error) => error?.name === "UnsupportedCapabilityError" && /get_argument_completions/.test(error.message),
  );
});

test("get_state carries the backend's thinking level; a backend without one states nothing", async () => {
  // The composer's reasoning display came from a hardcoded "off" here: every handle-hosted
  // session (pi spawn/attach) reported off, so switching sessions visibly reset a `max`
  // session's level while its agent still ran at max.
  const reporting = makeFakeHandle({ getThinkingLevel: () => "max" });
  const adapter = new HandleSessionAdapter(reporting);
  const withLevel = await adapter.send({ type: "get_state" });
  assert.equal(withLevel.thinkingLevel, "max", "the backend's live level is passed through");
  assert.equal(adapter.getThinkingLevel(), "max", "the session read's context.thinkingLevel reads it too");

  const silent = makeFakeHandle({});
  const silentAdapter = new HandleSessionAdapter(silent);
  const withoutLevel = await silentAdapter.send({ type: "get_state" });
  assert.equal("thinkingLevel" in withoutLevel, false, "unknown level leaves the field out (the page keeps the transcript's)");
  assert.equal(silentAdapter.getThinkingLevel(), undefined);
});

// ---- queue recovery for backend-owned sessions (2026-12-07) ----
// The recovery dialog lists the host-side sidecar (<session>.queue.json) and asks the
// session's command surface to resolve it. Handle sessions used to answer null here, so
// "re-queue" / "discard" / "continue" were silent no-ops (the dialog closed, nothing was
// enqueued, the same entries came back on the next mount).

async function makeRecoveryFixture(entries) {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { saveQueue } = await import("../queue-store.ts");
  const { cacheSessionPath } = await import("../session-reader.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-web-adapter-recovery-"));
  const file = join(dir, "session.jsonl");
  // resolveSessionPath only trusts a cached path while the file exists.
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "fixture" })}\n`, "utf8");
  if (entries.length > 0) saveQueue(file, entries);
  const id = `test:recovery-${Math.random().toString(36).slice(2, 8)}`;
  cacheSessionPath(id, file);
  return { id, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("resolve_recovery on a handle session re-queues the kept entry and clears the sidecar", async () => {
  const { createQueueEntry, loadQueueFile } = await import("../queue-store.ts");
  const entry = createQueueEntry("followUp", "finish the ansi task");
  const fixture = await makeRecoveryFixture([entry]);
  try {
    const followed = [];
    const handle = makeFakeHandle({ id: fixture.id, followUp: async (text) => { followed.push(text); } });
    const adapter = new HandleSessionAdapter(handle);
    const result = await adapter.send({ type: "resolve_recovery", keep: [entry.id], discard: [] });
    assert.equal(result.kept, 1);
    assert.equal(result.resolved, 1);
    assert.deepEqual(followed, ["finish the ansi task"]);
    assert.deepEqual(result.remaining, []);
    assert.deepEqual(loadQueueFile(fixture.file).entries, [], "the sidecar no longer lists a restored entry");
  } finally {
    fixture.cleanup();
  }
});

test("resolve_recovery discard on a handle session drops the entry without delivering it", async () => {
  const { createQueueEntry, loadQueueFile } = await import("../queue-store.ts");
  const entry = createQueueEntry("steer", "drop me");
  const fixture = await makeRecoveryFixture([entry]);
  try {
    const followed = [];
    const steered = [];
    const handle = makeFakeHandle({
      id: fixture.id,
      followUp: async (text) => { followed.push(text); },
      steer: async (text) => { steered.push(text); },
    });
    const adapter = new HandleSessionAdapter(handle);
    const result = await adapter.send({ type: "resolve_recovery", keep: [], discard: [entry.id] });
    assert.equal(result.resolved, 1);
    assert.deepEqual(followed, []);
    assert.deepEqual(steered, [], "discard must never reach the backend");
    assert.deepEqual(loadQueueFile(fixture.file).entries, []);
  } finally {
    fixture.cleanup();
  }
});

test("continue_queue on a handle session lifts the queue head and prompts it", async () => {
  const fixture = await makeRecoveryFixture([]);
  try {
    let queue = ["head job"];
    const prompted = [];
    const handle = makeFakeHandle({
      id: fixture.id,
      prompt: async (text) => { prompted.push(text); },
      queueManage: async (req) => {
        if (req.action === "list") return { steering: [], followUp: [...queue] };
        if (req.action === "remove") {
          const [removed] = queue.splice(req.index, 1);
          return { steering: [], followUp: [...queue], entry: { text: removed } };
        }
        return { steering: [], followUp: [...queue] };
      },
    });
    const adapter = new HandleSessionAdapter(handle);
    assert.deepEqual(await adapter.send({ type: "continue_queue" }), { started: true });
    assert.deepEqual(prompted, ["head job"]);
    assert.deepEqual(queue, [], "the head left the queue before the prompt");
  } finally {
    fixture.cleanup();
  }
});

test("export_queue on a handle session includes the pending sidecar recovery entries", async () => {
  const { createQueueEntry } = await import("../queue-store.ts");
  const entry = createQueueEntry("followUp", "still pending");
  const fixture = await makeRecoveryFixture([entry]);
  try {
    const handle = makeFakeHandle({
      id: fixture.id,
      queueExport: () => ({ live: [{ kind: "steer", text: "live one" }], recovery: [] }),
    });
    const adapter = new HandleSessionAdapter(handle);
    const exported = await adapter.send({ type: "export_queue" });
    assert.deepEqual(exported.live.map((e) => e.text), ["live one"]);
    assert.deepEqual(exported.recovery.map((e) => e.text), ["still pending"]);
  } finally {
    fixture.cleanup();
  }
});

test("stage_recovery on a handle session stages imported entries as pending recovery", async () => {
  const { loadQueueFile } = await import("../queue-store.ts");
  const fixture = await makeRecoveryFixture([]);
  try {
    const handle = makeFakeHandle({ id: fixture.id });
    const adapter = new HandleSessionAdapter(handle);
    const result = await adapter.send({
      type: "stage_recovery",
      entries: [{ kind: "followUp", text: "imported" }],
    });
    assert.equal(result.staged, 1);
    assert.deepEqual(result.pendingRecovery.map((e) => e.text), ["imported"]);
    assert.deepEqual(loadQueueFile(fixture.file).entries.map((e) => e.text), ["imported"]);
  } finally {
    fixture.cleanup();
  }
});

test("backend queue trash: remove lists it, purge clears it (targeted and full)", async () => {
  const calls = [];
  const h = {
    id: "bq-trash",
    source: "test",
    capabilities: { queueManage: true },
    getModel: () => undefined,
    subscribe: () => () => {},
    alive: () => true,
    isRunning: () => false,
    queueManage: async (req) => {
      calls.push(req);
      if (req.action === "remove") return { steering: [], followUp: [], entry: { text: "gone" } };
      return { steering: [], followUp: [] };
    },
  };
  const { HandleSessionAdapter } = await import("./handle-adapter.ts");
  const adapter = new HandleSessionAdapter(h);

  const removed = await adapter.send({ type: "remove_queue_item", kind: "followUp", index: 0 });
  assert.equal(removed.queueTrash.length, 1, "the panel's trash list gets the entry");
  const trashId = removed.removed.id;

  const state = await adapter.send({ type: "get_state" });
  assert.deepEqual(state.queueTrash?.map((t) => t.text), ["gone"], "a refresh keeps the trash list");

  const purged = await adapter.send({ type: "purge_trash", ids: [trashId] });
  assert.deepEqual(purged, { queueTrash: [] }, "targeted purge");

  await adapter.send({ type: "remove_queue_item", kind: "followUp", index: 0 });
  const cleared = await adapter.send({ type: "purge_trash" });
  assert.deepEqual(cleared, { queueTrash: [] }, "full purge");
});

// ---- streamingMessage (SSE reconnect snapshot source) -------------------------
// The snapshot used to be a single text block from top-level deltas, so a page
// reloaded while the agent was thinking lost the thinking block (it exists only in
// the live stream). The reducer below mirrors the client's block model.

test("streamingMessage: a reload mid-thinking keeps the thinking block (reducer fallback)", async () => {
  const handle = makeFakeHandle();
  const adapter = new HandleSessionAdapter(handle);
  adapter.onEvent(() => {});
  handle.emit({ type: "message_start", role: "assistant", message: { role: "assistant", content: [], model: "m1", provider: "p1" } });
  handle.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
  handle.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "先想" } });

  const snap = adapter.streamingMessage;
  assert.equal(snap?.role, "assistant");
  assert.deepEqual(snap.content[0], { type: "thinking", thinking: "先想" });

  handle.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "先想" }], model: "m1", provider: "p1" } });
  assert.equal(adapter.streamingMessage, undefined, "a closed turn leaves no snapshot");
});

test("streamingMessage: the handle's own in-flight segment wins over adapter observation", async () => {
  const live = {
    role: "assistant",
    content: [{ type: "thinking", thinking: "完整" }, { type: "text", text: "正" }],
    model: "m1",
    provider: "p1",
  };
  const withSegment = new HandleSessionAdapter(makeFakeHandle({ getStreamingMessage: () => live }));
  assert.deepEqual(withSegment.streamingMessage, live, "a fresh adapter (post-reload) still gets the whole segment");

  const bare = makeFakeHandle({ getStreamingMessage: () => undefined });
  const fallback = new HandleSessionAdapter(bare);
  bare.emit({ type: "message_start", role: "assistant", message: { role: "assistant", content: [], model: "m1", provider: "p1" } });
  bare.emit({ type: "message_update", delta: "hi", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" } });
  assert.equal(fallback.streamingMessage?.content?.[0]?.text, "hi", "no handle segment → the reducer rebuild answers");
});

// ---- run state after a reattach (2026-12-10 report) --------------------------
// A reattached handle starts with no event-derived run state: the wrapper journal
// (4 MB ring) may have evicted agent_start, and a silent tool emits nothing at all.
// The transcript's newest message (an assistant toolUse without a result) is the
// durable "still running" signal; without it a 45-minute silent CI wait read as idle.

test("get_state: an outstanding tool call in the transcript keeps a fresh handle busy", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pi-handle-run-in-flight-"));
  const file = join(dir, "session.jsonl");
  await writeFile(file, [
    JSON.stringify({ type: "message", timestamp: "2026-12-09T23:30:00.000Z", message: { role: "user", content: "go" } }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-09T23:48:30.000Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        timestamp: Date.now() - 1_000,
        content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "sleep 1800" } }],
      },
    }),
  ].join("\n") + "\n");
  try {
    const handle = makeFakeHandle();
    const adapter = new HandleSessionAdapter(handle, file);
    const state = await adapter.send({ type: "get_state" });
    assert.equal(state.isRunning, true, "a tool in flight is an active run even with no events seen");
    assert.deepEqual(state.runningTools?.map((t) => t.name), ["bash"]);
    // The finish line is authoritative: once the result is on disk the handle is idle again.
    await writeFile(file, [
      JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "call_1", name: "bash" }] } }),
      JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "call_1", content: [{ type: "text", text: "ok" }] } }),
    ].join("\n") + "\n");
    const { setHandleRunIntent } = await import("./handle-store.ts");
    setHandleRunIntent(handle, false);
    const settled = await adapter.send({ type: "get_state" });
    assert.equal(settled.isRunning, false);
    assert.deepEqual(settled.runningTools, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("get_state: a dangling call from a previous process generation is not a live run", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pi-handle-stale-run-"));
  const file = join(dir, "session.jsonl");
  const previousStarterDir = process.env.PI_AGENT_STARTER_DIR;
  process.env.PI_AGENT_STARTER_DIR = join(dir, "starter");
  const nativeId = "11111111-2222-3333-4444-555555555555";
  try {
    // The call is recent enough for the age window, but the wrapper hosting this session
    // was spawned after it — a resumed agent never re-runs a past tool call.
    await writeFile(file, JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        timestamp: Date.now() - 30 * 60_000,
        content: [{ type: "toolCall", id: "call_old", name: "bash" }],
      },
    }) + "\n");
    const { writeEntry } = await import("../agent-starter/registry.ts");
    writeEntry({
      sessionId: nativeId,
      agentKey: "pi",
      key: `pi-${nativeId}`,
      socket: join(dir, "sock"),
      ready: join(dir, "ready"),
      log: join(dir, "log"),
      runner: "plain",
      createdAt: Date.now() - 60_000,
    });
    const handle = makeFakeHandle({ id: `pi:${nativeId}` });
    const adapter = new HandleSessionAdapter(handle, file);
    const state = await adapter.send({ type: "get_state" });
    assert.equal(state.isRunning, false, "the old process's dangling call is not evidence of a live run");
    assert.deepEqual(state.runningTools, []);
  } finally {
    if (previousStarterDir === undefined) delete process.env.PI_AGENT_STARTER_DIR;
    else process.env.PI_AGENT_STARTER_DIR = previousStarterDir;
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- reverse judgment: a crashed/stopped run must not read as running ---------
// The transcript can keep a dangling tool call after a Stop or a killed tool (no
// result is ever written). A terminal run event — live or replayed by the handle —
// must beat that leftover, and a dead handle can never be running.

test("get_state: a terminal agent_end after a dangling tool call means idle, not running", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pi-handle-stopped-run-"));
  const file = join(dir, "session.jsonl");
  try {
    await writeFile(file, JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        timestamp: Date.now() - 60_000,
        content: [{ type: "toolCall", id: "call_stopped", name: "bash" }],
      },
    }) + "\n");
    const handle = makeFakeHandle();
    const adapter = new HandleSessionAdapter(handle, file);
    // The adapter sees the run end (Stop / crash notification) after the dangling call.
    handle.emit({ type: "agent_end" });
    const state = await adapter.send({ type: "get_state" });
    assert.equal(state.isRunning, false);
    assert.deepEqual(state.runningTools, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("get_state: a dead handle never reports running, whatever the transcript ends with", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pi-handle-dead-run-"));
  const file = join(dir, "session.jsonl");
  try {
    await writeFile(file, JSON.stringify({
      type: "message",
      message: { role: "assistant", stopReason: "toolUse", timestamp: Date.now() - 60_000, content: [{ type: "toolCall", id: "c", name: "bash" }] },
    }) + "\n");
    const handle = makeFakeHandle({ alive: () => false });
    const adapter = new HandleSessionAdapter(handle, file);
    const state = await adapter.send({ type: "get_state" });
    assert.equal(state.isRunning, false);
    assert.deepEqual(state.runningTools, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("get_state: a tracked tool plus the same transcript call still reports running (no gating on trackedTools)", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pi-handle-tracked-and-transcript-"));
  const file = join(dir, "session.jsonl");
  try {
    const startedAt = Date.now() - 60_000;
    await writeFile(file, JSON.stringify({
      type: "message",
      message: { role: "assistant", stopReason: "toolUse", timestamp: startedAt, content: [{ type: "toolCall", id: "call_9", name: "bash" }] },
    }) + "\n");
    const handle = makeFakeHandle(); // isRunning() === false: a reattach lost the handle flag
    const adapter = new HandleSessionAdapter(handle, file);
    adapter.onEvent(() => {});
    handle.emit({ type: "tool_execution_start", toolCallId: "call_9", toolName: "bash" });
    const state = await adapter.send({ type: "get_state" });
    assert.equal(state.isRunning, true, "the transcript still proves the run is alive");
    assert.deepEqual(state.runningTools?.map((t) => t.name), ["bash"], "deduped by tool call id");
    const { setHandleRunIntent } = await import("./handle-store.ts");
    setHandleRunIntent(handle, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("get_state reports the handle's compaction state and stays running while compacting", async () => {
  let compacting = true;
  const handle = makeFakeHandle({ isCompacting: () => compacting });
  const adapter = new HandleSessionAdapter(handle);
  let state = await adapter.send({ type: "get_state" });
  assert.equal(state.isCompacting, true);
  assert.equal(state.isRunning, true, "compaction keeps the adapter busy");
  assert.equal(adapter.isRunning(), true);

  compacting = false;
  state = await adapter.send({ type: "get_state" });
  assert.equal(state.isCompacting, false);
  assert.equal(state.isRunning, false);
  assert.equal(adapter.isRunning(), false);
});

test("abort returns the prompts the handle took back for the composer", async () => {
  const recalled = {
    steering: ["first"],
    followUp: ["second"],
    images: [{ data: "aGk=", mimeType: "image/png" }],
  };
  const handle = makeFakeHandle({ abort: async () => recalled });
  const adapter = new HandleSessionAdapter(handle);
  assert.deepEqual(await adapter.send({ type: "abort" }), recalled);
});
