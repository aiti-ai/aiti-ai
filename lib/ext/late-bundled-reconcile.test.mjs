/**
 * late-bundled-reconcile tests — the registry's self-heal for a dependency install
 * that finished AFTER the boot scan.
 *
 * The scenario this guards: a clean npm install on a first run has none of the
 * bundled extensions' runtime deps; the fire-and-forget reconcile installs them
 * while the server is already up, and without this hook every affected extension
 * (session-manager, aiti-extman, …) stays skipped until a restart.
 *
 * Most of the decision is driven through minimal instances that carry only the
 * marker snapshot, with reload() stubbed to record calls. The last test runs a
 * real loadAll, because the snapshot's TIMING is the contract there: the marker
 * must be read before the load loop, not after it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Test isolation: point the jiti fsCache at a throwaway dir (see registry.test.mjs).
process.env.PI_WEB_JITI_CACHE_DIR ??= mkdtempSync(join(tmpdir(), "pi-jiti-cache-late-brc-"));

const registryModule = await import(new URL("./registry.ts", import.meta.url).pathname);

/** A registry whose only real state is what the decision reads. */
function bareRegistry() {
  return Object.create(registryModule.ExtRegistryImpl.prototype);
}

const FAKE_CORE = {
  async listSessions() { return [{ id: "s1" }]; },
  async getRunningSessionIds() { return ["s1"]; },
  async getHomeDir() { return "/home/test"; },
};

function markerRoot(marker) {
  const root = mkdtempSync(join(tmpdir(), "late-brc-"));
  mkdirSync(join(root, "node_modules"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".bundled-reconcile.json"), JSON.stringify(marker));
  return root;
}

const previousRoot = process.env.PI_WEB_EXTENSIONS_ROOT;

/** Point bundledReconcileStatus() at a temp root for the duration of a test. */
function useRoot(root) {
  process.env.PI_WEB_EXTENSIONS_ROOT = join(root, "extensions");
  return () => {
    if (previousRoot === undefined) delete process.env.PI_WEB_EXTENSIONS_ROOT;
    else process.env.PI_WEB_EXTENSIONS_ROOT = previousRoot;
    rmSync(root, { recursive: true, force: true });
  };
}

test("a marker newer than the scan reloads exactly once", async () => {
  const root = markerRoot({ fingerprint: "fp-1", at: "2026-12-06T00:00:00.000Z", count: 75 });
  const restore = useRoot(root);
  try {
    const reg = bareRegistry();
    let reloads = 0;
    reg.reload = async () => { reloads += 1; };
    // The boot scan skipped the bundled tier against an older marker (or none).
    reg.bundledScanMarker = { key: "", skipped: 29 };

    assert.equal(await reg.applyLateBundledReconcile(), true);
    assert.equal(reloads, 1);
    // Same marker afterwards → the reload's own scan recorded it, so no loop.
    reg.bundledScanMarker = { key: "fp-1@2026-12-06T00:00:00.000Z", skipped: 0 };
    assert.equal(await reg.applyLateBundledReconcile(), false);
    assert.equal(reloads, 1);
  } finally {
    restore();
  }
});

test("no reload when the scan skipped nothing, when the run failed, or before any scan", async () => {
  const okRoot = markerRoot({ fingerprint: "fp-2", at: "2026-12-06T01:00:00.000Z", count: 3 });
  const restoreOk = useRoot(okRoot);
  try {
    const cleanScan = bareRegistry();
    let reloads = 0;
    cleanScan.reload = async () => { reloads += 1; };
    cleanScan.bundledScanMarker = { key: "", skipped: 0 };
    assert.equal(await cleanScan.applyLateBundledReconcile(), false);

    const unscanned = bareRegistry();
    unscanned.reload = async () => { reloads += 1; };
    unscanned.bundledScanMarker = null;
    assert.equal(await unscanned.applyLateBundledReconcile(), false);
    assert.equal(reloads, 0);
  } finally {
    restoreOk();
  }

  const failedRoot = markerRoot({ fingerprint: "fp-3", at: "2026-12-06T02:00:00.000Z", failed: true, error: "npm EACCES" });
  const restoreFailed = useRoot(failedRoot);
  try {
    const reg = bareRegistry();
    let reloads = 0;
    reg.reload = async () => { reloads += 1; };
    reg.bundledScanMarker = { key: "", skipped: 12 };
    assert.equal(await reg.applyLateBundledReconcile(), false);
    assert.equal(reloads, 0);
  } finally {
    restoreFailed();
  }
});

