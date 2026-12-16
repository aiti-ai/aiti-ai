/**
 * aiti-qoder-agent — 整段会话 fork（ACP session/fork）单测。 // cjk-ok
 *
 * 钉死的行为： // cjk-ok
 *   1. initialize 自报 agentCapabilities.sessionCapabilities.fork → 能力位 forkSession // cjk-ok
 *      打开；未自报则保持 false（老 CLI 不给 composer Fork 按钮）； // cjk-ok
 *   2. forkSession() 以 { sessionId, cwd, mcpServers } 调 session/fork，立即 // cjk-ok
 *      session/close 子会话（flush transcript，供后续新进程 session/load 恢复）， // cjk-ok
 *      返回子会话复合 id； // cjk-ok
 *   3. 同一 ACP 进程里其他会话的 session/update 被 sid 过滤掉，不漏进本会话 transcript。 // cjk-ok
 *
 * Run: node --test extensions/aiti-qoder-agent/qoder-fork.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 状态写盘隔离（session/new 换绑会 rename 模型状态文件）：不隔离就刷真实 ~/.pi/agent/ext-agents。 // cjk-ok
const sandbox = mkdtempSync(join(tmpdir(), "qoder-fork-"));
process.env.EXT_MODEL_STATE_DIR = join(sandbox, "ext-agents");
process.env.PI_MODELS_CONFIG_PATH = join(sandbox, "models.json");
process.env.QODER_EXT_STATE_DIR = join(sandbox, "qoder-state");
// fork 请求里的 mcpServers 只断言形状；关掉 bridge 注入，避免环境变量影响帧内容。 // cjk-ok
process.env.AITI_QODER_BRIDGE_MCP = "0";

const { QoderHandle } = await import("./index.ts");
const { makeReadyHandle, flush } = await import("./qoder-acp-stub.mjs");

test.after(() => { rmSync(sandbox, { recursive: true, force: true }); });

const sentOf = (stub, method) => stub.sent.filter((frame) => frame.method === method);

test("initialize 自报 fork → 能力位开启；forkSession 驱动 session/fork 并 close 子会话", async () => {
  const { h, stub } = await makeReadyHandle(QoderHandle);
  assert.equal(h.capabilities.forkSession, true);

  const result = await h.forkSession();
  assert.deepEqual(result, { sessionId: "qodercn:sid-fork-1" });

  const fork = sentOf(stub, "session/fork")[0];
  assert.ok(fork, "session/fork was sent");
  assert.equal(fork.params.sessionId, "sid-stub-1");
  assert.equal(fork.params.cwd, "/tmp");
  assert.deepEqual(fork.params.mcpServers, []);

  const close = sentOf(stub, "session/close")[0];
  assert.ok(close, "session/close was sent for the forked child");
  assert.equal(close.params.sessionId, "sid-fork-1");

  await h.dispose();
});

test("CLI 未自报 fork → 能力位保持 false", async () => {
  const { h } = await makeReadyHandle(QoderHandle, { stubOpts: { forkCapability: false } });
  assert.equal(h.capabilities.forkSession, false);
  await h.dispose();
});

test("同进程其他会话的 session/update 被过滤，本会话的照常进入", async () => {
  const { h, events, stub } = await makeReadyHandle(QoderHandle);

  stub.writeFrame({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "sid-fork-1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from the child" } },
    },
  });
  await flush();
  assert.equal(events.filter((e) => e.type === "message_start").length, 0, "child frames must not open a message");

  stub.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "own" } });
  await flush();
  assert.equal(events.filter((e) => e.type === "message_start").length, 1, "own frames still flow");

  await h.dispose();
});
