/**
 * aiti-acp-agent — replay/history completeness unit tests.
 *
 * Thinking only arrives through the live stream; the session/load replay window
 * used to drop agent_thought_chunk, so every reopen (or a restart attach) erased
 * all thinking blocks from the transcript. These tests pin:
 *   1. replay thoughts land as their own bubble, before the text bubble;
 *   2. source-index thinking is restored on seed (full history wins over a short replay);
 *   3. a doubled agent prefix never reaches the ACP host (session/load rejects it,
 *      and the rejected reopen leaves an orphaned CLI behind).
 *
 * Run: node --experimental-strip-types --test extensions/aiti-acp-agent/replay-history.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { AcpHandle } = await import("./index.ts");

/** A handle with no spawned process (private state injected directly; test-only). */
function makeHandle() {
  const h = new AcpHandle("codebuddy", "/bin/true", [], "codebuddy");
  h.aliveFlag = true;
  h.id = "codebuddy:test-session";
  h.applyTrustMode = async () => {};
  return h;
}

const notify = (h, update) => h.onLine(JSON.stringify({
  jsonrpc: "2.0", method: "session/update", params: { sessionId: "test-session", update },
}));

test("回放窗口的 thinking 落成正文之前的独立气泡", () => {
  const h = makeHandle();
  h.loading = true;
  notify(h, { sessionUpdate: "agent_thought_chunk", content: { text: "先看看" } });
  notify(h, { sessionUpdate: "agent_thought_chunk", content: { text: "再想想" } });
  notify(h, { sessionUpdate: "agent_message_chunk", content: { text: "答复正文" } });
  h.flushReplayAssistant();

  assert.equal(h.liveHistory.length, 2);
  assert.deepEqual(h.liveHistory[0].content, [{ type: "thinking", thinking: "先看看再想想" }]);
  assert.deepEqual(h.liveHistory[1].content, [{ type: "text", text: "答复正文" }]);
  assert.equal(h.replayThinking, "", "回放累积只在 flush 时消费");
});

test("源索引的 thinking 回放成正文之前的独立思考气泡", () => {
  const h = makeHandle();
  h.seedHistory([
    { role: "user", text: "问题" },
    { role: "assistant", text: "答案", thinking: "推理过程", model: "m", provider: "p" },
  ]);

  assert.deepEqual(h.liveHistory.map((m) => m.role), ["user", "assistant", "assistant"]);
  assert.deepEqual(h.liveHistory[1].content, [{ type: "thinking", thinking: "推理过程" }]);
  assert.deepEqual(h.liveHistory[2].content, [{ type: "text", text: "答案" }]);
  assert.equal(h.liveHistory[2].model, "m", "thinking 气泡不吞模型戳");
});

test("重复 agent 前缀的 sessionId 归一为裸 native id（getter + session/load）", async () => {
  const h = makeHandle();
  h.id = "qodercn:qodercn:abc";
  assert.equal(h.sessionId, "abc");
  h.id = "qodercn:abc";
  assert.equal(h.sessionId, "abc");

  const calls = [];
  h.rpc = async (method, params) => { calls.push({ method, params }); return {}; };
  await h.loadSession("qodercn:qodercn:abc", "/tmp");
  const load = calls.find((c) => c.method === "session/load");
  assert.equal(load?.params?.sessionId, "abc", "the ACP host only knows the bare native id");
});
