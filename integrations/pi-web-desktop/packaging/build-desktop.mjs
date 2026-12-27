#!/usr/bin/env node
// Package pi-web-desktop for the host platform (Linux, Windows, macOS).
//
// The package is the thin installer: the Tauri shell binary, the Node launcher,
// app.json and the menu/shortcut entry - never Node/Bun or the pi-web server.
// Every format is produced from one staging tree, then checksums.txt and the
// desktop.json update manifest are written next to the artifacts.
//
// Usage:
//   node packaging/build-desktop.mjs                        # deb (default, Linux)
//   node packaging/build-desktop.mjs --formats deb,rpm,appimage,tar.gz,zip,npm
//   node packaging/build-desktop.mjs --platform win32 --formats nsis --shell-bin Orca.exe
//   node packaging/build-desktop.mjs --platform darwin --formats dmg --shell-bin widget
//   node packaging/build-desktop.mjs --manifest --channel stable --shell-version 0.4.5
//   node packaging/build-desktop.mjs --list                 # tools and formats
//
// Missing tooling skips a format with an install hint; --strict turns that into
// a failure. The shell binary must already be built for the target platform:
//   cargo build --release --manifest-path integrations/aiti-desktop-widget/Cargo.toml

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assetKey, mergeManifest, readJson, sha256File, writeChecksums, writeJson } from "./manifest.mjs";
import { hasTool } from "./tools.mjs";
import { LINUX_FORMATS, buildStaging, debArchitecture, emitLinux, normalizeArch } from "./targets/linux.mjs";
import { WINDOWS_FORMATS, buildWindowsStaging, emitWindows } from "./targets/windows.mjs";
import { MACOS_FORMATS, buildMacStaging, emitMacos } from "./targets/macos.mjs";

const PKG = dirname(fileURLToPath(import.meta.url)); // packaging/
const LAUNCHER = dirname(PKG); // integrations/pi-web-desktop/
const INTEGRATIONS = dirname(LAUNCHER);
const ROOT = join(INTEGRATIONS, "..");
const DEFAULT_SHELL = (() => {
  const base = join(INTEGRATIONS, "aiti-desktop-widget", "target", "release", "aiti-desktop-widget");
  return process.platform === "win32" && existsSync(`${base}.exe`) ? `${base}.exe` : base;
})();
const ICON_256 = join(ROOT, "public", "icons", "icon-192.png"); // 192px serves the 256 slot
const require = createRequire(import.meta.url);
const pkg = require("../package.json");

const PLATFORM_FORMATS = { linux: LINUX_FORMATS, win32: WINDOWS_FORMATS, darwin: MACOS_FORMATS };

const argv = process.argv.slice(2);
const has = (name) => argv.includes(`--${name}`);
function option(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`--${name} requires a value`);
  return value;
}

/** The version inside a floor like `>=0.22.0` / `^0.3.1` (same rule as lib/desktop-update.ts). */
function floorOf(range) {
  const match = /\d[\w.-]*/.exec(String(range ?? ""));
  return match ? match[0] : range;
}

function shellVersion(binary) {
  try {
    const out = execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 5000 });
    return /aiti-desktop-widget\s+(\S+)/.exec(out)?.[1] ?? null;
  } catch {
    return null;
  }
}

function printList() {
  const rows = [
    ["Linux", "deb", "dpkg-deb"],
    ["Linux", "rpm", "rpmbuild"],
    ["Linux", "appimage", "appimagetool"],
    ["Linux", "tar.gz", "tar"],
    ["Linux", "zip", "zip"],
    ["Windows", "nsis", "makensis"],
    ["macOS", "dmg", "hdiutil (macOS only)"],
    ["all", "npm", "npm"],
  ];
  console.log("Formats on this host:");
  for (const [platform, format, tool] of rows) {
    const available =
      format === "dmg" ? process.platform === "darwin" : format === "appimage" ? Boolean(process.env.APPIMAGETOOL) || hasTool(tool) : hasTool(tool);
    console.log(`  ${platform.padEnd(8)} ${format.padEnd(9)} ${available ? "ok     " : "missing"} ${tool}`);
  }
}

/** npm pack of the launcher package (cross-platform distribution). */
function emitNpm({ outDir, log }) {
  if (!hasTool("npm")) {
    log("– npm       skipped (npm not found)");
    return null;
  }
  const output = execFileSync("npm", ["pack", "--pack-destination", outDir, "--json"], {
    cwd: LAUNCHER,
    encoding: "utf8",
  });
  const filename = JSON.parse(output)[0].filename;
  log(`✓ npm       ${filename}`);
  return filename;
}

