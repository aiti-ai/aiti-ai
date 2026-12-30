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
  assert.equal("disabled" in doc.mcpServers.demo, false);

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
