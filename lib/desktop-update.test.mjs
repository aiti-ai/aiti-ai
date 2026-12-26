import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { DESKTOP_NOT_STARTED_REASON, desktopNotStarted, evaluateDesktopUpdate, parseDesktopManifest, readDesktopIdentity, readPiWebMinDesktop, readStagedDesktopUpdate } = await jiti.import("./desktop-update.ts");

const identity = { present: true, launcherVersion: "0.1.0", shellVersion: "0.3.1", installMode: "deb", channel: "stable", minPiWeb: ">=0.22.0" };
const manifest = parseDesktopManifest({
  channels: {
    stable: { launcher: "0.1.1", shell: "0.3.1", minPiWeb: "0.22.0", assets: { "linux-x64": { url: "https://x/deb", sha256: "ab" } } },
    next: { launcher: "0.2.0-next.1" },
  },
  notesUrl: "https://aiti.pw/changelogs/desktop",
});

test("identity comes only from the launcher's env", () => {
  assert.equal(readDesktopIdentity({}).present, false);
  const read = readDesktopIdentity({ PI_WEB_DESKTOP_VERSION: "0.1.0", PI_WEB_DESKTOP_SHELL: "0.3.1", PI_WEB_DESKTOP_INSTALL: "deb", PI_WEB_DESKTOP_CHANNEL: "next", PI_WEB_DESKTOP_MIN_PIWEB: ">=0.22.0" });
  assert.deepEqual(read, { ...identity, channel: "next" });
  assert.equal(readDesktopIdentity({ PI_WEB_DESKTOP_VERSION: "0.1.0", PI_WEB_DESKTOP_INSTALL: "tarball" }).installMode, "unknown", "unknown install forms are not invented");
  assert.equal(readPiWebMinDesktop("/nonexistent"), null);
});

test("manifest parsing is defensive", () => {
  assert.equal(parseDesktopManifest(null), null);
  assert.equal(parseDesktopManifest("x"), null);
  assert.equal(parseDesktopManifest({}).channels && Object.keys(parseDesktopManifest({}).channels).length, 0);
  assert.equal(manifest.channels.stable.launcher, "0.1.1");
  assert.equal(manifest.channels.stable.assets["linux-x64"].sha256, "ab");
  assert.equal(manifest.notesUrl, "https://aiti.pw/changelogs/desktop");
});

test("a newer launcher is an update with the guide verb", () => {
  const result = evaluateDesktopUpdate({ identity, manifest, currentPiWeb: "0.22.2-aiti.2", piWebMinDesktop: null, source: "manifest" });
  assert.equal(result.supported, true);
  assert.equal(result.current, "0.1.0");
  assert.equal(result.latest, "0.1.1");
  assert.equal(result.updateAvailable, true);
  assert.deepEqual(result.shell, { current: "0.3.1", latest: "0.3.1", updateAvailable: false });
  assert.deepEqual(result.actions, ["stage", "guide"]);
  assert.equal(result.staged, null);
  assert.equal(result.notesUrl, "https://aiti.pw/changelogs/desktop");
  assert.equal(result.compat.piWebMeetsDesktopMin, true);
  assert.equal(result.compat.desktopMeetsPiWebMin, true);
});

test("a stable install reads the next channel when stable is not published yet", () => {
  const nextOnly = parseDesktopManifest({ channels: { next: { launcher: "0.1.1", shell: "0.4.5" } } });
  const result = evaluateDesktopUpdate({ identity, manifest: nextOnly, currentPiWeb: "0.22.2", piWebMinDesktop: null, source: "manifest" });
  assert.equal(result.channel, "next", "the row reports the channel the data came from");
  assert.equal(result.latest, "0.1.1");
  assert.equal(result.updateAvailable, true);
  assert.deepEqual(result.shell, { current: "0.3.1", latest: "0.4.5", updateAvailable: true });
  // Only `stable` falls back; any other unlisted channel stays missing.
  assert.equal(evaluateDesktopUpdate({ identity: { ...identity, channel: "beta" }, manifest: nextOnly, currentPiWeb: "0.22.2", piWebMinDesktop: null, source: "manifest" }).latest, null);
  // A published stable channel wins over the fallback.
  assert.equal(evaluateDesktopUpdate({ identity, manifest, currentPiWeb: "0.22.2", piWebMinDesktop: null, source: "manifest" }).channel, "stable");
});

