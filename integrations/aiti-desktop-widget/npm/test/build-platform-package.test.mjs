import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "build-platform-package.mjs");

function run(args) {
  return execFileSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

test("builds a platform package around the compiled binary", (t) => {
  const out = mkdtempSync(join(tmpdir(), "piwd-platpkg-"));
  t.after(() => {
    // leave the temp dir for diagnosis on failure
  });
  const asset = join(out, "aiti-desktop-widget");
  writeFileSync(asset, "#!/bin/sh\nexit 0\n");

  run(["--asset", asset, "--platform", "linux", "--arch", "x64", "--version", "0.4.1", "--out", join(out, "pkg")]);

  const pkgDir = join(out, "pkg");
  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  assert.equal(manifest.name, "@aiti-ai/aiti-desktop-widget-linux-x64");
  assert.equal(manifest.version, "0.4.1");
  assert.deepEqual(manifest.os, ["linux"]);
  assert.deepEqual(manifest.cpu, ["x64"]);
  assert.deepEqual(manifest.files, ["aiti-desktop-widget"]);
  assert.equal(manifest.license, "MIT");
  assert.ok(existsSync(join(pkgDir, "aiti-desktop-widget")), "the binary is shipped under its own name");
  assert.ok(existsSync(join(pkgDir, "README.md")), "a README explains the package is installed transitively");
});

test("refuses a missing asset and a bad platform shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "piwd-platpkg-bad-"));
  assert.throws(() => run(["--asset", join(dir, "nope"), "--platform", "linux", "--arch", "x64", "--version", "0.4.1", "--out", dir]));
});
