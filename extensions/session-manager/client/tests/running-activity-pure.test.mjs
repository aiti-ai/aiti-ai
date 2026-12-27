/**
 * running-activity.pure unit tests: origin, stage label/tone, attention rules,
 * pending/queue hints. Pure module, imported directly with type stripping.
 *
 * Run: node --experimental-strip-types --test client/tests/running-activity-pure.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const mod = await import("../src/running-activity.pure.ts");
const {
  sessionOrigin, rowStage, stageLabel, stageTone, needsAttention, attentionCount,
  pendingHint, pendingExtra, queueTexts, queuedCount, commandPreview, isShellToolName,
} = mod;

test("sessionOrigin：relation 优先于 agent；TUI/RPC/Web；外部 agent 返回 null", () => {
  assert.equal(sessionOrigin({ agent: "pi", relation: { kind: "subagent" } }).key, "sub");
  assert.equal(sessionOrigin({ agent: "pi", relation: { kind: "side" } }).key, "side");
  assert.equal(sessionOrigin({ agent: "tui-bridge" }).key, "tui");
  assert.equal(sessionOrigin({ agent: "attach" }).key, "tui");
  assert.equal(sessionOrigin({ agent: "pi" }).key, "rpc");
  assert.equal(sessionOrigin({ agent: "spawn" }).key, "rpc");
  assert.equal(sessionOrigin({}).key, "web");
  assert.equal(sessionOrigin({ agent: "claude-code" }), null);
  // Host runningSources: backend process without an annotation must not read as Web;
  // bridge wins, rpc is in-process.
  assert.equal(sessionOrigin({}, "handle").key, "rpc");
  assert.equal(sessionOrigin({ agent: "claude-code" }, "handle"), null);
  assert.equal(sessionOrigin({}, "bridge").key, "tui");
  assert.equal(sessionOrigin({}, "rpc").key, "web");
  assert.equal(sessionOrigin({ agent: "tui-bridge" }, "handle").key, "tui");
});

test("rowStage：活动优先；未知阶段归一 running；awaiting/ running 回退", () => {
  assert.equal(rowStage({ sessionId: "a", stage: "tool" }, false, true), "tool");
  assert.equal(rowStage({ sessionId: "a", stage: "bogus" }, false, true), "running");
  assert.equal(rowStage(undefined, true, true), "awaiting");
  assert.equal(rowStage(undefined, false, true), "running");
});

test("stageLabel：tool 优先显示解析出的命令名，其余给 i18n key", () => {
  assert.deepEqual(stageLabel("tool", "bash", "cd /x && scp a b"), { text: "scp" });
  assert.deepEqual(stageLabel("tool", "bash"), { text: "bash" });
  assert.deepEqual(stageLabel("tool", "bash", "for f in *.ts; do node $f; done"), { text: "node" });
  assert.deepEqual(stageLabel("tool"), { text: "tool" });
  assert.deepEqual(stageLabel("awaiting"), { key: "sm.stage.awaiting" });
});

test("isShellToolName：各家 agent 的 shell 工具名都认（大小写/ +N 后缀）", () => {
  for (const name of ["bash", "Bash", "shell", "PowerShell", "run_shell_command", "Terminal", "exec"]) {
    assert.equal(isShellToolName(name), true, name);
  }
  assert.equal(isShellToolName("bash +1"), true);
  assert.equal(isShellToolName("read"), false);
  assert.equal(isShellToolName(undefined), false);
  // Only shell tools parse their command: a read tool's path must never become a chip name.
  assert.deepEqual(stageLabel("tool", "read", "git status"), { text: "read" });
  assert.deepEqual(stageLabel("tool", "Bash", "git status"), { text: "git" });
});

test("commandPreview：折叠空白并截断", () => {
  assert.equal(commandPreview("cd /x\n  && scp a b"), "cd /x && scp a b");
  assert.equal(commandPreview(""), "");
  assert.ok(commandPreview("x".repeat(300)).length <= 200);
});

test("stageTone：每个阶段都有完整三色，awaiting 用 warn", () => {
  for (const stage of ["awaiting", "tool", "responding", "thinking", "compacting", "retrying", "running", "starting"]) {
    const tone = stageTone(stage);
    assert.equal(typeof tone.color, "string");
    assert.equal(typeof tone.background, "string");
    assert.equal(typeof tone.border, "string");
  }
  assert.match(stageTone("awaiting").color, /warn/);
});

test("needsAttention：有活动时以活动 pending 为准（可清零），无活动才看 awaiting", () => {
  assert.equal(needsAttention("a", { sessionId: "a", stage: "awaiting", pending: [{ id: "1", kind: "confirm" }] }, new Set()), true);
  assert.equal(needsAttention("a", { sessionId: "a", stage: "thinking", pending: [] }, new Set(["a"])), false);
  assert.equal(needsAttention("a", undefined, new Set(["a"])), true);
  assert.equal(needsAttention("a", undefined, new Set()), false);
});

test("attentionCount：只计可见 running 行", () => {
  const activities = new Map([
    ["a", { sessionId: "a", stage: "awaiting", pending: [{ id: "1", kind: "confirm" }] }],
  ]);
  const awaiting = new Set(["b", "ghost"]);
  assert.equal(attentionCount(["a", "b"], new Set(["a", "b"]), activities, awaiting), 2);
  assert.equal(attentionCount(["a", "b", "ghost"], new Set(["a", "b"]), activities, awaiting), 2);
  assert.equal(attentionCount(["a", "ghost"], new Set(["a"]), activities, awaiting), 1);
});

test("pendingHint / pendingExtra：首条 kind:title，其余 +N", () => {
  const activity = {
    sessionId: "a", stage: "awaiting",
    pending: [{ id: "1", kind: "confirm", title: "Allow?" }, { id: "2", kind: "select" }],
  };
  assert.equal(pendingHint(activity), "confirm: Allow?");
  assert.equal(pendingExtra(activity), 1);
  assert.equal(pendingHint(undefined), "");
  assert.equal(pendingExtra(undefined), 0);
});

test("queueTexts / queuedCount：steer 在前，服务端计数优先", () => {
  const activity = {
    sessionId: "a", stage: "tool",
    queue: { steering: ["s1"], followUp: ["f1", "f2"] },
    queued: 3,
  };
  assert.deepEqual(queueTexts(activity), ["s1", "f1", "f2"]);
  assert.equal(queuedCount(activity), 3);
  assert.equal(queuedCount({ sessionId: "a", stage: "tool", queue: { steering: ["s"], followUp: [] } }), 1);
  assert.equal(queuedCount(undefined), 0);
});

test("stageChipVisible: only informative stages get a chip, generic running keeps the spinner", () => {
  for (const stage of ["awaiting", "tool", "thinking", "responding", "compacting", "retrying"]) {
    assert.equal(mod.stageChipVisible(stage), true, stage);
  }
  assert.equal(mod.stageChipVisible("running"), false);
  assert.equal(mod.stageChipVisible("starting"), false);
});

test("rowNeedsAttention: activity pending wins, awaiting is the fallback", () => {
  assert.equal(mod.rowNeedsAttention({ sessionId: "a", stage: "awaiting", pending: [{ id: "1", kind: "confirm" }] }, false), true);
  assert.equal(mod.rowNeedsAttention({ sessionId: "a", stage: "thinking", pending: [] }, true), false);
  assert.equal(mod.rowNeedsAttention(undefined, true), true);
  assert.equal(mod.rowNeedsAttention(undefined, false), false);
});

test("runViewSignature: stable for equal state, changes with displayed fields", () => {
  const activity = {
    sessionId: "a", stage: "tool", tool: "bash",
    pending: [{ id: "1", kind: "confirm", title: "Allow?" }],
    queue: { steering: ["s"], followUp: [] }, queued: 1, input: "go on",
  };
  const base = mod.runViewSignature(activity, false, "rpc");
  assert.equal(base, mod.runViewSignature({ ...activity }, false, "rpc"));
  assert.notEqual(base, mod.runViewSignature({ ...activity, stage: "responding" }, false, "rpc"));
  assert.notEqual(base, mod.runViewSignature(activity, true, "rpc"));
  assert.notEqual(base, mod.runViewSignature(activity, false, "handle"));
  assert.notEqual(base, mod.runViewSignature({ ...activity, queued: 2 }, false, "rpc"));
  assert.notEqual(base, mod.runViewSignature({ ...activity, toolCommand: "scp a b" }, false, "rpc"));
});

test("runExtraLine: pending first, then queue, then last input; empty otherwise", () => {
  assert.equal(
    mod.runExtraLine({ sessionId: "a", stage: "awaiting", pending: [{ id: "1", kind: "tool", title: "ask_user" }] }),
    "⏳ tool: ask_user",
  );
  assert.equal(
    mod.runExtraLine({ sessionId: "a", stage: "tool", queue: { steering: ["s1"], followUp: ["f1"] } }),
    "↳ s1",
  );
  assert.equal(mod.runExtraLine({ sessionId: "a", stage: "thinking", input: "hello" }), "› hello");
  assert.equal(mod.runExtraLine(undefined), "");
});

test("currentSessionId: only a verified active snapshot counts", () => {
  assert.equal(mod.currentSessionId({ phase: "active", sessionId: "abc" }), "abc");
  assert.equal(mod.currentSessionId({ phase: "resolving", sessionId: "abc" }), null);
  assert.equal(mod.currentSessionId({ phase: "none", sessionId: null }), null);
  assert.equal(mod.currentSessionId({ phase: "active", sessionId: "" }), null);
  assert.equal(mod.currentSessionId(null), null);
  assert.equal(mod.currentSessionId(undefined), null);
});

test("isCurrentSession: exact id, external pi: prefix tolerated, empty never matches", () => {
  assert.equal(mod.isCurrentSession("abc", "abc"), true);
  assert.equal(mod.isCurrentSession("pi:abc", "abc"), true);
  assert.equal(mod.isCurrentSession("abc", "pi:abc"), true);
  assert.equal(mod.isCurrentSession("abc", "abd"), false);
  assert.equal(mod.isCurrentSession("abc", null), false);
  assert.equal(mod.isCurrentSession("abc", ""), false);
});