test("compat gates order the updates and are reported, not hidden", () => {
  // pi-web too old for the running desktop
  const old = evaluateDesktopUpdate({ identity, manifest, currentPiWeb: "0.21.0", piWebMinDesktop: null, source: "manifest" });
  assert.equal(old.compat.piWebMeetsDesktopMin, false);
  assert.equal(old.compat.requiredPiWeb, ">=0.22.0");
  // desktop too old for this pi-web build
  const stale = evaluateDesktopUpdate({ identity: { ...identity, launcherVersion: "0.0.9" }, manifest, currentPiWeb: "0.22.2", piWebMinDesktop: "0.1.0", source: "manifest" });
  assert.equal(stale.compat.desktopMeetsPiWebMin, false);
  assert.equal(stale.compat.requiredDesktop, "0.1.0");
  assert.ok(stale.actions.includes("guide"));
  // no declared floors: nothing to gate
  const free = evaluateDesktopUpdate({ identity: { ...identity, minPiWeb: null }, manifest, currentPiWeb: "0.1.0", piWebMinDesktop: null, source: "manifest" });
  assert.equal(free.compat.piWebMeetsDesktopMin, true);
  assert.deepEqual(free.actions, ["stage", "guide"], "the launcher update itself still offers the guide");
});

test("no manifest, no desktop, no network: honest answers", () => {
  const unavailable = evaluateDesktopUpdate({ identity, manifest: null, currentPiWeb: "0.22.2", piWebMinDesktop: null, source: "unavailable" });
  assert.equal(unavailable.source, "unavailable");
  assert.equal(unavailable.latest, null);
  assert.equal(unavailable.updateAvailable, false);
  assert.deepEqual(unavailable.actions, []);
  assert.deepEqual(evaluateDesktopUpdate({ identity: readDesktopIdentity({}), manifest, currentPiWeb: "0.22.2", piWebMinDesktop: null, source: "manifest" }), desktopNotStarted());
  assert.equal(desktopNotStarted().reason, DESKTOP_NOT_STARTED_REASON);
  // a channel the manifest does not list
  assert.equal(evaluateDesktopUpdate({ identity: { ...identity, channel: "beta" }, manifest, currentPiWeb: "0.22.2", piWebMinDesktop: null, source: "manifest" }).latest, null);
});

