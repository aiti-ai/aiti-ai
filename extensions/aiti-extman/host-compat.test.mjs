/**
 * aiti-extman host-version requirement — preflight + drift tests.
 *
 * The matcher is a byte-identical copy of `extensions/_shared/host-compat.mjs`
 * (canonical): the deployed/npm extension layout has no extensions/_shared, so the
 * copy travels with the extension. The first test fails as soon as the two drift.
 *
 * Run: node scripts/test-web-ext.mjs --only aiti-extman
 *      (or node --test extensions/aiti-extman/host-compat.test.mjs)
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

const here = dirname(fileURLToPath(import.meta.url));
const canonical = join(here, "..", "_shared", "host-compat.mjs");
const copy = join(here, "host-compat.mjs");

test("host-compat copy is byte-identical to the canonical shared module", () => {
  assert.equal(readFileSync(copy, "utf8"), readFileSync(canonical, "utf8"),
    "extensions/aiti-extman/host-compat.mjs drifted from extensions/_shared/host-compat.mjs — re-copy it");
});

const jiti = createJiti(import.meta.url);
const installer = await jiti.import("./installer.ts");

function makeExtension(dir, { id, version, host }) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.ts"), `export default {\n  id: ${JSON.stringify(id)},\n  name: ${JSON.stringify(id)},\n};\n`);
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: `test-${id}`,
    version,
    piWeb: { protocol: "1.0", ...(host ? { host } : {}) },
  }, null, 2));
}

test("preflightHostCompat: state matrix and override", () => {
  const root = mkdtempSync(join(tmpdir(), "extman-host-preflight-"));
  try {
    const dir = join(root, "ext");
    makeExtension(dir, { id: "demo", version: "1.0.0", host: ">=0.22.0" });

    assert.equal(installer.preflightHostCompat(dir, "demo", { hostVersion: "0.22.1-aiti.1" }).state, "ok");
    assert.equal(installer.preflightHostCompat(dir, "demo", { hostVersion: null }).state, "unknown");
    assert.equal(installer.preflightHostCompat(dir, "demo", {}).state, "unknown");

    const err = (() => {
      try {
        installer.preflightHostCompat(dir, "demo", { hostVersion: "0.21.9" });
        return null;
      } catch (e) {
        return e;
      }
    })();
    assert.ok(err, "host_too_old must throw");
    assert.equal(err.code, "host_incompatible");
    assert.equal(err.id, "demo");
    assert.equal(err.check.state, "host_too_old");
    assert.equal(err.check.effectiveMin, "0.22.0");
    assert.equal(err.check.current, "0.21.9");

    const overridden = installer.preflightHostCompat(dir, "demo", { hostVersion: "0.21.9", allowIncompatibleHost: true });
    assert.equal(overridden.state, "host_too_old");

    const upper = join(root, "upper");
    makeExtension(upper, { id: "upper", version: "1.0.0", host: "<0.24.0" });
    assert.throws(() => installer.preflightHostCompat(upper, "upper", { hostVersion: "0.24.1" }), /不支持当前 pi-web/);

    const invalid = join(root, "invalid");
    makeExtension(invalid, { id: "invalid", version: "1.0.0", host: "garbage" });
    assert.equal(installer.preflightHostCompat(invalid, "invalid", { hostVersion: "0.22.0" }).state, "invalid");

    const missing = join(root, "legacy");
    makeExtension(missing, { id: "legacy", version: "1.0.0" });
    assert.equal(installer.preflightHostCompat(missing, "legacy", { hostVersion: "0.22.0" }).state, "missing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installExtension: refusal leaves the installed version untouched; override records the decision", async () => {
  const root = mkdtempSync(join(tmpdir(), "extman-host-install-"));
  const prevExtensionsDir = process.env.PI_WEB_EXTENSIONS_DIR;
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevDataDir = process.env.PI_WEB_DATA_DIR;
  try {
    process.env.PI_WEB_EXTENSIONS_DIR = join(root, "extensions");
    // Sandbox every home-derived path: no test may touch the real pi runtime tree.
    process.env.HOME = join(root, "home");
    process.env.USERPROFILE = join(root, "home");
    process.env.PI_WEB_DATA_DIR = join(root, "web");

    const v1 = join(root, "src-v1");
    makeExtension(v1, { id: "demo-ext", version: "1.0.0", host: ">=0.20.0" });
    const first = await installer.installExtension(v1, undefined, undefined, { hostVersion: "0.22.1-aiti.1" });
    assert.equal(first.id, "demo-ext");
    assert.equal(first.hostCompat.state, "ok");
    assert.equal(existsSync(join(first.dir, "package.json")), true);

    const v2 = join(root, "src-v2");
    makeExtension(v2, { id: "demo-ext", version: "2.0.0", host: ">=99.0.0" });
    await assert.rejects(
      () => installer.installExtension(v2, undefined, undefined, { hostVersion: "0.22.1-aiti.1" }),
      (e) => e.code === "host_incompatible" && e.check.state === "host_too_old",
    );
    // The old version is still installed (refusal happened before rmSync).
    const kept = JSON.parse(readFileSync(join(first.dir, "package.json"), "utf8"));
    assert.equal(kept.version, "1.0.0");

    const overridden = await installer.installExtension(v2, undefined, undefined, {
      hostVersion: "0.22.1-aiti.1",
      allowIncompatibleHost: true,
    });
    assert.equal(overridden.replaced, true);
    assert.equal(overridden.hostCompatOverride, true);
    assert.equal(overridden.hostCompat.state, "host_too_old");
    const installed = JSON.parse(readFileSync(join(first.dir, "package.json"), "utf8"));
    assert.equal(installed.version, "2.0.0");
    const meta = installer.readInstallMeta(first.dir);
    assert.equal(meta.hostCompatOverride, true);
  } finally {
    if (prevExtensionsDir === undefined) delete process.env.PI_WEB_EXTENSIONS_DIR; else process.env.PI_WEB_EXTENSIONS_DIR = prevExtensionsDir;
    if (prevDataDir === undefined) delete process.env.PI_WEB_DATA_DIR; else process.env.PI_WEB_DATA_DIR = prevDataDir;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    rmSync(root, { recursive: true, force: true });
  }
});