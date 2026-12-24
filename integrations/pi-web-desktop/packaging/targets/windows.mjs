// Windows packaging target: a per-user NSIS installer around the same thin
// payload (shell .exe + Node launcher + app.json). The shell binary must be a
// Windows build; CI's Windows runner builds it, a Linux host can only assemble
// the installer around an already-built .exe.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasTool } from "../tools.mjs";
import { writeInstallMarker } from "../install-marker.mjs";

export const WINDOWS_FORMATS = ["nsis"];

const PKG = dirname(fileURLToPath(import.meta.url)); // packaging/targets
const PACKAGING = dirname(PKG);
const LAUNCHER_FILES = ["bin", "src", "package.json", "README.md", "README.zh-CN.md", "app.json", "fallback.html"];

export function windowsArtifactName({ version, arch, format }) {
  if (format !== "nsis") throw new Error(`unknown Windows format "${format}"`);
  return `pi-web-desktop-${version}-${arch}-setup.exe`;
}

/** App payload directory (what the installer copies into $INSTDIR). */
export function buildWindowsStaging({ launcherDir, shellBinary, outDir }) {
  const staging = join(outDir, "staging-windows");
  rmSync(staging, { recursive: true, force: true });
  const appDir = join(staging, "pi-web-desktop");
  mkdirSync(appDir, { recursive: true });
  for (const name of LAUNCHER_FILES) {
    cpSync(join(launcherDir, name), join(appDir, name), { recursive: true });
  }
  cpSync(join(launcherDir, "assets"), join(appDir, "assets"), { recursive: true });
  // The brand icon for the start-menu/desktop shortcuts (which would otherwise
  // inherit the shell exe's embedded default mark).
  cpSync(join(launcherDir, "icons", "icon.ico"), join(appDir, "icons", "icon.ico"));
  cpSync(shellBinary, join(appDir, "aiti-desktop-widget.exe"));
  writeFileSync(
    join(appDir, "README.txt"),
    [
      "pi-web-desktop for Windows",
      "",
      "Start pi-web-desktop from the Start menu. The launcher needs Node.js 18+",
      "on PATH to run the pi-web service; install it from https://nodejs.org/",
      "if the app shows the install page.",
      "",
    ].join("\r\n"),
  );
  // The launcher's own icon when present (pi-web-desktop/icons/icon.ico), the
  // widget shell's default otherwise.
  const ownIcon = join(launcherDir, "icons", "icon.ico");
  const shellIcon = join(dirname(launcherDir), "aiti-desktop-widget", "icons", "icon.ico");
  return { staging, appDir, icon: existsSync(ownIcon) ? ownIcon : shellIcon };
}

export function emitWindows({ format, appDir, icon, outDir, version, arch, log = console.log, env = process.env }) {
  if (format !== "nsis") throw new Error(`unknown Windows format "${format}"`);
  if (!hasTool("makensis")) {
    log("– nsis      skipped (makensis not found; apt install nsis)");
    return null;
  }
  const file = windowsArtifactName({ version, arch, format });
  writeInstallMarker(appDir, { form: "nsis", platform: "win32", arch });
  const args = [
    "-V2",
    `-DOUT_FILE=${join(outDir, file)}`,
    `-DPAYLOAD_DIR=${appDir}`,
    `-DAPP_VERSION=${version}`,
  ];
  if (existsSync(icon)) args.push(`-DAPP_ICON=${icon}`);
  args.push(join(PACKAGING, "windows", "installer.nsi"));
  execFileSync("makensis", args, { stdio: "inherit" });
  signWindows({ file: join(outDir, file), log, env });
  log(`✓ nsis      ${file}`);
  return file;
}

/** Authenticode hook: SignPath runs in CI; local builds can sign a PFX with
 *  osslsigncode (Linux) or signtool (Windows) when the cert is provided. */
function signWindows({ file, log, env }) {
  const cert = env.WINDOWS_CERT_FILE;
  if (!cert) {
    log("– sign      unsigned (WINDOWS_CERT_FILE not set; SignPath signs in CI)");
    return;
  }
  const password = env.WINDOWS_CERT_PASSWORD ?? "";
  if (hasTool("osslsigncode")) {
    const signed = `${file}.signed`;
    execFileSync("osslsigncode", ["sign", "-pkcs12", cert, "-pass", password, "-t", "http://timestamp.digicert.com", "-in", file, "-out", signed], { stdio: "inherit" });
    renameSync(signed, file);
    log("✓ sign      osslsigncode");
    return;
  }
  if (hasTool("signtool")) {
    execFileSync("signtool", ["sign", "/f", cert, "/p", password, "/tr", "http://timestamp.digicert.com", "/td", "sha256", file], { stdio: "inherit" });
    log("✓ sign      signtool");
    return;
  }
  log("– sign      skipped (no osslsigncode/signtool; SignPath runs in CI)");
}
