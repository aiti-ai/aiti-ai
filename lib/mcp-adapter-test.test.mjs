import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { runMcpAdapterTest } = await jiti.import("./mcp-adapter-test.ts");
const PACKAGE_ROOT = join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-mcp-adapter");

const SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  let result = {};
  if (msg.method === "initialize") result = { protocolVersion: msg.params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "demo", version: "1.0.0" } };
  else if (msg.method === "tools/list") result = { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object" } }] };
  else if (msg.method === "resources/list") result = { resources: [] };
  else if (msg.method === "prompts/list") result = { prompts: [] };
  else if (msg.method === "ping") result = {};
  else { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not found" } }) + "\\n"); return; }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`;

test("adapter test reports unavailable without the package", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-adapter-test-missing-"));
  try {
    const result = await runMcpAdapterTest({ packageRoot: undefined, agentDir: join(root, "agent"), cwd: root, name: "x" });
    assert.equal(result.state, "failed");
    assert.match(result.error, /not installed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("adapter test connects through McpServerManager and lists tools", async (t) => {
  if (!existsSync(join(PACKAGE_ROOT, "dist", "server-manager.js"))) {
    t.skip("pi-mcp-adapter is not installed on this machine");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "pi-web-adapter-test-real-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(root, "server.mjs"), SERVER);
  await writeFile(join(agentDir, "mcp-adapter.json"), JSON.stringify({
    mcpServers: {
      demo: { command: process.execPath, args: [join(root, "server.mjs")], lifecycle: "lazy" },
      off: { command: process.execPath, args: [join(root, "server.mjs")], disabled: true },
    },
  }));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await runMcpAdapterTest({
    packageRoot: PACKAGE_ROOT,
    agentDir,
    homeDir: root,
    cwd: root,
    name: "demo",
  });
  assert.equal(result.state, "connected");
  assert.equal(result.toolCount, 1);
  assert.deepEqual(result.tools.map((tool) => tool.name), ["echo"]);
  const disabled = await runMcpAdapterTest({
    packageRoot: PACKAGE_ROOT,
    agentDir,
    homeDir: root,
    cwd: root,
    name: "off",
  });
  assert.equal(disabled.state, "failed");
  assert.match(disabled.error, /disabled/);
});
