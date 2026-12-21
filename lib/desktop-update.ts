// Desktop app identity and update evaluation for the update center.
//
// The pi-web-desktop launcher starts the server with a few PI_WEB_DESKTOP_*
// variables (its version, the shell's, the install form, the channel and the
// pi-web floor it declares). A server not started that way has no desktop
// identity and the update center simply does not show the desktop section.
// Everything here is pure so the compat gates can be unit-tested.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isNewerStableVersion } from "@/lib/app-update";

export type DesktopInstallMode = "repo" | "npm-global" | "bun-global" | "deb" | "rpm" | "appimage" | "nsis" | "dmg" | "archive" | "unknown";

export const DESKTOP_INSTALL_MODES: DesktopInstallMode[] = ["repo", "npm-global", "bun-global", "deb", "rpm", "appimage", "nsis", "dmg", "archive", "unknown"];

export interface DesktopIdentity {
  /** The server was started by the pi-web-desktop launcher. */
  present: boolean;
  /** The install was found by probing well-known paths (server not started by
   * the launcher — systemd dev, a manual \`pi-web start\`). */
  detected?: boolean;
  /** Launcher script path of a detected install (lets the update verbs run). */
  launcherPath?: string;
  launcherVersion: string | null;
  shellVersion: string | null;
  installMode: DesktopInstallMode;
  channel: string;
  /** pi-web floor the launcher declares (`desktopCompat.piWeb` in its package.json). */
  minPiWeb: string | null;
}

/** Read the identity the launcher injected into the server environment. */
export function readDesktopIdentity(env: NodeJS.ProcessEnv = process.env): DesktopIdentity {
  const text = (name: string) => (env[name] ?? "").trim();
  const version = text("PI_WEB_DESKTOP_VERSION");
  const installMode = text("PI_WEB_DESKTOP_INSTALL") as DesktopInstallMode;
  return {
    present: version !== "",
    launcherVersion: version || null,
    shellVersion: text("PI_WEB_DESKTOP_SHELL") || null,
    installMode: DESKTOP_INSTALL_MODES.includes(installMode) ? installMode : "unknown",
    channel: text("PI_WEB_DESKTOP_CHANNEL") || "stable",
    minPiWeb: text("PI_WEB_DESKTOP_MIN_PIWEB") || null,
  };
}

/** The desktop launcher floor this pi-web build declares, if any:
 *  `desktopCompat.launcher` in the running package.json. */
export function readPiWebMinDesktop(pkgDir = process.env.PI_WEB_PKG_DIR || process.cwd()): string | null {
  try {
    if (!existsSync(join(pkgDir, "package.json"))) return null;
    const parsed = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { desktopCompat?: { launcher?: string } };
    return typeof parsed.desktopCompat?.launcher === "string" ? parsed.desktopCompat.launcher.trim() : null;
  } catch {
    return null;
  }
}

export interface DesktopManifestAsset { url?: string; sha256?: string }

export interface DetectedDesktopInstall extends DesktopIdentity {
  detected: true;
  launcherPath: string;
}

/** Probe well-known install layouts for a desktop app that exists on this
 * machine even though the server was not started by its launcher (a systemd
 * dev service, a manual \`pi-web start\`). Best-effort: nothing found → null. */
export function detectInstalledDesktop({
  env = process.env,
  exists = existsSync,
  read = (p: string) => readFileSync(p, "utf8"),
  run,
  platform = process.platform,
  candidates,
}: {
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  read?: (path: string) => string;
  run?: (file: string, args: string[]) => { stdout?: string };
  platform?: string;
  candidates?: { mode: DesktopInstallMode; dir: string }[];
} = {}): DetectedDesktopInstall | null {
  const home = env.HOME ?? env.USERPROFILE ?? "";
  const scoped = (dir: string) => join(dir, "@aiti-ai", "pi-web-desktop");
  const allCandidates: { mode: DesktopInstallMode; dir: string }[] = [
    ...(platform === "win32"
      ? [{ mode: "nsis" as DesktopInstallMode, dir: join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "pi-web-desktop") }]
      : []),
    { mode: "deb", dir: "/usr/lib/pi-web-desktop" },
    { mode: "npm-global", dir: "/usr/local/lib/node_modules/@aiti-ai/pi-web-desktop" },
    { mode: "npm-global", dir: scoped(join(home, ".local", "lib", "node_modules")) },
    { mode: "bun-global", dir: scoped(join(home, ".bun", "install", "global", "node_modules")) },
  ];
  for (const candidate of candidates ?? allCandidates) {
    const pkgPath = join(candidate.dir, "package.json");
    if (!exists(pkgPath)) continue;
    let launcherVersion: string | null = null;
    let minPiWeb: string | null = null;
    try {
      const parsed = JSON.parse(read(pkgPath)) as { version?: string; desktopCompat?: { piWeb?: string } };
      launcherVersion = typeof parsed.version === "string" ? parsed.version : null;
      minPiWeb = typeof parsed.desktopCompat?.piWeb === "string" ? parsed.desktopCompat.piWeb : null;
    } catch {
      /* unreadable package.json: still present, versions unknown */
    }
    let shellVersion: string | null = null;
    const shell = join(candidate.dir, "aiti-desktop-widget");
    if (run && exists(shell)) {
      const result = run(shell, ["--version"]);
      const match = /aiti-desktop-widget\s+(\S+)/.exec(String(result?.stdout || ""));
      shellVersion = match ? match[1] : null;
    }
    return {
      present: true,
      detected: true,
      launcherVersion,
      shellVersion,
      installMode: candidate.mode,
      channel: "stable",
      minPiWeb,
      launcherPath: join(candidate.dir, "bin", "pi-web-desktop.mjs"),
    };
  }
  return null;
}

