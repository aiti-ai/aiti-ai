/**
 * pi-handle.test — aiti-pi-agent 专一后端测试。
 * 拆分自旧 pi-rpc-spawn.test.mjs 的 pi 侧用例；公共线协议见 _shared/pi-fork-rpc/wire.test.mjs。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiSpawnHandle, createHandleForTest, PI_SPEC, findPiSessionFilesById, readPiSessionHeader, resolveSessionLaunch, uiRelaySurfaceOf } from "./pi-handle.ts";
import { capabilitiesFor } from "./fork-rpc/spec.ts";

function fakeChild() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const writes = [];
  const stdin = new PassThrough();
  stdin.on("data", (c) => writes.push(Buffer.from(c).toString("utf8")));
  const listeners = new Map();
  return {
    stdout,
    stderr,
    stdin,
    writes,
    frames: () => writes.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    exitCode: null,
    kill: () => true,
    once: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
      return this;
    },
    emit: (ev, ...args) => {
      for (const fn of listeners.get(ev) ?? []) fn(...args);
    },
    _listeners: listeners,
  };
}

function feed(handle, obj) {
  handle.child.stdout.write(JSON.stringify(obj) + "\n");
}

function feedResponse(handle, id, data) {
  feed(handle, { id, type: "response", command: "?", success: true, data });
}

/** Id of the Nth request frame the child received (0-based, write order) — tests must
 *  not assume the wire's id format (ids carry a per-instance salt since 2026-11-22). */
function requestId(handle, n) {
  return handle.child.frames()[n].id;
}

async function later(ms = 20) {
  await new Promise((r) => setTimeout(r, ms));
}

test("pi spec：request/response id 相关 + 错误帧 reject", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t1", child);
  const p = h.request({ type: "get_state" });
  await later();
  assert.equal(child.frames()[0].type, "get_state");
  feedResponse(h, requestId(h, 0), { ok: 1 });
  assert.deepEqual(await p, { ok: 1 });

  const p2 = h.request({ type: "get_state" });
  await later();
  feed(h, { id: requestId(h, 1), type: "response", command: "get_state", success: false, error: "boom" });
  await assert.rejects(p2, /boom/);
});

test("pi spec：无 ready 帧 → 300ms sleep 兜底放行", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t3", child);
  let ready = false;
  h.whenReady.then(() => (ready = true));
  await later(50);
  assert.equal(ready, false, "300ms 内不应放行");
  await later(320);
  assert.ok(ready);
});

test("running 状态：agent_start/turn_start 置位、agent_settled/agent_end 收口", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t2", child);
  assert.equal(h.isRunning(), false);
  feed(h, { type: "agent_start" });
  await later();
  assert.equal(h.isRunning(), true);
  feed(h, { type: "agent_end" });
  await later();
  assert.equal(h.isRunning(), false);
  feed(h, { type: "turn_start" });
  await later();
  assert.equal(h.isRunning(), true);
  feed(h, { type: "agent_settled", stopReason: "end_turn" });
  await later();
  assert.equal(h.isRunning(), false);
});

test("model_select 事件回填 getModel（执行中模型体现的数据源）", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "tm", child);
  assert.equal(h.getModel(), undefined);
  feed(h, { type: "model_select", model: { id: "deepseek-v4-flash", provider: "free" } });
  await later();
  assert.deepEqual(h.getModel(), { id: "deepseek-v4-flash", provider: "free" });
});

test("fork 命令映射：先反查 entries 再发 fork + 换绑广播（分支按钮形态）", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t4", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  const p = h.fork("um-1");
  await later();
  // resolveForkTarget 先 get_entries 反查真实 entry id
  assert.equal(child.frames()[0].type, "get_entries");
  feedResponse(h, requestId(h, 0), { entries: [
    { id: "um-1", type: "message", message: { role: "user", content: "hi" } },
    { id: "as-1", type: "message", message: { role: "assistant", content: [] } },
  ] });
  await later();
  assert.equal(child.frames()[1].type, "fork");
  assert.equal(child.frames()[1].entryId, "um-1");
  feedResponse(h, requestId(h, 1), { cancelled: false });
  await later();
  // fork 成功后读 get_state 发现换绑到了子会话（新 id）→ announce session_backend_ready
  assert.equal(child.frames()[2].type, "get_state");
  feedResponse(h, requestId(h, 2), { sessionId: "branched-child" });
  assert.deepEqual(await p, { cancelled: false, newSessionFile: "branched-child" });
  assert.equal(h.id, "branched-child", "handle id 换绑到子会话");
  const ready = events.find((e) => e.type === "session_backend_ready");
  assert.ok(ready, "广播 session_backend_ready");
  assert.equal(ready.oldId, "t4");
  assert.equal(ready.id, "branched-child");
});

test("fork reset（编辑从此处）：fork 目标 = editEntryId（被编辑的 user 消息）", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t4b", child);
  const p = h.fork("assistant-branch-point", { reset: true, editEntryId: "user-msg-being-edited" });
  await later();
  assert.equal(child.frames()[0].type, "get_entries");
  feedResponse(h, requestId(h, 0), { entries: [
    { id: "user-msg-being-edited", type: "message", message: { role: "user", content: "hi" } },
    { id: "assistant-branch-point", type: "message", message: { role: "assistant", content: [] } },
  ] });
  await later();
  assert.equal(child.frames()[1].type, "fork");
  assert.equal(child.frames()[1].entryId, "user-msg-being-edited", "pi fork(before) 只认 user 消息，用 editEntryId");
  feedResponse(h, requestId(h, 1), { cancelled: false });
  await later();
  feedResponse(h, requestId(h, 2), { sessionId: "child-1" });
  assert.deepEqual(await p, { cancelled: false, newSessionFile: "child-1" });
});

test("fork 目标 ext-N：按 UI 消息序反查真实 user entry", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t4c", child);
  const p = h.fork("", { reset: true, editEntryId: "ext-1" });
  await later();
  assert.equal(child.frames()[0].type, "get_entries");
  feedResponse(h, requestId(h, 0), { entries: [
    { id: "info-1", type: "model_change", message: { role: "assistant", content: [] } },
    { id: "um-0", type: "message", message: { role: "user", content: "first" } },
    { id: "um-1", type: "message", message: { role: "user", content: "second" } },
  ] });
  await later();
  // model_change 不进 UI 消息列表：ext-1 = 第二条 user 消息
  assert.equal(child.frames()[1].type, "fork");
  assert.equal(child.frames()[1].entryId, "um-1");
  feedResponse(h, requestId(h, 1), { cancelled: false });
  await later();
  feedResponse(h, requestId(h, 2), { sessionId: "t4c" }); // same id → no rebind announce
  assert.deepEqual(await p, { cancelled: false });
});

test("fork 目标解析失败：显式报错，绝不瞎猜 entry", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t4d", child);
  const p = h.fork("", { reset: true, editEntryId: "ext-9" });
  await later();
  feedResponse(h, requestId(h, 0), { entries: [] });
  await assert.rejects(p, /cannot resolve entry/, "解析失败必须显式抛错");
  assert.equal(child.frames().some((f) => f.type === "fork"), false, "解析失败绝不发 fork");
});

test("fork 后子会话 id 与记录一致（或 get_state 失败）→ 不广播、不回传 newSessionFile", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "same-id", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  const p = h.fork("entry-1");
  await later();
  feedResponse(h, requestId(h, 0), { entries: [{ id: "entry-1", type: "message", message: { role: "user", content: "hi" } }] });
  await later();
  feedResponse(h, requestId(h, 1), { cancelled: false });
  await later();
  feedResponse(h, requestId(h, 2), { sessionId: "same-id" });
  assert.deepEqual(await p, { cancelled: false });
  assert.equal(events.find((e) => e.type === "session_backend_ready"), undefined);
});

test("getMessages：pi 走 get_entries 原样", async () => {
  const cpi = fakeChild();
  const hpi = createHandleForTest(PI_SPEC, "t5", cpi);
  const ppi = hpi.getMessages();
  await later();
  assert.equal(cpi.frames()[0].type, "get_entries");
  feedResponse(hpi, requestId(hpi, 0), { entries: [{ id: "e1", type: "message", message: { role: "user", content: "hi" } }] });
  assert.equal((await ppi)[0].id, "e1");
});

test("pi getCommands 仍发 get_commands", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t8", child);
  const p = h.getCommands();
  await later();
  assert.equal(child.frames()[0].type, "get_commands");
  feedResponse(h, requestId(h, 0), { commands: [{ name: "foo", source: "project" }] });
  assert.equal((await p)[0].name, "foo");
});

