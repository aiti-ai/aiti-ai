/**
 * late-bundled-reconcile tests — the registry's self-heal for a dependency install
 * that finished AFTER the boot scan.
 *
 * The scenario this guards: a clean npm install on a first run has none of the
 * bundled extensions' runtime deps; the fire-and-forget reconcile installs them
 * while the server is already up, and without this hook every affected extension
 * (session-manager, aiti-extman, …) stays skipped until a restart.
 *
 * The reload itself needs the full registry (extensions on disk, jiti, core API),
 * so the method is driven here through its decision inputs: minimal instances that
 * carry the marker snapshot, with reload() stubbed to record calls.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const registryModule = await import(new URL("./registry.ts", import.meta.url).pathname);

/** A registry whose only real state is what the decision reads. */
function bareRegistry() {
  return Object.create(registryModule.ExtRegistryImpl.prototype);
}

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
