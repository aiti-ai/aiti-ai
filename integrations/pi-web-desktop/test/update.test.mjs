// Update check/stage tests: version ordering, manifest parsing, asset selection,
// sha256 verification and the CLI verbs (against a file: manifest, no network).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assetKeyFor,
  evaluateUpdate,
  fetchManifest,
  isNewerStableVersion,
  parseManifest,
  stageUpdate,
} from "../src/update.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "..", "bin", "pi-web-desktop.mjs");

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-update-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

test("dpkg-style version ordering", () => {
  assert.equal(isNewerStableVersion("0.1.1", "0.1.0"), true);
  assert.equal(isNewerStableVersion("0.2.0", "0.1.9"), true);
  assert.equal(isNewerStableVersion("0.2.0-aiti.1", "0.2.0"), true);
  assert.equal(isNewerStableVersion("0.2.0-aiti.2", "0.2.0-aiti.1"), true);
  assert.equal(isNewerStableVersion("0.1.0", "0.1.0"), false);
  assert.equal(isNewerStableVersion("not-a-version", "0.1.0"), false);
});

test("manifest parsing is defensive", () => {
  assert.equal(parseManifest(null), null);
  assert.equal(parseManifest({}), null);
  const manifest = parseManifest({
    channels: { stable: { launcher: "0.2.0", shell: "0.3.2", minPiWeb: "0.22.0", assets: { "linux-x64-deb": { url: "https://x/y.deb", sha256: "ab" } } } },
    notesUrl: "https://notes",
    ignored: 1,
  });
  assert.equal(manifest.channels.stable.launcher, "0.2.0");
  assert.equal(manifest.channels.stable.assets["linux-x64-deb"].sha256, "ab");
  assert.equal(manifest.notesUrl, "https://notes");
  assert.equal(manifest.ignored, undefined);
});

test("evaluateUpdate selects the install-shape asset and applies both compat gates", () => {
  const manifest = parseManifest({
    channels: {
      stable: {
        launcher: "0.2.0",
        shell: "0.3.2",
        minPiWeb: "0.22.0",
        assets: { "linux-x64-deb": { url: "https://x/y.deb", sha256: "ab" } },
      },
    },
  });
  const base = {
    manifest,
    launcherVersion: "0.1.0",
    shellVersion: "0.3.1",
    installMode: "deb",
    platform: "linux",
    arch: "x64",
    piWebVersion: "0.23.0",
    minDesktop: ">=0.1.0",
  };
  const ok = evaluateUpdate(base);
  assert.equal(ok.updateAvailable, true);
  assert.equal(ok.shell.updateAvailable, true);
  assert.equal(ok.assetKey, "linux-x64-deb");
  assert.equal(ok.asset.sha256, "ab");
  assert.deepEqual(ok.actions, ["guide"]);
  assert.equal(ok.compat.piWebMeetsDesktopMin, true);
  assert.equal(ok.compat.desktopMeetsPiWebMin, true);

  const oldPiWeb = evaluateUpdate({ ...base, piWebVersion: "0.21.0" });
  assert.equal(oldPiWeb.compat.piWebMeetsDesktopMin, false);
  assert.deepEqual(oldPiWeb.actions, ["guide"]);

  const oldDesktop = evaluateUpdate({ ...base, minDesktop: ">=0.2.0" });
  assert.equal(oldDesktop.compat.desktopMeetsPiWebMin, false);

  const upToDate = evaluateUpdate({ ...base, launcherVersion: "0.2.0", shellVersion: "0.3.2" });
  assert.equal(upToDate.updateAvailable, false);
  assert.deepEqual(upToDate.actions, []);
});

test("fetchManifest reads a file: manifest and reports unavailable sources", async (t) => {
  const dir = tmp(t);
  const path = join(dir, "desktop.json");
  writeFileSync(path, JSON.stringify({ channels: { stable: { launcher: "0.2.0" } } }));
  const ok = await fetchManifest({ url: pathToFileURL(path).href });
  assert.equal(ok.source, "manifest");
  assert.equal(ok.manifest.channels.stable.launcher, "0.2.0");
  const missing = await fetchManifest({ url: pathToFileURL(join(dir, "nope.json")).href });
  assert.equal(missing.source, "unavailable");
  assert.equal(missing.manifest, null);
});