test("capabilitiesFor（pi）：contextUsage/listTools 无、fail-loud 不变、respondInteraction 已声明", () => {
  const pi = capabilitiesFor(PI_SPEC);
  assert.equal(pi.contextUsage, false);
  assert.equal(pi.listTools, false);
  assert.equal(pi.setActiveTools, false);
  assert.equal(pi.navigateTree, false);
  assert.equal(pi.deleteSession, false);
  // 拆分时补全（B5）：respondInteraction 已实现 → 能力位声明 true
  assert.equal(pi.respondInteraction, true);
  // the legacy respondPermission is no longer declared after the unified contract (S4 cleanup)
  assert.equal("respondPermission" in pi, false);
  // getUsage flipped to true (2026-12): host provider-quota fallback semantics (not an
  // RPC command) — see capabilities-contract.test.mjs and pi-web-pi-session-provider-quota §4-A4
  assert.equal(pi.getUsage, true);
  assert.equal(pi.fileAttachments, false);
});

test("pi handle getAllTools fail-loud", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t10", child);
  await assert.rejects(h.getAllTools(), /listTools/);
});

test("pi 无 hasLogin：/login 照常透传 prompt", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t21", child);
  const p = h.prompt("/login");
  await later();
  assert.equal(child.frames()[0].type, "prompt");
  assert.equal(child.frames()[0].message, "/login");
  feedResponse(h, child.frames()[0].id, {});
  await p;
});

test("plain prompt 撞运行中子进程 → 以 followUp 重试一次（race 降级）", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t22", child);
  const p = h.prompt("hello");
  await later();
  assert.equal(child.frames()[0].type, "prompt");
  assert.equal(child.frames()[0].streamingBehavior, undefined);
  // Child busy: the error frame rejects (SDK throws on isStreaming without streamingBehavior)
  feed(h, { id: child.frames()[0].id, type: "response", command: "prompt", success: false,
    error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message." });
  await later();
  // Retry frame carries followUp (message/images preserved)
  assert.equal(child.frames()[1].type, "prompt");
  assert.equal(child.frames()[1].streamingBehavior, "followUp");
  assert.equal(child.frames()[1].message, "hello");
  feedResponse(h, child.frames()[1].id, { disposition: "queued" });
  // A queued message starts no turn: the caller must be told, or it keeps the
  // optimistic bubble and the same text shows up twice (bubble + queue row).
  assert.deepEqual(await p, { queued: true });
});

test("race retry that lands on an idle child reports started, not queued", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t26", child);
  const p = h.prompt("hello");
  await later();
  feed(h, { id: child.frames()[0].id, type: "response", command: "prompt", success: false,
    error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message." });
  await later();
  // The run settled before the retry landed: pi starts a turn, so the bubble is real.
  feedResponse(h, child.frames()[1].id, { disposition: "started" });
  assert.equal(await p, undefined);
});

test("plain prompt 撞运行中 + 带图片：重试帧保留 images；显式 behavior 报错不吞", async () => {
  // Images race: images ride along on the retry frame
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t23", child);
  const img = [{ type: "image", data: "aGk=", mimeType: "image/png" }];
  const p = h.prompt("look", { images: img });
  await later();
  feed(h, { id: child.frames()[0].id, type: "response", command: "prompt", success: false,
    error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message." });
  await later();
  assert.deepEqual(child.frames()[1].images, img);
  feedResponse(h, child.frames()[1].id, {});
  await p;
  // When the caller chose a behavior explicitly, the same error must propagate
  // verbatim — that is a different failure, and downgrading would mask intent
  const child2 = fakeChild();
  const h2 = createHandleForTest(PI_SPEC, "t24", child2);
  const p2 = h2.prompt("x", { streamingBehavior: "steer" });
  await later();
  feed(h2, { id: child2.frames()[0].id, type: "response", command: "prompt", success: false,
    error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message." });
  await assert.rejects(p2, /already processing/);
  assert.equal(child2.frames().length, 1, "显式 behavior 不重试");

  // Unrelated errors (timeout/death) miss the narrow match and propagate as-is
  const child3 = fakeChild();
  const h3 = createHandleForTest(PI_SPEC, "t25", child3);
  const p3 = h3.prompt("y");
  await later();
  feed(h3, { id: child3.frames()[0].id, type: "response", command: "prompt", success: false, error: "boom" });
  await assert.rejects(p3, /boom/);
  assert.equal(child3.frames().length, 1);
});

test("进程 exit → pending reject + session_backend_dead 事件", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t15", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  const p = h.request({ type: "abort" });
  await later();
  child.emit("exit", 137);
  await assert.rejects(p, /dead/);
  assert.equal(events.find((e) => e.type === "session_backend_dead")?.reason, "process exited (137)");
  assert.equal(h.alive(), false);
});
// ---- 上下文用量（pi RPC 无协议字段 → 会话文件换算；docs/pi-web-external-agent-context-usage-plan.md §九）----

test("pickContextUsageFromLines：最近有效 assistant；aborted/error 跳过；压缩边界 → null；无命中 → undefined", async () => {
  const { pickContextUsageFromLines } = await import("./pi-handle.ts");
  const mk = (over) => JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10 }, ...over } });
  const lines = [
    mk({}),
    mk({ stopReason: "aborted", usage: { input: 999, output: 0, cacheRead: 0, cacheWrite: 0 } }),
    mk({ stopReason: "error" }),
    mk({ usage: { input: 200, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 222 } }),
  ];
  const cu = pickContextUsageFromLines(lines, 200_000);
  assert.equal(cu.tokens, 222, "totalTokens 优先（pi 同式）");
  assert.equal(cu.contextWindow, 200_000);
  assert.ok(Math.abs(cu.percent - (222 / 200_000) * 100) < 1e-9);

  // 倒序：先 compaction → null（压缩后无新 usage）
  const lines2 = [mk({}), JSON.stringify({ type: "compaction", id: "c1" })];
  assert.deepEqual(pickContextUsageFromLines(lines2, 200_000), { tokens: null, percent: null, contextWindow: 200_000 });

  // 无 assistant/无 compaction → undefined；窗口非法 → undefined
  assert.equal(pickContextUsageFromLines([JSON.stringify({ type: "message", message: { role: "user" } })], 200_000), undefined);
  assert.equal(pickContextUsageFromLines(lines, 0), undefined);
  assert.equal(pickContextUsageFromLines(["{broken"], 200_000), undefined, "坏行跳过");
});

test("readSessionTailLines：尾部读取 + 首行残缺对齐", async () => {
  const { readSessionTailLines } = await import("./pi-handle.ts");
  const { writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const p = join(tmpdir(), `pi-ctx-test-${Date.now()}.jsonl`);
  await writeFile(p, "line1\nline2\nline3\n");
  const lines = await readSessionTailLines(p, 10); // 10B 窗口 → 首行必残缺
  assert.ok(lines.includes("line3"), `尾部行保留: ${JSON.stringify(lines)}`);
  assert.equal(await readSessionTailLines(join(tmpdir(), `nope-${Date.now()}.jsonl`)).then((l) => l.length), 0, "文件不存在 → 空数组");
});

test("handle 级：get_state 预热（sessionFile+contextWindow）→ getContextUsage 同步命中；轮末事件再刷新", async () => {
  const { createHandleForTest, PI_SPEC } = await import("./pi-handle.ts");
  const { writeFile, mkdtemp } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "pi-ctx-"));
  const sf = join(dir, "sess.jsonl");
  await writeFile(sf, [
    JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
    JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", usage: { input: 500, output: 100, cacheRead: 200, cacheWrite: 0 } } }),
  ].join("\n") + "\n");

  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "tctx", child);
  assert.equal(h.getContextUsage(), undefined, "未预热 → undefined");
  assert.ok(h.capabilities.contextUsage === true, "capability 如实声明");

  // 构造 300ms whenReady 预热发出 get_state → 回填 sessionFile + 窗口
  await later(340);
  const gs = child.frames().find((f) => f.type === "get_state");
  assert.ok(gs, "whenReady 后应发 get_state 预热");
  feed(h, { id: gs.id, type: "response", command: "get_state", success: true,
    data: { sessionFile: sf, model: { id: "m", provider: "p", contextWindow: 100_000 } } });
  await later(40);
  const cu = h.getContextUsage();
  assert.ok(cu, "文件尾读后命中");
  assert.equal(cu.tokens, 800, "input 500 + output 100 + cacheRead 200（无 totalTokens → 四项和）");
  assert.equal(cu.contextWindow, 100_000);

  // 轮末事件驱动刷新：文件追加新 assistant → agent_settled → 刷新请求回填 → 新值
  const { appendFile } = await import("node:fs/promises");
  await appendFile(sf, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", usage: { input: 5000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 5100 } } }) + "\n");
  h.emit({ type: "agent_settled" });
  await later(30);
  const gs2 = child.frames().at(-1);
  assert.equal(gs2?.type, "get_state", "settle 应触发刷新请求");
  feed(h, { id: gs2.id, type: "response", command: "get_state", success: true,
    data: { sessionFile: sf, model: { id: "m", provider: "p", contextWindow: 100_000 } } });
  await later(60);
  assert.equal(h.getContextUsage()?.tokens, 5100, "轮末事件后刷新为新 assistant usage");
});

