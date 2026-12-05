/**
 * bundled-reconcile tests — the host-side reader that surfaces a failed bundled
 * dependency install in the extension error indicator.
 *
 * No server involved: the marker path/root resolution and the synthetic failure
 * entry are pure fs + env functions.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modulePath = new URL("./bundled-reconcile.ts", import.meta.url).pathname;
const { readBundledReconcileStatus, bundledReconcileFailure, bundledReconcileRoot, bundledReconcileMarkerPath } =
  await import(modulePath);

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

test("root resolution honors the docker layout env (PI_WEB_EXTENSIONS_DIR)", () => {
  const prevRoot = process.env.PI_WEB_EXTENSIONS_ROOT;
  const prevDir = process.env.PI_WEB_EXTENSIONS_DIR;
  delete process.env.PI_WEB_EXTENSIONS_ROOT;
  process.env.PI_WEB_EXTENSIONS_DIR = "/opt/aiti/extensions";
  try {
    assert.equal(bundledReconcileRoot(), "/opt/aiti");
    assert.equal(bundledReconcileMarkerPath(), "/opt/aiti/node_modules/.bundled-reconcile.json");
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
