// macOS packaging target: a .app bundle around the same thin payload and a
// compressed dmg. hdiutil/codesign/notarytool only exist on macOS, so a Linux
// host can assemble the bundle for inspection but skips the dmg.
//
// Signing is opt-in: MACOS_SIGN_IDENTITY signs with the Developer ID, and
// APPLE_ID + APPLE_TEAM_ID + APPLE_APP_PASSWORD notarize. Without them the
// bundle is ad-hoc signed and the dmg is marked unsigned.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeInstallMarker } from "../install-marker.mjs";

const PKG = dirname(fileURLToPath(import.meta.url));

export const MACOS_FORMATS = ["dmg"];

const LAUNCHER_FILES = ["bin", "src", "package.json", "README.md", "README.zh-CN.md", "app.json", "fallback.html"];

export function macosArtifactName({ version, arch, format }) {
  if (format !== "dmg") throw new Error(`unknown macOS format "${format}"`);
  return `pi-web-desktop-${version}-${arch}.dmg`;
}

/** Pixel dimensions from a png's IHDR header (bytes 16..24). The dmg window
 * rect is derived from the background png because Finder draws that png at
 * half pixel size (it ships with 144 dpi metadata = @2x retina). */
function pngSize(path) {
  try {
    const buf = readFileSync(path);
    if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } catch {
    return null;
  }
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
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key><string>HTML / JSON document</string>
      <key>CFBundleTypeRole</key><string>Viewer</string>
      <key>LSHandlerRank</key><string>Alternate</string>
      <key>LSItemContentTypes</key>
      <array>
        <string>public.html</string>
        <string>public.json</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
`;
}

/** pi-web-desktop.app with the shell in MacOS/ and the launcher in Resources/.
 * The shell sits next to a full copy of the launcher payload (app.json + bin +
 * …): launched bare from Finder/LaunchServices it auto-uses the app.json next
 * to its own executable — the same side-by-side layout the deb installs. */
export function buildMacStaging({ launcherDir, shellBinary, outDir, version, arch = process.arch }) {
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
  writeInstallMarker(resources, { form: "dmg", platform: "darwin", arch });
  writeFileSync(join(contents, "Info.plist"), infoPlist(version));
  return { staging, appDir };
}

/** A small self-contained bilingual readme shown at the dmg's top-right
 * corner: install steps, the unsigned first-open hint, usage notes and the
 * aiti.pw links. The logo is inlined as a data URI so the file stands alone. */
function readmeHtml(version, iconDataUri) {
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pi-web-desktop ${version} — 安装与使用 / Install &amp; Use</title>
<style>
  body { margin:0; font:15px/1.7 -apple-system, "Noto Sans CJK SC", "PingFang SC", sans-serif; color:#e8eaf0; background:#151828; }
  header { padding:26px 32px; background:linear-gradient(135deg,#1f2440,#43486e); display:flex; gap:14px; align-items:center; }
  header img { width:52px; height:52px; border-radius:13px; }
  h1 { font-size:22px; margin:0; }
  .ver { color:#9aa3c0; font-size:13px; }
  main { padding:20px 32px 44px; max-width:720px; }
  h2 { font-size:16px; margin:26px 0 8px; color:#a5b4fc; }
  ol, ul { padding-left:22px; }
  a { color:#8ab4ff; }
  .tip { background:#1d2236; border:1px solid #2e3552; border-radius:10px; padding:12px 16px; margin:10px 0; }
  .muted { color:#9aa3c0; font-size:13px; }
</style>
</head>
<body>
<header>
  <img src="${iconDataUri}" alt="pi-web">
  <div><h1>pi-web-desktop</h1><div class="ver">${version} · mac</div></div>
</header>
<main>
  <h2>安装 / Install</h2>
  <ol>
    <li>把 <b>pi-web-desktop</b> 拖到右侧的 <b>Applications</b> 文件夹。<br>Drag <b>pi-web-desktop</b> onto <b>Applications</b> to install.</li>
    <li>从启动台或应用程序文件夹打开 <b>pi-web-desktop</b>。<br>Open it from Launchpad or your Applications folder.</li>
  </ol>
  <div class="tip">未签名版本首次打开：在应用程序文件夹中<b>右键 → 打开</b>；或前往 系统设置 → 隐私与安全性 → 仍要打开。<br>Unsigned build, first launch: right-click the app → Open, or allow it under System Settings → Privacy &amp; Security.</div>
  <h2>使用 / Use</h2>
  <ul>
    <li>点击 <b>进入</b> 打开对应 pi-web 实例；实例页面左下角的 <b>启动器</b> 按钮返回列表。<br>Click <b>Enter</b> to open an instance; the <b>Launcher</b> button returns to this list.</li>
    <li>菜单栏托盘图标：显示 / 隐藏 / 退出；关闭窗口默认隐藏到托盘。<br>The tray icon offers Show / Hide / Quit; closing the window hides to the tray.</li>
    <li>托盘 Quit 才真正退出（关窗不会）。</li>
  </ul>
  <h2>链接 / Links</h2>
  <ul>
    <li>官网 / Site：<a href="https://aiti.pw/">https://aiti.pw</a></li>
    <li>安装指南 / Install guide：<a href="https://aiti.pw/guide/install.html">https://aiti.pw/guide/install.html</a></li>
    <li>更新日志 / Changelog：<a href="https://aiti.pw/changelogs/">https://aiti.pw/changelogs</a></li>
  </ul>
  <p class="muted">本地实例的启动与停止都在窗口中完成；也可以用命令行 <code>pi-web-desktop --serve status</code> 查看状态。<br>Local instances are started and stopped from the window; <code>pi-web-desktop --serve status</code> reports their state from a terminal too.</p>
</main>
</body>
</html>
`;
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
  // (the Applications link is created by bundle_dmg's --app-drop-link)
  // Drag-to-install window background. The png carries 144 dpi metadata, so
  // Finder draws it at half pixel size; the window rect below must match that
  // on-screen size or the leftover area renders white.
  const bgSource = join(appDir, "Contents", "Resources", "assets", "dmg-background.png");

  // Bilingual readme at the dmg's top-right corner (positioned below). The
  // logo is inlined as a data URI so the single HTML file stands alone. The
  // Chinese filename stands out among the bundle items.
  const iconPng = join(appDir, "Contents", "Resources", "assets", "icon-512.png");
  writeFileSync(
    join(dmgSource, "README.html"),
    readmeHtml(version, `data:image/png;base64,${readFileSync(iconPng).toString("base64")}`),
  );

  const file = macosArtifactName({ version, arch, format });
  const outPath = join(outDir, file);
  rmSync(outPath, { force: true });

  // Layout is Finder-authored via the vendored bundle_dmg script (the same
  // create-dmg flow Tauri's bundler ships): it builds a writable image from
  // the staged folder, runs the battle-tested template.applescript (window
  // bounds, background, reposition every item off-window, set icon
  // positions), waits for Finder to flush .DS_Store, ejects (window still
  // open → Finder writes its own view state) and compresses to UDZO.
  // Finder-authored records render exactly on fresh mounts — no coordinate
  // guessing (dmgbuild-written .DS_Store drifted +66/+14 pt across builds).
  // The background png is 144 dpi, so its on-screen pt size is half its pixel
  // size. Finder draws it from the content-view origin, and the content view
  // is the window minus the 28 pt title bar — so the window height must be
  // art + 28 or the art's bottom rows clip (that is what cut the old hint
  // line). The rect's y runs bottom-up; 100000 pins the window to the top of
  // the screen (Finder clamps it, same trick electron-builder documents).
  const bgPng = pngSize(bgSource);
  const windowW = bgPng ? Math.round(bgPng.width / 2) : 658;
  const windowH = bgPng ? Math.round(bgPng.height / 2) + 28 : 419;
  // A still-mounted volume of the same name would collide with the volume
  // bundle_dmg creates. Detach stale mounts first.
  try {
    const info = execFileSync("hdiutil", ["info"], { encoding: "utf8" });
    for (const line of info.split("\n")) {
      const mount = (line.split("\t")[2] || "").trim();
      if (mount.startsWith("/Volumes/pi-web-desktop")) {
        try {
          execFileSync("hdiutil", ["detach", mount, "-force"], { stdio: "ignore" });
          log(`– detached stale volume ${mount}`);
        } catch {}
      }
    }
  } catch {}

  // PRIMARY — the create-dmg flow Tauri's bundler also ships (vendored
  // bundle_dmg + support/template.applescript; behaviour measured on 11.7
  // Big Sur): it builds a writable image from the staged folder, runs the
  // battle-tested AppleScript (window bounds, background, reposition every
  // item off-window, set the three icon positions), waits for Finder to
  // flush .DS_Store, ejects (window still open → Finder writes its own view
  // state) and compresses to UDZO. Finder-authored records render exactly on
  // fresh mounts — no coordinate guessing (dmgbuild-written .DS_Store
  // drifted +66/+14 pt across builds). Icon coordinates sit on the art's
  // rings (167,161)/(467,161); the readme floats top-right.
  execFileSync("bash", [
    join(PKG, "..", "dmg", "bundle_dmg"),
    "--volname", `pi-web-desktop ${version}`,
    "--background", bgSource,
    "--icon-size", "96",
    "--text-size", "16",
    "--window-pos", "200", "25",
    "--window-size", String(windowW), String(windowH),
    "--icon", "pi-web-desktop.app", "167", "97",
    "--app-drop-link", "475", "88",
    "--icon", "README.html", "584", "0",
    "--hide-extension", "pi-web-desktop.app",
    outPath,
    dmgSource,
  ], { stdio: "inherit" });
  log(`✓ dmg       ${file} (bundle_dmg)`);
  return file;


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