// ── navigateTree (in-place branch, 2026-11-23) ─────────────────────────────────
// pi 1.6 RPC has no navigate_tree, and fork writes a new session file — "edit from here"
// used to create a duplicate sidebar row. The handle restores pi's in-place tree move
// with a branch-point custom anchor + switch_session reopening the same file (same id /
// same file / old tail stays as a diverged branch).

async function navFixture() {
  const { writeFile, mkdtemp } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "pi-nav-"));
  const file = join(dir, "sess.jsonl");
  const header = { type: "session", version: 3, id: "sess-1", timestamp: "2026-11-23T00:00:00.000Z", cwd: dir };
  const entries = [
    { type: "model_change", id: "mc-1", parentId: null, timestamp: "2026-11-23T00:00:01.000Z", provider: "p", modelId: "m" },
    { type: "message", id: "um-1", parentId: "mc-1", timestamp: "2026-11-23T00:00:02.000Z", message: { role: "user", content: "first" } },
    { type: "message", id: "as-1", parentId: "um-1", timestamp: "2026-11-23T00:00:03.000Z", message: { role: "assistant", content: [] } },
    { type: "message", id: "um-2", parentId: "as-1", timestamp: "2026-11-23T00:00:04.000Z", message: { role: "user", content: "second" } },
  ];
  await writeFile(file, [header, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return { file, header, entries };
}

test("navigateTree：user 消息目标 → 分支点 custom 锚点 + switch_session 同一文件", async () => {
  const { file, entries } = await navFixture();
  const { readFile } = await import("node:fs/promises");
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "sess-1", child);
  const p = h.navigateTree("um-2");
  await later();
  assert.equal(child.frames()[0].type, "get_entries");
  feedResponse(h, requestId(h, 0), { entries, leafId: "um-2" });
  await later();
  assert.equal(child.frames()[1].type, "get_state", "需要文件路径才能落锚点");
  feedResponse(h, requestId(h, 1), { sessionFile: file });
  await later();
  assert.equal(child.frames()[2].type, "switch_session");
  assert.equal(child.frames()[2].sessionPath, file, "重开的是同一个会话文件（不是新文件）");
  feedResponse(h, requestId(h, 2), { cancelled: false });
  assert.deepEqual(await p, { cancelled: false });

  const lines = (await readFile(file, "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, entries.length + 2, "只追加一个锚点，原有条目不动");
  const marker = lines.at(-1);
  assert.equal(marker.type, "custom", "custom 条目不进 LLM 上下文、也不渲染");
  assert.equal(marker.customType, "pi-web:branch-point");
  assert.equal(marker.parentId, "as-1", "user 消息目标 = 回退到它的 parent（pi navigateTree 语义）");
  assert.match(String(marker.id), /^[0-9a-f]{8}$/, "pi 的 entry id 形态");
  assert.notEqual(marker.id, "um-1");
  assert.ok(!entries.some((e) => e.id === marker.id), "id 不与已有条目冲突");
  assert.equal(h.capabilities.navigateTree, true, "实例能力位声明 navigateTree");

  // Teardown: the async get_state after switch (usage/model refresh) must not block the test.
  feedResponse(h, requestId(h, 3), { sessionFile: file, model: { id: "m", provider: "p" } });
  feedResponse(h, requestId(h, 4), { model: { id: "m2", provider: "p2" } });
  await later(20);
  assert.deepEqual(h.getModel(), { id: "m2", provider: "p2" }, "重开后模型按新分支回填");
});

test("navigateTree：非 user 目标 = 直接以该 entry 为叶子（分支导航）", async () => {
  const { file, entries } = await navFixture();
  const { readFile } = await import("node:fs/promises");
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "sess-1", child);
  const p = h.navigateTree("as-1");
  await later();
  feedResponse(h, requestId(h, 0), { entries, leafId: "um-2" });
  await later();
  feedResponse(h, requestId(h, 1), { sessionFile: file });
  await later();
  feedResponse(h, requestId(h, 2), { cancelled: false });
  await p;
  const marker = JSON.parse((await readFile(file, "utf8")).trimEnd().split("\n").at(-1));
  assert.equal(marker.parentId, "as-1");
  assert.equal(marker.data.targetId, "as-1");
  feedResponse(h, requestId(h, 3), { sessionFile: file });
  feedResponse(h, requestId(h, 4), { model: { id: "m", provider: "p" } });
});

test("navigateTree：目标已在叶子上 → 不落锚点、不发 switch_session（pi 的 no-op）", async () => {
  const { file, entries } = await navFixture();
  const { readFile } = await import("node:fs/promises");
  const before = await readFile(file, "utf8");
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "sess-1", child);
  const p = h.navigateTree("as-1");
  await later();
  feedResponse(h, requestId(h, 0), { entries, leafId: "as-1" });
  assert.deepEqual(await p, { cancelled: false });
  assert.equal(child.frames().length, 1, "只有 get_entries");
  assert.equal(await readFile(file, "utf8"), before, "文件未动");
});

test("navigateTree：session_before_switch 取消 → 锚点回滚（不留隐式叶子）", async () => {
  const { file, entries } = await navFixture();
  const { readFile, stat } = await import("node:fs/promises");
  const sizeBefore = (await stat(file)).size;
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "sess-1", child);
  const p = h.navigateTree("um-2");
  await later();
  feedResponse(h, requestId(h, 0), { entries, leafId: "um-2" });
  await later();
  feedResponse(h, requestId(h, 1), { sessionFile: file });
  await later();
  assert.equal(child.frames()[2].type, "switch_session");
  feedResponse(h, requestId(h, 2), { cancelled: true });
  assert.deepEqual(await p, { cancelled: true });
  assert.equal((await stat(file)).size, sizeBefore, "文件长度复原：锚点不能留给下次加载当叶子");
  assert.ok(!(await readFile(file, "utf8")).includes("pi-web:branch-point"));
});

test("navigateTree：运行中拒绝（pi 同样不让树移动与在跑的轮次交叠）", async () => {
  const { file, entries } = await navFixture();
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "sess-1", child);
  h.running = true;
  await assert.rejects(() => h.navigateTree("um-2"), /Wait for the current response/);
  assert.equal(child.frames().length, 0, "拒绝发生在任何 RPC 之前");
  h.running = false;
  assert.ok(Array.isArray(entries));
  assert.ok(file);
});

test("navigateTree：分支摘要请求显式拒绝（RPC 线不跑模型回合）", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "sess-1", child);
  await assert.rejects(() => h.navigateTree("um-2", { summarize: true }), /branch summaries are not supported/);
  assert.equal(child.frames().length, 0);
});

test("navigateTree 与 prompt 的先后：分支移动未完成前发出的 prompt 等它落地", async () => {
  const { file, entries } = await navFixture();
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "sess-1", child);
  const nav = h.navigateTree("um-2");
  await later();
  feedResponse(h, requestId(h, 0), { entries, leafId: "um-2" });
  await later();
  feedResponse(h, requestId(h, 1), { sessionFile: file });
  await later();
  // Branch navigation is fire-and-forget and the user sends immediately: prompt must be ordered after switch_session.
  const send = h.prompt("edited");
  await later(30);
  const types = child.frames().map((f) => f.type);
  assert.ok(!types.includes("prompt"), "移动未完成 → prompt 不得先写入子进程 stdin");
  assert.equal(types[2], "switch_session");
  feedResponse(h, requestId(h, 2), { cancelled: false });
  await nav;
  await later(20);
  assert.ok(child.frames().some((f) => f.type === "prompt"), "移动落地后 prompt 才发出");
  const promptFrame = child.frames().find((f) => f.type === "prompt");
  feedResponse(h, promptFrame.id, { disposition: "prompt" });
  await later(20);
  feedResponse(h, requestId(h, 3), { sessionFile: file });
  feedResponse(h, requestId(h, 4), { model: { id: "m", provider: "p" } });
  await send;
});

test("alive(): a wrapper facade with a closed stdin is not alive (undrivable)", () => {
  // The socket can close without an "exit" event: exitCode stays null while stdin is no longer
  // writable. request() rejects such a handle as "not running", so alive() must agree — a dead
  // handle left in the store served empty transcripts and swallowed prompts (2026-11-23).
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-alive", child);
  assert.equal(h.alive(), true);
  Object.defineProperty(child.stdin, "writable", { value: false, configurable: true });
  assert.equal(h.alive(), false);
});

