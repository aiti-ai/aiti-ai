import assert from "node:assert/strict";
import test from "node:test";
import {
  MCP_NPMJS_REGISTRY,
  MCP_NPMMIRROR_REGISTRY,
  MCP_PLAYWRIGHT_CN_HOST,
  applyMcpInstallSourceToServer,
  mcpInstallSourceEnv,
  resetMcpInstallSourceCacheForTest,
  resolveMcpInstallSource,
} from "./install-source.ts";

const env = (overrides = {}) => ({ ...overrides });
const okFetch = (delays = {}) => async (url) => {
  const key = String(url).includes("npmmirror") ? "mirror" : "npmjs";
  await new Promise((resolve) => setTimeout(resolve, delays[key] ?? 0));
  return new Response("{}", { status: 200 });
};

test("forced cn / official modes pick their registry and Playwright CDN", async () => {
  resetMcpInstallSourceCacheForTest();
  const cn = await resolveMcpInstallSource({ env: env({ AITI_MCP_MIRROR: "cn" }) });
  assert.equal(cn.mode, "cn");
  assert.equal(cn.npmRegistry, MCP_NPMMIRROR_REGISTRY);
  assert.equal(cn.playwrightDownloadHost, MCP_PLAYWRIGHT_CN_HOST);

  resetMcpInstallSourceCacheForTest();
  const official = await resolveMcpInstallSource({ env: env({ AITI_MCP_MIRROR: "official" }) });
  assert.equal(official.mode, "official");
  assert.equal(official.npmRegistry, MCP_NPMJS_REGISTRY);
  assert.equal(official.playwrightDownloadHost, undefined);
});

test("explicit registry and user npm registry are respected as-is", async () => {
  resetMcpInstallSourceCacheForTest();
  const explicit = await resolveMcpInstallSource({ env: env({ AITI_MCP_NPM_REGISTRY: "https://npm.example.com" }) });
  assert.equal(explicit.npmRegistry, "https://npm.example.com/");
  assert.equal(explicit.source, "env");
  assert.equal(explicit.mode, "official");

  resetMcpInstallSourceCacheForTest();
  const user = await resolveMcpInstallSource({ env: env({ NPM_CONFIG_REGISTRY: "https://registry.npmmirror.com" }) });
  assert.equal(user.npmRegistry, MCP_NPMMIRROR_REGISTRY);
  assert.equal(user.source, "user-config");
  assert.equal(user.mode, "cn");
  assert.equal(user.playwrightDownloadHost, MCP_PLAYWRIGHT_CN_HOST);

  resetMcpInstallSourceCacheForTest();
  const forcedOfficialWithUserMirror = await resolveMcpInstallSource({
    env: env({ AITI_MCP_MIRROR: "official", NPM_CONFIG_REGISTRY: "https://registry.npmmirror.com" }),
  });
  assert.equal(forcedOfficialWithUserMirror.npmRegistry, MCP_NPMMIRROR_REGISTRY);
  assert.equal(forcedOfficialWithUserMirror.mode, "official");
  assert.equal(forcedOfficialWithUserMirror.playwrightDownloadHost, undefined);
});

test("auto mode probes both registries and picks the faster one", async () => {
  resetMcpInstallSourceCacheForTest();
  const cn = await resolveMcpInstallSource({ env: env(), fetchImpl: okFetch({ npmjs: 30, mirror: 1 }) });
  assert.equal(cn.mode, "cn");
  assert.equal(cn.source, "probe:mirror");

  resetMcpInstallSourceCacheForTest();
  const official = await resolveMcpInstallSource({ env: env(), fetchImpl: okFetch({ npmjs: 1, mirror: 30 }) });
  assert.equal(official.mode, "official");
  assert.equal(official.source, "probe:npmjs");

  resetMcpInstallSourceCacheForTest();
  const onlyMirror = await resolveMcpInstallSource({
    env: env(),
    fetchImpl: async (url) => {
      if (String(url).includes("npmjs")) throw new Error("offline");
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(onlyMirror.mode, "cn");
  assert.equal(onlyMirror.source, "probe:mirror");

  resetMcpInstallSourceCacheForTest();
  const bothFail = await resolveMcpInstallSource({
    env: env(),
    fetchImpl: async () => { throw new Error("offline"); },
  });
  assert.equal(bothFail.mode, "official");
  assert.equal(bothFail.source, "probe:fallback");
});

test("probe results are cached for ten minutes", async () => {
  resetMcpInstallSourceCacheForTest();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  };
  const first = await resolveMcpInstallSource({ env: env(), fetchImpl, now: 1_000 });
  assert.equal(calls, 2);
  await resolveMcpInstallSource({ env: env(), fetchImpl, now: 10_000 });
  assert.equal(calls, 2);
  await resolveMcpInstallSource({ env: env(), fetchImpl, now: 1_000 + 10 * 60_000 + 1 });
  assert.equal(calls, 4);
  assert.ok(first.npmRegistry);
});

test("mirror env applies only to npm installs and playwright gets the CDN host", () => {
  const cn = {
    mode: "cn",
    npmRegistry: MCP_NPMMIRROR_REGISTRY,
    playwrightDownloadHost: MCP_PLAYWRIGHT_CN_HOST,
    source: "env",
  };
  const playwright = applyMcpInstallSourceToServer(
    { command: "npx", args: ["-y", "@playwright/mcp@0.0.88"] },
    { kind: "npm", playwright: true },
    cn,
  );
  assert.equal(playwright.env.npm_config_registry, MCP_NPMMIRROR_REGISTRY);
  assert.equal(playwright.env.PLAYWRIGHT_DOWNLOAD_HOST, MCP_PLAYWRIGHT_CN_HOST);

  const chrome = applyMcpInstallSourceToServer(
    { command: "npx", args: ["-y", "chrome-devtools-mcp@1.17.0"] },
    { kind: "npm" },
    cn,
  );
  assert.equal(chrome.env.npm_config_registry, MCP_NPMMIRROR_REGISTRY);
  assert.equal(chrome.env.PLAYWRIGHT_DOWNLOAD_HOST, undefined);

  const http = applyMcpInstallSourceToServer(
    { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer x" } },
    { kind: "http" },
    cn,
  );
  assert.equal(http.env, undefined);

  const withCatalogEnv = applyMcpInstallSourceToServer(
    { command: "npx", args: ["x"], env: { CUSTOM: "1", npm_config_registry: "https://mine.example/" } },
    { kind: "npm" },
    cn,
  );
  assert.equal(withCatalogEnv.env.CUSTOM, "1");
  assert.equal(withCatalogEnv.env.npm_config_registry, "https://mine.example/");
  assert.deepEqual(mcpInstallSourceEnv(cn), {
    npm_config_registry: MCP_NPMMIRROR_REGISTRY,
    npm_config_update_notifier: "false",
  });
});
