"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { execFileSync, spawn, spawnSync } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const windowsService = require("./windows-service");
const { join } = path;

const NPM_LATEST_URL = "https://registry.npmjs.org/@aiti-ai%2Fpi-web/latest";
const FETCH_TIMEOUT_MS = 10_000;
// Child-process spawner for streaming runs; named apart from the many injected
// `spawn` parameters so the defaults stay unambiguous.
const spawnProcess = spawn;
const MANUAL_COMMAND = "npm install -g @aiti-ai/pi-web@latest";
const MANUAL_BUN_COMMAND = "bun install -g --trust @aiti-ai/pi-web@latest";

function manualCommand(manager = "npm") {
  return manager === "bun" ? MANUAL_BUN_COMMAND : MANUAL_COMMAND;
}

function npmInstallArgs(spec) {
  return ["install", "-g", spec];
}

// `--trust` writes the package into trustedDependencies before installing, so
// dependency lifecycle scripts (node-pty's native build) can run under bun,
// which blocks them by default.
function bunInstallArgs(spec, { registry, trust = true } = {}) {
  const args = ["install", "-g"];
  if (registry) args.push("--registry", registry);
  if (trust) args.push("--trust");
  args.push(spec);
  return args;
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

/** True when `version` parses under our own scheme. An unparsable local
 *  version (a local build tag such as "0.19.9-uptest.1", a distro rebuild, ...)
 *  used to make every newer-release check answer "up to date", which silently
 *  traps that install forever. Callers surface it instead of guessing. */
function isParsableAppVersion(version) {
  return parseAppVersion(version) !== null;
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
function findNpmInvocation(args, opts = {}, platform = process.platform, exists = fs.existsSync) {
  // Explicit command (--install-cmd): run it as given, resolved through PATH.
  const explicit = opts && typeof opts === "object" ? opts.command : undefined;
  if (explicit && explicit !== "npm") return { command: explicit, args };
  const nodeDir = (opts && typeof opts === "object" && opts.nodeDir) || path.dirname(resolveNodeBinary());
  for (const script of [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ]) {
    if (exists(script)) return { command: resolveNodeBinary(exists), args: [script, ...args] };
  }
  return platform === "win32" ? null : { command: "npm", args };
}

// process.execPath is bun when pi-web itself runs on Bun, and bun ships no npm — so the
// npm-cli.js lookup above has to start from a real Node (same rule as lib/node-cli.ts).
function resolveNodeBinary(exists = fs.existsSync) {
  const explicit = process.env.PI_WEB_NODE_BIN;
  if (explicit && exists(explicit)) return explicit;
  if (!process.versions || !process.versions.bun) return process.execPath;
  const separator = process.platform === "win32" ? ";" : ":";
  const name = process.platform === "win32" ? "node.exe" : "node";
  for (const dir of (process.env.PATH || "").split(separator)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (exists(candidate)) return candidate;
    } catch {
      // unreadable PATH entry
    }
  }
  return process.execPath;
}

// Windows: npm's stock builtin config is `prefix=${APPDATA}\npm`. When npm runs
// from an env without APPDATA (service/scheduler-started servers, scrubbed CI
// envs), the literal `${APPDATA}` resolves against the cwd and `npm root -g`
// reports a bogus prefix — which misclassifies the install shape and would send
// global installs into a nonexistent tree. Every npm invocation here goes out
// with a derived APPDATA/LOCALAPPDATA so the stock expansion always lands in
// the user's real profile. Values already present are never overwritten.
function npmChildEnv(extraEnv = process.env, homedirFn = os.homedir) {
  const env = { ...extraEnv };
  const home = env.USERPROFILE || homedirFn();
  if (!env.APPDATA) env.APPDATA = path.join(home, "AppData", "Roaming");
  if (!env.LOCALAPPDATA) env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  return env;
}

function realpathOrSelf(target, realpath = fs.realpathSync) {
  try {
    return realpath(target);
  } catch {
    return path.resolve(target);
  }
}

// bun's global prefix, where `bun install -g` writes: <BUN_INSTALL>/install/global
// (default ~/.bun). BUN_INSTALL_GLOBAL_DIR / BUN_INSTALL_BIN are bun's own leaf
// overrides. A bun install has to be updated by bun: npm would install into a
// different global tree and the running copy would never change.
function bunGlobalPaths(env = process.env, homedirFn = os.homedir) {
  const installRoot = env.BUN_INSTALL || join(homedirFn(), ".bun");
  const globalDir = env.BUN_INSTALL_GLOBAL_DIR || join(installRoot, "install", "global");
  const binDir = env.BUN_INSTALL_BIN || join(installRoot, "bin");
  return { installRoot, globalDir, nodeModules: join(globalDir, "node_modules"), binDir };
}

function getGlobalBunRoot({ env = process.env, exists = fs.existsSync, homedirFn = os.homedir } = {}) {
  const { nodeModules } = bunGlobalPaths(env, homedirFn);
  return exists(nodeModules) ? nodeModules : null;
}

/** Whether a real npm can be spawned. findNpmInvocation falls back to a bare
 *  "npm" on POSIX even when nothing is installed, so ask PATH in that case. */
function hasNpm({ platform = process.platform, exists = fs.existsSync } = {}) {
  const invocation = findNpmInvocation(["--version"], { platform, exists });
  if (!invocation) return false;
  if (invocation.command === "npm") return resolveCommandPath("npm", { platform, exists }) !== null;
  return true;
}

function hasBun({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  return resolveCommandPath("bun", { env, platform, exists }) !== null;
}

// "global" (npm) / "bun-global": pkgDir is <root>/@aiti-ai/pi-web under that
// package manager's global root; "npx"/"bunx": a throwaway cache; else "other".
function getInstallKind({ pkgDir, npmRoot, bunRoot, realpath = fs.realpathSync }) {
  const realPkgDir = realpathOrSelf(pkgDir, realpath);
  const parts = realPkgDir.split(/[\\/]/);
  if (parts.includes("_npx") || parts.some((part) => part === "bunx" || part.startsWith("bunx-"))) return "npx";
  const inRoot = (root) => Boolean(root)
    && path.basename(realPkgDir) === "pi-web"
    && path.basename(path.dirname(realPkgDir)) === "@aiti-ai"
    && realpathOrSelf(path.dirname(path.dirname(realPkgDir)), realpath) === realpathOrSelf(root, realpath);
  if (inRoot(npmRoot)) return "global";
  if (inRoot(bunRoot)) return "bun-global";
  return "other";
}

function getGlobalNpmRoot({ exec = execFileSync } = {}) {
  const invocation = findNpmInvocation(["root", "-g"]);
  if (!invocation) return null;
  try {
    return exec(invocation.command, invocation.args, { encoding: "utf8", timeout: 30_000, env: npmChildEnv() }).trim();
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
    const spawnable = toSpawnInvocation(invocation.command, invocation.args);
    try {
      child = spawnChild(spawnable.command, spawnable.args, { stdio: ["inherit", "pipe", "pipe"], env: npmChildEnv(), ...spawnable.options });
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
  manager = "npm",
  registry,
  env = process.env,
  platform = process.platform,
  spawnChild = spawn,
  wait = sleep,
  retryDelaysMs = LOCK_RETRY_DELAYS_MS,
  log = console.log,
  ...io
} = {}) {
  let invocation;
  if (manager === "bun") {
    const bun = resolveCommandPath("bun", { env, platform });
    if (bun) invocation = { command: bun, args: bunInstallArgs(`@aiti-ai/pi-web@${version}`, { registry }) };
  } else {
    invocation = findNpmInvocation(npmInstallArgs(`@aiti-ai/pi-web@${version}`));
  }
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
    log(`${manager} could not replace the install (files still locked); retrying in ${Math.round(delay / 1_000)} s (${attempt}/${attempts - 1}) ...`);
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

// win32 keeps its short name ("win") in labels/paths (kept for the CLI output).
function releasePlatform(platform = process.platform) {
  return platform === "win32" ? "win" : platform;
}

// Asset naming must match scripts/build-release-archive.mjs: one universal
// .tar.xz covers every OS/arch (native binaries either dropped or shipped for
// all platforms). bsdtar (Windows 10 1803+ / macOS) and GNU tar on Linux all
// read xz with `tar -xf` — no external 7-Zip/xz needed on the consumer side.
function archiveAssetName(tag) {
  return `aiti-web-${tag}-universal.tar.xz`;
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
    const result = spawn(command, args, { encoding: "utf8", windowsHide: true });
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
  // format from the bytes, so -xf handles tar.xz (and the legacy tar.gz/zip
  // archives of older releases). GNU tar on Linux auto-detects compression
  // with -xf too (it shells out to xz).
  const tar =
    platform === "win32"
      ? path.join(env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
      : "tar";
  const result = spawn(tar, ["-xf", archivePath, "-C", destDir], { encoding: "utf8", windowsHide: true });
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
const NPM_PREFETCH_TIMEOUT_MS = 40 * 60_000;
const GIT_BUILD_TIMEOUT_MS = 40 * 60_000;
const GIT_SMOKE_TIMEOUT_MS = 120_000;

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

// The commit/rollback commands must not depend on the tree being replaced: after
// a successful commit the new version may predate these flags. A snapshot of the
// running updater (bin/ + package.json) is staged next to the target and used by
// the assistant for both phases (run it with --pkg-dir <install>).
function stageUpdaterCli({ pkgDir, paths, out = createOutput() }) {
  try {
    const cliDir = path.join(paths.stageRoot, "cli");
    fs.rmSync(cliDir, { recursive: true, force: true });
    fs.mkdirSync(cliDir, { recursive: true });
    fs.cpSync(path.join(pkgDir, "bin"), path.join(cliDir, "bin"), { recursive: true });
    fs.copyFileSync(path.join(pkgDir, "package.json"), path.join(cliDir, "package.json"));
    return path.join(cliDir, "bin", "pi-web.js");
  } catch (copyError) {
    out.warn(`could not stage the updater CLI (${copyError.message}); commit/rollback will use the installed one`);
    return null;
  }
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
// `installRoot`/`stageRoot` can be overridden by channels whose install layout
// sits deeper than one level (npm under node_modules, git under a repo parent).
function prefetchPaths(pkgDir, { realpath = fs.realpathSync, installRoot: rootOverride, stageRoot: stageOverride } = {}) {
  const installDir = realpathOrSelf(pkgDir, realpath);
  const installRoot = rootOverride || path.dirname(installDir);
  const stageRoot = stageOverride || path.join(installRoot, STAGE_DIR_NAME);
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

// npm installs come in two shapes that need different targets: a global prefix
// (<prefix>/lib/node_modules/@aiti-ai/pi-web) and a project dependency
// (<proj>/node_modules/@aiti-ai/pi-web). Both stage next to the project prefix.
function npmInstallRoot(installDir) {
  const resolved = path.resolve(installDir);
  const parts = resolved.split(path.sep);
  const index = parts.lastIndexOf("node_modules");
  if (index > 0) return parts.slice(0, index).join(path.sep) || path.sep;
  return path.dirname(resolved);
}

function isGitWorkTree(pkgDir, { exists = fs.existsSync } = {}) {
  return exists(path.join(pkgDir, ".git"));
}

function unsupportedPrefetchMessage(channel) {
  if (channel === "npx") {
    return "This pi-web runs from the npx cache; run `npx @aiti-ai/pi-web@latest` instead.";
  }
  return `Two-phase updates are not implemented for this ${channel} install.\n`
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
  const result = spawn(node, [path.join(appDir, "bin", "pi-web.js"), "--version"], { encoding: "utf8", timeout: 60_000, windowsHide: true });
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
  const cliPath = stageUpdaterCli({ pkgDir, paths, out });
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
      cliPath,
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
      if (entry === version || entry === "cli" || entry === STAGE_STATE_FILE || entry === ROLLBACK_RECORD_FILE) continue;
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
// the CLI, tests and the assistant all apply the same rules. `channel` selects
// the layout that has to be present (archive tree, npm package dir, git stage).
function describeCommitBlocker(state, { installDir, currentVersion, channel = "archive" } = {}) {
  if (!state || typeof state !== "object") return "no prefetched update is recorded";
  if (state.channel !== channel) return `the prefetched update belongs to the ${state.channel} channel`;
  if (state.status !== "done" && state.status !== "committed") {
    return `the prefetched update is "${state.status ?? "unknown"}", not ready`;
  }
  if (state.installDir && installDir && state.installDir !== installDir) {
    return `the prefetched update was staged for ${state.installDir}`;
  }
  if (channel === "archive" && typeof state.stagedAppDir !== "string") return "the prefetched update has no staged tree";
  if (channel === "npm" && typeof state.stagedAppDir !== "string") return "the prefetched update has no staged package";
  if (channel === "git") {
    if (typeof state.stagedSrc !== "string" || typeof state.toCommit !== "string") return "the prefetched update has no staged checkout";
  }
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
    const running = await runningForInstall(listRecords, paths.installDir);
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
  const paths = channelPaths({ pkgDir, exists, realpath });
  const state = readJsonFile(paths.statePath);
  const rollback = readJsonFile(paths.rollbackPath);
  let stagedReady = false;
  if (state?.channel === "archive") {
    stagedReady = Boolean(state.stagedAppDir)
      && exists(state.stagedAppDir)
      && readReleaseVersion(state.stagedAppDir, { exists }) === state.version;
  } else if (state?.channel === "npm") {
    stagedReady = Boolean(state.stagedAppDir)
      && readPackageVersion(state.stagedAppDir) === state.version;
  } else if (state?.channel === "git") {
    stagedReady = Boolean(state.stagedSrc)
      && exists(path.join(state.stagedSrc, distDirOf(state), "BUILD_ID"))
      && exists(path.join(state.stagedSrc, "node_modules"));
  }
  return {
    ok: true,
    phase: "status",
    channel: paths.channel,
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
// Channel-aware install root: npm and git installs sit deeper than one level,
// so every phase must agree on where the stage, lock and state files live.
function channelPaths({ pkgDir, exists = fs.existsSync, realpath = fs.realpathSync } = {}) {
  const installDir = realpathOrSelf(pkgDir, realpath);
  const channel = detectChannel({ pkgDir, exists });
  if (channel === "npm") {
    const installRoot = npmInstallRoot(installDir);
    return { channel, ...prefetchPaths(pkgDir, { realpath, installRoot }) };
  }
  if (channel === "git") {
    return { channel, ...gitStagePaths(installDir) };
  }
  return { channel, ...prefetchPaths(pkgDir, { realpath }) };
}

function cleanPrefetch({
  pkgDir,
  keep = 1,
  realpath = fs.realpathSync,
  exists = fs.existsSync,
  out = createOutput(),
} = {}) {
  const paths = channelPaths({ pkgDir, exists, realpath });
  const removed = [];
  const keepCount = Number.isSafeInteger(keep) && keep >= 0 ? keep : 1;
  const rollback = readJsonFile(paths.rollbackPath);
  const protectedDirs = new Set([path.resolve(paths.installDir)]);
  if (rollback?.fromDir) protectedDirs.add(path.resolve(rollback.fromDir));
  if (rollback?.backupNodeModules) protectedDirs.add(path.resolve(path.dirname(rollback.backupNodeModules)));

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

  // npm keeps its backups next to the package (<pkg>.old-<ts> / .failed-<ts>).
  // Remove all but the newest `keep` and anything the rollback record needs.
  const packageParent = path.dirname(paths.installDir);
  const backupPrefixes = [`${path.basename(paths.installDir)}.old-`, `${path.basename(paths.installDir)}.failed-`];
  const backups = readdirSafe(packageParent)
    .filter((entry) => backupPrefixes.some((prefix) => entry.startsWith(prefix)))
    .map((entry) => path.join(packageParent, entry))
    .filter((dir) => !protectedDirs.has(path.resolve(dir)))
    .sort((left, right) => right.localeCompare(left));
  const keptBackups = backups.slice(0, keepCount);
  for (const dir of backups.slice(keepCount)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch (cleanError) {
      out.warn(`Could not remove ${dir}: ${cleanError.message}`);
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
    keptBackups,
  };
}

// ---- npm channel ---------------------------------------------------------
//
// npm can download and extract a complete, self-contained tree before the stop
// window: `--install-strategy=nested` keeps every dependency inside the
// package's own node_modules, so the staged tree is a single directory that can
// be renamed into place. `--offline` alone would still spend the extraction
// time inside the window (measured ~24 s for a 700 MB tree), which is why the
// staging install is the primary path and the cache only backs the fallback.

function readPackageVersion(dir, { readFile = fs.readFileSync } = {}) {
  try {
    const pkg = JSON.parse(readFile(path.join(dir, "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

// Approximate on-disk size of a tree (bounded: a runaway directory must not
// stall a prefetch). Used only for the free-space precheck.
function dirSizeBytes(dir, { exists = fs.existsSync, limit = 60_000 } = {}) {
  if (!exists(dir)) return 0;
  let total = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length > 0 && seen < limit) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      const full = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      } catch {
        // vanished or unreadable: skip it
      }
      if (seen >= limit) break;
    }
  }
  return total;
}

// Same registry for prefetch and for any later offline install: npm keys its
// cache by registry URL, so a mismatch turns `--offline` into ENOTCACHED
// (measured on npm 11.6).
function resolveNpmRegistry({ env = process.env, spawnSync: spawn = spawnSync } = {}) {
  const override = typeof env.PI_WEB_UPDATE_REGISTRY === "string" ? env.PI_WEB_UPDATE_REGISTRY.trim() : "";
  if (override) return override;
  const invocation = findNpmInvocation(["config", "get", "registry"]);
  if (invocation) {
    const result = spawn(invocation.command, invocation.args, { encoding: "utf8", timeout: 30_000, windowsHide: true, env: npmChildEnv(env) });
    const value = (result.stdout || "").trim();
    if (result.status === 0 && /^https?:\/\//.test(value)) return value;
  }
  // No npm (a bun-only host): read the same config files both tools honor.
  return registryFromConfigFiles({ env }) || "https://registry.npmjs.org";
}

/** registry= from an .npmrc (the line npm and bun both read). */
function registryFromNpmrc(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^\s*registry\s*=\s*(\S+)\s*$/.exec(line);
    if (match) return match[1];
  }
  return null;
}

/** [install] registry = "..." from a bunfig.toml. */
function registryFromBunfig(text) {
  let inInstall = false;
  for (const line of String(text).split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (section) {
      inInstall = section[1].trim() === "install";
      continue;
    }
    if (!inInstall) continue;
    const match = /^\s*registry\s*=\s*"([^"]+)"/.exec(line);
    if (match) return match[1];
  }
  return null;
}

/** npm config's answer without npm: .npmrc first (npm's order), then bunfig.toml. */
function registryFromConfigFiles({
  env = process.env,
  cwd = process.cwd(),
  readFile = fs.readFileSync,
  homedirFn = os.homedir,
} = {}) {
  const home = env.HOME || env.USERPROFILE || homedirFn();
  for (const file of [join(cwd, ".npmrc"), join(home, ".npmrc")]) {
    try {
      const value = registryFromNpmrc(readFile(file, "utf8"));
      if (value) return value;
    } catch {
      // missing or unreadable: try the next source
    }
  }
  for (const file of [join(cwd, "bunfig.toml"), join(home, ".bunfig.toml")]) {
    try {
      const value = registryFromBunfig(readFile(file, "utf8"));
      if (value) return value;
    } catch {
      // missing or unreadable: try the next source
    }
  }
  return null;
}

/** Latest version straight from the registry's JSON metadata. */
async function fetchLatestFromRegistry({ registry, fetchImpl = fetch, reason } = {}) {
  const base = String(registry || "https://registry.npmjs.org").replace(/\/+$/, "");
  const prefix = reason ? `${reason}; ` : "";
  let response;
  try {
    response = await fetchImpl(`${base}/@aiti-ai%2Fpi-web/latest`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (fetchError) {
    throw new Error(`${prefix}could not reach ${base}: ${fetchError.message}`);
  }
  if (!response.ok) throw new Error(`${prefix}${base} returned HTTP ${response.status}`);
  const { version } = await response.json();
  if (typeof version !== "string" || !parseAppVersion(version)) throw new Error(`${prefix}${base} returned an invalid version`);
  return version;
}

async function resolveNpmTarget({ to, registry, spawnSync: spawn = spawnSync, fetchImpl = fetch } = {}) {
  const requested = typeof to === "string" ? to.trim() : "";
  if (requested && !parseAppVersion(requested)) throw new Error(`invalid version: ${requested}`);
  if (requested) return requested;
  const invocation = findNpmInvocation(["view", "@aiti-ai/pi-web", "version", "--registry", registry]);
  if (invocation) {
    const result = spawn(invocation.command, invocation.args, { encoding: "utf8", timeout: 120_000, windowsHide: true, env: npmChildEnv() });
    const latest = (result.stdout || "").trim().split("\n").pop()?.replace(/^v/, "") || "";
    if (result.status === 0 && parseAppVersion(latest)) return latest;
    // A broken npm shim on a bun-only host: the registry has the same answer.
    return fetchLatestFromRegistry({ registry, fetchImpl, reason: (result.stderr || result.stdout || "npm view failed").trim().slice(0, 300) });
  }
  return fetchLatestFromRegistry({ registry, fetchImpl });
}

/** Which package manager owns this install: bun for a bun global install,
 *  otherwise npm when it exists, else bun (a bun-only host). */
function resolvePackageManager({
  pkgDir,
  env = process.env,
  platform = process.platform,
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  spawnSync: spawn = spawnSync,
} = {}) {
  const kind = getInstallKind({
    pkgDir,
    npmRoot: getGlobalNpmRoot({ exec: spawn }),
    bunRoot: getGlobalBunRoot({ env, exists }),
    realpath,
  });
  if (kind === "bun-global") return "bun";
  if (hasNpm({ platform, exists })) return "npm";
  return hasBun({ env, platform, exists }) ? "bun" : "npm";
}

// bun has no `--prefix` install; a stage directory with a package.json is the
// portable equivalent (`bun install --cwd`). The package lands hoisted at
// <stage>/node_modules/@aiti-ai/pi-web, the same path npm's stage uses.
function writeBunStageManifest(stagePrefix, version, { mkdir = fs.mkdirSync, writeFile = fs.writeFileSync } = {}) {
  mkdir(stagePrefix, { recursive: true });
  writeFile(
    join(stagePrefix, "package.json"),
    `${JSON.stringify({ name: "pi-web-update-stage", private: true, dependencies: { "@aiti-ai/pi-web": version } }, null, 2)}\n`,
  );
}

// Nested layout is the point: everything the package needs ends up under
// <stage>/node_modules/@aiti-ai/pi-web, so the commit is one rename.
function npmPrefetchArgs({ spec, stagePrefix, cacheDir, registry }) {
  const args = [
    "install",
    "--prefix", stagePrefix,
    "--install-strategy=nested",
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
  ];
  if (cacheDir) args.push("--cache", cacheDir);
  if (registry) args.push("--registry", registry);
  args.push(spec);
  return args;
}

// Line-streaming child process: prefetches and builds take minutes, so their
// output has to reach the panel/CLI as it happens (never buffered to the end).
function runStreaming(command, args, {
  cwd,
  env,
  timeoutMs = NPM_PREFETCH_TIMEOUT_MS,
  spawn = spawnProcess,
  onLine = () => {},
} = {}) {
  return new Promise((resolve) => {
    let child;
    let tail = "";
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    const spawnable = toSpawnInvocation(command, args, { env });
    try {
      child = spawn(spawnable.command, spawnable.args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...spawnable.options });
    } catch (error) {
      finish({ code: 1, tail: error.message });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      finish({ code: 1, tail: `timed out after ${Math.round(timeoutMs / 1000)} s\n${tail}` });
    }, timeoutMs);
    timer.unref?.();
    const consume = (stream) => {
      if (!stream) return;
      stream.setEncoding("utf8");
      let buffer = "";
      stream.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const text = line.trimEnd();
          if (!text) continue;
          tail = `${tail}${text}\n`.slice(-8000);
          onLine(text);
        }
      });
    };
    consume(child.stdout);
    consume(child.stderr);
    child.on("error", (error) => {
      clearTimeout(timer);
      finish({ code: 1, tail: `${tail}\n${error.message}`.slice(-8000) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ code: code === null ? 1 : code, tail });
    });
  });
}

async function prefetchNpm({
  pkgDir,
  currentVersion,
  to,
  env = process.env,
  registry,
  manager,
  spawnSync: spawn = spawnSync,
  runStreaming: stream = runStreaming,
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  out = createOutput(),
  now = Date.now,
  reuse = true,
} = {}) {
  const installDir = realpathOrSelf(pkgDir, realpath);
  const installRoot = npmInstallRoot(installDir);
  const paths = prefetchPaths(pkgDir, { realpath, installRoot });
  const registryValue = registry || resolveNpmRegistry({ env, spawnSync: spawn });
  // A bun global install (or a bun-only host) stages through bun; npm is the default.
  const managerValue = manager === "bun" || manager === "npm"
    ? manager
    : resolvePackageManager({ pkgDir, env, exists, realpath, spawnSync: spawn });
  let version;
  try {
    version = await resolveNpmTarget({ to, registry: registryValue, spawnSync: spawn });
  } catch (resolveError) {
    return { ok: false, phase: "download", channel: "npm", code: "resolve", message: `Could not resolve @aiti-ai/pi-web: ${resolveError.message}` };
  }
  if (!isParsableAppVersion(currentVersion)) {
    return {
      ok: false,
      phase: "download",
      channel: "npm",
      code: "version-unparsable",
      message: `cannot compare local version "${currentVersion}" with ${version} (unrecognised version scheme — expected X.Y.Z or X.Y.Z-aiti.N); install explicitly with: ${managerValue === "bun" ? "bun install -g --trust" : "npm install -g"} @aiti-ai/pi-web@${version}`,
    };
  }
  if (!isNewerStableVersion(version, currentVersion)) {
    out.log(`pi-web ${currentVersion} is up to date (${managerValue} latest: ${version}).`);
    return { ok: true, phase: "download", channel: "npm", upToDate: true, version: currentVersion, latest: version };
  }

  const startedAt = now();
  const stagePrefix = path.join(paths.stageRoot, `${managerValue}-${version}`);
  const stagedAppDir = path.join(stagePrefix, "node_modules", "@aiti-ai", "pi-web");
  const cacheDir = path.join(paths.stageRoot, "npm-cache");
  const cliPath = stageUpdaterCli({ pkgDir, paths, out });
  const previous = readJsonFile(paths.statePath);
  const reusable = previous?.channel === "npm"
    && previous.status === "done"
    && previous.version === version
    && previous.fromVersion === currentVersion
    && previous.stagedAppDir === stagedAppDir
    && previous.registry === registryValue
    && (previous.installManager ?? "npm") === managerValue
    && readPackageVersion(stagedAppDir) === version
    && exists(path.join(stagedAppDir, ".next", "BUILD_ID"));
  if (reuse && reusable) {
    out.log(`Update ${version} is already staged at ${stagedAppDir} — reusing it.`);
    return {
      ok: true,
      phase: "download",
      channel: "npm",
      version,
      installRoot: paths.installRoot,
      stagedAppDir,
      cacheDir,
      registry: registryValue,
      installManager: managerValue,
      installStrategy: managerValue === "bun" ? "hoisted" : "nested",
      sizeBytes: previous.stagedBytes ?? null,
      durationMs: 0,
      reused: true,
    };
  }

  // The staged tree is roughly the size of the installed package; demand room
  // for it next to the install that stays behind as the rollback capital.
  const installedBytes = dirSizeBytes(installDir, { exists });
  const required = Math.max(Math.round(installedBytes * 2.2), 512 * 1024 * 1024);
  const free = freeBytes(paths.installRoot);
  if (free !== null && free < required) {
    return {
      ok: false,
      phase: "download",
      channel: "npm",
      code: "disk",
      message: `not enough free space under ${paths.installRoot}: ${Math.round(free / 1024 / 1024)} MB free,`
        + ` about ${Math.round(required / 1024 / 1024)} MB needed (run \`pi-web update --clean\` first)`,
    };
  }

  const bunPath = managerValue === "bun" ? resolveCommandPath("bun", { env }) : null;
  const invocation = managerValue === "bun" ? null : findNpmInvocation(npmPrefetchArgs({
    spec: `@aiti-ai/pi-web@${version}`,
    stagePrefix,
    cacheDir,
    registry: registryValue,
  }));
  if (managerValue === "bun" ? !bunPath : !invocation) {
    return { ok: false, phase: "download", channel: "npm", code: managerValue, message: `could not find ${managerValue}` };
  }

  try {
    fs.rmSync(stagePrefix, { recursive: true, force: true });
    let result;
    if (managerValue === "bun") {
      writeBunStageManifest(stagePrefix, version);
      out.log(`Downloading @aiti-ai/pi-web@${version} into ${stagePrefix} (bun, registry ${registryValue}) ...`);
      result = await stream(bunPath, ["install", "--cwd", stagePrefix, ...(registryValue ? ["--registry", registryValue] : [])], {
        env: { ...npmChildEnv(env), BUN_INSTALL_CACHE_DIR: cacheDir },
        timeoutMs: NPM_PREFETCH_TIMEOUT_MS,
        onLine: (line) => out.log(`  ${line}`),
      });
    } else {
      out.log(`Downloading @aiti-ai/pi-web@${version} into ${stagePrefix} (nested layout, registry ${registryValue}) ...`);
      result = await stream(invocation.command, invocation.args, {
        env: npmChildEnv(env),
        timeoutMs: NPM_PREFETCH_TIMEOUT_MS,
        onLine: (line) => out.log(`  ${line}`),
      });
    }
    if (result.code !== 0) {
      throw new Error(`${managerValue} install exited ${result.code}: ${result.tail.trim().split("\n").slice(-4).join(" | ").slice(-400)}`);
    }
    const stagedVersion = readPackageVersion(stagedAppDir);
    if (stagedVersion !== version) {
      throw new Error(`staged package.json says ${stagedVersion ?? "nothing"}, expected ${version}`);
    }
    if (!exists(path.join(stagedAppDir, ".next", "BUILD_ID"))) {
      throw new Error("staged tree has no .next/BUILD_ID — the package did not ship a prebuilt app");
    }
    const probe = stagedVersionProbe(stagedAppDir, { spawnSync: spawn });
    if (!probe.ok || probe.version !== version) {
      throw new Error(`staged tree cannot report its version (got ${probe.version || probe.stderr || "nothing"}, expected ${version})`);
    }
    // Bare imports in the prebuilt .next tree (e.g. .next/server/instrumentation
    // importing jiti) resolve against the PACKAGE ROOT's node_modules. The
    // nested stage install buries transitive deps under their parents (jiti
    // inside @earendil-works/pi-coding-agent/node_modules), so the committed
    // tree would fail its very first request with ERR_MODULE_NOT_FOUND — the
    // server comes up, answers 500 everywhere, and NSSM keeps restarting it.
    // Re-install the package's own dependency tree at the package root: npm
    // materializes the default-hoisted resolution surface there — the same
    // layout the prebuilt .next was built against. Fatal on failure: committing
    // an unresolvable tree is what broke the served app.
    let hoist;
    out.log("Materializing the runtime dependency surface at the package root (bare .next imports resolve there) ...");
    if (managerValue === "bun") {
      hoist = await stream(bunPath, ["install", "--cwd", stagedAppDir, "--production", ...(registryValue ? ["--registry", registryValue] : [])], {
        env: { ...npmChildEnv(env), BUN_INSTALL_CACHE_DIR: cacheDir },
        timeoutMs: NPM_PREFETCH_TIMEOUT_MS,
        onLine: (line) => out.log(`  ${line}`),
      });
    } else {
      const hoistInvocation = findNpmInvocation([
        "install", "--prefix", stagedAppDir,
        "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error",
        ...(cacheDir ? ["--cache", cacheDir] : []),
        ...(registryValue ? ["--registry", registryValue] : []),
      ]);
      if (!hoistInvocation) {
        throw new Error("could not find npm for the dependency hoist pass");
      }
      hoist = await stream(hoistInvocation.command, hoistInvocation.args, {
        env: npmChildEnv(env),
        timeoutMs: NPM_PREFETCH_TIMEOUT_MS,
        onLine: (line) => out.log(`  ${line}`),
      });
    }
    if (hoist.code !== 0) {
      throw new Error(`dependency hoist install exited ${hoist.code}: ${hoist.tail.trim().split("\n").slice(-4).join(" | ").slice(-400)}`);
    }
    const stagedBytes = dirSizeBytes(stagedAppDir, { exists });
    const state = {
      schemaVersion: 1,
      channel: "npm",
      cliPath,
      status: "done",
      version,
      fromVersion: currentVersion,
      installDir,
      installRoot: paths.installRoot,
      installKind: installDir.split(path.sep).includes("node_modules") ? "project" : "unknown",
      stagedAppDir,
      stagePrefix,
      cacheDir,
      registry: registryValue,
      installManager: managerValue,
      installStrategy: managerValue === "bun" ? "hoisted" : "nested",
      stagedBytes,
      createdAt: new Date().toISOString(),
      durationMs: now() - startedAt,
    };
    writeJsonFile(paths.statePath, state);
    for (const entry of readdirSafe(paths.stageRoot)) {
      if (entry === path.basename(stagePrefix) || entry === "npm-cache" || entry === "cli" || entry === STAGE_STATE_FILE || entry === ROLLBACK_RECORD_FILE) continue;
      fs.rmSync(path.join(paths.stageRoot, entry), { recursive: true, force: true });
    }
    out.log(`Prefetched ${version} into ${stagedAppDir} (${Math.round(stagedBytes / 1024 / 1024)} MB; the server kept running).`);
    return {
      ok: true,
      phase: "download",
      channel: "npm",
      version,
      installRoot: paths.installRoot,
      stagedAppDir,
      cacheDir,
      registry: registryValue,
      installManager: managerValue,
      installStrategy: managerValue === "bun" ? "hoisted" : "nested",
      sizeBytes: stagedBytes,
      durationMs: state.durationMs,
      reused: false,
    };
  } catch (prefetchError) {
    try {
      fs.rmSync(stagePrefix, { recursive: true, force: true });
    } catch {
      // the self-checks reject a broken tree on the next run anyway
    }
    return { ok: false, phase: "download", channel: "npm", code: "prefetch", message: prefetchError.message };
  }
}

// Same-filesystem renames keep the stop window tiny; a cross-device stage falls
// back to a copy (slower, still correct) instead of failing after the server
// already stopped.
function moveTree(from, to, { copy = (source, dest) => fs.cpSync(source, dest, { recursive: true }) } = {}) {
  try {
    fs.renameSync(from, to);
    return "rename";
  } catch (renameError) {
    if (renameError.code !== "EXDEV") throw renameError;
    copy(from, to);
    fs.rmSync(from, { recursive: true, force: true });
    return "copy";
  }
}

async function commitNpm({
  pkgDir,
  currentVersion,
  listRecords,
  formatRecord = (record) => String(record),
  env = process.env,
  spawnSync: spawn = spawnSync,
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  out = createOutput(),
  now = Date.now,
} = {}) {
  const installDir = realpathOrSelf(pkgDir, realpath);
  const installRoot = npmInstallRoot(installDir);
  const paths = prefetchPaths(pkgDir, { realpath, installRoot });
  const startedAt = now();
  const state = readJsonFile(paths.statePath);
  const blocker = describeCommitBlocker(state, { installDir, currentVersion, channel: "npm" });
  if (blocker) return { ok: false, phase: "commit", channel: "npm", code: "state", message: blocker };

  if (typeof listRecords === "function") {
    const running = await runningForInstall(listRecords, paths.installDir);
    if (running.length > 0) {
      return {
        ok: false,
        phase: "commit",
        channel: "npm",
        code: "running",
        message: `pi-web is running:\n${running.map(formatRecord).join("\n")}\nRun \`pi-web stop\` first, then update.`,
      };
    }
  }

  const stagedAppDir = state.stagedAppDir;
  if (readPackageVersion(stagedAppDir) !== state.version) {
    return {
      ok: false,
      phase: "commit",
      channel: "npm",
      code: "missing",
      message: `the staged tree for ${state.version} is gone (${stagedAppDir}) — run \`pi-web update --download\` again`,
    };
  }

  const backupDir = `${installDir}.old-${timestampSlug()}`;
  fs.renameSync(installDir, backupDir);
  let method;
  try {
    method = moveTree(stagedAppDir, installDir);
    const installed = readPackageVersion(installDir);
    if (installed !== state.version) {
      throw new Error(`after the swap ${installed ?? "nothing"} is on disk, expected ${state.version}`);
    }
  } catch (swapError) {
    // Put the previous tree back before reporting: a failed commit must leave a
    // runnable install behind (the service is started again by the caller).
    try {
      fs.rmSync(installDir, { recursive: true, force: true });
      fs.renameSync(backupDir, installDir);
    } catch {
      // the caller still has the backup path to recover from manually
    }
    return {
      ok: false,
      phase: "commit",
      channel: "npm",
      code: "swap",
      message: `swap failed: ${swapError.message} (previous install restored from ${backupDir})`,
    };
  }

  // Keep npm's global tree metadata roughly in sync; a failure here is cosmetic
  // (the on-disk version is what counts) and must not fail the update. A bun
  // install is skipped: bun rewrites its own lockfile on the next install.
  const manager = state.installManager ?? "npm";
  if (manager !== "bun" && installDir.split(path.sep).includes("node_modules")) {
    const invocation = findNpmInvocation(["install", "-g", "--package-lock-only", "--offline", "--no-audit", "--no-fund"]);
    if (invocation) {
      try {
        spawn(invocation.command, invocation.args, { timeout: 120_000, windowsHide: true, encoding: "utf8", env: npmChildEnv() });
      } catch {
        out.warn("could not refresh npm's global lockfile (cosmetic only)");
      }
    }
  }

  const record = {
    schemaVersion: 1,
    channel: "npm",
    fromVersion: state.fromVersion,
    toVersion: state.version,
    fromDir: backupDir,
    toDir: installDir,
    committedAt: new Date().toISOString(),
  };
  writeJsonFile(paths.rollbackPath, record);
  writeJsonFile(paths.statePath, { ...state, status: "committed", committedAt: record.committedAt, committedTo: installDir });
  return {
    ok: true,
    phase: "commit",
    channel: "npm",
    fromVersion: state.fromVersion,
    toVersion: state.version,
    targetDir: installDir,
    backupPath: backupDir,
    method,
    durationMs: now() - startedAt,
  };
}

function rollbackNpm({
  pkgDir,
  realpath = fs.realpathSync,
  exists = fs.existsSync,
  out = createOutput(),
} = {}) {
  const installDir = realpathOrSelf(pkgDir, realpath);
  const paths = prefetchPaths(pkgDir, { realpath, installRoot: npmInstallRoot(installDir) });
  const record = readJsonFile(paths.rollbackPath);
  if (!record || record.channel !== "npm") {
    return { ok: false, phase: "rollback", channel: "npm", code: "record", message: "no npm update has been committed from here" };
  }
  // The rollback record must describe THIS install: a stale record from an earlier
  // update used to be executed blindly and swapped the current tree for an ancient
  // backup (one failed upgrade silently downgraded a working install). The record
  // is only valid while the tree it produced is still the installed one.
  const recordedTarget = record.toDir ? realpathOrSelf(record.toDir, realpath) : null;
  const installedVersion = readPackageVersion(installDir);
  if (recordedTarget !== installDir || (record.toVersion && installedVersion !== record.toVersion)) {
    return {
      ok: false,
      phase: "rollback",
      channel: "npm",
      code: "stale",
      message: `the recorded rollback (${record.fromVersion} -> ${record.toVersion} at ${record.toDir}) does not match the current install (${installedVersion} at ${installDir}); refusing to touch it`,
    };
  }
  if (!exists(record.fromDir) || readPackageVersion(record.fromDir) !== record.fromVersion) {
    return {
      ok: false,
      phase: "rollback",
      channel: "npm",
      code: "missing",
      message: `the previous install ${record.fromDir} (${record.fromVersion}) is no longer usable`,
    };
  }
  const failedDir = `${installDir}.failed-${timestampSlug()}`;
  if (exists(installDir)) fs.renameSync(installDir, failedDir);
  fs.renameSync(record.fromDir, installDir);
  const restored = readPackageVersion(installDir);
  if (restored !== record.fromVersion) {
    return {
      ok: false,
      phase: "rollback",
      channel: "npm",
      code: "verify",
      message: `restored tree reports ${restored ?? "nothing"}, expected ${record.fromVersion}`,
    };
  }
  writeJsonFile(paths.rollbackPath, { ...record, rolledBackAt: new Date().toISOString() });
  out.log(`Restored ${record.fromVersion} at ${installDir}; ${failedDir} is left in place.`);
  return {
    ok: true,
    phase: "rollback",
    channel: "npm",
    fromVersion: record.toVersion,
    toVersion: record.fromVersion,
    restoredDir: installDir,
    keptDir: failedDir,
  };
}

// ---- git checkout channel ------------------------------------------------
//
// A git checkout upgrades with `npm ci` plus `next build`: minutes of CPU and
// I/O that used to run inside the stop window. The prefetch snapshots the target
// commit with `git archive` (never touching the working tree), installs and
// builds in that snapshot, then boots it once on a throwaway port with an
// isolated data dir — the stop window only fast-forwards and swaps two trees.

// Env for git/npm/build runs: a prod build must never inherit a dev server's
// env (PI_WEB_DEV_DIST / PI_WEB_DIST_DIR / TURBOPACK / NODE_ENV=development),
// which has silently polluted prod artifacts before.
const BUILD_ENV_KEEP = [
  "PATH", "PATHEXT", "ComSpec", "SystemRoot", "SYSTEMROOT", "WINDIR",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "USERNAME", "USER",
  "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "TERM",
];

function buildEnvironment({ env = process.env, extra = {} } = {}) {
  const clean = {};
  for (const key of BUILD_ENV_KEEP) {
    if (env[key] !== undefined) clean[key] = env[key];
  }
  clean.NODE_OPTIONS = env.NODE_OPTIONS || "--max-old-space-size=8192";
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

function runGitSync(cwd, args, { spawnSync: spawn = spawnSync, env, timeoutMs = 120_000 } = {}) {
  const result = spawn("git", args, { cwd, encoding: "utf8", timeout: timeoutMs, windowsHide: true, env });
  return {
    code: result.status === 0 ? 0 : (typeof result.status === "number" ? result.status : 1),
    stdout: String(result.stdout || "").trim(),
    stderr: String(result.stderr || "").trim(),
    error: result.error ? String(result.error.message || result.error) : null,
  };
}

function gitFailure(result, action) {
  return `${action} failed${result.error ? `: ${result.error}` : ""}: ${(result.stderr || result.stdout || "git exited non-zero").slice(-400)}`;
}

// Stage root for a checkout: a sibling of the repo (never inside it, so the
// working tree and `git status` stay clean), on the same filesystem.
function gitStagePaths(repo) {
  const repoDir = path.resolve(repo);
  const stageRoot = path.join(path.dirname(repoDir), STAGE_DIR_NAME, path.basename(repoDir));
  return prefetchPaths(repoDir, { installRoot: path.dirname(repoDir), stageRoot });
}

// Read-only decision about whether this checkout can be fast-forwarded.
function planGitUpdate({
  repo,
  ref = "origin/main",
  fetch = true,
  env,
  spawnSync: spawn = spawnSync,
  git = (args, options) => runGitSync(repo, args, { spawnSync: spawn, env, ...options }),
} = {}) {
  if (fetch) {
    const fetched = git(["fetch", "--prune", "origin"], { timeoutMs: 180_000 });
    if (fetched.code !== 0) return { ok: false, code: "fetch", message: gitFailure(fetched, "git fetch") };
  }
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.code !== 0) return { ok: false, code: "status", message: gitFailure(dirty, "git status") };
  const dirtyFiles = dirty.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  if (dirtyFiles.length > 0) {
    return {
      ok: false,
      code: "dirty",
      message: `${dirtyFiles.length} tracked file(s) have uncommitted changes — commit or stash them first`,
      files: dirtyFiles.slice(0, 20),
    };
  }
  const counts = git(["rev-list", "--left-right", "--count", `HEAD...${ref}`]);
  if (counts.code !== 0) return { ok: false, code: "ref", message: gitFailure(counts, `git rev-list ${ref}`) };
  const [ahead, behind] = counts.stdout.split(/\s+/).map((value) => Number(value) || 0);
  const fromCommit = git(["rev-parse", "HEAD"]).stdout;
  if (ahead > 0) {
    return {
      ok: false,
      code: "ahead",
      message: `this checkout has ${ahead} commit(s) not on ${ref} — fast-forward is impossible (push or merge first)`,
      ahead,
      behind,
      fromCommit,
    };
  }
  if (!(behind > 0)) {
    return { ok: true, upToDate: true, ref, fromCommit, ahead: 0, behind: 0 };
  }
  const toCommit = git(["rev-parse", ref]).stdout;
  if (!/^[0-9a-f]{7,40}$/i.test(toCommit)) return { ok: false, code: "ref", message: `could not resolve ${ref}` };
  const shown = git(["show", `${toCommit}:package.json`]);
  if (shown.code !== 0) return { ok: false, code: "manifest", message: gitFailure(shown, "git show package.json") };
  let toVersion = null;
  try {
    toVersion = JSON.parse(shown.stdout)?.version ?? null;
  } catch {
    toVersion = null;
  }
  if (typeof toVersion !== "string" || !parseAppVersion(toVersion)) {
    return { ok: false, code: "manifest", message: `package.json at ${ref} has no usable version` };
  }
  // An untracked file that the target commit also adds would block the merge
  // halfway through the stop window. Detect it while the server still runs.
  const changed = git(["diff", "--name-only", `HEAD..${toCommit}`]).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const untracked = git(["ls-files", "--others", "--exclude-standard"]).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith(`${STAGE_DIR_NAME}/`));
  const untrackedSet = new Set(untracked);
  const collisions = changed.filter((file) => untrackedSet.has(file));
  if (collisions.length > 0) {
    return {
      ok: false,
      code: "collision",
      message: `${collisions.length} untracked file(s) would be overwritten by the fast-forward`,
      files: collisions.slice(0, 20),
    };
  }
  return { ok: true, ref, fromCommit, toCommit, ahead: 0, behind, toVersion };
}

/** Is this checkout on a branch, or on a detached HEAD (a tag/release pin)? */
function isDetachedHead(git) {
  const head = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  return head.code === 0 && head.stdout === "HEAD";
}

/** Branch-name fragment: version + timestamp, no ref-illegal characters. */
function backupBranchName(version, stamp) {
  const cleaned = String(version ?? "unknown").replace(/[^0-9A-Za-z._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
  return `update-backup/${stamp}-${cleaned}`;
}

/** Park the pre-update commit on a branch before anything touches the checkout.
 *
 *  `git checkout --detach` and `git merge` both move HEAD away from whatever the
 *  operator was standing on; without a ref pointing at it the previous state is
 *  only reachable through the reflog until GC. A branch costs nothing, shows up in
 *  every git UI, and is the anchor the rollback message points at. */
function createBackupBranch({ repo, commit, version, now = Date.now, spawnSync: spawn = spawnSync, env }) {
  if (!/^[0-9a-f]{7,40}$/i.test(String(commit ?? ""))) {
    return { ok: false, message: `cannot back up an unknown commit (${commit ?? "none"})` };
  }
  const git = (args) => runGitSync(repo, args, { spawnSync: spawn, env });
  const stamp = new Date(now()).toISOString().replace(/[:]/g, "-").replace(/\.\d+Z$/, "Z");
  const base = backupBranchName(version, stamp);
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const name = attempt === 1 ? base : `${base}-${attempt}`;
    // for-each-ref prints nothing for a missing ref (and exits 0), unlike
    // rev-parse --verify which needs --quiet to stay quiet on failure.
    const taken = git(["for-each-ref", "--format=%(refname)", `refs/heads/${name}`]);
    if (taken.code === 0 && taken.stdout.trim()) continue;
    const created = git(["branch", name, commit]);
    if (created.code === 0) return { ok: true, name };
    // A concurrent creator can still win the race; try the next suffix.
    if (/already exists/i.test(`${created.stderr} ${created.stdout}`)) continue;
    return { ok: false, message: gitFailure(created, `git branch ${name}`) };
  }
  return { ok: false, message: `could not find a free backup branch name near ${base}` };
}

/** Turbopack externalizes `serverExternalPackages` as `<pkg>-<hash>` symlinks that point
 *  at the absolute node_modules path **seen at build time**. A git update builds in a
 *  staging tree and swaps the result in, so every one of those links dies with the staging
 *  directory and the app answers 500 ("Cannot find module undici-<hash>"). Retarget them to
 *  the install the trees now live in — the relative layout is identical by construction. */
function relinkExternalShims(distRoot, fromPrefix, toPrefix, { exists = fs.existsSync, platform = process.platform } = {}) {
  if (!exists(distRoot)) return { relinked: 0, skipped: 0 };
  const normalizedFrom = path.resolve(fromPrefix);
  let relinked = 0;
  let skipped = 0;

  const retarget = (linkPath) => {
    let target = "";
    try { target = fs.readlinkSync(linkPath); } catch { return; }
    const absolute = path.isAbsolute(target) ? path.resolve(target) : path.resolve(path.dirname(linkPath), target);
    const relativeTarget = path.relative(normalizedFrom, absolute);
    if (!relativeTarget || relativeTarget.startsWith("..") || path.isAbsolute(relativeTarget)) { skipped += 1; return; }
    const newTarget = path.join(toPrefix, relativeTarget);
    try {
      // rmSync follows a link to a directory and refuses (EISDIR); unlink removes the link
      // itself and Windows junctions need rmdir.
      try { fs.unlinkSync(linkPath); } catch { fs.rmdirSync(linkPath); }
      fs.symlinkSync(newTarget, linkPath, platform === "win32" ? "junction" : "dir");
      relinked += 1;
    } catch {
      skipped += 1;
    }
  };

  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      let isLink = entry.isSymbolicLink();
      if (!isLink) {
        try { isLink = fs.lstatSync(entryPath).isSymbolicLink(); } catch { isLink = false; }
      }
      if (isLink) { retarget(entryPath); continue; }
      // Scoped packages keep their shim one level deeper (<distDir>/node_modules/@scope/pkg-<hash>).
      if (entry.isDirectory() && entry.name.startsWith("@") && depth < 2) walk(entryPath, depth + 1);
    }
  };

  walk(distRoot, 1);
  return { relinked, skipped };
}

function tarBinary(platform = process.platform, env = process.env) {
  return platform === "win32"
    ? path.join(env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
    : "tar";
}

// `git archive <commit> | tar -x -C <dir>`: a snapshot without .git, without a
// registered worktree and without touching the checkout.
function extractGitArchive(repo, commit, destDir, {
  platform = process.platform,
  env,
  spawn = spawnProcess,
  timeoutMs = 10 * 60_000,
} = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  return new Promise((resolve) => {
    const gitProc = spawn("git", ["archive", "--format=tar", commit], { cwd: repo, env, windowsHide: true });
    const tarProc = spawn(tarBinary(platform, env || process.env), ["-x", "-C", destDir], { env, windowsHide: true });
    let gitErr = "";
    let tarErr = "";
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    const timer = setTimeout(() => {
      try {
        gitProc.kill("SIGKILL");
        tarProc.kill("SIGKILL");
      } catch {
        // already gone
      }
      finish({ ok: false, message: `git archive timed out after ${Math.round(timeoutMs / 1000)} s` });
    }, timeoutMs);
    timer.unref?.();
    gitProc.stderr?.on("data", (chunk) => { gitErr += chunk; });
    tarProc.stderr?.on("data", (chunk) => { tarErr += chunk; });
    gitProc.on("error", (error) => { clearTimeout(timer); finish({ ok: false, message: `git archive: ${error.message}` }); });
    tarProc.on("error", (error) => { clearTimeout(timer); finish({ ok: false, message: `tar: ${error.message}` }); });
    gitProc.stdout.pipe(tarProc.stdin);
    tarProc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, message: `extract failed: ${(tarErr || gitErr || `tar exited ${code}`).trim().slice(-400)}` });
    });
  });
}

// `--build` / AITI_PIWEB_UPDATE_BUILD override; the repo script is
// `next build --webpack`, which OOMs on memory-tight hosts (24 needs
// `next build --turbopack`). The override is recorded in the state file.
function buildCommand(buildCmd, { platform = process.platform, env = process.env } = {}) {
  const spec = typeof buildCmd === "string" && buildCmd.trim() ? buildCmd.trim() : "npm run build";
  const [command, ...args] = splitCommandLine(spec);
  if (!command) throw new Error("empty build command");
  // npm is a .cmd shim on Windows: spawn("npm") without a shell dies with ENOENT
  // (observed on a Windows task-started host). Resolve it to node + npm-cli.js there,
  // the same way the install command is resolved.
  if (command === "npm" && platform === "win32") {
    const invocation = findNpmInvocation(args, { platform });
    if (invocation) return { command: invocation.command, args: invocation.args, spec };
  }
  return { command, args, spec };
}

/** How the commit step moves the checkout: ff = git merge --ff-only,
 *  pin = git checkout --detach (tag installs / detached checkouts),
 *  auto = decide at commit time (detached → pin, on a branch → ff). */
const UPDATE_MODES = new Set(["auto", "ff", "pin"]);
function normalizeUpdateMode(value) {
  if (value === undefined || value === null || value === "") return "auto";
  const mode = String(value).trim().toLowerCase();
  if (!UPDATE_MODES.has(mode)) throw new Error(`--mode must be one of: ${[...UPDATE_MODES].join(", ")}`);
  return mode;
}

/** Resolve an explicitly configured command (--install-cmd) to something spawnable.
 *
 *  A service-started host (systemd / launchd / a Windows task) inherits a narrow PATH
 *  that usually lacks the user toolchain directories — `bun`, `pnpm`, `yarn` live in
 *  ~/.bun/bin and ~/.local/bin, not in the supervisor's PATH. Resolving here keeps the
 *  setting portable ("bun install") instead of forcing every host to hard-code an
 *  absolute path. A command that already carries a path separator is left untouched. */
const TOOLCHAIN_DIRS = (env) => {
  const home = env.HOME || env.USERPROFILE || "";
  const dirs = [];
  if (home) {
    dirs.push(join(home, ".bun", "bin"));
    dirs.push(join(home, ".local", "bin"));
    dirs.push(join(home, ".cargo", "bin"));
  }
  if (env.APPDATA) dirs.push(join(env.APPDATA, "npm"));
  return dirs;
};

function resolveCommandPath(command, { env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const name = String(command ?? "");
  if (!name) return null;
  if (name.includes("/") || name.includes("\\")) return name;
  // Windows searches PATHEXT-style: a real .exe first, then the .cmd/.bat shims
  // npm and friends put on PATH. Shims are spawnable through toSpawnInvocation.
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  const dirs = [];
  const pathValue = env.PATH || env.Path || "";
  const separator = platform === "win32" ? ";" : ":";
  for (const dir of String(pathValue).split(separator)) if (dir) dirs.push(dir);
  dirs.push(...TOOLCHAIN_DIRS(env));
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** Turn a resolved command into something spawnable without a shell.
 *
 *  Windows .cmd/.bat files are cmd.exe scripts, not executables: spawn() of one
 *  directly fails with ENOENT/EINVAL. Wrap them in `cmd.exe /d /s /c` the same
 *  way the user's shell would run them, so a bun/pnpm/yarn shim works. */
function toSpawnInvocation(command, args = [], { platform = process.platform, env = process.env } = {}) {
  const ext = platform === "win32" && typeof command === "string" ? path.extname(command).toLowerCase() : "";
  if (ext !== ".cmd" && ext !== ".bat") return { command, args, options: {} };
  const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
  const quote = (value) => {
    const text = String(value);
    return /[\s"&|<>^()]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  // /s strips the outer quote pair, leaving `"<shim>" <quoted args>` for cmd.
  return {
    command: comspec,
    args: ["/d", "/s", "/c", `""${command}" ${args.map(quote).join(" ")}"`],
    options: { windowsVerbatimArguments: true },
  };
}

/** Default dependency-install command for the git channel. */
const DEFAULT_INSTALL_CMD = "npm ci --no-audit --no-fund --loglevel=error";

/** The git channel's defaults when npm is the only toolchain, bun's
 *  equivalents on a bun-only host (bun ships a package manager, npm does not
 *  exist there). */
function defaultInstallCommand({ hasNpm: npmAvailable = true, hasBun: bunAvailable = false } = {}) {
  return !npmAvailable && bunAvailable ? "bun install" : DEFAULT_INSTALL_CMD;
}

function defaultBuildCommand({ hasNpm: npmAvailable = true, hasBun: bunAvailable = false } = {}) {
  return !npmAvailable && bunAvailable ? "bun run build" : "npm run build";
}
/** Build output directory, relative to the staged tree (Next DIST_DIR layouts use .next-prod). */
const DEFAULT_DIST_DIR = ".next";

/** Dist directory recorded by a prefetch; older states predate the field. */
function distDirOf(state, fallback = DEFAULT_DIST_DIR) {
  const value = state && typeof state.distDir === "string" ? state.distDir.trim() : "";
  return value && !path.isAbsolute(value) && !value.split(/[\\/]/).includes("..") ? value : fallback;
}

/** Extra build environment (--build-env KEY=VALUE,KEY=VALUE).
 *
 *  Only build-shaped prefixes are accepted: the staged build runs as a subprocess of
 *  a live server, and letting it inject arbitrary variables (PATH, LD_PRELOAD, ...)
 *  would be a privilege-escalation footgun rather than a build knob. */
const BUILD_ENV_PREFIXES = ["PI_WEB_", "NEXT_", "TURBOPACK", "BUN_"];
const BUILD_ENV_EXACT = new Set(["NODE_ENV", "NODE_PATH"]);
function parseBuildEnv(spec) {
  const out = {};
  if (spec === undefined || spec === null || spec === "") return out;
  if (typeof spec !== "string") throw new Error("--build-env expects KEY=VALUE pairs");
  for (const pair of spec.split(",")) {
    const entry = pair.trim();
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) throw new Error(`--build-env entry "${entry}" is not KEY=VALUE`);
    const key = entry.slice(0, eq).trim();
    const value = entry.slice(eq + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`--build-env key "${key}" is not a valid environment name`);
    if (/[\r\n]/.test(value)) throw new Error(`--build-env value for ${key} contains a newline`);
    const allowed = BUILD_ENV_EXACT.has(key) || BUILD_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
    if (!allowed) {
      throw new Error(`--build-env ${key} is not allowed (build-shaped keys only: ${BUILD_ENV_PREFIXES.join(", ")}, or ${[...BUILD_ENV_EXACT].join("/")})`);
    }
    out[key] = value;
  }
  return out;
}

function findFreePort({ net = require("node:net") } = {}) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(null));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : null;
      server.close(() => resolve(port));
    });
  });
}

