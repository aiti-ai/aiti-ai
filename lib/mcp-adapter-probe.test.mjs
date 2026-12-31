import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { probeMcpAdapter } = await jiti.import("./mcp-adapter-probe.ts");
const PACKAGE_ROOT = join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-mcp-adapter");

test("probe reports unavailable when the adapter package has no config export", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-probe-missing-"));
  try {
    const result = await probeMcpAdapter({ packageRoot: root, agentDir: join(root, "agent") });
    assert.deepEqual(result, { ok: false, reason: "unavailable" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("probe reads the adapter's effective config and provenance without consuming secrets", async (t) => {
  if (!existsSync(join(PACKAGE_ROOT, "dist", "config.js"))) {
    t.skip("pi-mcp-adapter is not installed on this machine");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "pi-web-probe-real-"));
  const homeDir = root;
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(join(homeDir, ".config", "mcp"), { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(homeDir, ".config", "mcp", "mcp.json"), `{
    // JSONC: ignored shared server, plus a server the adapter native layer tweaks
    "mcpServers": {
      "shared": { "command": "node", "args": ["shared.js"], "disabled": true, },
      "tweaked": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer secret-token" } },
      "shared-only": { "command": "node", "args": ["shared-only.js"] },
    },
  }\n`);
  await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "pi-only": { command: "node", args: ["pi.js"] } } }));
  await writeFile(join(agentDir, "mcp-adapter.json"), JSON.stringify({
    settings: { toolPrefix: "short", idleTimeout: 15 },
    mcpServers: { tweaked: { directTools: "search", description: "native override" } },
  }));
  await writeFile(join(cwd, ".pi", "mcp-adapter.json"), JSON.stringify({
    mcpServers: { shared: { disabled: false }, "project-only": { command: "node", args: ["project.js"] } },
  }));
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await probeMcpAdapter({ packageRoot: PACKAGE_ROOT, agentDir, homeDir, cwd });
  assert.equal(result.ok, true, "probe should succeed with the installed adapter");
  if (!result.ok) return;
  const ids = result.sources.map((source) => source.id);
  assert.ok(ids.includes("shared-global"));
  assert.ok(ids.includes("pi-mcp-global"), "Pi mcp.json source is enabled by setPiMcpConfigEnabled(true)");
  assert.ok(ids.includes("pi-global"));
  assert.ok(ids.includes("pi-project"));
  assert.deepEqual(result.effectiveServers.shared, { disabled: false, hasCommand: true, hasUrl: false, hasSocket: false });
  assert.equal(result.effectiveServers["pi-only"].disabled, false);
  assert.equal(result.effectiveServers.tweaked.directTools, "search");
  assert.equal(result.effectiveServers.tweaked.disabled, false);
  assert.equal(result.effectiveServers["project-only"].disabled, false);
  assert.deepEqual(result.settings, { toolPrefix: "short", idleTimeout: 15 });
  assert.ok(result.projectServers.includes("shared"));
  assert.ok(result.projectServers.includes("project-only"));
  assert.equal(result.provenance.tweaked.path, join(agentDir, "mcp-adapter.json"));
  assert.equal(result.provenance.tweaked.kind, "user");
  assert.equal(result.provenance.shared.kind, "project");
  assert.equal(result.provenance.shared.path, join(cwd, ".pi", "mcp-adapter.json"));
  assert.equal(result.provenance["shared-only"].kind, "import");
  assert.equal(result.provenance["shared-only"].path, join(agentDir, "mcp-adapter.json"));
  assert.equal(result.provenance["project-only"].path, join(cwd, ".pi", "mcp-adapter.json"));
  assert.equal(JSON.stringify(result).includes("secret-token"), false, "header values never leave the probe");
  assert.equal(typeof result.approvalHashes?.shared, "string");
  assert.equal(result.approvalHashes.shared.length, 64);
});


test("probe without a project cwd does not read project files beside the agent dir", async (t) => {
  if (!existsSync(join(PACKAGE_ROOT, "dist", "config.js"))) {
    t.skip("pi-mcp-adapter is not installed on this machine");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "pi-web-probe-noproject-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(agentDir, ".pi"), { recursive: true });
  await writeFile(join(agentDir, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-project": { command: "node", args: ["x.js"] } } }));
  await writeFile(join(agentDir, ".pi", "mcp-adapter.json"), JSON.stringify({ mcpServers: { "agent-pi-project": { command: "node", args: ["y.js"] } } }));
  await writeFile(join(agentDir, "mcp-adapter.json"), JSON.stringify({ mcpServers: { global: { command: "node", args: ["g.js"] } } }));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await probeMcpAdapter({ packageRoot: PACKAGE_ROOT, agentDir, homeDir: root });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.effectiveServers.global);
  assert.equal(result.effectiveServers["agent-project"], undefined);
  assert.equal(result.effectiveServers["agent-pi-project"], undefined);
});