export interface DesktopManifestChannel {
  launcher?: string;
  shell?: string;
  /** pi-web this desktop build needs. */
  minPiWeb?: string;
  assets?: Record<string, DesktopManifestAsset>;
}

export interface DesktopManifest {
  channels?: Record<string, DesktopManifestChannel>;
  notesUrl?: string;
}

/** aiti.pw/desktop.json, defensively. Null when it is not a manifest. */
export function parseDesktopManifest(raw: unknown): DesktopManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as { channels?: unknown; notesUrl?: unknown };
  const channels: Record<string, DesktopManifestChannel> = {};
  if (source.channels && typeof source.channels === "object") {
    for (const [name, value] of Object.entries(source.channels as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const channel = value as Record<string, unknown>;
      channels[name] = {
        ...(typeof channel.launcher === "string" ? { launcher: channel.launcher } : {}),
        ...(typeof channel.shell === "string" ? { shell: channel.shell } : {}),
        ...(typeof channel.minPiWeb === "string" ? { minPiWeb: channel.minPiWeb } : {}),
        ...(channel.assets && typeof channel.assets === "object" ? { assets: channel.assets as Record<string, DesktopManifestAsset> } : {}),
      };
    }
  }
  return { channels, ...(typeof source.notesUrl === "string" ? { notesUrl: source.notesUrl } : {}) };
}

export interface ResolvedDesktopChannel {
  entry: DesktopManifestChannel | null;
  /** The channel the entry actually came from (may be a fallback). */
  channel: string;
}

/** The manifest entry to compare an install against.
 *  A `stable` install falls back to `next` when the manifest has no stable
 *  channel: before 1.0 every desktop build ships on `next`, and showing no
 *  update at all is worse than showing the pre-release line. Any other
 *  missing channel stays missing. */
export function resolveDesktopChannel(manifest: DesktopManifest | null, channel: string): ResolvedDesktopChannel {
  const direct = manifest?.channels?.[channel] ?? null;
  if (direct) return { entry: direct, channel };
  const fallback = channel === "stable" ? manifest?.channels?.next ?? null : null;
  return fallback ? { entry: fallback, channel: "next" } : { entry: null, channel };
}

export interface DesktopCompat {
  /** This pi-web meets the floor the running desktop declares. */
  piWebMeetsDesktopMin: boolean;
  /** The running desktop meets the floor this pi-web build declares. */
  desktopMeetsPiWebMin: boolean;
  requiredDesktop: string | null;
  requiredPiWeb: string | null;
}

export interface DesktopUpdateResponse {
  supported: boolean;
  reason?: string;
  current: string | null;
  latest: string | null;
  updateAvailable: boolean;
  shell: { current: string | null; latest: string | null; updateAvailable: boolean };
  installMode: DesktopInstallMode | null;
  channel: string;
  /** The install was found by path probing, not inherited from the launch. */
  detected?: boolean;
  /** Fixed verbs the UI may offer; never a free-form command. */
  actions: string[];
  notesUrl: string | null;
  source: "manifest" | "unavailable" | "skipped";
  compat: DesktopCompat | null;
  /** A package the launcher already downloaded and verified. */
  staged: StagedDesktopUpdate | null;
  error?: string;
}

export interface StagedDesktopUpdate {
  version: string;
  sha256: string;
  file: string;
  channel?: string;
  assetKey?: string;
  stagedAt?: string;
}

/** The launcher's per-user state root when it did not hand us one. Mirrors
 *  desktopStateDir() in the desktop launcher: the server was not started by it
 *  (systemd, a manual `pi-web start`), but a detected install keeps its staged
 *  update under the same default. */
