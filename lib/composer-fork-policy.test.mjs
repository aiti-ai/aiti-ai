import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { canForkSessionInComposer, shouldNameForkFromInput } = await jiti.import("./composer-fork-policy.ts");

const LOCAL = { isNew: false, missingCwd: false, sessionId: "01a22b9e-6adf-7642-95d3-306c6c6ece52" };

test("host-native pi sessions can fork (no agent tag)", () => {
  assert.equal(canForkSessionInComposer(LOCAL), true);
});

test("spawn (subprocess) pi sessions can fork — both agent spellings", () => {
  // The handle source's provider segment labels a pi spawn row "spawn", the detail
  // route's handleAgentLabel labels the same session "pi"; both are one pi file.
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "pi" }), true);
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "spawn" }), true);
});

test("TUI-bridge sessions can fork: the copy is a pure file read/write", () => {
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "tui-bridge" }), true);
});

test("external backends cannot fork (their sessions are not pi files)", () => {
  for (const agent of ["qodercn", "zcode", "omp-spawn", "claude-code", "codex", "cursor"]) {
    assert.equal(canForkSessionInComposer({ ...LOCAL, agent }), false, agent);
  }
});

test("an external backend that declares forkSession can fork its own store", () => {
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "qodercn", backendFork: true }), true);
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "qodercn", sessionId: "qodercn:sess_123", backendFork: true }), true);
  // Without the declaration the pi-file shape rules still hide the button.
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "qodercn", sessionId: "qodercn:sess_123" }), false);
});

test("backendFork is still bound by the family and lifecycle refusals", () => {
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "qodercn", backendFork: true, isNew: true }), false);
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "qodercn", backendFork: true, missingCwd: true }), false);
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "qodercn", backendFork: true, relationKind: "side" }), false);
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "qodercn", backendFork: true, relationKind: "subagent" }), false);
  assert.equal(canForkSessionInComposer({ ...LOCAL, agent: "qodercn", backendFork: true, sessionId: undefined }), false);
});

test("composite external ids cannot fork even without an agent tag", () => {
  assert.equal(canForkSessionInComposer({ ...LOCAL, sessionId: "qodercn:sess_123" }), false);
});

test("side chats and subagents cannot fork (refused by lib/session-fork.ts)", () => {
  assert.equal(canForkSessionInComposer({ ...LOCAL, relationKind: "side" }), false);
  assert.equal(canForkSessionInComposer({ ...LOCAL, relationKind: "subagent" }), false);
});

test("a fork's own copy is a top-level session: fork again is allowed", () => {
  assert.equal(canForkSessionInComposer({ ...LOCAL, relationKind: "fork" }), true);
});

test("the new-session composer has nothing to copy", () => {
  assert.equal(canForkSessionInComposer({ ...LOCAL, isNew: true, sessionId: "new-123" }), false);
});

test("a session whose folder is gone forks through the missing-folder picker instead", () => {
  assert.equal(canForkSessionInComposer({ ...LOCAL, missingCwd: true }), false);
});

test("no session id, no fork", () => {
  assert.equal(canForkSessionInComposer({ ...LOCAL, sessionId: undefined }), false);
});

const FORK_ROW = { parentSessionId: "source-id", relationKind: "fork" };

test("a fork's first natural message may name it", () => {
  assert.equal(shouldNameForkFromInput(FORK_ROW, "帮我修登录页"), true);
  assert.equal(shouldNameForkFromInput({ parentSessionId: "source-id" }, "hi"), true);
});

test("only forks are named: plain sessions, side chats and subagents are not", () => {
  assert.equal(shouldNameForkFromInput({}, "hi"), false);
  assert.equal(shouldNameForkFromInput({ ...FORK_ROW, relationKind: "side" }, "hi"), false);
  assert.equal(shouldNameForkFromInput({ ...FORK_ROW, relationKind: "subagent" }, "hi"), false);
});

test("commands, shell lines and empty text do not name a fork", () => {
  assert.equal(shouldNameForkFromInput(FORK_ROW, "/model"), false);
  assert.equal(shouldNameForkFromInput(FORK_ROW, "!ls"), false);
  assert.equal(shouldNameForkFromInput(FORK_ROW, "   "), false);
});
