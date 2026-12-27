import type { AppInstallInfo, AppInstallMode } from "./api-types.ts";

// App update version helpers.
//
// Version scheme (fork convention, Debian/Ubuntu style):
//   plain upstream version  — "0.15.7"            (legacy releases)
//   fork build suffix       — "0.16.0-aiti.1"     (fork release based on upstream 0.16.0;
//                                                  rebuilds of the same base: -aiti.2, -aiti.3 …)
// Git release tags are `v<version>` and npm dist-tags the same string as `latest`.
//
// Ordering follows dpkg semantics, NOT strict semver: the upstream X.Y.Z core dominates;
// a fork suffix only breaks ties against the bare same version, so "0.16.0-aiti.1" > "0.16.0"
// (strict semver would call the suffix a prerelease and sort it the other way — we own every
// consumer of this comparison, and the dpkg reading is the one that matches release reality).

export const APP_VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-aiti\.(\d+))?$/;

interface ParsedAppVersion {
  parts: [number, number, number];
  fork: number; // 0 = bare upstream version, N = fork build number
}

export function parseAppVersion(version: string): ParsedAppVersion | null {
  const match = APP_VERSION_PATTERN.exec(version);
  if (!match) return null;

  const parts = match.slice(1, 4).map(Number) as [number, number, number];
  if (parts.some((part) => !Number.isSafeInteger(part))) return null;
  const forkRaw = match[4];
  const fork = forkRaw === undefined ? 0 : Number(forkRaw);
  if (!Number.isSafeInteger(fork)) return null;
  return { parts, fork };
}

export function isNewerStableVersion(candidate: string, current: string): boolean {
  const candidateParts = parseAppVersion(candidate);
  const currentParts = parseAppVersion(current);
  if (!candidateParts || !currentParts) return false;

  for (let index = 0; index < candidateParts.parts.length; index += 1) {
    if (candidateParts.parts[index] !== currentParts.parts[index]) {
      return candidateParts.parts[index] > currentParts.parts[index];
    }
  }
  // Same upstream core — fork build suffix decides ("0.16.0-aiti.2" > "0.16.0-aiti.1" > "0.16.0").
  return candidateParts.fork > currentParts.fork;
}

// Update-notice links point at the public docs site: the update guide for
// per-install-shape steps, the changelog page for what changed between
// versions. The version argument is still validated so callers can keep using
// a null return as a format check; the page itself covers every version.
export const PI_WEB_UPDATE_GUIDE_URL = "https://aiti.pw/guide/update.html";

// The docs site is localized (Chinese at the root, English under /en), so the
// changelog URL follows the UI locale: any Chinese variant reads the root
// page, everything else the English one.
export const PI_WEB_CHANGELOG_URL = "https://aiti.pw/changelogs/";
export const PI_WEB_CHANGELOG_URL_EN = "https://aiti.pw/en/changelogs/";

export function getPiWebChangelogUrl(locale?: string | null): string {
  return String(locale ?? "").toLowerCase().startsWith("zh") ? PI_WEB_CHANGELOG_URL : PI_WEB_CHANGELOG_URL_EN;
}

// The pi runtime ships inside pi-web and cannot be upgraded on its own, so the
// runtime row's guide is the install page's "Pi runtime" section (same locale
// split as the changelog: zh at the root, en under /en).
export const PI_WEB_INSTALL_GUIDE_URL = "https://aiti.pw/guide/install.html#pi-runtime";
export const PI_WEB_INSTALL_GUIDE_URL_EN = "https://aiti.pw/en/guide/install.html#pi-runtime";

export function getPiWebInstallGuideUrl(locale?: string | null): string {
  return String(locale ?? "").toLowerCase().startsWith("zh") ? PI_WEB_INSTALL_GUIDE_URL : PI_WEB_INSTALL_GUIDE_URL_EN;
}

export function getPiWebUpdateGuideUrl(version: string): string | null {
  if (!parseAppVersion(version)) return null;
  return PI_WEB_UPDATE_GUIDE_URL;
}

// ---- Install-shape detection (pure decision part; the IO lives in
// app/api/app-update/route.ts and reuses bin/pi-web-update.js for npm kinds).

export interface AppInstallShape {
  hasReleaseTxt: boolean; // RELEASE.txt in pkgDir — written by release-archive installs only
  hasDockerEnv: boolean; // /.dockerenv present — running inside a container
  hasGitDir: boolean; // pkgDir/.git present — source checkout deployment
  npmKind: "global" | "bun-global" | "npx" | "other"; // bin/pi-web-update.js getInstallKind() result
}

export function resolveInstallMode(shape: AppInstallShape): AppInstallMode {
  if (shape.hasReleaseTxt) return "archive";
  if (shape.hasDockerEnv) return "docker";
  if (shape.hasGitDir) return "git";
  // A bun global install is the same self-updatable shape; the updater picks bun
  // as the package manager from the install location itself.
  if (shape.npmKind === "global" || shape.npmKind === "bun-global") return "npm-global";
  if (shape.npmKind === "npx") return "npx";
  return "other";
}

// Modes `pi-web update` can upgrade in place; the rest get manual guidance.
export function isSelfUpdatableMode(mode: AppInstallMode): boolean {
  return mode === "archive" || mode === "npm-global";
}

export function buildInstallInfo(shape: AppInstallShape): AppInstallInfo {
  const mode = resolveInstallMode(shape);
  return { supported: isSelfUpdatableMode(mode), mode };
}