// One bounded boot of the staged tree: the real answer to "can .next built at
// path A serve from path B?". Isolated data dir + throwaway port, killed after.
async function smokeBoot({
  appDir,
  env = process.env,
  // Extra environment the staged build was produced with (basePath / DIST_DIR / ...).
  // buildEnvironment() keeps only the OS-ish whitelist, so a distDir host used to boot
  // its staged tree without PI_WEB_DIST_DIR and Next answered "Build artifacts not found".
  extraEnv = {},
  fetchImpl = fetch,
  sleep: wait = sleep,
  spawn = spawnProcess,
  timeoutMs = GIT_SMOKE_TIMEOUT_MS,
  port: fixedPort,
  out = createOutput(),
} = {}) {
  const port = fixedPort || (await findFreePort());
  if (!port) return { ok: false, message: "could not reserve a probe port" };
  const probeData = path.join(appDir, "..", "probe-data");
  const probeEnv = buildEnvironment({
    env,
    extra: {
      ...extraEnv,
      PORT: String(port),
      PI_WEB_HOSTNAME: "127.0.0.1",
      PI_WEB_NO_OPEN: "1",
      PI_WEB_DATA_DIR: probeData,
      NODE_ENV: "production",
    },
  });
  const child = spawn(process.execPath, [path.join(appDir, "bin", "pi-web.js")], {
    cwd: appDir,
    env: probeEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const tail = [];
  const collect = (stream) => {
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) tail.push(line.trim());
      }
      while (tail.length > 40) tail.shift();
    });
  };
  collect(child.stdout);
  collect(child.stderr);
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + timeoutMs;
  let ok = false;
  let lastError = "no response";
  try {
    while (Date.now() < deadline) {
      try {
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(3000) });
        if (response.status >= 200 && response.status < 500) {
          ok = true;
          break;
        }
        lastError = `HTTP ${response.status}`;
      } catch (fetchError) {
        lastError = fetchError.message;
      }
      await wait(1000);
    }
  } finally {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
    await wait(1500);
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    fs.rmSync(probeData, { recursive: true, force: true });
  }
  if (!ok) out.warn(`smoke boot failed on port ${port}: ${lastError}`);
  return { ok, port, message: ok ? null : `${lastError}\n${tail.slice(-8).join("\n")}`.trim() };
}

