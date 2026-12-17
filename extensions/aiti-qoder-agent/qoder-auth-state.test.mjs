/**
 * aiti-qoder-agent — 登录失效态的判定与 /login/status 合并（纯函数）单测。
 *
 * 背景（2026-12-14）：refresh_token 被拒后目录静默降级，用户看不到"请重新登录"。
 * 失效态经 /login/status.authState 驱动 agent-manager 红徽章 + 错误行
 * （descriptor.extReportsAuthState），并在回合因认证失效收口时于聊天里给出口。
 *
 * Run: node --test extensions/aiti-qoder-agent/qoder-auth-state.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { isAuthFailure, loginStatusPatch } = await import("./index.ts");

test("isAuthFailure: refresh 被拒 / 105 / ACP 401·403 都算登录失效", () => {
  assert.equal(isAuthFailure(new Error("Qoder refresh_token 被拒绝，请重新登录 Qoder：invalid_grant")), true);
  assert.equal(isAuthFailure(new Error("Qoder 登录已失效（刷新后仍被拒），请重新登录：...")), true);
  assert.equal(isAuthFailure(new Error('model/list HTTP 403: {"code":"105","message":"Login expired"}')), true);
  assert.equal(isAuthFailure(new Error("Qoder 凭据缺少 refresh_token，请重新登录")), true);
  assert.equal(isAuthFailure("Qoder token refresh HTTP 401: invalid_grant"), true);
  assert.equal(isAuthFailure(new Error("[acp] Login expired")), true);
  assert.equal(isAuthFailure(new Error("[acp] Unauthorized")), true);
});

test("isAuthFailure: 网络/上游瞬时故障不算登录失效", () => {
  assert.equal(isAuthFailure(new Error("[acp] transport closed")), false);
  assert.equal(isAuthFailure(new Error("model/list HTTP 500: upstream")), false);
  assert.equal(isAuthFailure(new Error("Qoder token refresh HTTP 502: bad gateway")), false);
  assert.equal(isAuthFailure(new Error("fetch failed")), false);
  assert.equal(isAuthFailure(undefined), false);
});

test("loginStatusPatch: 失效态压过文件探测，并透出原因", () => {
  assert.deepEqual(
    loginStatusPatch({ state: "idle", mode: "url" }, "Qoder refresh_token 被拒绝，请重新登录 Qoder", true),
    { state: "idle", mode: "url", authState: "missing", error: "Qoder refresh_token 被拒绝，请重新登录 Qoder" },
  );
  assert.deepEqual(loginStatusPatch({ state: "idle" }, null, true), { state: "idle", authState: "ready" });
  assert.deepEqual(loginStatusPatch({ state: "idle" }, null, false), { state: "idle", authState: "missing" });
});

test("loginStatusPatch: 登录流程自身的失败不覆盖已存的登录态", () => {
  const failed = loginStatusPatch({ state: "failed", error: "cli missing" }, null, true);
  assert.equal(failed.authState, "ready", "新一次登录尝试失败不否定现有凭据");
  assert.equal(failed.error, "cli missing", "流程错误照常透出");
});
