import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { McpConfigView } = await jiti.import("./McpConfig.tsx");

const h = React.createElement;

function render(element) {
  return renderToStaticMarkup(h(I18nProvider, null, element));
}

function text(html) {
  return html
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const item = (overrides = {}) => ({
  id: "playwright",
  name: "playwright",
  title: { en: "Playwright", zh: "Playwright 浏览器自动化" },
  description: { en: "Drive a real browser.", zh: "驱动真实浏览器。" },
  category: { en: "Browser automation", zh: "浏览器自动化" },
  homepage: "https://github.com/microsoft/playwright-mcp",
  auth: "none",
  install: { kind: "npm", playwright: true },
  server: { command: "npx", args: ["-y", "@playwright/mcp@0.0.88"] },
  ...overrides,
});

const github = item({
  id: "github",
  name: "github",
  title: { en: "GitHub" },
  description: { en: "GitHub MCP." },
  category: { en: "Source control" },
  install: { kind: "http" },
  auth: "token",
  server: {
    type: "http",
    url: "https://api.githubcopilot.com/mcp/",
    headers: { Authorization: "Bearer YOUR_GITHUB_TOKEN" },
  },
});

const installSource = {
  mode: "cn",
  npmRegistry: "https://registry.npmmirror.com/",
  playwrightDownloadHost: "https://cdn.npmmirror.com/binaries/playwright",
  source: "probe:mirror",
};

const overview = {
  mcp: { available: true },
  codemode: { sandbox: { state: "available" }, builtinDisabled: false, preference: "automatic" },
  files: [{ scope: "global", path: "/Users/me/.pi/agent/mcp.json", exists: true, problems: [] }],
  servers: [],
};

function view(props = {}) {
  return render(h(McpConfigView, {
    cwd: null,
    load: { state: "loaded", data: overview },
    selected: "recommended:playwright",
    refreshing: false,
    embedded: true,
    recommended: {
      state: "loaded",
      items: [item(), github],
      stale: false,
      installSource,
      fetchedAt: "2026-12-29T00:00:00.000Z",
    },
    onSelect() {},
    onRefresh() {},
    onClose() {},
    ...props,
  }));
}

test("the sidebar lists recommended entries with setup badges", () => {
  const html = view({ selected: null });
  const shown = text(html);
  assert.match(shown, /Recommended/);
  assert.match(shown, /Playwright/);
  assert.match(shown, /GitHub/);
  assert.match(shown, /Setup/);
  assert.match(html, /aria-label="Playwright \(recommended\)"/);
});

test("selecting a no-field recommendation shows Add and Open in add pane", () => {
  const shown = text(view());
  assert.match(shown, /Drive a real browser\./);
  assert.match(shown, /npx -y @playwright\/mcp@0\.0\.88/);
  assert.match(shown, /npmmirror mirror/);
  assert.match(shown, /Add/);
  assert.match(shown, /Open in add pane/);
  assert.match(shown, /Adds to the global mcp\.json/);
});

test("selecting a placeholder recommendation asks to configure and add", () => {
  const shown = text(view({ selected: "recommended:github" }));
  assert.match(shown, /GitHub MCP\./);
  assert.match(shown, /Configure & add/);
  assert.match(shown, /This server needs values/);
  assert.match(shown, /Remote service/);
});

test("an installed recommendation shows the added badge and Show added", () => {
  const shown = text(view({
    load: {
      state: "loaded",
      data: { ...overview, servers: [{ name: "playwright", scope: "global", sourcePath: "/x/mcp.json", configKey: "k", enabled: true, validated: true, envNames: [], headerNames: [], usesOAuth: false, commandFields: [], variableReferences: [], masked: false }] },
    },
  }));
  assert.match(shown, /Added/);
  assert.match(shown, /Show added/);
});

test("stale catalog and direct-add failure are shown in the pane", () => {
  const shown = text(view({
    recommended: {
      state: "loaded",
      items: [item(), github],
      stale: true,
      installSource,
      fetchedAt: "2026-12-29T00:00:00.000Z",
    },
    recommendedFailure: { id: "playwright", failure: { error: "name taken", reason: "name-taken", timedOut: false } },
  }));
  assert.match(shown, /Could not refresh recommendations/);
  assert.match(shown, /Not added:/);
});
