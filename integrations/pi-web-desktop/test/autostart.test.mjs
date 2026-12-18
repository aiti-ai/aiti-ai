import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  autostartContent,
  autostartPath,
  autostartStatus,
  desktopExecArg,
  installAutostart,
  uninstallAutostart,
} from "../src/autostart.mjs";

const HOME = "/home/u";

test("autostart path follows each platform's user mechanism", () => {
  assert.equal(autostartPath({ platform: "linux", env: {}, home: HOME }), join(HOME, ".config", "autostart", "pi-web-desktop.desktop"));
  assert.equal(autostartPath({ platform: "linux", env: { XDG_CONFIG_HOME: "/c" }, home: HOME }), join("/c", "autostart", "pi-web-desktop.desktop"));
  assert.equal(autostartPath({ platform: "darwin", env: {}, home: HOME }), join(HOME, "Library", "LaunchAgents", "ai.aiti.pi-web-desktop.plist"));
  assert.equal(
    autostartPath({ platform: "win32", env: { APPDATA: "C:\\R" }, home: HOME }),
    join("C:\\R", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "pi-web-desktop.vbs"),
  );
});

test("Exec arguments are quoted only when needed", () => {
  assert.equal(desktopExecArg("/usr/bin/node"), "/usr/bin/node");
  assert.equal(desktopExecArg("/Program Files/node"), '"/Program Files/node"');
  assert.equal(desktopExecArg('/a"b'), '"/a\\"b"');
});

test("Linux entry starts the server headless", () => {
  const text = autostartContent({ platform: "linux", runtimeBin: "/usr/bin/node", launcherPath: "/opt/pi-web-desktop.mjs" });
  assert.match(text, /^\[Desktop Entry\]/);
  assert.match(text, /Exec=\/usr\/bin\/node \/opt\/pi-web-desktop\.mjs --serve start --no-window/);
  assert.match(text, /NoDisplay=true/);
});

test("macOS LaunchAgent runs at load with the same argv", () => {
  const text = autostartContent({
    platform: "darwin",
    runtimeBin: "/usr/local/bin/bun",
    launcherPath: "/Applications/pi & web/launcher.mjs",
    logPath: "/tmp/pi & web.log",
  });
  assert.match(text, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(text, /<string>\/usr\/local\/bin\/bun<\/string>/);
  assert.match(text, /<string>\/Applications\/pi &amp; web\/launcher\.mjs<\/string>/);
  assert.match(text, /<string>--serve<\/string>/);
  assert.match(text, /pi &amp; web\.log/);
});

test("Windows startup script runs hidden", () => {
  const text = autostartContent({ platform: "win32", runtimeBin: "C:\\node\\node.exe", launcherPath: "C:\\apps\\launcher.mjs" });
  assert.match(text, /WScript\.Shell/);
  assert.match(text, /sh\.Run """.*--serve start --no-window", 0, False/);
  assert.match(text, /\r\n/);
});

test("install, status and uninstall operate on the platform path", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-autostart-"));
  const path = join(dir, "nested", "pi-web-desktop.desktop");
  assert.equal(autostartStatus({ path }).installed, false);
  installAutostart({ path, content: "x" });
  assert.equal(autostartStatus({ path }).installed, true);
  uninstallAutostart({ path });
  assert.equal(autostartStatus({ path }).installed, false);
});
