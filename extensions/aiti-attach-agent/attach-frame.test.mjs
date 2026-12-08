/**
 * aiti-attach-agent — 帧协议单测（D6）：NDJSON 帧分发 / 请求-应答关联 / 桥转发回包。
 *
 * attach 协议（socket NDJSON）：{id,type:"response",success,data|error} 关联 pending；
 * 无 id 的 type 帧透传为事件（agent_settled/agent_end 复位 running；model_select 更新模型）；
 * {type:"aiti_bridge_req"} 反向转发到进程内桥（无桥时回 error 帧）。
 * 直驱私有 onLine + 假 socket（不入网），不测 connect()/注册表（fs/网络面）。
 *
 * Run: node --experimental-strip-types --test pi-web-ext/aiti-attach-agent/attach-frame.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { AttachSessionHandle } = await import("./index.ts");

/** 假 socket + 事件捕获（不 connect；aliveFlag 手动置位模拟已连）。 */
function makeHandle() {
  const h = new AttachSessionHandle("attach-test", "/tmp/nonexistent.sock", "/tmp");
  const socketWrites = [];
  h.socket = { write: (s) => { socketWrites.push(s); return true; }, destroyed: false };
  h.aliveFlag = true;
  const events = [];
  h.subscribe((e) => events.push(e));
  const onLine = (obj) => h.onLine(typeof obj === "string" ? obj : JSON.stringify(obj));
  return { h, events, socketWrites, onLine };
}

test("请求-应答关联：request → response 帧按 id resolve", async () => {
  const { h, socketWrites, onLine } = makeHandle();
  const p = h.request({ type: "get_state" });
  assert.ok(socketWrites.length === 1, "request 应写一帧");
  const sent = JSON.parse(socketWrites[0]);
  assert.equal(sent.type, "get_state");
  assert.ok(sent.id, "帧带请求 id");
  onLine({ id: sent.id, type: "response", success: true, data: { model: { id: "m1", provider: "pi" } } });
  const state = await p;
  assert.deepEqual(state, { model: { id: "m1", provider: "pi" } });
});

test("请求-应答关联：success:false → reject（错误透传）", async () => {
  const { h, socketWrites, onLine } = makeHandle();
  const p = h.request({ type: "compact" }).catch((e) => e);
  const sent = JSON.parse(socketWrites[0]);
  onLine({ id: sent.id, type: "response", success: false, error: "not supported" });
  const err = await p;
  assert.match(String(err.message), /not supported/);
});

test("事件帧透传：agent_settled 复位 running；model_select 更新模型", () => {
  const { h, events, onLine } = makeHandle();
  h.running = true;
  onLine({ type: "agent_settled", stopReason: "end_turn" });
  assert.equal(h.isRunning(), false);
  onLine({ type: "model_select", model: { id: "glm-5.3", provider: "pi" } });
  assert.deepEqual(h.getModel(), { id: "glm-5.3", provider: "pi" });
  assert.ok(events.some((e) => e.type === "agent_settled"));
  assert.ok(events.some((e) => e.type === "model_select"));
});

test("连接播种：get_state.isStreaming=true → running 置位（运行中打开会话不误判空闲）", async () => {
  // 根因（2026-09-14 实测）：fork 子代理/外部 worker 长工具执行中，pi-web 新建 attach
  // handle 只播种 model，running 靠后续 agent_start/end 事件维护——连接后到下个
  // agent_start 之前恒 false，同一会话【左侧桥 watcher 亮、右侧消息窗显示空闲】。
  const { h, socketWrites, onLine } = makeHandle();
  const p = h.refreshModelSnapshot();
  assert.ok(socketWrites.length === 1, "connect 播种应发 get_state");
  const sent = JSON.parse(socketWrites[0]);
  assert.equal(sent.type, "get_state");
  onLine({ id: sent.id, type: "response", success: true, data: { model: { id: "m2", provider: "pi" }, isStreaming: true } });
  await p;
  assert.equal(h.isRunning(), true);
  assert.deepEqual(h.getModel(), { id: "m2", provider: "pi" });
});

test("连接播种：get_state.isStreaming=false → 不置 running（空闲不误亮）", async () => {
  const { h, socketWrites, onLine } = makeHandle();
  const p = h.refreshModelSnapshot();
  const sent = JSON.parse(socketWrites[0]);
  onLine({ id: sent.id, type: "response", success: true, data: { isStreaming: false } });
  await p;
  assert.equal(h.isRunning(), false);
});

test("迟到/已取消响应 → 静默丢弃（不误派发为事件）", () => {
  const { events, onLine } = makeHandle();
  onLine({ id: "ghost-1", type: "response", success: true, data: {} });
  assert.deepEqual(events, [], "无 pending 的 response 帧不得进事件流");
});

