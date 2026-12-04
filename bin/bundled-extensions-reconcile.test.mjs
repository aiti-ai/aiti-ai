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
