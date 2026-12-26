/**
 * aiti-qoder-agent — session-info context-window API tests.
 *
 * Covers model/variant resolution, catalog window choices, per-model persistence
 * into Qoder CLI settings.json, and rejection of unoffered windows.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-qoder-agent/qoder-context-window-api.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "qoder-ctx-window-api-"));
process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox;
process.env.EXT_MODEL_STATE_DIR = join(sandbox, "ext-agents");
process.env.PI_MODELS_CONFIG_PATH = join(sandbox, "models.json");
mkdirSync(join(sandbox, "ext-agents"), { recursive: true });
const savedConfigDir = process.env.QODER_CONFIG_DIR;
delete process.env.QODER_CONFIG_DIR;

test.after(() => {
  if (savedConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = savedConfigDir;
  delete globalThis.__sessionHandles;
  rmSync(sandbox, { recursive: true, force: true });
});

const { getQoderContextWindowState, setQoderContextWindowState } = await import("./index.ts");

const catalog = [{
  key: "dfmodel",
  display_name: "DeepSeek-Flash",
  enable: true,
  context_config: {
    "1M": { token_count: 1000000 },
    "200K": { token_count: 200000, is_default: true },
    "400K": { token_count: 400000 },
  },
}];
const fakeClient = { listModels: async () => catalog };
const configDir = join(sandbox, "qoder-config");
const env = { QODER_CONFIG_DIR: configDir };
const settingsFile = join(configDir, "settings.json");

test("non-Qoder sessions resolve to null and fail with not_qoder", async () => {
  assert.equal(
    await getQoderContextWindowState({ sessionId: "claude:abc", agent: "claude", client: fakeClient, env }),
    null,
  );
  const res = await setQoderContextWindowState({
    sessionId: "claude:abc", agent: "claude", tokens: 400000, client: fakeClient, env,
  });
  assert.deepEqual(res, { ok: false, status: 404, code: "not_qoder", error: "not a Qoder session" });
});

test("view resolves the agent + model catalog entry and offered windows", async () => {
  const view = await getQoderContextWindowState({
    sessionId: "qodercn:session-1",
    agent: "qodercn",
    modelId: "DeepSeek-Flash",
    client: fakeClient,
    env,
  });
  assert.ok(view);
  assert.equal(view.sessionId, "qodercn:session-1");
  assert.equal(view.variant, "cn");
  assert.equal(view.agent.key, "qodercn");
  assert.equal(view.agent.type, "qoder-cn");
  assert.deepEqual(view.model, { id: "dfmodel", label: "DeepSeek-Flash" });
  assert.deepEqual(view.choices, [200000, 400000, 1000000]);
  assert.equal(view.configured, null);
  assert.equal(view.defaultWindow, 200000);
  assert.equal(view.catalogAvailable, true);
});

test("save writes per-model preference, resets to default, rejects unoffered windows", async () => {
  const saved = await setQoderContextWindowState({
    sessionId: "qodercn:session-1",
    agent: "qodercn",
    modelId: "DeepSeek-Flash",
    tokens: 400000,
    client: fakeClient,
    env,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.changed, true);
  assert.equal(saved.view.configured, 400000);
  assert.equal(saved.view.effectiveWindow, 400000);
  const disk = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.deepEqual(disk.model.preferences["qoder/dfmodel"], { contextWindow: 400000 });

  const again = await setQoderContextWindowState({
    sessionId: "qodercn:session-1", modelId: "dfmodel", tokens: 400000, client: fakeClient, env,
  });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);

  const invalid = await setQoderContextWindowState({
    sessionId: "qodercn:session-1", modelId: "dfmodel", tokens: 300000, client: fakeClient, env,
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.code, "invalid_context_window");

  const badTokens = await setQoderContextWindowState({
    sessionId: "qodercn:session-1", modelId: "dfmodel", tokens: "1M", client: fakeClient, env,
  });
  assert.equal(badTokens.ok, false);
  assert.equal(badTokens.code, "invalid_tokens");

  const reset = await setQoderContextWindowState({
    sessionId: "qodercn:session-1", modelId: "dfmodel", tokens: null, client: fakeClient, env,
  });
  assert.equal(reset.ok, true);
  assert.equal(reset.changed, true);
  assert.equal(reset.view.configured, null);
  const diskAfter = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.equal(diskAfter.model?.preferences?.["qoder/dfmodel"], undefined);
});

test("unknown model is rejected without touching settings", async () => {
  const isolatedEnv = { QODER_CONFIG_DIR: join(sandbox, "qoder-config-unknown") };
  const res = await setQoderContextWindowState({
    sessionId: "qoder:intl-1", tokens: 400000, client: fakeClient, env: isolatedEnv,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "model_unknown");
  assert.equal(existsSync(join(isolatedEnv.QODER_CONFIG_DIR, "settings.json")), false);
});

test("sessionless requests resolve by backend key for the new-session composer", async () => {
  const newDir = join(sandbox, "qoder-config-new");
  const isolatedEnv = { QODER_CONFIG_DIR: newDir };
  const view = await getQoderContextWindowState({
    sessionId: "",
    agent: "aiti-qoder-agent/qoder-cn",
    modelId: "DeepSeek-Flash",
    providerId: "qoder",
    client: fakeClient,
    env: isolatedEnv,
  });
  assert.ok(view);
  assert.equal(view.sessionId, "");
  assert.equal(view.variant, "cn");
  assert.equal(view.agent.key, "qodercn");
  assert.deepEqual(view.model, { id: "dfmodel", label: "DeepSeek-Flash" });
  assert.equal(view.configured, null);
  assert.equal(view.effectiveWindow, 200000);

  const saved = await setQoderContextWindowState({
    sessionId: "",
    agent: "aiti-qoder-agent/qoder-cn",
    modelId: "dfmodel",
    providerId: "qoder",
    tokens: 1000000,
    client: fakeClient,
    env: isolatedEnv,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.changed, true);
  assert.equal(saved.view.configured, 1000000);
  assert.equal(saved.view.effectiveWindow, 1000000);
  const disk = JSON.parse(readFileSync(join(newDir, "settings.json"), "utf8"));
  assert.equal(disk.model.preferences["qoder/dfmodel"].contextWindow, 1000000);

  const providerOnly = await getQoderContextWindowState({
    sessionId: "",
    modelId: "dfmodel",
    providerId: "qoder",
    client: fakeClient,
    env: isolatedEnv,
  });
  assert.equal(providerOnly?.variant, "intl");
  assert.equal(providerOnly?.agent.type, "qoder");
});

test("live Qoder handle supplies model, variant and launch env", async () => {
  const liveDir = join(sandbox, "live-config");
  const handle = {
    id: "qodercn:live-1",
    variant: "cn",
    alive: () => true,
    getModel: () => ({ id: "DeepSeek-Flash", provider: "qoder-cn" }),
    getLaunchEnv: () => ({ QODER_CONFIG_DIR: liveDir }),
  };
  globalThis.__sessionHandles = new Map([[handle.id, handle]]);

  const view = await getQoderContextWindowState({ sessionId: handle.id, client: fakeClient });
  assert.ok(view);
  assert.equal(view.live, true);
  assert.equal(view.variant, "cn");
  assert.deepEqual(view.model, { id: "dfmodel", label: "DeepSeek-Flash" });

  const saved = await setQoderContextWindowState({
    sessionId: handle.id, tokens: 1000000, client: fakeClient,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.changed, true);
  const disk = JSON.parse(readFileSync(join(liveDir, "settings.json"), "utf8"));
  assert.equal(disk.model.preferences["qoder/dfmodel"].contextWindow, 1000000);

  const intl = await getQoderContextWindowState({
    sessionId: "qoder:intl-2", modelId: "dfmodel", client: fakeClient, env,
  });
  assert.equal(intl.variant, "intl");
  assert.equal(intl.agent.type, "qoder");
});