test("a staged package adds the apply verb and is reported", (t) => {
  const staged = { version: "0.1.1", file: "/state/update/pi-web-desktop.deb", sha256: "ab", stagedAt: "2026-12-19T00:00:00.000Z" };
  const result = evaluateDesktopUpdate({ identity, manifest, currentPiWeb: "0.22.2", piWebMinDesktop: null, source: "manifest", staged });
  assert.deepEqual(result.actions, ["stage", "apply", "guide"]);
  assert.equal(result.staged.version, "0.1.1");
  // Once installed, the staged package is consumed: no apply loop.
  const consumed = evaluateDesktopUpdate({ identity: { ...identity, launcherVersion: "0.1.1" }, manifest, currentPiWeb: "0.22.2", piWebMinDesktop: null, source: "manifest", staged });
  assert.equal(consumed.staged, null);
  assert.equal(consumed.actions.includes("apply"), false);

  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-staged-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(readStagedDesktopUpdate({ PI_WEB_DESKTOP_STATE_DIR: dir }), null, "no record yet");
  mkdirSync(join(dir, "update"));
  writeFileSync(join(dir, "update", "update.json"), JSON.stringify(staged));
  const read = readStagedDesktopUpdate({ PI_WEB_DESKTOP_STATE_DIR: dir });
  assert.equal(read.version, "0.1.1");
  assert.equal(read.file, staged.file);
  // A server not started by the launcher has no PI_WEB_DESKTOP_STATE_DIR: the
  // launcher's per-user default is where a detected install stages updates.
  const home = mkdtempSync(join(tmpdir(), "pi-web-desktop-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".local", "state", "pi-web-desktop", "update"), { recursive: true });
  writeFileSync(join(home, ".local", "state", "pi-web-desktop", "update", "update.json"), JSON.stringify(staged));
  assert.equal(readStagedDesktopUpdate({ HOME: home }, "linux").version, "0.1.1");
  assert.equal(readStagedDesktopUpdate({ HOME: home, XDG_STATE_HOME: join(home, "xdg") }, "linux"), null, "XDG_STATE_HOME wins over ~/.local/state");
  assert.equal(readStagedDesktopUpdate({ LOCALAPPDATA: join(home, "AppData", "Local") }, "win32"), null);
  writeFileSync(join(dir, "update", "update.json"), "{torn");
  assert.equal(readStagedDesktopUpdate({ PI_WEB_DESKTOP_STATE_DIR: dir }), null, "a torn record is ignored");
});

test("detectInstalledDesktop finds a deb layout and reads versions", async () => {
  const jiti = createJiti(import.meta.url);
  const lib = await jiti.import("../lib/desktop-update.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-web-detect-"));
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.1.0", desktopCompat: { piWeb: ">=0.22.0" } }));
  writeFileSync(join(dir, "aiti-desktop-widget"), "binary");
  const found = lib.detectInstalledDesktop({
    candidates: [{ mode: "deb", dir }],
    exists: (p) => p.startsWith(dir),
    read: (p) => (p === join(dir, "package.json") ? JSON.stringify({ version: "0.1.0", desktopCompat: { piWeb: ">=0.22.0" } }) : ""),
    run: () => ({ stdout: "aiti-desktop-widget 0.3.1" }),
  });
  assert.equal(found?.present, true);
  assert.equal(found?.detected, true);
  assert.equal(found?.installMode, "deb");
  assert.equal(found?.launcherVersion, "0.1.0");
  assert.equal(found?.shellVersion, "0.3.1");
  assert.equal(found?.minPiWeb, ">=0.22.0");
  assert.equal(found?.launcherPath, join(dir, "bin", "pi-web-desktop.mjs"));
  rmSync(dir, { recursive: true, force: true });
});

test("detectInstalledDesktop returns null when no layout exists", async () => {
  const jiti = createJiti(import.meta.url);
  const lib = await jiti.import("../lib/desktop-update.ts");
  const found = lib.detectInstalledDesktop({ env: { HOME: "/home/none" }, exists: () => false });
  assert.equal(found, null);
});

test("evaluateDesktopUpdate evaluates a detected identity like a launch-injected one", async () => {
  const jiti = createJiti(import.meta.url);
  const lib = await jiti.import("../lib/desktop-update.ts");
  const r = lib.evaluateDesktopUpdate({
    identity: { present: true, detected: true, launcherVersion: "0.1.0", shellVersion: "0.3.1", installMode: "deb", channel: "stable", minPiWeb: null, launcherPath: "/l/pi-web-desktop.mjs" },
    manifest: { channels: { stable: { launcher: "0.2.0", shell: "0.3.2" } }, notesUrl: null },
    currentPiWeb: "0.22.2",
    piWebMinDesktop: null,
    source: "manifest",
  });
  assert.equal(r.supported, true);
  assert.equal(r.detected, true);
  assert.equal(r.updateAvailable, true);
  assert.deepEqual(r.actions.includes("stage"), true);
});