async function prefetchGit({
  pkgDir,
  currentVersion,
  ref = "origin/main",
  buildCmd,
  installCmd,
  distDir,
  buildEnv,
  mode,
  smoke = true,
  env = process.env,
  platform = process.platform,
  spawnSync: spawn = spawnSync,
  runStreaming: stream = runStreaming,
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  out = createOutput(),
  now = Date.now,
  reuse = true,
  smokeFn = smokeBoot,
  extract = extractGitArchive,
} = {}) {
  const repo = realpathOrSelf(pkgDir, realpath);
  const paths = gitStagePaths(repo);
  const plan = planGitUpdate({ repo, ref, env, spawnSync: spawn });
  if (!plan.ok) {
    return { ok: false, phase: "download", channel: "git", code: plan.code, message: plan.message, files: plan.files ?? null };
  }
  if (plan.upToDate) {
    out.log(`pi-web ${currentVersion} is up to date (${ref} has nothing new for this checkout).`);
    return { ok: true, phase: "download", channel: "git", upToDate: true, version: currentVersion, ref, fromCommit: plan.fromCommit };
  }

  // On a bun-only host the npm defaults cannot run: fall back to bun's
  // equivalents instead of failing on a missing binary.
  const toolchain = {
    hasNpm: hasNpm({ platform, exists }),
    hasBun: hasBun({ env, platform, exists }),
  };
  let build;
  try {
    build = buildCommand(typeof buildCmd === "string" && buildCmd.trim() ? buildCmd.trim() : defaultBuildCommand(toolchain));
    if (build.command === "bun") {
      const resolved = resolveCommandPath("bun", { env });
      if (!resolved) {
        return { ok: false, phase: "download", channel: "git", code: "config", message: "bun is not on PATH and not in the user toolchain dirs" };
      }
      build = { ...build, command: resolved };
    }
  } catch (buildError) {
    return { ok: false, phase: "download", channel: "git", code: "build", message: buildError.message };
  }
  let install;
  let extraBuildEnv;
  const outDistDir = distDirOf({ distDir });
  try {
    install = buildCommand(typeof installCmd === "string" && installCmd.trim() ? installCmd.trim() : defaultInstallCommand(toolchain));
    if (install.command === "bun") {
      const resolved = resolveCommandPath("bun", { env });
      if (!resolved) {
        return { ok: false, phase: "download", channel: "git", code: "config", message: "bun is not on PATH and not in the user toolchain dirs" };
      }
      install = { ...install, command: resolved };
    } else if (installCmd && install.command !== "npm") {
      const resolved = resolveCommandPath(install.command, { env });
      if (!resolved) {
        return {
          ok: false,
          phase: "download",
          channel: "git",
          code: "config",
          message: `--install-cmd ${install.command}: not found (PATH and the user toolchain dirs) — pass an absolute path`,
        };
      }
      install = { ...install, command: resolved };
    }
    extraBuildEnv = parseBuildEnv(buildEnv);
  } catch (setupError) {
    return { ok: false, phase: "download", channel: "git", code: "config", message: setupError.message };
  }
  const stagedSrc = path.join(paths.stageRoot, `git-${plan.toCommit.slice(0, 12)}`, "src");
  const cliPath = stageUpdaterCli({ pkgDir, paths, out });
  const previous = readJsonFile(paths.statePath);
  const reusable = previous?.channel === "git"
    && previous.status === "done"
    && previous.toCommit === plan.toCommit
    && previous.fromCommit === plan.fromCommit
    && previous.stagedSrc === stagedSrc
    && previous.buildSpec === build.spec
    && distDirOf(previous) === outDistDir
    && exists(path.join(stagedSrc, "node_modules"))
    && exists(path.join(stagedSrc, outDistDir, "BUILD_ID"));
  if (reuse && reusable) {
    out.log(`Update ${plan.toVersion} is already built at ${stagedSrc} — reusing it.`);
    return {
      ok: true,
      phase: "download",
      channel: "git",
      version: plan.toVersion,
      fromCommit: plan.fromCommit,
      toCommit: plan.toCommit,
      behind: plan.behind,
      stagedSrc,
      buildCmd: build.spec,
      smokeOk: previous.smokeOk === true,
      durationMs: 0,
      reused: true,
    };
  }

  const startedAt = now();
  const buildEnvResolved = buildEnvironment({ env, extra: extraBuildEnv });
  const free = freeBytes(paths.installRoot);
  const required = 4 * 1024 * 1024 * 1024;
  if (free !== null && free < required) {
    return {
      ok: false,
      phase: "download",
      channel: "git",
      code: "disk",
      message: `not enough free space under ${paths.installRoot}: ${Math.round(free / 1024 / 1024)} MB free,`
        + ` about ${Math.round(required / 1024 / 1024)} MB needed (run \`pi-web update --clean\` first)`,
    };
  }

  try {
    fs.rmSync(path.dirname(stagedSrc), { recursive: true, force: true });
    out.log(`Snapshotting ${ref} (${plan.toCommit.slice(0, 12)}) into ${stagedSrc} ...`);
    const extracted = await extract(repo, plan.toCommit, stagedSrc, { platform, env: buildEnvResolved });
    if (!extracted.ok) throw new Error(extracted.message);

    const npmInvocation = findNpmInvocation(install.args, { command: install.command });
    if (!npmInvocation) throw new Error(`could not run the install command (${install.spec})`);
    out.log(`Installing dependencies (${install.spec}) in the staged snapshot ...`);
    const installed = await stream(npmInvocation.command, npmInvocation.args, {
      cwd: stagedSrc,
      env: buildEnvResolved,
      timeoutMs: NPM_PREFETCH_TIMEOUT_MS,
      onLine: (line) => out.log(`  ${line}`),
    });
    if (installed.code !== 0) {
      throw new Error(`install command exited ${installed.code}: ${installed.tail.trim().split("\n").slice(-4).join(" | ").slice(-400)}`);
    }

    out.log(`Building: ${build.spec}`);
    const built = await stream(build.command, build.args, {
      cwd: stagedSrc,
      env: buildEnvResolved,
      timeoutMs: GIT_BUILD_TIMEOUT_MS,
      onLine: (line) => out.log(`  ${line}`),
    });
    if (built.code !== 0) {
      throw new Error(`build exited ${built.code}: ${built.tail.trim().split("\n").slice(-6).join(" | ").slice(-500)}`);
    }

    const stagedVersion = readPackageVersion(stagedSrc);
    if (stagedVersion !== plan.toVersion) {
      throw new Error(`staged package.json says ${stagedVersion ?? "nothing"}, expected ${plan.toVersion}`);
    }
    if (!exists(path.join(stagedSrc, outDistDir, "BUILD_ID"))) {
      throw new Error(`the build produced no ${outDistDir}/BUILD_ID (--dist-dir defaulted to ${DEFAULT_DIST_DIR})`);
    }
    const probe = stagedVersionProbe(stagedSrc, { spawnSync: spawn });
    if (!probe.ok || probe.version !== plan.toVersion) {
      throw new Error(`staged tree cannot report its version (got ${probe.version || probe.stderr || "nothing"}, expected ${plan.toVersion})`);
    }

    let smokeResult = { ok: true, skipped: true };
    if (smoke) {
      out.log("Booting the staged build once on a throwaway port ...");
      smokeResult = await smokeFn({ appDir: stagedSrc, env: { ...env, ...extraBuildEnv }, extraEnv: extraBuildEnv, out });
      if (!smokeResult.ok) throw new Error(`staged build does not boot: ${smokeResult.message}`);
      out.log(`Smoke boot OK (port ${smokeResult.port}).`);
    }

    const state = {
      schemaVersion: 1,
      channel: "git",
      cliPath,
      status: "done",
      version: plan.toVersion,
      fromVersion: currentVersion,
      installDir: repo,
      installRoot: paths.installRoot,
      ref,
      fromCommit: plan.fromCommit,
      toCommit: plan.toCommit,
      behind: plan.behind,
      stagedSrc,
      buildCmd: build.spec,
      buildSpec: build.spec,
      installCmd: install.spec,
      distDir: outDistDir,
      mode: normalizeUpdateMode(mode) === "auto" ? undefined : normalizeUpdateMode(mode),
      buildEnvKeys: Object.keys(buildEnvResolved),
      buildEnvExtra: extraBuildEnv,
      smokeOk: smokeResult.ok === true,
      createdAt: new Date().toISOString(),
      durationMs: now() - startedAt,
    };
    writeJsonFile(paths.statePath, state);
    out.log(`Prefetched ${plan.toVersion} (${plan.toCommit.slice(0, 12)}) into ${stagedSrc}; the server kept serving.`);
    return {
      ok: true,
      phase: "download",
      channel: "git",
      version: plan.toVersion,
      fromCommit: plan.fromCommit,
      toCommit: plan.toCommit,
      behind: plan.behind,
      stagedSrc,
      buildCmd: build.spec,
      installCmd: install.spec,
      distDir: outDistDir,
      smokeOk: state.smokeOk,
      durationMs: state.durationMs,
      reused: false,
    };
  } catch (prefetchError) {
    try {
      fs.rmSync(path.dirname(stagedSrc), { recursive: true, force: true });
    } catch {
      // the reuse checks reject a broken stage on the next run anyway
    }
    return { ok: false, phase: "download", channel: "git", code: "prefetch", message: prefetchError.message };
  }
}

