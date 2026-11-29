"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { execFileSync, spawn, spawnSync } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");

const NPM_LATEST_URL = "https://registry.npmjs.org/@aiti-ai%2Fpi-web/latest";
const FETCH_TIMEOUT_MS = 10_000;
// npm ≥11.16 gates install scripts behind an allowScripts approval; without an
// explicit allowlist pi-web's own postinstall (terminal prep + patch-package)
// silently doesn't run. Older npm ignores the flag.
// `--allow-scripts` is a list-valued option: always use `=...` AFTER the
// positional spec. A bare flag swallows the spec (npm installs the cwd instead)
// or the next flag, producing obscure npm errors.
const ALLOW_SCRIPTS = "@aiti-ai/pi-web";
const MANUAL_COMMAND = `npm install -g @aiti-ai/pi-web@latest --allow-scripts=${ALLOW_SCRIPTS}`;

function npmInstallArgs(spec) {
  return ["install", "-g", spec, `--allow-scripts=${ALLOW_SCRIPTS}`];
}
const DEFAULT_RELEASE_REPO = "aiti-ai/aiti-ai";
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000; // universal archives are ~106-124 MB

// Port of lib/app-update.ts (bin cannot import TypeScript).
// Fork version scheme (Debian/Ubuntu style): "0.15.7" (legacy) / "0.16.0-aiti.1" (fork build
// of upstream 0.16.0, rebuilds -aiti.2 …). Tags/npm share the same string as `v<version>`.
// Ordering is dpkg-style: the X.Y.Z core dominates; the suffix only breaks ties against the
// bare version ("0.16.0-aiti.1" > "0.16.0" — NOT semver prerelease ordering; we own every consumer).
const APP_VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-aiti\.(\d+))?$/;

function parseAppVersion(version) {
  const match = APP_VERSION_PATTERN.exec(version);
  if (!match) return null;
  const parts = match.slice(1, 4).map(Number);
  if (!parts.every(Number.isSafeInteger)) return null;
  const forkRaw = match[4];
  const fork = forkRaw === undefined ? 0 : Number(forkRaw);
  return Number.isSafeInteger(fork) ? { parts, fork } : null;
}

// Kept as parseStableVersion for the exported name stability; accepts bare and fork-suffixed.
function parseStableVersion(version) {
  return parseAppVersion(version);
}

function isNewerStableVersion(candidate, current) {
  const candidateParsed = parseAppVersion(candidate);
  const currentParsed = parseAppVersion(current);
  if (!candidateParsed || !currentParsed) return false;
  for (let index = 0; index < candidateParsed.parts.length; index += 1) {
    if (candidateParsed.parts[index] !== currentParsed.parts[index]) {
      return candidateParsed.parts[index] > currentParsed.parts[index];
    }
  }
  // Same upstream core — fork build suffix decides ("-aiti.2" > "-aiti.1" > bare).
  return candidateParsed.fork > currentParsed.fork;
}

async function fetchLatestVersion() {
  const response = await fetch(NPM_LATEST_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);
  const { version } = await response.json();
  if (typeof version !== "string" || !parseStableVersion(version)) {
    throw new Error("npm registry returned an invalid version");
  }
  return version;
}

// npm's own CLI script run through this node, so no shell is needed on
// Windows (same lookup as lib/node-cli.ts). null: no way to run npm safely.
function findNpmInvocation(args, nodeDir = path.dirname(process.execPath), platform = process.platform, exists = fs.existsSync) {
  for (const script of [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ]) {
    if (exists(script)) return { command: process.execPath, args: [script, ...args] };
  }
  return platform === "win32" ? null : { command: "npm", args };
}

function realpathOrSelf(target, realpath = fs.realpathSync) {
  try {
    return realpath(target);
  } catch {
    return path.resolve(target);
  }
}

// "global": pkgDir is <npm root -g>/@aiti-ai/pi-web; "npx": an npx cache; else "other".
function getInstallKind({ pkgDir, npmRoot, realpath = fs.realpathSync }) {
  const realPkgDir = realpathOrSelf(pkgDir, realpath);
  if (realPkgDir.split(/[\\/]/).includes("_npx")) return "npx";
  if (!npmRoot) return "other";
  const inGlobalRoot =
    path.basename(realPkgDir) === "pi-web" &&
    path.basename(path.dirname(realPkgDir)) === "@aiti-ai" &&
    realpathOrSelf(path.dirname(path.dirname(realPkgDir)), realpath) === realpathOrSelf(npmRoot, realpath);
  return inGlobalRoot ? "global" : "other";
}

