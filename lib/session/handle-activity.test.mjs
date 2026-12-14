/**
 * handle-activity: backend run activity view (stage / tools / input / queue /
 * pending component UI) and its event reducer.
 *
 * Run: node --experimental-strip-types --test lib/session/handle-activity.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const mod = await import("./handle-activity.ts");
const {
  noteHandleActivityEvent, getHandleActivityView, subscribeHandleActivity,
  __resetHandleActivityForTest,
} = mod;

function fakeHandle(over = {}) {
  return {
    id: "h1",
    alive: () => true,
    isRunning: () => true,
    ...over,
  };
}

test("无状态且不在运行 → 无视图；有 pending UI 时即使在跑也给 awaiting", () => {
  __resetHandleActivityForTest();
  assert.equal(getHandleActivityView(fakeHandle(), false), undefined);
  const pending = fakeHandle({ pendingUiCount: () => 1, pendingUiTools: () => [{ id: "t1", name: "ask_user" }] });
  const view = getHandleActivityView(pending, true);
  assert.equal(view.stage, "awaiting");
  assert.deepEqual(view.pending.map((p) => p.title), ["ask_user"]);
});

test("agent_start → thinking；tool_start → tool；工具结束回落", () => {
  __resetHandleActivityForTest();
  const h = fakeHandle();
  noteHandleActivityEvent(h, "agent_start", {});
  assert.equal(getHandleActivityView(h, true).stage, "thinking");
  noteHandleActivityEvent(h, "tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "cd /x && scp a b" } });
  assert.equal(getHandleActivityView(h, true).stage, "tool");
  assert.equal(getHandleActivityView(h, true).tool, "bash");
  assert.equal(getHandleActivityView(h, true).toolCommand, "cd /x && scp a b");
  noteHandleActivityEvent(h, "tool_execution_end", { toolCallId: "t1", toolName: "bash" });
  assert.equal(getHandleActivityView(h, true).stage, "thinking");
  assert.equal(getHandleActivityView(h, true).toolCommand, undefined);
});

test("bash 命令起止也计入 tool 阶段", () => {
  __resetHandleActivityForTest();
  const h = fakeHandle();
  noteHandleActivityEvent(h, "bash_execution_start", { id: "b1", command: "for f in *.ts; do node $f; done" });
  assert.equal(getHandleActivityView(h, true).stage, "tool");
  assert.equal(getHandleActivityView(h, true).tool, "bash");
  assert.equal(getHandleActivityView(h, true).toolCommand, "for f in *.ts; do node $f; done");
  noteHandleActivityEvent(h, "bash_execution_end", { id: "b1" });
  assert.equal(getHandleActivityView(h, true).stage, "thinking");
});

test("工具名不绑死：Bash 大写也转发命令原文", () => {
  __resetHandleActivityForTest();
  const h = fakeHandle();
  noteHandleActivityEvent(h, "tool_execution_start", { toolCallId: "t2", toolName: "Bash", args: { command: "cd /x && scp a b" } });
  assert.equal(getHandleActivityView(h, true).toolCommand, "cd /x && scp a b");
  noteHandleActivityEvent(h, "tool_execution_end", { toolCallId: "t2", toolName: "Bash" });
});

test("assistant 流式 → responding；message_end 结束流式", () => {
  __resetHandleActivityForTest();
  const h = fakeHandle();
  noteHandleActivityEvent(h, "message_start", { message: { role: "assistant", content: [] } });
  assert.equal(getHandleActivityView(h, true).stage, "responding");
  noteHandleActivityEvent(h, "message_end", { message: { role: "assistant", content: [] } });
  assert.equal(getHandleActivityView(h, true).stage, "thinking");
});

test("user 消息 → 当前输入（空白折叠 + 截断 + 纯图片占位）", () => {
  __resetHandleActivityForTest();
  const h = fakeHandle();
  noteHandleActivityEvent(h, "message_start", { message: { role: "user", content: "  hi\n there " } });
  assert.equal(getHandleActivityView(h, true).input, "hi there");
  noteHandleActivityEvent(h, "message_end", { message: { role: "user", content: "x".repeat(400) } });
  const input = getHandleActivityView(h, true).input;
  assert.ok(input.length <= 140);
  assert.ok(input.endsWith("…"));
  noteHandleActivityEvent(h, "message_end", { message: { role: "user", content: [{ type: "image" }] } });
  assert.equal(getHandleActivityView(h, true).input, "(image)");
});

test("queue_update → 队列与计数（文本截断）", () => {
  __resetHandleActivityForTest();
  const h = fakeHandle();
  noteHandleActivityEvent(h, "queue_update", { steering: ["s1"], followUp: ["f1", "f2"] });
  const view = getHandleActivityView(h, true);
  assert.equal(view.queued, 3);
  assert.deepEqual(view.queue.steering, ["s1"]);
  assert.deepEqual(view.queue.followUp, ["f1", "f2"]);
});

test("pending caps 与运行中工具合并；无工具时补通用 ui 条目", () => {
  __resetHandleActivityForTest();
  const h = fakeHandle({ pendingUiCount: () => 2, pendingUiTools: () => [{ id: "t1", name: "ask_user" }] });
  noteHandleActivityEvent(h, "tool_execution_start", { toolCallId: "t9", toolName: "bash" });
  const view = getHandleActivityView(h, true);
  assert.deepEqual(view.tools, ["bash", "ask_user"]);
  assert.equal(view.pending.length, 2);
  assert.equal(view.pending[1].kind, "ui");
});

test("agent_settled → 状态删除、视图消失", () => {
  __resetHandleActivityForTest();
  const h = fakeHandle();
  noteHandleActivityEvent(h, "agent_start", {});
  noteHandleActivityEvent(h, "agent_settled", {});
  assert.equal(getHandleActivityView(h, false), undefined);
});

test("订阅：活动变化通知 listener，取消后不再通知", () => {
  __resetHandleActivityForTest();
  const h = fakeHandle();
  let hits = 0;
  const off = subscribeHandleActivity(() => { hits++; });
  noteHandleActivityEvent(h, "agent_start", {});
  assert.ok(hits >= 1);
  const before = hits;
  off();
  noteHandleActivityEvent(h, "tool_execution_start", { toolCallId: "t1", toolName: "bash" });
  assert.equal(hits, before);
});
