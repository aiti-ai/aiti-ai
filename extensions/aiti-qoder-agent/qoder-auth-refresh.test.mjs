/**
 * aiti-qoder-agent — login-expired recovery unit tests.
 *
 * Bug (2026-12-14, recurring): the server revokes the device token while the
 * credential file's expire_time still lies in the future, so model/list answers
 * 403 {"code":"105"} and quota/usage answers 200 with the same body. The catalog
 * silently degraded to pi/gateway models because nothing renewed the token.
 * The fix mirrors the CLI: refresh_token → deviceToken/refresh → regenerate the
 * COSY auth fields → persist → retry once (or adopt a CLI-refreshed file).
 *
 * Run: node --test extensions/aiti-qoder-agent/qoder-auth-refresh.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { initWasm, QoderClient, isLoginExpired, epochSecFrom, decryptCredentials } =
  await import("./qoder-core.mjs");

const g = await initWasm();
const MACHINE_ID = "0123456789abcdef";

function makeAuthDir(creds) {
  const dir = mkdtempSync(join(tmpdir(), "qoder-auth-"));
  writeFileSync(join(dir, "machine_id"), MACHINE_ID);
  writeFileSync(join(dir, "user"), g.credential_storage_encrypt(JSON.stringify(creds), MACHINE_ID.slice(0, 16)));
  return dir;
}

function staleCreds() {
  return {
    uid: "uid-test",
    name: "tester",
    security_oauth_token: "dt-old",
    access_token: "dt-old",
    refresh_token: "drt-old",
    expire_time: 4_102_444_800, // far future: expiry time alone never reveals the revocation
    refresh_token_expire_time: 4_134_000_000,
    encrypt_user_info: "old-enc",
    key: "old-key",
    data_policy_agreed: true,
  };
}

function makeClient(authDir, creds) {
  return new QoderClient({
    name: "cn",
    authDir,
    inferBase: "https://infer.invalid",
    openapiBase: "https://openapi.invalid",
    creds,
  });
}

function stubFetch(handler) {
  const real = globalThis.fetch;
  globalThis.fetch = handler;
  return () => { globalThis.fetch = real; };
}

const REFRESH_OK = {
  device_token: "dt-new",
  refresh_token: "drt-new",
  expires_at: "2030-01-01T00:00:00Z",
  refresh_token_expires_at: "2031-01-01T00:00:00Z",
};

test("isLoginExpired: 401/403 与 HTTP 200 的 code 105 都算登录失效", () => {
  assert.equal(isLoginExpired(403, '{"code":"105","message":"Login expired"}'), true);
  assert.equal(isLoginExpired(401, ""), true);
  assert.equal(isLoginExpired(200, '{"code":"105","message":"Login expired"}'), true);
  assert.equal(isLoginExpired(200, '{"totalUsagePercentage":0.58}'), false);
  assert.equal(isLoginExpired(500, '{"code":500}'), false);
});

test("epochSecFrom: ISO / 秒 / 毫秒", () => {
  assert.equal(epochSecFrom("2030-01-01T00:00:00Z"), 1_893_456_000);
  assert.equal(epochSecFrom(1_893_456_000), 1_893_456_000);
  assert.equal(epochSecFrom(1_893_456_000_000), 1_893_456_000);
  assert.equal(epochSecFrom(undefined), undefined);
  assert.equal(epochSecFrom("nope"), undefined);
});

test("listModels: 失效 → 刷新 → 写回凭据 → 重试一次", async () => {
  const creds = staleCreds();
  const authDir = makeAuthDir(creds);
  const client = makeClient(authDir, creds);
  const calls = [];
  let modelListCalls = 0;
  const restore = stubFetch(async (url, init) => {
    calls.push({ url: String(url), body: init?.body });
    if (String(url).includes("/api/v1/deviceToken/refresh")) {
      return new Response(JSON.stringify(REFRESH_OK), { status: 200 });
    }
    modelListCalls += 1;
    if (modelListCalls === 1) {
      return new Response('{"code":"105","message":"Login expired"}', { status: 403 });
    }
    return new Response(JSON.stringify({ chat: [{ key: "auto" }, { key: "qfmodel" }] }), { status: 200 });
  });
  try {
    const models = await client.listModels();
    assert.deepEqual(models.map((m) => m.key), ["auto", "qfmodel"]);
    assert.equal(modelListCalls, 2, "失效后必须重试一次");
    assert.equal(calls.filter((c) => c.url.includes("deviceToken/refresh")).length, 1);
    assert.equal(JSON.parse(calls.find((c) => c.url.includes("deviceToken/refresh")).body).refresh_token, "drt-old");

    const disk = decryptCredentials(g, authDir);
    assert.equal(disk.security_oauth_token, "dt-new", "新 token 写回凭据文件");
    assert.equal(disk.refresh_token, "drt-new", "轮换后的 refresh_token 写回（CLI 共用）");
    assert.notEqual(disk.encrypt_user_info, "old-enc", "COSY 签名凭据按新 token 重生成");
    assert.equal(disk.expire_time, epochSecFrom(REFRESH_OK.expires_at));
    assert.equal(disk.uid, "uid-test", "其余账号字段保留");
    assert.equal(disk.data_policy_agreed, true);
  } finally {
    restore();
  }
});

test("listModels: CLI 已在磁盘刷新时直接采用，不再打 refresh 接口", async () => {
  const creds = staleCreds();
  const authDir = makeAuthDir(creds);
  const client = makeClient(authDir, creds);

  // The CLI renews on disk: in-memory creds are stale, disk is authoritative.
  const generated = JSON.parse(g.generate_runtime_auth_fields(JSON.stringify({
    uid: creds.uid, security_oauth_token: "dt-cli", data_policy_agreed: true,
  })));
  writeFileSync(join(authDir, "user"), g.credential_storage_encrypt(JSON.stringify({
    ...creds,
    security_oauth_token: "dt-cli",
    access_token: "dt-cli",
    refresh_token: "drt-cli",
    encrypt_user_info: generated.encrypt_user_info,
    key: generated.key,
  }), MACHINE_ID.slice(0, 16)));

  let refreshCalls = 0;
  let modelListCalls = 0;
  const restore = stubFetch(async (url) => {
    if (String(url).includes("deviceToken/refresh")) {
      refreshCalls += 1;
      return new Response(JSON.stringify(REFRESH_OK), { status: 200 });
    }
    modelListCalls += 1;
    if (modelListCalls === 1) return new Response('{"code":"105","message":"Login expired"}', { status: 403 });
    return new Response(JSON.stringify({ chat: [{ key: "auto" }] }), { status: 200 });
  });
  try {
    const models = await client.listModels();
    assert.equal(models[0].key, "auto");
    assert.equal(refreshCalls, 0, "磁盘已有新凭据时不得再耗 refresh_token");
    assert.equal(client.region.creds.security_oauth_token, "dt-cli");
  } finally {
    restore();
  }
});

test("quotaUsage: HTTP 200 + code 105 刷新后仍失效 → 抛出而非伪造额度", async () => {
  const creds = staleCreds();
  const authDir = makeAuthDir(creds);
  const client = makeClient(authDir, creds);
  const restore = stubFetch(async (url) => {
    if (String(url).includes("deviceToken/refresh")) {
      return new Response(JSON.stringify(REFRESH_OK), { status: 200 });
    }
    return new Response('{"code":"105","message":"Login expired"}', { status: 200 });
  });
  try {
    await assert.rejects(() => client.quotaUsage(), /登录已失效/);
  } finally {
    restore();
  }
});

test("并发请求同时失效 → single-flight 只打一次 refresh", async () => {
  const creds = staleCreds();
  const authDir = makeAuthDir(creds);
  const client = makeClient(authDir, creds);
  let refreshCalls = 0;
  let modelListCalls = 0;
  const restore = stubFetch(async (url) => {
    if (String(url).includes("deviceToken/refresh")) {
      refreshCalls += 1;
      await new Promise((r) => setTimeout(r, 20)); // widen the race window
      return new Response(JSON.stringify(REFRESH_OK), { status: 200 });
    }
    modelListCalls += 1;
    if (modelListCalls <= 2) return new Response('{"code":"105","message":"Login expired"}', { status: 403 });
    return new Response(JSON.stringify({ chat: [{ key: "auto" }] }), { status: 200 });
  });
  try {
    const [a, b] = await Promise.all([client.listModels(), client.listModels()]);
    assert.equal(refreshCalls, 1, "并发失效共享一次 refresh（refresh_token 只烧一次）");
    assert.equal(a[0].key, "auto");
    assert.equal(b[0].key, "auto");
    assert.equal(modelListCalls, 4, "两次原请求 + 两次重试");
  } finally {
    restore();
  }
});

test("写回凭据沿用文件权限并清理临时文件（POSIX）", {
  skip: process.platform === "win32" ? "Windows has no POSIX mode bits" : false,
}, async () => {
  const creds = staleCreds();
  const authDir = makeAuthDir(creds);
  const file = join(authDir, "user");
  chmodSync(file, 0o600);
  const client = makeClient(authDir, creds);
  let modelListCalls = 0;
  const restore = stubFetch(async (url) => {
    if (String(url).includes("deviceToken/refresh")) {
      return new Response(JSON.stringify(REFRESH_OK), { status: 200 });
    }
    modelListCalls += 1;
    if (modelListCalls === 1) return new Response('{"code":"105"}', { status: 403 });
    return new Response(JSON.stringify({ chat: [{ key: "auto" }] }), { status: 200 });
  });
  try {
    await client.listModels();
    assert.equal(statSync(file).mode & 0o777, 0o600, "原子替换后不得放宽凭据权限");
    assert.deepEqual(readdirSync(authDir).filter((f) => f.endsWith(".tmp")), [], "临时文件不残留");
  } finally {
    restore();
  }
});

test("refresh_token 被拒绝 → 原话提示重新登录", async () => {
  const creds = staleCreds();
  const authDir = makeAuthDir(creds);
  const client = makeClient(authDir, creds);
  const restore = stubFetch(async (url) => {
    if (String(url).includes("deviceToken/refresh")) {
      return new Response('{"error":"invalid_grant"}', { status: 401 });
    }
    return new Response('{"code":"105","message":"Login expired"}', { status: 403 });
  });
  try {
    await assert.rejects(() => client.listModels(), /重新登录/);
    assert.equal(readFileSync(join(authDir, "user"), "utf8").trim().length > 0, true, "失败不改写凭据");
  } finally {
    restore();
  }
});
