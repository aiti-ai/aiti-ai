// Linux packaging targets for pi-web-desktop.
//
// One staging tree (the installed layout) feeds every format: deb (dpkg-deb),
// rpm (rpmbuild), AppImage (appimagetool), tar.gz and zip. The package is the
// thin installer: shell binary + Node launcher + menu entry, never Node/Bun or
// the pi-web server. Missing tooling skips a format with an install hint; the
// orchestrator decides whether that is fatal (--strict).

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasTool } from "../tools.mjs";
import { writeInstallMarker } from "../install-marker.mjs";

export const LINUX_FORMATS = ["deb", "rpm", "appimage", "tar.gz", "zip"];

const LAUNCHER_FILES = ["bin", "src", "package.json", "README.md", "README.zh-CN.md", "app.json", "fallback.html"];

/** dpkg's name for this machine's CPU (the shell binary is built here too). */
export function debArchitecture() {
  try {
    const arch = execFileSync("dpkg", ["--print-architecture"], { encoding: "utf8" }).trim();
    if (arch) return arch;
  } catch {
    /* no dpkg: fall through to the uname mapping */
  }
  const map = { x86_64: "amd64", aarch64: "arm64" };
  const machine = execFileSync("uname", ["-m"], { encoding: "utf8" }).trim();
  if (!map[machine]) throw new Error(`cannot map uname -m "${machine}" to a Debian architecture`);
  return map[machine];
}

/** The update contract's architecture name (x64/arm64), shared by every format. */
export function normalizeArch(debArch) {
  return { amd64: "x64", arm64: "arm64", armhf: "arm", i386: "ia32" }[debArch] ?? debArch;
}

export function rpmArchitecture(debArch) {
  return { amd64: "x86_64", arm64: "aarch64", armhf: "armv7hl", i386: "i686" }[debArch] ?? debArch;
}

export function artifactName({ version, debArch, arch, format }) {
  switch (format) {
    case "deb":
      return `pi-web-desktop_${version}_${debArch}.deb`;
    case "rpm": {
      const { version: head, release } = rpmVersionParts(version);
      return `pi-web-desktop-${head}-${release}.${rpmArchitecture(debArch)}.rpm`;
    }
    case "appimage":
      return `pi-web-desktop_${version}_${arch}.AppImage`;
    case "tar.gz":
      return `pi-web-desktop_${version}_${arch}.tar.gz`;
    case "zip":
      return `pi-web-desktop_${version}_${arch}.zip`;
    default:
      throw new Error(`unknown Linux format "${format}"`);
  }
}

/** rpm has no dash in Version: split ours into Version + Release. */
export function rpmVersionParts(version) {
  const dash = version.indexOf("-");
  return dash < 0
    ? { version, release: "1" }
    : { version: version.slice(0, dash), release: version.slice(dash + 1) || "1" };
}

/** Assemble the installed layout under outDir/staging and return its path. */
export function buildStaging({ launcherDir, shellBinary, outDir, icon256 }) {
  const staging = join(outDir, "staging");
  rmSync(staging, { recursive: true, force: true });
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
    cpSync(join(launcherDir, name), join(LIB, name), { recursive: true });
  }
  execFileSync("chmod", ["755", join(LIB, "bin", "pi-web-desktop.mjs")]);
  // /usr/bin/pi-web-desktop runs the SHELL, exactly like the menu entry: the
  // command-line entry point must equal the app icon (window, tray, back
  // button). The launcher stays reachable at LIB/bin/pi-web-desktop.mjs; when
  // run bare it detaches this same shell instead of serving a windowless home.
  symlinkSync("../lib/pi-web-desktop/aiti-desktop-widget", join(staging, "usr", "bin", "pi-web-desktop"));
  cpSync(join(launcherDir, "assets"), join(LIB, "assets"), { recursive: true });

  // The shell binary keeps its own name so the window's WM_CLASS matches the
  // menu entry's StartupWMClass.
  cpSync(shellBinary, join(LIB, "aiti-desktop-widget"));
  execFileSync("chmod", ["755", join(LIB, "aiti-desktop-widget")]);
  const icon512 = join(launcherDir, "assets", "icon-512.png");
  cpSync(icon512, join(staging, "usr", "share", "icons", "hicolor", "512x512", "apps", "pi-web-desktop.png"));
  cpSync(icon256, join(staging, "usr", "share", "icons", "hicolor", "256x256", "apps", "pi-web-desktop.png"));

  writeFileSync(
    join(staging, "usr", "share", "applications", "pi-web-desktop.desktop"),
    [
      "[Desktop Entry]",
      "Type=Application",
      "Version=1.0",
      "Name=pi-web-desktop",
      "Comment=pi-web as a desktop app",
      // The icon is the shell: it shows the launcher UI app.json defines.
      "Exec=/usr/lib/pi-web-desktop/aiti-desktop-widget --app /usr/lib/pi-web-desktop/app.json --close-to-tray --open-file %f",
      "Icon=pi-web-desktop",
      "Terminal=false",
      "Categories=Development;",
      "StartupWMClass=aiti-desktop-widget",
      "",
    ].join("\n"),
  );

  return { staging, libDir: LIB, icon512 };
}

