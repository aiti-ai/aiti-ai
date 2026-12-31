import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const root = realpathSync(await mkdtemp(join(tmpdir(), "pi-web-mcp-adapter-route-")));
const agentDir = join(root, "agent");
const cwd = join(root, "project");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousDisable = process.env.PI_WEB_DISABLE_MCP;
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_WEB_DISABLE_MCP;
for (const key of ["API_ALLOW_ORIGINS", "PI_WEB_BASE_DOMAIN", "PI_WEB_ALLOWED_HOSTS", "PI_WEB_HOSTNAME"]) delete process.env[key];
await mkdir(agentDir, { recursive: true });
await mkdir(join(cwd, ".pi"), { recursive: true });
const pkgDir = join(agentDir, "npm", "node_modules", "pi-mcp-adapter");
await mkdir(pkgDir, { recursive: true });
await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "pi-mcp-adapter", version: "7.0.1", pi: { extensions: ["./index.ts"] } }));
await writeFile(join(pkgDir, "index.ts"), "export default {};\n");
await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"], packages: ["npm:pi-mcp-adapter"] }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { GET, POST } = await jiti.import("./route.ts");
const { POST: signInPost } = await jiti.import("./sign-in/route.ts");
allowFileRoot(cwd);

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousDisable === undefined) delete process.env.PI_WEB_DISABLE_MCP;
  else process.env.PI_WEB_DISABLE_MCP = previousDisable;
  await rm(root, { recursive: true, force: true });
});

const adapterPath = join(agentDir, "mcp-adapter.json");
const projectAdapterPath = join(cwd, ".pi", "mcp-adapter.json");
const trustPath = join(agentDir, "trust.json");
const store = new ProjectTrustStore(agentDir);
const adapterText = `${JSON.stringify({
  settings: { toolSearch: true },
  mcpServers: {
    chrome: { command: "npx", args: ["-y", "chrome-devtools-mcp"], directTools: true, lifecycle: "lazy" },
    demo: { command: "node", args: ["s.js"] },
  },
}, null, 2)}\n`;

beforeEach(async () => {
  delete process.env.PI_WEB_DISABLE_MCP;
  await writeFile(adapterPath, adapterText);
  await writeFile(projectAdapterPath, "{\n  \"mcpServers\": {\n    \"demo\": {\n      \"disabled\": true\n    }\n  }\n}\n");
  await rm(trustPath, { force: true });
  store.set(cwd, true);
});