test("aiti_bridge_req 反向转发：无进程内桥 → 结构化失败回包（success:true + data.ok:false）", async () => {
  const { socketWrites, onLine } = makeHandle();
  onLine({ id: "br-1", type: "aiti_bridge_req", tool: "aiti_inbox", args: {} });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(socketWrites.length >= 1, "应回包");
  const reply = JSON.parse(socketWrites.at(-1));
  assert.equal(reply.id, "br-1");
  assert.equal(reply.type, "response");
  assert.equal(reply.success, true, "传输层恒 success（错误结构化进 data）");
  assert.equal(reply.data?.ok, false);
  assert.match(String(reply.data?.error), /no in-process aiti bridge/);
});

test("queueManage(list)：get_state 排队文本透传（followUp 回显修复，2026-10-10）", async () => {
  const { h, socketWrites, onLine } = makeHandle();
  const p = h.queueManage({ action: "list" });
  const sent = JSON.parse(socketWrites.at(-1));
  assert.equal(sent.type, "get_state", "list 走 get_state（桥镜像数据源）");
  onLine({
    id: sent.id, type: "response", success: true,
    data: { steering: ["先做 A"], followUp: ["排队回显验证", "第二条"] },
  });
  assert.deepEqual(await p, { steering: ["先做 A"], followUp: ["排队回显验证", "第二条"] });
});

test("queueManage(list)：缺字段/畸形载荷 → 空数组兜底（不炸 adapter get_state）", async () => {
  const { h, socketWrites, onLine } = makeHandle();
  const p = h.queueManage({ action: "list" });
  const sent = JSON.parse(socketWrites.at(-1));
  onLine({ id: sent.id, type: "response", success: true, data: { steering: "not-an-array", pendingMessageCount: 1 } });
  assert.deepEqual(await p, { steering: [], followUp: [] });
});

test("queueManage 变更动作 → 走 queue_manage 帧（与 in-process 后端同契约）", async () => {
  const { h, socketWrites, onLine } = makeHandle();
  // kind spelling: the host uses steer|followUp, the bridge normalizes to steering|followUp
  const p = h.queueManage({ action: "move", kind: "steer", from: 0, to: 1 });
  const sent = JSON.parse(socketWrites.at(-1));
  assert.equal(sent.type, "queue_manage");
  assert.deepEqual(sent.req, { action: "move", kind: "steering", from: 0, to: 1 });
  onLine({ id: sent.id, type: "response", success: true, data: { steering: ["b", "a"], followUp: [] } });
  assert.deepEqual(await p, { steering: ["b", "a"], followUp: [] });

  // clear: the bridge returns the text captured before clearing (pi-web core clearQueue contract)
  const cleared = h.queueManage({ action: "clear" });
  const clearFrame = JSON.parse(socketWrites.at(-1));
  assert.deepEqual(clearFrame.req, { action: "clear" });
  onLine({ id: clearFrame.id, type: "response", success: true, data: { steering: ["s1"], followUp: ["f1"] } });
  assert.deepEqual(await cleared, { steering: ["s1"], followUp: ["f1"] });

  // remove: the frame carries an index; the bridge replies with the entry (the host builds trash items from it)
  const removed = h.queueManage({ action: "remove", kind: "followUp", index: 2 });
  const removeFrame = JSON.parse(socketWrites.at(-1));
  assert.deepEqual(removeFrame.req, { action: "remove", kind: "followUp", index: 2 });
  onLine({
    id: removeFrame.id, type: "response", success: true,
    data: { steering: [], followUp: ["keep"], entry: { text: "gone" }, removed: { text: "gone" } },
  });
  assert.deepEqual(await removed, { steering: [], followUp: ["keep"], entry: { text: "gone" }, removed: { text: "gone" } });
});

test("queueManage 能力声明：steerQueueManage 置位（否则队列面板把 steering 行设为只读）", () => {
  const { h } = makeHandle();
  assert.equal(h.capabilities.steerQueueManage, true);
});

test("queueManage(list)：请求失败（TUI 卡死/桥抖动）→ 空数组兜底（不连坐 get_state）", async () => {
  const { h, socketWrites } = makeHandle();
  const p = h.queueManage({ action: "list" });
  const sent = JSON.parse(socketWrites.at(-1));
  // 模拟桥 15s 超时回绝（attach 请求失败 = reject）
  onLineReject(h, sent.id);
  assert.deepEqual(await p, { steering: [], followUp: [] });
});

/** 让 handle 对指定 id 的 pending 请求回绝（走 markDead 同款 reject 路径）。 */
function onLineReject(h, reqId) {
  // 直接往 pending 表灌 reject：等价于「bridge did not respond」超时路径
  const pending = h.pending?.get?.(reqId);
  if (pending) { h.pending.delete(reqId); pending.reject(new Error("[attach] bridge did not respond")); return; }
  // 退路：销毁 socket 触发 markDead 批量回绝
  h.markDead("test-timeout");
}

