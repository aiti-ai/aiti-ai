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
  t.after(() => rm(root, { recursive: true, force: true }));
  return { agentDir };
}

test("detects an enabled pi-mcp-adapter package", async (t) => {
  const { agentDir } = await fixture(t, ["npm:pi-mcp-adapter"]);
  const adapter = await detectExternalMcpAdapter({ agentDir, projectTrusted: false });
  assert.deepEqual(adapter, { packageName: "pi-mcp-adapter", source: "npm:pi-mcp-adapter" });
});

test("-builtin:mcp with pi-mcp-adapter enabled stays available and names the adapter", async (t) => {
  const { agentDir } = await fixture(t, ["npm:pi-mcp-adapter"]);
  const overview = await readMcpOverview({ agentDir, environment: {} });
  assert.deepEqual(overview.mcp, { available: true, externalAdapter: "pi-mcp-adapter" });
  assert.deepEqual(overview.servers.map((server) => server.name), ["demo"]);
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
