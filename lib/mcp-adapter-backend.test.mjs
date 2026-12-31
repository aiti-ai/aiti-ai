import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const backend = await jiti.import("./mcp-backend.ts");
const read = await jiti.import("./mcp-config-read.ts");
const write = await jiti.import("./mcp-config-file.ts");
const sdk = await jiti.import("./pi-sdk-internals.ts");
const internals = await sdk.loadPiSdkInternals();
if (!internals.ok) throw new Error(internals.reason);

async function fixture(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-mcp-adapter-backend-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  for (const [path, value] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), typeof value === "string" ? value : JSON.stringify(value, null, 2));
  }
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, agentDir, cwd };
}

test("backend paths and adapter entry mappings", () => {
  assert.equal(backend.mcpBackendGlobalPath("pi", "/a"), "/a/mcp.json");
  assert.equal(backend.mcpBackendGlobalPath("pi-mcp-adapter", "/a"), "/a/mcp-adapter.json");
  assert.equal(backend.mcpBackendGlobalPath("pi-mcp-adapter-shared", "/a", "/home/u"), "/home/u/.config/mcp/mcp.json");
  assert.equal(backend.mcpBackendProjectPath("pi", "/p"), "/p/.pi/mcp.json");
  assert.equal(backend.mcpBackendProjectPath("pi-mcp-adapter", "/p"), "/p/.pi/mcp-adapter.json");
  assert.equal(backend.mcpBackendProjectPath("pi-mcp-adapter-shared", "/p"), "/p/.mcp.json");

  assert.deepEqual(backend.piEntryToAdapterEntry({
    command: "npx",
    args: ["-y", "x"],
    enabled: false,
    exposure: "direct",
    timeout: 30,
    excludeTools: ["a"],
    toolExposure: { b: "direct", c: "hidden" },
  }), {
    command: "npx",
    args: ["-y", "x"],
    disabled: true,
    directTools: ["b"],
    requestTimeoutMs: 30000,
    excludeTools: ["a", "c"],
  });
  assert.deepEqual(backend.piEntryToAdapterEntry({ command: "x", exposure: "deferred" }), { command: "x", directTools: "search" });
  assert.deepEqual(backend.piEntryToAdapterEntry({ command: "x", exposure: "hidden" }), { command: "x", disabled: true });
  assert.deepEqual(backend.piEntryToAdapterEntry({ url: "https://x/mcp", exposure: "codemode" }), { url: "https://x/mcp" });

  assert.deepEqual(backend.adapterEntryToPiEntry({
    command: "x",
    disabled: true,
    directTools: true,
    excludeTools: ["legacy"],
    requestTimeoutMs: 15000,
  }), {
    command: "x",
    enabled: false,
    exposure: "direct",
    excludeTools: ["legacy"],
    toolExposure: { legacy: "hidden" },
    timeout: 15,
  });
  assert.deepEqual(backend.adapterEntryToPiEntry({ url: "https://x/mcp", directTools: ["one", "two"] }), {
    url: "https://x/mcp",
    toolExposure: { one: "direct", two: "direct" },
  });
  assert.deepEqual(backend.adapterEntryToPiEntry({ url: "https://x/mcp", auth: "bearer", bearerTokenEnv: "TOKEN" }), {
    url: "https://x/mcp",
    headers: { Authorization: "Bearer $TOKEN" },
  });
});

