/**
 * aiti-qoder-agent — context-window feature wiring tests.
 *
 * Pins that the `qoder.contextWindow` feature is written into the Qoder CLI
 * settings.json: before a new session spawns, and on setModel (catalog display
 * names map to the catalog key first).
 *
 * Run: node --experimental-strip-types --test extensions/aiti-qoder-agent/qoder-context-window.test.mjs
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "qoder-ctx-window-"));
process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox;
process.env.EXT_MODEL_STATE_DIR = join(sandbox, "ext-agents");
process.env.PI_MODELS_CONFIG_PATH = join(sandbox, "models.json");
mkdirSync(join(sandbox, "ext-agents"), { recursive: true });

const { default: ext, QoderHandle } = await import("./index.ts");
const { makeReadyHandle, flush } = await import("./qoder-acp-stub.mjs");

let featureValue = "auto";
let provider;
await ext.server.startup({
  configDir: join(sandbox, "ext-data"),
  features: {
    get: (extId, fid) => (extId === "aiti-qoder-agent" && fid === "qoder.contextWindow" ? featureValue : undefined),
    on: () => () => {},
  },
  sessionProviders: { register: (p) => { provider = p; return `${p.type}:test`; } },
  services: { provide: () => () => {} },
});

test.after(() => { rmSync(sandbox, { recursive: true, force: true }); });

const catalog = [{
  key: "dfmodel",
  display_name: "DeepSeek-Flash",
  enable: true,
  context_config: { "1M": { token_count: 1000000 }, "200K": { token_count: 200000, is_default: true }, "400K": { token_count: 400000 } },
}];
const fakeClient = { listModels: async () => catalog };
const settingsFile = join(sandbox, ".qoder-cn", "settings.json");

test("createSession writes the selected context window before spawning (auto writes nothing)", async () => {
  featureValue = "auto";
  assert.ok(provider, "provider registered");
  const { createAcpChild } = await import("./qoder-acp-stub.mjs");
  const startHandle = async () => {
    const stub = createAcpChild();
    const agentStarter = { spawn: async () => stub.child };
    const h = await provider.createSession({
      cwd: sandbox,
      model: { provider: "qoder", id: "dfmodel" },
      agentStarter,
    });
    await flush();
    return h;
  };

  const h0 = await startHandle();
  await flush();
  assert.equal(existsSync(settingsFile), false, "auto leaves Qoder settings untouched");
  await h0.dispose().catch(() => {});

  featureValue = "1M";
  const h1 = await startHandle();
  await flush();
  const saved = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.equal(saved.model.preferences["qoder/dfmodel"].contextWindow, 1000000);
  await h1.dispose().catch(() => {});
});

test("setModel resolves catalog display_name to the key and writes its window", async () => {
  featureValue = "400K";
  writeFileSync(settingsFile, JSON.stringify({ model: { name: "dfmodel" } }, null, 2) + "\n");
  const { h } = await makeReadyHandle(QoderHandle, { handleOpts: { client: fakeClient } });
  const ok = await h.setModel({ id: "DeepSeek-Flash", provider: "qoder" });
  assert.equal(ok, true);
  const saved = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.equal(saved.model.preferences["qoder/dfmodel"].contextWindow, 400000);
  assert.equal(saved.model.name, "dfmodel");
  await h.dispose();
});

test("an existing per-model preference wins over the global feature", async () => {
  featureValue = "1M";
  writeFileSync(settingsFile, JSON.stringify({
    model: { name: "dfmodel", preferences: { "qoder/dfmodel": { contextWindow: 400000 } } },
  }, null, 2) + "\n");
  const { createAcpChild } = await import("./qoder-acp-stub.mjs");
  const stub = createAcpChild();
  const h0 = await provider.createSession({
    cwd: sandbox,
    model: { provider: "qoder", id: "dfmodel" },
    agentStarter: { spawn: async () => stub.child },
  });
  await flush();
  assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).model.preferences["qoder/dfmodel"].contextWindow, 400000);
  await h0.dispose().catch(() => {});

  const { h } = await makeReadyHandle(QoderHandle, { handleOpts: { client: fakeClient } });
  const ok = await h.setModel({ id: "DeepSeek-Flash", provider: "qoder" });
  assert.equal(ok, true);
  assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).model.preferences["qoder/dfmodel"].contextWindow, 400000);
  await h.dispose();
});