test("concurrent requests share one in-flight reload", async () => {
  const root = markerRoot({ fingerprint: "fp-4", at: "2026-12-06T03:00:00.000Z", count: 9 });
  const restore = useRoot(root);
  try {
    const reg = bareRegistry();
    let reloads = 0;
    let release;
    reg.reload = () => {
      reloads += 1;
      return new Promise((resolve) => { release = resolve; });
    };
    reg.bundledScanMarker = { key: "", skipped: 5 };

    const first = reg.applyLateBundledReconcile();
    const second = reg.applyLateBundledReconcile();
    // async methods wrap the returned promise, so identity is not the contract:
    // the shared in-flight reload (one reload call) is.
    await Promise.resolve();
    assert.equal(reloads, 1, "the second caller joins the in-flight reload");
    release();
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.equal(reloads, 1);
  } finally {
    restore();
  }
});

/**
 * The marker is snapshotted at scan START. A reconcile that finishes DURING the
 * load loop (its npm install landing while jiti is still importing extensions —
 * 11 s after boot on 2026-12-10) must still look "newer than the scan", otherwise
 * the guard compares the marker with itself and never reloads: the extensions
 * skipped for the not-yet-installed deps stayed out of the registry until someone
 * hit reload by hand (session manager's sidebar takeover never materialized).
 */
test("a reconcile finishing during the load loop still triggers the late reload", async () => {
  const { ExtRegistryImpl } = registryModule;
  const root = mkdtempSync(join(tmpdir(), "late-brc-live-"));
  // Reconcile layout: <root>/extensions is the bundled root, the marker lives under <root>/node_modules.
  const bundledRoot = join(root, "extensions");
  const markerPath = join(root, "node_modules", ".bundled-reconcile.json");
  mkdirSync(bundledRoot, { recursive: true });
  mkdirSync(join(root, "node_modules"), { recursive: true });
  writeFileSync(markerPath, JSON.stringify({ fingerprint: "fp-old", at: "2026-12-10T00:00:00.000Z", count: 71 }));

  // "a-writer" loads first and rewrites the marker at import time — the install finishing mid-scan.
  const writer = join(bundledRoot, "a-writer");
  mkdirSync(writer, { recursive: true });
  writeFileSync(join(writer, "index.ts"), `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ fingerprint: "fp-new", at: "2026-12-10T00:00:11.000Z", count: 75 }));
export default { id: "a-writer", name: "Writer" };
`);
  // "b-broken" imports a dep the install had not written yet → bundled tier skips it silently.
  const broken = join(bundledRoot, "b-broken");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "index.ts"), `
import "pi-web-test-missing-dep-never-installed";
export default { id: "b-broken", name: "Broken" };
`);

  const userRoot = mkdtempSync(join(tmpdir(), "late-brc-user-"));
  const data = mkdtempSync(join(tmpdir(), "late-brc-data-"));
  const restoreEnv = useRoot(root);
  try {
    const reg = new ExtRegistryImpl({
      core: FAKE_CORE,
      extensionsRootOverride: userRoot,
      extraExtensionsRootsOverride: [],
      devExtensionsRootOverride: null,
      bundledExtensionsRootOverride: bundledRoot,
      dataRootOverride: data,
    });
    await reg.loadAll();

    // The bundled tier recorded the skip, and the skipped id is invisible in status (by design).
    assert.equal(reg.bundledScanMarker.skipped, 1);
    assert.equal(reg.status()["b-broken"], undefined);
    assert.ok(reg.status()["a-writer"]?.loaded);
    // Snapshot = the marker as it was when the scan started, not the one the loop ended with.
    assert.equal(reg.bundledScanMarker.key, "fp-old@2026-12-10T00:00:00.000Z");

    let reloads = 0;
    reg.reload = async () => {
      reloads += 1;
      // What the real reload's loadAll leaves behind: the marker it scanned under.
      reg.bundledScanMarker = { key: "fp-new@2026-12-10T00:00:11.000Z", skipped: 0 };
    };
    assert.equal(await reg.applyLateBundledReconcile(), true, "the install landing mid-scan is a new marker → reload once");
    assert.equal(reloads, 1);
    // The reload's own scan snapshotted the new marker → no loop.
    assert.equal(await reg.applyLateBundledReconcile(), false);
    assert.equal(reloads, 1);
  } finally {
    restoreEnv();
    rmSync(userRoot, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});
