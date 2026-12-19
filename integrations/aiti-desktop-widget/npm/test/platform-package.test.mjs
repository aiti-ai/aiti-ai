import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryFromPackage, platformPackage } from "../index.mjs";

/** A fake require() that resolves package entry points inside a fake
 * node_modules root — no real install needed. */
function fakeRequire(root) {
  return { resolve: (id) => join(root, "node_modules", id) };
}

function installFakePackage(root, { name, exe, withBinary = true }) {
  const dir = join(root, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0-test" }));
  if (withBinary) {
    writeFileSync(join(dir, exe), "fake-shell-binary");
    if (process.platform !== "win32") chmodSync(join(dir, exe), 0o755);
  }
  return dir;
}

test("platformPackage maps the current platform to the scoped package name", () => {
  const info = platformPackage();
  assert.match(info.name, /^@aiti-ai\/aiti-desktop-widget-(linux|win32|darwin)-(x64|arm64)$/);
  assert.equal(info.exe, process.platform === "win32" ? "aiti-desktop-widget.exe" : "aiti-desktop-widget");
});

test("binaryFromPackage resolves the binary inside an installed platform package", () => {
  const root = mkdtempSync(join(tmpdir(), "piwd-platform-pkg-"));
  const exe = process.platform === "win32" ? "aiti-desktop-widget.exe" : "aiti-desktop-widget";
  installFakePackage(root, { name: "@aiti-ai/aiti-desktop-widget-linux-x64", exe });
  const resolved = binaryFromPackage("linux", "x64", fakeRequire(root));
  assert.equal(resolved, join(root, "node_modules", "@aiti-ai/aiti-desktop-widget-linux-x64", exe));
});

test("binaryFromPackage returns null when the package is absent or the binary is missing", () => {
  const empty = mkdtempSync(join(tmpdir(), "piwd-platform-pkg-empty-"));
  assert.equal(binaryFromPackage("linux", "x64", fakeRequire(empty)), null);

  const root = mkdtempSync(join(tmpdir(), "piwd-platform-pkg-nobin-"));
  const exe = process.platform === "win32" ? "aiti-desktop-widget.exe" : "aiti-desktop-widget";
  installFakePackage(root, { name: "@aiti-ai/aiti-desktop-widget-linux-x64", exe, withBinary: false });
  assert.equal(binaryFromPackage("linux", "x64", fakeRequire(root)), null);
});

test("binaryFromPackage honours win32 exe naming on that platform mapping", () => {
  const root = mkdtempSync(join(tmpdir(), "piwd-platform-pkg-win-"));
  installFakePackage(root, { name: "@aiti-ai/aiti-desktop-widget-win32-x64", exe: "aiti-desktop-widget.exe" });
  // The lookup is by the (platform, arch) pair, not by the process we run in:
  // resolving win32-x64 on linux still expects aiti-desktop-widget.exe inside
  // the package — and our fake root lays the file out under exactly that name.
  const resolved = binaryFromPackage("win32", "x64", fakeRequire(root));
  assert.equal(resolved, join(root, "node_modules", "@aiti-ai/aiti-desktop-widget-win32-x64", "aiti-desktop-widget.exe"));
});