async function post(body) {
  const response = await POST(new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { host: "localhost", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const server = (body, scope, name) => body.servers.find((entry) => entry.scope === scope && entry.name === name);

test("GET and overview default to the adapter config and list its three selectable backends", async () => {
  const response = await GET(new Request("http://localhost/api/mcp?backend=pi-mcp-adapter"));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.backend, "pi-mcp-adapter");
  assert.deepEqual(body.backends, ["pi", "pi-mcp-adapter", "pi-mcp-adapter-shared"]);
  assert.equal(body.files[0].path, adapterPath);
  assert.equal(server(body, "global", "chrome").exposure, "direct");
  assert.equal("lifecycle" in server(body, "global", "chrome"), false);

  const invalid = await GET(new Request("http://localhost/api/mcp?backend=nope"));
  assert.deepEqual([invalid.status, (await invalid.json()).reason], [400, "invalid-request"]);

  const overview = await post({ action: "overview" });
  assert.equal(overview.status, 200);
  assert.equal(overview.body.backend, "pi-mcp-adapter");

  const pi = await post({ action: "overview", backend: "pi" });
  assert.equal(pi.body.backend, "pi");
  assert.equal(pi.body.files[0].path, join(agentDir, "mcp.json"));
  assert.equal(pi.body.servers.length, 0);
});

test("switching, exposure and exclusion write adapter fields and preserve adapter-only keys", async () => {
  let { status, body } = await post({ action: "disable", backend: "pi-mcp-adapter", scope: "global", name: "demo" });
  assert.equal(status, 200);
  assert.equal(server(body, "global", "demo").enabled, false);
  let doc = await readJson(adapterPath);
  assert.equal(doc.mcpServers.demo.disabled, true);
  assert.equal(doc.settings.toolSearch, true);

  ({ status, body } = await post({ action: "enable", backend: "pi-mcp-adapter", scope: "global", name: "demo" }));
  assert.equal(status, 200);
  doc = await readJson(adapterPath);
  assert.equal(doc.mcpServers.demo.disabled, false, "the generic enable switch keeps an explicit false override");

  ({ status, body } = await post({ action: "set-exposure", backend: "pi-mcp-adapter", scope: "global", name: "chrome", exposure: "deferred" }));
  assert.equal(status, 200);
  assert.equal(server(body, "global", "chrome").exposure, "deferred");
  doc = await readJson(adapterPath);
  assert.equal(doc.mcpServers.chrome.directTools, "search");
  assert.equal(doc.mcpServers.chrome.lifecycle, "lazy");

  await post({ action: "set-exposure", backend: "pi-mcp-adapter", scope: "global", name: "chrome", exposure: "direct" });
  assert.equal((await readJson(adapterPath)).mcpServers.chrome.directTools, true);
  await post({ action: "set-exposure", backend: "pi-mcp-adapter", scope: "global", name: "chrome", exposure: "codemode" });
  assert.equal("directTools" in (await readJson(adapterPath)).mcpServers.chrome, false);

  ({ status, body } = await post({ action: "set-excluded-tools", backend: "pi-mcp-adapter", scope: "global", name: "chrome", excludeTools: ["slow"] }));
  assert.equal(status, 200);
  assert.deepEqual(server(body, "global", "chrome").excludedTools, ["slow"]);
  doc = await readJson(adapterPath);
  assert.deepEqual(doc.mcpServers.chrome.excludeTools, ["slow"]);
});

test("add converts pi fields to adapter fields; project overrides go to .pi/mcp-adapter.json", async () => {
  const { status, body } = await post({ action: "add", backend: "pi-mcp-adapter", scope: "global", text: "npx -y @playwright/mcp@0.0.88" });
  assert.equal(status, 200);
  assert.deepEqual(body.added, { scope: "global", name: "playwright", path: adapterPath });
  assert.equal(body.backend, "pi-mcp-adapter");
  const doc = await readJson(adapterPath);
  assert.deepEqual(doc.mcpServers.playwright, { command: "npx", args: ["-y", "@playwright/mcp@0.0.88"] });
  assert.equal(doc.settings.toolSearch, true);

  const inProject = await post({ action: "set-in-project", backend: "pi-mcp-adapter", name: "chrome", enabled: false, cwd });
  assert.equal(inProject.status, 200);
  const projectDoc = await readJson(projectAdapterPath);
  assert.deepEqual(projectDoc.mcpServers.chrome, { disabled: true });
  const override = server(inProject.body, "project", "chrome");
  assert.deepEqual(override.override, { keys: ["enabled"] });
  assert.equal(override.enabled, false);
  assert.equal(override.command, "npx", "the merged project entry shows the global command");

  const invalid = await post({ action: "overview", backend: "nope" });
  assert.deepEqual([invalid.status, invalid.body.reason], [400, "invalid-request"]);

  const signOut = await post({ action: "sign-out", backend: "pi-mcp-adapter", scope: "global", name: "chrome" });
  assert.deepEqual([signOut.status, signOut.body.reason], [409, "sign-in-not-oauth"]);
});

test("adapter fields and settings can be edited, JSONC/legacy keys survive, null removes fields", async () => {
  const legacy = `{
    // JSONC config accepted by the adapter
    "settings": { "toolPrefix": "server", "idleTimeout": 10, },
    "mcp-servers": {
      "legacy": {
        "command": "node",
        "args": ["legacy.js"],
        "lifecycle": "lazy",
      },
    },
  }\n`;
  await writeFile(adapterPath, legacy);
  const read = await GET(new Request("http://localhost/api/mcp?backend=pi-mcp-adapter"));
  assert.equal(read.status, 200);
  const readBody = await read.json();
  assert.equal(server(readBody, "global", "legacy").adapter?.lifecycle, "lazy");

  const updated = await post({
    action: "update-adapter-server",
    backend: "pi-mcp-adapter",
    scope: "global",
    name: "legacy",
    fields: { description: "Legacy server", directTools: "search", lifecycle: null, includeTools: ["run"] },
  });
  assert.equal(updated.status, 200);
  assert.equal(server(updated.body, "global", "legacy").adapter?.description, "Legacy server");
  assert.equal(server(updated.body, "global", "legacy").adapter?.directTools, "search");
  assert.equal(server(updated.body, "global", "legacy").enabled, true);
  const doc = await readJson(adapterPath);
  assert.ok(Object.hasOwn(doc, "mcp-servers"), "the legacy servers key is preserved");
  assert.equal(Object.hasOwn(doc, "mcpServers"), false, "no duplicate mcpServers key is created");
  assert.deepEqual(doc["mcp-servers"].legacy, {
    command: "node",
    args: ["legacy.js"],
    description: "Legacy server",
    directTools: "search",
    includeTools: ["run"],
  });
  assert.deepEqual(doc.settings, { toolPrefix: "server", idleTimeout: 10 });

  const settings = await post({
    action: "set-adapter-settings",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { toolPrefix: "short", semanticSearch: false, idleTimeout: null },
  });
  assert.equal(settings.status, 200);
  assert.equal(settings.body.adapter.settings.toolPrefix, "short");
  assert.equal(settings.body.adapter.settings.idleTimeout, undefined);
  const doc2 = await readJson(adapterPath);
  assert.deepEqual(doc2.settings, { toolPrefix: "short", semanticSearch: false });

  const refused = await post({
    action: "set-adapter-settings",
    backend: "pi-mcp-adapter",
    scope: "project",
    cwd,
    patch: { projectServers: "allow" },
  });
  assert.deepEqual([refused.status, refused.body.reason], [400, "invalid-request"]);
});

test("set-adapter-enabled creates a minimal adapter override for a server from a lower layer", async () => {
  await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { onlyPi: { command: "node", args: ["pi.js"], enabled: false } } }));
  const enabled = await post({
    action: "set-adapter-enabled",
    backend: "pi-mcp-adapter",
    scope: "global",
    name: "onlyPi",
    enabled: true,
  });
  assert.equal(enabled.status, 200);
  assert.equal(server(enabled.body, "global", "onlyPi")?.name ?? "onlyPi", "onlyPi");
  const doc = await readJson(adapterPath);
  assert.deepEqual(doc.mcpServers.onlyPi, { disabled: false }, "minimal override, no definition/credentials copied");
  assert.equal(doc.mcpServers.chrome.command, "npx", "other entries stay");

  const projectEnable = await post({
    action: "set-adapter-enabled",
    backend: "pi-mcp-adapter",
    scope: "project",
    cwd,
    name: "demo",
    enabled: true,
  });
  assert.equal(projectEnable.status, 200);
  const projectDoc = await readJson(projectAdapterPath);
  assert.equal(Object.hasOwn(projectDoc.mcpServers, "demo"), false, "an empty project override is removed");
});