test("uiFrames: only answer-waiting component frames are kept for replay", () => {
  const { h, onLine } = makeHandle();
  onLine({ type: "extension_ui_request", id: "card-1", method: "custom", lines: ["pick one"] });
  // Notices are fire-and-forget: no close frame ever arrives, so keeping them
  // would grow the list for the whole session and pop stale cards on reconnect.
  onLine({ type: "extension_ui_request", id: "notice-1", method: "notify", message: "done", notifyType: "info" });
  onLine({ type: "extension_ui_request", id: "status-1", method: "setStatus", statusKey: "k", statusText: "busy" });
  assert.deepEqual(h.pendingExtensionUiFrames().map((f) => f.id), ["card-1"]);

  // An upsert of the same id replaces the frame; a close frame evicts it.
  onLine({ type: "extension_ui_request", id: "card-1", method: "custom", lines: ["pick one", "updated"] });
  const frames = h.pendingExtensionUiFrames();
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].lines, ["pick one", "updated"]);
  onLine({ type: "extension_ui_request", id: "card-1", method: "custom", lines: [], closed: true });
  assert.deepEqual(h.pendingExtensionUiFrames(), []);
});

test("UI 按键：接口名是 handleExtensionUiInput，帧走 extension_ui_input", async () => {
  // 能力的名字是 extensionUiInput，但 SessionHandle 上调的方法叫 handleExtensionUiInput。
  // 只按能力名写方法时，宿主的 capability 守门会在发帧前就拒掉，TUI attach 面板
  // 于是"按键全无反应"（spawn 侧一直正常，因为那边本来就叫对了）。
  const { h, socketWrites, onLine } = makeHandle();
  assert.equal(typeof h.handleExtensionUiInput, "function", "SessionHandle 契约方法必须存在");
  const pending = h.handleExtensionUiInput("ui-1", "\u001b[B");
  const sent = JSON.parse(socketWrites.at(-1).trim());
  assert.equal(sent.type, "extension_ui_input");
  assert.equal(sent.requestId, "ui-1");
  assert.equal(sent.data, "\u001b[B");
  onLine({ id: sent.id, type: "response", success: true });
  assert.equal(await pending, true);
});

test("widget 帧记进 get_state 的投影（后开的页面也能看到）", async () => {
  // A widget frame is live-only; the page opened later reads get_state. The attach handle has
  // to keep the set, exactly like PiSpawnHandle does for spawn sessions.
  const { h, onLine } = makeHandle();
  assert.deepEqual(h.extensionWidgets(), []);
  onLine({ type: "extension_ui_request", id: "w1", method: "setWidget", widgetKey: "rpiv-todos", widgetLines: ["● Todos (0/1)", "└─ ○ ship it"], widgetPlacement: "belowEditor" });
  assert.deepEqual(h.extensionWidgets(), [{ key: "rpiv-todos", lines: ["● Todos (0/1)", "└─ ○ ship it"], placement: "belowEditor" }]);
  // A second update replaces rather than appends
  onLine({ type: "extension_ui_request", id: "w2", method: "setWidget", widgetKey: "rpiv-todos", widgetLines: ["● Todos (1/1)"], widgetPlacement: "aboveEditor" });
  assert.deepEqual(h.extensionWidgets(), [{ key: "rpiv-todos", lines: ["● Todos (1/1)"], placement: "aboveEditor" }]);
  // undefined clears the key
  onLine({ type: "extension_ui_request", id: "w3", method: "setWidget", widgetKey: "rpiv-todos", widgetLines: undefined });
  assert.deepEqual(h.extensionWidgets(), []);
});

test("prompt 回 { queued }：桥说入队了，页面才会丢掉乐观气泡", async () => {
  const { h, socketWrites, onLine } = makeHandle();
  const p = h.prompt("hello", { images: [{ type: "image", data: "AAA", mimeType: "image/png" }] });
  const sent = JSON.parse(socketWrites.at(-1));
  assert.equal(sent.type, "prompt");
  assert.deepEqual(sent.images, [{ type: "image", data: "AAA", mimeType: "image/png" }], "图片随 prompt 一起过桥");
  onLine({ id: sent.id, type: "response", success: true, data: { queued: true } });
  assert.deepEqual(await p, { queued: true });

  // A turn that started instead reports nothing: the bubble stays.
  const p2 = h.prompt("hi");
  const sent2 = JSON.parse(socketWrites.at(-1));
  onLine({ id: sent2.id, type: "response", success: true, data: null });
  assert.equal(await p2, undefined);
});
