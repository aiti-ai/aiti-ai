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
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

function withWebRoot(fn) {
  const shared = mkdtempSync(join(tmpdir(), "ber-shared-"));
  const prev = process.env.PI_WEB_EXTENSIONS_ROOT;
  const prevDev = process.env.PI_WEB_DEV_DIST;
  process.env.PI_WEB_EXTENSIONS_ROOT = join(shared, "extensions");
  delete process.env.PI_WEB_DEV_DIST;
  try {
    return fn(shared);
  } finally {
    if (prev === undefined) delete process.env.PI_WEB_EXTENSIONS_ROOT;
    else process.env.PI_WEB_EXTENSIONS_ROOT = prev;
    if (prevDev === undefined) delete process.env.PI_WEB_DEV_DIST;
    else process.env.PI_WEB_DEV_DIST = prevDev;
  }
}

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
    const { r, shared: dir } = await withWebRoot((sh) => reconcileBundledExtensions(pkg).then((rr) => ({ r: rr, shared: sh })));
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
