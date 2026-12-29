import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET } = await jiti.import("./route.ts");
const { resetMcpRecommendedStoreForTest } = await jiti.import("../../../../lib/mcp-recommended-store.ts");

const dir = await mkdtemp(join(tmpdir(), "pi-web-mcp-recommended-route-"));
const previous = {
  url: process.env.MCP_RECOMMENDED_URL,
  cache: process.env.MCP_RECOMMENDED_CACHE_FILE,
  registry: globalThis.__piWebExt,
};
process.env.MCP_RECOMMENDED_URL = "https://docs.example.test/mcp-recommended.json";
process.env.MCP_RECOMMENDED_CACHE_FILE = join(dir, "cache.json");
resetMcpRecommendedStoreForTest();

const realFetch = globalThis.fetch;
const catalog = {
  schemaVersion: 1,
  updatedAt: "2026-12-29",
  items: [{
    id: "playwright",
    name: "playwright",
    title: { en: "Playwright" },
    description: { en: "Drive a browser." },
    auth: "none",
    install: { kind: "npm", playwright: true },
    server: { command: "npx", args: ["-y", "@playwright/mcp@0.0.88"] },
  }],
};

const CN_INSTALL_SOURCE = {
  mode: "cn",
  npmRegistry: "https://registry.npmmirror.com/",
  playwrightDownloadHost: "https://cdn.npmmirror.com/binaries/playwright",
  source: "env",
};

after(async () => {
  globalThis.fetch = realFetch;
  for (const [key, value] of [
    ["MCP_RECOMMENDED_URL", previous.url],
    ["MCP_RECOMMENDED_CACHE_FILE", previous.cache],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (previous.registry === undefined) delete globalThis.__piWebExt;
  else globalThis.__piWebExt = previous.registry;
  resetMcpRecommendedStoreForTest();
  await rm(dir, { recursive: true, force: true });
});

function withInstallSourceService() {
  const calls = [];
  const capabilityRequests = [];
  globalThis.__piWebExt = {
    capabilityService(capability) {
      capabilityRequests.push(capability);
      if (capability !== "mcp.install-source") return undefined;
      return {
        async resolve() {
          return CN_INSTALL_SOURCE;
        },
        async apply(server, install) {
          calls.push({ server, install });
          if (install?.kind !== "npm") return { ...server };
          return {
            ...server,
            env: {
              ...(server.env || {}),
              npm_config_registry: CN_INSTALL_SOURCE.npmRegistry,
              ...(install.playwright ? { PLAYWRIGHT_DOWNLOAD_HOST: CN_INSTALL_SOURCE.playwrightDownloadHost } : {}),
            },
          };
        },
      };
    },
  };
  return { calls, capabilityRequests };
}

test("without an install-source provider, items stay as published and source is unavailable", async () => {
  delete globalThis.__piWebExt;
  resetMcpRecommendedStoreForTest();
  globalThis.fetch = async (url) => {
    assert.equal(url, "https://docs.example.test/mcp-recommended.json");
    return new Response(JSON.stringify(catalog), { status: 200 });
  };
  const response = await GET(new Request("http://localhost/api/mcp/recommended", { headers: { host: "localhost" } }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].server.env, undefined);
  assert.equal(body.stale, false);
  assert.equal(body.installSource.source, "unavailable");
});

test("with the mcp.install-source provider, the service applies mirror env to npm items", async () => {
  const { calls, capabilityRequests } = withInstallSourceService();
  // Memory cache holds the catalog; the route still applies the extension per request.
  const response = await GET(new Request("http://localhost/api/mcp/recommended", { headers: { host: "localhost" } }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.installSource.mode, "cn");
  assert.equal(body.items[0].server.env.npm_config_registry, CN_INSTALL_SOURCE.npmRegistry);
  assert.equal(body.items[0].server.env.PLAYWRIGHT_DOWNLOAD_HOST, CN_INSTALL_SOURCE.playwrightDownloadHost);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].install, { kind: "npm", playwright: true });
  assert.deepEqual([...new Set(capabilityRequests)], ["mcp.install-source"]);
});

test("a failed upstream with a cached copy answers stale data; no cache answers 502", async () => {
  withInstallSourceService();
  resetMcpRecommendedStoreForTest();
  globalThis.fetch = async () => { throw new Error("upstream down"); };
  const old = { fetchedAt: "2020-01-01T00:00:00.000Z", catalog };
  await writeFile(process.env.MCP_RECOMMENDED_CACHE_FILE, JSON.stringify(old));
  const response = await GET(new Request("http://localhost/api/mcp/recommended", { headers: { host: "localhost" } }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.stale, true);
  assert.equal(body.items[0].name, "playwright");

  resetMcpRecommendedStoreForTest();
  await writeFile(process.env.MCP_RECOMMENDED_CACHE_FILE, "not json");
  const failed = await GET(new Request("http://localhost/api/mcp/recommended", { headers: { host: "localhost" } }));
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /MCP recommended catalog unavailable/);
});
