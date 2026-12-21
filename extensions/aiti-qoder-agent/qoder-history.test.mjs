/**
 * aiti-qoder-agent — 冷恢复历史回放（seedHistory：IndexedMessage[] → liveHistory pi 形状）。
 *
 * 钉死行为（2026-09-21 回归：接管既有会话时工具调用退化为 🛠 {json} 纯文本行，
 * 丢了宿主原生工具卡片）：
 *   1. 结构化工具行（claude-like adapter 的 tool）→ assistant toolCall + toolResult
 *      两条，按 callID 配对；isError 透传；
 *   2. callID 缺席 → 合成稳定 id，结果仍与调用配对；
 *   3. 无 tool 的行（正文/老索引/混排）→ 原样文本，user 行保持字符串 content。
 *
 * Run: node --experimental-strip-types --test pi-web-ext/aiti-qoder-agent/qoder-history.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

// 状态写盘隔离（seedHistory 本身不写盘，构造 handle 走的初始化会）：不隔离就刷真实
// ~/.pi/agent/ext-agents 的 last-used 模型。
const sandbox = mkdtempSync(join(tmpdir(), "qoder-history-"));
process.env.EXT_MODEL_STATE_DIR = join(sandbox, "ext-agents");
process.env.PI_MODELS_CONFIG_PATH = join(sandbox, "models.json");

const { QoderHandle } = await import("./index.ts");

test.after(() => { rmSync(sandbox, { recursive: true, force: true }); });

function makeHandle() {
  // dispose() kills and waits for "exit" (1s SIGKILL fallback): the fake child must
  // emit it, or every test burns the full grace period.
  const exitListeners = [];
  let killed = false;
  const child = {
    stdout: new PassThrough(),
    stderr: { on() {} },
    once(ev, cb) {
      if (ev !== "exit") return;
      if (killed) queueMicrotask(cb);
      else exitListeners.push(cb);
    },
    stdin: { write: () => true, writable: true, on() {} },
    kill() { killed = true; for (const cb of exitListeners.splice(0)) queueMicrotask(cb); },
    exitCode: null,
  };
  return new QoderHandle("qodercn:new-history", child, null, "/tmp", "cn");
}

const rows = (seed, fallbackModel) => {
  const h = makeHandle();
  h.seedHistory(seed, fallbackModel);
  return h.getMessages();
};

test("结构化工具行回放成原生 toolCall + toolResult（按 callID 配对）", () => {
  const out = rows([
    { role: "user", text: "pi 有 hook 吗" },
    {
      role: "assistant",
      text: '🛠 Bash {"command":"ls"}',
      toolName: "Bash",
      tool: { callID: "call_1", name: "Bash", input: { command: "ls" }, output: "CHANGELOG.md\ndist" },
    },
  ]);
  assert.equal(out.length, 3, "user + 调用 + 结果");
  assert.deepEqual(out[1], {
    role: "assistant",
    content: [{ type: "toolCall", toolCallId: "call_1", toolName: "Bash", input: { command: "ls" } }],
    model: "",
    provider: "aiti-qoder-agent",
  }, "宿主 normalizeHandleMessages 认的原生形状（🛠 文本行不再露出）");
  assert.equal(out[2].role, "toolResult");
  assert.equal(out[2].toolCallId, "call_1");
  assert.deepEqual(out[2].content, [{ type: "text", text: "CHANGELOG.md\ndist" }]);
  assert.equal(out[2].isError, undefined);
});

test("isError 与结果缺席：错误标记透传，无结果只出调用卡", () => {
  const out = rows([
    { role: "assistant", text: "🛠 Read /x", tool: { callID: "c1", name: "Read", input: { path: "/x" }, output: "boom", isError: true } },
    { role: "assistant", text: "🛠 Read /y", tool: { callID: "c2", name: "Read", input: { path: "/y" } } },
  ]);
  assert.equal(out[1].isError, true);
  assert.equal(out.length, 3, "c2 无结果 → 不凭空造 toolResult");
  assert.equal(out[2].content[0].toolCallId, "c2");
});

test("callID 缺席时合成 id，调用与结果仍配对", () => {
  const out = rows([
    { role: "assistant", text: "🛠 Bash ls", tool: { name: "Bash", input: { command: "ls" }, output: "ok" } },
    { role: "assistant", text: "🛠 Bash pwd", tool: { name: "Bash", input: { command: "pwd" }, output: "/tmp" } },
  ]);
  const ids = [out[0], out[2]].map((m) => m.content[0].toolCallId);
  assert.deepEqual(ids, ["qoder-tool-1", "qoder-tool-2"]);
  assert.equal(out[1].toolCallId, ids[0]);
  assert.equal(out[3].toolCallId, ids[1]);
});

test("无结构化信息仍走 🛠 文本兜底；user 行保持字符串 content", () => {
  const out = rows([
    { role: "user", text: "继续" },
    { role: "assistant", text: "🛠 Bash {\"command\":\"ls\"}" },
    { role: "assistant", text: "   " },
    { role: "assistant", text: "正文", tool: { name: "" } },
    { role: "assistant", text: "混排", model: "Qwen3.8-Flash", provider: "qoder" },
  ]);
  assert.deepEqual(out.map((m) => m.role), ["user", "assistant", "assistant", "assistant"]);
  assert.equal(out[0].content, "继续");
  assert.equal(out[1].content[0].type, "text", "结构化缺席 → 保留兜底文本行（交棒上下文不丢内容）");
  assert.equal(out[1].provider, "aiti-qoder-agent", "provider 缺省补扩展名（消息徽标依赖）");
  assert.equal(out[2].content[0].text, "正文", "tool 无名视为无效结构化 → 退回文本");
  assert.equal(out[3].content[0].text, "混排");
  assert.deepEqual({ model: out[3].model, provider: out[3].provider }, { model: "Qwen3.8-Flash", provider: "qoder" });
});

test("replay rows without a model fall back to the native transcript's model (badge shows the model name, not the provider id)", () => {
  // The session store keeps only a session-level meta.model — per-row assistant rows
  // carry no model; without the fallback getModelDisplayName degrades to the provider
  // name ("aiti-qoder-agent").
  const out = rows([
    { role: "user", text: "continue" },
    { role: "assistant", text: "body" },
    { role: "assistant", text: "carries its own model", model: "QFmodel" },
  ], "dfmodel");
  assert.equal(out[1].model, "dfmodel");
  assert.equal(out[1].provider, "aiti-qoder-agent", "provider default behavior unchanged");
  assert.equal(out[2].model, "QFmodel", "in-row model wins over the fallback");
});

test("图片行回放：内联 data URL 出 base64 块，远程 URL 出 url 块，纯图行不丢", () => {
  const signed = "https://qoder-cn-vl-private.example.test/cloud/x/y_1.png?Expires=1792385140&Signature=a%2Fb";
  const out = rows([
    { role: "user", text: "这个按钮错位了", images: [{ mime: "image/png", dataUrl: "data:image/png;base64,QUJD" }] },
    { role: "user", text: "", images: [{ mime: "image/png", dataUrl: signed }] },
    { role: "assistant", text: "看到了" },
  ]);
  assert.deepEqual(out[0], {
    role: "user",
    content: [
      { type: "text", text: "这个按钮错位了" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
    ],
  });
  assert.deepEqual(out[1], {
    role: "user",
    content: [{ type: "image", source: { type: "url", media_type: "image/png", url: signed } }],
  }, "空文本 + 图的行仍回放（否则整条用户消息消失）");
  assert.equal(out[2].content[0].text, "看到了");
});

test("图片行没有可渲染来源时不产出空块（坏索引直接跳过）", () => {
  const out = rows([
    { role: "user", text: "", images: [{ mime: "image/png" }, { dataUrl: "" }, null, "junk"] },
    { role: "user", text: "只有文字" },
  ]);
  assert.equal(out.length, 1, "无文字且无可用图的行走不进回放");
  assert.equal(out[0].content, "只有文字");
});

test("session/load 的有界回放被更长的源索引替换（不丢早期提问）", () => {
  // The CLI replays only the last ~78 updates (observed mid-turn start), so a
  // non-empty replay must not win over the complete source index.
  const h = makeHandle();
  h.getLiveHistory().push({ role: "user", content: "replayed tail" });
  h.sourceHistory = [
    { role: "user", text: "第一个提问" },
    { role: "assistant", text: "第一次回答" },
    { role: "user", text: "最后一个提问" },
    { role: "assistant", text: "最后一次回答" },
  ];
  h.mergeSourceHistory("test-native-sid");
  const out = h.getMessages();
  assert.equal(out.length, 4, "完整源索引胜出");
  assert.equal(out[0].content, "第一个提问");
  assert.equal(h.sourceHistory, null, "源索引只用一次");
});

test("源索引更短时保留 CLI 回放", () => {
  const h = makeHandle();
  h.getLiveHistory().push(
    { role: "assistant", content: [{ type: "text", text: "r1" }] },
    { role: "assistant", content: [{ type: "text", text: "r2" }] },
  );
  h.sourceHistory = [{ role: "user", text: "只有一行" }];
  h.mergeSourceHistory();
  const out = h.getMessages();
  assert.equal(out.length, 2);
  assert.equal(out[0].content[0].text, "r1");
});

test("回放为空时用源索引 (seed) 填充", () => {
  const h = makeHandle();
  h.sourceHistory = [{ role: "user", text: "hi" }];
  h.mergeSourceHistory();
  assert.equal(h.getMessages().length, 1);
  assert.equal(h.getMessages()[0].content, "hi");
});

test("session/load 回放的 thinking 落成独立气泡，且排在正文之前", () => {
  // Thinking only arrives through the live stream; the replay path used to drop
  // agent_thought_chunk, so every reopen erased the transcript's thinking blocks.
  const h = makeHandle();
  h.loading = true;
  h.onSessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "先看看" } });
  h.onSessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "再想想" } });
  h.onSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "答复正文" } });
  h.flushReplayAssistant();
  const out = h.getMessages();
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].content, [{ type: "thinking", thinking: "先看看再想想" }]);
  assert.deepEqual(out[1].content, [{ type: "text", text: "答复正文" }]);
  assert.equal(h.replayThinking, "", "回放累积只在 flush 时消费");
});

test("源索引的 thinking 回放成正文/工具卡之前的独立思考气泡", () => {
  // session-manager attaches thinking to the next content row; a replayed thinking bubble must
  // come before that row (tool card or text bubble), matching the live-stream order.
  const out = rows([
    { role: "user", text: "继续" },
    {
      role: "assistant",
      text: "🛠 Bash ls",
      thinking: "先看一眼目录",
      tool: { callID: "c1", name: "Bash", input: { command: "ls" }, output: "a" },
    },
    { role: "assistant", text: "好了", thinking: "收尾" },
  ]);
  assert.deepEqual(out.map((m) => m.role), ["user", "assistant", "assistant", "toolResult", "assistant", "assistant"]);
  assert.deepEqual(out[1].content, [{ type: "thinking", thinking: "先看一眼目录" }]);
  assert.equal(out[2].content[0].type, "toolCall");
  assert.deepEqual(out[4].content, [{ type: "thinking", thinking: "收尾" }]);
  assert.deepEqual(out[5].content, [{ type: "text", text: "好了" }]);
});
