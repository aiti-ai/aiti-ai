/**
 * aiti-qoder-agent — ACP 流式组装单测（text / thinking 双气泡线 + 工具卡直出）。
 *
 * 钉死 ACP session/update → pi message_update 映射（2026-11-13 ACP 重写）：
 *   1. 首个 chunk 前有 message_start 空骨架（宿主 reducer 按 contentIndex 建块的前提）；
 *   2. agent_thought_chunk / agent_message_chunk → thinking/text 两条独立气泡线
 *      （thinking_start/delta/end + text_*，contentIndex 各自连续）；
 *   3. tool_call → 原生 assistant toolCall 卡（_meta.qoder.toolName 优先于 title），
 *      tool_call_update(completed/failed) → toolResult（rawOutput / content[].text 回退）；
 *   4. 回合收口（session/prompt 响应）→ 气泡 flush 落 message_end + agent_settled；
 *   5. 容错：孤儿 chunk 就地开块；工具空输出占位文案；失败工具带 isError。
 *
 * Run: node --experimental-strip-types --test pi-web-ext/aiti-qoder-agent/qoder-stream.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 状态写盘隔离（session/new 换绑会 rename 模型状态文件）：不隔离就刷真实 ~/.pi/agent/ext-agents。
const sandbox = mkdtempSync(join(tmpdir(), "qoder-stream-"));
process.env.EXT_MODEL_STATE_DIR = join(sandbox, "ext-agents");
process.env.PI_MODELS_CONFIG_PATH = join(sandbox, "models.json");

const { QoderHandle } = await import("./index.ts");
const { makeReadyHandle, flush } = await import("./qoder-acp-stub.mjs");

test.after(() => { rmSync(sandbox, { recursive: true, force: true }); });

const ame = (events) => events.filter((e) => e.type === "message_update").map((e) => e.assistantMessageEvent);

test("首个 chunk 前有 message_start 空骨架", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle);
  stub.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你好" } });
  await flush();
  const start = events.find((e) => e.type === "message_start");
  assert.equal(start?.role, "assistant");
  assert.deepEqual(start?.message?.content, []);
  assert.equal(start?.message?.role, "assistant");
  await h.dispose();
});

test("thinking + text 双线：各自 contentIndex，互不占位", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle);
  stub.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先想" } });
  stub.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "一想" } });
  stub.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正文" } });
  stub.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "续写" } });
  await flush();
  const seq = ame(events).map((e) => e.type);
  assert.deepEqual(seq, ["thinking_start", "thinking_delta", "thinking_delta", "text_start", "text_delta", "text_delta"]);
  const thinkingIdx = ame(events).find((e) => e.type === "thinking_delta")?.contentIndex;
  const textIdx = ame(events).find((e) => e.type === "text_delta")?.contentIndex;
  assert.notEqual(thinkingIdx, textIdx, "thinking 与 text 线 contentIndex 必须不同");
  await h.dispose();
});

test("孤儿 chunk（无 thinking_start 先行）就地开块不丢正文", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle);
  stub.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "直接正文" } });
  await flush();
  const deltas = ame(events).filter((e) => e.type === "text_delta");
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].delta, "直接正文");
  await h.dispose();
});

test("tool_call → assistant toolCall 卡（_meta.qoder.toolName 优先）；completed 更新 → toolResult", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle);
  stub.notify({
    sessionUpdate: "tool_call",
    toolCallId: "call_1",
    status: "pending",
    title: "Edit file",
    kind: "edit",
    rawInput: { command: "sleep 2" },
    _meta: { qoder: { toolName: "Bash" } },
  });
  await flush();
  const card = events.filter((e) => e.type === "message_end").map((e) => e.message)
    .find((m) => m?.content?.[0]?.type === "toolCall");
  assert.equal(card?.content?.[0]?.toolName, "Bash", "真实工具名来自 _meta.qoder.toolName");
  assert.equal(card?.content?.[0]?.toolCallId, "call_1");
  assert.deepEqual(card?.content?.[0]?.input, { command: "sleep 2" });

  // pi-native tool events feed the host run-activity tracker (sidebar run summary)
  // and the page's running-tools phase.
  const started = events.find((e) => e.type === "tool_execution_start");
  assert.equal(started?.toolCallId, "call_1");
  assert.equal(started?.toolName, "Bash");
  assert.deepEqual(started?.args, { command: "sleep 2" });

  stub.notify({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "done" } }],
    rawOutput: "done-raw",
  });
  await flush();
  const result = events.filter((e) => e.type === "message_end").map((e) => e.message)
    .find((m) => m?.role === "toolResult");
  assert.equal(result?.toolName, "Bash");
  assert.equal(result?.content?.[0]?.text, "done", "content[].text 优先于 rawOutput");
  const ended = events.find((e) => e.type === "tool_execution_end");
  assert.equal(ended?.toolCallId, "call_1");
  assert.equal(ended?.toolName, "Bash");
  await h.dispose();
});

test("prompt echoes the user message as a live message_end（run-activity input 来源）", async () => {
  const { h, events } = await makeReadyHandle(QoderHandle);
  await h.prompt("run sleep 60");
  const user = events.filter((e) => e.type === "message_end").map((e) => e.message)
    .find((m) => m?.role === "user");
  assert.equal(user?.content, "run sleep 60");
  assert.equal(typeof user?.timestamp, "number");
  await h.dispose();
});

test("edit call keeps the ACP diff block and attaches a patch the host can draw", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle);
  stub.notify({
    sessionUpdate: "tool_call",
    toolCallId: "call_edit_1",
    status: "pending",
    title: "Edit D:/work/A.java",
    kind: "edit",
    rawInput: { file_path: "D:/work/A.java" },
    content: [{ type: "diff", path: "D:/work/A.java", oldText: "int a = 1;", newText: "int a = 2;" }],
    _meta: { qoder: { toolName: "Edit" } },
  });
  await flush();
  const card = events.filter((e) => e.type === "message_end").map((e) => e.message)
    .find((m) => m?.content?.[0]?.type === "toolCall");
  assert.deepEqual(card?.content?.[0]?.input?.edits, [{ oldText: "int a = 1;", newText: "int a = 2;" }]);

  stub.notify({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_edit_1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "Successfully modified file: D:/work/A.java (1 replacements)." } }],
  });
  await flush();
  const result = events.filter((e) => e.type === "message_end").map((e) => e.message)
    .find((m) => m?.role === "toolResult");
  assert.equal(result?.toolCallId, "call_edit_1");
  assert.equal(result?.content?.[0]?.text, "Successfully modified file: D:/work/A.java (1 replacements).");
  assert.match(result?.details?.patch ?? "", /^--- D:\/work\/A\.java$/m);
  assert.match(result?.details?.patch ?? "", /^-int a = 1;$/m);
  assert.match(result?.details?.patch ?? "", /^\+int a = 2;$/m);
  await h.dispose();
});

test("edit args with old_string/new_string still produce a patch without a diff block", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle);
  stub.notify({
    sessionUpdate: "tool_call",
    toolCallId: "call_edit_2",
    status: "in_progress",
    title: "Edit B.java",
    rawInput: { file_path: "B.java", old_string: "before", new_string: "after" },
    _meta: { qoder: { toolName: "Edit" } },
  });
  await flush();
  const card = events.filter((e) => e.type === "message_end").map((e) => e.message)
    .find((m) => m?.content?.[0]?.type === "toolCall");
  assert.deepEqual(card?.content?.[0]?.input?.edits, [{ oldText: "before", newText: "after" }]);

  stub.notify({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_edit_2",
    status: "completed",
    content: [{ type: "diff", path: "B.java", oldText: "before", newText: "after" }],
    rawOutput: "ok",
  });
  await flush();
  const result = events.filter((e) => e.type === "message_end").map((e) => e.message)
    .find((m) => m?.role === "toolResult");
  assert.match(result?.details?.patch ?? "", /^\+after$/m);
  assert.equal(result?.content?.[0]?.text, "ok", "a diff block does not replace the result text");
  await h.dispose();
});

test("回放单帧 completed tool_call：卡 + 结果两条都落 liveHistory（不留匿名结果）", async () => {
  const sid = "sid-replay-1";
  const { h, stub } = await makeReadyHandle(QoderHandle, { sessionId: sid, stubOpts: { sessionId: sid } });
  // session/load 已完成（makeReadyHandle 走 load 路径），再注入一条 completed tool_call 模拟回放尾巴
  stub.notify({
    sessionUpdate: "tool_call",
    toolCallId: "call_r",
    status: "completed",
    title: "echo",
    rawInput: {},
    content: [{ type: "content", content: { type: "text", text: "out" } }],
  });
  await flush();
  const history = h.getMessages();
  const card = history.find((m) => m?.content?.[0]?.type === "toolCall" && m.content[0].toolCallId === "call_r");
  const result = history.find((m) => m?.role === "toolResult" && m.toolCallId === "call_r");
  assert.ok(card, "回放单帧也要出调用卡");
  assert.ok(result, "结果行配对");
  await h.dispose();
});

test("回合收口：气泡 flush 落 message_end + agent_settled（stopReason 正常无 error）", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle, { stubOpts: { autoAnswerPrompt: false } });
  // 需要真实 prompt（挂起桩）：sessionReady 已就绪，直接发
  const p = h.prompt("hi");
  await flush();
  stub.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考段" } });
  stub.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正文段" } });
  stub.answerPrompt({ stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } });
  await p;
  await flush();
  const ends = events.filter((e) => e.type === "message_end").map((e) => e.message);
  const think = ends.find((m) => m?.content?.[0]?.type === "thinking");
  const text = ends.find((m) => m?.content?.[0]?.type === "text" && m.role === "assistant");
  assert.equal(think?.content?.[0]?.thinking, "思考段", "thinking 气泡随收口落盘");
  assert.equal(text?.content?.[0]?.text, "正文段", "text 气泡随收口落盘");
  const settled = events.find((e) => e.type === "agent_settled");
  assert.ok(settled);
  assert.equal(settled.stopReason, undefined, "end_turn 不带 stopReason/error");
  assert.equal(h.getUsageTotals().inputTokens, 3, "usage 累加");
  await h.dispose();
});

test("tool_call closes the reasoning segment first: thinking lands before the card, the next segment reopens a bubble", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle, { stubOpts: { autoAnswerPrompt: false } });
  const p = h.prompt("hi");
  await flush();
  stub.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先想" } });
  stub.notify({ sessionUpdate: "tool_call", toolCallId: "call_1", status: "pending", title: "Bash", rawInput: { command: "ls" } });
  stub.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", rawOutput: "a" });
  stub.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "再想" } });
  stub.notify({ sessionUpdate: "tool_call", toolCallId: "call_2", status: "pending", title: "Bash", rawInput: { command: "pwd" } });
  stub.answerPrompt({ stopReason: "end_turn" });
  await p;
  await flush();

  const history = h.getMessages();
  const shape = history.map((m) => {
    if (m.role === "user") return "user";
    if (m.role === "toolResult") return "result";
    return m.content?.[0]?.type === "thinking" ? `thinking:${m.content[0].thinking}` : "card";
  });
  assert.deepEqual(shape, [
    "user", "thinking:先想", "card", "result", "thinking:再想", "card",
  ], "思考段必须落在它回答的工具卡之前");

  // The card's message_end closes the host's streaming bubble; the next chunk must
  // announce a new message_start so the second reasoning segment renders live.
  assert.equal(events.filter((e) => e.type === "message_start").length, 2, "每段思考各开一次气泡");
  const second = ame(events).filter((e) => e.type === "thinking_start")[1];
  assert.equal(second?.contentIndex, 0, "新消息的块序号从 0 重新开始");
  await h.dispose();
});

test("迟到 chunk 不复活已收口回合（session/prompt 超时失步兜底）", async () => {
  const { h, stub } = await makeReadyHandle(QoderHandle, { stubOpts: { autoAnswerPrompt: false } });
  const p = h.prompt("hi");
  await flush();
  stub.answerPrompt({ stopReason: "end_turn" });
  await p;
  await flush();
  assert.equal(h.isRunning(), false);
  // 回合已收口后 CLI 仍可能继续推送 chunk（例如请求帧已过期丢弃）；不得置回运行中
  stub.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "迟到帧" } });
  await flush();
  assert.equal(h.isRunning(), false, "迟到 chunk 不得让已收口回合永远「运行中」");
  await h.dispose();
});

test("multi-end access: a peer-initiated turn is adopted, then closed by the peer's response", async () => {
  // One wrapper can be attached by several pi-web ends at once (stdout is broadcast
  // to every client): a session/prompt sent by another end arrives here via the
  // peerStdin broadcast, and its response comes back as an unknown-id frame.
  // Adoption keeps this end's running state / streaming render aligned with the
  // real turn (previously this end always showed idle).
  const { h, events, stub } = await makeReadyHandle(QoderHandle);
  assert.equal(h.isRunning(), false);

  stub.peerPrompt({ sessionId: stub.sid, prompt: [{ type: "text", text: "来自另一端" }] });
  await flush();
  assert.equal(h.isRunning(), true, "peer prompt → adopted as running");
  assert.equal(events.some((e) => e.type === "agent_start"), true, "agent_start broadcast (no resumed: a real run)");

  // The peer's response arrives under an id this end never sent (stdout broadcast)
  stub.writeFrame({ jsonrpc: "2.0", id: 424242, result: { stopReason: "end_turn" } });
  await flush();
  assert.equal(h.isRunning(), false, "peer response closes the adopted turn");
  assert.equal(events.some((e) => e.type === "agent_settled"), true, "agent_settled closes the turn (UI resets)");

  // The peer turn's user bubble landed in this end's history (multi-end history consistency)
  assert.equal(h.getLiveHistory().some((m) => m?.role === "user"), true);
  await h.dispose();
});

test("failed 工具更新 → toolResult 带 isError + 空输出占位文案", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle);
  stub.notify({ sessionUpdate: "tool_call", toolCallId: "call_x", status: "pending", title: "Bash", rawInput: {} });
  stub.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_x", status: "failed" });
  await flush();
  const result = events.filter((e) => e.type === "message_end").map((e) => e.message)
    .find((m) => m?.role === "toolResult");
  assert.equal(result?.isError, true);
  assert.ok(result?.content?.[0]?.text, "空输出有占位文案");
  await h.dispose();
});

test("getStreamingMessage: 在途 thinking 可被宿主重连快照取到；收口落盘后清空", async () => {
  const { h, stub } = await makeReadyHandle(QoderHandle, { stubOpts: { autoAnswerPrompt: false } });
  const p = h.prompt("hi");
  await flush();
  // F5 mid-thinking: the host snapshot must carry the block that only exists live
  stub.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先想" } });
  await flush();
  const thinkingOnly = h.getStreamingMessage();
  assert.equal(thinkingOnly?.role, "assistant");
  assert.deepEqual(thinkingOnly?.content, [{ type: "thinking", thinking: "先想" }]);

  stub.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正文" } });
  await flush();
  assert.deepEqual(
    h.getStreamingMessage()?.content.map((b) => b.type),
    ["thinking", "text"],
    "按 contentIndex 排序，思考在前",
  );

  stub.answerPrompt({ stopReason: "end_turn" });
  await p;
  await flush();
  assert.equal(h.getStreamingMessage(), undefined, "收口后段已落 message_end，不再有在途快照");
  await h.dispose();
});

test("session/prompt answered Session not found: reloads the session and retries the prompt", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle, { sessionId: "sid-stub-1", stubOpts: { promptRejectTimes: 1 } });
  await h.prompt("hello-after-restart");
  await flush();
  // The parked prompt was rejected by the CLI (session still loading); the handle
  // re-issued session/load (replay discarded) and resent the prompt successfully.
  const loads = stub.sent.filter((m) => m.method === "session/load");
  const prompts = stub.sent.filter((m) => m.method === "session/prompt");
  assert.equal(loads.length, 2, "bootstrap load + one recovery load");
  assert.equal(prompts.length, 2, "rejected prompt + retried prompt");
  assert.ok(events.some((e) => e.type === "agent_settled" && !e.error), "the retried turn settles cleanly");
  await h.dispose();
});

test("recovery session/load replay is discarded (no duplicated history)", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle, { stubOpts: { promptRejectTimes: 1 } });
  const before = h.getMessages().length;
  const p = h.prompt("hello");
  await flush();
  // The recovery load's replay arrives before its response: nothing may enter liveHistory.
  stub.notify({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed user" } });
  stub.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed answer" } });
  await p;
  await flush();
  const injected = h.getMessages().filter((m) => JSON.stringify(m).includes("replayed"));
  assert.equal(injected.length, 0, "recovery replay must not duplicate transcript entries");
  assert.ok(h.getMessages().length >= before + 1);
  await h.dispose();
});
