/**
 * bundled-extensions-reconcile tests — the npm-install-form dependency reconcile.
 *
 * Covers:
 *  - semver reuse matcher (prerelease rules: ^1.1.0 must NOT accept 1.2.0-beta.15);
 *  - reuse-only path: a dependency satisfied by the main package is linked into the
 *    shared root instead of installed (no npm spawn, no duplicated native build);
 *  - failure path: a failed install records the npm tail in the marker and the next
 *    run inside the cool-down is skipped (the host's retry endpoint clears it).
 *
 * npm is never invoked for real: the reuse path has nothing to install, and the
 * failure path empties PATH so the spawned shell cannot find npm.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modulePath = new URL("./bundled-extensions-reconcile.js", import.meta.url).pathname;
const imported = await import(modulePath);
const { reconcileBundledExtensions, _internal } = imported.default ?? imported;
const { satisfies } = _internal;

function makePkg({ deps, installed }) {
  const root = mkdtempSync(join(tmpdir(), "ber-pkg-"));
  mkdirSync(join(root, "extensions", "ext-a"), { recursive: true });
  writeFileSync(join(root, "extensions", "ext-a", "package.json"), JSON.stringify({ dependencies: deps }));
  for (const [name, version] of Object.entries(installed ?? {})) {
    const dir = join(root, "node_modules", ...name.split("/"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
  }
  return root;
}

// The callback is async: restore the ambient env only after its last await.
// A sync `finally` here would hand later reconcile calls the real web root and
// let the fake-package test write a failed marker into ~/.pi/web/node_modules.
// HOME/USERPROFILE are sandboxed too: if the root override is ever lost again the
// fallback lands in this temp home, never in the developer's own ~/.pi/web.
async function withWebRoot(fn) {
  const shared = mkdtempSync(join(tmpdir(), "ber-shared-"));
  const prev = process.env.PI_WEB_EXTENSIONS_ROOT;
  const prevDev = process.env.PI_WEB_DEV_DIST;
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.PI_WEB_EXTENSIONS_ROOT = join(shared, "extensions");
  process.env.HOME = shared;
  process.env.USERPROFILE = shared;
  delete process.env.PI_WEB_DEV_DIST;
  try {
    return await fn(shared);
  } finally {
    if (prev === undefined) delete process.env.PI_WEB_EXTENSIONS_ROOT;
    else process.env.PI_WEB_EXTENSIONS_ROOT = prev;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
    if (prevDev === undefined) delete process.env.PI_WEB_DEV_DIST;
    else process.env.PI_WEB_DEV_DIST = prevDev;
  }
}

test("withWebRoot keeps the isolated root across awaits and restores the ambient env", async () => {
  const prev = process.env.PI_WEB_EXTENSIONS_ROOT;
  process.env.PI_WEB_EXTENSIONS_ROOT = "/ambient/extensions";
  let shared;
  let seenInside;
  let restored;
  try {
    shared = await withWebRoot(async (dir) => {
      await new Promise((resolve) => setImmediate(resolve));
      seenInside = process.env.PI_WEB_EXTENSIONS_ROOT;
      return dir;
    });
    restored = process.env.PI_WEB_EXTENSIONS_ROOT;
  } finally {
    if (shared) rmSync(shared, { recursive: true, force: true });
    if (prev === undefined) delete process.env.PI_WEB_EXTENSIONS_ROOT;
    else process.env.PI_WEB_EXTENSIONS_ROOT = prev;
  }
  assert.equal(seenInside, join(shared, "extensions"), "env stays isolated after an await");
  assert.equal(restored, "/ambient/extensions", "ambient env restored");
});

test("writer root resolution honors the host-dir override (PI_WEB_EXTENSIONS_DIR)", async () => {
  const pkg = makePkg({ deps: { "node-pty": "1.2.0-beta.15" }, installed: { "node-pty": "1.2.0-beta.15" } });
  const root = mkdtempSync(join(tmpdir(), "ber-hostdir-"));
  const prevRoot = process.env.PI_WEB_EXTENSIONS_ROOT;
  const prevDir = process.env.PI_WEB_EXTENSIONS_DIR;
  const prevDev = process.env.PI_WEB_DEV_DIST;
  delete process.env.PI_WEB_EXTENSIONS_ROOT;
  delete process.env.PI_WEB_DEV_DIST;
  process.env.PI_WEB_EXTENSIONS_DIR = join(root, "extensions");
  try {
    const r = await reconcileBundledExtensions(pkg);
    assert.equal(r.skipped, "reuse-only");
    const marker = JSON.parse(readFileSync(join(root, "node_modules", ".bundled-reconcile.json"), "utf8"));
    assert.equal(marker.reused, 1, "marker lands next to the host-dir override, not in the home root");
    assert.equal(existsSync(join(root, "package.json")), true, "manifest written under the override root");
  } finally {
    if (prevRoot === undefined) delete process.env.PI_WEB_EXTENSIONS_ROOT; else process.env.PI_WEB_EXTENSIONS_ROOT = prevRoot;
    if (prevDir === undefined) delete process.env.PI_WEB_EXTENSIONS_DIR; else process.env.PI_WEB_EXTENSIONS_DIR = prevDir;
    if (prevDev === undefined) delete process.env.PI_WEB_DEV_DIST; else process.env.PI_WEB_DEV_DIST = prevDev;
    rmSync(pkg, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("a test process refuses the ambient home web root instead of polluting it", async () => {
  const pkg = makePkg({ deps: { "definitely-not-installed-pkg": "^1.0.0" } });
  const home = mkdtempSync(join(tmpdir(), "ber-home-"));
  const prevRoot = process.env.PI_WEB_EXTENSIONS_ROOT;
  const prevDir = process.env.PI_WEB_EXTENSIONS_DIR;
  const prevDev = process.env.PI_WEB_DEV_DIST;
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  const prevCtx = process.env.NODE_TEST_CONTEXT;
  delete process.env.PI_WEB_EXTENSIONS_ROOT;
  delete process.env.PI_WEB_EXTENSIONS_DIR;
  delete process.env.PI_WEB_DEV_DIST;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.NODE_TEST_CONTEXT = prevCtx ?? "child-v8";
  try {
    const r = await reconcileBundledExtensions(pkg);
    assert.equal(r.skipped, "test-guard", "the fixture package may not reconcile into an ambient home root");
    assert.equal(existsSync(join(home, ".pi", "web", "package.json")), false, "no manifest in the home root");
    assert.equal(existsSync(join(home, ".pi", "web", "node_modules", ".bundled-reconcile.json")), false, "no marker in the home root");
  } finally {
    if (prevRoot === undefined) delete process.env.PI_WEB_EXTENSIONS_ROOT; else process.env.PI_WEB_EXTENSIONS_ROOT = prevRoot;
    if (prevDir === undefined) delete process.env.PI_WEB_EXTENSIONS_DIR; else process.env.PI_WEB_EXTENSIONS_DIR = prevDir;
    if (prevDev === undefined) delete process.env.PI_WEB_DEV_DIST; else process.env.PI_WEB_DEV_DIST = prevDev;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    if (prevCtx === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prevCtx;
    rmSync(pkg, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("unionSpec: the highest floor wins over whichever declaration is read first", () => {
  const { unionSpec, rangeFloor } = _internal;
  const d = (spec, ext = "e") => ({ ext, spec });
  // The shipped regression: @aiti-ai/ext-shared was pinned at ^0.1.12 by the first
  // extension read, so an installed 0.1.37 never upgraded and newer extensions that
  // import paths (0.1.40) disappeared from the UI on every boot.
  assert.equal(unionSpec([d("^0.1.12", "aiti-acp-agent"), d("^0.1.39", "aiti-pi-agent")]), "^0.1.39");
  assert.equal(unionSpec([d("^1.0.0"), d("~1.2.0")]), "~1.2.0");
  assert.equal(unionSpec([d("~1.2.0"), d("^1.0.0")]), "~1.2.0", "order does not matter");
  assert.equal(unionSpec([d("^2.0.0"), d("^1.5.0")]), "^2.0.0");
  assert.equal(unionSpec([d("^1.5.0"), d("^2.0.0")]), "^2.0.0", "cross-family: the higher floor wins, order does not matter");
  // The yauzl case from the field: 4 extensions need ^2.10.0, one needs ^3.x.
  assert.equal(unionSpec([d("^2.10.0", "session-manager"), d("^3.4.0", "aiti-editor")]), "^3.4.0", "the yauzl case from the field: the newer family wins, so the extension that moved on keeps loading");
  // A complex declaration has no opinion: it neither wins nor blocks a parseable one.
  assert.equal(unionSpec([d(">=1.1.0 <2"), d("^1.4.0")]), "^1.4.0");
  assert.equal(unionSpec([d("^1.4.0"), d(">=1.1.0 <2")]), "^1.4.0");
  // Nothing parseable → deterministic first declaration (old behaviour).
  assert.equal(unionSpec([d(">=1.1.0 <2"), d("*")]), ">=1.1.0 <2");
  assert.deepEqual(rangeFloor("^0.1.39"), { major: 0, minor: 1, patch: 39, pre: [] });
  assert.equal(rangeFloor("^0.1.39 || ^0.2.0"), null);
  assert.equal(rangeFloor("<2.0.0"), null);
  assert.equal(rangeFloor("*"), null);
});

function writeMarkerFixture(sharedRoot, { deps, resolved }) {
  mkdirSync(sharedRoot, { recursive: true });
  writeFileSync(join(sharedRoot, ".bundled-reconcile.json"), JSON.stringify({
    fingerprint: _internal.depsFingerprint(deps, {}, ""),
    at: new Date().toISOString(),
    count: Object.keys(deps).length,
    reused: 0,
    pkg: "",
    ...(resolved ? { resolved } : {}),
  }));
}

function writeSharedPackage(sharedRoot, name, version) {
  const dir = join(sharedRoot, ...name.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
}

test("a matching marker whose shared root is outdated triggers a reinstall", async () => {
  const deps = { "shared-dep": "^0.1.39" };
  const pkg = makePkg({ deps });
  const prevPath = process.env.PATH;
  let shared = "";
  try {
    const result = await withWebRoot(async (sh) => {
      const sharedRoot = join(sh, "node_modules");
      writeSharedPackage(sharedRoot, "shared-dep", "0.1.37"); // an older floor only
      // No `resolved` snapshot — this is what an older pi-web leaves behind, so the
      // "already tried and nothing newer exists" escape hatch must not engage.
      writeMarkerFixture(sharedRoot, { deps });
      process.env.PATH = ""; // npm cannot run → a skipped fingerprint would be the only way to "succeed"
      try {
        return { r: await reconcileBundledExtensions(pkg), shared: sh };
      } finally {
        process.env.PATH = prevPath;
      }
    });
    shared = result.shared;
    assert.equal(result.r.skipped, "failed", "the on-disk version no longer satisfies the union → npm is invoked");
  } finally {
    process.env.PATH = prevPath;
    rmSync(pkg, { recursive: true, force: true });
    if (shared) rmSync(shared, { recursive: true, force: true });
  }
});

test("a matching marker whose shared root satisfies the union still skips the install", async () => {
  const deps = { "shared-dep": "^0.1.39" };
  const pkg = makePkg({ deps });
  const prevPath = process.env.PATH;
  let shared = "";
  try {
    const result = await withWebRoot(async (sh) => {
      const sharedRoot = join(sh, "node_modules");
      writeSharedPackage(sharedRoot, "shared-dep", "0.1.40");
      writeMarkerFixture(sharedRoot, { deps, resolved: { "shared-dep": "0.1.40" } });
      process.env.PATH = ""; // proves the install is not spawned
      try {
        return { r: await reconcileBundledExtensions(pkg), shared: sh };
      } finally {
        process.env.PATH = prevPath;
      }
    });
    shared = result.shared;
    assert.equal(result.r.skipped, "fingerprint-match");
  } finally {
    process.env.PATH = prevPath;
    rmSync(pkg, { recursive: true, force: true });
    if (shared) rmSync(shared, { recursive: true, force: true });
  }
});

test("a stale progress marker is cleared even when the install is skipped", async () => {
  const deps = { "shared-dep": "^0.1.39" };
  const pkg = makePkg({ deps });
  const prevPath = process.env.PATH;
  let shared = "";
  try {
    const result = await withWebRoot(async (sh) => {
      const sharedRoot = join(sh, "node_modules");
      writeSharedPackage(sharedRoot, "shared-dep", "0.1.40");
      writeMarkerFixture(sharedRoot, { deps, resolved: { "shared-dep": "0.1.40" } });
      // A killed run left this behind: no writer is alive and it is older than any run can be.
      writeFileSync(join(sharedRoot, ".bundled-reconcile-progress.json"), JSON.stringify({
        state: "running",
        at: new Date(Date.now() - 60 * 60_000).toISOString(),
        packages: ["shared-dep"],
      }));
      process.env.PATH = "";
      try {
        return { r: await reconcileBundledExtensions(pkg), shared: sh };
      } finally {
        process.env.PATH = prevPath;
      }
    });
    shared = result.shared;
    assert.equal(result.r.skipped, "fingerprint-match");
    assert.equal(
      existsSync(join(shared, "node_modules", ".bundled-reconcile-progress.json")),
      false,
      "the skip path must not leave a dead run's marker for the boot gate to wait on",
    );
  } finally {
    process.env.PATH = prevPath;
    rmSync(pkg, { recursive: true, force: true });
    if (shared) rmSync(shared, { recursive: true, force: true });
  }
});

test("an unsatisfiable dependency that already failed to upgrade is not retried every boot", async () => {
  const deps = { "shared-dep": "^0.1.39" };
  const pkg = makePkg({ deps });
  const prevPath = process.env.PATH;
  let shared = "";
  try {
    const result = await withWebRoot(async (sh) => {
      const sharedRoot = join(sh, "node_modules");
      writeSharedPackage(sharedRoot, "shared-dep", "0.1.37");
      // resolved equals what is on disk = the last install produced exactly this state
      writeMarkerFixture(sharedRoot, { deps, resolved: { "shared-dep": "0.1.37" } });
      process.env.PATH = "";
      try {
        return { r: await reconcileBundledExtensions(pkg), shared: sh };
      } finally {
        process.env.PATH = prevPath;
      }
    });
    shared = result.shared;
    assert.equal(result.r.skipped, "fingerprint-match-stale", "no npm spawn loop when the registry offers nothing satisfying");
  } finally {
    process.env.PATH = prevPath;
    rmSync(pkg, { recursive: true, force: true });
    if (shared) rmSync(shared, { recursive: true, force: true });
  }
});

test("satisfies: exact prerelease matches, plain ranges do not accept prereleases", () => {
  assert.equal(satisfies("1.2.0-beta.15", "1.2.0-beta.15"), true);
  assert.equal(satisfies("1.2.0-beta.15", "^1.1.0"), false, "npm semantics: ^1.1.0 excludes 1.2.0 prereleases");
  assert.equal(satisfies("1.1.0", "^1.1.0"), true);
  assert.equal(satisfies("1.2.0", "^1.1.0"), true);
  assert.equal(satisfies("0.1.24", "^0.1.12"), true);
  assert.equal(satisfies("0.2.0", "^0.1.12"), false);
  assert.equal(satisfies("0.0.3", "^0.0.3"), true);
  assert.equal(satisfies("0.0.4", "^0.0.3"), false);
  assert.equal(satisfies("1.1.5", "~1.1.0"), true);
  assert.equal(satisfies("1.2.0", "~1.1.0"), false);
  assert.equal(satisfies("1.2.3", ">=1.1.0 <2"), true);
  assert.equal(satisfies("2.0.0", ">=1.1.0 <2"), false);
  assert.equal(satisfies("1.2.0-beta.15", ">=1.2.0-beta.0 <1.3.0"), true);
  assert.equal(satisfies("9.9.9", "garbage range"), false, "unparsable → conservative false");
});

test("reuse-only reconcile links the main package's copy and records it in the marker", async () => {
  const pkg = makePkg({ deps: { "node-pty": "1.2.0-beta.15" }, installed: { "node-pty": "1.2.0-beta.15" } });
  let shared = "";
  try {
    const { r, shared: dir } = await withWebRoot(async (sh) => ({ r: await reconcileBundledExtensions(pkg), shared: sh }));
    shared = dir;
    assert.equal(r.installed, false);
    assert.equal(r.skipped, "reuse-only");
    assert.equal(r.reuse, 1);

    const linked = join(shared, "node_modules", "node-pty");
    assert.equal(lstatSync(linked).isSymbolicLink(), true, "shared root points at the app's own copy");
    assert.equal(realpathSync(linked), realpathSync(join(pkg, "node_modules", "node-pty")));

    const marker = JSON.parse(readFileSync(join(shared, "node_modules", ".bundled-reconcile.json"), "utf8"));
    assert.equal(marker.failed ?? false, false);
    assert.equal(marker.reused, 1);
    assert.equal(marker.count, 0);
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    if (shared) rmSync(shared, { recursive: true, force: true });
  }
});

test("a failed install records the npm tail and is skipped by the cool-down", async () => {
  const pkg = makePkg({ deps: { "definitely-not-installed-pkg": "^1.0.0" } });
  const prevPath = process.env.PATH;
  let shared = "";
  try {
    const result = await withWebRoot(async (sh) => {
      process.env.PATH = ""; // the spawned shell cannot resolve npm → immediate failure
      try {
        const first = await reconcileBundledExtensions(pkg);
        const marker = JSON.parse(readFileSync(join(sh, "node_modules", ".bundled-reconcile.json"), "utf8"));
        const second = await reconcileBundledExtensions(pkg);
        return { first, marker, second, shared: sh };
      } finally {
        process.env.PATH = prevPath;
      }
    });
    shared = result.shared;

    assert.equal(result.first.skipped, "failed");
    assert.equal(result.marker.failed, true);
    assert.equal(typeof result.marker.error, "string");
    assert.ok(result.marker.error.length > 0, "failure keeps the npm output for the UI");
    assert.equal(result.second.skipped, "failed-cooldown");
  } finally {
    process.env.PATH = prevPath;
    rmSync(pkg, { recursive: true, force: true });
    if (shared) rmSync(shared, { recursive: true, force: true });
  }
});

// ── registry picker ─────────────────────────────────────────────────────────────────
// The packaged install pulls ~32 packages; on a CN network every npmjs tarball is a
// slow round trip, so the reconcile probes both registries and takes the faster one.
// Explicit configuration must win without probing (offline/corporate mirrors).
test("the registry picker honors explicit configuration without probing", async () => {
  const { pickRegistry } = _internal;
  const savedMirror = process.env.AITI_NPM_MIRROR;
  const savedConfig = process.env.NPM_CONFIG_REGISTRY;
  const savedLower = process.env.npm_config_registry;
  delete process.env.NPM_CONFIG_REGISTRY;
  delete process.env.npm_config_registry;
  const probed = [];
  const fetchImpl = async (url) => { probed.push(url); return { ok: true, text: async () => "" }; };
  try {
    process.env.AITI_NPM_MIRROR = "https://mirror.example.test";
    assert.deepEqual(await pickRegistry({ fetchImpl }), { registry: "https://mirror.example.test/", source: "env" });
    assert.equal(probed.length, 0, "an explicit mirror is not probed");

    delete process.env.AITI_NPM_MIRROR;
    process.env.NPM_CONFIG_REGISTRY = "https://npm.corp.test/repo";
    assert.deepEqual(await pickRegistry({ fetchImpl }), { registry: "https://npm.corp.test/repo/", source: "user-config" });
    assert.equal(probed.length, 0, "npm's own registry setting is not probed");
  } finally {
    if (savedMirror === undefined) delete process.env.AITI_NPM_MIRROR; else process.env.AITI_NPM_MIRROR = savedMirror;
    if (savedConfig === undefined) delete process.env.NPM_CONFIG_REGISTRY; else process.env.NPM_CONFIG_REGISTRY = savedConfig;
    if (savedLower !== undefined) process.env.npm_config_registry = savedLower;
  }
});

test("the registry picker takes the faster probe and survives one dead registry", async () => {
  const { pickRegistry } = _internal;
  const savedMirror = process.env.AITI_NPM_MIRROR;
  const savedConfig = process.env.NPM_CONFIG_REGISTRY;
  const savedLower = process.env.npm_config_registry;
  delete process.env.AITI_NPM_MIRROR;
  delete process.env.NPM_CONFIG_REGISTRY;
  delete process.env.npm_config_registry;
  try {
    const slow = (delays) => async (url) => {
      const key = url.includes("npmjs.org") ? "npmjs" : "mirror";
      const delay = delays[key];
      if (delay === null) throw new Error("unreachable");
      await new Promise((r) => setTimeout(r, delay));
      return { ok: true, text: async () => "" };
    };
    // CN-ish: npmjs slow, mirror fast → the mirror wins.
    assert.equal((await pickRegistry({ fetchImpl: slow({ npmjs: 60, mirror: 1 }) })).source, "probe:mirror");
    // Elsewhere: npmjs fast → npmjs stays.
    assert.equal((await pickRegistry({ fetchImpl: slow({ npmjs: 1, mirror: 60 }) })).source, "probe:npmjs");
    // npmjs unreachable (blocked network) → mirror.
    assert.deepEqual(
      await pickRegistry({ fetchImpl: slow({ npmjs: null, mirror: 1 }) }),
      { registry: "https://registry.npmmirror.com/", source: "probe:mirror" },
    );
    // Both unreachable → npmjs (npm's own default, the most likely to recover).
    assert.deepEqual(
      await pickRegistry({ fetchImpl: slow({ npmjs: null, mirror: null }) }),
      { registry: "https://registry.npmjs.org/", source: "probe:fallback" },
    );
  } finally {
    if (savedMirror === undefined) delete process.env.AITI_NPM_MIRROR; else process.env.AITI_NPM_MIRROR = savedMirror;
    if (savedConfig === undefined) delete process.env.NPM_CONFIG_REGISTRY; else process.env.NPM_CONFIG_REGISTRY = savedConfig;
    if (savedLower !== undefined) process.env.npm_config_registry = savedLower;
  }
});

// ── install manager ────────────────────────────────────────────────────────────────
// npm is the historical installer; a bun-only host has no npm at all, so bun
// installs from the same manifest instead.
test("install manager: npm when present, bun on a bun-only host", () => {
  const { resolveInstallManager } = _internal;
  const root = mkdtempSync(join(tmpdir(), "ber-manager-"));
  try {
    const exe = (name) => (process.platform === "win32" ? `${name}.${name === "npm" ? "cmd" : "exe"}` : name);
    const npmDir = join(root, "npm-bin");
    const bunDir = join(root, "bun-bin");
    mkdirSync(npmDir);
    mkdirSync(bunDir);
    writeFileSync(join(npmDir, exe("npm")), "");
    writeFileSync(join(bunDir, exe("bun")), "");
    const home = join(root, "home");

    // npm exists → the historical command, even when the process runs on bun.
    assert.deepEqual(resolveInstallManager({ env: { PATH: npmDir, HOME: home }, isBun: true }), { manager: "npm", command: "npm" });
    // No npm, bun on PATH → bun.
    assert.deepEqual(resolveInstallManager({ env: { PATH: bunDir, HOME: home }, isBun: false }), { manager: "bun", command: `"${join(bunDir, exe("bun"))}"` });
    // Empty PATH keeps the historical npm path (the failure message is unchanged).
    assert.deepEqual(resolveInstallManager({ env: { PATH: "" }, isBun: true }), { manager: "npm", command: "npm" });
    // Narrow service PATH without bun but the running binary is bun → use it.
    assert.deepEqual(
      resolveInstallManager({ env: { PATH: join(root, "empty"), HOME: home }, isBun: true, execPath: join(root, "bun-runtime") }),
      { manager: "bun", command: `"${join(root, "bun-runtime")}"` },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reconcile installs through bun when npm is absent", { skip: process.platform === "win32" }, async () => {
  const pkg = makePkg({ deps: { "definitely-not-installed-pkg": "^1.0.0" } });
  const binDir = mkdtempSync(join(tmpdir(), "ber-bun-bin-"));
  const bunPath = join(binDir, "bun");
  writeFileSync(bunPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const prevPath = process.env.PATH;
  let shared = "";
  try {
    const result = await withWebRoot(async (sh) => {
      process.env.PATH = binDir; // only our fake bun: no npm anywhere
      try {
        const r = await reconcileBundledExtensions(pkg);
        const marker = JSON.parse(readFileSync(join(sh, "node_modules", ".bundled-reconcile.json"), "utf8"));
        return { r, marker, shared: sh };
      } finally {
        process.env.PATH = prevPath;
      }
    });
    shared = result.shared;
    assert.equal(result.r.installed, true);
    assert.equal(result.marker.installer, "bun", "the marker records which package manager installed");
  } finally {
    process.env.PATH = prevPath;
    rmSync(pkg, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
    if (shared) rmSync(shared, { recursive: true, force: true });
  }
});
