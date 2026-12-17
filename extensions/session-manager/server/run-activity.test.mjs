/**
 * run-activity state machine tests: stage transitions, tools, pending UI,
 * queue, input, reconcile, throttle trailing, lifecycle.
 *
 * Run: node --experimental-strip-types --test server/run-activity.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const mod = await import("./run-activity.ts");
const {
  noteRunEvent, dropRunActivity, beginRunActivityReconcile, endRunActivityReconcile,
  snapshotRunActivities, pruneRunActivities, bindRunActivityPublisher, bindRunActivityInputSource,
  resetRunActivityBusState, __setRunActivityMinIntervalForTest, __resetRunActivityForTest, __peekRunActivity,
} = mod;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(interval = 0) {
  __resetRunActivityForTest();
  const frames = [];
  bindRunActivityPublisher((type, data) => frames.push({ type, ...data }));
  __setRunActivityMinIntervalForTest(interval);
  return frames;
}

const agentStart = () => ({ type: "agent_start" });
const assistantStart = () => ({ type: "message_start", message: { role: "assistant", content: [] } });
const assistantEnd = () => ({ type: "message_end", message: { role: "assistant", content: [] } });
const userStart = (content) => ({ type: "message_start", message: { role: "user", content } });
const toolStart = (id, name, args = {}) => ({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
const toolEnd = (id, name) => ({ type: "tool_execution_end", toolCallId: id, toolName: name, result: {}, isError: false });

test("assistant streaming → responding；message_end 回落 thinking", () => {
  setup();
  noteRunEvent("s1", agentStart());
  noteRunEvent("s1", assistantStart());
  assert.equal(__peekRunActivity("s1").stage, "responding");
  noteRunEvent("s1", assistantEnd());
  assert.equal(__peekRunActivity("s1").stage, "thinking");
});

test("工具起止：tool + 工具名，多个合并 +N，结束后回落", () => {
  setup();
  noteRunEvent("s1", agentStart());
  noteRunEvent("s1", toolStart("t1", "bash"));
  assert.equal(__peekRunActivity("s1").stage, "tool");
  assert.equal(__peekRunActivity("s1").tool, "bash");
  noteRunEvent("s1", toolStart("t2", "read"));
  assert.equal(__peekRunActivity("s1").tool, "bash +1");
  noteRunEvent("s1", toolEnd("t1", "bash"));
  assert.equal(__peekRunActivity("s1").tool, "read");
  noteRunEvent("s1", toolEnd("t2", "read"));
  assert.equal(__peekRunActivity("s1").stage, "thinking");
});

test("bash_execution_start/end 也计入 tool 阶段", () => {
  setup();
  noteRunEvent("s1", { type: "bash_execution_start", id: "b1", command: "ls" });
  assert.equal(__peekRunActivity("s1").stage, "tool");
  assert.equal(__peekRunActivity("s1").tool, "bash");
  noteRunEvent("s1", { type: "bash_execution_end", id: "b1" });
  assert.equal(__peekRunActivity("s1").stage, "thinking");
});

test("bash 工具转发命令原文，工具结束即清除", () => {
  setup();
  noteRunEvent("s1", agentStart());
  noteRunEvent("s1", toolStart("t1", "bash", { command: "cd /x && scp a b" }));
  assert.equal(__peekRunActivity("s1").tool, "bash");
  assert.equal(__peekRunActivity("s1").toolCommand, "cd /x && scp a b");
  noteRunEvent("s1", toolEnd("t1", "bash"));
  assert.equal(__peekRunActivity("s1").toolCommand, undefined);
});

test("! 命令（bash_execution_start）同样带命令原文", () => {
  setup();
  noteRunEvent("s1", { type: "bash_execution_start", id: "b1", command: "for f in *.ts; do node $f; done" });
  assert.equal(__peekRunActivity("s1").toolCommand, "for f in *.ts; do node $f; done");
  noteRunEvent("s1", { type: "bash_execution_end", id: "b1" });
});

test("工具名不绑死：Bash / shell 类工具也转发命令原文", () => {
  setup();
  noteRunEvent("s1", toolStart("t1", "Bash", { command: "cd /x && scp a b" }));
  assert.equal(__peekRunActivity("s1").toolCommand, "cd /x && scp a b");
  noteRunEvent("s1", toolEnd("t1", "Bash"));
  noteRunEvent("s1", toolStart("t2", "run_shell_command", { command: "git status" }));
  assert.equal(__peekRunActivity("s1").toolCommand, "git status");
});

test("非 bash 工具不产生命令原文", () => {
  setup();
  noteRunEvent("s1", toolStart("t1", "read", { path: "/x/y.ts" }));
  assert.equal(__peekRunActivity("s1").toolCommand, undefined);
});

test("阻塞 UI：awaiting 优先级最高，多个排队，关闭后回落", () => {
  setup();
  noteRunEvent("s1", agentStart());
  noteRunEvent("s1", { type: "extension_ui_request", id: "u1", method: "confirm", title: "Allow?" });
  assert.equal(__peekRunActivity("s1").stage, "awaiting");
  assert.equal(__peekRunActivity("s1").pending.length, 1);
  noteRunEvent("s1", { type: "extension_ui_request", id: "u2", method: "select", title: "Pick" });
  assert.equal(__peekRunActivity("s1").pending.length, 2);
  noteRunEvent("s1", { type: "extension_ui_closed", id: "u1" });
  assert.equal(__peekRunActivity("s1").pending.length, 1);
  noteRunEvent("s1", { type: "extension_ui_closed", id: "u2" });
  assert.equal(__peekRunActivity("s1").stage, "thinking");
});

test("工具 web card：toolCallId 在跑时计待处理，工具结束即撤", () => {
  setup();
  noteRunEvent("s1", toolStart("t1", "ask_user"));
  noteRunEvent("s1", {
    type: "extension_ui_request", id: "c1", method: "custom",
    webCard: { placement: "panel", toolCallId: "t1" }, lines: ["question"],
  });
  assert.equal(__peekRunActivity("s1").stage, "awaiting");
  assert.equal(__peekRunActivity("s1").pending[0].title, "ask_user");
  noteRunEvent("s1", toolEnd("t1", "ask_user"));
  assert.equal(__peekRunActivity("s1").pending.length, 0);
  assert.equal(__peekRunActivity("s1").stage, "thinking");
});

test("custom UI 标题：去 ANSI、跳过纯分隔线", () => {
  setup();
  noteRunEvent("s1", agentStart());
  noteRunEvent("s1", {
    type: "extension_ui_request", id: "x1", method: "custom",
    lines: ["\u001b[38;5;250m────────────────────\u001b[0m", "\u001b[32mPick a file\u001b[0m"],
  });
  assert.equal(__peekRunActivity("s1").pending[0].title, "Pick a file");
});

test("非阻塞 UI 通知不留下空条目", () => {
  setup();
  noteRunEvent("s1", { type: "extension_ui_request", id: "n1", method: "notify", message: "hi" });
  assert.equal(__peekRunActivity("s1"), undefined);
});

test("无 toolCallId 的右栏卡片不算待处理", () => {
  setup();
  noteRunEvent("s1", agentStart());
  noteRunEvent("s1", {
    type: "extension_ui_request", id: "c2", method: "custom",
    webCard: { placement: "panel" }, lines: ["game"],
  });
  assert.equal(__peekRunActivity("s1").pending.length, 0);
  assert.equal(__peekRunActivity("s1").stage, "thinking");
});

test("队列：steer/follow-up 合并计数、截断、纯图片占位", () => {
  setup();
  const long = "x".repeat(400);
  noteRunEvent("s1", {
    type: "queue_update",
    steering: [long], steeringHasImages: [false],
    followUp: ["", "follow"], followUpHasImages: [true, false],
  });
  const view = __peekRunActivity("s1");
  assert.equal(view.queued, 3);
  assert.equal(view.queue.steering.length, 1);
  assert.ok(view.queue.steering[0].length <= 120);
  assert.equal(view.queue.followUp[0], "(image)");
  assert.equal(view.queue.followUp[1], "follow");
});

test("当前输入：空白折叠、截断、纯图片占位", () => {
  setup();
  noteRunEvent("s1", userStart("  hello\n\tworld  "));
  assert.equal(__peekRunActivity("s1").input, "hello world");
  noteRunEvent("s1", userStart("y".repeat(400)));
  const input = __peekRunActivity("s1").input;
  assert.ok(input.length <= 140);
  assert.ok(input.endsWith("…"));
  noteRunEvent("s1", userStart([{ type: "image", data: "…" }]));
  assert.equal(__peekRunActivity("s1").input, "(image)");
});

test("agent_settled：删除条目并广播 gone", () => {
  const frames = setup();
  noteRunEvent("s1", agentStart());
  noteRunEvent("s1", { type: "agent_settled", aborted: false });
  assert.equal(__peekRunActivity("s1"), undefined);
  assert.equal(frames.at(-1).gone, true);
  assert.equal(frames.at(-1).sessionId, "s1");
});

test("reconcile：清瞬态、replay 期间不发帧、结束后只发一帧", () => {
  const frames = setup();
  noteRunEvent("s1", agentStart());
  noteRunEvent("s1", toolStart("t1", "bash"));
  noteRunEvent("s1", { type: "extension_ui_request", id: "u1", method: "confirm", title: "Allow?" });
  const before = frames.length;
  beginRunActivityReconcile("s1");
  assert.equal(__peekRunActivity("s1").tools.length, 0);
  assert.equal(__peekRunActivity("s1").pending.length, 0);
  noteRunEvent("s1", { type: "extension_ui_request", id: "u2", method: "select", title: "Pick" });
  assert.equal(frames.length, before, "replay window must not publish");
  endRunActivityReconcile("s1");
  assert.equal(frames.length, before + 1);
  assert.equal(frames.at(-1).pending.length, 1);
  assert.equal(frames.at(-1).pending[0].id, "u2");
});

test("节流：窗口内合并为 trailing 一帧，内容取最新", async () => {
  const frames = setup(25);
  noteRunEvent("s1", agentStart());
  assert.equal(frames.length, 1, "first frame is immediate");
  noteRunEvent("s1", assistantStart());
  noteRunEvent("s1", toolStart("t1", "bash"));
  assert.equal(frames.length, 1, "inside the window nothing is sent");
  await sleep(50);
  assert.equal(frames.length, 2, "one trailing frame");
  assert.equal(frames.at(-1).stage, "tool");
  assert.equal(frames.at(-1).tool, "bash");
});

test("reset：清发布口/计时器但保留 registry", () => {
  setup();
  noteRunEvent("s1", agentStart());
  resetRunActivityBusState();
  assert.notEqual(__peekRunActivity("s1"), undefined);
});

test("prune：丢掉不在运行集的条目", () => {
  setup();
  noteRunEvent("s1", agentStart());
  noteRunEvent("s2", agentStart());
  pruneRunActivities(["s1"]);
  assert.notEqual(__peekRunActivity("s1"), undefined);
  assert.equal(__peekRunActivity("s2"), undefined);
});

test("dropRunActivity：显式结束清理", () => {
  setup();
  noteRunEvent("s1", agentStart());
  dropRunActivity("s1");
  assert.equal(__peekRunActivity("s1"), undefined);
  assert.deepEqual(snapshotRunActivities(), []);
});

test("接上时从历史补 input：建条目即填，真实消息仍覆盖", () => {
  setup();
  bindRunActivityInputSource((id) => (id === "s1" ? "  old prompt  " : ""));
  noteRunEvent("s1", agentStart());
  assert.equal(__peekRunActivity("s1").input, "old prompt");
  noteRunEvent("s1", userStart("new prompt"));
  assert.equal(__peekRunActivity("s1").input, "new prompt");
});

test("re-attach：已有条目缺 input 时由 reconcile 补回，已有值不动", () => {
  setup();
  noteRunEvent("s1", agentStart());
  assert.equal(__peekRunActivity("s1").input, undefined);
  bindRunActivityInputSource(() => "history prompt");
  beginRunActivityReconcile("s1");
  endRunActivityReconcile("s1");
  assert.equal(__peekRunActivity("s1").input, "history prompt");
  noteRunEvent("s1", userStart("live prompt"));
  beginRunActivityReconcile("s1");
  endRunActivityReconcile("s1");
  assert.equal(__peekRunActivity("s1").input, "live prompt");
});

test("input 源报错：静默保留空行，不打断事件流", () => {
  setup();
  bindRunActivityInputSource(() => { throw new Error("db closed"); });
  noteRunEvent("s1", agentStart());
  assert.equal(__peekRunActivity("s1").input, undefined);
  assert.equal(__peekRunActivity("s1").stage, "thinking");
});