async function main() {
  if (has("help") || has("h")) {
    console.log("pi-web-desktop packaging: --platform <linux|win32|darwin> --formats <list> --out <dir> --shell-bin <path> --shell-version <v> --arch <x64|arm64> --version <v> --channel <name> --manifest[=file] --manifest-base-url <url> --strict --list");
    return 0;
  }
  if (has("list")) {
    printList();
    return 0;
  }

  const platform = option("platform", process.platform);
  if (!PLATFORM_FORMATS[platform]) throw new Error(`unsupported platform "${platform}" (known: ${Object.keys(PLATFORM_FORMATS).join(", ")})`);
  const formats = option("formats", platform === "linux" ? "deb" : PLATFORM_FORMATS[platform][0]).split(",").map((s) => s.trim()).filter(Boolean);
  const knownFormats = [...PLATFORM_FORMATS[platform], "npm"];
  const unknown = formats.filter((f) => !knownFormats.includes(f));
  if (unknown.length > 0) throw new Error(`unknown format(s) ${unknown.join(", ")} for ${platform} (known: ${knownFormats.join(", ")})`);

  const outDir = option("out", join(LAUNCHER, "dist-desktop"));
  const shellBinary = option("shell-bin", process.env.AITI_DESKTOP_WIDGET_BIN || DEFAULT_SHELL);
  // The shell version can be passed in: CI fetches a prebuilt widget where
  // running the binary is not always possible (no exec bit in the npm tarball,
  // GUI-subsystem exe). Executing it stays the local-build default.
  const shellVersionOverride = option("shell-version", null);
  const version = option("version", pkg.version);
  const channel = option("channel", "stable");
  const strict = has("strict");
  const manifestFlag = argv.find((arg) => arg === "--manifest" || arg.startsWith("--manifest="));
  const manifestPath = manifestFlag
    ? manifestFlag.includes("=")
      ? manifestFlag.split("=").slice(1).join("=")
      : join(outDir, "desktop.json")
    : null;
  const baseUrl = option("manifest-base-url", "").replace(/\/$/, "");
  const log = (line) => console.log(`[packaging] ${line}`);

  if (!existsSync(shellBinary) && formats.some((format) => format !== "npm")) {
    throw new Error(`shell binary missing: ${shellBinary}\nbuild it first: cargo build --release --manifest-path integrations/aiti-desktop-widget/Cargo.toml`);
  }
  mkdirSync(outDir, { recursive: true });

  const debArch = platform === "linux" ? debArchitecture() : null;
  const arch = option("arch", debArch ? normalizeArch(debArch) : process.arch);
  log(`platform ${platform}, arch ${arch}${debArch ? ` (${debArch})` : ""}${existsSync(shellBinary) ? `, shell ${(statSync(shellBinary).size / 1048576).toFixed(1)} MB` : ""}`);

  const needsShell = formats.some((format) => format !== "npm");
  let staging;
  let icon;
  if (!needsShell) {
    // npm pack only: no shell, no staging.
  } else if (platform === "linux") {
    ({ staging } = buildStaging({ launcherDir: LAUNCHER, shellBinary, outDir, icon256: ICON_256 }));
  } else if (platform === "win32") {
    ({ appDir: staging, icon } = buildWindowsStaging({ launcherDir: LAUNCHER, shellBinary, outDir }));
  } else {
    ({ appDir: staging } = buildMacStaging({ launcherDir: LAUNCHER, shellBinary, outDir, version, arch }));
  }
  if (needsShell) log(`staging ${staging}`);

  const artifacts = [];
  for (const format of formats) {
    if (format === "npm") {
      const file = emitNpm({ outDir, log });
      if (!file && strict) throw new Error("format npm is not available on this host");
      if (file) artifacts.push({ format, file, key: null }); // npm resolves by dist-tag, not an asset URL
      continue;
    }
    const file =
      platform === "linux"
        ? emitLinux({ format, staging, outDir, version, debArch, arch, log })
        : platform === "win32"
          ? emitWindows({ format, appDir: staging, icon, outDir, version, arch, log })
          : emitMacos({ format, appDir: staging, outDir, version, arch, log });
    if (!file) {
      if (strict) throw new Error(`format ${format} is not available on this host`);
      continue;
    }
    artifacts.push({ format, file, key: assetKey({ platform, arch, format }) });
  }

  const checksums = writeChecksums(outDir, artifacts.map((a) => a.file));
  log(`checksums.txt (${checksums.length} artifact${checksums.length === 1 ? "" : "s"})`);

  if (manifestPath) {
    const assets = {};
    for (const artifact of artifacts) {
      if (!artifact.key) continue;
      assets[artifact.key] = {
        url: baseUrl ? `${baseUrl}/${artifact.file}` : artifact.file,
        sha256: sha256File(join(outDir, artifact.file)),
      };
    }
    const existing = readJson(manifestPath, null);
    const merged = mergeManifest(existing, {
      channels: {
        [channel]: {
          launcher: version,
          shell: shellVersionOverride ?? shellVersion(shellBinary),
          minPiWeb: floorOf(pkg.desktopCompat?.piWeb) ?? null,
          assets,
        },
      },
      notesUrl: "https://aiti.pw/changelogs/",
    });
    writeJson(manifestPath, merged);
    log(`desktop.json ${manifestPath} (channel ${channel})`);
  }

  log(`done: ${artifacts.map((a) => a.file).join(", ") || "no artifacts"}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`[packaging] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
