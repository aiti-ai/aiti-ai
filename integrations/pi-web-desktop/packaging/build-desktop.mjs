#!/usr/bin/env node
// Build the pi-web-desktop Linux deb package.
//
// The package is the thin installer of the desktop plan: the Tauri shell binary,
// the Node launcher, app.json and the menu entry — never Node/Bun or the pi-web
// server. The menu entry runs the SHELL with app.json (the entry-point model);
// the launcher is what app.json starts, and what autostart/CLI use directly.
// Node is a Recommends, not a Depends: without it the shell still opens and
// shows fallback.html with install instructions. Assembled by hand with
// dpkg-deb so the Exec line stays fully under our control.
//
// Layout produced:
//   /usr/bin/pi-web-desktop                          symlink → the launcher (node shebang)
//   /usr/lib/pi-web-desktop/bin/ + src/ + package.json + README.md   the launcher
//   /usr/lib/pi-web-desktop/assets/icon-512.png      default window icon
//   /usr/lib/pi-web-desktop/aiti-desktop-widget      the shell binary
//   /usr/share/applications/pi-web-desktop.desktop   menu entry (StartupWMClass = binary name)
//   /usr/share/icons/hicolor/{256x256,512x512}/apps/pi-web-desktop.png
//
// Menu entry semantics: close hides to the tray, tray Quit stops a server this
// app started (an autostart entry, if installed, keeps one across logins), and
// a second click shows the open window instead of opening another.
//
// libayatana-appindicator3 is what the shell's Linux tray backend loads at run
// time (without it the tray cannot be built; a clean-machine recording caught the
// menu entry forcing --tray on a desktop that lacked the library).
//
// Usage: node integrations/pi-web-desktop/packaging/build-desktop.mjs [--out <dir>]

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = dirname(fileURLToPath(import.meta.url)); // integrations/pi-web-desktop/packaging
const LAUNCHER = dirname(PKG); // integrations/pi-web-desktop/
const INTEGRATIONS = dirname(LAUNCHER);
const ROOT = join(INTEGRATIONS, "..");
const SHELL_BINARY = join(INTEGRATIONS, "aiti-desktop-widget", "target", "release", "aiti-desktop-widget");
const ICON = join(LAUNCHER, "assets", "icon-512.png");
const ICON_256 = join(ROOT, "public", "icons", "icon-192.png"); // 192px serves the 256 slot
const VERSION = createRequire(import.meta.url)(join(LAUNCHER, "package.json")).version;
const LAUNCHER_FILES = ["bin", "src", "package.json", "README.md", "app.json", "fallback.html"];

const outDir = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : join(PKG, "..", "dist-desktop");

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

/** dpkg's name for this machine's CPU (the shell binary is built here too). */
function packageArchitecture() {
  try {
    const arch = execFileSync("dpkg", ["--print-architecture"], { encoding: "utf8" }).trim();
    if (arch) return arch;
  } catch {
    /* no dpkg: fall through to the uname mapping */
  }
  const map = { x86_64: "amd64", aarch64: "arm64" };
  const machine = execFileSync("uname", ["-m"], { encoding: "utf8" }).trim();
  if (!map[machine]) throw new Error(`cannot map uname -m "${machine}" to a Debian architecture; pass it in DEBIAN/control manually`);
  return map[machine];
}

if (!existsSync(SHELL_BINARY)) {
  console.error(
    `shell binary missing: ${SHELL_BINARY}\nbuild it first: cargo build --release --manifest-path integrations/aiti-desktop-widget/Cargo.toml`,
  );
  process.exit(1);
}

const staging = join(outDir, "staging");
rmSync(outDir, { recursive: true, force: true });
const LIB = join(staging, "usr", "lib", "pi-web-desktop");
for (const dir of [
  join(staging, "usr", "bin"),
  LIB,
  join(LIB, "assets"),
  join(staging, "usr", "share", "applications"),
  join(staging, "usr", "share", "icons", "hicolor", "512x512", "apps"),
  join(staging, "usr", "share", "icons", "hicolor", "256x256", "apps"),
  join(staging, "DEBIAN"),
]) {
  mkdirSync(dir, { recursive: true });
}

// The launcher (a Node ESM package: bin + src + package.json for --version).
for (const name of LAUNCHER_FILES) {
  cpSync(join(LAUNCHER, name), join(LIB, name), { recursive: true });
}
execFileSync("chmod", ["755", join(LIB, "bin", "pi-web-desktop.mjs")]);
symlinkSync("../lib/pi-web-desktop/bin/pi-web-desktop.mjs", join(staging, "usr", "bin", "pi-web-desktop"));
// The whole assets dir: the window icon and the first-run install status page.
cpSync(join(LAUNCHER, "assets"), join(LIB, "assets"), { recursive: true });

// The shell binary keeps its own name so the window's WM_CLASS matches the
// menu entry's StartupWMClass.
cpSync(SHELL_BINARY, join(LIB, "aiti-desktop-widget"));
const binaryMode = statSync(SHELL_BINARY).mode & 0o777;
execFileSync("chmod", ["755", join(LIB, "aiti-desktop-widget")]);
cpSync(ICON, join(staging, "usr", "share", "icons", "hicolor", "512x512", "apps", "pi-web-desktop.png"));
cpSync(ICON_256, join(staging, "usr", "share", "icons", "hicolor", "256x256", "apps", "pi-web-desktop.png"));

writeFileSync(
  join(staging, "usr", "share", "applications", "pi-web-desktop.desktop"),
  [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    "Name=pi-web-desktop",
    "Comment=pi-web as a desktop app",
    // The icon is the shell: it shows the launcher UI app.json defines.
    "Exec=/usr/lib/pi-web-desktop/aiti-desktop-widget --app /usr/lib/pi-web-desktop/app.json --close-to-tray",
    "Icon=pi-web-desktop",
    "Terminal=false",
    "Categories=Development;",
    "StartupWMClass=aiti-desktop-widget",
    "",
  ].join("\n"),
);

const arch = packageArchitecture();
writeFileSync(
  join(staging, "DEBIAN", "control"),
  [
    "Package: pi-web-desktop",
    `Version: ${VERSION}`,
    "Section: devel",
    "Priority: optional",
    `Architecture: ${arch}`,
    "Maintainer: aiti <dev@aiti.pw>",
    "Depends: libwebkit2gtk-4.1-0, libgtk-3-0, libayatana-appindicator3-1",
    // The shell opens without it (fallback page); the launcher and pi-web need a runtime.
    "Recommends: nodejs (>= 18)",
    "Description: pi-web as a desktop app",
    " Desktop window for the pi-web workbench, built on the aiti-desktop-widget",
    " shell (Tauri 2). The launcher starts or attaches to the local pi-web",
    " server (installing it on first run), keeps it after the window closes,",
    " and offers a tray, login autostart and persistent window geometry.",
    "",
  ].join("\n"),
);

const deb = join(outDir, `pi-web-desktop_${VERSION}_${arch}.deb`);
run("dpkg-deb", ["--build", "--root-owner-group", staging, deb]);
console.log(`desktop package: ${deb} (shell binary mode ${binaryMode.toString(8)})`);
