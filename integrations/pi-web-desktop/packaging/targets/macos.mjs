// macOS packaging target: a .app bundle around the same thin payload and a
// compressed dmg. hdiutil/codesign/notarytool only exist on macOS, so a Linux
// host can assemble the bundle for inspection but skips the dmg.
//
// Signing is opt-in: MACOS_SIGN_IDENTITY signs with the Developer ID, and
// APPLE_ID + APPLE_TEAM_ID + APPLE_APP_PASSWORD notarize. Without them the
// bundle is ad-hoc signed and the dmg is marked unsigned.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MACOS_FORMATS = ["dmg"];

const LAUNCHER_FILES = ["bin", "src", "package.json", "README.md", "app.json", "fallback.html"];

export function macosArtifactName({ version, arch, format }) {
  if (format !== "dmg") throw new Error(`unknown macOS format "${format}"`);
  return `pi-web-desktop-${version}-${arch}.dmg`;
}

export function infoPlist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>pi-web-desktop</string>
  <key>CFBundleDisplayName</key><string>pi-web-desktop</string>
  <key>CFBundleIdentifier</key><string>ai.aiti.pi-web-desktop</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleExecutable</key><string>aiti-desktop-widget</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
}

/** pi-web-desktop.app with the shell in MacOS/ and the launcher in Resources/.
 * The shell sits next to a full copy of the launcher payload (app.json + bin +
 * …): launched bare from Finder/LaunchServices it auto-uses the app.json next
 * to its own executable — the same side-by-side layout the deb installs. */
export function buildMacStaging({ launcherDir, shellBinary, outDir, version }) {
  const staging = join(outDir, "staging-macos");
  rmSync(staging, { recursive: true, force: true });
  const appDir = join(staging, "pi-web-desktop.app");
  const contents = join(appDir, "Contents");
  const resources = join(contents, "Resources");
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  mkdirSync(resources, { recursive: true });
  cpSync(shellBinary, join(contents, "MacOS", "aiti-desktop-widget"));
  execFileSync("chmod", ["755", join(contents, "MacOS", "aiti-desktop-widget")]);
  // The brand icon (built from the aiti logo svg with iconutil on macOS);
  // without it the Finder/Dock show the generic executable mark.
  const icns = join(launcherDir, "icons", "icon.icns");
  if (existsSync(icns)) {
    cpSync(icns, join(contents, "Resources", "icon.icns"));
  }
  for (const name of LAUNCHER_FILES) {
    cpSync(join(launcherDir, name), join(resources, name), { recursive: true });
    // Side-by-side copy: the shell's auto-entry (app.json next to the exe) and
    // the launcher entry's relative path both resolve inside MacOS/.
    cpSync(join(launcherDir, name), join(contents, "MacOS", name), { recursive: true });
  }
  cpSync(join(launcherDir, "assets"), join(resources, "assets"), { recursive: true });
  cpSync(join(launcherDir, "assets"), join(contents, "MacOS", "assets"), { recursive: true });
  // The dock/Finder icon (icns generated from assets/icon-512.png).
  cpSync(join(launcherDir, "assets", "icon.icns"), join(resources, "icon.icns"));
  writeFileSync(join(contents, "Info.plist"), infoPlist(version));
  return { staging, appDir };
}