async function commitGit({
  pkgDir,
  currentVersion,
  listRecords,
  formatRecord = (record) => String(record),
  env,
  spawnSync: spawn = spawnSync,
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  out = createOutput(),
  now = Date.now,
} = {}) {
  const repo = realpathOrSelf(pkgDir, realpath);
  const paths = gitStagePaths(repo);
  const startedAt = now();
  const state = readJsonFile(paths.statePath);
  const blocker = describeCommitBlocker(state, { installDir: repo, currentVersion, channel: "git" });
  if (blocker) return { ok: false, phase: "commit", channel: "git", code: "state", message: blocker };

  if (typeof listRecords === "function") {
    const running = await runningForInstall(listRecords, paths.installDir);
    if (running.length > 0) {
      return {
        ok: false,
        phase: "commit",
        channel: "git",
        code: "running",
        message: `pi-web is running:\n${running.map(formatRecord).join("\n")}\nRun \`pi-web stop\` first, then update.`,
      };
    }
  }

  const stagedSrc = state.stagedSrc;
  const distDir = distDirOf(state);
  if (!exists(path.join(stagedSrc, "node_modules")) || !exists(path.join(stagedSrc, distDir, "BUILD_ID"))) {
    return {
      ok: false,
      phase: "commit",
      channel: "git",
      code: "missing",
      message: `the staged build for ${state.version} is gone (${stagedSrc}) — run \`pi-web update --download\` again`,
    };
  }
  // Re-check the checkout without fetching: a HEAD that moved means the
  // prefetched trees no longer match the source they were built from.
  const plan = planGitUpdate({ repo, ref: state.toCommit, fetch: false, env, spawnSync: spawn });
  if (!plan.ok) return { ok: false, phase: "commit", channel: "git", code: plan.code, message: plan.message };
  if (plan.fromCommit !== state.fromCommit) {
    return {
      ok: false,
      phase: "commit",
      channel: "git",
      code: "moved",
      message: `the checkout moved from ${state.fromCommit} to ${plan.fromCommit} since the prefetch — run \`pi-web update --download\` again`,
    };
  }

  // Move the checkout to the target: fast-forward when we are on a branch that
  // can take one, detach when the checkout is pinned (tag install) or when the
  // caller asked for it. Either way the previous commit is parked on a backup
  // branch first, so "the update replaced my checkout" stays reversible.
  const mode = state.mode === "pin" || state.mode === "ff"
    ? state.mode
    : (isDetachedHead((args) => runGitSync(repo, args, { spawnSync: spawn, env })) ? "pin" : "ff");
  const backup = createBackupBranch({ repo, commit: state.fromCommit, version: state.fromVersion, spawnSync: spawn, env });
  if (!backup.ok) {
    return {
      ok: false,
      phase: "commit",
      channel: "git",
      code: "backup",
      message: `refusing to move the checkout without a backup branch: ${backup.message}`,
    };
  }
  const move = mode === "pin"
    ? runGitSync(repo, ["checkout", "--detach", state.toCommit], { spawnSync: spawn, env })
    : runGitSync(repo, ["merge", "--ff-only", state.toCommit], { spawnSync: spawn, env });
  if (move.code !== 0) {
    return {
      ok: false,
      phase: "commit",
      channel: "git",
      code: mode === "pin" ? "checkout" : "merge",
      message: `${gitFailure(move, mode === "pin" ? `git checkout --detach ${state.toCommit}` : "git merge --ff-only")}`
        + ` — the previous commit is on branch ${backup.name}`,
      backupBranch: backup.name,
    };
  }

  const backupDir = path.join(paths.stageRoot, `commit-${timestampSlug()}`);
  fs.mkdirSync(backupDir, { recursive: true });
  const backupNodeModules = path.join(backupDir, "node_modules");
  const backupNext = path.join(backupDir, distDir);
  try {
    if (exists(path.join(repo, "node_modules"))) fs.renameSync(path.join(repo, "node_modules"), backupNodeModules);
    moveTree(path.join(stagedSrc, "node_modules"), path.join(repo, "node_modules"));
    if (exists(path.join(repo, distDir))) fs.renameSync(path.join(repo, distDir), backupNext);
    moveTree(path.join(stagedSrc, distDir), path.join(repo, distDir));
  } catch (swapError) {
    try {
      if (exists(backupNodeModules) && !exists(path.join(repo, "node_modules"))) fs.renameSync(backupNodeModules, path.join(repo, "node_modules"));
      if (exists(backupNext) && !exists(path.join(repo, distDir))) fs.renameSync(backupNext, path.join(repo, distDir));
    } catch {
      // the rollback record below still names every backup
    }
    return {
      ok: false,
      phase: "commit",
      channel: "git",
      code: "swap",
      message: `tree swap failed: ${swapError.message} (backups kept in ${backupDir})`,
    };
  }

  // The build's externalized packages point back into the staging tree; they must
  // follow the trees into this install or the next boot fails on the first require.
  const relink = relinkExternalShims(path.join(repo, distDir, "node_modules"), stagedSrc, repo);

  const record = {
    schemaVersion: 1,
    channel: "git",
    repo,
    fromVersion: state.fromVersion,
    toVersion: state.version,
    fromCommit: state.fromCommit,
    toCommit: state.toCommit,
    distDir,
    mode,
    backupBranch: backup.name,
    backupNodeModules,
    backupNext,
    committedAt: new Date().toISOString(),
  };
  writeJsonFile(paths.rollbackPath, record);
  writeJsonFile(paths.statePath, { ...state, status: "committed", committedAt: record.committedAt, committedTo: state.toCommit, mode, backupBranch: backup.name });
  return {
    ok: true,
    phase: "commit",
    channel: "git",
    fromVersion: state.fromVersion,
    toVersion: state.version,
    fromCommit: state.fromCommit,
    toCommit: state.toCommit,
    targetDir: repo,
    backupPath: backupDir,
    backupBranch: backup.name,
    relinkedExternals: relink.relinked,
    method: mode === "pin" ? "checkout-detach+swap" : "ff-merge+swap",
    durationMs: now() - startedAt,
  };
}

