/**
 * browser-manager tests — browser version parsing, executable inspection,
 * directory scanning, compatibility prompts and filesystem browsing.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  browseBrowserFs,
  browserMajorVersion,
  inspectBrowserPath,
  parseBrowserVersion,
  systemChromiumCompatibility,
  MIN_SYSTEM_CHROMIUM_MAJOR,
} from "./browser-manager.ts";

function tmpDir() {
  return mkdtempSync(join(tmpdir(), "ui-env-browser-manager-"));
}

function fakeBrowser(dir, name, versionLine) {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\necho '${versionLine}'\n`);
  chmodSync(file, 0o755);
  return file;
}

test("version parsing and minimum Chromium compatibility prompt", () => {
  assert.equal(parseBrowserVersion("Microsoft Edge 159.0.4402.55"), "159.0.4402.55");
  assert.equal(parseBrowserVersion("Mozilla Firefox 162.0"), "162.0");
  assert.equal(parseBrowserVersion("no digits here"), null);
  assert.equal(browserMajorVersion("159.0.1.2"), 159);
  assert.equal(browserMajorVersion(null), null);
  const old = systemChromiumCompatibility("99.0.1.2");
  assert.equal(old.compatible, false);
  assert.equal(old.code, "version_too_old");
  assert.equal(old.requiredVersion, `>= ${MIN_SYSTEM_CHROMIUM_MAJOR}`);
  assert.match(old.message, /upgrade/i);
  assert.equal(systemChromiumCompatibility("159.0.1.2").compatible, true);
  assert.equal(systemChromiumCompatibility(null).code, "version_unknown");
});

test("inspectBrowserPath detects family + version and flags incompatible versions", async () => {
  const dir = tmpDir();
  try {
    const oldEdge = fakeBrowser(dir, "msedge", "Microsoft Edge 99.0.1.2");
    const info = await inspectBrowserPath(oldEdge);
    assert.equal(info.ok, true);
    assert.equal(info.kind, "file");
    assert.equal(info.candidates.length, 1);
    assert.equal(info.candidates[0].label, "Microsoft Edge");
    assert.equal(info.candidates[0].family, "chromium");
    assert.equal(info.candidates[0].version, "99.0.1.2");
    assert.equal(info.candidates[0].compatibility.compatible, false);
    assert.equal(info.candidates[0].compatibility.code, "version_too_old");

    const firefox = fakeBrowser(dir, "firefox", "Mozilla Firefox 162.0");
    const ffInfo = await inspectBrowserPath(firefox);
    assert.equal(ffInfo.candidates[0].family, "firefox");
    assert.equal(ffInfo.candidates[0].version, "162.0");
    assert.equal(ffInfo.candidates[0].compatibility.code, "firefox_patched_required");
    assert.equal(ffInfo.candidates[0].compatibility.compatible, false);

    const missing = await inspectBrowserPath(join(dir, "nope"));
    assert.equal(missing.ok, false);
    assert.equal(missing.kind, "missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectBrowserPath scans directories and browseBrowserFs lists folders + executables", async () => {
  const dir = tmpDir();
  try {
    const sub = join(dir, "appdir");
    mkdirSync(sub);
    const chrome = fakeBrowser(sub, "chrome", "Google Chrome 159.0.8154.58");
    const edge = fakeBrowser(sub, "microsoft-edge", "Microsoft Edge 159.0.4402.55");
    writeFileSync(join(sub, "README.txt"), "not executable");
    const browsed = browseBrowserFs(sub);
    assert.equal(browsed.ok, true);
    assert.equal(browsed.path, sub);
    assert.equal(browsed.files.length, 2);
    assert.ok(browsed.files.every((f) => f.browserLike === true));
    assert.ok(browsed.files.some((f) => f.name === "microsoft-edge"));
    assert.ok(browsed.files.some((f) => f.name === "chrome"));

    const scan = await inspectBrowserPath(sub);
    assert.equal(scan.ok, true);
    assert.equal(scan.kind, "dir");
    assert.equal(scan.candidates.length, 2);
    assert.ok(scan.candidates.some((c) => c.path === edge && c.label === "Microsoft Edge"));
    assert.ok(scan.candidates.some((c) => c.path === chrome && c.label === "Google Chrome"));
    assert.equal(scan.candidates[0].family, "chromium");
    assert.equal(scan.candidates[0].compatibility.compatible, true);

    const empty = join(dir, "empty");
    mkdirSync(empty);
    const none = await inspectBrowserPath(empty);
    assert.equal(none.ok, false);
    assert.match(none.error, /No recognized browser/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