function emitDeb({ staging, outDir, version, debArch, log }) {
  writeFileSync(
    join(staging, "DEBIAN", "control"),
    [
      "Package: pi-web-desktop",
      `Version: ${version}`,
      "Section: devel",
      "Priority: optional",
      `Architecture: ${debArch}`,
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
  const file = artifactName({ version, debArch, format: "deb" });
  execFileSync("dpkg-deb", ["--build", "--root-owner-group", staging, join(outDir, file)], { stdio: "inherit" });
  log(`✓ deb       ${file}`);
  return file;
}

function emitTarGz({ staging, outDir, version, arch, log }) {
  const file = artifactName({ version, arch, format: "tar.gz" });
  execFileSync("tar", ["-C", staging, "-czf", join(outDir, file), "usr"]);
  log(`✓ tar.gz    ${file}`);
  return file;
}

function emitZip({ staging, outDir, version, arch, log }) {
  const file = artifactName({ version, arch, format: "zip" });
  execFileSync("zip", ["-qry", join(outDir, file), "usr"], { cwd: staging });
  log(`✓ zip       ${file}`);
  return file;
}

function emitRpm({ staging, outDir, version, debArch, log }) {
  if (!hasTool("rpmbuild")) {
    log("– rpm       skipped (rpmbuild not found; apt install rpm)");
    return null;
  }
  const { version: head, release } = rpmVersionParts(version);
  const top = join(outDir, ".rpmbuild");
  rmSync(top, { recursive: true, force: true });
  for (const dir of ["BUILD", "RPMS", "SOURCES", "SPECS", "SRPMS", "BUILDROOT"]) {
    mkdirSync(join(top, dir), { recursive: true });
  }
  const spec = join(top, "SPECS", "pi-web-desktop.spec");
  writeFileSync(
    spec,
    [
      "Name: pi-web-desktop",
      `Version: ${head}`,
      `Release: ${release}`,
      "Summary: pi-web as a desktop app",
      "License: MIT",
      "URL: https://aiti.pw",
      "Requires: webkit2gtk4.1",
      "Requires: gtk3",
      "Requires: libayatana-appindicator-gtk3",
      // Weak dependency: the shell opens without Node (fallback page).
      "Recommends: nodejs >= 18",
      "AutoReqProv: no",
      "",
      "%description",
      "Desktop window for the pi-web workbench, built on the aiti-desktop-widget",
      "shell (Tauri 2). The launcher starts or attaches to the local pi-web",
      "server, keeps it after the window closes, and offers a tray, login",
      "autostart and persistent window geometry.",
      "",
      "%install",
      "mkdir -p %{buildroot}",
      `cp -a ${staging}/usr %{buildroot}/`,
      "",
      "%files",
      "/usr/lib/pi-web-desktop",
      "/usr/bin/pi-web-desktop",
      "/usr/share/applications/pi-web-desktop.desktop",
      "/usr/share/icons/hicolor/256x256/apps/pi-web-desktop.png",
      "/usr/share/icons/hicolor/512x512/apps/pi-web-desktop.png",
      "",
    ].join("\n"),
  );
  execFileSync(
    "rpmbuild",
    ["-bb", "--define", `_topdir ${top}`, "--define", "_build_id_links none", "--define", "debug_package %{nil}", spec],
    { stdio: "inherit" },
  );
  const rpmDir = join(top, "RPMS", rpmArchitecture(debArch));
  const built = execFileSync("sh", ["-c", `ls -1 ${JSON.stringify(rpmDir)}/*.rpm | head -1`], { encoding: "utf8" }).trim();
  const file = artifactName({ version, debArch, format: "rpm" });
  cpSync(built, join(outDir, file));
  rmSync(top, { recursive: true, force: true });
  log(`✓ rpm       ${file}`);
  return file;
}

function emitAppImage({ staging, outDir, version, arch, log, env }) {
  const tool = env.APPIMAGETOOL || (hasTool("appimagetool") ? "appimagetool" : null);
  if (!tool || !existsSync(tool)) {
    log("– appimage  skipped (appimagetool not found; set APPIMAGETOOL or install it)");
    return null;
  }
  if (arch !== "x64") {
    log(`– appimage  skipped (appimagetool is x64; architecture is ${arch})`);
    return null;
  }
  const appDir = join(outDir, ".AppDir");
  rmSync(appDir, { recursive: true, force: true });
  cpSync(join(staging, "usr"), join(appDir, "usr"), { recursive: true });
  const icon = join(staging, "usr", "share", "icons", "hicolor", "512x512", "apps", "pi-web-desktop.png");
  cpSync(icon, join(appDir, "pi-web-desktop.png"));
  symlinkSync("pi-web-desktop.png", join(appDir, ".DirIcon"));
  writeFileSync(
    join(appDir, "pi-web-desktop.desktop"),
    [
      "[Desktop Entry]",
      "Type=Application",
      "Name=pi-web-desktop",
      "Comment=pi-web as a desktop app",
      "Exec=pi-web-desktop",
      "Icon=pi-web-desktop",
      "Terminal=false",
      "Categories=Development;",
      "StartupWMClass=aiti-desktop-widget",
      "",
    ].join("\n"),
  );
  const appRun = join(appDir, "AppRun");
  writeFileSync(
    appRun,
    [
      "#!/bin/sh",
      'HERE="$(dirname "$(readlink -f "$0")")"',
      `exec "$HERE/usr/lib/pi-web-desktop/aiti-desktop-widget" --app "$HERE/usr/lib/pi-web-desktop/app.json" --close-to-tray "$@"`,
      "",
    ].join("\n"),
  );
  execFileSync("chmod", ["755", appRun]);
  const file = artifactName({ version, arch, format: "appimage" });
  execFileSync(tool, [appDir, join(outDir, file)], {
    stdio: "inherit",
    env: { ...process.env, ARCH: "x86_64", APPIMAGE_EXTRACT_AND_RUN: process.env.APPIMAGE_EXTRACT_AND_RUN ?? "1" },
  });
  rmSync(appDir, { recursive: true, force: true });
  log(`✓ appimage  ${file}`);
  return file;
}

/** Emit one Linux format; returns the artifact file name or null when skipped. */
export function emitLinux({ format, staging, outDir, version, debArch, arch, log = console.log, env = process.env }) {
  // The package identifies itself to the launcher: paths alone cannot tell deb
  // from rpm (same /usr/lib prefix) or an AppImage (mounted under /tmp).
  writeInstallMarker(join(staging, "usr", "lib", "pi-web-desktop"), {
    form: format === "tar.gz" || format === "zip" ? "archive" : format,
    platform: "linux",
    arch,
  });
  switch (format) {
    case "deb":
      return emitDeb({ staging, outDir, version, debArch, log });
    case "tar.gz":
      return emitTarGz({ staging, outDir, version, arch, log });
    case "zip":
      return emitZip({ staging, outDir, version, arch, log });
    case "rpm":
      return emitRpm({ staging, outDir, version, debArch, log });
    case "appimage":
      return emitAppImage({ staging, outDir, version, arch, log, env });
    default:
      throw new Error(`unknown Linux format "${format}" (known: ${LINUX_FORMATS.join(", ")})`);
  }
}

export function stagingSize(staging) {
  return statSync(join(staging, "usr", "lib", "pi-web-desktop", "aiti-desktop-widget")).size;
}
