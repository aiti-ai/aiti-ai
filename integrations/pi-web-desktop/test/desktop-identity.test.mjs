import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { desktopIdentity, installModeOf, launcherPackage, shellVersionOf } from "../src/desktop-identity.mjs";

test("install mode follows where the launcher lives", () => {
  const noMarker = { readMarker: () => null };
  assert.equal(installModeOf("/usr/lib/pi-web-desktop/bin/pi-web-desktop.mjs", noMarker), "deb");
  assert.equal(installModeOf("/home/u/.bun/install/global/node_modules/@aiti-ai/pi-web-desktop/bin/pi-web-desktop.mjs", noMarker), "bun-global");
  assert.equal(installModeOf("/usr/local/lib/node_modules/@aiti-ai/pi-web-desktop/bin/pi-web-desktop.mjs", noMarker), "npm-global");
  assert.equal(installModeOf("C:\\n\\node_modules\\@aiti-ai\\pi-web-desktop\\bin\\pi-web-desktop.mjs", noMarker), "npm-global", "Windows separators count too");
  assert.equal(installModeOf("/opt/x/bin/pi-web-desktop.mjs", { ...noMarker, repoRoot: "/opt/x", exists: (p) => p === join("/opt/x", ".git") }), "repo");
  assert.equal(installModeOf("/opt/x/bin/pi-web-desktop.mjs", { ...noMarker, repoRoot: "/opt/x", exists: () => false }), "unknown");
});

test("the package marker identifies the install form before path guesses", () => {
  // deb and rpm share /usr/lib; an AppImage is mounted under /tmp/.mount_*.
  assert.equal(installModeOf("/usr/lib/pi-web-desktop/bin/pi-web-desktop.mjs", { readMarker: () => "rpm" }), "rpm");
  assert.equal(installModeOf("/tmp/.mount_abC123/usr/lib/pi-web-desktop/bin/pi-web-desktop.mjs"), "appimage");
  assert.equal(installModeOf("/Applications/pi-web-desktop.app/Contents/Resources/bin/pi-web-desktop.mjs", { readMarker: () => "dmg" }), "dmg");
  // The marker is read from the package root (../ from bin/).
  let asked = null;
  installModeOf("/opt/p/bin/pi-web-desktop.mjs", { readMarker: (dir) => { asked = dir; return null; } });
  // path.win32 join/dirname normalize to native separators; the marker dir is the package root either way.
  assert.equal(String(asked).replace(/\\/g, "/"), "/opt/p");
});

test("the shell version is probed only from a binary at hand", () => {
  const exists = (p) => p === "/b/aiti-desktop-widget";
  const run = (bin, args) => ({ stdout: `aiti-desktop-widget 0.3.1\n` });
  assert.equal(shellVersionOf({ env: { AITI_DESKTOP_WIDGET_BIN: "/b/aiti-desktop-widget" }, integrationsDir: null, exists, run }), "0.3.1");
  assert.equal(shellVersionOf({ env: {}, integrationsDir: null, exists, run }), null, "nothing at hand: no probe");
  assert.equal(shellVersionOf({ env: { AITI_DESKTOP_WIDGET_BIN: "/b/other" }, integrationsDir: null, exists, run }), null, "a missing binary is not probed");
  const built = join("/repo", "integrations", "aiti-desktop-widget", "target", "release", "aiti-desktop-widget");
  assert.equal(shellVersionOf({ env: {}, integrationsDir: join("/repo", "integrations"), exists: (p) => p === built, run }), "0.3.1", "the repo build next to the launcher package counts as at hand");
  void delimiter;
});

test("the identity carries the launcher version, the pi-web floor and the channel", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const identity = desktopIdentity({ launcherPath: "/opt/checkout/integrations/pi-web-desktop/bin/pi-web-desktop.mjs", repoRoot: "/opt/checkout", env: {}, run: () => ({ stdout: "" }), exists: () => false });
  assert.equal(identity.version, pkg.version);
  assert.equal(identity.minPiWeb, pkg.desktopCompat.piWeb);
  assert.equal(identity.installMode, "unknown");
  assert.equal(identity.channel, "stable");
  assert.equal(identity.shellVersion, null);
  assert.equal(launcherPackage().minShell, ">=0.3.1");
});