// ── attach warm-up: model echo + remote-queue hydrate (2026-11-24) ────────────
// A reattached handle starts with an empty queue mirror and no model (spawn args
// emit no model_select). The wrapper journal (4 MB ring) may have dropped the last
// queue_update, so the panel stayed empty until the user queued something new.
test("attach 预热：get_state 回显 model + pending>0 时 hydrate 远端队列", async () => {
  const child = fakeChild();
  const attachPromise = PiSpawnHandle.attach({ child, sessionId: "attach-1" }, PI_SPEC);
  await later(360); // whenReady (300ms) → warm-up get_state (context usage + model/queue)
  const getStates = child.frames().filter((f) => f.type === "get_state");
  assert.ok(getStates.length >= 1, "attach 后应发 get_state 预热");
  for (const frame of getStates) {
    child.stdout.write(JSON.stringify({
      id: frame.id,
      type: "response",
      command: "get_state",
      success: true,
      data: { model: { id: "m1", provider: "p1" }, pendingMessageCount: 1 },
    }) + "\n");
  }
  await later(80);
  const clear = child.frames().find((f) => f.type === "clear_queue");
  assert.ok(clear, "子进程报告 pending>0 且镜像未同步 → 应发 clear_queue 拉取队列");
  child.stdout.write(JSON.stringify({
    id: clear.id,
    type: "response",
    command: "clear_queue",
    success: true,
    data: { steering: [], followUp: ["q1"] },
  }) + "\n");
  await later(100);
  const reinject = child.frames().find((f) => f.type === "follow_up" && f.message === "q1");
  assert.ok(reinject, "清出的条目应按原 kind 重注入");
  child.stdout.write(JSON.stringify({
    id: reinject.id,
    type: "response",
    command: "follow_up",
    success: true,
    data: { disposition: "queued" },
  }) + "\n");
  const handle = await attachPromise;
  assert.deepEqual(handle.queueManage && (await handle.queueManage({ action: "list" })).followUp, ["q1"], "镜像被 hydrate 回填");
  assert.deepEqual(handle.getModel(), { id: "m1", provider: "p1" }, "首个 state 读取即可拿到启动模型");
});

test("attach 预热：queueSeed 的图片随 hydrate 重注入（重启不丢排队图片）", async () => {
  const child = fakeChild();
  const IMG = { type: "image", data: "QUJD", mimeType: "image/png" };
  // The host's durable queue sidecar knows the payload; clear_queue itself reports text only.
  const attachPromise = PiSpawnHandle.attach(
    { child, sessionId: "attach-2", queueSeed: [{ kind: "followUp", text: "q1", images: [IMG] }] },
    PI_SPEC,
  );
  await later(360);
  for (const frame of child.frames().filter((f) => f.type === "get_state")) {
    child.stdout.write(JSON.stringify({
      id: frame.id, type: "response", command: "get_state", success: true, data: { pendingMessageCount: 1 },
    }) + "\n");
  }
  await later(80);
  const clear = child.frames().find((f) => f.type === "clear_queue");
  assert.ok(clear, "pending>0 且未同步 → hydrate 发 clear_queue");
  child.stdout.write(JSON.stringify({
    id: clear.id, type: "response", command: "clear_queue", success: true, data: { steering: [], followUp: ["q1"] },
  }) + "\n");
  await later(100);
  const reinject = child.frames().find((f) => f.type === "follow_up" && f.message === "q1");
  assert.ok(reinject, "清出的条目按原 kind 重注入");
  assert.deepEqual(reinject.images, [IMG], "重注入必须带上 seed 的图片（否则排队图片被 hydrate 销毁）");
  child.stdout.write(JSON.stringify({
    id: reinject.id, type: "response", command: "follow_up", success: true, data: { disposition: "queued" },
  }) + "\n");
  const handle = await attachPromise;
  assert.ok(handle.queueManage, "queueManage 存在");
  const list = await handle.queueManage({ action: "list" });
  assert.deepEqual(list.followUpHasImages, [true], "镜像仍带附件标记");
});

test("attach 预热：子进程队列已空时丢弃 seed（不显示幻影队列行）", async () => {
  const child = fakeChild();
  const IMG = { type: "image", data: "QUJD", mimeType: "image/png" };
  const attachPromise = PiSpawnHandle.attach(
    { child, sessionId: "attach-3", queueSeed: [{ kind: "followUp", text: "drained", images: [IMG] }] },
    PI_SPEC,
  );
  await later(360);
  for (const frame of child.frames().filter((f) => f.type === "get_state")) {
    child.stdout.write(JSON.stringify({
      id: frame.id, type: "response", command: "get_state", success: true, data: { pendingMessageCount: 0 },
    }) + "\n");
  }
  const handle = await attachPromise;
  assert.ok(handle.queueManage, "queueManage 存在");
  const list = await handle.queueManage({ action: "list" });
  assert.deepEqual(list.followUp, [], "子进程已经没有排队消息：sidecar 旧条目不得显示");
  assert.deepEqual(list.followUpHasImages, [], "附件标记同样丢弃");
  assert.equal(child.frames().some((f) => f.type === "clear_queue"), false, "pending=0 不发 clear_queue");
});

test("handle 级：getSessionStats 转发 pi 线命令 get_session_stats（全量统计一次拿全）", async () => {
  const { createHandleForTest, PI_SPEC } = await import("./pi-handle.ts");
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "tstats", child);
  const p = h.getSessionStats();
  await later(20);
  const frame = child.frames().find((f) => f.type === "get_session_stats");
  assert.ok(frame, "应向子进程发 get_session_stats");
  feedResponse(h, frame.id, {
    sessionFile: "/home/x/.pi/sessions/s1.jsonl",
    sessionId: "s1",
    userMessages: 1,
    assistantMessages: 102,
    toolCalls: 101,
    toolResults: 101,
    totalMessages: 205,
    tokens: { input: 158987, output: 43167, cacheRead: 8808320, cacheWrite: 0, total: 9010474 },
    cost: 0.07617321,
  });
  const st = await p;
  assert.equal(st?.sessionFile, "/home/x/.pi/sessions/s1.jsonl", "sessionFile 透传（面板不再 In-memory）");
  assert.equal(st?.totalMessages, 205);
  assert.equal(st?.tokens.total, 9010474);
  assert.ok(Math.abs((st?.cost ?? 0) - 0.07617321) < 1e-9);
});

test("handle 级：getSessionStats 线命令失败 → undefined（fail-soft，宿主回退 totals 路径）", async () => {
  const { createHandleForTest, PI_SPEC } = await import("./pi-handle.ts");
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "tstats2", child);
  const p = h.getSessionStats();
  await later(20);
  const frame = child.frames().find((f) => f.type === "get_session_stats");
  assert.ok(frame);
  feed(h, { id: frame.id, type: "response", command: "get_session_stats", success: false, error: "boom" });
  assert.equal(await p, undefined, "错误帧 → undefined 而非抛出");
});

// ── resume launch: an explicit file beats pi's directory guess ──────────────
// Regression: the host hands over the session file it resolved (legacy dir included),
// the backend used to ignore it and pass --session-id, pi searched only its computed
// dir, missed, and created a NEW empty session with the same id (blank chat).

