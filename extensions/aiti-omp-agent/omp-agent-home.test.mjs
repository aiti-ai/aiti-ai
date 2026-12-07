/**
 * omp-agent-home.test — managed agent home (merged models.yml) + catalog/picker helpers.
 *
 * Covers the measured omp 18.16 facts the wiring depends on:
 *   - models.yml is the authoritative user-provider file (models.json is ignored);
 *   - a managed home links the user's entries through and never writes into the user's file;
 *   - the CLI catalog (omp models --json) is the reliable read (the RPC is frame-bounded);
 *   - picker rows keep native providers first, the pi group last.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
  syncOmpAgentHome,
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

test("ompUserAgentDir: PI_CODING_AGENT_DIR wins, profile scopes the default", () => {
  assert.equal(ompUserAgentDir({ PI_CODING_AGENT_DIR: "/x/agent", HOME: "/home/u" }), "/x/agent");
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

// ---- managed home ------------------------------------------------------------------

test("syncOmpAgentHome: links user entries through, writes the merged models.yml", () => {
  const user = tmp("user");
  const home = tmp("home");
  writeFileSync(join(user, "models.yml"), "providers:\n  ds:\n    api: openai-completions\n    baseUrl: https://api.deepseek.com/v1\n    apiKey: rsec_ds\n    models:\n      - id: deepseek-flash\n");
  writeFileSync(join(user, "mcp.json"), '{"mcpServers":{}}\n');
  mkdirSync(join(user, "sessions"), { recursive: true });

  assert.equal(syncOmpAgentHome({ home, userAgentDir: user, gateway: GATEWAY_PROVIDER }), true);
  // Everything but models.yml is a link to the user's entry (absolute target).
  assert.equal(readlinkSync(join(home, "mcp.json")), join(user, "mcp.json"));
  assert.equal(readlinkSync(join(home, "sessions")), join(user, "sessions"));
  const models = readFileSync(join(home, "models.yml"), "utf8");
  assert.match(models, /ds:/);
  assert.match(models, new RegExp(`${GATEWAY_PROVIDER_ID}:`));
  // The user's own file is untouched.
  assert.match(readFileSync(join(user, "models.yml"), "utf8"), /^providers:\n  ds:/);
  assert.ok(!readFileSync(join(user, "models.yml"), "utf8").includes(GATEWAY_PROVIDER_ID));
});

test("syncOmpAgentHome: never writes through a stale models.yml symlink", () => {
  const user = tmp("user2");
  const home = tmp("home2");
  const userModels = join(user, "models.yml");
  writeFileSync(userModels, "providers:\n  ds:\n    api: openai-completions\n    baseUrl: https://x/v1\n    apiKey: k\n    models:\n      - id: m\n");
  const before = readFileSync(userModels, "utf8");
  symlinkSync(userModels, join(home, "models.yml")); // state left by an older build
  assert.equal(syncOmpAgentHome({ home, userAgentDir: user, gateway: GATEWAY_PROVIDER }), true);
  assert.equal(readFileSync(userModels, "utf8"), before, "the user's file must not be rewritten");
  assert.match(readFileSync(join(home, "models.yml"), "utf8"), new RegExp(`${GATEWAY_PROVIDER_ID}:`));
});

test("syncOmpAgentHome: gateway null → user's models.yml linked through unchanged", () => {
  const user = tmp("user3");
  const home = tmp("home3");
  writeFileSync(join(user, "models.yml"), "providers: {}\n");
  assert.equal(syncOmpAgentHome({ home, userAgentDir: user, gateway: null }), true);
  assert.equal(readlinkSync(join(home, "models.yml")), join(user, "models.yml"));
});

test("syncOmpAgentHome: managed home is owner-only, models.yml 0600 (token file)", () => {
  if (process.platform === "win32") return; // POSIX modes only
  const user = tmp("user5");
  const home = tmp("home5");
  writeFileSync(join(user, "models.yml"), "providers: {}\n");
  assert.equal(syncOmpAgentHome({ home, userAgentDir: user, gateway: GATEWAY_PROVIDER }), true);
  assert.equal(statSync(home).mode & 0o777, 0o700, "home dir must be owner-only");
  assert.equal(statSync(join(home, "models.yml")).mode & 0o777, 0o600, "models.yml carries the gateway token");
});

test("syncOmpAgentHome: gateway null replaces a stale generated models.yml with the user link", () => {
  const user = tmp("user6");
  const home = tmp("home6");
  writeFileSync(join(user, "models.yml"), "providers: {}\n");
  writeFileSync(join(home, "models.yml"), "providers: {stale: {}}\n"); // generated by a previous build
  assert.equal(syncOmpAgentHome({ home, userAgentDir: user, gateway: null }), true);
  assert.equal(readlinkSync(join(home, "models.yml")), join(user, "models.yml"));
});

test("syncOmpAgentHome: invalid user YAML → false (native home kept)", () => {
  const user = tmp("user4");
  const home = tmp("home4");
  writeFileSync(join(user, "models.yml"), "providers: [unclosed\n");
  assert.equal(syncOmpAgentHome({ home, userAgentDir: user, gateway: GATEWAY_PROVIDER }), false);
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
