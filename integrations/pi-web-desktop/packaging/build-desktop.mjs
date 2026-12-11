#!/usr/bin/env node
// Build the pi-web-desktop Linux deb package from the aiti-desktop-widget release
// build. The deb is assembled by hand (dpkg-deb) instead of via the Tauri bundler so
// the .desktop Exec line can carry `--config` (the shell requires a URL; the bundled
// default config points at the local prod instance and users can edit that one file).
//
// Layout produced:
//   /usr/bin/pi-web-desktop                          the shell binary
//   /usr/share/pi-web-desktop/default.json           bundled default config (editable)
//   /usr/share/pi-web-desktop/icon-512.png           window/taskbar icon (config references it)
//   /usr/share/applications/pi-web-desktop.desktop   menu entry (StartupWMClass matches)
//   /usr/share/icons/hicolor/{256x256,512x512}/apps/pi-web-desktop.png
//
// Usage: node integrations/pi-web-desktop/packaging/build-desktop.mjs [--out <dir>]

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = dirname(fileURLToPath(import.meta.url)); // integrations/pi-web-desktop/packaging
const INTEGRATIONS = dirname(dirname(PKG)); // integrations/
const ROOT = join(INTEGRATIONS, "..");
const SHELL_BINARY = join(INTEGRATIONS, "aiti-desktop-widget", "target", "release", "aiti-desktop-widget");
const ICON = join(PKG, "..", "assets", "icon-512.png");
const ICON_256 = join(ROOT, "public", "icons", "icon-192.png"); // 192px serves the 256 slot
const DEFAULT_CONFIG = join(PKG, "pi-web-default.json");
const VERSION = createRequire(import.meta.url)(join(PKG, "..", "package.json")).version;

const outDir = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : join(PKG, "..", "dist-desktop");

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

if (!existsSync(SHELL_BINARY)) {
  console.error(
    `shell binary missing: ${SHELL_BINARY}\nbuild it first: cargo build --release --manifest-path integrations/aiti-desktop-widget/Cargo.toml`,
  );
  process.exit(1);
}

const staging = join(outDir, "staging");
rmSync(outDir, { recursive: true, force: true });
for (const dir of [
  join(staging, "usr/bin"),
  join(staging, "usr/share/pi-web-desktop"),
  join(staging, "usr/share/applications"),
  join(staging, "usr/share/icons/hicolor/512x512/apps"),
  join(staging, "usr/share/icons/hicolor/256x256/apps"),
  join(staging, "DEBIAN"),
]) {
  mkdirSync(dir, { recursive: true });
}

cpSync(SHELL_BINARY, join(staging, "usr/bin/pi-web-desktop"));
const binaryMode = statSync(SHELL_BINARY).mode & 0o777;
execFileSync("chmod", ["755", join(staging, "usr/bin/pi-web-desktop")]);
cpSync(DEFAULT_CONFIG, join(staging, "usr/share/pi-web-desktop/default.json"));
cpSync(ICON, join(staging, "usr/share/pi-web-desktop/icon-512.png"));
cpSync(ICON, join(staging, "usr/share/icons/hicolor/512x512/apps/pi-web-desktop.png"));
cpSync(ICON_256, join(staging, "usr/share/icons/hicolor/256x256/apps/pi-web-desktop.png"));

writeFileSync(
  join(staging, "usr/share/applications/pi-web-desktop.desktop"),
  [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    "Name=pi-web-desktop",
    "Comment=pi-web as a desktop app",
    "Exec=/usr/bin/pi-web-desktop --config /usr/share/pi-web-desktop/default.json",
    "Icon=pi-web-desktop",
    "Terminal=false",
    "Categories=Development;",
    "StartupWMClass=pi-web-desktop",
    "",
  ].join("\n"),
);

writeFileSync(
  join(staging, "DEBIAN/control"),
  [
    "Package: pi-web-desktop",
    `Version: ${VERSION}`,
    "Section: devel",
    "Priority: optional",
    "Architecture: amd64",
    "Maintainer: aiti <dev@aiti.pw>",
    "Depends: libwebkit2gtk-4.1-0, libgtk-3-0",
    "Description: pi-web as a desktop app",
    " Desktop window for the pi-web workbench, built on the aiti-desktop-widget",
    " shell (Tauri 2). Loads the local pi-web instance with a brand icon, tray",
    " and persistent window geometry.",
    "",
  ].join("\n"),
);

run("dpkg-deb", ["--build", "--root-owner-group", staging, join(outDir, `pi-web-desktop_${VERSION}_amd64.deb`)]);
console.log(`desktop package: ${join(outDir, `pi-web-desktop_${VERSION}_amd64.deb`)} (binary mode ${binaryMode.toString(8)})`);