test("add merges recommended adapter defaults into the adapter file and keeps the server enabled", async () => {
  const added = await post({
    action: "add",
    backend: "pi-mcp-adapter",
    scope: "global",
    text: "npx -y @playwright/mcp@0.0.88",
    adapter: { lifecycle: "lazy", directTools: "search", toolPrefix: "short" },
  });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.added, { scope: "global", name: "playwright", path: adapterPath });
  const doc = await readJson(adapterPath);
  assert.deepEqual(doc.mcpServers.playwright, {
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.88"],
    lifecycle: "lazy",
    directTools: "search",
    toolPrefix: "short",
  });
  assert.equal(doc.mcpServers.playwright.disabled, undefined);
});


test("adapter doctor requires explicit confirmation", async () => {
  const refused = await post({ action: "adapter-doctor", backend: "pi-mcp-adapter" });
  assert.deepEqual([refused.status, refused.body.reason], [400, "invalid-request"]);
  const nonAdapter = await post({ action: "adapter-doctor", backend: "pi", confirm: true });
  assert.deepEqual([nonAdapter.status, nonAdapter.body.reason], [400, "invalid-request"]);
});

test("adapter field patch cleans incompatible transport fields and rejects dangerous keys", async () => {
  await writeFile(adapterPath, JSON.stringify({
    mcpServers: { web: { url: "https://old.example.com/mcp", headers: { Authorization: "Bearer x" } } },
  }, null, 2));
  const updated = await post({
    action: "update-adapter-server",
    backend: "pi-mcp-adapter",
    scope: "global",
    name: "web",
    fields: { command: "node", args: ["web.js"] },
  });
  assert.equal(updated.status, 200);
  const entry = (await readJson(adapterPath)).mcpServers.web;
  assert.deepEqual(entry, { command: "node", args: ["web.js"] });
  assert.equal(entry.url, undefined);
  assert.equal(entry.headers, undefined);

  const dangerous = JSON.parse('{"__proto__":{"polluted":true}}');
  const refused = await post({
    action: "update-adapter-server",
    backend: "pi-mcp-adapter",
    scope: "global",
    name: "web",
    fields: dangerous,
  });
  assert.deepEqual([refused.status, refused.body.reason], [400, "invalid-request"]);
});

