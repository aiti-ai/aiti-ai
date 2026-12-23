/**
 * aiti-extman pi-plugins unit tests: an extension package.json piWeb.piPlugins
 * declaration -> pi settings packages.
 *
 * Pinned semantics:
 * - declarations come from extensions only (static file reads) and land in
 *   <agentDir>/settings.json packages with the npm: prefix;
 * - idempotent: syncing the same declaration twice writes nothing the second time;
 * - never duplicated: an existing entry for the same package (npm source, or a local
 *   file/folder entry) gets no second entry;
 * - upgrade only: a higher existing npm version stays;
 * - other settings fields are preserved.
 *
 * Run: node scripts/test-web-ext.mjs --only aiti-extman
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectPiPluginDeclarations,
  compareVersions,
  parseDeclaration,
  syncPiPluginDeclarations,
} from "./pi-plugins.ts";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "extman-pi-plugins-"));
}

function mkExt(root, name, piPlugins) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: `@aiti-ai/${name}`, piWeb: { piPlugins } }));
  return dir;
}

function mkAgent(dir, settings) {
  const agent = join(dir, "agent");
  mkdirSync(agent, { recursive: true });
  if (settings !== undefined) writeFileSync(join(agent, "settings.json"), JSON.stringify(settings, null, 2) + "\n");
  return agent;
}

function readSettings(agent) {
  return JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
}

test("parseDeclaration splits the last @", () => {
  assert.deepEqual(parseDeclaration("@aiti-ai/pi-subagents@^0.90.0-aiti.9"), {
    pkg: "@aiti-ai/pi-subagents",
    spec: "^0.90.0-aiti.9",
  });
  assert.equal(parseDeclaration("no-version"), null);
  assert.equal(parseDeclaration("@scope/only"), null);
});

test("compareVersions: numeric core first, a pre-release below its release, numeric pre-release segments", () => {
  assert.equal(compareVersions("0.90.0-aiti.9", "0.90.0"), -1);
  assert.equal(compareVersions("0.90.0", "0.90.0-aiti.9"), 1);
  assert.equal(compareVersions("0.90.0-aiti.10", "0.90.0-aiti.9"), 1);
  assert.equal(compareVersions("0.91.0", "0.90.0-aiti.9"), 1);
  assert.equal(compareVersions("1.0.0", "0.99.99"), 1);
  assert.equal(compareVersions("0.3.2", "0.3.2"), 0);
});

test("collectPiPluginDeclarations reads every extension root, later roots win", () => {
  const dir = tempDir();
  try {
    const bundled = join(dir, "bundled");
    const user = join(dir, "user");
    mkExt(bundled, "ext-a", ["@aiti-ai/pi-subagents@^0.90.0-aiti.9"]);
    mkExt(user, "ext-b", ["@aiti-ai/pi-secret-vault@^0.3.2"]);
    mkExt(bundled, "ext-c", ["@aiti-ai/pi-subagents@^0.91.0"]);
    const decls = collectPiPluginDeclarations([bundled, user]);
    const byPkg = Object.fromEntries(decls.map((d) => [d.pkg, d]));
    assert.equal(byPkg["@aiti-ai/pi-subagents"].spec, "^0.91.0", "the later root wins");
    assert.equal(byPkg["@aiti-ai/pi-subagents"].ext, "ext-c");
    assert.equal(byPkg["@aiti-ai/pi-secret-vault"].spec, "^0.3.2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync adds a missing entry, keeps other settings fields, and is idempotent", () => {
  const dir = tempDir();
  try {
    const root = join(dir, "exts");
    mkExt(root, "aiti-subagents", ["@aiti-ai/pi-subagents@^0.90.0-aiti.9"]);
    const agent = mkAgent(dir, { theme: "dark", packages: ["npm:@aiti-ai/pi-models-combo@0.4.14"] });
    const first = syncPiPluginDeclarations({ agentDir: agent, roots: [root] });
    assert.deepEqual(first.added, ["npm:@aiti-ai/pi-subagents@^0.90.0-aiti.9"]);
    assert.equal(first.changed, true);
    const settings = readSettings(agent);
    assert.equal(settings.theme, "dark");
    assert.deepEqual(settings.packages, [
      "npm:@aiti-ai/pi-models-combo@0.4.14",
      "npm:@aiti-ai/pi-subagents@^0.90.0-aiti.9",
    ]);
    const second = syncPiPluginDeclarations({ agentDir: agent, roots: [root] });
    assert.equal(second.changed, false);
    assert.deepEqual(second.added, []);
    assert.equal(readSettings(agent).packages.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync upgrades an older npm entry and never downgrades a newer one", () => {
  const dir = tempDir();
  try {
    const root = join(dir, "exts");
    mkExt(root, "aiti-subagents", ["@aiti-ai/pi-subagents@^0.90.0-aiti.9"]);
    const agent = mkAgent(dir, { packages: ["npm:@aiti-ai/pi-subagents@0.89.0"] });
    const up = syncPiPluginDeclarations({ agentDir: agent, roots: [root] });
    assert.deepEqual(up.updated, ["npm:@aiti-ai/pi-subagents@0.89.0 -> npm:@aiti-ai/pi-subagents@^0.90.0-aiti.9"]);
    assert.deepEqual(readSettings(agent).packages, ["npm:@aiti-ai/pi-subagents@^0.90.0-aiti.9"]);

    writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:@aiti-ai/pi-subagents@0.91.0"] }));
    const down = syncPiPluginDeclarations({ agentDir: agent, roots: [root] });
    assert.equal(down.changed, false);
    assert.deepEqual(down.kept, ["npm:@aiti-ai/pi-subagents@0.91.0"]);
    assert.deepEqual(readSettings(agent).packages, ["npm:@aiti-ai/pi-subagents@0.91.0"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync never duplicates a package the user provides as a local file/folder entry", () => {
  const dir = tempDir();
  try {
    const root = join(dir, "exts");
    mkExt(root, "aiti-secret-vault", ["@aiti-ai/pi-secret-vault@^0.3.2"]);
    const local = join(dir, "dev-pi-secret-vault");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "package.json"), JSON.stringify({ name: "@aiti-ai/pi-secret-vault" }));
    const agent = mkAgent(dir, { packages: [local] });
    const result = syncPiPluginDeclarations({ agentDir: agent, roots: [root] });
    assert.equal(result.changed, false);
    assert.equal(result.kept.length, 1);
    assert.deepEqual(readSettings(agent).packages, [local]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the extension's own dependency spec wins over the piPlugins pin (single source)", () => {
  const dir = tempDir();
  try {
    const root = join(dir, "exts");
    const ext = join(root, "aiti-cmd-log");
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, "package.json"), JSON.stringify({
      name: "@aiti-ai/aiti-cmd-log",
      dependencies: { "@aiti-ai/pi-cmd-log": "^0.1.18" },
      piWeb: { piPlugins: ["@aiti-ai/pi-cmd-log@^0.1.17"] },
    }));
    const agent = mkAgent(dir, {});
    syncPiPluginDeclarations({ agentDir: agent, roots: [root] });
    assert.deepEqual(readSettings(agent).packages, ["npm:@aiti-ai/pi-cmd-log@^0.1.18"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the opt-out file stops the sync (declarations still reported)", () => {
  const dir = tempDir();
  try {
    const root = join(dir, "exts");
    mkExt(root, "aiti-subagents", ["@aiti-ai/pi-subagents@^0.90.0-aiti.9"]);
    const agent = mkAgent(dir, { packages: ["npm:is-odd@3.0.1"] });
    writeFileSync(join(agent, "pi-plugin-provision.json"), JSON.stringify({ disabled: true }));
    const result = syncPiPluginDeclarations({ agentDir: agent, roots: [root] });
    assert.equal(result.changed, false);
    assert.equal(result.declarations.length, 1);
    assert.deepEqual(readSettings(agent).packages, ["npm:is-odd@3.0.1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync with no declarations leaves settings untouched (and creates none)", () => {
  const dir = tempDir();
  try {
    const root = join(dir, "exts");
    mkdirSync(join(root, "plain-ext"), { recursive: true });
    writeFileSync(join(root, "plain-ext", "package.json"), JSON.stringify({ name: "plain-ext" }));
    const agent = mkAgent(dir, undefined);
    const result = syncPiPluginDeclarations({ agentDir: agent, roots: [root] });
    assert.equal(result.changed, false);
    assert.equal(result.declarations.length, 0);
    assert.throws(() => readFileSync(join(agent, "settings.json"), "utf8"), /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
