// Desktop update check/stage/status for the launcher.
//
// The model is the same one the pi-web host's update center uses
// (lib/desktop-update.ts, strategy plan §4.2.3): a channel manifest lists the
// launcher/shell versions plus per-platform assets, and two compat gates order
// a desktop update against a pi-web update. This module owns the local side:
// comparing versions, selecting the asset for this install shape, and staging a
// verified download. It never applies an update by itself - npm-global installs
// can run the package manager, every other shape gets the exact guide command.

import { createHash } from "node:crypto";
import { copyFileSync, createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { installModeOf } from "./desktop-identity.mjs";

export const DEFAULT_MANIFEST_URL = "https://aiti.pw/desktop.json";
export const NOTES_URL = "https://aiti.pw/changelogs/";
export const UPDATE_DIR = "update";

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-aiti\.(\d+))?$/;

/** dpkg-style fork version: X.Y.Z core, `-aiti.N` only breaks ties (same as lib/app-update.ts). */
export function parseVersion(version) {
  const match = VERSION_PATTERN.exec(String(version ?? ""));
  if (!match) return null;
  const parts = match.slice(1, 4).map(Number);
  if (!parts.every(Number.isSafeInteger)) return null;
  const fork = match[4] === undefined ? 0 : Number(match[4]);
  return Number.isSafeInteger(fork) ? { parts, fork } : null;
}

export function isNewerStableVersion(candidate, current) {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < a.parts.length; i += 1) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] > b.parts[i];
  }
  return a.fork > b.fork;
}

/** The version inside a floor like `>=0.22.0` / `^0.3.1` (same rule as the host). */
export function floorOf(range) {
  const match = /\d[\w.-]*/.exec(String(range ?? ""));
  return match ? match[0] : null;
}

/** Defensive manifest parse; anything else is "no manifest". */
export function parseManifest(raw) {
  if (!raw || typeof raw !== "object" || !raw.channels || typeof raw.channels !== "object") return null;
  const channels = {};
  for (const [name, value] of Object.entries(raw.channels)) {
    if (!value || typeof value !== "object") continue;
    const channel = {};
    for (const key of ["launcher", "shell", "minPiWeb"]) {
      if (typeof value[key] === "string") channel[key] = value[key];
    }
    if (value.assets && typeof value.assets === "object") {
      channel.assets = {};
      for (const [key, asset] of Object.entries(value.assets)) {
        if (!asset || typeof asset !== "object") continue;
        channel.assets[key] = {
          ...(typeof asset.url === "string" ? { url: asset.url } : {}),
          ...(typeof asset.sha256 === "string" ? { sha256: asset.sha256 } : {}),
        };
      }
    }
    channels[name] = channel;
  }
  return {
    channels,
    ...(typeof raw.notesUrl === "string" ? { notesUrl: raw.notesUrl } : {}),
  };
}

/** Read the channel manifest. file: is accepted for local packaging tests. */
export async function fetchManifest({ url = DEFAULT_MANIFEST_URL, timeoutMs = 5000 } = {}) {
  try {
    if (String(url).startsWith("file:")) {
      const manifest = parseManifest(JSON.parse(readFileSync(fileURLToPath(url), "utf8")));
      return { manifest, source: manifest ? "manifest" : "unavailable" };
    }
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { manifest: null, source: "unavailable" };
    const manifest = parseManifest(await response.json());
    return { manifest, source: manifest ? "manifest" : "unavailable" };
  } catch {
    return { manifest: null, source: "unavailable" };
  }
}

/** The manifest asset key for this machine and install shape. */
export function assetKeyFor({ platform = process.platform, arch = process.arch, installMode = "unknown" } = {}) {
  const format =
    { deb: "deb", rpm: "rpm", appimage: "appimage", nsis: "nsis", dmg: "dmg", archive: "tar.gz" }[installMode] ??
    (platform === "win32" ? "nsis" : platform === "darwin" ? "dmg" : "tar.gz");
  return `${platform}-${arch}-${format}`;
}

