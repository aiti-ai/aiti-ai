/**
 * bundled-reconcile tests — the host-side reader that surfaces a failed bundled
 * dependency install in the extension error indicator.
 *
 * No server involved: the marker path/root resolution and the synthetic failure
 * entry are pure fs + env functions.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const modulePath = new URL("./bundled-reconcile.ts", import.meta.url).pathname;
const {
  readBundledReconcileStatus,
  readBundledReconcileProgress,
  progressMarkerStale,
  MAX_RECONCILE_RUN_MS,
  bundledReconcileFailure,
  bundledReconcileRoot,
  bundledReconcileMarkerPath,
  resolveBundledReconcileTarget,
} = await import(modulePath);

function makeRoot(marker) {
  const root = mkdtempSync(join(tmpdir(), "brc-"));
  mkdirSync(join(root, "node_modules"), { recursive: true });
  if (marker !== undefined) {
    writeFileSync(join(root, "node_modules", ".bundled-reconcile.json"), JSON.stringify(marker));
  }
  return root;
}

test("a successful marker reports no failure", () => {
  const root = makeRoot({ fingerprint: "abc", at: "2026-11-30T00:00:00.000Z", count: 3, reused: 4, pkg: "0.19.0" });
  try {
    const status = readBundledReconcileStatus(root);
    assert.equal(status.failed, false);
    assert.equal(status.count, 3);
    assert.equal(status.reused, 4);
    assert.equal(bundledReconcileFailure(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed marker becomes an actionable error entry (npm tail + fix + retry)", () => {
  const root = makeRoot({
    fingerprint: "abc",
    failed: true,
    at: "2026-11-30T00:00:00.000Z",
    error: "gyp ERR! stack Error: not found: make",
  });
  try {
    const entry = bundledReconcileFailure(root);
    assert.ok(entry, "failure entry produced");
    assert.equal(entry.id, "pi-web:bundled-reconcile");
    assert.match(entry.error, /not found: make/, "keeps the npm output for diagnosis");
    assert.match(entry.error, /build tools/i, "names the fix");
    assert.match(entry.error, /POST \/api\/extensions\/reconcile-deps/, "names the retry entry");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A mirror that has not caught up with npmjs answers ETARGET for a version npmjs
// serves; sending that user to install Visual Studio Build Tools is the wrong fix.
test("a registry failure asks for a registry fix, not build tools", () => {
  const root = makeRoot({
    fingerprint: "abc",
    failed: true,
    at: "2026-12-08T00:34:36.296Z",
    registry: "https://registry.npmmirror.com/",
    error: [
      "npm error code ETARGET",
      "npm error notarget No matching version found for @radix-ui/react-use-effect-event@0.0.7.",
    ].join("\n"),
  });
  try {
    const entry = bundledReconcileFailure(root);
    assert.ok(entry, "failure entry produced");
    assert.match(entry.error, /could not resolve the packages from https:\/\/registry\.npmmirror\.com\//, "names the registry that failed");
    assert.match(entry.error, /AITI_NPM_MIRROR/, "names the override");
    assert.doesNotMatch(entry.error, /build tools/i, "no build-tools detour");
    assert.match(entry.error, /POST \/api\/extensions\/reconcile-deps/, "names the retry entry");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unrecognized failure names both causes and keeps the tail", () => {
  const root = makeRoot({ fingerprint: "abc", failed: true, error: "npm error code 1\nnpm error something odd" });
  try {
    const entry = bundledReconcileFailure(root);
    assert.match(entry.error, /build tools/i);
    assert.match(entry.error, /registry/i);
    assert.match(entry.error, /something odd/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("root resolution honors the docker layout env (PI_WEB_EXTENSIONS_DIR)", () => {
  const prevRoot = process.env.PI_WEB_EXTENSIONS_ROOT;
  const prevDir = process.env.PI_WEB_EXTENSIONS_DIR;
  delete process.env.PI_WEB_EXTENSIONS_ROOT;
  process.env.PI_WEB_EXTENSIONS_DIR = "/opt/aiti/extensions";
  try {
    // A POSIX docker path resolves against the current drive on Windows; the
    // override is honoured either way.
    const expectedRoot = dirname(resolve("/opt/aiti/extensions"));
    assert.equal(bundledReconcileRoot(), expectedRoot);
    assert.equal(bundledReconcileMarkerPath(), join(expectedRoot, "node_modules", ".bundled-reconcile.json"));
  } finally {
    if (prevRoot === undefined) delete process.env.PI_WEB_EXTENSIONS_ROOT; else process.env.PI_WEB_EXTENSIONS_ROOT = prevRoot;
    if (prevDir === undefined) delete process.env.PI_WEB_EXTENSIONS_DIR; else process.env.PI_WEB_EXTENSIONS_DIR = prevDir;
  }
});

test("missing marker is not a failure", () => {
  const root = makeRoot(undefined);
  try {
    assert.equal(readBundledReconcileStatus(root), null);
    assert.equal(bundledReconcileFailure(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── progress marker (the boot gate's "still installing" signal) ──

function progressRoot(marker) {
  const root = mkdtempSync(join(tmpdir(), "brc-progress-"));
  mkdirSync(join(root, "node_modules"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".bundled-reconcile-progress.json"), JSON.stringify(marker));
  return root;
}

test("a progress marker from a live writer is the running signal", () => {
  const root = progressRoot({
    state: "running", at: new Date().toISOString(), startedAt: Date.now(),
    pid: process.pid, host: hostname(), packages: ["shared-dep"],
  });
  try {
    assert.equal(readBundledReconcileProgress(root)?.state, "running");
    assert.equal(progressMarkerStale({ startedAt: Date.now(), pid: process.pid, host: hostname() }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A killed server never reaches the reconcile's cleanup. Its marker must not keep
// the boot gate waiting on an install that no longer exists (what happened when an
// isolated e2e instance was taskkill'ed mid-install).
test("a progress marker whose writer died is ignored", () => {
  const child = spawnSync(process.execPath, ["-e", "0"]);
  assert.ok(child.pid > 0, "helper process ran");
  const root = progressRoot({
    state: "running", at: new Date().toISOString(), startedAt: Date.now(),
    pid: child.pid, host: hostname(), packages: ["shared-dep"],
  });
  try {
    assert.equal(readBundledReconcileProgress(root), null, "a dead writer is not running");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a progress marker older than the spawn cap is ignored even with a live pid", () => {
  const startedAt = Date.now() - MAX_RECONCILE_RUN_MS - 1000;
  const root = progressRoot({
    state: "running", at: new Date(startedAt).toISOString(), startedAt,
    pid: process.pid, host: hostname(), packages: ["shared-dep"],
  });
  try {
    assert.equal(readBundledReconcileProgress(root), null, "the npm spawn is capped, so a marker this old is stale");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── reconcile target resolution (route retry entry) ──

function makeReconcileApp(dir, { extensions = true } = {}) {
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "bundled-extensions-reconcile.js"), "module.exports = {};\n");
  if (extensions) mkdirSync(join(dir, "extensions", "ext-a"), { recursive: true });
  return dir;
}

test("reconcile target: a single-root install/source tree is both app and package root", () => {
  const root = mkdtempSync(join(tmpdir(), "brc-target-single-"));
  try {
    const app = makeReconcileApp(root);
    assert.deepEqual(resolveBundledReconcileTarget({ PI_WEB_PKG_DIR: app }, join(root, "elsewhere")), { appDir: app, pkgDir: app });
    // process.cwd() fallback for source/dev servers without PI_WEB_PKG_DIR
    assert.deepEqual(resolveBundledReconcileTarget({}, app), { appDir: app, pkgDir: app });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reconcile target: docker layout keeps app and deployed extensions in sibling roots", () => {
  const base = mkdtempSync(join(tmpdir(), "brc-target-docker-"));
  try {
    const app = makeReconcileApp(join(base, "app"), { extensions: false });
    const ext = join(base, "extensions");
    mkdirSync(ext, { recursive: true });
    // Docker core/full: the server env carries PI_WEB_PKG_DIR=/opt/aiti/app and
    // PI_WEB_EXTENSIONS_DIR=/opt/aiti/extensions (no PI_WEB_EXTENSIONS_ROOT).
    assert.deepEqual(
      resolveBundledReconcileTarget({ PI_WEB_PKG_DIR: app, PI_WEB_EXTENSIONS_DIR: ext }, join(base, "elsewhere")),
      { appDir: app, pkgDir: base },
    );
    // ghcr thin image: declared reconcile root wins the same way.
    assert.deepEqual(
      resolveBundledReconcileTarget({ PI_WEB_EXTENSIONS_ROOT: ext }, app),
      { appDir: app, pkgDir: base },
    );
    // Without an env hint, the app's sibling extensions directory is still found.
    assert.deepEqual(resolveBundledReconcileTarget({ PI_WEB_PKG_DIR: app }, join(base, "elsewhere")), { appDir: app, pkgDir: base });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("reconcile target: an app without bundled extensions never falls back to the home web root", () => {
  const base = mkdtempSync(join(tmpdir(), "brc-target-none-"));
  try {
    const app = makeReconcileApp(join(base, "app"), { extensions: false });
    assert.equal(resolveBundledReconcileTarget({ PI_WEB_PKG_DIR: app }, join(base, "elsewhere")), null);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
