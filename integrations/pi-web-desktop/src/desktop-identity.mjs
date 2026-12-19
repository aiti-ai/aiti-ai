// Identity the launcher hands to the server so the update center can show a
// "Desktop app" section with real versions and compat gates. Read once per
// start, from things that are already known or cheap; the shell's version is
// only probed when a binary is at hand (the npm launcher's download path is
// not taken here).

import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join } from "node:path";

const LAUNCHER_PACKAGE = new URL("../package.json", import.meta.url);

/** Read `desktopCompat` and the version from the launcher's package.json. */
export function launcherPackage(read = (path) => readFileSync(path, "utf8")) {
  try {
    const parsed = JSON.parse(read(LAUNCHER_PACKAGE, "utf8"));
    const compat = parsed.desktopCompat && typeof parsed.desktopCompat === "object" ? parsed.desktopCompat : {};
    return {
      version: typeof parsed.version === "string" ? parsed.version : "0.0.0",
      minPiWeb: typeof compat.piWeb === "string" ? compat.piWeb : null,
      minShell: typeof compat.shell === "string" ? compat.shell : null,
    };
  } catch {
    return { version: "0.0.0", minPiWeb: null, minShell: null };
  }
}

const MARKED_FORMS = new Set(["deb", "rpm", "appimage", "nsis", "dmg", "archive"]);

/** install.json written into the payload by the packaging targets. */
function markedForm(packageDir) {
  try {
    const raw = JSON.parse(readFileSync(join(packageDir, "install.json"), "utf8"));
    return MARKED_FORMS.has(raw.form) ? raw.form : null;
  } catch {
    return null;
  }
}

/** deb | rpm | appimage | nsis | dmg | archive | npm-global | bun-global | repo | unknown. */
export function installModeOf(launcherPath, { repoRoot, exists = existsSync, sep = delimiter, readMarker = markedForm } = {}) {
  const normalized = String(launcherPath).replace(/\\/g, "/");
  // The package says what it is: deb and rpm share /usr/lib, and an AppImage is
  // mounted under /tmp/.mount_* - path heuristics alone call both a deb.
  const marked = readMarker(join(dirname(launcherPath), ".."));
  if (marked) return marked;
  if (/\/\.mount_[^/]+\/usr\/lib\/pi-web-desktop\//.test(normalized)) return "appimage";
  if (/\/usr\/lib\/pi-web-desktop\//.test(normalized)) return "deb";
  if (/\/node_modules\/@aiti-ai\/pi-web-desktop\//.test(normalized)) return /\.bun\//.test(normalized) ? "bun-global" : "npm-global";
  if (repoRoot && exists(join(repoRoot, ".git"))) return "repo";
  return "unknown";
}

/** The shell's version, when a binary is already at hand (env or the repo build
 * next to this package under integrations/). */
export function shellVersionOf({ env = process.env, integrationsDir, run = spawnSync, exists = existsSync } = {}) {
  const candidates = [
    env.AITI_DESKTOP_WIDGET_BIN,
    integrationsDir && join(integrationsDir, "aiti-desktop-widget", "target", "release", "aiti-desktop-widget"),
  ].filter(Boolean);
  for (const binary of candidates) {
    if (!exists(binary)) continue;
    const result = run(binary, ["--version"], { encoding: "utf8", timeout: 5000 });
    const match = /aiti-desktop-widget\s+(\S+)/.exec(String(result.stdout || ""));
    if (match) return match[1];
  }
  return null;
}

/** Everything the server learns about the desktop that started it. */
export function desktopIdentity({ launcherPath, repoRoot, integrationsDir = repoRoot && join(repoRoot, "integrations"), stateDir = null, env = process.env, channel = env.PI_WEB_DESKTOP_CHANNEL || "stable", exists, run } = {}) {
  const pkg = launcherPackage();
  return {
    version: pkg.version,
    shellVersion: shellVersionOf({ env, integrationsDir, run }),
    installMode: installModeOf(launcherPath, { repoRoot, exists }),
    channel,
    minPiWeb: pkg.minPiWeb,
    minShell: pkg.minShell,
    // The server may stage/apply desktop updates by running this launcher with
    // fixed verbs, and reads the staged record from the launcher state dir.
    launcherPath,
    stateDir,
  };
}