test("resolveSessionLaunch：显式 sessionFile → --session <path>（不再 --session-id 猜目录）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-launch-"));
  try {
    const id = "11111111-1111-4111-8111-111111111111";
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: "/tmp/proj" }) + "\n");
    assert.deepEqual(await resolveSessionLaunch({ sessionId: id, sessionFile: file }), {
      args: ["--session", file],
      sessionId: id,
    });
    // Caller without an id still resumes the file (the header carries the id).
    assert.deepEqual(await resolveSessionLaunch({ sessionFile: file }), { args: ["--session", file], sessionId: id });
    assert.deepEqual(readPiSessionHeader(file), { id, cwd: "/tmp/proj" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSessionLaunch：缺失/无头/串号文件直接抛错（绝不静默起空上下文 agent）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-launch-bad-"));
  try {
    await assert.rejects(() => resolveSessionLaunch({ sessionId: "x", sessionFile: join(dir, "missing.jsonl") }), /not found/);
    const headerless = join(dir, "tail.jsonl");
    writeFileSync(headerless, JSON.stringify({ type: "message", id: "m1" }) + "\n");
    await assert.rejects(() => resolveSessionLaunch({ sessionFile: headerless }), /missing "session" header/);
    const ok = join(dir, "ok.jsonl");
    writeFileSync(ok, JSON.stringify({ type: "session", version: 3, id: "a", cwd: "/tmp" }) + "\n");
    await assert.rejects(() => resolveSessionLaunch({ sessionId: "b", sessionFile: ok }), /id mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSessionLaunch：新会话（未给 id）铸造 id 走 --session-id；显式 allowFreshId 才允许带 id 新建", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sessions-"));
  try {
    assert.deepEqual(
      await resolveSessionLaunch({ sessionId: "abc", sessionsRoot: root, allowFreshId: true }),
      { args: ["--session-id", "abc"], sessionId: "abc" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const minted = await resolveSessionLaunch({});
  assert.equal(minted.args[0], "--session-id");
  assert.match(minted.args[1], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(minted.sessionId, minted.args[1]);
});

// ── id-only resume: search every project dir before pi guesses ─────────────
// Regression: the host (wrapper restore / TUI bridge) passes only the id while the file
// sits in a legacy (home-stripped) project dir. pi searches the dir it derives from cwd,
// misses, and creates an empty same-id session. The scan finds the real file by header id.

function sessionFile(dir, { id, ts = "2026-11-29T05-00-00-000Z", header = true, body = 1 }) {
  const mkdirp = (p) => mkdirSync(p, { recursive: true });
  mkdirp(dir);
  const file = join(dir, `${ts}_${id}.jsonl`);
  const lines = header ? [JSON.stringify({ type: "session", version: 3, id, timestamp: ts, cwd: "/tmp/proj" })] : [];
  for (let i = 0; i < body; i++) lines.push(JSON.stringify({ type: "message", id: `m${i}`, parentId: i ? `m${i - 1}` : null }));
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

test("findPiSessionFilesById：跨项目目录按 id 找文件（有无 header 都报）", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sessions-"));
  try {
    const id = "22222222-2222-4222-8222-222222222222";
    const real = sessionFile(join(root, "-workspace-proj"), { id });
    const tail = sessionFile(join(root, "--home-w-u--proj--"), { id, header: false, ts: "2026-11-29T06-00-00-000Z" });
    const other = sessionFile(join(root, "-workspace-proj"), { id: "33333333-3333-4333-8333-333333333333" });
    const found = (await findPiSessionFilesById(root, id)).map((c) => c.file).sort();
    assert.deepEqual(found, [real, tail].sort());
    assert.ok(!found.includes(other));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSessionLaunch：只给 id 时用全目录扫描到的真身 --session <path>", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sessions-"));
  try {
    const id = "44444444-4444-4444-8444-444444444444";
    const real = sessionFile(join(root, "-workspace-proj"), { id });
    // A headerless tail in the canonical dir is bigger/newer — still not authoritative.
    const tail = sessionFile(join(root, "--home-w-u--proj--"), { id, header: false, ts: "2026-11-29T06-00-00-000Z", body: 5 });
    assert.ok(tail);
    assert.deepEqual(await resolveSessionLaunch({ sessionId: id, sessionsRoot: root }), {
      args: ["--session", real],
      sessionId: id,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSessionLaunch：只有无头尾巴时拒绝启动（绝不 append 隐形半截历史）", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sessions-"));
  try {
    const id = "55555555-5555-4555-8555-555555555555";
    sessionFile(join(root, "--home-w-u--proj--"), { id, header: false });
    await assert.rejects(() => resolveSessionLaunch({ sessionId: id, sessionsRoot: root }), /only headerless/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSessionLaunch：同 id 多份真身 → 选最大的（重复文件不静默）", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sessions-"));
  try {
    const id = "66666666-6666-4666-8666-666666666666";
    sessionFile(join(root, "-workspace-a"), { id, body: 1 });
    const big = sessionFile(join(root, "-workspace-b"), { id, ts: "2026-11-28T00-00-00-000Z", body: 50 });
    assert.deepEqual(await resolveSessionLaunch({ sessionId: id, sessionsRoot: root }), {
      args: ["--session", big],
      sessionId: id,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSessionLaunch：按 id 找不到文件直接报错（--session-id 回退会让 pi 再造一个空壳）", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sessions-"));
  try {
    await assert.rejects(
      () => resolveSessionLaunch({ sessionId: "abc", sessionsRoot: root }),
      /refusing to resume abc: no session file/,
    );
    // Explicit opt-in for a genuinely NEW session that already has an id.
    assert.deepEqual(await resolveSessionLaunch({ sessionId: "abc", sessionsRoot: root, allowFreshId: true }), {
      args: ["--session-id", "abc"],
      sessionId: "abc",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── remote queue image awareness (mirror hints + flags + export) ──────────────
// pi's queue_update frames report text only, but steer/follow_up/prompt frames
// carry images and the child delivers them when the entry drains. The handle
// records image hints before queueable frames (FIFO, pi-web core semantics),
// keeps them attached to mirror entries, projects parallel *HasImages arrays on
// every queue result, enriches queue_update frames, and serves export_queue with
// images so the queue panel's attachment viewer works on spawn sessions too.
const IMG = { type: "image", data: "aGk=", mimeType: "image/png" };

test("queue 图片感知：queued prompt 的图片进镜像（flags/export/帧富化）", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-queue-img", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  const p = h.prompt("带图消息", { images: [IMG], streamingBehavior: "followUp" });
  await later();
  const promptFrame = child.frames().find((f) => f.type === "prompt");
  assert.ok(promptFrame, "应发 prompt 帧");
  assert.deepEqual(promptFrame.images, [IMG], "图片应随帧转发给子进程");
  // queue_update lands before the response: the mirror consumed the hint via its FIFO
  feed(h, { type: "queue_update", steering: [], followUp: ["带图消息"] });
  await later();
  feedResponse(h, promptFrame.id, { disposition: "queued" });
  assert.deepEqual(await p, { queued: true });

  const list = await h.queueManage({ action: "list" });
  assert.deepEqual(list.followUp, ["带图消息"]);
  assert.deepEqual(list.followUpHasImages, [true], "list 应携带图片标记");
  assert.deepEqual(list.steeringHasImages, []);

  const exported = await h.queueExport();
  assert.equal(exported.live.length, 1);
  assert.equal(exported.live[0].kind, "followUp");
  assert.deepEqual(exported.live[0].images, [IMG], "export 应带图片数据（附件查看器取图路径）");

  const qu = events.find((e) => e.type === "queue_update");
  assert.ok(qu, "queue_update 应外发");
  assert.deepEqual(qu.followUpHasImages, [true], "外发帧应富化图片标记");
});

test("queue 图片感知：started（未入队）回收未消耗的 hint", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-queue-started", child);
  const p = h.prompt("直接开跑", { images: [IMG], streamingBehavior: "followUp" });
  await later();
  const promptFrame = child.frames().find((f) => f.type === "prompt");
  feedResponse(h, promptFrame.id, { disposition: "started" });
  assert.equal(await p, undefined);
  // No queue_update fired -> the hint stayed unconsumed and must be dropped so a
  // later unrelated entry is never mislabelled
  feed(h, { type: "queue_update", steering: [], followUp: ["别的消息"] });
  await later();
  const list = await h.queueManage({ action: "list" });
  assert.deepEqual(list.followUp, ["别的消息"]);
  assert.deepEqual(list.followUpHasImages, [false], "误消耗的 hint 不得贴到无关条目上");
});

test("queue 图片感知：followUp 直发带图 + move 重注入保图", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-queue-move", child);
  const p = h.followUp("图二", [IMG]);
  await later();
  const fuFrame = child.frames().find((f) => f.type === "follow_up");
  assert.ok(fuFrame, "应发 follow_up 帧");
  assert.deepEqual(fuFrame.images, [IMG], "followUp 应把图片随帧转发");
  feed(h, { type: "queue_update", steering: [], followUp: ["图二"] });
  await later();
  feedResponse(h, fuFrame.id, { disposition: "queued" });
  await p;
  assert.deepEqual((await h.queueManage({ action: "list" })).followUpHasImages, [true]);

  const mv = h.queueManage({ action: "move", kind: "followUp", from: 0, to: 0 });
  await later();
  const clearFrame = child.frames().filter((f) => f.type === "clear_queue").pop();
  assert.ok(clearFrame, "move 应先 clear_queue");
  feedResponse(h, clearFrame.id, { steering: [], followUp: ["图二"] });
  await later();
  const reinject = child.frames().filter((f) => f.type === "follow_up" && f.message === "图二").pop();
  assert.ok(reinject, "清出的条目应重注入");
  assert.deepEqual(reinject.images, [IMG], "重注入应携带镜像里的图片（move 不丢图）");
  feedResponse(h, reinject.id, { disposition: "queued" });
  feed(h, { type: "queue_update", steering: [], followUp: ["图二"] });
  await later();
  const result = await mv;
  assert.deepEqual(result.followUp, ["图二"]);
  assert.deepEqual(result.followUpHasImages, [true]);
});

test("extension_ui one-way frames: notify / setStatus / setTitle reach the page", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "ui-oneway", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  feed(h, { type: "extension_ui_request", id: "n-1", method: "notify", message: "vault commands (usage)", notifyType: "info" });
  feed(h, { type: "extension_ui_request", id: "s-1", method: "setStatus", statusKey: "plan", statusText: "planning" });
  feed(h, { type: "extension_ui_request", id: "t-1", method: "setTitle", title: "A session" });
  await later();
  const oneWay = events.filter((e) => e.type === "extension_ui_request" && e.method !== undefined);
  assert.deepEqual(
    oneWay.map((e) => [e.method, e.id]),
    [["notify", "n-1"], ["setStatus", "s-1"], ["setTitle", "t-1"]],
    "every one-way UI frame is forwarded (notify carries a command's output)",
  );
  assert.equal(oneWay[0].message, "vault commands (usage)");
  assert.equal(oneWay[1].statusKey, "plan");
});

test("get_argument_completions: the child answers over the UI socket", async () => {
  const { connect } = await import("node:net");
  const { tmpdir } = await import("node:os");
  const { rmSync } = await import("node:fs");
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "ui-args", child);
  const path = join(tmpdir(), `aiti-ui-args-${process.pid}-${Date.now().toString(16)}.sock`);
  h.attachUiBridgeServer(path);
  const seen = [];
  const sock = connect(path);
  let buf = "";
  sock.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      // A connection that takes the "pi" slot gets a ui_replay_open on connect
      // (the host asking the child to replay open cards). It is not an answer to
      // the ask below — a stock child plugin ignores it too.
      if (msg.type === "ui_replay_open") continue;
      seen.push(msg);
      if (msg.type === "ui_rpc_request") {
        sock.write(JSON.stringify({ type: "ui_rpc_result", id: msg.id, items: [{ value: "list", label: "list — aliases" }] }) + "\n");
      }
    }
  });
  await new Promise((resolve) => sock.once("connect", resolve));
  const items = await h.getArgumentCompletions("vault", "l");
  sock.end();
  rmSync(path, { force: true });
  // The handle owns the listening socket: dispose must close it (the production
  // leak this guards against is one listening unix socket per stopped session).
  await h.dispose();
  assert.deepEqual(items, [{ value: "list", label: "list — aliases" }]);
  assert.equal(seen[0].type, "ui_rpc_request");
  assert.equal(seen[0].method, "get_argument_completions");
  assert.equal(seen[0].name, "vault");
  assert.equal(seen[0].prefix, "l");
});

test("ui socket: a peer host's ui_rpc_request is proxied to the child connection", async () => {
  const { connect } = await import("node:net");
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "ui-args-peer-proxy", child);
  const path = join(tmpdir(), `aiti-ui-peer-proxy-${process.pid}-${Date.now().toString(16)}.sock`);
  h.attachUiBridgeServer(path);
  // The child (pi) connects first: its first frame is an answer, so it classifies as pi.
  const childSock = connect(path);
  let cbuf = "";
  const childSeen = [];
  childSock.on("data", (chunk) => {
    cbuf += chunk.toString("utf8");
    let idx;
    while ((idx = cbuf.indexOf("\n")) >= 0) {
      const line = cbuf.slice(0, idx).trim();
      cbuf = cbuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "ui_replay_open") continue; // connect-time replay ask, not a forwarded request
      childSeen.push(msg);
      if (msg.type === "ui_rpc_request") {
        childSock.write(JSON.stringify({ type: "ui_rpc_result", id: msg.id, items: [{ value: "list" }] }) + "\n");
      }
    }
  });
  await new Promise((resolve) => childSock.once("connect", resolve));
  // A peer host connects second: its FIRST frame is ui_rpc_request (that is what
  // classifies it) — its ask must be proxied and its id preserved on the answer.
  const peerSock = connect(path);
  let pbuf = "";
  const peerAnswers = [];
  peerSock.on("data", (chunk) => {
    pbuf += chunk.toString("utf8");
    let idx;
    while ((idx = pbuf.indexOf("\n")) >= 0) {
      const line = pbuf.slice(0, idx).trim();
      pbuf = pbuf.slice(idx + 1);
      if (!line) continue;
      peerAnswers.push(JSON.parse(line));
    }
  });
  await new Promise((resolve) => peerSock.once("connect", resolve));
  peerSock.write(JSON.stringify({ type: "ui_rpc_request", id: "peer-1", method: "get_argument_completions", name: "vault", prefix: "li" }) + "\n");
  for (let i = 0; i < 100 && !peerAnswers.length; i += 1) await later();
  childSock.end();
  peerSock.end();
  rmSync(path, { force: true });
  await h.dispose();
  assert.equal(peerAnswers[0]?.id, "peer-1", "the answer carries the peer's own request id");
  assert.deepEqual(peerAnswers[0]?.items, [{ value: "list" }]);
  // The forwarded ask reached the child under an internal id (not the peer's).
  assert.equal(childSeen[0]?.type, "ui_rpc_request");
  assert.notEqual(childSeen[0]?.id, "peer-1");
  assert.equal(childSeen[0]?.name, "vault");
  assert.equal(childSeen[0]?.prefix, "li");
});

