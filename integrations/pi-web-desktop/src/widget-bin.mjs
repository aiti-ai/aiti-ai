// Resolve the aiti-desktop-widget binary to spawn.
//
// Priority (plan §6):
//   1. --widget-bin <path>          explicit
//   2. AITI_DESKTOP_WIDGET_BIN      env (same contract as the npm launcher)
//   3. packaged shell               <package dir>/aiti-desktop-widget — the deb,
//                                   rpm, AppImage and tar layouts ship the shell
//                                   binary next to bin/ and src/ (kept under its
//                                   own name so the WM_CLASS matches the menu entry)
//   4. repo-local build             integrations/aiti-desktop-widget/target/release/
//                                   (dev machines that built the shell from source)
//   5. npm launcher                 @aiti-ai/aiti-desktop-widget's ensureBinary()
//                                   (downloads the release asset on first run)

import { accessSync, constants } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function executable(path) {
  const exe = process.platform === "win32" && !path.endsWith(".exe") ? `${path}.exe` : path;
  try {
    accessSync(exe, constants.X_OK);
    return exe;
  } catch {
    return null;
  }
}

function packagedBinary(dir = PKG_DIR) {
  return executable(join(dir, "aiti-desktop-widget"));
}

function repoLocalBinary() {
  // src/ -> pi-web-desktop -> integrations -> aiti-desktop-widget/target/release
  const base = join(PKG_DIR, "..", "aiti-desktop-widget", "target", "release");
  return executable(join(base, "aiti-desktop-widget"));
}

async function npmLauncherBinary() {
  try {
    const launcher = await import("@aiti-ai/aiti-desktop-widget");
    if (typeof launcher.ensureBinary !== "function") return null;
    const path = await launcher.ensureBinary();
    return executable(path);
  } catch {
    return null;
  }
}

/** Returns the binary path, or null when none could be found (caller reports). */
export async function resolveWidgetBinary({ explicit, packagedDir, verbose } = {}) {
  const candidates = [];
  if (explicit) candidates.push(["--widget-bin", executable(explicit)]);
  if (process.env.AITI_DESKTOP_WIDGET_BIN) {
    candidates.push(["env AITI_DESKTOP_WIDGET_BIN", executable(process.env.AITI_DESKTOP_WIDGET_BIN)]);
  }
  candidates.push(["packaged shell", packagedBinary(packagedDir)]);
  candidates.push(["repo-local build", repoLocalBinary()]);
  candidates.push(["npm launcher", await npmLauncherBinary()]);
  for (const [label, path] of candidates) {
    if (!path) continue;
    if (verbose) console.error(`pi-web-desktop: widget binary from ${label}: ${path}`);
    return path;
  }
  return null;
}
