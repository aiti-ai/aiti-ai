/**
 * pi-cmd-log registration guard: the plugin must load through exactly one channel.
 *
 * Run: node --experimental-strip-types --test test/registration-guard.test.mjs
 */
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const {
  PI_PLUGIN_NAMES,
  checkDuplicateRegistration,
  defaultSettingsFiles,
  findPluginEntry,
  npmSpecName,
  resolvePluginRoot,
} = await import("../src/registration-guard.ts");

const MARKER = Symbol.for("aiti-ai/pi-cmd-log#registration");

beforeEach(() => {
  delete globalThis[MARKER];
});

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "pi-cmd-log-guard-"));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function writeSettings(dir, packages) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "settings.json");
  writeFileSync(file, JSON.stringify({ packages }, null, 2));
  return file;
}

function writePlugin(dir, { name = "@aiti-ai/pi-cmd-log", layout = "src" } = {}) {
  mkdirSync(join(dir, layout), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name, pi: { extensions: ["./src/index.ts"] } }, null, 2),
  );
  const entry = join(dir, layout, "index.ts");
  writeFileSync(entry, "// entry\n");
  return { dir, entry, selfUrl: pathToFileURL(entry).href };
}

function npmInstall(agentDir, { name = "@aiti-ai/pi-cmd-log" } = {}) {
  return writePlugin(join(agentDir, "npm", "node_modules", name), { name });
}

test("npm specs: version suffix stripped, scoped name kept", () => {
  assert.equal(npmSpecName("npm:@aiti-ai/pi-cmd-log@0.1.14"), "@aiti-ai/pi-cmd-log");
  assert.equal(npmSpecName("npm:@aiti-ai/pi-cmd-log"), "@aiti-ai/pi-cmd-log");
  assert.equal(npmSpecName("npm:pi-cmd-log@1.0.0"), "pi-cmd-log");
  assert.ok(PI_PLUGIN_NAMES.has(npmSpecName("npm:@aiti-ai/pi-cmd-log@0.1.14")));
});

test("resolvePluginRoot finds the package root from src/ and unknown dirs", () => {
  const box = sandbox();
  try {
    const pkg = writePlugin(join(box.root, "pkg"));
    assert.equal(resolvePluginRoot(pkg.entry).dir, pkg.dir);
    const loose = join(box.root, "loose");
    mkdirSync(loose, { recursive: true });
    const stray = join(loose, "x.ts");
    writeFileSync(stray, "// x\n");
    assert.equal(resolvePluginRoot(stray).meta, null);
  } finally {
    box.cleanup();
  }
});

test("findPluginEntry: npm spec requires the installed package", () => {
  const box = sandbox();
  try {
    const agentDir = join(box.root, "agent");
    const settings = writeSettings(agentDir, ["npm:pi-mcp-adapter", "npm:@aiti-ai/pi-cmd-log@0.1.14"]);
    assert.equal(findPluginEntry({ settingsFiles: [settings], agentDir }), null, "not installed → stale entry ignored");
    npmInstall(agentDir);
    assert.equal(findPluginEntry({ settingsFiles: [settings], agentDir })?.source, "npm:@aiti-ai/pi-cmd-log@0.1.14");
  } finally {
    box.cleanup();
  }
});

test("findPluginEntry: first local path wins over a later npm entry", () => {
  const box = sandbox();
  try {
    const agentDir = join(box.root, "agent");
    const repo = writePlugin(join(box.root, "repo", "pi-plugins", "pi-cmd-log"));
    npmInstall(agentDir);
    const settings = writeSettings(agentDir, [repo.dir, "npm:@aiti-ai/pi-cmd-log@0.1.14"]);
    const hit = findPluginEntry({ settingsFiles: [settings], agentDir });
    assert.equal(hit?.dir, repo.dir);
  } finally {
    box.cleanup();
  }
});

test("settings decide the winner: repo copy registers, npm copy stands down", () => {
  const box = sandbox();
  try {
    const agentDir = join(box.root, "agent");
    const installed = npmInstall(agentDir);
    const repo = writePlugin(join(box.root, "repo", "pi-plugins", "pi-cmd-log"));
    const settingsFiles = [writeSettings(agentDir, [repo.dir, "npm:@aiti-ai/pi-cmd-log@0.1.14"])];

    assert.equal(checkDuplicateRegistration({ selfUrl: repo.selfUrl, settingsFiles, agentDir, env: {} }).standDown, false);
    const loser = checkDuplicateRegistration({ selfUrl: installed.selfUrl, settingsFiles, agentDir, env: {} });
    assert.equal(loser.standDown, true);
    assert.match(loser.reason, /registered as the pi package/);
  } finally {
    box.cleanup();
  }
});

test("settings decide the winner: npm copy registers, repo copy stands down", () => {
  const box = sandbox();
  try {
    const agentDir = join(box.root, "agent");
    const installed = npmInstall(agentDir);
    const repo = writePlugin(join(box.root, "repo", "pi-plugins", "pi-cmd-log"));
    const settingsFiles = [writeSettings(agentDir, ["npm:@aiti-ai/pi-cmd-log@0.1.14", repo.dir])];

    assert.equal(checkDuplicateRegistration({ selfUrl: installed.selfUrl, settingsFiles, agentDir, env: {} }).standDown, false);
    const loser = checkDuplicateRegistration({ selfUrl: repo.selfUrl, settingsFiles, agentDir, env: {} });
    assert.equal(loser.standDown, true);
    assert.match(loser.reason, /installed from npm/);
  } finally {
    box.cleanup();
  }
});

test("no settings entry: first loaded copy wins, a second copy stands down", () => {
  const box = sandbox();
  try {
    const agentDir = join(box.root, "agent");
    const a = writePlugin(join(agentDir, "pi-plugins", "pi-cmd-log"));
    const b = writePlugin(join(box.root, "elsewhere"));
    const settingsFiles = [writeSettings(agentDir, [])];

    assert.equal(checkDuplicateRegistration({ selfUrl: a.selfUrl, settingsFiles, agentDir, env: {} }).standDown, false);
    const second = checkDuplicateRegistration({ selfUrl: b.selfUrl, settingsFiles, agentDir, env: {} });
    assert.equal(second.standDown, true);
    assert.equal(second.winner, a.dir);
    // same dir again (e.g. /reload) must stay allowed
    assert.equal(checkDuplicateRegistration({ selfUrl: a.selfUrl, settingsFiles, agentDir, env: {} }).standDown, false);
  } finally {
    box.cleanup();
  }
});

test("force env loads every copy", () => {
  const box = sandbox();
  try {
    const agentDir = join(box.root, "agent");
    const a = writePlugin(join(box.root, "a"));
    const b = writePlugin(join(box.root, "b"));
    const settingsFiles = [writeSettings(agentDir, [a.dir])];
    const r = checkDuplicateRegistration({ selfUrl: b.selfUrl, settingsFiles, agentDir, env: { AITI_PLUGIN_DUP_FORCE: "1" } });
    assert.equal(r.standDown, false);
  } finally {
    box.cleanup();
  }
});

test("defaultSettingsFiles: agent scope, then project scope", () => {
  const agentDir = "/agent";
  assert.deepEqual(defaultSettingsFiles({ agentDir, cwd: "/project" }), [
    join(agentDir, "settings.json"),
    join("/project", ".pi", "settings.json"),
  ]);
});