test("stageUpdate verifies sha256 and refuses non-https assets", async (t) => {
  const dir = tmp(t);
  const assetPath = join(dir, "pi-web-desktop_0.2.0_x64.tar.gz");
  writeFileSync(assetPath, "package-bytes");
  const stateDir = join(dir, "state");
  const asset = { url: pathToFileURL(assetPath).href, sha256: sha256("package-bytes") };

  const record = await stageUpdate({ asset, version: "0.2.0", channel: "stable", assetKey: "linux-x64-tar.gz", stateDir });
  assert.equal(record.sha256, asset.sha256);
  assert.ok(existsSync(record.file));
  const staged = JSON.parse(readFileSync(join(stateDir, "update", "update.json"), "utf8"));
  assert.equal(staged.version, "0.2.0");

  await assert.rejects(
    stageUpdate({ asset: { ...asset, sha256: "0".repeat(64) }, version: "0.2.0", channel: "stable", assetKey: "k", stateDir }),
    /sha256 mismatch/,
  );
  await assert.rejects(
    stageUpdate({ asset: { url: "http://example.test/x.deb", sha256: "ab" }, version: "0.2.0", channel: "stable", assetKey: "k", stateDir }),
    /https/,
  );
});

test("CLI: --update-check / --update-stage / --update-status / --update-apply", (t) => {
  const dir = tmp(t);
  const asset = join(dir, "pi-web-desktop_0.2.0_x64.tar.gz");
  writeFileSync(asset, "cli-package-bytes");
  const manifest = join(dir, "desktop.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      channels: {
        stable: {
          launcher: "0.2.0",
          shell: "0.3.2",
          minPiWeb: "0.22.0",
          // every host shape points at the same local file so the CLI finds
          // its own platform's key whatever machine runs the test
          assets: {
            "linux-x64-tar.gz": { url: pathToFileURL(asset).href, sha256: sha256("cli-package-bytes") },
            "win32-x64-nsis": { url: pathToFileURL(asset).href, sha256: sha256("cli-package-bytes") },
            "darwin-x64-dmg": { url: pathToFileURL(asset).href, sha256: sha256("cli-package-bytes") },
            "darwin-arm64-dmg": { url: pathToFileURL(asset).href, sha256: sha256("cli-package-bytes") },
          },
        },
      },
    }),
  );
  const env = { ...process.env, PI_WEB_DESKTOP_STATE_DIR: join(dir, "state") };
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env, cwd: dir });

  const check = run("--update-check", "--update-manifest", pathToFileURL(manifest).href);
  assert.equal(check.status, 0, check.stderr);
  const parsed = JSON.parse(check.stdout);
  assert.equal(parsed.channel, "stable");
  assert.equal(parsed.latest, "0.2.0");
  assert.equal(parsed.assetKey, assetKeyFor({}));

  const stage = run("--update-stage", "--update-manifest", pathToFileURL(manifest).href);
  assert.equal(stage.status, 0, stage.stderr);

  const status = run("--update-status");
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).version, "0.2.0");

  const apply = run("--update-apply");
  assert.equal(apply.status, 0, apply.stderr);
  assert.match(apply.stdout, /manual update/);

  const clear = run("--update-clear");
  assert.equal(clear.status, 0, clear.stderr);
  assert.equal(run("--update-status").stdout.trim(), "null");
});

test("asset keys follow the install form", () => {
  assert.equal(assetKeyFor({ platform: "linux", arch: "x64", installMode: "rpm" }), "linux-x64-rpm");
  assert.equal(assetKeyFor({ platform: "linux", arch: "x64", installMode: "appimage" }), "linux-x64-appimage");
  assert.equal(assetKeyFor({ platform: "linux", arch: "x64", installMode: "archive" }), "linux-x64-tar.gz");
  assert.equal(assetKeyFor({ platform: "win32", arch: "x64", installMode: "nsis" }), "win32-x64-nsis");
  assert.equal(assetKeyFor({ platform: "darwin", arch: "arm64", installMode: "dmg" }), "darwin-arm64-dmg");
  assert.equal(assetKeyFor({ platform: "linux", arch: "arm64", installMode: "unknown" }), "linux-arm64-tar.gz");
});
