/**
 * omp-agent-home.test — omp's own models.yml (merged gateway provider) + catalog/picker helpers.
 *
 * Covers the measured omp 18.16 facts the wiring depends on:
 *   - models.yml is the authoritative user-provider file (models.json is ignored);
 *   - we write only models.yml, at omp's own path, keeping the user's providers + a backup;
 *   - the CLI catalog (omp models --json) is the reliable read (the RPC is frame-bounded);
 *   - picker rows keep native providers first, the pi group last.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GATEWAY_PROVIDER_ID,
  gatewayModelFields,
  gatewayModelsYmlProvider,
  mergeGatewayProviderIntoModelsYml,
  normalizeOmpModelRef,
  ompUserAgentDir,
  parseOmpModelsJson,
  readOmpCatalog,
  writeOmpModelsYml,
  toPickerEntries,
} from "./omp-agent-home.ts";

function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `aiti-omp-${prefix}-`));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const GATEWAY_PROVIDER = {
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:30142/dev/api/extensions/aiti-model-gateway/v1",
  apiKey: "rsec_test_token",
  models: [{ id: "zai-coding-cn/glm-5.3", name: "pi · zai-coding-cn/glm-5.3" }],
};

// ---- paths -------------------------------------------------------------------------

test("ompUserAgentDir: omp's own dir, profile scopes it (PI_CODING_AGENT_DIR is pi's)", () => {
  // Inside pi-web PI_CODING_AGENT_DIR names *pi's* agent dir; honouring it here is how
  // omp once ended up sharing pi's sessions dir.
  assert.equal(ompUserAgentDir({ PI_CODING_AGENT_DIR: "/x/agent", HOME: "/home/u" }), "/home/u/.omp/agent");
  assert.equal(ompUserAgentDir({ HOME: "/home/u" }), "/home/u/.omp/agent");
  assert.equal(ompUserAgentDir({ HOME: "/home/u", OMP_PROFILE: "work" }), "/home/u/.omp/profiles/work/agent");
});

// ---- models.yml merge --------------------------------------------------------------

test("mergeGatewayProviderIntoModelsYml: keeps the user's providers, adds aiti-gateway", () => {
  const existing = [
    "providers:",
    "  ds:",
    "    api: openai-completions",
    "    baseUrl: https://api.deepseek.com/v1",
    "    apiKey: rsec_ds",
    "    models:",
    "      - id: deepseek-flash",
    '        name: "DeepSeek Flash"',
    "",
  ].join("\n");
  const merged = mergeGatewayProviderIntoModelsYml(existing, GATEWAY_PROVIDER);
  assert.ok(merged);
  assert.match(merged, /ds:/);
  assert.match(merged, /deepseek-flash/);
  assert.match(merged, new RegExp(`${GATEWAY_PROVIDER_ID}:`));
  assert.match(merged, /zai-coding-cn\/glm-5\.3/);
  // A second merge over the merged text must stay idempotent (no duplicate provider key).
  const again = mergeGatewayProviderIntoModelsYml(merged, GATEWAY_PROVIDER);
  assert.equal(again, merged);
  assert.equal((again.match(new RegExp(`^  ${GATEWAY_PROVIDER_ID}:`, "gm")) ?? []).length, 1);
});

test("mergeGatewayProviderIntoModelsYml: no existing file → gateway-only config", () => {
  const merged = mergeGatewayProviderIntoModelsYml(null, GATEWAY_PROVIDER);
  assert.ok(merged);
  assert.match(merged, /providers:/);
  assert.match(merged, new RegExp(`${GATEWAY_PROVIDER_ID}:`));
});

test("mergeGatewayProviderIntoModelsYml: invalid YAML → null (caller keeps the native home)", () => {
  assert.equal(mergeGatewayProviderIntoModelsYml("providers: [unclosed", GATEWAY_PROVIDER), null);
  assert.equal(mergeGatewayProviderIntoModelsYml("- just\n- a list\n", GATEWAY_PROVIDER), null);
});

// ---- gateway provider block ---------------------------------------------------------

test("gatewayModelsYmlProvider: only schema-safe fields (pi compat would disable every provider)", () => {
  const provider = gatewayModelsYmlProvider({
    baseUrl: "http://127.0.0.1:30142/dev/api/extensions/aiti-model-gateway/",
    token: "rsec_test",
    models: [
      {
        provider: "zai-coding-cn",
        id: "glm-5.3",
        raw: {
          name: "GLM-5.3",
          contextWindow: 204800,
          maxTokens: 102400,
          reasoning: true,
          input: ["text", "image"],
          compat: { thinkingFormat: "deepseek" }, // omp rejects this
          cost: { input: 1, output: 2 },
          samplingParams: { temperature: 0.2 },
        },
      },
    ],
  });
  assert.equal(provider.api, "openai-completions");
  assert.equal(provider.baseUrl, "http://127.0.0.1:30142/dev/api/extensions/aiti-model-gateway/v1");
  assert.equal(provider.apiKey, "rsec_test");
  const model = provider.models[0];
  assert.equal(model.id, "zai-coding-cn/glm-5.3");
  assert.equal(model.name, "pi · zai-coding-cn/glm-5.3");
  assert.equal(model.contextWindow, 204800);
  assert.equal(model.maxTokens, 102400);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.compat, undefined);
  assert.equal(model.cost, undefined);
  assert.equal(model.samplingParams, undefined);
});

test("gatewayModelFields: drops the pi name; keeps only declared numbers/booleans", () => {
  assert.deepEqual(gatewayModelFields({ name: "x", contextWindow: "big", maxTokens: 10, reasoning: "yes" }), { maxTokens: 10 });
  assert.deepEqual(gatewayModelFields(undefined), {});
});

// ---- omp's models.yml (the one file we write) -------------------------------------------

test("writeOmpModelsYml: merges into omp's own file, keeps the user's providers, backs up once", () => {
  const user = tmp("user");
  const original = "providers:\n  ds:\n    api: openai-completions\n    baseUrl: https://api.deepseek.com/v1\n    apiKey: rsec_ds\n    models:\n      - id: deepseek-flash\n";
  writeFileSync(join(user, "models.yml"), original);

  const first = writeOmpModelsYml(GATEWAY_PROVIDER, { agentDir: user });
  assert.equal(first.ok, true);
  assert.equal(first.path, join(user, "models.yml"));
  const merged = readFileSync(join(user, "models.yml"), "utf8");
  assert.match(merged, /ds:/);                                   // user's provider kept
  assert.match(merged, new RegExp(`${GATEWAY_PROVIDER_ID}:`));   // ours added
  assert.equal(readFileSync(`${first.path}.pi-web.bak`, "utf8"), original);
  assert.equal(statSync(first.path).mode & 0o777, 0o600, "the gateway token rides in this file");

  // Idempotent: a second write with the same provider changes nothing (no new backup).
  const again = writeOmpModelsYml(GATEWAY_PROVIDER, { agentDir: user });
  assert.equal(again.ok, true);
  assert.equal(readFileSync(first.path, "utf8"), merged);
});

test("writeOmpModelsYml: null removes our provider again, user keys stay", () => {
  const user = tmp("user5");
  writeFileSync(join(user, "models.yml"), "providers:\n  ds:\n    api: openai-completions\n");
  assert.equal(writeOmpModelsYml(GATEWAY_PROVIDER, { agentDir: user }).ok, true);
  assert.equal(writeOmpModelsYml(null, { agentDir: user }).ok, true);
  const text = readFileSync(join(user, "models.yml"), "utf8");
  assert.match(text, /ds:/);
  assert.ok(!text.includes(GATEWAY_PROVIDER_ID));
});

test("writeOmpModelsYml: invalid user YAML → not written", () => {
  const user = tmp("user4");
  writeFileSync(join(user, "models.yml"), "providers: [unclosed\n");
  const out = writeOmpModelsYml(GATEWAY_PROVIDER, { agentDir: user });
  assert.equal(out.ok, false);
  assert.match(readFileSync(join(user, "models.yml"), "utf8"), /unclosed/);
});

test("writeOmpModelsYml: no models.yml yet → creates one", () => {
  const user = tmp("user7");
  const out = writeOmpModelsYml(GATEWAY_PROVIDER, { agentDir: user });
  assert.equal(out.ok, true);
  assert.match(readFileSync(out.path, "utf8"), new RegExp(`${GATEWAY_PROVIDER_ID}:`));
  assert.equal(existsSync(`${out.path}.pi-web.bak`), false);
});

// ---- catalog -----------------------------------------------------------------------

test("parseOmpModelsJson: chat rows only, malformed entries dropped", () => {
  const models = parseOmpModelsJson(JSON.stringify({
    models: [
      { provider: "ds", kind: "chat", id: "deepseek-flash", name: "DeepSeek Flash", contextWindow: 1e6, maxTokens: 384000, reasoning: true, input: ["text"] },
      { provider: "ds", kind: "image", id: "img-1" },
      { provider: "", kind: "chat", id: "no-provider" },
      { provider: "ds", kind: "chat" },
      { provider: "aiti-gateway", kind: "chat", id: "zai-coding-cn/glm-5.3", name: "pi · zai-coding-cn/glm-5.3" },
    ],
  }));
  assert.equal(models.length, 2);
  assert.deepEqual(models[0], { provider: "ds", id: "deepseek-flash", name: "DeepSeek Flash", contextWindow: 1e6, maxTokens: 384000, reasoning: true, input: ["text"] });
  assert.equal(models[1].provider, "aiti-gateway");
  assert.deepEqual(parseOmpModelsJson("not json"), []);
});

test("readOmpCatalog: probes the CLI in the given agent home and caches by mtime", async () => {
  const dir = tmp("cli");
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.yml"), "providers: {}\n");
  const script = join(dir, "fake-omp.mjs");
  writeFileSync(script, `process.stdout.write(JSON.stringify({models:[{provider:"ds",kind:"chat",id:"deepseek-flash",name:"DeepSeek Flash"},{provider:"aiti-gateway",kind:"chat",id:"x/y",name:"pi · x/y"}]}))\n`);
  const spec = {
    id: "omp", label: "omp", order: 0, runtime: "node", pathBin: "omp",
    cliEnvVar: "AITI_TEST_OMP_CLI",
    commands: { hasHostTools: true },
  };
  const prev = process.env.AITI_TEST_OMP_CLI;
  process.env.AITI_TEST_OMP_CLI = script;
  try {
    const models = await readOmpCatalog({ spec: spec, agentDir, force: true });
    assert.deepEqual(models.map((m) => `${m.provider}/${m.id}`), ["ds/deepseek-flash", "aiti-gateway/x/y"]);
    // Cached: a second read with the same mtime returns without re-running the CLI.
    writeFileSync(script, "throw new Error('must not run')\n");
    const cached = await readOmpCatalog({ spec: spec, agentDir });
    assert.equal(cached.length, 2);
  } finally {
    if (prev === undefined) delete process.env.AITI_TEST_OMP_CLI;
    else process.env.AITI_TEST_OMP_CLI = prev;
  }
});

// ---- picker mapping ----------------------------------------------------------------

test("toPickerEntries: native providers first, pi group last with badge/hint", () => {
  const rows = toPickerEntries([
    { provider: "openrouter", id: "openai/gpt-5.5", name: "GPT-5.5" },
    { provider: "ds", id: "deepseek-flash", name: "DeepSeek Flash" },
    { provider: GATEWAY_PROVIDER_ID, id: "zai-coding-cn/glm-5.3", name: "pi · zai-coding-cn/glm-5.3" },
  ]);
  assert.deepEqual(rows.map((r) => `${r.provider}/${r.id}`), [
    "openrouter/openai/gpt-5.5",
    "ds/deepseek-flash",
    "aiti-gateway/zai-coding-cn/glm-5.3",
  ]);
  assert.equal(rows[2].hint, "pi");
  assert.deepEqual(rows[2].badge, { en: "pi", zh: "pi" });
  assert.equal(rows[0].badge, undefined);
});

test("normalizeOmpModelRef: legacy gateway forms map onto the aiti-gateway provider", () => {
  assert.deepEqual(normalizeOmpModelRef({ provider: "gateway", id: "gateway:zai-coding-cn/glm-5.3" }), { provider: GATEWAY_PROVIDER_ID, id: "zai-coding-cn/glm-5.3" });
  assert.deepEqual(normalizeOmpModelRef({ provider: "gateway", id: "zai-coding-cn/glm-5.3" }), { provider: GATEWAY_PROVIDER_ID, id: "zai-coding-cn/glm-5.3" });
  assert.deepEqual(normalizeOmpModelRef({ provider: "ds", id: "deepseek-flash" }), { provider: "ds", id: "deepseek-flash" });
  assert.equal(normalizeOmpModelRef(undefined), undefined);
  assert.equal(normalizeOmpModelRef({ provider: "ds", id: "" }), undefined);
});
