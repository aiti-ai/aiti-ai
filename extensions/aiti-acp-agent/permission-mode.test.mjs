/**
 * aiti-acp-agent — permission-mode surface unit tests.
 *
 * Pins the pieces the composer dropdown and the "keep my mode" behavior depend on:
 *   1. getPermissionModes/getPermissionMode project the host's declared modes;
 *   2. modes declared only as a configOptions "Mode" item still become switchable, and
 *      setPermissionMode writes through session/set_config_option (no session/set_mode);
 *   3. a host-side mode change is only re-asserted at the turn boundary, never inside the
 *      frame, and plan is never corrected;
 *   4. a stale/undeclared mode fails loud instead of silently doing nothing.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-acp-agent/permission-mode.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { AcpHandle } = await import("./index.ts");

/** Bare handle, no process (private state injected directly — same style as set-model.test.mjs). */
function makeHandle() {
  const h = new AcpHandle("claude-code", "/bin/true", [], "claude-code");
  const events = [];
  h.aliveFlag = true;
  h.id = "claude:test-session";
  h.child = { stdin: { write: () => true } };
  h.subscribe((e) => events.push(e));
  return { h, events };
}

test("modes 面：availableModes/currentModeId 经 getPermissionModes/getPermissionMode 暴露", () => {
  const { h } = makeHandle();
  h.applySessionMeta({
    modes: {
      currentModeId: "default",
      availableModes: [{ id: "default", name: "Default" }, { id: "bypassPermissions", name: "Bypass" }],
    },
  });
  assert.deepEqual(h.getPermissionModes(), [
    { id: "default", name: "Default" },
    { id: "bypassPermissions", name: "Bypass" },
  ]);
  assert.equal(h.getPermissionMode(), "default");
});

test("新协议：只有 configOptions 的 Mode 项 → 仍可枚举与切换（set_config_option 写路径）", () => {
  const { h, events } = makeHandle();
  h.applySessionMeta({
    configOptions: [
      { id: "model", name: "Model", currentValue: "sonnet", options: [{ value: "sonnet", name: "Sonnet" }] },
      { id: "mode", name: "Mode", currentValue: "acceptEdits", options: [{ value: "default", name: "Default" }, { value: "acceptEdits", name: "Accept Edits" }] },
    ],
  });
  assert.deepEqual(h.getPermissionModes().map((m) => m.id), ["default", "acceptEdits"]);
  assert.equal(h.getPermissionMode(), "acceptEdits");

  const calls = [];
  h.rpc = async (method, params) => { calls.push({ method, params }); return {}; };
  return h.setPermissionMode("default").then((ok) => {
    assert.equal(ok, true);
    assert.deepEqual(calls.map((c) => c.method), ["session/set_config_option"]);
    assert.equal(calls[0].params.configId, "mode");
    assert.equal(calls[0].params.value, "default");
    assert.equal(h.getPermissionMode(), "default");
    assert.equal(events.filter((e) => e.type === "permission_mode_changed").at(-1)?.mode, "default");
  });
});

test("未宣告任何模式 → setPermissionMode fail-loud（不假装成功）", async () => {
  const { h } = makeHandle();
  h.rpc = async () => { throw new Error("should not be called"); };
  await assert.rejects(() => h.setPermissionMode("default"), /未宣告权限模式/);
});

test("非法档位 → fail-loud，且不发起 RPC", async () => {
  const { h } = makeHandle();
  h.applySessionMeta({ modes: { currentModeId: "default", availableModes: [{ id: "default" }] } });
  const calls = [];
  h.rpc = async (m) => { calls.push(m); return {}; };
  await assert.rejects(() => h.setPermissionMode("plan"), /非法权限模式/);
  assert.deepEqual(calls, []);
});

test("宿主自己改档：帧内不写回，收口时按 desired 重断言；plan 永不纠正", async () => {
  const { h } = makeHandle();
  assert.equal(typeof h.onLine, "function", "drive real inbound frames, not a no-op stub");
  h.applySessionMeta({
    modes: {
      currentModeId: "default",
      availableModes: [{ id: "default" }, { id: "plan" }, { id: "bypassPermissions" }],
    },
  });
  const calls = [];
  h.rpc = async (method, params) => { calls.push({ method, params }); return {}; };
  // A user choice becomes the memory.
  assert.equal(await h.setPermissionMode("bypassPermissions"), true);
  calls.length = 0;

  // Host enters plan on its own: never corrected (set_mode would cut the plan turn).
  h.running = true;
  h.onLine(JSON.stringify({ jsonrpc: "2.0", method: "session/current_mode_update", params: { sessionId: "test-session", currentModeId: "plan" } }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, []);
  assert.equal(h.getPermissionMode(), "plan");

  // Host leaves plan landing on `default` (drift): deferred to the boundary.
  h.onLine(JSON.stringify({ jsonrpc: "2.0", method: "session/current_mode_update", params: { sessionId: "test-session", currentModeId: "default" } }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [], "not inside the frame: the host is still switching");

  // The turn settles → the re-assert fires with the desired mode.
  h.running = true;
  h.turnSeq = 1;
  h.settledTurn = 0;
  h.finishTurn(1, "end_turn");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.at(-1)?.params?.modeId, "bypassPermissions");
});