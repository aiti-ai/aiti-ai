/**
 * pi-plugin tier tests: manifest parsing, discovery locations, and registry
 * integration (version-first arbitration, disabled entries never execute).
 * Run: node --experimental-strip-types --test lib/ext/pi-plugin-tier.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, sep } from "path";

process.env.PI_WEB_JITI_CACHE_DIR ??= mkdtempSync(join(tmpdir(), "pi-jiti-cache-pi-plugin-"));

const EXT_ENTRY = (id, extra = "") => `
export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(id)},
  ${extra}
};
`;

function pkg(root, name, version, piWeb, options = {}) {
  const dir = join(root, options.dir ?? name.split("/").pop());
  mkdirSync(dir, { recursive: true });
  const manifest = {
    name,
    version,
    ...(options.aitiExtProtocol ? { aitiExtProtocol: options.aitiExtProtocol } : {}),
    ...(piWeb !== undefined ? { piWeb } : {}),
    ...(options.extra ?? {}),
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
  if (options.entry !== false) {
    mkdirSync(join(dir, "web"), { recursive: true });
    writeFileSync(join(dir, "web", "index.ts"), options.entrySource ?? EXT_ENTRY(options.id ?? name.replace(/^@aiti-ai\//, "")));
  }
  return dir;
}

function temp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function loadTier() {
  return import("./pi-plugin-tier.ts");
}

test("parsePiWebManifest: string entry uses the full package name (scope included)", async () => {
  const { parsePiWebManifest } = await loadTier();
  const root = temp("piweb-parse-");
  const dir = pkg(root, "@scope/my-thing", "1.2.0", { protocol: "1.0", extensions: ["./web/index.ts"] });
  const parsed = parsePiWebManifest(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), dir);
  assert.ok(parsed);
  assert.equal(parsed.protocol, "1.0");
  assert.deepEqual(parsed.entries.map((e) => e.id), ["@scope/my-thing"]);
  const ownRoot = temp("piweb-parse-own-");
  const ownDir = pkg(ownRoot, "@aiti-ai/aiti-thing", "1.0.0", { extensions: ["./web/index.ts"] });
  const ownParsed = parsePiWebManifest(JSON.parse(readFileSync(join(ownDir, "package.json"), "utf8")), ownDir);
  assert.deepEqual(ownParsed.entries.map((e) => e.id), ["aiti-thing"]);
  assert.equal(parsed.entries[0].entry, join(dir, "web", "index.ts"));
  assert.equal(parsed.entries[0].dir, join(dir, "web"));
  assert.deepEqual(parsed.diagnostics, []);
});

test("isValidExtensionId: npm names only, no traversal", async () => {
  const { isValidExtensionId } = await loadTier();
  assert.equal(isValidExtensionId("plain"), true);
  assert.equal(isValidExtensionId("@scope/name"), true);
  assert.equal(isValidExtensionId("a/b/c"), false);
  assert.equal(isValidExtensionId("../x"), false);
  assert.equal(isValidExtensionId("@scope/.."), false);
  assert.equal(isValidExtensionId("@scope/_shared"), false);
  assert.equal(isValidExtensionId(".hidden"), false);
});

test("parsePiWebManifest: object entries, protocol fallback, malformed input", async () => {
  const { parsePiWebManifest } = await loadTier();
  const root = temp("piweb-parse2-");
  const dir = pkg(root, "plain", "2.0.0", { extensions: [{ id: "custom", entry: "./web/index.ts" }] }, { aitiExtProtocol: "1.0" });
  const pkgJson = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const parsed = parsePiWebManifest(pkgJson, dir);
  assert.ok(parsed);
  assert.equal(parsed.protocol, "1.0");
  assert.deepEqual(parsed.entries.map((e) => e.id), ["custom"]);

  assert.equal(parsePiWebManifest({ name: "x" }, dir), null);
  const invalid = parsePiWebManifest({ name: "x", piWeb: { extensions: [] } }, dir);
  assert.ok(invalid);
  assert.equal(invalid.entries.length, 0);
  assert.match(invalid.diagnostics[0], /non-empty array/);
});

test("parsePiWebManifest: escapes, invalid ids and duplicates are rejected", async () => {
  const { parsePiWebManifest } = await loadTier();
  const root = temp("piweb-parse3-");
  const dir = pkg(root, "@scope/thing", "1.0.0", {
    extensions: [
      "../../etc/passwd",
      { id: "bad id", entry: "./web/index.ts" },
      "./web/missing.ts",
      "./web/index.ts",
      "./web/index.ts",
    ],
  });
  const parsed = parsePiWebManifest(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), dir);
  assert.ok(parsed);
  assert.deepEqual(parsed.entries.map((e) => e.id), ["@scope/thing"]);
  assert.equal(parsed.diagnostics.length, 4);
  assert.ok(parsed.diagnostics.some((d) => /escapes the package root/.test(d)));
  assert.ok(parsed.diagnostics.some((d) => /invalid extension id/.test(d)));
  assert.ok(parsed.diagnostics.some((d) => /not found/.test(d)));
  assert.ok(parsed.diagnostics.some((d) => /duplicate extension id/.test(d)));
});

test("discoverPiPluginExtensions: explicit package roots, TUI-only ignored, kill switch", async () => {
  const { discoverPiPluginExtensions } = await loadTier();
  const root = temp("piweb-scan-");
  const webPkg = pkg(root, "@scope/web-thing", "1.0.0", { protocol: "1.0", extensions: ["./web/index.ts"] });
  const tuiPkg = pkg(root, "tui-only", "9.9.9", undefined, {
    extra: { pi: { extensions: ["./web/index.ts"] } },
  });

  const scan = await discoverPiPluginExtensions({ enabled: true, packageRoots: [webPkg, tuiPkg] });
  assert.equal(scan.candidates.length, 1);
  assert.equal(scan.candidates[0].id, "@scope/web-thing");
  assert.equal(scan.candidates[0].packageRoot, webPkg);
  assert.equal(scan.candidates[0].version, "1.0.0");
  assert.equal(scan.candidates[0].protocol, "1.0");

  const off = await discoverPiPluginExtensions({ enabled: false, packageRoots: [webPkg] });
  assert.equal(off.enabled, false);
  assert.equal(off.candidates.length, 0);
});

test("discoverPiPluginExtensions: settings packages, agent extension dirs and pi-plugins", async () => {
  const { discoverPiPluginExtensions } = await loadTier();
  const root = temp("piweb-locations-");
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(join(agentDir, "pi-plugins"), { recursive: true });
  mkdirSync(cwd, { recursive: true });

  // Materialize the auto-discovered package fixtures: discovery reads the directories, not the handles.
  pkg(join(agentDir, "extensions"), "auto-pkg", "1.1.0", { extensions: ["./web/index.ts"] });
  pkg(join(agentDir, "pi-plugins"), "plugin-pkg", "1.2.0", { extensions: ["./web/index.ts"] });

  const settingsPkg = pkg(root, "settings-pkg", "1.0.0", { extensions: ["./web/index.ts"] });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [settingsPkg] }, null, 2));

  const scan = await discoverPiPluginExtensions({ enabled: true, cwd, agentDir });
  assert.deepEqual(scan.candidates.map((c) => c.id).sort(), ["auto-pkg", "plugin-pkg", "settings-pkg"]);
  const kinds = new Map(scan.candidates.map((c) => [c.id, c.locationKind]));
  assert.equal(kinds.get("settings-pkg"), "user-package");
  assert.equal(kinds.get("auto-pkg"), "user-auto-extensions");
  assert.equal(kinds.get("plugin-pkg"), "user-pi-plugins");
  assert.ok(scan.locations.length >= 3);

  // Same package root discovered through two sources dedupes by real path.
  const root2 = temp("piweb-dedupe-");
  const shared = pkg(root2, "dedupe-pkg", "1.0.0", { extensions: ["./web/index.ts"] });
  const deduped = await discoverPiPluginExtensions({ enabled: true, packageRoots: [shared, shared] });
  assert.equal(deduped.candidates.filter((c) => c.id === "dedupe-pkg").length, 1);
});

test("discoverPiPluginExtensions: project scope requires trust", async () => {
  const { discoverPiPluginExtensions } = await loadTier();
  const root = temp("piweb-trust-");
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  pkg(join(cwd, ".pi", "extensions"), "project-pkg", "1.0.0", { extensions: ["./web/index.ts"] });

  const scan = await discoverPiPluginExtensions({ enabled: true, cwd, agentDir });
  assert.equal(scan.candidates.length, 0);
});

test("discoverPiPluginExtensions: env roots", async () => {
  const { discoverPiPluginExtensions } = await loadTier();
  const root = temp("piweb-env-");
  const extra = join(root, "extra");
  mkdirSync(extra, { recursive: true });
  pkg(extra, "env-pkg", "3.0.0", { extensions: ["./web/index.ts"] });
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const scan = await discoverPiPluginExtensions({ enabled: true, cwd: join(root, "project"), agentDir, extraRoots: [extra] });
  assert.deepEqual(scan.candidates.map((c) => c.id), ["env-pkg"]);
  assert.equal(scan.candidates[0].locationKind, "env-root");
});

// ── registry integration ────────────────────────────────────────────────────

const FAKE_CORE = {
  async listSessions() { return []; },
  async getRunningSessionIds() { return []; },
  async getHomeDir() { return "/home/test"; },
};

function writeBundledExt(root, id, version, idDeclaration = id) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: `bundled-${id}`, version }, null, 2));
  writeFileSync(join(dir, "index.ts"), EXT_ENTRY(idDeclaration));
  return dir;
}

async function makeRegistry({ bundled, data, pluginRoots }) {
  const { ExtRegistryImpl } = await import("./registry.ts");
  const root = temp("piweb-user-");
  return {
    reg: new ExtRegistryImpl({
      core: FAKE_CORE,
      extensionsRootOverride: root,
      extraExtensionsRootsOverride: [],
      devExtensionsRootOverride: null,
      bundledExtensionsRootOverride: bundled,
      dataRootOverride: data,
      piPluginOptions: { enabled: true, packageRoots: pluginRoots },
    }),
    userRoot: root,
  };
}

test("registry: directory sources use the piWeb manifest for id and entry (legacy dirs keep the dirname)", async () => {
  const root = temp("piweb-dir-manifest-");
  const bundled = join(root, "bundled");
  const data = join(root, "data");

  // Directory whose package.json declares a different id: the manifest wins.
  const declared = join(bundled, "physical-dir");
  mkdirSync(join(declared, "server"), { recursive: true });
  writeFileSync(join(declared, "package.json"), JSON.stringify({
    name: "@aiti-ai/declared-thing",
    version: "1.0.0",
    piWeb: { protocol: "1.0", extensions: [{ id: "declared-thing", entry: "./server/entry.ts" }] },
  }, null, 2));
  writeFileSync(join(declared, "server", "entry.ts"), EXT_ENTRY("declared-thing"));
  // A legacy directory without piWeb keeps the historical dirname/index contract.
  writeBundledExt(bundled, "legacy", "1.0.0");

  const { ExtRegistryImpl } = await import("./registry.ts");
  const reg = new ExtRegistryImpl({
    core: FAKE_CORE,
    extensionsRootOverride: temp("piweb-dir-user-"),
    extraExtensionsRootsOverride: [],
    devExtensionsRootOverride: null,
    bundledExtensionsRootOverride: bundled,
    dataRootOverride: data,
  });
  await reg.loadAll();
  const declaredEntry = reg.status()["declared-thing"];
  assert.equal(declaredEntry.loaded, true);
  assert.equal(declaredEntry.dir, join(declared, "server"));
  assert.equal(reg.status()["physical-dir"], undefined);
  assert.equal(declaredEntry.protocol.declared, "1.0");
  const legacyEntry = reg.status().legacy;
  assert.equal(legacyEntry.loaded, true);
  assert.equal(legacyEntry.dir, join(bundled, "legacy"));
});

test("registry: same id — higher pi-plugin version wins over bundled", async () => {
  const root = temp("piweb-arb-");
  const bundled = join(root, "bundled");
  const data = join(root, "data");
  writeBundledExt(bundled, "arb", "1.0.0");
  const pluginRoot = pkg(root, "arb", "2.0.0", { protocol: "1.0", extensions: ["./web/index.ts"] }, { id: "arb" });

  const { reg } = await makeRegistry({ bundled, data, pluginRoots: [pluginRoot] });
  await reg.loadAll();
  const status = reg.status();
  assert.equal(status.arb.loaded, true);
  assert.equal(status.arb.source, "pi-plugin");
  assert.equal(status.arb.version, "2.0.0");
  assert.equal(status.arb.packageRoot, pluginRoot);
  assert.equal(reg.byId("arb").dir, join(pluginRoot, "web"));
  assert.equal(reg.statusPayload().multiSource.arb.candidates.length, 2);
  assert.equal(reg.statusPayload().piPlugins.candidates[0].id, "arb");
});

test("registry: same id — lower pi-plugin version loses to bundled", async () => {
  const root = temp("piweb-arb2-");
  const bundled = join(root, "bundled");
  const data = join(root, "data");
  writeBundledExt(bundled, "arb", "3.0.0");
  const pluginRoot = pkg(root, "arb", "1.5.0", { protocol: "1.0", extensions: ["./web/index.ts"] }, { id: "arb" });

  const { reg } = await makeRegistry({ bundled, data, pluginRoots: [pluginRoot] });
  await reg.loadAll();
  const status = reg.status();
  assert.equal(status.arb.source, "bundled");
  assert.equal(status.arb.version, "3.0.0");
});

test("registry: equal versions fall back to root priority (bundled before pi-plugin)", async () => {
  const root = temp("piweb-arb3-");
  const bundled = join(root, "bundled");
  const data = join(root, "data");
  writeBundledExt(bundled, "arb", "1.0.0");
  const pluginRoot = pkg(root, "arb", "1.0.0", { protocol: "1.0", extensions: ["./web/index.ts"] }, { id: "arb" });

  const { reg } = await makeRegistry({ bundled, data, pluginRoots: [pluginRoot] });
  await reg.loadAll();
  assert.equal(reg.status().arb.source, "bundled");
});

test("registry: piWeb id must match the entry's own id", async () => {
  const root = temp("piweb-mismatch-");
  const bundled = join(root, "bundled");
  const data = join(root, "data");
  mkdirSync(bundled, { recursive: true });
  const pluginRoot = pkg(root, "declared", "1.0.0", { protocol: "1.0", extensions: ["./web/index.ts"] }, { id: "different" });

  const { reg } = await makeRegistry({ bundled, data, pluginRoots: [pluginRoot] });
  await reg.loadAll();
  const entry = reg.status().declared;
  assert.equal(entry.loaded, false);
  assert.match(entry.error, /does not match the declared piWeb id/);
});

test("registry: disabled pi-plugin entry is never executed", async () => {
  const root = temp("piweb-disabled-");
  const bundled = join(root, "bundled");
  const data = join(root, "data");
  mkdirSync(bundled, { recursive: true });
  mkdirSync(data, { recursive: true });
  const marker = join(root, "executed.marker");
  const pluginRoot = pkg(root, "frozen", "1.0.0", { protocol: "1.0", extensions: ["./web/index.ts"] }, {
    id: "frozen",
    entrySource: `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(marker)}, "executed");
      export default { id: "frozen", name: "Frozen" };
    `,
  });
  writeFileSync(join(data, "disabled-extensions.json"), JSON.stringify(["frozen"]));

  const { reg } = await makeRegistry({ bundled, data, pluginRoots: [pluginRoot] });
  await reg.loadAll();
  assert.equal(existsSync(marker), false);
  const entry = reg.status().frozen;
  assert.equal(entry.enabled, false);
  assert.equal(entry.source, "pi-plugin");
  assert.equal(entry.packageRoot, pluginRoot);
});

test("registry: scoped package name is the id; API and asset paths resolve by longest id prefix", async () => {
  const root = temp("piweb-scoped-");
  const bundled = join(root, "bundled");
  const data = join(root, "data");
  mkdirSync(bundled, { recursive: true });
  const pluginRoot = pkg(root, "@scope/scoped-thing", "1.0.0", { protocol: "1.0", extensions: ["./web/index.ts"] }, {
    entrySource: `
      export default {
        id: "@scope/scoped-thing",
        name: "scoped",
        client: "client.mjs",
        server: { async api(_req, ctx) { return Response.json({ path: ctx.path }); } },
      };
    `,
  });
  writeFileSync(join(pluginRoot, "web", "client.mjs"), "export default {};\n");
  const { reg } = await makeRegistry({ bundled, data, pluginRoots: [pluginRoot] });
  await reg.loadAll();
  const entry = reg.status()["@scope/scoped-thing"];
  assert.equal(entry.loaded, true);
  assert.equal(entry.source, "pi-plugin");
  assert.equal(entry.dir, join(pluginRoot, "web"));
  assert.equal(entry.configDir, join(data, "@scope", "scoped-thing", "config"));
  assert.equal(entry.client.file, "client.mjs");
  const api = await reg.api(new Request("http://localhost/api/extensions/@scope/scoped-thing/ping"), ["@scope", "scoped-thing", "ping"]);
  assert.deepEqual((await api.json()).path, ["ping"]);
  const match = reg.matchExtensionPath(["@scope", "scoped-thing", "assets", "client.mjs"]);
  assert.equal(match.id, "@scope/scoped-thing");
  assert.equal(match.rest.join("/"), "assets/client.mjs");
  // assetPath is a filesystem path (backslash-separated on Windows).
  assert.ok(reg.assetPath("@scope/scoped-thing", "client.mjs").split(sep).join("/").endsWith("/web/client.mjs"));
});

test("registry: pi-plugin metadata and protocol come from the package root", async () => {
  const root = temp("piweb-meta-");
  const bundled = join(root, "bundled");
  const data = join(root, "data");
  mkdirSync(bundled, { recursive: true });
  const pluginRoot = pkg(root, "meta", "7.0.0", { protocol: "1.0", extensions: ["./web/index.ts"] }, {
    id: "meta",
    entrySource: EXT_ENTRY("meta", ""),
  });
  const { reg } = await makeRegistry({ bundled, data, pluginRoots: [pluginRoot] });
  await reg.loadAll();
  const entry = reg.status().meta;
  assert.equal(entry.packageInfo.name, "meta");
  assert.equal(entry.packageInfo.version, "7.0.0");
  assert.equal(entry.protocol.state, "ok");
  assert.equal(entry.protocol.declared, "1.0");
  assert.equal(entry.location, `explicit: ${pluginRoot}`);
  rmSync(root, { recursive: true, force: true });
});