export function defaultDesktopStateDir(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string | null {
  const home = env.HOME ?? env.USERPROFILE ?? "";
  if (platform === "win32") {
    const local = env.LOCALAPPDATA ?? (home ? join(home, "AppData", "Local") : "");
    return local ? join(local, "pi-web-desktop") : null;
  }
  if (platform === "darwin") return home ? join(home, "Library", "Application Support", "pi-web-desktop") : null;
  const state = env.XDG_STATE_HOME ?? (home ? join(home, ".local", "state") : "");
  return state ? join(state, "pi-web-desktop") : null;
}

/** The launcher's staged update record (it owns the state dir and the sha256). */
export function readStagedDesktopUpdate(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): StagedDesktopUpdate | null {
  const stateDir = (env.PI_WEB_DESKTOP_STATE_DIR ?? "").trim() || defaultDesktopStateDir(env, platform);
  if (!stateDir) return null;
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, "update", "update.json"), "utf8")) as Record<string, unknown>;
    if (typeof raw.version !== "string" || typeof raw.file !== "string" || typeof raw.sha256 !== "string") return null;
    return {
      version: raw.version,
      sha256: raw.sha256,
      file: raw.file,
      ...(typeof raw.channel === "string" ? { channel: raw.channel } : {}),
      ...(typeof raw.assetKey === "string" ? { assetKey: raw.assetKey } : {}),
      ...(typeof raw.stagedAt === "string" ? { stagedAt: raw.stagedAt } : {}),
    };
  } catch {
    return null; // no staged update, or a torn/invalid record
  }
}

export const DESKTOP_NOT_STARTED_REASON = "not-started-by-desktop";

/** The version inside a floor like `>=0.22.0` / `^0.3.1` / `0.22.0`. */
export function floorOf(range: string | null): string | null {
  const match = /\d[\w.-]*/.exec(String(range ?? ""));
  return match ? match[0] : null;
}

export function desktopNotStarted(): DesktopUpdateResponse {
  return {
    supported: false,
    reason: DESKTOP_NOT_STARTED_REASON,
    current: null,
    latest: null,
    updateAvailable: false,
    shell: { current: null, latest: null, updateAvailable: false },
    installMode: null,
    channel: "stable",
    actions: [],
    notesUrl: null,
    source: "skipped",
    compat: null,
    staged: null,
  };
}

/**
 * Decide what the update center should say about the desktop app.
 *  - launcher/shell updates come from the channel the launcher runs (stable by default);
 *  - two compat gates: the desktop's declared pi-web floor vs the running pi-web,
 *    and this pi-web build's declared desktop floor vs the running launcher;
 *  - a gate that fails orders the updates ("desktop first" / "pi-web first") and
 *    the only verb offered in this iteration is `guide` (open the notes); staging
 *    and applying desktop updates is a later step.
 */
export function evaluateDesktopUpdate({
  identity,
  manifest,
  currentPiWeb,
  piWebMinDesktop,
  source,
  staged = null,
}: {
  identity: DesktopIdentity;
  manifest: DesktopManifest | null;
  currentPiWeb: string;
  piWebMinDesktop: string | null;
  source: DesktopUpdateResponse["source"];
  staged?: StagedDesktopUpdate | null;
}): DesktopUpdateResponse {
  if (!identity.present) return desktopNotStarted();
  const resolved = resolveDesktopChannel(manifest, identity.channel);
  const latestLauncher = resolved.entry?.launcher ?? null;
  const latestShell = resolved.entry?.shell ?? null;
  const updateAvailable = Boolean(identity.launcherVersion && latestLauncher && isNewerStableVersion(latestLauncher, identity.launcherVersion));
  const shellUpdateAvailable = Boolean(identity.shellVersion && latestShell && isNewerStableVersion(latestShell, identity.shellVersion));

  const piWebFloor = floorOf(identity.minPiWeb);
  const desktopFloor = floorOf(piWebMinDesktop);
  const piWebMeetsDesktopMin = !piWebFloor || !currentPiWeb || !isNewerStableVersion(piWebFloor, currentPiWeb);
  const desktopMeetsPiWebMin = !desktopFloor || !identity.launcherVersion || !isNewerStableVersion(desktopFloor, identity.launcherVersion);
  const compat: DesktopCompat = { piWebMeetsDesktopMin, desktopMeetsPiWebMin, requiredDesktop: piWebMinDesktop, requiredPiWeb: identity.minPiWeb };
  // A staged package at or below the installed version is consumed: the user
  // already installed it (a deb is installed by hand), so keep offering
  // "Apply" would be a loop with no effect.
  const pendingStaged = staged && identity.launcherVersion && !isNewerStableVersion(staged.version, identity.launcherVersion) ? null : staged;
  // Fixed verbs only. stage = the launcher can fetch the asset; apply = a
  // verified package is already staged; guide = the release notes.
  const actions = [
    ...(updateAvailable || shellUpdateAvailable ? ["stage"] : []),
    ...(pendingStaged ? ["apply"] : []),
    ...(updateAvailable || !piWebMeetsDesktopMin || !desktopMeetsPiWebMin ? ["guide"] : []),
  ];
  return {
    supported: true,
    current: identity.launcherVersion,
    latest: latestLauncher,
    updateAvailable,
    shell: { current: identity.shellVersion, latest: latestShell, updateAvailable: shellUpdateAvailable },
    installMode: identity.installMode,
    channel: resolved.channel,
    detected: identity.detected === true ? true : undefined,
    actions,
    notesUrl: manifest?.notesUrl ?? null,
    source,
    compat,
    staged: pendingStaged,
  };
}