export function emitMacos({ format, appDir, outDir, version, arch, host = process.platform, log = console.log, env = process.env }) {
  if (format !== "dmg") throw new Error(`unknown macOS format "${format}"`);
  if (host !== "darwin") {
    log("– dmg       skipped (hdiutil/codesign need macOS)");
    return null;
  }

  if (env.MACOS_SIGN_IDENTITY) {
    execFileSync("codesign", ["--force", "--deep", "--options", "runtime", "--sign", env.MACOS_SIGN_IDENTITY, appDir], { stdio: "inherit" });
    execFileSync("codesign", ["--verify", "--deep", "--strict", appDir], { stdio: "inherit" });
    log(`✓ codesign  ${env.MACOS_SIGN_IDENTITY}`);
  } else {
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", appDir], { stdio: "inherit" });
    log("– codesign  ad-hoc (MACOS_SIGN_IDENTITY not set; Gatekeeper will warn)");
  }

  const dmgSource = join(outDir, "dmg-source");
  rmSync(dmgSource, { recursive: true, force: true });
  mkdirSync(dmgSource, { recursive: true });
  cpSync(appDir, join(dmgSource, "pi-web-desktop.app"), { recursive: true });
  symlinkSync("/Applications", join(dmgSource, "Applications"));
  // Drag-to-install window background (2x retina of the 660x400 Finder window).
  const bgSource = join(appDir, "Contents", "Resources", "assets", "dmg-background.png");
  if (existsSync(bgSource)) {
    mkdirSync(join(dmgSource, ".background"), { recursive: true });
    cpSync(bgSource, join(dmgSource, ".background", "dmg-background.png"));
  }

  const file = macosArtifactName({ version, arch, format });
  const outPath = join(outDir, file);
  rmSync(outPath, { force: true });
  // A writable image first: Finder scripting lays out the window (background,
  // icon positions) and writes the .DS_Store; only then compress to UDZO.
  const writable = join(outDir, "dmg-writable.dmg");
  rmSync(writable, { force: true });
  // A versionless volname can collide with a stale mounted volume; Finder then
  // registers the disk under a suffixed name ("pi-web-desktop 1"), which is
  // why the layout was scripted against a disk Finder could not see. The real
  // mount point and disk name come from the attach output.
  execFileSync("hdiutil", ["create", "-size", "512m", "-fs", "HFS+J", "-volname", "pi-web-desktop", writable], { stdio: "inherit" });
  const mount = join(outDir, "dmg-mount");
  rmSync(mount, { recursive: true, force: true });
  mkdirSync(mount, { recursive: true });
  const attachOut = execFileSync(
    "hdiutil",
    ["attach", writable, "-mountpoint", mount, "-nobrowse"],
    { encoding: "utf8" },
  );
  const diskName = attachOut.trim().split("\n").pop().split("\t").pop().trim().split("/").pop();
  const actualMount = mount;
  cpSync(appDir, join(actualMount, "pi-web-desktop.app"), { recursive: true });
  symlinkSync("/Applications", join(actualMount, "Applications"));
  if (existsSync(bgSource)) {
    mkdirSync(join(actualMount, ".background"), { recursive: true });
    cpSync(bgSource, join(actualMount, ".background", "dmg-background.png"));
  }
  // Finder discovers a freshly attached volume lazily: scripting "disk
  // \"pi-web-desktop\"" too early aborts with Can't get disk (-1728) and the
  // dmg ships without background or icon positions. Wait (bounded) until the
  // disk resolves before laying the window out.
  {
    const diskVisible = () => {
      try {
        const out = execFileSync(
          "osascript",
          ["-e", `tell application "Finder" to get exists disk "${diskName}"`],
          { encoding: "utf8" },
        );
        return String(out).trim() === "true";
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 20_000;
    while (!diskVisible() && Date.now() < deadline) {
      execFileSync("sleep", ["1"]);
    }
    if (!diskVisible()) log("– finder layout skipped (volume never became scriptable within 20s)");
  }
  try {
    execFileSync(
      "osascript",
      [
        "-e",
        `tell application "Finder"
  tell disk "${diskName}"
      open
      set current view of container window to icon view
      set toolbar visible of container window to false
      set statusbar visible of container window to false
      set the bounds of container window to {400, 100, 1060, 500}
      set viewOpts to the icon view options of container window
      set arrangement of viewOpts to not arranged
      set icon size of viewOpts to 128
      set background picture of viewOpts to file ".background:dmg-background.png"
      set position of item "pi-web-desktop.app" of container window to {165, 200}
      set position of item "Applications" of container window to {495, 200}
      close
      open
      update without registering applications
      delay 5
      eject
  end tell
end tell`,
      ],
      { stdio: "inherit" },
    );
  } catch (e) {
    log(`– finder layout skipped (osascript failed: ${String(e && e.message ? e.message : e).split("\n")[0]})`);
  }
  try {
    execFileSync("hdiutil", ["detach", mount, "-force"], { stdio: "ignore" });
  } catch {}
  rmSync(dmgSource, { recursive: true, force: true });
  rmSync(mount, { recursive: true, force: true });
  execFileSync("hdiutil", ["convert", writable, "-format", "UDZO", "-o", outPath], { stdio: "inherit" });
  rmSync(writable, { force: true });

  if (env.MACOS_SIGN_IDENTITY && env.APPLE_ID && env.APPLE_TEAM_ID && env.APPLE_APP_PASSWORD) {
    execFileSync(
      "xcrun",
      ["notarytool", "submit", outPath, "--apple-id", env.APPLE_ID, "--team-id", env.APPLE_TEAM_ID, "--password", env.APPLE_APP_PASSWORD, "--wait"],
      { stdio: "inherit" },
    );
    execFileSync("xcrun", ["stapler", "staple", outPath], { stdio: "inherit" });
    log(`✓ notarize  ${file}`);
  } else {
    log("– notarize  skipped (APPLE_ID/APPLE_TEAM_ID/APPLE_APP_PASSWORD not set)");
  }
  log(`✓ dmg       ${file}`);
  return file;
}

export function bundleExists(appDir) {
  return existsSync(join(appDir, "Contents", "MacOS", "aiti-desktop-widget"));
}
