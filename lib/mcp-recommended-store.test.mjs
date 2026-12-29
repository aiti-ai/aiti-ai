import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  loadMcpRecommendedCatalog,
  resetMcpRecommendedStoreForTest,
} = await jiti.import("./mcp-recommended-store.ts");

const dir = await mkdtemp(join(tmpdir(), "pi-web-mcp-rec-"));
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const catalog = (description = "Drive a browser.") => ({
  schemaVersion: 1,
  updatedAt: "2026-12-29",
  items: [{
    id: "playwright",
    name: "playwright",
    title: { en: "Playwright" },
    description: { en: description },
    auth: "none",
    install: { kind: "npm", playwright: true },
    server: { command: "npx", args: ["-y", "@playwright/mcp@0.0.88"] },
  }],
});

const jsonFetch = (payload) => async () => new Response(JSON.stringify(payload), { status: 200 });
const options = (overrides = {}) => ({
  env: {},
  url: "https://docs.example/mcp-recommended.json",
  cacheFile: join(dir, "cache", "mcp-recommended.json"),
  ttlMs: 60_000,
  ...overrides,
});

test("downloads once, writes the disk cache and serves memory hits", async () => {
  resetMcpRecommendedStoreForTest();
  const cacheFile = join(dir, "cache", "memory.json");
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify(catalog()), { status: 200 });
  };
  const first = await loadMcpRecommendedCatalog(options({ cacheFile, now: () => 1_000, fetchImpl }));
  assert.equal(first.source, "network");
  assert.equal(first.stale, false);
  assert.equal(first.catalog.items[0].name, "playwright");
  assert.equal(calls, 1);
  assert.ok(existsSync(cacheFile));
  const stored = JSON.parse(await readFile(cacheFile, "utf8"));
  assert.equal(stored.fetchedAt, new Date(1_000).toISOString());

  const second = await loadMcpRecommendedCatalog(options({ cacheFile, now: () => 2_000, fetchImpl }));
  assert.equal(second.source, "memory");
  assert.equal(calls, 1);
});

test("after expiry refreshes from the network; a failed refresh falls back stale", async () => {
  resetMcpRecommendedStoreForTest();
  const cacheFile = join(dir, "cache", "stale.json");
  const fresh = await loadMcpRecommendedCatalog(options({ cacheFile, now: () => 1_000, fetchImpl: jsonFetch(catalog("v1")) }));
  assert.equal(fresh.catalog.items[0].description.en, "v1");

  const refreshed = await loadMcpRecommendedCatalog({
    ...options({ cacheFile, now: () => 100_000 }),
    fetchImpl: jsonFetch(catalog("v2")),
  });
  assert.equal(refreshed.source, "network");
  assert.equal(refreshed.stale, false);
  assert.equal(refreshed.catalog.items[0].description.en, "v2");

  resetMcpRecommendedStoreForTest();
  const offline = await loadMcpRecommendedCatalog({
    ...options({ cacheFile, now: () => 100_000 + 120_000 }),
    fetchImpl: async () => { throw new Error("offline"); },
  });
  assert.equal(offline.source, "cache");
  assert.equal(offline.stale, true);
  assert.equal(offline.catalog.items[0].description.en, "v2");
});

test("disk cache is reused after a process restart (memory empty)", async () => {
  const cacheFile = join(dir, "cache", "restart.json");
  resetMcpRecommendedStoreForTest();
  await loadMcpRecommendedCatalog(options({ cacheFile, now: () => 10_000, fetchImpl: jsonFetch(catalog()) }));
  resetMcpRecommendedStoreForTest();
  let called = false;
  const loaded = await loadMcpRecommendedCatalog({
    ...options({ cacheFile, now: () => 20_000 }),
    fetchImpl: async () => { called = true; return new Response("{}"); },
  });
  assert.equal(loaded.source, "disk");
  assert.equal(loaded.stale, false);
  assert.equal(called, false);
});

test("no cache plus failure throws a readable error; invalid payload is rejected", async () => {
  resetMcpRecommendedStoreForTest();
  await assert.rejects(
    () => loadMcpRecommendedCatalog(options({
      cacheFile: join(dir, "cache", "none.json"),
      fetchImpl: async () => { throw new Error("offline"); },
    })),
    /MCP recommended catalog unavailable/,
  );
  resetMcpRecommendedStoreForTest();
  await assert.rejects(
    () => loadMcpRecommendedCatalog(options({
      cacheFile: join(dir, "cache", "bad.json"),
      fetchImpl: jsonFetch({ schemaVersion: 1, items: [] }),
    })),
    /1 to 30/,
  );
  resetMcpRecommendedStoreForTest();
  await assert.rejects(
    () => loadMcpRecommendedCatalog(options({
      cacheFile: join(dir, "cache", "big.json"),
      fetchImpl: async () => new Response("x".repeat(300 * 1024), { status: 200 }),
    })),
    /too large/,
  );
});
