import assert from "node:assert/strict";
import test from "node:test";

const { loginRequired, loginRequiredId, registerUsageLogin, getUsageLogin, listUsageLogins, LOGIN_REQUIRED_PREFIX } =
  await import("./usage-login.ts");

test("loginRequired encodes the registry id in the failure message", () => {
  const error = loginRequired("demo-provider");
  assert.ok(error instanceof Error);
  assert.equal(error.message, `${LOGIN_REQUIRED_PREFIX}demo-provider`);
});

test("loginRequiredId recovers the id from adapter failure messages", () => {
  assert.equal(loginRequiredId("USAGE_LOGIN_REQUIRED:qianwenai-token-plan"), "qianwenai-token-plan");
  assert.equal(loginRequiredId("prefix USAGE_LOGIN_REQUIRED:demo extra words"), "demo");
  assert.equal(loginRequiredId("query failed"), undefined);
  assert.equal(loginRequiredId("USAGE_LOGIN_REQUIRED:"), undefined);
  assert.equal(loginRequiredId(undefined), undefined);
  assert.equal(loginRequiredId(null), undefined);
});

test("the registry resolves, lists and replaces providers by id", () => {
  const first = {
    id: "test-login",
    providerName: "Test",
    status: () => ({ id: "test-login", providerName: "Test", state: "login-required" }),
    start: async () => ({ verificationUrl: "https://example.com", expiresIn: 60, intervalSeconds: 2 }),
    poll: async () => ({ status: "pending" }),
  };
  registerUsageLogin(first);
  assert.equal(getUsageLogin("test-login"), first);
  assert.ok(listUsageLogins().some((provider) => provider.id === "test-login"));

  const second = { ...first, providerName: "Test 2" };
  registerUsageLogin(second);
  assert.equal(getUsageLogin("test-login")?.providerName, "Test 2");
  assert.equal(getUsageLogin("missing"), undefined);
});