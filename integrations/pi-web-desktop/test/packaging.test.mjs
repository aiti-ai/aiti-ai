// Packaging smoke tests: the Linux artifact matrix, checksums and the merged
// desktop.json update manifest. A fake shell binary keeps this fast and free of
// a cargo build; real formats still run through dpkg-deb/tar/zip when present.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCHER = join(HERE, "..");
const SCRIPT = join(LAUNCHER, "packaging", "build-desktop.mjs");
const onWindows = process.platform === "win32";
const onLinux = process.platform === "linux";

function hasCommand(name) {
  return spawnSync("sh", ["-c", `command -v ${JSON.stringify(name)}`], { stdio: "ignore" }).status === 0;
}

function hostDebArch() {
  const dpkg = spawnSync("dpkg", ["--print-architecture"], { encoding: "utf8" });
  if (dpkg.status === 0 && dpkg.stdout.trim()) return dpkg.stdout.trim();
  const machine = spawnSync("uname", ["-m"], { encoding: "utf8" }).stdout.trim();
  return { x86_64: "amd64", aarch64: "arm64" }[machine] ?? machine;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function fakeShell(dir) {
  const path = join(dir, "aiti-desktop-widget");
  writeFileSync(path, '#!/bin/sh\n[ "$1" = "--version" ] && echo "aiti-desktop-widget 9.9.9"\nexit 0\n');
  chmodSync(path, 0o755);
  return path;
}

function run(dir, args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: LAUNCHER,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("--list reports the host formats and exits 0", { skip: !onLinux }, () => {
  const result = run(null, ["--list"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /deb/);
  assert.match(result.stdout, /appimage/);
});

test("deb/tar.gz/zip plus checksums and desktop.json", { skip: !onLinux }, (t) => {
  const dir = workspace(t);
  const shell = fakeShell(dir);
  const out = join(dir, "out");
  const formats = ["tar.gz", "zip"];
  if (hasCommand("dpkg-deb")) formats.push("deb");
  const result = run(dir, [
    "--formats", formats.join(","),
    "--out", out,
    "--shell-bin", shell,
    "--version", "1.2.3",
    "--manifest",
    "--manifest-base-url", "https://example.test/dl",
  ]);
  assert.equal(result.status, 0, result.stderr);

  const arch = { amd64: "x64", arm64: "arm64" }[hostDebArch()] ?? hostDebArch();
  const expected = [
    `pi-web-desktop_1.2.3_${arch}.tar.gz`,
    `pi-web-desktop_1.2.3_${arch}.zip`,
    ...(formats.includes("deb") ? [`pi-web-desktop_1.2.3_${hostDebArch()}.deb`] : []),
  ];
  for (const file of expected) assert.ok(existsSync(join(out, file)), `${file} missing`);

  // checksums.txt is sha256sum-compatible and covers every artifact.
  const checksums = readFileSync(join(out, "checksums.txt"), "utf8").trim().split("\n");
  assert.equal(checksums.length, expected.length);
  for (const line of checksums) {
    const [hash, name] = line.split(/\s+/);
    assert.equal(hash, sha256(join(out, name)), name);
  }

  // desktop.json is the manifest the pi-web host consumes.
  const manifest = JSON.parse(readFileSync(join(out, "desktop.json"), "utf8"));
  const stable = manifest.channels.stable;
  assert.equal(stable.launcher, "1.2.3");
  assert.equal(stable.shell, "9.9.9");
  assert.match(stable.minPiWeb, /^\d+\.\d+\.\d+/);
  assert.equal(stable.assets[`linux-${arch}-tar.gz`].sha256, sha256(join(out, expected[0])));
  assert.match(stable.assets[`linux-${arch}-tar.gz`].url, /^https:\/\/example\.test\/dl\//);
  if (formats.includes("deb")) {
    const deb = `pi-web-desktop_1.2.3_${hostDebArch()}.deb`;
    assert.equal(stable.assets[`linux-${arch}-deb`].sha256, sha256(join(out, deb)));
    const control = spawnSync("dpkg-deb", ["-f", join(out, deb), "Package", "Version", "Architecture", "Recommends"], { encoding: "utf8" });
    assert.equal(control.status, 0, control.stderr);
    assert.match(control.stdout, /Package: pi-web-desktop/);
    assert.match(control.stdout, /Version: 1\.2\.3/);
    assert.match(control.stdout, /Recommends: nodejs/);
    const listing = spawnSync("dpkg-deb", ["-c", join(out, deb)], { encoding: "utf8" });
    assert.match(listing.stdout, /usr\/lib\/pi-web-desktop\/bin\/pi-web-desktop\.mjs/);
    assert.match(listing.stdout, /usr\/lib\/pi-web-desktop\/aiti-desktop-widget/);
    assert.match(listing.stdout, /usr\/share\/applications\/pi-web-desktop\.desktop/);
    assert.match(listing.stdout, /usr\/lib\/pi-web-desktop\/install\.json/);
    const extracted = join(dir, "deb-extract");
    assert.equal(spawnSync("dpkg-deb", ["-x", join(out, deb), extracted]).status, 0);
    assert.equal(JSON.parse(readFileSync(join(extracted, "usr/lib/pi-web-desktop/install.json"), "utf8")).form, "deb");
  }

  // The archives carry the installed layout.
  const tar = spawnSync("tar", ["tzf", join(out, expected[0])], { encoding: "utf8" });
  assert.match(tar.stdout, /usr\/lib\/pi-web-desktop\/app\.json/);
  const tarMarker = spawnSync("tar", ["-xzOf", join(out, expected[0]), "usr/lib/pi-web-desktop/install.json"], { encoding: "utf8" });
  assert.equal(JSON.parse(tarMarker.stdout).form, "archive");
  if (hasCommand("unzip")) {
    const zip = spawnSync("unzip", ["-l", join(out, expected[1])], { encoding: "utf8" });
    assert.match(zip.stdout, /usr\/lib\/pi-web-desktop\/app\.json/);
  }
});

test("manifest merge keeps other channels and assets", { skip: !onLinux }, (t) => {
  const dir = workspace(t);
  const out = join(dir, "out");
  const shell = fakeShell(dir);
  const first = run(dir, ["--formats", "tar.gz", "--out", out, "--shell-bin", shell, "--version", "1.0.0", "--manifest", "--channel", "next"]);
  assert.equal(first.status, 0, first.stderr);
  const second = run(dir, ["--formats", "tar.gz", "--out", out, "--shell-bin", shell, "--version", "1.0.1", "--manifest", "--channel", "stable"]);
  assert.equal(second.status, 0, second.stderr);
  const manifest = JSON.parse(readFileSync(join(out, "desktop.json"), "utf8"));
  assert.equal(manifest.channels.next.launcher, "1.0.0");
  assert.equal(manifest.channels.stable.launcher, "1.0.1");
  assert.ok(manifest.channels.next.assets["linux-x64-tar.gz"] || manifest.channels.next.assets["linux-arm64-tar.gz"]);
});

test("rpm builds when rpmbuild exists, otherwise skips without failing", { skip: !onLinux }, (t) => {
  const dir = workspace(t);
  const shell = fakeShell(dir);
  const out = join(dir, "out");
  const result = run(dir, ["--formats", "rpm", "--out", out, "--shell-bin", shell, "--version", "1.2.3"]);
  assert.equal(result.status, 0, result.stderr);
  if (hasCommand("rpmbuild")) {
    assert.match(result.stdout, /✓ rpm/);
    assert.ok(existsSync(join(out, `pi-web-desktop-1.2.3-1.${hostDebArch() === "amd64" ? "x86_64" : hostDebArch()}.rpm`)));
  } else {
    assert.match(result.stdout, /skipped/);
  }
});

test("--strict turns an unavailable format into a failure", { skip: !onLinux || hasCommand("appimagetool") }, (t) => {
  const dir = workspace(t);
  const shell = fakeShell(dir);
  const result = run(dir, ["--formats", "appimage", "--out", join(dir, "out"), "--shell-bin", shell, "--strict"], { APPIMAGETOOL: "" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not available/);
});

test("Windows NSIS installer is assembled from the thin payload", { skip: onWindows || !hasCommand("makensis") }, (t) => {
  const dir = workspace(t);
  const shell = fakeShell(dir);
  const out = join(dir, "out");
  const result = run(dir, ["--platform", "win32", "--formats", "nsis", "--out", out, "--shell-bin", shell, "--version", "1.2.3", "--manifest"]);
  assert.equal(result.status, 0, result.stderr);
  const file = join(out, "pi-web-desktop-1.2.3-x64-setup.exe");
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file).subarray(0, 2).toString(), "MZ");
  const manifest = JSON.parse(readFileSync(join(out, "desktop.json"), "utf8"));
  assert.ok(manifest.channels.stable.assets["win32-x64-nsis"]);
  const marker = JSON.parse(readFileSync(join(out, "staging-windows", "pi-web-desktop", "install.json"), "utf8"));
  assert.equal(marker.form, "nsis");
});

test("macOS bundle is laid out; dmg is skipped off macOS", { skip: onWindows }, (t) => {
  const dir = workspace(t);
  const shell = fakeShell(dir);
  const out = join(dir, "out");
  const result = run(dir, ["--platform", "darwin", "--formats", "dmg", "--out", out, "--shell-bin", shell, "--version", "1.2.3"]);
  assert.equal(result.status, 0, result.stderr);
  const app = join(out, "staging-macos", "pi-web-desktop.app", "Contents");
  assert.ok(existsSync(join(app, "MacOS", "aiti-desktop-widget")));
  assert.ok(existsSync(join(app, "Resources", "app.json")));
  assert.equal(JSON.parse(readFileSync(join(app, "Resources", "install.json"), "utf8")).form, "dmg");
  const plist = readFileSync(join(app, "Info.plist"), "utf8");
  assert.match(plist, /ai\.aiti\.pi-web-desktop/);
  assert.match(plist, /1\.2\.3/);
  if (process.platform !== "darwin") assert.match(result.stdout, /skipped/);
});

test("npm pack needs no shell binary", { skip: onWindows }, (t) => {
  const dir = workspace(t);
  const out = join(dir, "out");
  const result = run(dir, ["--formats", "npm", "--out", out, "--shell-bin", join(dir, "missing")]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readdirSync(out).filter((name) => name.endsWith(".tgz")).length, 1);
});
