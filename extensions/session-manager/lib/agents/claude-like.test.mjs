/**
 * session-manager — claude-like adapter 结构化工具行（IndexedMessage.tool）。
 *
 * 钉死行为（2026-09-21：qoder 冷恢复回放丢原生工具卡片，根因在此——tool_use 只折成
 * 🛠 文本行，消费方 seedHistory 无从还原 toolCall）：
 *   1. 仅含一个 tool_use 且无正文的 assistant 行 → 带 tool{callID,name,input}，text 仍是
 *      🛠 兜底行（搜索/预览/to-pi 等消费方零感知）；
 *   2. 其后 user 行的 tool_result 按 tool_use_id 回填 output/isError（该 user 行正文为空
 *      本就被跳过，不回填就永远只有调用没有输出）；
 *   3. 混排（正文+工具）或一行多工具 → 不给 tool，避免消费方命中 tool 后跳正文。
 *   4. Image rows (a user pastes a screenshot): both the URL form (Qoder uploads it
 *      to its own object storage) and the base64 form land in IndexedMessage.images,
 *      and an image-only row still becomes a row (dropping it lost the whole message).
 *
 * Run: node --test pi-web-ext/session-manager/lib/agents/claude-like.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { createClaudeLikeAdapter } = await import("./claude-like.ts");

const ROOT = mkdtempSync(join(tmpdir(), "claude-like-adapter-"));
const adapter = createClaudeLikeAdapter("qoder", "Qoder", ".qoder", "projects");

function parse(lines) {
  const path = join(ROOT, `${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return adapter.parse({ sid: "s1", path });
}

const LINE = (type, role, content, extra = {}) => ({ type, timestamp: "2026-09-21T00:00:00.000Z", cwd: "/w", message: { role, content }, ...extra });
const CALL = (id, name, input) => LINE("assistant", "assistant", [{ type: "tool_use", id, name, input }]);
const RESULT = (id, content, isError = false) => LINE("user", "user", [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }]);
const toolEntry = (parsed, n = 0) => parsed.messages.filter((m) => m.tool).slice(n)[0]?.tool;

test("单工具行带结构化 tool，🛠 文本兜底行保留", () => {
  const parsed = parse([
    LINE("user", "user", "跑个命令"),
    CALL("tu_1", "Bash", { command: "ls -la", description: "list" }),
    RESULT("tu_1", "CHANGELOG.md\ndist\n"),
  ]);
  assert.equal(parsed.messages.length, 2, "纯 tool_result 的 user 行不单独成行");
  const entry = parsed.messages[1];
  assert.equal(entry.role, "assistant");
  assert.equal(entry.toolName, "Bash", "工具名单列（索引 messages.tool_name 列消费）");
  assert.match(entry.text, /^🛠 Bash \{"command":"ls -la"/, "text 仍是兜底展示行");
  assert.deepEqual(entry.tool, {
    callID: "tu_1", name: "Bash", input: { command: "ls -la", description: "list" }, output: "CHANGELOG.md\ndist",
  }, "output 两侧留白收掉（全空则整个字段缺席）");
});

test("tool_result 为 text 块数组/is_error/无 id 匹配三种形态都收口", () => {
  const parsed = parse([
    CALL("tu_a", "Read", { path: "/x" }),
    RESULT("tu_a", [{ type: "text", text: "第一段" }, { type: "text", text: "第二段" }, { type: "image", source: {} }], true),
    CALL("tu_b", "Read", { path: "/y" }),
    RESULT("tu_other", "与任何调用都不配对"),
  ]);
  const tools = parsed.messages.filter((m) => m.tool).map((m) => m.tool);
  assert.equal(tools.length, 2);
  assert.equal(tools[0].output, "第一段\n第二段");
  assert.equal(tools[0].isError, true);
  assert.equal(tools[1].output, undefined, "id 不匹配的 result 不落任何工具行");
});

test("混排行与多工具行不给 tool（正文优先，退回 🛠 文本）", () => {
  const mixed = parse([LINE("assistant", "assistant", [
    { type: "text", text: "我来查一下。" },
    { type: "tool_use", id: "tu_m", name: "Grep", input: { pattern: "hook" } },
  ])]);
  assert.equal(mixed.messages.length, 1);
  assert.equal(mixed.messages[0].tool, undefined);
  assert.equal(mixed.messages[0].text, "我来查一下。\n🛠 Grep {\"pattern\":\"hook\"}");

  const two = parse([LINE("assistant", "assistant", [
    { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "a" } },
    { type: "tool_use", id: "tu_2", name: "Bash", input: { command: "b" } },
  ])]);
  assert.equal(two.messages[0].tool, undefined, "一行两调用无法用一个 tool 表达");
  assert.equal((two.messages[0].text.match(/🛠/g) || []).length, 2, "两次调用都在兜底文本里");
});

test("input 为 JSON 字符串时解析；不可解析则空入参（仍带结构化名）", () => {
  const json = parse([LINE("assistant", "assistant", [{ type: "tool_use", id: "t1", name: "Edit", input: '{"path":"/a"}' }])]);
  assert.deepEqual(json.messages[0].tool.input, { path: "/a" });
  const junk = parse([LINE("assistant", "assistant", [{ type: "tool_use", id: "t2", name: "Edit", input: "not json" }])]);
  assert.deepEqual(junk.messages[0].tool.input, {});
  assert.match(junk.messages[0].text, /🛠 Edit not json/);
});

test("未收到结果的调用不带 output（会话中断时前端只渲调用卡）", () => {
  const parsed = parse([CALL("tu_open", "Bash", { command: "sleep 1" })]);
  assert.deepEqual(toolEntry(parsed), { callID: "tu_open", name: "Bash", input: { command: "sleep 1" } });
});

test("巨型输出截断到 4000 字符", () => {
  const parsed = parse([CALL("tu_big", "Bash", { command: "cat huge" }), RESULT("tu_big", "x".repeat(9000))]);
  assert.equal(toolEntry(parsed).output.length, 4000);
});

test("sidechain（子代理）行既不参与配对也不成行", () => {
  const parsed = parse([
    CALL("tu_side", "Bash", { command: "outer" }),
    LINE("assistant", "assistant", [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "inner" } }], { isSidechain: true }),
    RESULT("tu_1", "inner output"),
    RESULT("tu_side", "outer output"),
  ]);
  const tools = parsed.messages.filter((m) => m.tool).map((m) => m.tool);
  assert.equal(tools.length, 1, "子代理调用不进主时间线");
  assert.equal(tools[0].callID, "tu_side");
  assert.equal(tools[0].output, "outer output");
});

test("图片行：URL 形式与 base64 形式都进 images，无文字的纯图行不丢", () => {
  const url = "https://qoder-cn-vl-private.example.test/cloud/x/deadbeef.png?Expires=1792385140&Signature=a%2Fb";
  const parsed = parse([
    LINE("user", "user", [{ type: "image", source: { type: "url", url } }, { type: "text", text: "顶部横幅的图怎么配的" }]),
    LINE("user", "user", [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } }]),
    LINE("assistant", "assistant", [{ type: "text", text: "看这里" }]),
  ]);
  assert.equal(parsed.messages.length, 3, "纯图行也是真实消息");
  assert.deepEqual(parsed.messages[0].images, [{ mime: "image/png", dataUrl: url }], "远程 URL 原样带出（扩展名定 mime）");
  assert.equal(parsed.messages[0].text, "顶部横幅的图怎么配的");
  assert.deepEqual(parsed.messages[1], {
    entryId: "2", role: "user", ts: "2026-09-21T00:00:00.000Z", text: "",
    images: [{ mime: "image/jpeg", dataUrl: "data:image/jpeg;base64,QUJD" }],
  });
  assert.equal(parsed.messages[2].images, undefined, "assistant 行不带图");
  assert.equal(parsed.meta.messageCount, 3);
  assert.equal(parsed.meta.firstMessage, "顶部横幅的图怎么配的");
});

test("首个 user 行只有图时 firstMessage 是占位（会话列表不空白）", () => {
  const parsed = parse([LINE("user", "user", [{ type: "image", source: { type: "url", url: "https://x.test/a.webp" } }])]);
  assert.equal(parsed.meta.firstMessage, "[image]");
  assert.deepEqual(parsed.messages[0].images, [{ mime: "image/webp", dataUrl: "https://x.test/a.webp" }]);
});

test("thinking 行挂到其后第一条 assistant 行（工具行也算），不单独成行", () => {
  // qoder emits thinking as its own text-less row. A standalone row gives the viewer an empty
  // bubble and inflates messageCount; dropping it hides all reasoning from the history. Attach
  // it to the next content row instead.
  const parsed = parse([
    LINE("user", "user", "查一下"),
    LINE("assistant", "assistant", [{ type: "thinking", thinking: "先看 hook 文档", signature: "s" }]),
    LINE("assistant", "assistant", [{ type: "thinking", thinking: "再搜代码", signature: "s" }]),
    CALL("tu_1", "Bash", { command: "rg hook" }),
    RESULT("tu_1", "ok"),
    LINE("assistant", "assistant", [{ type: "text", text: "有，大致这样" }]),
  ]);
  assert.equal(parsed.messages.length, 3, "thinking 不单独成行");
  assert.equal(parsed.messages[1].toolName, "Bash");
  assert.equal(parsed.messages[1].thinking, "先看 hook 文档\n\n再搜代码", "多条思考按出现顺序合并");
  assert.equal(parsed.messages[2].text, "有，大致这样");
  assert.equal(parsed.messages[2].thinking, undefined, "思考只归属一次");
  assert.equal(parsed.meta.messageCount, 3);
});

test("thinking 与正文同一条目时随行带出", () => {
  const parsed = parse([
    LINE("assistant", "assistant", [
      { type: "thinking", thinking: "算一下", signature: "s" },
      { type: "text", text: "结果是 4" },
    ]),
  ]);
  assert.equal(parsed.messages.length, 1);
  assert.equal(parsed.messages[0].text, "结果是 4");
  assert.equal(parsed.messages[0].thinking, "算一下");
});

test("custom-title 行 → meta.name（最后一次改名生效；空标题忽略）", () => {
  // Qoder persists a rename in its own session list as a standalone line; the
  // session's real display name lives there, not in the conversation.
  const parsed = parse([
    { type: "custom-title", sessionId: "s1", customTitle: "旧名字" },
    LINE("user", "user", "帮我看看这个 bug"),
    { type: "custom-title", sessionId: "s1", customTitle: "  Implement Qoder session fork  " },
    LINE("assistant", "assistant", "好的"),
  ]);
  assert.equal(parsed.meta.name, "Implement Qoder session fork", "最后一次改名 + 两侧留白收掉");
  assert.equal(parsed.meta.messageCount, 2, "标题行不计入消息数");
  assert.equal(parsed.meta.firstMessage, "帮我看看这个 bug");

  const noTitle = parse([
    { type: "custom-title", sessionId: "s1", customTitle: "   " },
    LINE("user", "user", "hi"),
  ]);
  assert.equal(noTitle.meta.name, undefined, "空白标题不进 meta.name（UI 走首条消息兜底）");
});

test("开启 rename 时按 CLI /rename 同形追加 custom-title 行（未开启则无该方法）", async () => {
  const { createClaudeLikeAdapter } = await import("./claude-like.ts");
  const plain = createClaudeLikeAdapter("qodercn", "QoderCN", ".qoder-cn", "projects");
  assert.equal(plain.capabilities.rename, undefined, "默认不声明改名能力");
  assert.equal(plain.renameSession, undefined);

  const ren = createClaudeLikeAdapter("qodercn", "QoderCN", ".qoder-cn", "projects", { rename: true });
  assert.equal(ren.capabilities.rename, true);
  const path = join(ROOT, "rename-roundtrip.jsonl");
  writeFileSync(path, JSON.stringify(LINE("user", "user", "原始首条")) + "\n");
  await ren.renameSession({ sid: "s-ren", path }, "新名字");
  const parsed = ren.parse({ sid: "s-ren", path });
  assert.equal(parsed.meta.name, "新名字");
  assert.equal(parsed.meta.firstMessage, "原始首条", "改名不碰正文，首条消息仍是原文");
});

test("文件末行没有换行符时先补断行再追加（不粘坏最后一条记录）", async () => {
  // A CLI killed mid-write can leave the final line unterminated; a bare append would
  // fuse our record with it and both lines become unparseable.
  const { createClaudeLikeAdapter } = await import("./claude-like.ts");
  const ren = createClaudeLikeAdapter("qodercn", "QoderCN", ".qoder-cn", "projects", { rename: true });
  const path = join(ROOT, "rename-no-trailing-newline.jsonl");
  writeFileSync(path, JSON.stringify(LINE("user", "user", "没有换行的尾记录")));
  await ren.renameSession({ sid: "s-noeol", path }, "新名字");
  const parsed = ren.parse({ sid: "s-noeol", path });
  assert.equal(parsed.meta.firstMessage, "没有换行的尾记录", "原末行仍是独立可解析记录");
  assert.equal(parsed.meta.name, "新名字", "追加的 custom-title 行可解析");
  assert.equal(readFileSync(path, "utf8").split("\n").filter(Boolean).length, 2, "正好两行");
});

test.after(() => { rmSync(ROOT, { recursive: true, force: true }); });