test("adapter native config lists directTools, disabled, excludeTools and project overrides", async (t) => {
  const { root, agentDir, cwd } = await fixture(t, {
    "agent/mcp-adapter.json": {
      settings: { toolSearch: true },
      mcpServers: {
        "direct-server": { url: "https://example.com/mcp", directTools: true, auth: false },
        "deferred-server": { command: "node", args: ["s.js"], directTools: "search", disabled: true },
        "filtered-server": { command: "node", excludeTools: ["secret"] },
      },
    },
    "project/.pi/mcp-adapter.json": {
      mcpServers: {
        "direct-server": { disabled: true },
        "filtered-server": { excludeTools: ["more"] },
      },
    },
  });
  const options = { agentDir, homeDir: root, project: { cwd, allowedRoots: new Set([root]) } };
  const overview = read.readMcpServerConfigs({ ...options, backend: "pi-mcp-adapter", internals });
  assert.equal(overview.files[0].path, join(agentDir, "mcp-adapter.json"));
  assert.equal(overview.files[1].path, join(cwd, ".pi", "mcp-adapter.json"));
  const global = overview.servers.filter((server) => server.scope === "global");
  const project = overview.servers.filter((server) => server.scope === "project");
  assert.equal(global.find((s) => s.name === "direct-server").exposure, "direct");
  assert.equal(global.find((s) => s.name === "direct-server").usesOAuth, false, "auth: false is not OAuth");
  assert.equal(global.find((s) => s.name === "deferred-server").exposure, "deferred");
  assert.equal(global.find((s) => s.name === "deferred-server").enabled, false);
  assert.deepEqual(global.find((s) => s.name === "filtered-server").excludedTools, ["secret"]);
  const directOverride = project.find((s) => s.name === "direct-server");
  assert.deepEqual(directOverride.override, { keys: ["enabled"] });
  assert.equal(directOverride.enabled, false);
  assert.equal(global.find((s) => s.name === "direct-server").overriddenByProject, true);
  const filteredOverride = project.find((s) => s.name === "filtered-server");
  assert.deepEqual(filteredOverride.override, { keys: ["toolExposure"] });
  assert.equal(filteredOverride.command, "node");
  assert.deepEqual(filteredOverride.excludedTools, ["more"]);

  const entry = read.readMcpServerEntry({ agentDir, homeDir: root, backend: "pi-mcp-adapter", scope: "project", name: "filtered-server", project: { cwd, allowedRoots: new Set([root]) } });
  assert.equal(entry.ok, true);
  assert.equal(entry.value.command, "node", "a project override merges with its global entry for tests");
});

test("shared backend reads ~/.config/mcp/mcp.json and .mcp.json", async (t) => {
  const { root, agentDir, cwd } = await fixture(t, {
    ".config/mcp/mcp.json": { mcpServers: { shared: { command: "node", args: ["shared.js"] } } },
    "project/.mcp.json": { mcpServers: { local: { command: "node", args: ["local.js"] } } },
  });
  const { files, servers } = read.readMcpServerConfigs({
    agentDir,
    homeDir: root,
    backend: "pi-mcp-adapter-shared",
    project: { cwd, allowedRoots: new Set([root]) },
  });
  assert.deepEqual(files.map((file) => file.path), [join(root, ".config/mcp/mcp.json"), join(cwd, ".mcp.json")]);
  assert.deepEqual(servers.map((server) => server.name), ["shared", "local"]);
});

test("adapter writes map exposure to directTools and preserve adapter-only fields", async (t) => {
  const { root, agentDir } = await fixture(t, {
    "agent/mcp-adapter.json": {
      settings: { toolSearch: true },
      mcpServers: {
        s: { command: "node", args: ["s.js"], lifecycle: "lazy", approveTools: "destructive" },
      },
    },
  });
  const target = { scope: "global", agentDir, homeDir: root, backend: "pi-mcp-adapter" };
  const file = join(agentDir, "mcp-adapter.json");

  await write.setMcpServersEnabled(target, ["s"], false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).mcpServers.s, {
    command: "node",
    args: ["s.js"],
    lifecycle: "lazy",
    approveTools: "destructive",
    disabled: true,
  });

  await write.setMcpServersEnabled(target, ["s"], true);
  let doc = JSON.parse(await readFile(file, "utf8"));
  assert.equal(doc.mcpServers.s.disabled, false, "explicit false overrides lower disabled:true under field-wise merge");
  assert.equal(doc.settings.toolSearch, true, "top-level adapter settings stay");

  await write.setMcpServerExposure(target, "s", "direct");
  doc = JSON.parse(await readFile(file, "utf8"));
  assert.equal(doc.mcpServers.s.directTools, true);
  await write.setMcpServerExposure(target, "s", "deferred");
  doc = JSON.parse(await readFile(file, "utf8"));
  assert.equal(doc.mcpServers.s.directTools, "search");
  await write.setMcpServerExposure(target, "s", "codemode");
  doc = JSON.parse(await readFile(file, "utf8"));
  assert.equal("directTools" in doc.mcpServers.s, false);
  assert.equal(doc.mcpServers.s.lifecycle, "lazy");

  await write.setMcpServerExcludedTools(target, "s", ["a", "b", "a"]);
  doc = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(doc.mcpServers.s.excludeTools, ["a", "b"]);
  await write.setMcpServerExcludedTools(target, "s", []);
  doc = JSON.parse(await readFile(file, "utf8"));
  assert.equal("excludeTools" in doc.mcpServers.s, false);
});