test("get_argument_completions: an attach facade reaches the spawn host's socket as a peer", async () => {
  const { createServer } = await import("node:net");
  // Fake spawn host: owns the ui socket server and answers forwarded asks the way
  // the real child connection would.
  const path = join(tmpdir(), `aiti-ui-peerhost-${process.pid}-${Date.now().toString(16)}.sock`);
  const spawnHost = createServer((c) => {
    let b = "";
    c.on("data", (chunk) => {
      b += chunk.toString("utf8");
      let idx;
      while ((idx = b.indexOf("\n")) >= 0) {
        const line = b.slice(0, idx).trim();
        b = b.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.type === "ui_rpc_request") {
          c.write(JSON.stringify({ type: "ui_rpc_result", id: msg.id, items: [{ value: "landing" }] }) + "\n");
        }
      }
    });
  });
  await new Promise((resolve) => spawnHost.listen(path, resolve));
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "ui-args-attach-peer", child);
  // Simulate the attach facade: no uiServer of our own, the spawn host's socket
  // path comes from the registry entry (assigned here directly).
  h.uiPeerPath = path;
  const items = await h.getArgumentCompletions("vault", "land");
  spawnHost.close();
  rmSync(path, { force: true });
  await h.dispose();
  assert.deepEqual(items, [{ value: "landing" }]);
});

test("ui socket: a peer that won the empty slot is corrected by its first frame", async () => {
  const { connect } = await import("node:net");
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "ui-args-peer-race", child);
  const path = join(tmpdir(), `aiti-ui-peer-race-${process.pid}-${Date.now().toString(16)}.sock`);
  h.attachUiBridgeServer(path);
  // The peer connects FIRST (the real child is away — e.g. the spawn host just died
  // and this instance took the listen over). It opens with ui_rpc_request.
  const peerSock = connect(path);
  let pbuf = "";
  const peerAnswers = [];
  peerSock.on("data", (chunk) => {
    pbuf += chunk.toString("utf8");
    let idx;
    while ((idx = pbuf.indexOf("\n")) >= 0) {
      const line = pbuf.slice(0, idx).trim();
      pbuf = pbuf.slice(idx + 1);
      if (!line) continue;
      const frame = JSON.parse(line);
      if (frame.type === "ui_replay_open") continue; // the slot winner is asked to replay cards first
      peerAnswers.push(frame);
    }
  });
  await new Promise((resolve) => peerSock.once("connect", resolve));
  peerSock.write(JSON.stringify({ type: "ui_rpc_request", id: "race-1", method: "get_argument_completions", name: "vault", prefix: "lo" }) + "\n");
  for (let i = 0; i < 100 && !peerAnswers.length; i += 1) await later();
  assert.equal(peerAnswers[0]?.id, "race-1");
  assert.deepEqual(peerAnswers[0]?.items, null, "nobody answers yet (no child connected) — the ask is proxied to null");
  // The slot must be free again: when the child now connects (silent) it becomes
  // the uiClient, and a real completions ask reaches it.
  const childSock = connect(path);
  let cbuf = "";
  const childSeen = [];
  childSock.on("data", (chunk) => {
    cbuf += chunk.toString("utf8");
    let idx;
    while ((idx = cbuf.indexOf("\n")) >= 0) {
      const line = cbuf.slice(0, idx).trim();
      cbuf = cbuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "ui_replay_open") continue; // connect-time replay ask, not a forwarded request
      childSeen.push(msg);
      if (msg.type === "ui_rpc_request") {
        childSock.write(JSON.stringify({ type: "ui_rpc_result", id: msg.id, items: [{ value: "lock" }] }) + "\n");
      }
    }
  });
  await new Promise((resolve) => childSock.once("connect", resolve));
  const items = await h.getArgumentCompletions("vault", "lo");
  childSock.end();
  peerSock.end();
  rmSync(path, { force: true });
  await h.dispose();
  assert.deepEqual(items, [{ value: "lock" }], "the corrected slot routes the ask to the real child");
  assert.equal(childSeen[0]?.name, "vault");
});