function rollbackGit({
  pkgDir,
  env,
  spawnSync: spawn = spawnSync,
  exists = fs.existsSync,
  realpath = fs.realpathSync,
  out = createOutput(),
  now = Date.now,
} = {}) {
  const repo = realpathOrSelf(pkgDir, realpath);
  const paths = gitStagePaths(repo);
  const record = readJsonFile(paths.rollbackPath);
  if (!record || record.channel !== "git") {
    return { ok: false, phase: "rollback", channel: "git", code: "record", message: "no git update has been committed from here" };
  }
  const head = runGitSync(repo, ["rev-parse", "HEAD"], { spawnSync: spawn, env });
  const clean = runGitSync(repo, ["status", "--porcelain", "--untracked-files=no"], { spawnSync: spawn, env });
  const gitSafe = head.stdout === record.toCommit && clean.stdout === "";
  const failedDir = path.join(paths.stageRoot, `rolled-back-${timestampSlug()}`);
  const distDir = distDirOf(record);
  fs.mkdirSync(failedDir, { recursive: true });
  try {
    if (exists(path.join(repo, "node_modules"))) fs.renameSync(path.join(repo, "node_modules"), path.join(failedDir, "node_modules"));
    if (exists(record.backupNodeModules)) fs.renameSync(record.backupNodeModules, path.join(repo, "node_modules"));
    if (exists(path.join(repo, distDir))) fs.renameSync(path.join(repo, distDir), path.join(failedDir, distDir));
    if (exists(record.backupNext)) fs.renameSync(record.backupNext, path.join(repo, distDir));
  } catch (restoreError) {
    return {
      ok: false,
      phase: "rollback",
      channel: "git",
      code: "swap",
      message: `restoring the previous trees failed: ${restoreError.message}`,
    };
  }
  // reset --hard restores the index AND the working tree to the old commit, and it
  // works the same on a branch or on a detached HEAD (pin mode).
  let reset = { code: 1, stdout: "", stderr: "skipped: the checkout is not in the state this commit created" };
  if (gitSafe) reset = runGitSync(repo, ["reset", "--hard", record.fromCommit], { spawnSync: spawn, env });
  writeJsonFile(paths.rollbackPath, { ...record, rolledBackAt: new Date().toISOString(), gitReset: reset.code === 0 });
  const restoredVersion = readPackageVersion(repo);
  const ok = reset.code === 0 && restoredVersion === record.fromVersion;
  if (!ok) {
    return {
      ok: false,
      phase: "rollback",
      channel: "git",
      code: "git-reset-blocked",
      message: reset.code === 0
        ? `trees restored but the checkout reports ${restoredVersion ?? "nothing"}, expected ${record.fromVersion}`
        : `trees restored, but git could not be reset to ${record.fromCommit} (${(reset.stderr || "checkout is dirty").slice(-200)}); resolve by hand`,
      restoredDir: repo,
      keptDir: failedDir,
    };
  }
  out.log(`Restored ${record.fromVersion} (${record.fromCommit.slice(0, 12)}) at ${repo}; the failed trees stay in ${failedDir}.`
    + (record.backupBranch ? ` The pre-update branch ${record.backupBranch} is kept.` : ""));
  return {
    ok: true,
    phase: "rollback",
    channel: "git",
    backupBranch: record.backupBranch ?? null,
    fromVersion: record.toVersion,
    toVersion: record.fromVersion,
    fromCommit: record.toCommit,
    toCommit: record.fromCommit,
    restoredDir: repo,
    keptDir: failedDir,
    durationMs: now() - (record.committedAt ? Date.parse(record.committedAt) : now()),
  };
}

