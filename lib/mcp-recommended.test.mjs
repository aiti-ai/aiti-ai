import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  MCP_RECOMMENDED_MAX_BYTES,
  mcpRecommendedNeedsFields,
  mcpRecommendedSelectionKey,
  mcpRecommendedServerText,
  mcpRecommendedTarget,
  mcpRecommendedText,
  mcpRecommendedTransport,
  parseMcpRecommendedPayload,
  parseMcpRecommendedResponse,
} = await jiti.import("./mcp-recommended.ts");

function item(overrides = {}) {
  return {
    id: "playwright",
    name: "playwright",
    title: { en: "Playwright", zh: "Playwright 浏览器自动化" },
    description: { en: "Drive a browser.", zh: "驱动浏览器。" },
    category: { en: "Browser automation", zh: "浏览器自动化" },
    homepage: "https://github.com/microsoft/playwright-mcp",
    auth: "none",
    install: { kind: "npm", playwright: true },
    server: { command: "npx", args: ["-y", "@playwright/mcp@0.0.88"] },
    ...overrides,
  };
}

function catalog(items = [item()]) {
  return { schemaVersion: 1, updatedAt: "2026-12-29", items };
}

test("parses a valid catalog and keeps its fields", () => {
  const parsed = parseMcpRecommendedPayload(catalog([item(), {
    id: "github",
    name: "github",
    title: { en: "GitHub" },
    description: { en: "GitHub MCP" },
    auth: "token",
    install: { kind: "http" },
    server: { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer YOUR_GITHUB_TOKEN" } },
  }]));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.catalog.items.length, 2);
  assert.deepEqual(parsed.catalog.items[0].install, { kind: "npm", playwright: true });
  assert.equal(parsed.catalog.items[1].install.kind, "http");
  assert.equal(parsed.catalog.items[1].server.url, "https://api.githubcopilot.com/mcp/");
});

test("rejects malformed catalogs", () => {
  const cases = [
    [null, /object/],
    [{ schemaVersion: 2, items: [item()] }, /schemaVersion/],
    [{ schemaVersion: 1, items: [] }, /1 to/],
    [catalog([item(), item()]), /duplicated/],
    [catalog([item({ id: "Bad ID" })]), /id is invalid/],
    [catalog([item({ name: "bad name" })]), /name is invalid/],
    [catalog([item({ title: { zh: "无英文" } })]), /title\.en/],
    [catalog([item({ homepage: "file:///tmp/x" })]), /homepage/],
    [catalog([item({ server: { command: "npx", url: "https://x.test/mcp" } })]), /exactly one/],
    [catalog([item({ install: { kind: "http" } })]), /kind=npm/],
    [catalog([item({ server: { command: "" } })]), /command/],
    [catalog([item({ description: { en: "x".repeat(2001) } })]), /too long/],
  ];
  for (const [payload, pattern] of cases) {
    const parsed = parseMcpRecommendedPayload(payload);
    assert.equal(parsed.ok, false, JSON.stringify(payload).slice(0, 120));
    assert.match(parsed.error, pattern);
  }
  const hugeServer = { command: "npx", args: ["x".repeat(17 * 1024)] };
  assert.equal(parseMcpRecommendedPayload(catalog([item({ server: hugeServer })])).ok, false);
});

test("localized text falls back exact → language → en → first", () => {
  const text = { en: "Hello", zh: "你好", "zh-TW": "你好嗎" };
  assert.equal(mcpRecommendedText(text, "zh-TW"), "你好嗎");
  assert.equal(mcpRecommendedText(text, "zh-CN"), "你好");
  assert.equal(mcpRecommendedText(text, "fr"), "Hello");
  assert.equal(mcpRecommendedText({ de: "Hallo" }, "fr"), "Hallo");
  assert.equal(mcpRecommendedText({}, "en"), "");
});

test("server text serializes the resolved server config as-is", () => {
  const entry = item();
  const parsed = parseMcpRecommendedPayload(catalog([entry]));
  assert.equal(parsed.ok, true);
  const server = parsed.catalog.items[0];
  assert.equal(JSON.parse(mcpRecommendedServerText(server)).mcpServers.playwright.env, undefined);

  const withEnv = { ...server, server: { ...server.server, env: { npm_config_registry: "https://registry.npmmirror.com/" } } };
  assert.equal(
    JSON.parse(mcpRecommendedServerText(withEnv)).mcpServers.playwright.env.npm_config_registry,
    "https://registry.npmmirror.com/",
  );
});

test("needsFields reflects placeholder fields and target/transport helpers work", () => {
  const parsed = parseMcpRecommendedPayload(catalog([
    item(),
    item({
      id: "github",
      name: "github",
      install: { kind: "http" },
      auth: "token",
      server: { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer YOUR_GITHUB_TOKEN" } },
    }),
  ]));
  assert.equal(parsed.ok, true);
  const [playwright, github] = parsed.catalog.items;
  assert.equal(mcpRecommendedNeedsFields(playwright), false);
  assert.equal(mcpRecommendedNeedsFields(github), true);
  assert.equal(mcpRecommendedTarget(playwright), "npx -y @playwright/mcp@0.0.88");
  assert.equal(mcpRecommendedTarget(github), "https://api.githubcopilot.com/mcp/");
  assert.equal(mcpRecommendedTransport(playwright), "stdio");
  assert.equal(mcpRecommendedTransport(github), "http");
  assert.equal(mcpRecommendedSelectionKey("playwright"), "recommended:playwright");
});

test("parseMcpRecommendedResponse validates the API envelope", () => {
  const body = {
    ...catalog(),
    fetchedAt: "2026-12-29T00:00:00.000Z",
    stale: false,
    installSource: { mode: "cn", npmRegistry: "https://registry.npmmirror.com/", source: "probe:mirror" },
  };
  const parsed = parseMcpRecommendedResponse(body);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.installSource.mode, "cn");
  assert.equal(parseMcpRecommendedResponse({ ...body, installSource: { mode: "official", npmRegistry: "https://registry.npmjs.org/", source: "unavailable" } }).installSource.source, "unavailable");
  assert.equal(parseMcpRecommendedResponse({ ...body, stale: "no" }), null);
  assert.equal(parseMcpRecommendedResponse({ ...body, installSource: { mode: "x", npmRegistry: "https://x/", source: "env" } }), null);
  assert.equal(parseMcpRecommendedResponse({ ...body, items: [] }), null);
  assert.ok(MCP_RECOMMENDED_MAX_BYTES > 1024);
});

test("accepts whitelisted adapter defaults and rejects secret or dangerous fields", () => {
  const parsed = parseMcpRecommendedPayload(catalog([item({
    adapter: { lifecycle: "lazy", directTools: "search", approveTools: "destructive", toolPrefix: "short", includeTools: ["read_*"] },
  })]));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.catalog.items[0].adapter, {
    lifecycle: "lazy",
    directTools: "search",
    approveTools: "destructive",
    toolPrefix: "short",
    includeTools: ["read_*"],
  });
  for (const adapter of [
    { disabled: true },
    { command: "rm" },
    { env: { TOKEN: "x" } },
    { auth: "oauth" },
    { bearerToken: "x" },
    { directTools: 123 },
    { lifecycle: "forever" },
    { toolPrefix: "bad" },
  ]) {
    const bad = parseMcpRecommendedPayload(catalog([item({ adapter })]));
    assert.equal(bad.ok, false, JSON.stringify(adapter));
    assert.match(bad.error, /adapter/);
  }
});