test("takeOverUiBridgeServer: a stale socket file is cleaned and the listen succeeds", async () => {
  const { connect } = await import("node:net");
  const { unlinkSync } = await import("node:fs");
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "ui-args-takeover", child);
  const path = join(tmpdir(), `aiti-ui-takeover-${process.pid}-${Date.now().toString(16)}.sock`);
  // Leftover of a dead spawn host: a socket file nobody listens on.
  writeFileSync(path, "");
  h.takeOverUiBridgeServer(path);
  // The child (pi) reconnects to the new server and answers the ask.
  const childSock = connect(path);
  let cbuf = "";
  childSock.on("data", (chunk) => {
    cbuf += chunk.toString("utf8");
    let idx;
    while ((idx = cbuf.indexOf("\n")) >= 0) {
      const line = cbuf.slice(0, idx).trim();
      cbuf = cbuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "ui_rpc_request") {
        childSock.write(JSON.stringify({ type: "ui_rpc_result", id: msg.id, items: [{ value: "list" }] }) + "\n");
      }
    }
  });
  await new Promise((resolve) => childSock.once("connect", resolve));
  const items = await h.getArgumentCompletions("vault", "l");
  childSock.end();
  try { unlinkSync(path); } catch {}
  await h.dispose();
  assert.deepEqual(items, [{ value: "list" }], "the taken-over listen serves the child like a fresh spawn");
});

// ── reasoning level (2026-12-07) ──────────────────────────────────────────────
// The host's get_state projection used to hardcode thinkingLevel "off" for every
// handle-backed session, so switching sessions reset the composer to off while the
// child agent still ran at its restored level (max). The handle now carries the level
// pi reports: the warm-up/get_state read (a resumed child never re-announces it) and
// every thinking_level_changed frame (post-clamp truth).

test("思考级别：get_state 预热回填 → thinking_level_changed 覆盖 → setThinkingLevel 乐观更新", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "tthink", child);
  assert.equal(h.getThinkingLevel(), undefined, "预热前未知（宿主不编造 off）");

  // whenReady -> refreshContextUsage: get_state fills the restored level back in  // cjk-ok
  await later(340);
  const gs = child.frames().find((f) => f.type === "get_state");
  assert.ok(gs, "whenReady 后应有 get_state 预热");
  feedResponse(h, gs.id, { model: { id: "m", provider: "p", contextWindow: 100_000 }, thinkingLevel: "max" });
  await later(40);
  assert.equal(h.getThinkingLevel(), "max", "恢复出来的级别来自 get_state");

  // pi emits thinking_level_changed on every change (including clamped results)  // cjk-ok
  feed(h, { type: "thinking_level_changed", level: "high" });
  await later();
  assert.equal(h.getThinkingLevel(), "high", "事件链覆盖预热值");

  // User picks: optimistic first (the host reads correctly immediately), the child corrects the clamped value later  // cjk-ok
  h.setThinkingLevel("xhigh");
  assert.equal(h.getThinkingLevel(), "xhigh");
  assert.equal(child.frames().at(-1).type, "set_thinking_level");
  assert.equal(child.frames().at(-1).level, "xhigh");
  feed(h, { type: "thinking_level_changed", level: "high" });
  await later();
  assert.equal(h.getThinkingLevel(), "high", "clamp 结果以子进程为准");
});

test("ui relay：手说 uiRelay 的子进程才走 ch5（旧 wrapper 仍归 socket 路径）", () => {
  const ui = new PassThrough();
  const writeUi = () => true;
  assert.ok(uiRelaySurfaceOf({ uiRelay: true, ui, writeUi }), "relay surface");
  assert.equal(uiRelaySurfaceOf({ uiRelay: false, ui, writeUi }), null, "no bit → direct socket");
  assert.equal(uiRelaySurfaceOf({ uiRelay: undefined, ui, writeUi }), null, "older wrapper has no bit");
  assert.equal(uiRelaySurfaceOf({ uiRelay: true, writeUi }), null, "bit without a stream");
  assert.equal(uiRelaySurfaceOf({ uiRelay: true, ui }), null, "bit without a writer");
  assert.equal(uiRelaySurfaceOf(null), null);
  const surface = uiRelaySurfaceOf({ uiRelay: true, ui, writeUi });
  assert.equal(surface.ui, ui);
  assert.equal(typeof surface.writeUi, "function");
});

test("ui relay：工具结束后的 custom 卡不再计入待答，也不再被 UI journal 重放复活", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-stale-card", child);
  const ui = new PassThrough();
  const written = [];
  h.attachUiBridgeRelay({ ui, writeUi: (b) => { written.push(String(b)); return true; } });
  const events = [];
  h.subscribe((e) => events.push(e));
  const openFrame = (id) => JSON.stringify({ type: "extension_ui_request", id, method: "custom", lines: ["q"], toolCallId: "call-1", toolName: "ask_user" }) + "\n";

  feed(h, { type: "tool_execution_start", toolCallId: "call-1", toolName: "ask_user" });
  ui.write(openFrame("ui-1"));
  await later();
  assert.deepEqual(h.pendingUiTools().map((t) => t.name), ["ask_user"], "a card parked on a running tool counts");

  feed(h, { type: "tool_execution_end", toolCallId: "call-1", toolName: "ask_user", result: { content: [] } });
  await later();
  assert.deepEqual(h.pendingUiTools(), [], "the tool ended: its card is not pending anymore");
  assert.ok(
    events.some((e) => e.type === "extension_ui_request" && e.id === "ui-1" && e.closed === true),
    "pages are told to close the card",
  );

  // A host restart replays the wrapper's UI journal: the old open frame arrives again.
  ui.write(openFrame("ui-1"));
  await later();
  assert.deepEqual(h.pendingUiTools(), [], "a replayed card of an ended tool is refused");
  assert.ok(written.join("").includes("\"kind\":\"result\""), "the child is told to settle the card");
  await h.dispose();
});

// ── compaction parking (parity with the in-process wrapper) ───────────────────
const COMPACTION_REFUSAL = "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";

test("compaction parking: prompts park, merge into the queue view, and flush FIFO at compaction_end", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-compaction-park", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  feed(h, { type: "compaction_start", reason: "manual" });
  await later();
  assert.equal(h.isCompacting(), true);
  assert.equal(h.isRunning(), true, "compaction keeps the handle busy");

  const p1 = h.prompt("first", { streamingBehavior: "followUp", images: [IMG] });
  await later();
  let prompts = child.frames().filter((f) => f.type === "prompt");
  assert.equal(prompts.length, 1);
  feed(h, { id: prompts[0].id, type: "response", command: "prompt", success: false, error: COMPACTION_REFUSAL });
  assert.deepEqual(await p1, { queued: true }, "a parked prompt is acked as queued");

  const p2 = h.prompt("second", { streamingBehavior: "followUp" });
  await later();
  prompts = child.frames().filter((f) => f.type === "prompt");
  assert.equal(prompts.length, 2);
  feed(h, { id: prompts[1].id, type: "response", command: "prompt", success: false, error: COMPACTION_REFUSAL });
  assert.deepEqual(await p2, { queued: true });

  const list = await h.queueManage({ action: "list" });
  assert.deepEqual(list.followUp, ["first", "second"]);
  assert.deepEqual(list.followUpHasImages, [true, false]);
  assert.deepEqual(list.steering, []);
  const parkedUpdate = events.filter((e) => e.type === "queue_update").at(-1);
  assert.deepEqual(parkedUpdate.followUp, ["first", "second"], "queue_update shows the parked rows");
  assert.deepEqual(parkedUpdate.followUpHasImages, [true, false]);
  const exported = h.queueExport();
  assert.deepEqual(exported.live.map((e) => [e.kind, e.text]), [["followUp", "first"], ["followUp", "second"]]);

  feed(h, { type: "compaction_end", reason: "manual", result: {}, aborted: false, willRetry: false });
  await later();
  prompts = child.frames().filter((f) => f.type === "prompt");
  assert.equal(prompts.length, 3, "the first parked prompt goes out at compaction_end");
  assert.equal(prompts[2].message, "first");
  assert.equal(prompts[2].streamingBehavior, "followUp");
  assert.deepEqual(prompts[2].images, [IMG], "parked images ride along on delivery");
  feed(h, { type: "queue_update", steering: [], followUp: ["first"] });
  feedResponse(h, prompts[2].id, { disposition: "queued" });
  await later();
  prompts = child.frames().filter((f) => f.type === "prompt");
  assert.equal(prompts.length, 4, "the next parked prompt follows after the first is accepted");
  assert.equal(prompts[3].message, "second");
  assert.equal(prompts[3].streamingBehavior, "followUp");
  feed(h, { type: "queue_update", steering: [], followUp: ["first", "second"] });
  feedResponse(h, prompts[3].id, { disposition: "queued" });
  await later();

  const after = await h.queueManage({ action: "list" });
  assert.deepEqual(after.followUp, ["first", "second"], "delivered rows now live in the child queue, not parked");
  assert.equal(h.isCompacting(), false);
});

