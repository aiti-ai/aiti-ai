import assert from "node:assert/strict";
import test from "node:test";
import ext from "./index.ts";
import { resetMcpInstallSourceCacheForTest } from "./install-source.ts";

const previousMode = process.env.AITI_MCP_MIRROR;
const previousRegistry = process.env.AITI_MCP_NPM_REGISTRY;
const previousUserRegistry = process.env.NPM_CONFIG_REGISTRY;
const previousLowerRegistry = process.env.npm_config_registry;
const previousPlaywrightHost = process.env.AITI_PLAYWRIGHT_DOWNLOAD_HOST;
const previousPlaywright = process.env.PLAYWRIGHT_DOWNLOAD_HOST;
const previousChromiumHost = process.env.PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST;

process.env.AITI_MCP_MIRROR = "cn";
for (const key of [
  "AITI_MCP_NPM_REGISTRY",
  "NPM_CONFIG_REGISTRY",
  "npm_config_registry",
  "AITI_PLAYWRIGHT_DOWNLOAD_HOST",
  "PLAYWRIGHT_DOWNLOAD_HOST",
  "PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST",
]) delete process.env[key];
resetMcpInstallSourceCacheForTest();

test.after(() => {
  for (const [key, value] of [
    ["AITI_MCP_MIRROR", previousMode],
    ["AITI_MCP_NPM_REGISTRY", previousRegistry],
    ["NPM_CONFIG_REGISTRY", previousUserRegistry],
    ["npm_config_registry", previousLowerRegistry],
    ["AITI_PLAYWRIGHT_DOWNLOAD_HOST", previousPlaywrightHost],
    ["PLAYWRIGHT_DOWNLOAD_HOST", previousPlaywright],
    ["PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST", previousChromiumHost],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetMcpInstallSourceCacheForTest();
});

test("manifest declares the mcp.install-source capability and startup provides its implementation service", async () => {
  assert.deepEqual(ext.provides, ["mcp.install-source"]);
  let providedKey;
  let service;
  ext.server.startup({
    services: {
      provide(key, impl) {
        providedKey = key;
        service = impl;
      },
    },
  });
  assert.equal(providedKey, "aiti-mcp-install-source.mcp.install-source");
  const profile = await service.resolve();
  assert.equal(profile.mode, "cn");
  assert.equal(profile.npmRegistry, "https://registry.npmmirror.com/");
  const applied = await service.apply({ command: "npx", args: ["-y", "@playwright/mcp@0.0.88"] }, { kind: "npm", playwright: true });
  assert.equal(applied.env.npm_config_registry, "https://registry.npmmirror.com/");
  assert.equal(applied.env.PLAYWRIGHT_DOWNLOAD_HOST, "https://cdn.npmmirror.com/binaries/playwright");
});

test("HTTP API exposes profile and apply", async () => {
  const profileRes = await ext.server.api(new Request("http://local/profile"), { path: ["profile"], method: "GET" });
  assert.equal(profileRes.status, 200);
  assert.equal((await profileRes.json()).mode, "cn");

  const applyRes = await ext.server.api(new Request("http://local/apply", {
    method: "POST",
    body: JSON.stringify({ server: { command: "npx", args: ["-y", "demo"] }, install: { kind: "npm" } }),
    headers: { "content-type": "application/json" },
  }), { path: ["apply"], method: "POST" });
  assert.equal(applyRes.status, 200);
  const body = await applyRes.json();
  assert.equal(body.server.env.npm_config_registry, "https://registry.npmmirror.com/");
  assert.equal(body.installSource.mode, "cn");

  const bad = await ext.server.api(new Request("http://local/apply", {
    method: "POST",
    body: JSON.stringify({ server: "nope" }),
    headers: { "content-type": "application/json" },
  }), { path: ["apply"], method: "POST" });
  assert.equal(bad.status, 400);
});