test("adapter settings validate numeric enums and known JSON-shaped settings", async () => {
  const badEnum = await post({
    action: "set-adapter-settings",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { collapsedResultLines: "2" },
  });
  assert.deepEqual([badEnum.status, badEnum.body.reason], [400, "invalid-request"]);

  const badJson = await post({
    action: "set-adapter-settings",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { directTools: "all" },
  });
  assert.deepEqual([badJson.status, badJson.body.reason], [400, "invalid-request"]);

  const badExtraction = await post({
    action: "set-adapter-settings",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { extraction: { allowedServers: [] } },
  });
  assert.deepEqual([badExtraction.status, badExtraction.body.reason], [400, "invalid-request"]);

  const good = await post({
    action: "set-adapter-settings",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { collapsedResultLines: 2, directTools: "search", semanticSearch: { model: "x/y", minProbability: 0.3 }, extraction: { allowedServers: ["a"] } },
  });
  assert.equal(good.status, 200);
  const doc = await readJson(adapterPath);
  assert.equal(doc.settings.collapsedResultLines, 2);
  assert.equal(doc.settings.directTools, "search");
  assert.deepEqual(doc.settings.extraction, { allowedServers: ["a"] });
});


test("sign-in refuses pi-mcp-adapter entries instead of using Pi's OAuth store", async () => {
  const response = await signInPost(new Request("http://localhost/api/mcp/sign-in", {
    method: "POST",
    headers: { host: "localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ backend: "pi-mcp-adapter", scope: "global", name: "chrome" }),
  }));
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.reason, "sign-in-not-oauth");
});


test("provider auth is refused in project adapter entries", async () => {
  const refused = await post({
    action: "update-adapter-server",
    backend: "pi-mcp-adapter",
    scope: "project",
    cwd,
    name: "demo",
    fields: { auth: { provider: "openai" } },
  });
  assert.deepEqual([refused.status, refused.body.reason], [400, "invalid-request"]);
});

test("adapter field patch merges env/headers/oauth maps and preserves nested secrets", async () => {
  await writeFile(adapterPath, JSON.stringify({
    mcpServers: {
      sec: {
        url: "https://sec.example/mcp",
        env: { KEEP: "keep-value", OLD: "old-value" },
        headers: { Authorization: "Bearer existing", "X-Keep": "1" },
        oauth: { clientId: "cid", clientSecret: "secret-value", scope: "read" },
      },
    },
  }, null, 2));
  const updated = await post({
    action: "update-adapter-server",
    backend: "pi-mcp-adapter",
    scope: "global",
    name: "sec",
    fields: {
      env: { ADDED: "new-value", OLD: null },
      headers: { "X-New": "2" },
      oauth: { scope: "read write", clientSecret: null },
    },
  });
  assert.equal(updated.status, 200);
  const entry = (await readJson(adapterPath)).mcpServers.sec;
  assert.deepEqual(entry.env, { KEEP: "keep-value", ADDED: "new-value" });
  assert.deepEqual(entry.headers, { Authorization: "Bearer existing", "X-Keep": "1", "X-New": "2" });
  assert.deepEqual(entry.oauth, { clientId: "cid", scope: "read write" }, "omitted secrets stay, null removes");
});

test("adapter top-level imports, claudePlugins and scriptTools can be edited and validated", async () => {
  const imports = await post({
    action: "update-adapter-top-level",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { imports: ["cursor", "claude-code"] },
  });
  assert.equal(imports.status, 200);
  assert.deepEqual((await readJson(adapterPath)).imports, ["cursor", "claude-code"]);

  const bad = await post({
    action: "update-adapter-top-level",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { imports: ["bad-kind"] },
  });
  assert.deepEqual([bad.status, bad.body.reason], [400, "invalid-request"]);

  const plugins = await post({
    action: "update-adapter-top-level",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { claudePlugins: [{ path: "/tmp/plugin", mcp: true }] },
  });
  assert.equal(plugins.status, 200);
  assert.deepEqual((await readJson(adapterPath)).claudePlugins, [{ path: "/tmp/plugin", mcp: true }]);

  const tools = await post({
    action: "update-adapter-top-level",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { scriptTools: { demo: { description: "demo tool", file: "scripts/demo.js", declare: true } } },
  });
  assert.equal(tools.status, 200);
  assert.deepEqual((await readJson(adapterPath)).scriptTools, {
    demo: { description: "demo tool", file: "scripts/demo.js", declare: true },
  });

  const clear = await post({
    action: "update-adapter-top-level",
    backend: "pi-mcp-adapter",
    scope: "global",
    patch: { imports: [], claudePlugins: null, scriptTools: {} },
  });
  assert.equal(clear.status, 200);
  const doc = await readJson(adapterPath);
  assert.equal("imports" in doc, false);
  assert.equal("claudePlugins" in doc, false);
  assert.equal("scriptTools" in doc, false);
});