/** Pure decision: what the update center/CLI should say about this desktop. */
export function evaluateUpdate({
  manifest,
  channel = "stable",
  launcherVersion,
  shellVersion = null,
  installMode = "unknown",
  platform = process.platform,
  arch = process.arch,
  piWebVersion = null,
  minDesktop = null,
  manifestUrl = DEFAULT_MANIFEST_URL,
}) {
  const entry = manifest?.channels?.[channel] ?? null;
  const latest = entry?.launcher ?? null;
  const latestShell = entry?.shell ?? null;
  const updateAvailable = Boolean(launcherVersion && latest && isNewerStableVersion(latest, launcherVersion));
  const shellUpdateAvailable = Boolean(shellVersion && latestShell && isNewerStableVersion(latestShell, shellVersion));

  const piWebFloor = floorOf(entry?.minPiWeb);
  const desktopFloor = floorOf(minDesktop);
  const piWebMeetsDesktopMin = !piWebFloor || !piWebVersion || !isNewerStableVersion(piWebFloor, piWebVersion);
  const desktopMeetsPiWebMin = !desktopFloor || !launcherVersion || !isNewerStableVersion(desktopFloor, launcherVersion);

  const key = assetKeyFor({ platform, arch, installMode });
  const asset = entry?.assets?.[key] ?? null;
  const actions = updateAvailable || shellUpdateAvailable || !piWebMeetsDesktopMin || !desktopMeetsPiWebMin ? ["guide"] : [];

  return {
    manifestUrl,
    channel,
    current: launcherVersion ?? null,
    latest,
    updateAvailable,
    shell: { current: shellVersion, latest: latestShell, updateAvailable: shellUpdateAvailable },
    installMode,
    assetKey: key,
    asset,
    actions,
    notesUrl: manifest?.notesUrl ?? NOTES_URL,
    source: manifest ? "manifest" : "unavailable",
    compat: {
      piWebMeetsDesktopMin,
      desktopMeetsPiWebMin,
      requiredPiWeb: entry?.minPiWeb ?? null,
      requiredDesktop: minDesktop,
    },
  };
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Download + verify one asset into <stateDir>/update and record it. */
export async function stageUpdate({ asset, version, channel, assetKey, stateDir, timeoutMs = 120000 }) {
  if (!asset?.url || !asset?.sha256) throw new Error("this channel has no downloadable asset for this platform");
  const url = new URL(asset.url);
  if (url.protocol !== "https:" && url.protocol !== "file:") {
    throw new Error(`update assets must be https (got ${url.protocol})`);
  }
  const dir = join(stateDir, UPDATE_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = basename(url.pathname) || `pi-web-desktop-${version}`;
  const file = join(dir, name);
  const part = `${file}.part`;

  if (url.protocol === "file:") {
    copyFileSync(fileURLToPath(url), part);
  } else {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok || !response.body) throw new Error(`download failed: HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(part, { mode: 0o600 }));
  }

  const digest = sha256File(part);
  if (digest !== String(asset.sha256).toLowerCase()) {
    rmSync(part, { force: true });
    throw new Error(`sha256 mismatch for ${name}: expected ${asset.sha256}, got ${digest}`);
  }
  renameSync(part, file);
  const record = {
    version,
    channel,
    assetKey,
    url: asset.url,
    sha256: digest,
    file,
    stagedAt: new Date().toISOString(),
  };
  writeFileSync(join(dir, "update.json"), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return record;
}

export function readStaged(stateDir) {
  try {
    return JSON.parse(readFileSync(join(stateDir, UPDATE_DIR, "update.json"), "utf8"));
  } catch {
    return null;
  }
}

export function clearStaged(stateDir) {
  rmSync(join(stateDir, UPDATE_DIR), { recursive: true, force: true });
}

/**
 * Apply a staged update. npm/bun global installs can run the package manager;
 * every other shape prints the exact command (no privilege escalation, no
 * replacing the running binary).
 */
export function applyUpdate({ record, installMode, log = console.log }) {
  if (installMode === "npm-global" || installMode === "bun-global") {
    const manager = installMode === "bun-global" ? "bun" : "npm";
    const args =
      manager === "bun"
        ? ["install", "-g", "--trust", `@aiti-ai/pi-web-desktop@${record.version}`]
        : ["install", "-g", `@aiti-ai/pi-web-desktop@${record.version}`];
    log(`running ${manager} ${args.join(" ")}`);
    const result = spawnSync(manager, args, { stdio: "inherit", windowsHide: true });
    return result.status ?? 1;
  }
  const guides = {
    deb: `sudo dpkg -i ${record.file}`,
    rpm: `sudo rpm -U ${record.file}`,
    appimage: `chmod +x ${record.file} && mv ${record.file} <your AppImage path>`,
    "tar.gz": `sudo tar -C / -xzf ${record.file}`,
    archive: `sudo tar -C / -xzf ${record.file}`,
    nsis: `run the installer: ${record.file}`,
    dmg: `open ${record.file} and drag pi-web-desktop into Applications`,
    repo: "update the checkout with git, then rebuild",
  };
  log(`manual update (${installMode}): ${guides[installMode] ?? `see ${NOTES_URL}`}`);
  return 0;
}

/** Install shape + the identity pieces the CLI needs, without starting a server. */
export function desktopUpdateContext({ launcherPath, repoRoot, platform = process.platform, arch = process.arch, env = process.env }) {
  return {
    installMode: installModeOf(launcherPath, { repoRoot }),
    platform,
    arch,
    channel: env.PI_WEB_DESKTOP_CHANNEL || "stable",
    manifestUrl: env.AITI_DESKTOP_MANIFEST_URL || DEFAULT_MANIFEST_URL,
  };
}

function launcherVersion() {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

/** The shell's version from the installed layout, the repo build or the env override. */
export function shellVersionAt({ launcherDir, integrationsDir, env = process.env, run = spawnSync }) {
  const candidates = [
    env.AITI_DESKTOP_WIDGET_BIN,
    join(launcherDir, "aiti-desktop-widget"),
    integrationsDir && join(integrationsDir, "aiti-desktop-widget", "target", "release", "aiti-desktop-widget"),
  ].filter(Boolean);
  for (const binary of candidates) {
    const result = run(binary, ["--version"], { encoding: "utf8", timeout: 5000 });
    const match = /aiti-desktop-widget\s+(\S+)/.exec(String(result.stdout || ""));
    if (match) return match[1];
  }
  return null;
}

function piWebPackage(repoRoot) {
  const dir = process.env.PI_WEB_PKG_DIR || repoRoot;
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

/** check | stage | status | clear | apply, printing JSON where it is a report. */
export async function runUpdateCommand(options, { stateDir, launcherPath, repoRoot, log = console.log }) {
  const context = desktopUpdateContext({ launcherPath, repoRoot });
  const channel = options.updateChannel || context.channel;
  const manifestUrl = options.updateManifest || context.manifestUrl;
  const launcherDir = dirname(dirname(fileURLToPath(import.meta.url))); // src/update.mjs → package root
  const pkg = piWebPackage(repoRoot);
  const desktopFloor = pkg?.desktopCompat?.launcher ?? null;

  if (options.updateStatus) {
    log(JSON.stringify(readStaged(stateDir) ?? null, null, 2));
    return 0;
  }
  if (options.updateClear) {
    clearStaged(stateDir);
    log("cleared staged desktop update");
    return 0;
  }
  if (options.updateApply) {
    const record = readStaged(stateDir);
    if (!record) throw new Error("nothing staged; run --update-stage first");
    return applyUpdate({ record, installMode: context.installMode, log });
  }

  const { manifest, source } = await fetchManifest({ url: manifestUrl });
  const evaluation = evaluateUpdate({
    manifest,
    channel,
    launcherVersion: launcherVersion(),
    shellVersion: shellVersionAt({
      launcherDir,
      integrationsDir: join(repoRoot, "integrations"),
    }),
    installMode: context.installMode,
    platform: context.platform,
    arch: context.arch,
    piWebVersion: pkg?.version ?? null,
    minDesktop: desktopFloor,
    manifestUrl,
  });
  Object.assign(evaluation, { source });

  if (options.updateCheck) {
    log(JSON.stringify(evaluation, null, 2));
    return 0;
  }
  if (options.updateStage) {
    if (!evaluation.latest) throw new Error(`no launcher version in channel ${channel} (source: ${source})`);
    if (!evaluation.updateAvailable && !evaluation.shell.updateAvailable) {
      log(`already up to date: launcher ${evaluation.current}, shell ${evaluation.shell.current}`);
      return 0;
    }
    const record = await stageUpdate({
      asset: evaluation.asset,
      version: evaluation.latest,
      channel,
      assetKey: evaluation.assetKey,
      stateDir,
    });
    log(JSON.stringify(record, null, 2));
    return 0;
  }
  throw new Error("no update action selected");
}