// Whether a command line names `dir` as a whole path (not just a prefix of a
// longer sibling directory: `.../pi-web` must not match `.../pi-web-dev`).
function commandMentionsDir(command, dir, fold) {
  const haystack = fold(command);
  const needle = fold(dir);
  if (!needle) return false;
  let from = 0;
  for (;;) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) return false;
    const next = haystack[index + needle.length];
    if (next === undefined || /[\s"'\\/]/.test(next)) return true;
    from = index + needle.length;
  }
}

// A host can run several installations (prod :20341, dev :30142, a sandbox).
// Only a server belonging to THIS install can be holding its files. Newer run
// records carry the install path directly; older ones do not, so ask the OS:
// only a process whose command line or cwd points into this install counts.
// A process that is gone holds nothing (stale record); one that exists but
// cannot be inspected stays conservative (block) — a wrong swap under a
// running server is the failure mode worth avoiding.
function recordReferencesInstall(record, installDir, {
  platform = process.platform,
  readFile = fs.readFileSync,
  readlink = fs.readlinkSync,
  realpath = fs.realpathSync,
  spawnSync: spawn = spawnSync,
  isAlive = isProcessAlive,
} = {}) {
  const fold = (s) => (platform === "win32" ? s.toLowerCase() : s);
  const target = path.resolve(realpathOrSelf(installDir, realpath));
  if (typeof record?.installDir === "string" && record.installDir) {
    const recorded = path.resolve(realpathOrSelf(record.installDir, realpath));
    return fold(recorded) === fold(target);
  }
  // The process the record stands for: the launcher, or the Next.js child left
  // serving after the launcher was killed (`stopPid`, set by listRunRecords).
  const pid = Number(record?.stopPid ?? record?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isAlive(pid)) return false;
  if (platform === "linux") {
    try {
      // /proc/<pid>/cwd is a symlink; reading it as a file fails with EISDIR.
      const cwd = path.resolve(realpathOrSelf(readlink(`/proc/${pid}/cwd`), realpath));
      if (cwd === target) return true;
    } catch {
      // fall through to the command line
    }
    try {
      const cmdline = readFile(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
      return commandMentionsDir(cmdline, target, fold);
    } catch {
      // Still alive (checked above): /proc is restricted rather than the process
      // being gone — blocking is the safe side.
      return true;
    }
  }
  // win32 / darwin: a machine hosts several installs (npm global, release
  // archive, checkouts) and an upgrade of one must not be blocked by another.
  // Read the process command line when the platform offers it; when nothing
  // comes back while the process still exists, blocking stays the safe side.
  try {
    let cmdline = "";
    if (platform === "win32") {
      const r = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", windowsHide: true, timeout: 15000 });
      cmdline = String(r?.stdout || "");
    } else {
      const r = spawn("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 10000 });
      cmdline = String(r?.stdout || "");
    }
    if (!cmdline.trim()) return isAlive(pid);
    if (commandMentionsDir(cmdline, target, fold)) return true;
    // The command line may report the install through a symlinked path; compare
    // the unresolved install path too.
    const resolved = path.resolve(installDir);
    return resolved !== target && commandMentionsDir(cmdline, resolved, fold);
  } catch {
    return isAlive(pid);
  }
}

async function runningForInstall(listRecords, installDir, options = {}) {
  if (typeof listRecords !== "function") return [];
  const records = (await listRecords()) || [];
  return records.filter((record) => recordReferencesInstall(record, installDir, options));
}

// ---- Windows services around an update --------------------------------
//
// Replacing the install needs its server stopped. A service-managed server
// cannot be stopped by killing its tree: that is denied without the service's
// rights, and the manager restarts it even when the kill succeeds. Stop the
// SERVICE for the update and start it again afterwards; anything not
// service-managed keeps the old "Run `pi-web stop` first" refusal.

/** Stop the services behind `running` servers.
 *  Returns null when none is service-managed, `{ ok: false }` when a service was
 *  found but could not be stopped, and `{ ok: true, services }` otherwise. */
async function stopServicesForUpdate(running, {
  platform = process.platform,
  findService = windowsService.findOwningService,
  stopService = windowsService.stopService,
  error = console.error,
} = {}) {
  if (platform !== "win32" || running.length === 0) return null;
  const services = [];
  for (const record of running) {
    const service = findService(record.stopPid ?? record.pid);
    // selfInside: this CLI is part of that service (the upgrade assistant),
    // so stopping it would end the very process doing the update.
    if (!service || service.selfInside) continue;
    if (services.some((kept) => kept.name === service.name)) continue;
    let outcome;
    try {
      outcome = await stopService(service.name);
    } catch (stopError) {
      outcome = { ok: false, reason: "error", message: stopError.message };
    }
    if (!outcome.ok) {
      if (outcome.reason === "error") {
        error(`Could not stop the Windows service "${service.name}" running pi-web: ${outcome.message}`);
      } else if (outcome.reason === "denied") {
        error(`Could not stop the Windows service "${service.name}" running pi-web: administrator rights are required.\n`
          + "Run this command from an elevated prompt (\"Run as administrator\"), then retry.");
      } else {
        error(`The Windows service "${service.name}" running pi-web is still ${windowsService.serviceStateName(outcome.state)}; retry once it has stopped.`);
      }
      return { ok: false };
    }
    services.push(service);
  }
  return services.length > 0 ? { ok: true, services } : null;
}

/** Run `run` with the services behind the running servers stopped, and start
 *  them again afterwards (also when the update fails - the service must not
 *  stay down). */
async function withServiceWindow(options, run) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || typeof options.listRecords !== "function") return run();
  let running;
  try {
    const findRunning = options.runningForInstall ?? runningForInstall;
    running = await findRunning(options.listRecords, options.pkgDir, { platform });
  } catch {
    return run();
  }
  if (running.length === 0) return run();
  const window = await stopServicesForUpdate(running, {
    platform,
    findService: options.findService ?? windowsService.findOwningService,
    stopService: options.stopService ?? windowsService.stopService,
    error: options.error ?? console.error,
  });
  if (!window) return run();
  if (!window.ok) return 1;
  const log = options.log ?? console.log;
  for (const service of window.services) {
    log(`Stopped the Windows service "${service.name}" for the update; it will be started again afterwards.`);
  }
  try {
    return await run();
  } finally {
    const startService = options.startService ?? windowsService.startService;
    for (const service of window.services) {
      try {
        const started = await startService(service.name);
        if (started.ok) log(`Started the Windows service "${service.name}" again.`);
        else log(`The Windows service "${service.name}" did not report running - start it yourself: sc start ${service.name}`);
      } catch (startError) {
        log(`Could not start the Windows service "${service.name}" (${startError.message}) - start it yourself: sc start ${service.name}`);
      }
    }
  }
}

