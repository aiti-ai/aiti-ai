import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { detectExternalMcpAdapter } = await jiti.import("./mcp-external-adapter.ts");
const { readMcpOverview } = await jiti.import("./mcp-config-read.ts");

async function fixture(t, packages) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-mcp-adapter-"));
  const agentDir = join(root, "agent");
  const pkgDir = join(agentDir, "npm", "node_modules", "pi-mcp-adapter");
  await mkdir(pkgDir, { recursive: true });
  await writeFile(join(pkgDir, "package.json"), JSON.stringify({
    name: "pi-mcp-adapter",
    version: "7.0.1",
    pi: { extensions: ["./index.ts"] },
  }));
  await writeFile(join(pkgDir, "index.ts"), "export default {};\n");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    extensions: ["-builtin:mcp"],
    packages,
  }));
  await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { demo: { command: "node", args: ["server.js"] } } }));
  await writeFile(join(agentDir, "mcp-adapter.json"), JSON.stringify({ mcpServers: { "adapter-demo": { command: "node", args: ["adapter.js"] } } }));
  await mkdir(join(root, ".config", "mcp"), { recursive: true });
  await writeFile(join(root, ".config", "mcp", "mcp.json"), JSON.stringify({ mcpServers: { "shared-demo": { command: "node", args: ["shared.js"] } } }));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { agentDir, root };
}

test("detects an enabled pi-mcp-adapter package", async (t) => {
  const { agentDir } = await fixture(t, ["npm:pi-mcp-adapter"]);
  const adapter = await detectExternalMcpAdapter({ agentDir, projectTrusted: false });
  assert.deepEqual(adapter, {
    packageName: "pi-mcp-adapter",
    source: "npm:pi-mcp-adapter",
    packageRoot: join(agentDir, "npm", "node_modules", "pi-mcp-adapter"),
    version: "7.0.1",
  });
});

test("-builtin:mcp with pi-mcp-adapter enabled stays available and edits the adapter's config by default", async (t) => {
  const { agentDir, root } = await fixture(t, ["npm:pi-mcp-adapter"]);
  const overview = await readMcpOverview({ agentDir, homeDir: root, environment: {} });
  assert.deepEqual(overview.mcp, { available: true, externalAdapter: "pi-mcp-adapter" });
  assert.equal(overview.backend, "pi-mcp-adapter");
  assert.deepEqual(overview.backends, ["pi", "pi-mcp-adapter", "pi-mcp-adapter-shared"]);
  assert.deepEqual(overview.files.map((file) => file.path), [join(agentDir, "mcp-adapter.json")], "global file only without a project");
  assert.deepEqual(overview.servers.map((server) => server.name), ["adapter-demo"]);

  const pi = await readMcpOverview({ agentDir, homeDir: root, backend: "pi", environment: {} });
  assert.equal(pi.backend, "pi");
  assert.deepEqual(pi.servers.map((server) => server.name), ["demo"]);

  const shared = await readMcpOverview({ agentDir, homeDir: root, backend: "pi-mcp-adapter-shared", environment: {} });
  assert.equal(shared.backend, "pi-mcp-adapter-shared");
  assert.deepEqual(shared.servers.map((server) => server.name), ["shared-demo"]);
});

test("a disabled pi-mcp-adapter package leaves MCP off", async (t) => {
  const { agentDir } = await fixture(t, [{
    source: "npm:pi-mcp-adapter",
    extensions: [],
    skills: [],
    prompts: [],
    themes: [],
  }]);
  const adapter = await detectExternalMcpAdapter({ agentDir, projectTrusted: false });
  assert.equal(adapter, undefined);
  const overview = await readMcpOverview({ agentDir, environment: {} });
  assert.equal(overview.mcp.available, false);
  assert.equal(overview.mcp.reason, "builtin-disabled");
});

test("no adapter configured leaves -builtin:mcp off", async (t) => {
  const { agentDir } = await fixture(t, []);
  const overview = await readMcpOverview({ agentDir, environment: {} });
  assert.equal(overview.mcp.available, false);
  assert.equal(overview.mcp.reason, "builtin-disabled");
});