function getGlobalNpmRoot() {
  const invocation = findNpmInvocation(["root", "-g"]);
  if (!invocation) return null;
  try {
    return execFileSync(invocation.command, invocation.args, { encoding: "utf8", timeout: 30_000 }).trim();
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// npm's install failure modes on Windows: the package directory is still open
// in some process (EBUSY / "resource busy or locked"), or a file in it is held
// (EPERM). Only these are worth retrying — a 404 or a bad spec is not.
const LOCK_ERROR_PATTERN = /EBUSY|EPERM|resource busy|being used by another process/i;
const LOCK_RETRY_DELAYS_MS = [1_500, 3_000, 6_000];

// Run npm once, forwarding its output live. The tail is kept so the retry loop
// can tell a lock failure from a real install error (npm prints progress and
// errors on the same streams).
function spawnNpmOnce(invocation, {
  spawnChild = spawn,
  stdout = process.stdout,
  stderr = process.stderr,
  tailLimit = 8_000,
} = {}) {
  return new Promise((resolve) => {
    let tail = "";
    const collect = (target) => (chunk) => {
      target.write(chunk);
      tail = (tail + chunk).slice(-tailLimit);
    };
    let child;
    try {
      child = spawnChild(invocation.command, invocation.args, { stdio: ["inherit", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: 1, output: error.message });
      return;
    }
    for (const [stream, target] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      if (!stream) continue;
      stream.setEncoding?.("utf8");
      stream.on("data", collect(target));
    }
    child.on("error", (error) => resolve({ code: 1, output: `${tail}\n${error.message}` }));
    child.on("close", (code) => resolve({ code: code === null ? 1 : code, output: tail }));
  });
}

async function runNpmInstall(version, {
  platform = process.platform,
  spawnChild = spawn,
  wait = sleep,
  retryDelaysMs = LOCK_RETRY_DELAYS_MS,
  log = console.log,
  ...io
} = {}) {
  const invocation = findNpmInvocation(npmInstallArgs(`@aiti-ai/pi-web@${version}`));
  if (!invocation) return null;
  // Windows only: a directory that a process just released can stay locked for
  // a moment (killed server, antivirus scan), so retry a few times before
  // reporting the failure.
  const attempts = platform === "win32" ? retryDelaysMs.length + 1 : 1;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const { code, output } = await spawnNpmOnce(invocation, { spawnChild, ...io });
    if (code === 0) return 0;
    if (attempt === attempts || !LOCK_ERROR_PATTERN.test(output)) return 1;
    const delay = retryDelaysMs[attempt - 1];
    log(`npm could not replace the install (files still locked); retrying in ${Math.round(delay / 1_000)} s (${attempt}/${attempts - 1}) ...`);
    await wait(delay);
  }
  return 1;
}

// ---- Windows: who still holds the install directory ----------------------
//
// npm replaces a global package by renaming the old directory aside first;
// Windows refuses that rename (EBUSY) while any process still has a file open
// underneath. Run records only cover servers this CLI started, so also ask the
// OS for every command line that mentions the install directory: a detached
// agent wrapper, a managed service, or a stray terminal would otherwise show
// up as a bare EBUSY.
function listWindowsProcesses({ spawnSync: run = spawnSync } = {}) {
  // The payload leaves PowerShell base64-encoded: Win32 command lines contain
  // user names and install paths that may be non-ASCII, and PowerShell 5.1
  // writes redirected output in the OEM code page, which a JSON read as UTF-8
  // would silently corrupt (and then miss the very holder we are looking for).
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$json = Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress",
    "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))",
  ].join("; ");
  const result = run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") return [];
  try {
    const decoded = Buffer.from(result.stdout.trim(), "base64").toString("utf8");
    const rows = JSON.parse(decoded);
    return Array.isArray(rows) ? rows : [rows];
  } catch {
    return [];
  }
}

// Split a Windows command line into argv-like tokens (quotes group, spaces
// separate). Only used to decide whether a token IS a path inside the install
// directory — a script that merely mentions the path ("$pkg='C:\\...'")
// stays one token and must not count as a holder.
function splitCommandLine(command) {
  const tokens = [];
  let current = "";
  let quoted = false;
  for (const char of command) {
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && (char === " " || char === "\t")) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

function commandUsesDir(command, needle) {
  return splitCommandLine(command).some((token) => {
    const normalized = token.replace(/\//g, "\\").toLowerCase();
    return normalized === needle || normalized.startsWith(`${needle}\\`);
  });
}

function findInstallHolders(pkgDir, {
  platform = process.platform,
  spawnSync: run = spawnSync,
  selfPid = process.pid,
} = {}) {
  if (platform !== "win32") return [];
  // Compare the way Windows resolves paths: absolute, backslashes, case-insensitive.
  const needle = pkgDir.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
  if (!needle) return [];
  const holders = [];
  for (const row of listWindowsProcesses({ spawnSync: run })) {
    const pid = Number(row?.ProcessId);
    const command = typeof row?.CommandLine === "string" ? row.CommandLine : "";
    // Only this process is exempt: the parent (a shell, or a future
    // server-initiated update) can hold the directory just like anyone else.
    if (!Number.isInteger(pid) || pid === selfPid || !command) continue;
    if (!commandUsesDir(command, needle)) continue;
    holders.push({ pid, name: typeof row.Name === "string" ? row.Name : "?", command });
  }
  return holders;
}

// Whether `child` is `parent` or sits underneath it, using the platform's
// separator rules (Windows is case-insensitive and accepts both separators).
function isInsideDir(parent, child, { platform = process.platform } = {}) {
  const normalize = (value) => {
    const resolved = path.resolve(value).replace(/[\\/]+$/, "");
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const root = normalize(parent);
  const target = normalize(child);
  if (!root) return false;
  if (target === root) return true;
  const separators = platform === "win32" ? ["\\", "/"] : [path.sep];
  return separators.some((separator) => target.startsWith(`${root}${separator}`));
}

// A shell whose working directory is inside the package directory keeps
// Windows from renaming it — and the shell that started this process holds the
// same cwd, so chdir-ing this process alone would not help. Refuse early with
// something the user can act on instead of npm's bare EBUSY.
function refuseWhenShellInsideInstall(pkgDir, {
  platform = process.platform,
  cwd = process.cwd(),
  error = console.error,
} = {}) {
  if (platform !== "win32" || !isInsideDir(pkgDir, cwd, { platform })) return false;
  error(
    `Your shell is inside the install directory (${cwd}).\n`
      + "Windows cannot replace a directory that a process is working in."
      + " Change to another directory and run `pi-web update` again.",
  );
  return true;
}

function formatHolder({ pid, name, command }) {
  return `  pid ${pid}  ${name}  ${command.length > 200 ? `${command.slice(0, 197)}...` : command}`;
}

function refuseWhenInstallDirInUse(pkgDir, { error, findHolders = findInstallHolders } = {}) {
  const holders = findHolders(pkgDir);
  if (holders.length === 0) return false;
  error(
    "The install directory is still in use (Windows keeps it locked while these processes run):\n"
      + holders.map(formatHolder).join("\n")
      + "\nClose them, then run `pi-web update` again. `pi-web stop` only stops servers this CLI started;"
      + " detached agent sessions and externally managed services have to be stopped their own way.",
  );
  return true;
}

// The version actually on disk after an install. Returns null when package.json
// cannot be read (unusual layouts), so callers can skip the comparison.
function readInstalledVersion(pkgDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

// ---- install channels ----------------------------------------------------
//
// npm global installs and release-archive installs (install.sh / install.ps1
// into ~/.aiti or %LOCALAPPDATA%\aiti) both provide `pi-web update`. RELEASE.txt
// is written by scripts/build-release-archive.mjs into the archive app dir and
// never shipped in the npm package, so its presence marks the archive channel.

function isArchiveInstall(pkgDir, exists = fs.existsSync) {
  return exists(path.join(pkgDir, "RELEASE.txt"));
}

// ---- archive channel: release sources (GitHub primary, Gitee fallback) ----

// ---- staged release channels ----
// Publishing never claims latest; promote-release flips stable after verification.
// resolveChannelTag reads aiti.pw/releases.json (CN-reachable, no API quota):
//   stable (default)       → the verified/promoted release
//   next (AITI_CHANNEL=next) → the published-but-unverified build
// The resolved tag pins the registry query (releases/tags/<tag>) so assets keep
// working on both GitHub and Gitee; when aiti.pw is unreachable, the registries'
// own latest is the fallback (which equals stable after promotion).
const RELEASES_JSON_URL = "https://aiti.pw/releases.json";

async function resolveChannelTag({ fetchJson: fetchJsonDep = fetchJson, env = process.env } = {}) {
  const channel = String(env.AITI_CHANNEL || "stable").toLowerCase();
  let data;
  try {
    data = await fetchJsonDep(RELEASES_JSON_URL);
  } catch {
    return null; // aiti.pw unreachable → registry latest fallback
  }
  const entry = channel === "next" ? data?.channels?.next : data?.channels?.stable;
  const tag = typeof entry?.tag === "string" ? entry.tag : "";
  return tag.startsWith("v") ? { tag, channel } : null;
}

function releaseSources(env = process.env, tag = "") {
  const ghRepo = env.AITI_RELEASE_REPO || DEFAULT_RELEASE_REPO;
  const geRepo = env.AITI_GITEE_REPO || DEFAULT_RELEASE_REPO;
  const mirror = (env.AITI_MIRROR || "auto").toLowerCase();
  const suffix = tag ? `/tags/${tag}` : "/latest";
  const github = { id: `GitHub (${ghRepo})`, url: `https://api.github.com/repos/${ghRepo}/releases${suffix}` };
  const gitee = { id: `Gitee (${geRepo})`, url: `https://gitee.com/api/v5/repos/${geRepo}/releases${suffix}` };
  if (mirror === "github") return [github];
  if (mirror === "gitee") return [gitee];
  return [github, gitee];
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "pi-web-update" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function defaultFetchBuffer(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "pi-web-update" },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function fetchLatestArchiveRelease({ fetchJson: fetchJsonDep = fetchJson, env = process.env, tag: pinnedTag } = {}) {
  let lastError;
  const pick = async (source) => {
    const release = await fetchJsonDep(source.url);
    const tag = typeof release?.tag_name === "string" ? release.tag_name : "";
    if (!tag.startsWith("v") || !Array.isArray(release.assets)) {
      throw new Error("release payload missing tag_name/assets");
    }
    return { source: source.id, tag, assets: release.assets };
  };
  const refused = typeof pinnedTag === "string" ? pinnedTag.trim() : "";
  if (refused) {
    // `pi-web update --download --to <version>`: query that exact release, no
    // channel resolution — a pinned target must never be silently replaced.
    if (!/^v\d+\.\d+\.\d+(?:-aiti\.\d+)?$/.test(refused)) throw new Error(`invalid release tag: ${refused}`);
    for (const source of releaseSources(env, refused)) {
      try {
        return await pick(source);
      } catch (fetchError) {
        lastError = fetchError;
      }
    }
    throw lastError ?? new Error(`release ${refused} not found on any release source`);
  }
  const channel = await resolveChannelTag({ fetchJson: fetchJsonDep, env });
  if (channel) {
    for (const source of releaseSources(env, channel.tag)) {
      try {
        return await pick(source);
      } catch (fetchError) {
        lastError = fetchError;
      }
    }
    if (channel.channel === "next") {
      // Opted into the testing build — do not silently downgrade to stable.
      throw lastError ?? new Error(`next channel (${channel.tag}) not found on any release source`);
    }
    // stable fell through (e.g. aiti.pw caches a tag the registries don't expose
    // yet, or the pinned query failed everywhere) → plain latest below
  }
  for (const source of releaseSources(env)) {
    try {
      return await pick(source);
    } catch (fetchError) {
      lastError = fetchError;
    }
  }
  throw lastError ?? new Error("no release source configured");
}

// Asset naming must match scripts/build-release-archive.mjs: one universal
// archive covers every OS/arch (native binaries either dropped or shipped for
// all platforms). win32 keeps its short name ("win").
function releasePlatform(platform = process.platform) {
  return platform === "win32" ? "win" : platform;
}

function archiveAssetName(tag, { platform = process.platform, arch = process.arch } = {}) {
  const ext = platform === "win32" ? "zip" : "tar.gz";
  return `aiti-web-${tag}-universal.${ext}`;
}

function findAsset(assets, name) {
  return assets.find((asset) => asset?.name === name && typeof asset.browser_download_url === "string") ?? null;
}

// Mirrors the installers: hosts with per-file caps (Gitee: 100 MB) publish
// <name>.part-1..N plus a tiny <name>.split manifest holding the part count.
async function downloadArchiveAsset(assets, name, dest, { fetchBuffer: fetch = defaultFetchBuffer } = {}) {
  const splitAsset = findAsset(assets, `${name}.split`);
  if (splitAsset) {
    const manifest = (await fetch(splitAsset.browser_download_url)).toString("utf8");
    const parts = Number.parseInt(manifest.replace(/\D/g, ""), 10);
    if (!parts || parts < 1) throw new Error(`invalid split manifest for ${name}`);
    const chunks = [];
    for (let index = 1; index <= parts; index += 1) {
      const part = findAsset(assets, `${name}.part-${index}`);
      if (!part) throw new Error(`split part ${index}/${parts} of ${name} is missing`);
      chunks.push(await fetch(part.browser_download_url));
    }
    fs.writeFileSync(dest, Buffer.concat(chunks));
    return { split: parts };
  }
  const asset = findAsset(assets, name);
  if (!asset) throw new Error(`asset ${name} not found in the release`);
  fs.writeFileSync(dest, await fetch(asset.browser_download_url));
  return { split: 0 };
}

// sha256sum on Linux; shasum ships with macOS; certutil ships with Windows.
function sha256File(file, { platform = process.platform, spawnSync: spawn = spawnSync } = {}) {
  const attempts =
    platform === "win32"
      ? [["certutil", ["-hashfile", file, "SHA256"]]]
      : [["sha256sum", [file]], ["shasum", ["-a", "256", file]]];
  for (const [command, args] of attempts) {
    const result = spawn(command, args, { encoding: "utf8" });
    if (result.status !== 0) continue;
    if (command === "certutil") {
      const hex = (result.stdout || "").replace(/\s/g, "");
      const match = /[0-9a-f]{64}/i.exec(hex);
      if (match) return match[0].toLowerCase();
      continue;
    }
    const hash = (result.stdout || "").split(/\s+/)[0].toLowerCase();
    if (/^[0-9a-f]{64}$/.test(hash)) return hash;
  }
  throw new Error("no usable sha256 tool found (sha256sum/shasum/certutil)");
}

function extractArchive(archivePath, destDir, { platform = process.platform, env = process.env, spawnSync: spawn = spawnSync } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  // bsdtar (System32 tar on Windows, /usr/bin/tar on macOS) auto-detects the
  // format from the bytes, so -xf handles both tar.gz and zip. GNU tar on
  // Linux auto-detects compression with -xf as well.
  const tar =
    platform === "win32"
      ? path.join(env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
      : "tar";
  const result = spawn(tar, ["-xf", archivePath, "-C", destDir], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`extract failed: ${(result.stderr || result.stdout || `tar exited ${result.status}`).trim().slice(-300)}`);
  }
}

// Keep the launcher entry (PATH symlink / .cmd shim) pointing at the new dir.
// POSIX candidates are only repointed when they currently launch THIS install
// (their symlink resolves to the old entry) — a machine may host several
// installs and an unrelated launcher must not be hijacked.
function repointLauncher(newAppDir, {
  platform = process.platform,
  argv1 = process.argv[1],
  env = process.env,
  homedir = os.homedir(),
  oldEntry,
  realpath = fs.realpathSync,
  lstat = fs.lstatSync,
  readlink = fs.readlinkSync,
  unlink = fs.unlinkSync,
  symlink = fs.symlinkSync,
  writeFileSync: writeFile = fs.writeFileSync,
  log = console.log,
} = {}) {
  const entry = path.join(newAppDir, "bin", "pi-web.js");
  if (platform !== "win32") {
    const oldTarget = oldEntry ? realpathOrSelf(oldEntry, realpath) : null;
    const candidates = new Set();
    if (argv1) candidates.add(path.resolve(argv1));
    candidates.add(path.join(env.AITI_BIN_DIR || path.join(homedir, ".local", "bin"), "pi-web"));
    for (const link of candidates) {
      try {
        if (!lstat(link).isSymbolicLink()) continue;
        const linkTarget = readlink(link);
        const resolved = realpathOrSelf(
          path.isAbsolute(linkTarget) ? linkTarget : path.join(path.dirname(link), linkTarget),
          realpath,
        );
        if (oldTarget && resolved !== oldTarget) continue; // launches a different install
        unlink(link);
        symlink(entry, link);
        log(`Launcher updated: ${link} -> ${entry}`);
        return;
      } catch {
        // not a symlink, unreadable or not writable — try the next candidate
      }
    }
    log(`Add a launcher if needed:  ln -sfn ${entry} ~/.local/bin/pi-web`);
    return;
  }
  const shimDir = path.join(env.LOCALAPPDATA || path.join(homedir, "AppData", "Local"), "Microsoft", "WindowsApps");
  const shim = path.join(shimDir, "pi-web.cmd");
  const content = `@node "${entry}" %*\r\n`;
  if (/[^\x00-\x7F]/.test(content)) {
    // cmd reads the shim in the OEM codepage; a non-ASCII install path would
    // corrupt there. The installer has the same limitation (Default encoding).
    writeFile(shim, content, "utf8");
    log(`Shim updated: ${shim} (path contains non-ASCII characters — verify it runs)`);
    return;
  }
  try {
    fs.mkdirSync(shimDir, { recursive: true });
    writeFile(shim, content, "utf8");
    log(`Shim updated: ${shim}`);
  } catch (writeError) {
    log(`Could not update the shim automatically (${writeError.message}). Run with: node "${entry}"`);
  }
}

// ---- two-phase update: prefetch now, swap inside the stop window ----------
//
// An archive install keeps one directory per version plus a launcher symlink,
// so an update is nothing more than "stage a complete tree next to the current
// install, then rename it into place". Download, checksum, extraction and the
// self-checks therefore run while the server keeps serving; the stop window
// only contains a same-filesystem rename and the launcher update.

const STAGE_DIR_NAME = ".pi-web-stage";
const STAGE_STATE_FILE = "state.json";
const ROLLBACK_RECORD_FILE = "rollback.json";
const PREFETCH_LOCK_FILE = ".pi-web-prefetch.lock";
const INSTALL_DIR_PATTERN = /^aiti-web-v?\d+\.\d+\.\d+/;
const PREFETCH_WAIT_TIMEOUT_MS = 60 * 60_000;

// Human output goes to stdout; --json reserves stdout for one machine-readable
// line and sends progress to stderr, so a caller can parse it without filtering.
function createOutput({ json = false, stdout = process.stdout, stderr = process.stderr } = {}) {
  const line = (stream, message) => stream.write(`${message}\n`);
  return {
    json,
    log: (message) => line(json ? stderr : stdout, message),
    warn: (message) => line(stderr, message),
    error: (message) => line(stderr, message),
    emit: (payload) => {
      if (json) line(stdout, JSON.stringify(payload));
    },
  };
}

function updateOutput(options) {
  if (options.out) return options.out;
  const base = createOutput({ json: options.json === true });
  // Injected writers keep the historical text behaviour; --json always owns
  // stdout so the single result line stays parseable.
  if (base.json) return base;
  return {
    ...base,
    log: typeof options.log === "function" ? options.log : base.log,
    warn: typeof options.warn === "function" ? options.warn : base.warn,
    error: typeof options.error === "function" ? options.error : base.error,
  };
}

function timestampSlug(date = new Date()) {
  return date.toISOString().replace(/[^0-9]/g, "").slice(0, 15);
}

function readJsonFile(file, { readFile = fs.readFileSync } = {}) {
  try {
    return JSON.parse(readFile(file, "utf8"));
  } catch {
    return null;
  }
}

// Temp file + rename: a crashed write must never leave a half state file that
// the next run would act on.
function writeJsonFile(file, data, { writeFile = fs.writeFileSync, rename = fs.renameSync } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  rename(temp, file);
}

function readdirSafe(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

// RELEASE.txt (written by scripts/build-release-archive.mjs) carries
// `version=<tag without v>`; its presence also marks an archive install.
function readReleaseVersion(dir, { exists = fs.existsSync, readFile = fs.readFileSync } = {}) {
  const file = path.join(dir, "RELEASE.txt");
  if (!exists(file)) return null;
  try {
    const match = /^\s*version\s*=\s*(\S+)\s*$/m.exec(readFile(file, "utf8"));
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

// Everything the two-phase update writes lives next to the install, never in
// os.tmpdir(): the staged tree must share a filesystem with its destination or
// the commit turns into a multi-hundred-MB copy inside the stop window.
function prefetchPaths(pkgDir, { realpath = fs.realpathSync } = {}) {
  const installDir = realpathOrSelf(pkgDir, realpath);
  const installRoot = path.dirname(installDir);
  const stageRoot = path.join(installRoot, STAGE_DIR_NAME);
  return {
    installDir,
    installRoot,
    stageRoot,
    statePath: path.join(stageRoot, STAGE_STATE_FILE),
    rollbackPath: path.join(stageRoot, ROLLBACK_RECORD_FILE),
    prefetchLockPath: path.join(installRoot, PREFETCH_LOCK_FILE),
  };
}

// Free space at `dir`, or null when the platform cannot tell.
function freeBytes(dir, { statfs = fs.statfsSync } = {}) {
  try {
    const stats = statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

function compareAppVersions(left, right) {
  const a = parseAppVersion(left ?? "");
  const b = parseAppVersion(right ?? "");
  if (!a || !b) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (a.parts[index] !== b.parts[index]) return a.parts[index] - b.parts[index];
  }
  return a.fork - b.fork;
}

function detectChannel({ pkgDir, exists = fs.existsSync } = {}) {
  if (isArchiveInstall(pkgDir, exists)) return "archive";
  if (exists(path.join(pkgDir, ".git"))) return "git";
  if (pkgDir.split(/[\\/]/).includes("_npx")) return "npx";
  return "npm";
}

function unsupportedPrefetchMessage(channel) {
  if (channel === "git") {
    return "Two-phase updates are not implemented for git checkouts yet.\n"
      + "Stop the server and run `pi-web update` (or refresh the checkout and rebuild).";
  }
  if (channel === "npx") {
    return "This pi-web runs from the npx cache; run `npx @aiti-ai/pi-web@latest` instead.";
  }
  return "Two-phase updates are not implemented for npm installs yet.\n"
    + "Stop the server, then run `pi-web update`.";
}

async function resolveArchiveTarget({
  currentVersion,
  to,
  env = process.env,
  fetchLatestRelease = fetchLatestArchiveRelease,
}) {
  const requested = typeof to === "string" ? to.trim() : "";
  if (requested && !parseAppVersion(requested)) throw new Error(`invalid version: ${requested}`);
  const release = await fetchLatestRelease({ env, tag: requested ? `v${requested}` : undefined });
  const version = release.tag.replace(/^v/, "");
  return { release, version, newer: isNewerStableVersion(version, currentVersion) };
}

function stagedVersionProbe(appDir, { spawnSync: spawn = spawnSync, node = process.execPath } = {}) {
  const result = spawn(node, [path.join(appDir, "bin", "pi-web.js"), "--version"], { encoding: "utf8", timeout: 60_000 });
  return { ok: result.status === 0, version: (result.stdout || "").trim(), stderr: (result.stderr || "").trim() };
}

async function prefetchArchive({
  pkgDir,
  currentVersion,
  to,
  release: knownRelease,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  fetchLatestRelease = fetchLatestArchiveRelease,
  fetchBuffer = defaultFetchBuffer,
  spawnSync: spawn = spawnSync,
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  extract = extractArchive,
  checksum = sha256File,
  out = createOutput(),
  now = Date.now,
  reuse = true,
} = {}) {
  const paths = prefetchPaths(pkgDir, { realpath });
  let release = knownRelease;
  try {
    if (!release) release = (await resolveArchiveTarget({ currentVersion, to, env, fetchLatestRelease })).release;
  } catch (fetchError) {
    return { ok: false, phase: "download", channel: "archive", code: "resolve", message: `Could not fetch the release: ${fetchError.message}` };
  }
  const version = release.tag.replace(/^v/, "");
  if (!isNewerStableVersion(version, currentVersion)) {
    out.log(`pi-web ${currentVersion} is up to date  (${release.source}, release ${release.tag}).`);
    return { ok: true, phase: "download", channel: "archive", upToDate: true, version: currentVersion, latest: version, source: release.source };
  }

  const startedAt = now();
  const stagedAppDir = path.join(paths.stageRoot, version, "aiti-web");
  const previous = readJsonFile(paths.statePath);
  const reusable = previous?.channel === "archive"
    && previous.status === "done"
    && previous.version === version
    && previous.fromVersion === currentVersion
    && previous.stagedAppDir === stagedAppDir
    && readReleaseVersion(stagedAppDir, { exists }) === version
    && exists(path.join(stagedAppDir, ".next", "BUILD_ID"));
  if (reuse && reusable) {
    out.log(`Update ${version} is already staged at ${stagedAppDir} — reusing it.`);
    return {
      ok: true,
      phase: "download",
      channel: "archive",
      version,
      installRoot: paths.installRoot,
      stagedAppDir,
      assetName: previous.assetName ?? null,
      split: previous.split ?? 0,
      checksumVerified: previous.checksumVerified === true,
      sizeBytes: previous.archiveBytes ?? null,
      durationMs: 0,
      reused: true,
    };
  }

  const assetName = archiveAssetName(release.tag, { platform, arch });
  const assetSize = Number(findAsset(release.assets, assetName)?.size);
  // Extracted trees are ~7x the compressed archive; demand room for the staged
  // copy on top of the install that stays behind as the rollback capital.
  const required = (Number.isFinite(assetSize) && assetSize > 0 ? assetSize : 140 * 1024 * 1024) * 12;
  const free = freeBytes(paths.installRoot);
  if (free !== null && free < required) {
    return {
      ok: false,
      phase: "download",
      channel: "archive",
      code: "disk",
      message: `not enough free space under ${paths.installRoot}: ${Math.round(free / 1024 / 1024)} MB free,`
        + ` about ${Math.round(required / 1024 / 1024)} MB needed (run \`pi-web update --clean\` first)`,
    };
  }

  const workDir = path.join(paths.stageRoot, `.download-${version}-${process.pid}`);
  const stageDir = path.join(paths.stageRoot, version);
  try {
    fs.mkdirSync(workDir, { recursive: true });
    out.log(`Downloading ${assetName} ...`);
    const archivePath = path.join(workDir, assetName);
    const { split } = await downloadArchiveAsset(release.assets, assetName, archivePath, { fetchBuffer });
    if (split) out.log(`  reassembled from ${split} part(s)`);

    let checksumVerified = false;
    const checksumAsset = findAsset(release.assets, "checksums.txt");
    if (checksumAsset) {
      const checksums = (await fetchBuffer(checksumAsset.browser_download_url)).toString("utf8");
      const want = checksums.split(/\r?\n/).find((line) => line.trimEnd().endsWith(assetName));
      const got = checksum(archivePath, { platform, spawnSync: spawn });
      if (want && want.split(/\s+/)[0].toLowerCase() !== got) {
        throw new Error(`sha256 mismatch (want ${want.split(/\s+/)[0]}, got ${got})`);
      }
      checksumVerified = true;
      out.log("sha256 verified");
    } else {
      // Older releases predate checksums.txt; keep the download, but record it.
      out.warn("checksums.txt not published for this release — skipping verification");
    }

    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(stageDir, { recursive: true });
    out.log(`Extracting into ${stageDir} ...`);
    extract(archivePath, stageDir, { platform, env, spawnSync: spawn });

    if (!exists(path.join(paths.stageRoot, version, "aiti-web", "bin", "pi-web.js"))) {
      throw new Error("archive layout unexpected: aiti-web/bin/pi-web.js missing after extract");
    }
    const stagedVersion = readReleaseVersion(stagedAppDir, { exists });
    if (stagedVersion !== version) {
      throw new Error(`staged RELEASE.txt says ${stagedVersion ?? "nothing"}, expected ${version}`);
    }
    if (!exists(path.join(stagedAppDir, ".next", "BUILD_ID"))) {
      throw new Error("staged archive has no .next/BUILD_ID — it is not a prebuilt release");
    }
    const probe = stagedVersionProbe(stagedAppDir, { spawnSync: spawn });
    if (!probe.ok || probe.version !== version) {
      throw new Error(`staged tree cannot report its version (got ${probe.version || probe.stderr || "nothing"}, expected ${version})`);
    }

    const state = {
      schemaVersion: 1,
      channel: "archive",
      status: "done",
      tag: release.tag,
      version,
      fromVersion: currentVersion,
      installDir: paths.installDir,
      installRoot: paths.installRoot,
      stagedAppDir,
      assetName,
      split,
      checksumVerified,
      archiveBytes: fs.statSync(archivePath).size,
      source: release.source,
      createdAt: new Date().toISOString(),
      durationMs: now() - startedAt,
    };
    writeJsonFile(paths.statePath, state);
    // Older staged trees belong to superseded targets; only the recorded one is usable.
    for (const entry of readdirSafe(paths.stageRoot)) {
      if (entry === version || entry === STAGE_STATE_FILE || entry === ROLLBACK_RECORD_FILE) continue;
      fs.rmSync(path.join(paths.stageRoot, entry), { recursive: true, force: true });
    }
    out.log(`Prefetched ${version} into ${stagedAppDir} (${state.archiveBytes} bytes; the server kept running).`);
    return {
      ok: true,
      phase: "download",
      channel: "archive",
      version,
      installRoot: paths.installRoot,
      stagedAppDir,
      assetName,
      split,
      checksumVerified,
      sizeBytes: state.archiveBytes,
      durationMs: state.durationMs,
      reused: false,
    };
  } catch (prefetchError) {
    // A half-extracted stage must never look reusable to the next run.
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // best effort: the self-checks below will reject a broken tree anyway
    }
    return { ok: false, phase: "download", channel: "archive", code: "prefetch", message: prefetchError.message };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

// Why a recorded prefetch cannot be committed (null when it can). Kept pure so
// the CLI, tests and the assistant all apply the same rules.
function describeCommitBlocker(state, { installDir, currentVersion } = {}) {
  if (!state || typeof state !== "object") return "no prefetched update is recorded";
  if (state.channel !== "archive") return `the prefetched update belongs to the ${state.channel} channel`;
  if (state.status !== "done" && state.status !== "committed") {
    return `the prefetched update is "${state.status ?? "unknown"}", not ready`;
  }
  if (state.installDir && installDir && state.installDir !== installDir) {
    return `the prefetched update was staged for ${state.installDir}`;
  }
  if (typeof state.stagedAppDir !== "string") return "the prefetched update has no staged tree";
  if (state.status === "committed") return null;
  if (state.fromVersion !== currentVersion) {
    return `the prefetched update was staged from ${state.fromVersion}, but ${currentVersion} is installed now`
      + " — run `pi-web update --download` again";
  }
  return null;
}

async function commitArchive({
  pkgDir,
  currentVersion,
  listRecords,
  formatRecord = (record) => String(record),
  env = process.env,
  platform = process.platform,
  argv1 = process.argv[1],
  homedir = os.homedir(),
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  repoint = repointLauncher,
  out = createOutput(),
  now = Date.now,
} = {}) {
  const paths = prefetchPaths(pkgDir, { realpath });
  const startedAt = now();
  const state = readJsonFile(paths.statePath);
  const blocker = describeCommitBlocker(state, { installDir: paths.installDir, currentVersion });
  if (blocker) return { ok: false, phase: "commit", channel: "archive", code: "state", message: blocker };

  if (typeof listRecords === "function") {
    const running = await listRecords();
    if (running.length > 0) {
      return {
        ok: false,
        phase: "commit",
        channel: "archive",
        code: "running",
        message: `pi-web is running:\n${running.map(formatRecord).join("\n")}\nRun \`pi-web stop\` first, then update.`,
      };
    }
  }

  const targetDir = path.join(paths.installRoot, `aiti-web-${state.tag}`);
  const stagedAppDir = state.stagedAppDir;
  const stagedReady = exists(stagedAppDir) && readReleaseVersion(stagedAppDir, { exists }) === state.version;
  const targetReady = exists(targetDir) && readReleaseVersion(targetDir, { exists }) === state.version;
  if (!stagedReady && !targetReady) {
    return {
      ok: false,
      phase: "commit",
      channel: "archive",
      code: "missing",
      message: `the staged tree for ${state.version} is gone (${stagedAppDir}) — run \`pi-web update --download\` again`,
    };
  }

  let method = stagedReady ? "rename" : "already-committed";
  if (stagedReady) {
    if (exists(targetDir)) {
      // A leftover with another version: move it aside, never delete a tree
      // that this install did not create in this run.
      const aside = `${targetDir}.stale-${timestampSlug()}`;
      fs.renameSync(targetDir, aside);
      out.warn(`Moved the stale ${path.basename(targetDir)} aside to ${aside}.`);
    }
    try {
      fs.renameSync(stagedAppDir, targetDir);
    } catch (renameError) {
      if (renameError.code !== "EXDEV") throw renameError;
      method = "copy";
      fs.cpSync(stagedAppDir, targetDir, { recursive: true });
      fs.rmSync(stagedAppDir, { recursive: true, force: true });
    }
    try {
      fs.rmdirSync(path.dirname(stagedAppDir));
    } catch {
      // Non-empty or already gone: harmless leftovers, `--clean` removes them.
    }
  }

  repoint(targetDir, {
    platform,
    argv1,
    env,
    homedir,
    oldEntry: path.join(paths.installDir, "bin", "pi-web.js"),
    log: out.log,
  });

  const record = {
    schemaVersion: 1,
    channel: "archive",
    fromVersion: state.fromVersion,
    toVersion: state.version,
    fromDir: paths.installDir,
    toDir: targetDir,
    committedAt: new Date().toISOString(),
  };
  writeJsonFile(paths.rollbackPath, record);
  writeJsonFile(paths.statePath, { ...state, status: "committed", committedAt: record.committedAt, committedTo: targetDir });

  return {
    ok: true,
    phase: "commit",
    channel: "archive",
    fromVersion: state.fromVersion,
    toVersion: state.version,
    targetDir,
    backupPath: paths.installDir,
    method,
    durationMs: now() - startedAt,
  };
}

function rollbackArchive({
  pkgDir,
  env = process.env,
  platform = process.platform,
  argv1 = process.argv[1],
  homedir = os.homedir(),
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  repoint = repointLauncher,
  out = createOutput(),
} = {}) {
  const paths = prefetchPaths(pkgDir, { realpath });
  const record = readJsonFile(paths.rollbackPath);
  if (!record || record.channel !== "archive") {
    return { ok: false, phase: "rollback", channel: "archive", code: "record", message: "no archive update has been committed from here" };
  }
  if (!exists(record.fromDir) || readReleaseVersion(record.fromDir, { exists }) !== record.fromVersion) {
    return {
      ok: false,
      phase: "rollback",
      channel: "archive",
      code: "missing",
      message: `the previous install ${record.fromDir} (${record.fromVersion}) is no longer usable`,
    };
  }
  repoint(record.fromDir, {
    platform,
    argv1,
    env,
    homedir,
    oldEntry: path.join(record.toDir, "bin", "pi-web.js"),
    log: out.log,
  });
  writeJsonFile(paths.rollbackPath, { ...record, rolledBackAt: new Date().toISOString() });
  return {
    ok: true,
    phase: "rollback",
    channel: "archive",
    fromVersion: record.toVersion,
    toVersion: record.fromVersion,
    restoredDir: record.fromDir,
    keptDir: record.toDir,
  };
}

function describePrefetch({ pkgDir, realpath = fs.realpathSync, exists = fs.existsSync } = {}) {
  const paths = prefetchPaths(pkgDir, { realpath });
  const state = readJsonFile(paths.statePath);
  const rollback = readJsonFile(paths.rollbackPath);
  const stagedReady = Boolean(state?.stagedAppDir)
    && exists(state.stagedAppDir)
    && readReleaseVersion(state.stagedAppDir, { exists }) === state.version;
  return {
    ok: true,
    phase: "status",
    channel: detectChannel({ pkgDir, exists }),
    installDir: paths.installDir,
    statePath: paths.statePath,
    rollbackPath: paths.rollbackPath,
    stagedReady,
    state,
    rollback,
  };
}

// Removes staged downloads and, beyond the newest `keep` installs, the previous
// version directories kept as rollback capital. The running install and the one
// named by the rollback record are never touched.
function cleanPrefetch({
  pkgDir,
  keep = 1,
  realpath = fs.realpathSync,
  exists = fs.existsSync,
  out = createOutput(),
} = {}) {
  const paths = prefetchPaths(pkgDir, { realpath });
  const removed = [];
  const keepCount = Number.isSafeInteger(keep) && keep >= 0 ? keep : 1;
  const rollback = readJsonFile(paths.rollbackPath);
  const protectedDirs = new Set([path.resolve(paths.installDir)]);
  if (rollback && typeof rollback.fromDir === "string") protectedDirs.add(path.resolve(rollback.fromDir));

  for (const entry of readdirSafe(paths.stageRoot)) {
    if (entry === ROLLBACK_RECORD_FILE) continue;
    const full = path.join(paths.stageRoot, entry);
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(full);
    } catch (cleanError) {
      out.warn(`Could not remove ${full}: ${cleanError.message}`);
    }
  }

  const installs = readdirSafe(paths.installRoot)
    .filter((entry) => INSTALL_DIR_PATTERN.test(entry))
    .map((entry) => path.join(paths.installRoot, entry))
    .filter((dir) => !protectedDirs.has(path.resolve(dir)) && readReleaseVersion(dir, { exists }) !== null)
    .map((dir) => ({ dir, version: readReleaseVersion(dir, { exists }) }))
    .sort((left, right) => compareAppVersions(right.version, left.version));
  const keptInstalls = installs.slice(0, keepCount);
  for (const { dir } of installs.slice(keepCount)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch (cleanError) {
      out.warn(`Could not remove ${dir}: ${cleanError.message}`);
    }
  }

  return {
    ok: true,
    phase: "clean",
    removed,
    keptInstalls: keptInstalls.map((entry) => entry.dir),
  };
}

async function runArchiveUpdate({
  check,
  currentVersion,
  pkgDir,
  listRecords,
  formatRecord,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  argv1 = process.argv[1],
  homedir = os.homedir(),
  fetchLatestRelease = fetchLatestArchiveRelease,
  fetchBuffer = defaultFetchBuffer,
  findHolders = findInstallHolders,
  cwd = process.cwd(),
  spawnSync: spawn = spawnSync,
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  log,
  error,
  out,
}) {
  const output = out ?? updateOutput({ log, error });
  let release;
  try {
    release = await fetchLatestRelease({ env });
  } catch (fetchError) {
    output.error(`Could not check for updates: ${fetchError.message}`);
    return 1;
  }
  const latest = release.tag.replace(/^v/, "");
  if (!isNewerStableVersion(latest, currentVersion)) {
    output.log(`pi-web ${currentVersion} is up to date  (${release.source}, release ${release.tag}).`);
    return 0;
  }
  output.log(`pi-web ${latest} is available  (${release.source}, release ${release.tag}; installed: ${currentVersion}).`);
  if (check) return 0;

  // A running `next start` has .next/ open; never replace it underneath.
  const running = await listRecords();
  if (running.length > 0) {
    output.error(`pi-web is running:\n${running.map(formatRecord).join("\n")}\nRun \`pi-web stop\` first, then update.`);
    return 1;
  }

  if (refuseWhenShellInsideInstall(pkgDir, { platform, cwd, error: output.error })) return 1;
  if (refuseWhenInstallDirInUse(pkgDir, { error: output.error, findHolders })) return 1;

  const prefetched = await prefetchArchive({ pkgDir, currentVersion, release, env, platform, arch, fetchBuffer, spawnSync: spawn, exists, realpath, out: output });
  if (!prefetched.ok) {
    output.error(`Update failed: ${prefetched.message}`);
    return 1;
  }
  const committed = await commitArchive({ pkgDir, currentVersion, listRecords: null, env, platform, argv1, homedir, exists, realpath, out: output });
  if (!committed.ok) {
    output.error(`Update failed: ${committed.message}`);
    return 1;
  }
  output.log(`pi-web updated to ${latest}. Start it with: pi-web start`);
  output.log(`The previous install was kept at ${committed.backupPath} (run \`pi-web update --clean\` to remove it).`);
  return 0;
}

// ---- update mutex --------------------------------------------------------
//
// Two `pi-web update` runs racing each other make one of them lose to EBUSY
// after a two-minute download. The lock lives next to the install (not in a
// shared temp dir) so it is per installation; the owning pid may re-enter, and
// a lock whose pid is gone is stale and gets replaced.
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function updateLockPath(pkgDir) {
  return path.join(path.dirname(path.resolve(pkgDir)), ".pi-web-update.lock");
}

// The holder of an in-flight update, or null. `pi-web start` uses this so a
// server cannot come up in the middle of a package swap (on Linux the swap
// succeeds and leaves the fresh server reading a half-replaced tree).
function findActiveUpdateLock(pkgDir, { isAlive = isProcessAlive, readFile = fs.readFileSync } = {}) {
  const lockPath = updateLockPath(pkgDir);
  try {
    const holder = JSON.parse(readFile(lockPath, "utf8"));
    const pid = Number(holder?.pid);
    if (Number.isInteger(pid) && isAlive(pid)) {
      return { pid, startedAt: typeof holder.startedAt === "string" ? holder.startedAt : null, lockPath };
    }
  } catch {
    // Missing or unreadable lock: nothing is running.
  }
  return null;
}

function acquireLock(lockPath, {
  pid = process.pid,
  now = new Date(),
  isAlive = isProcessAlive,
  readFile = fs.readFileSync,
  writeFile = fs.writeFileSync,
  remove = fs.rmSync,
} = {}) {
  let holder = null;
  try {
    holder = JSON.parse(readFile(lockPath, "utf8"));
  } catch {
    holder = null;
  }
  const holderPid = Number(holder?.pid);
  if (Number.isInteger(holderPid) && holderPid !== pid && isAlive(holderPid)) {
    return { ok: false, holder, lockPath, release: () => {} };
  }
  try {
    writeFile(lockPath, JSON.stringify({ pid, startedAt: now.toISOString() }), "utf8");
  } catch {
    // Unwritable parent (system install): keep going, npm will report the real error.
    return { ok: true, lockPath, release: () => {} };
  }
  return {
    ok: true,
    lockPath,
    release: () => {
      try {
        const current = JSON.parse(readFile(lockPath, "utf8"));
        if (Number(current?.pid) === pid) remove(lockPath, { force: true });
      } catch {
        // Already gone or unreadable — nothing to release.
      }
    },
  };
}

function acquireUpdateLock(pkgDir, options = {}) {
  return acquireLock(updateLockPath(pkgDir), options);
}

// Prefetching runs while the server serves, so it must not take the update lock
// (`pi-web start` refuses to boot while that one is held). It gets its own lock
// next to the install: one prefetch per installation at a time.
function acquirePrefetchLock(pkgDir, { realpath = fs.realpathSync, ...options } = {}) {
  return acquireLock(prefetchPaths(pkgDir, { realpath }).prefetchLockPath, options);
}

// Resolves once the lock is gone (true) or the timeout elapsed (false).
// fs.watch on the lock's directory, not a poll loop: the file is unlinked when
// the holder finishes, and the single timeout only guards against a hang.
function waitForLockRelease(lockPath, {
  isAlive = isProcessAlive,
  timeoutMs = PREFETCH_WAIT_TIMEOUT_MS,
  watch = fs.watch,
  readFile = fs.readFileSync,
} = {}) {
  return new Promise((resolve) => {
    let watcher = null;
    let timer = null;
    const finish = (released) => {
      if (timer) clearTimeout(timer);
      try {
        watcher?.close();
      } catch {
        // already closed
      }
      resolve(released);
    };
    const check = () => {
      let holder = null;
      try {
        holder = JSON.parse(readFile(lockPath, "utf8"));
      } catch {
        holder = null;
      }
      const pid = Number(holder?.pid);
      if (!Number.isInteger(pid) || !isAlive(pid)) finish(true);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    try {
      watcher = watch(path.dirname(lockPath));
      watcher.on("change", (_event, filename) => {
        if (!filename || path.basename(filename) === path.basename(lockPath)) check();
      });
      watcher.on("error", () => finish(false));
      watcher.unref?.();
    } catch {
      finish(false);
      return;
    }
    check();
  });
}

// One of: check | install | download | commit | rollback | status | clean.
function resolveUpdateMode(options = {}) {
  const phases = [
    ["download", options.download],
    ["commit", options.commit],
    ["rollback", options.rollback],
    ["status", options.prefetchStatus],
    ["clean", options.clean],
  ].filter(([, enabled]) => enabled === true).map(([name]) => name);
  if (phases.length > 1) throw new Error(`Use only one of ${phases.map((name) => `--${name === "status" ? "prefetch-status" : name}`).join(", ")}.`);
  if (phases.length === 1) {
    if (options.check) throw new Error(`--check cannot be combined with --${phases[0] === "status" ? "prefetch-status" : phases[0]}.`);
    return phases[0];
  }
  return options.check ? "check" : "install";
}

async function withUpdateLock(options, run) {
  const acquire = options.acquireLock ?? ((pkgDir) => acquireUpdateLock(pkgDir));
  const lock = acquire(options.pkgDir);
  if (lock.ok === false) {
    (options.error ?? console.error)(
      `Another \`pi-web update\` is running (pid ${lock.holder?.pid}, started ${lock.holder?.startedAt ?? "unknown"}).\n`
        + `Wait for it to finish, or delete ${lock.lockPath} if it crashed.`,
    );
    return 1;
  }
  try {
    return await run();
  } finally {
    lock.release?.();
  }
}

async function runDownloadMode(options) {
  const out = updateOutput(options);
  const channel = detectChannel(options);
  if (channel !== "archive") {
    out.error(unsupportedPrefetchMessage(channel));
    out.emit({ ok: false, phase: "download", channel, error: "unsupported-channel" });
    return 1;
  }

  const acquire = options.acquirePrefetchLock ?? ((pkgDir) => acquirePrefetchLock(pkgDir));
  let lock = acquire(options.pkgDir);
  if (lock.ok === false && options.wait) {
    out.log(`Another prefetch is running (pid ${lock.holder?.pid ?? "?"}); waiting for it to finish ...`);
    const wait = options.waitForRelease ?? waitForLockRelease;
    const released = await wait(lock.lockPath, { timeoutMs: options.waitTimeoutMs ?? PREFETCH_WAIT_TIMEOUT_MS });
    if (!released) {
      out.error(`The running prefetch did not finish within ${Math.round((options.waitTimeoutMs ?? PREFETCH_WAIT_TIMEOUT_MS) / 60_000)} min.`);
      out.emit({ ok: false, phase: "download", channel, error: "timeout" });
      return 1;
    }
    lock = acquire(options.pkgDir);
  }
  if (lock.ok === false) {
    out.error(
      `Another prefetch is running (pid ${lock.holder?.pid ?? "?"}, started ${lock.holder?.startedAt ?? "unknown"}).\n`
        + `Wait for it to finish (or add --wait), or delete ${lock.lockPath} if it crashed.`,
    );
    out.emit({ ok: false, phase: "download", channel, error: "busy", holder: lock.holder ?? null });
    return 1;
  }
  try {
    const result = await prefetchArchive({ ...options, out });
    out.emit(result);
    if (!result.ok) out.error(`Prefetch failed: ${result.message}`);
    else if (!result.upToDate) {
      out.log(`Apply it inside the stop window with: pi-web update --commit`);
    }
    return result.ok ? 0 : 1;
  } finally {
    lock.release?.();
  }
}

async function runCommitMode(options) {
  const out = updateOutput(options);
  const channel = detectChannel(options);
  if (channel !== "archive") {
    out.error(unsupportedPrefetchMessage(channel));
    out.emit({ ok: false, phase: "commit", channel, error: "unsupported-channel" });
    return 1;
  }
  return withUpdateLock(options, async () => {
    let result;
    try {
      result = await commitArchive({ ...options, out });
    } catch (commitError) {
      out.error(`Commit failed: ${commitError.message}`);
      out.emit({ ok: false, phase: "commit", channel, error: "exception", message: commitError.message });
      return 1;
    }
    out.emit(result);
    if (!result.ok) {
      out.error(`Commit failed: ${result.message}`);
      return 1;
    }
    out.log(`pi-web is now on ${result.toVersion}; the previous install stays at ${result.backupPath}.`);
    out.log("Start it with: pi-web start");
    return 0;
  });
}

async function runRollbackMode(options) {
  const out = updateOutput(options);
  const channel = detectChannel(options);
  if (channel !== "archive") {
    out.error(unsupportedPrefetchMessage(channel));
    out.emit({ ok: false, phase: "rollback", channel, error: "unsupported-channel" });
    return 1;
  }
  return withUpdateLock(options, async () => {
    const result = rollbackArchive({ ...options, out });
    out.emit(result);
    if (!result.ok) {
      out.error(`Rollback failed: ${result.message}`);
      return 1;
    }
    out.log(`Launcher points at ${result.restoredDir} (${result.toVersion}) again; ${result.keptDir} is left in place.`);
    out.log("Restart the server to finish the rollback: pi-web start");
    return 0;
  });
}

function runStatusMode(options) {
  const out = updateOutput(options);
  const status = describePrefetch(options);
  out.emit(status);
  if (!status.state) {
    out.log(`No prefetched update for ${status.installDir}.`);
  } else {
    const { state } = status;
    out.log(`Prefetched update: ${state.version} (from ${state.fromVersion}, ${state.channel}) — ${state.status}${status.stagedReady ? "" : " (staged tree missing)"}`);
    if (state.stagedAppDir) out.log(`  staged: ${state.stagedAppDir}`);
    if (Number.isFinite(state.archiveBytes)) out.log(`  size:   ${Math.round(state.archiveBytes / 1024 / 1024)} MB`);
    if (state.createdAt) out.log(`  at:     ${state.createdAt}`);
  }
  if (status.rollback) {
    out.log(`Last commit: ${status.rollback.fromVersion} -> ${status.rollback.toVersion} at ${status.rollback.committedAt}`
      + `${status.rollback.rolledBackAt ? ` (rolled back at ${status.rollback.rolledBackAt})` : ""}`);
  }
  return 0;
}

function runCleanMode(options) {
  const out = updateOutput(options);
  const result = cleanPrefetch({ ...options, out });
  out.emit(result);
  if (result.removed.length === 0) out.log("Nothing to clean.");
  else {
    for (const entry of result.removed) out.log(`removed ${entry}`);
  }
  return 0;
}

async function runUpdate(options) {
  let mode;
  try {
    mode = resolveUpdateMode(options);
  } catch (modeError) {
    (options.error ?? console.error)(modeError.message);
    return 1;
  }
  switch (mode) {
    case "status":
      return runStatusMode(options);
    case "clean":
      return runCleanMode(options);
    case "download":
      return runDownloadMode(options);
    case "commit":
      return runCommitMode(options);
    case "rollback":
      return runRollbackMode(options);
    default: {
      const run = () => (isArchiveInstall(options.pkgDir, options.exists)
        ? runArchiveUpdate(options)
        : runNpmUpdate(options));
      if (mode === "check") return run();
      return withUpdateLock(options, run);
    }
  }
}

async function runNpmUpdate({
  check,
  currentVersion,
  pkgDir,
  listRecords,
  formatRecord,
  fetchLatest = fetchLatestVersion,
  getNpmRoot = getGlobalNpmRoot,
  install = runNpmInstall,
  findHolders = findInstallHolders,
  platform = process.platform,
  cwd = process.cwd(),
  realpath = fs.realpathSync,
  log = console.log,
  error = console.error,
}) {
  let latest;
  try {
    latest = await fetchLatest();
  } catch (fetchError) {
    error(`Could not check for updates: ${fetchError.message}`);
    return 1;
  }
  if (!isNewerStableVersion(latest, currentVersion)) {
    log(`pi-web ${currentVersion} is up to date.`);
    return 0;
  }
  log(`pi-web ${latest} is available (installed: ${currentVersion}).`);
  if (check) return 0;

  // A running `next start` has .next/ open; never replace it underneath.
  const running = await listRecords();
  if (running.length > 0) {
    error(`pi-web is running:\n${running.map(formatRecord).join("\n")}\nRun \`pi-web stop\` first, then update.`);
    return 1;
  }

  const kind = getInstallKind({ pkgDir, npmRoot: getNpmRoot(), realpath });
  if (kind === "npx") {
    error("This pi-web runs from the npx cache. Run `npx @aiti-ai/pi-web@latest` instead.");
    return 1;
  }
  if (kind !== "global") {
    error(`This pi-web is not a global npm install. Update it yourself, for example: ${MANUAL_COMMAND}`);
    return 1;
  }

  if (refuseWhenShellInsideInstall(pkgDir, { platform, cwd, error })) return 1;
  if (refuseWhenInstallDirInUse(pkgDir, { error, findHolders })) return 1;

  const code = await install(latest);
  if (code === null) {
    error(`Could not find npm. Run: ${MANUAL_COMMAND}`);
    return 1;
  }
  // Windows surfaces libuv errno values as negative exit codes (installing over
  // a directory that is in use fails with EBUSY = -4082). Collapse every
  // failure to 1 so the CLI exit code stays in the portable 0..255 range.
  if (code !== 0) return 1;
  // The version check asks registry.npmjs.org while the install follows
  // ~/.npmrc: a lagging mirror can install an older tarball and still exit 0.
  const installed = readInstalledVersion(pkgDir);
  if (installed !== null && installed !== latest) {
    error(
      `npm finished, but ${pkgDir} still contains ${installed} (expected ${latest}).\n`
        + `Check the registry npm uses (npm config get registry), then retry or run: ${MANUAL_COMMAND}`,
    );
    return 1;
  }
  log(`pi-web updated to ${latest}. Start it with: pi-web start`);
  return 0;
}

module.exports = {
  ALLOW_SCRIPTS,
  MANUAL_COMMAND,
  PREFETCH_LOCK_FILE,
  STAGE_DIR_NAME,
  acquirePrefetchLock,
  acquireUpdateLock,
  archiveAssetName,
  cleanPrefetch,
  commitArchive,
  createOutput,
  describeCommitBlocker,
  describePrefetch,
  detectChannel,
  findActiveUpdateLock,
  findInstallHolders,
  findNpmInvocation,
  fetchLatestArchiveRelease,
  getInstallKind,
  isArchiveInstall,
  isNewerStableVersion,
  isInsideDir,
  npmInstallArgs,
  prefetchArchive,
  prefetchPaths,
  readInstalledVersion,
  readReleaseVersion,
  releasePlatform,
  releaseSources,
  resolveArchiveTarget,
  resolveChannelTag,
  resolveUpdateMode,
  rollbackArchive,
  runNpmInstall,
  runUpdate,
  sha256File,
  waitForLockRelease,
};