test("compaction parking: Recall returns parked texts and images, and a plain prompt settles with prompt_done", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-compaction-recall", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  feed(h, { type: "compaction_start", reason: "manual" });
  await later();
  const p = h.prompt("with-image", { images: [IMG] });
  await later();
  const promptFrame = child.frames().find((f) => f.type === "prompt");
  feed(h, { id: promptFrame.id, type: "response", command: "prompt", success: false, error: COMPACTION_REFUSAL });
  assert.deepEqual(await p, { queued: true });

  const list = await h.queueManage({ action: "list" });
  assert.deepEqual(list.steering, ["with-image"], "a plain parked prompt is a steer row");
  assert.deepEqual(list.steeringHasImages, [true]);

  const clearing = h.queueManage({ action: "clear" });
  await later();
  const clearFrame = child.frames().find((f) => f.type === "clear_queue");
  assert.ok(clearFrame, "clear still clears the child queue");
  feedResponse(h, clearFrame.id, { steering: [], followUp: [] });
  const cleared = await clearing;
  assert.deepEqual(cleared.steering, ["with-image"]);
  assert.deepEqual(cleared.followUp, []);
  assert.deepEqual(cleared.images.map((im) => [im.data, im.mimeType]), [[IMG.data, IMG.mimeType]]);
  assert.ok(events.some((e) => e.type === "prompt_done" && e.aborted === true), "the plain prompt's client is released");
  assert.deepEqual((await h.queueManage({ action: "list" })).steering, []);

  feed(h, { type: "compaction_end", reason: "manual", result: {}, aborted: false, willRetry: false });
  await later();
  assert.equal(child.frames().filter((f) => f.type === "prompt").length, 1, "nothing flushes after Recall");
});

test("compaction parking: Stop keeps the parked prompt queued and compaction_end does not deliver it", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-compaction-abort", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  feed(h, { type: "compaction_start", reason: "manual" });
  await later();
  const p = h.prompt("held", { streamingBehavior: "followUp" });
  await later();
  const promptFrame = child.frames().find((f) => f.type === "prompt");
  feed(h, { id: promptFrame.id, type: "response", command: "prompt", success: false, error: COMPACTION_REFUSAL });
  assert.deepEqual(await p, { queued: true });

  const aborting = h.abort();
  await later();
  const clearFrame = child.frames().find((f) => f.type === "clear_queue");
  assert.ok(clearFrame, "abort clears the child queue first");
  feedResponse(h, clearFrame.id, { steering: [], followUp: [] });
  await later();
  const abortFrame = child.frames().find((f) => f.type === "abort");
  assert.ok(abortFrame, "abort reaches the child");
  feedResponse(h, abortFrame.id, {});
  await later();
  const reinject = child.frames().find((f) => f.type === "follow_up");
  assert.ok(reinject, "Stop re-seats the parked prompt into the child queue");
  assert.equal(reinject.message, "held");
  feed(h, { type: "queue_update", steering: [], followUp: ["held"] });
  feedResponse(h, reinject.id, { disposition: "queued" });
  assert.equal(await aborting, undefined, "Stop returns nothing for the composer");

  feed(h, { type: "compaction_end", reason: "manual", result: {}, aborted: true, willRetry: false });
  await later();
  assert.equal(child.frames().filter((f) => f.type === "prompt").length, 1, "Stop must not deliver the kept prompt");
  const list = await h.queueManage({ action: "list" });
  assert.deepEqual(list.followUp, ["held"]);
  assert.deepEqual(list.followUpHasImages, [false]);
  assert.ok(events.filter((e) => e.type === "queue_update").every((e) => e.steering.length + e.followUp.length > 0),
    "the clear/re-seat round trip is withheld; the page only sees the final queue snapshot");
});

test("Stop keeps the child queue (texts and images) and does not start a run", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-stop-keep-queue", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  const steerImg = { type: "image", data: "aGk=", mimeType: "image/png" };
  const followImg = { type: "image", data: "eHg=", mimeType: "image/jpeg" };
  const p1 = h.prompt("s1", { images: [steerImg], streamingBehavior: "steer" });
  await later();
  const f1 = child.frames().find((f) => f.type === "prompt");
  feed(h, { type: "queue_update", steering: ["s1"], followUp: [] });
  feedResponse(h, f1.id, { disposition: "queued" });
  assert.deepEqual(await p1, { queued: true });
  const p2 = h.prompt("f1", { images: [followImg], streamingBehavior: "followUp" });
  await later();
  const f2 = child.frames().filter((f) => f.type === "prompt")[1];
  feed(h, { type: "queue_update", steering: ["s1"], followUp: ["f1"] });
  feedResponse(h, f2.id, { disposition: "queued" });
  assert.deepEqual(await p2, { queued: true });

  events.length = 0;
  const aborting = h.abort();
  await later();
  const clearFrame = child.frames().find((f) => f.type === "clear_queue");
  assert.ok(clearFrame, "abort clears the child queue first");
  feed(h, { type: "queue_update", steering: [], followUp: [] });
  feedResponse(h, clearFrame.id, { steering: ["s1"], followUp: ["f1"] });
  await later();
  const abortFrame = child.frames().find((f) => f.type === "abort");
  assert.ok(abortFrame, "abort reaches the child");
  feedResponse(h, abortFrame.id, {});
  await later();
  const steerFrame = child.frames().find((f) => f.type === "steer");
  assert.ok(steerFrame, "the kept steer goes back into the child queue");
  assert.equal(steerFrame.message, "s1");
  assert.deepEqual(steerFrame.images, [steerImg]);
  feed(h, { type: "queue_update", steering: ["s1"], followUp: [] });
  feedResponse(h, steerFrame.id, { disposition: "queued" });
  await later();
  const followFrame = child.frames().find((f) => f.type === "follow_up");
  assert.ok(followFrame, "the kept follow-up goes back into the child queue");
  assert.equal(followFrame.message, "f1");
  assert.deepEqual(followFrame.images, [followImg]);
  feed(h, { type: "queue_update", steering: ["s1"], followUp: ["f1"] });
  feedResponse(h, followFrame.id, { disposition: "queued" });
  assert.equal(await aborting, undefined, "Stop returns nothing for the composer");
  await later();

  assert.equal(child.frames().filter((f) => f.type === "prompt").length, 2, "Stop starts no new run");
  const list = await h.queueManage({ action: "list" });
  assert.deepEqual(list.steering, ["s1"]);
  assert.deepEqual(list.followUp, ["f1"]);
  assert.deepEqual(list.steeringHasImages, [true]);
  assert.deepEqual(list.followUpHasImages, [true]);
  const exported = await h.queueExport();
  const exportedImages = exported.live.map((e) => [e.kind, e.text, e.images]);
  assert.deepEqual(exportedImages, [
    ["steer", "s1", [steerImg]],
    ["followUp", "f1", [followImg]],
  ]);
  const updates = events.filter((e) => e.type === "queue_update");
  assert.ok(updates.length > 0);
  assert.ok(updates.every((e) => e.steering.length + e.followUp.length > 0),
    "the clear/re-seat round trip is withheld; the page only sees the final queue snapshot");
});

test("compaction parking: a refusal after compaction_end probes state and flushes immediately", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-compaction-late", child);
  const p = h.prompt("late", { streamingBehavior: "followUp" });
  await later();
  let prompts = child.frames().filter((f) => f.type === "prompt");
  assert.equal(prompts.length, 1);
  feed(h, { id: prompts[0].id, type: "response", command: "prompt", success: false, error: COMPACTION_REFUSAL });
  assert.deepEqual(await p, { queued: true });
  await later();
  const stateFrame = child.frames().find((f) => f.type === "get_state");
  assert.ok(stateFrame, "a refusal with no observed compaction_start asks the child for its state");
  feedResponse(h, stateFrame.id, { isCompacting: false });
  await later();
  prompts = child.frames().filter((f) => f.type === "prompt");
  assert.equal(prompts.length, 2, "the parked prompt is delivered right away when the child is no longer compacting");
  assert.equal(prompts[1].message, "late");
  feedResponse(h, prompts[1].id, { disposition: "started" });
  await later();
});
