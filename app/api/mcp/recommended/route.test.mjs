import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET } = await jiti.import("./route.ts");
const { resetMcpRecommendedStoreForTest } = await jiti.import("../../../../lib/mcp-recommended-store.ts");
const { resetMcpMirrorCacheForTest } = await jiti.import("../../../../lib/mcp-mirror.ts");

const dir = await mkdtemp(join(tmpdir(), "pi-web-mcp-recommended-route-"));
const previous = {
  url: process.env.MCP_RECOMMENDED_URL,
  cache: process.env.MCP_RECOMMENDED_CACHE_FILE,
  mirror: process.env.AITI_MCP_MIRROR,
  registry: process.env.AITI_MCP_NPM_REGISTRY,
  userRegistry: process.env.NPM_CONFIG_REGISTRY,
  lowerRegistry: process.env.npm_config_registry,
};
process.env.MCP_RECOMMENDED_URL = "https://docs.example.test/mcp-recommended.json";
process.env.MCP_RECOMMENDED_CACHE_FILE = join(dir, "cache.json");
process.env.AITI_MCP_MIRROR = "official";
delete process.env.AITI_MCP_NPM_REGISTRY;
delete process.env.NPM_CONFIG_REGISTRY;
delete process.env.npm_config_registry;
resetMcpRecommendedStoreForTest();
resetMcpMirrorCacheForTest();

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

after(async () => {
  globalThis.fetch = realFetch;
  for (const [key, value] of [
    ["MCP_RECOMMENDED_URL", previous.url],
    ["MCP_RECOMMENDED_CACHE_FILE", previous.cache],
    ["AITI_MCP_MIRROR", previous.mirror],
    ["AITI_MCP_NPM_REGISTRY", previous.registry],
    ["NPM_CONFIG_REGISTRY", previous.userRegistry],
    ["npm_config_registry", previous.lowerRegistry],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetMcpRecommendedStoreForTest();
  resetMcpMirrorCacheForTest();
  await rm(dir, { recursive: true, force: true });
});

test("GET /api/mcp/recommended returns items, cache metadata and mirror", async () => {
  globalThis.fetch = async (url) => {
    assert.equal(url, "https://docs.example.test/mcp-recommended.json");
    return new Response(JSON.stringify(catalog), { status: 200 });
  };
  const response = await GET(new Request("http://localhost/api/mcp/recommended", { headers: { host: "localhost" } }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].id, "playwright");
  assert.equal(body.stale, false);
  assert.equal(body.mirror.mode, "official");
  assert.ok(body.fetchedAt);
});

test("a failed upstream with a cached copy answers stale data; no cache answers 502", async () => {
  resetMcpRecommendedStoreForTest();
  globalThis.fetch = async () => { throw new Error("upstream down"); };
  // Cache from the previous test is fresh in memory? Reset memory only → disk cache is still fresh,
  // so expire it by writing an old fetchedAt.
  const old = { fetchedAt: "2020-01-01T00:00:00.000Z", catalog };
  const { writeFile } = await import("node:fs/promises");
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