async function runArchiveUpdate({
  check,
  currentVersion,
  pkgDir,
  listRecords,
  formatRecord,
  runningForInstall: findRunning = runningForInstall,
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
  const running = await findRunning(listRecords, pkgDir);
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
function acquirePrefetchLock(pkgDir, options = {}) {
  return acquireLock(channelPaths({ pkgDir, ...options }).prefetchLockPath, options);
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

const PREFETCH_HANDLERS = {
  archive: { download: prefetchArchive, commit: commitArchive, rollback: rollbackArchive },
  npm: { download: prefetchNpm, commit: commitNpm, rollback: rollbackNpm },
  git: { download: prefetchGit, commit: commitGit, rollback: rollbackGit },
};

function prefetchHandler(channel, phase) {
  return PREFETCH_HANDLERS[channel]?.[phase] ?? null;
}

/** Handler options: the CLI spells the build override `--build`; the staged state and the
 *  handlers use `buildCmd` (the git channel's recorded command). The install command,
 *  dist dir and extra build env follow the same rule so one prefetch records one spec. */
function prefetchHandlerOptions(options) {
  return {
    ...options,
    buildCmd: options.buildCmd ?? options.build,
    installCmd: options.installCmd ?? options["install-cmd"],
    distDir: options.distDir ?? options["dist-dir"],
    buildEnv: options.buildEnv ?? options["build-env"],
    mode: options.mode,
  };
}

async function runDownloadMode(options) {
  const out = updateOutput(options);
  const channel = detectChannel(options);
  const handler = prefetchHandler(channel, "download");
  if (!handler) {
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
    const result = await handler({ ...prefetchHandlerOptions(options), out });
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
  const handler = prefetchHandler(channel, "commit");
  if (!handler) {
    out.error(unsupportedPrefetchMessage(channel));
    out.emit({ ok: false, phase: "commit", channel, error: "unsupported-channel" });
    return 1;
  }
  return withUpdateLock(options, () => withServiceWindow(options, async () => {
    let result;
    try {
      result = await handler({ ...options, out });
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
  }));
}

async function runRollbackMode(options) {
  const out = updateOutput(options);
  const channel = detectChannel(options);
  const handler = prefetchHandler(channel, "rollback");
  if (!handler) {
    out.error(unsupportedPrefetchMessage(channel));
    out.emit({ ok: false, phase: "rollback", channel, error: "unsupported-channel" });
    return 1;
  }
  return withUpdateLock(options, () => withServiceWindow(options, async () => {
    const result = await handler({ ...options, out });
    out.emit(result);
    if (!result.ok) {
      out.error(`Rollback failed: ${result.message}`);
      return 1;
    }
    out.log(`Restored ${result.toVersion} at ${result.restoredDir}; ${result.keptDir} is left in place.`);
    out.log("Restart the server to finish the rollback: pi-web start");
    return 0;
  }));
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
      return withUpdateLock(options, () => withServiceWindow(options, run));
    }
  }
}

async function runNpmUpdate({
  check,
  currentVersion,
  pkgDir,
  listRecords,
  formatRecord,
  runningForInstall: findRunning = runningForInstall,
  fetchLatest = fetchLatestVersion,
  getNpmRoot = getGlobalNpmRoot,
  getBunRoot = getGlobalBunRoot,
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
  const running = await findRunning(listRecords, pkgDir);
  if (running.length > 0) {
    error(`pi-web is running:\n${running.map(formatRecord).join("\n")}\nRun \`pi-web stop\` first, then update.`);
    return 1;
  }

  const kind = getInstallKind({ pkgDir, npmRoot: getNpmRoot(), bunRoot: getBunRoot(), realpath });
  if (kind === "npx") {
    error("This pi-web runs from the npx/bunx cache. Run `npx @aiti-ai/pi-web@latest` (or `bunx @aiti-ai/pi-web@latest`) instead.");
    return 1;
  }
  if (kind !== "global" && kind !== "bun-global") {
    error(`This pi-web is not a global npm/bun install. Update it yourself, for example: ${MANUAL_COMMAND} or ${MANUAL_BUN_COMMAND}`);
    return 1;
  }
  const manager = kind === "bun-global" ? "bun" : "npm";

  if (refuseWhenShellInsideInstall(pkgDir, { platform, cwd, error })) return 1;
  if (refuseWhenInstallDirInUse(pkgDir, { error, findHolders })) return 1;

  const code = await install(latest, { manager });
  if (code === null) {
    error(`Could not find ${manager}. Run: ${manualCommand(manager)}`);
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
      `${manager} finished, but ${pkgDir} still contains ${installed} (expected ${latest}).\n`
        + `Check the registry ${manager} uses, then retry or run: ${manualCommand(manager)}`,
    );
    return 1;
  }
  log(`pi-web updated to ${latest}. Start it with: pi-web start`);
  return 0;
}

module.exports = {
  MANUAL_COMMAND,
  MANUAL_BUN_COMMAND,
  manualCommand,
  bunInstallArgs,
  bunGlobalPaths,
  getGlobalBunRoot,
  hasNpm,
  hasBun,
  resolvePackageManager,
  writeBunStageManifest,
  defaultInstallCommand,
  defaultBuildCommand,
  registryFromConfigFiles,
  PREFETCH_LOCK_FILE,
  STAGE_DIR_NAME,
  acquirePrefetchLock,
  acquireUpdateLock,
  archiveAssetName,
  buildCommand,
  buildEnvironment,
  createBackupBranch,
  isDetachedHead,
  relinkExternalShims,
  resolveCommandPath,
  toSpawnInvocation,
  normalizeUpdateMode,
  distDirOf,
  parseBuildEnv,
  DEFAULT_DIST_DIR,
  DEFAULT_INSTALL_CMD,
  channelPaths,
  cleanPrefetch,
  commitArchive,
  commitGit,
  commitNpm,
  createOutput,
  describeCommitBlocker,
  describePrefetch,
  detectChannel,
  dirSizeBytes,
  extractGitArchive,
  findActiveUpdateLock,
  findInstallHolders,
  findNpmInvocation,
  fetchLatestArchiveRelease,
  getInstallKind,
  gitStagePaths,
  isArchiveInstall,
  isGitWorkTree,
  isNewerStableVersion,
  isParsableAppVersion,
  isInsideDir,
  npmInstallArgs,
  npmInstallRoot,
  npmPrefetchArgs,
  npmChildEnv,
  planGitUpdate,
  prefetchArchive,
  prefetchGit,
  prefetchNpm,
  prefetchPaths,
  readInstalledVersion,
  readPackageVersion,
  readReleaseVersion,
  recordReferencesInstall,
  releasePlatform,
  releaseSources,
  resolveArchiveTarget,
  resolveChannelTag,
  resolveNpmRegistry,
  resolveNpmTarget,
  resolveUpdateMode,
  prefetchHandlerOptions,
  rollbackArchive,
  rollbackGit,
  rollbackNpm,
  runningForInstall,
  stopServicesForUpdate,
  withServiceWindow,
  runNpmInstall,
  runStreaming,
  runUpdate,
  sha256File,
  smokeBoot,
  stageUpdaterCli,
  waitForLockRelease,
};