test("adapter project overrides write to .pi/mcp-adapter.json and sync shared .mcp.json", async (t) => {
  const { root, agentDir, cwd } = await fixture(t, {
    "agent/mcp-adapter.json": { mcpServers: { s: { command: "node", args: ["s.js"] } } },
    "project/.mtmp": {},
  });
  const project = { scope: "project", cwd, allowedRoots: new Set([root]), backend: "pi-mcp-adapter" };
  const created = await write.setMcpServerEnabledInProject(project, "s", false);
  assert.equal(created.path, join(cwd, ".pi", "mcp-adapter.json"));
  assert.deepEqual(JSON.parse(await readFile(created.path, "utf8")).mcpServers, { s: { disabled: true } });

  const shared = await write.insertMcpServer(
    { scope: "global", agentDir, homeDir: root, backend: "pi-mcp-adapter-shared" },
    "pw",
    backend.piEntryToAdapterEntry({ command: "npx", args: ["-y", "@playwright/mcp@0.0.88"], exposure: "direct" }),
  );
  assert.equal(shared.path, join(root, ".config", "mcp", "mcp.json"));
  const doc = JSON.parse(await readFile(shared.path, "utf8"));
  assert.deepEqual(doc.mcpServers.pw, { command: "npx", args: ["-y", "@playwright/mcp@0.0.88"], directTools: true });
});

test("end-to-end with the installed adapter: enabling writes an adapter override the loader respects", async (t) => {
  const { existsSync } = await import("node:fs");
  const { homedir } = await import("node:os");
  const { probeMcpAdapter } = await jiti.import("./mcp-adapter-probe.ts");
  const packageRoot = join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-mcp-adapter");
  if (!existsSync(join(packageRoot, "dist", "config.js"))) {
    t.skip("pi-mcp-adapter is not installed on this machine");
    return;
  }
  const { root, agentDir, cwd } = await fixture(t, {
    ".config/mcp/mcp.json": { mcpServers: { shared: { command: "node", args: ["shared.js"], disabled: true } } },
  });
  const options = { agentDir, homeDir: root, cwd };
  let probe = await probeMcpAdapter({ packageRoot, ...options });
  assert.equal(probe.ok, true);
  if (!probe.ok) return;
  assert.equal(probe.effectiveServers.shared.disabled, true);

  await write.setAdapterServerEnabled({ scope: "global", agentDir, homeDir: root, backend: "pi-mcp-adapter" }, "shared", true, { allowCreate: true, lowerDisabled: true });
  const native = JSON.parse(await readFile(join(agentDir, "mcp-adapter.json"), "utf8"));
  assert.deepEqual(native.mcpServers.shared, { disabled: false }, "minimal partial override, no copied definition");
  probe = await probeMcpAdapter({ packageRoot, ...options });
  assert.equal(probe.ok, true);
  if (probe.ok) assert.equal(probe.effectiveServers.shared.disabled, false);

  await mkdir(join(cwd, ".pi"), { recursive: true });
  await write.setAdapterServerEnabled({ scope: "project", cwd, allowedRoots: new Set([root]), backend: "pi-mcp-adapter" }, "shared", false, { allowCreate: true });
  probe = await probeMcpAdapter({ packageRoot, ...options });
  assert.equal(probe.ok, true);
  if (probe.ok) assert.equal(probe.effectiveServers.shared.disabled, true, "project override disables the globally enabled server");

  await write.setAdapterServerEnabled({ scope: "project", cwd, allowedRoots: new Set([root]), backend: "pi-mcp-adapter" }, "shared", true);
  probe = await probeMcpAdapter({ packageRoot, ...options });
  assert.equal(probe.ok, true);
  if (probe.ok) assert.equal(probe.effectiveServers.shared.disabled, false);
});

test("adapter configKey changes with adapter-only fields such as lifecycle", async (t) => {
  const { root, agentDir } = await fixture(t, {
    "agent/mcp-adapter.json": { mcpServers: { s: { command: "node", args: ["s.js"], lifecycle: "lazy" } } },
  });
  const options = { agentDir, homeDir: root, backend: "pi-mcp-adapter", internals };
  const first = read.readMcpServerConfigs(options).servers[0];
  await write.updateAdapterServerFields({ scope: "global", agentDir, homeDir: root, backend: "pi-mcp-adapter" }, "s", { lifecycle: "eager" });
  const second = read.readMcpServerConfigs(options).servers[0];
  assert.notEqual(first.configKey, second.configKey);
});
