"use strict";

// bundled-extensions-reconcile.js — runtime dependency reconcile for the bundled
// extensions shipped inside the @aiti-ai/pi-web npm package.
//
// The main package's `files` field ships extensions/, but npm installs only the
// main package's own dependencies — each extension's package.json dependencies
// (@aiti-ai/ext-shared, command-exists, node-pty, ...) would be missing and every
// jiti load would fail with "Cannot find module". This module installs their
// union into the shared root <webRoot>/node_modules (jiti resolves it through the
// extensions/node_modules symlink created below); the docker entrypoint runs the
// same script for the /opt/aiti layout.
//
// Two properties this module guarantees:
//
//  1) Reuse of what the main package already installed. When <pkgDir>/node_modules
//     has a version satisfying the extension's declared range, the shared root gets
//     a link to that copy instead of a second npm install. This removes duplicate
//     native builds (node-pty!) and the version skew between the app's own dependency
//     tree and the one the extensions resolve through the shared root.
//  2) Actionable failures. A failed install records the npm output tail in the
//     fingerprint marker; the host surfaces it in the extension error indicator
//     (lib/ext/bundled-reconcile.ts) together with the fix + retry instructions,
//     instead of the previous stderr-only line that left the UI silently incomplete.
//
// Idempotent: <webRoot>/node_modules/.bundled-reconcile.json stores the dependency
// union fingerprint plus the reused set; a later boot with the same set is a no-op.
//
// webRoot semantics match the host: PI_WEB_DEV_DIST=1 → ~/.pi/web-dev, otherwise
// ~/.pi/web; a custom PI_WEB_EXTENSIONS_ROOT means "parent of that directory".

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { spawn } = require("child_process");

const MARKER = ".bundled-reconcile.json";
// Live progress beside the result marker: the boot UI reads it to say what the
// background install is doing (a clean first run takes minutes; without it the
// page draws a half-empty extension set and gives no reason).
const PROGRESS = ".bundled-reconcile-progress.json";
// Cool-down after a failed install: a persistent failure (ETARGET for a version
// that does not exist anywhere, offline machine) would otherwise re-run npm and
// stall diagnostics on every single startup. Within the cool-down window the
// retry is skipped; a dependency-set change (new fingerprint) always retries.
// The host's "retry dependency install" action clears the marker, so an operator
// who just fixed the environment does not have to wait it out.
const FAIL_COOLDOWN_MS = 30 * 60_000;
// Longest a reconcile can legitimately run: the npm spawn below is capped at 10
// minutes, plus slack for the terminal marker write.
const MAX_PROGRESS_MS = 15 * 60_000;
const N = (s) => (s || "").trim();

// Same precedence as the host reader (lib/ext/bundled-reconcile.ts): an explicit
// PI_WEB_EXTENSIONS_ROOT, then a host-dir override (docker ENV, sandboxed instance),
// then the home default with the dev/prod split. Leaving PI_WEB_EXTENSIONS_DIR out
// here made an instance whose extensions live elsewhere install and mark into the
// home root: with a shared HOME another instance reads that marker as its own.
function webRootFor(pkgDir) {
  const custom = N(process.env.PI_WEB_EXTENSIONS_ROOT);
  if (custom) return path.dirname(path.resolve(custom));
  const hostDir = N(process.env.PI_WEB_EXTENSIONS_DIR);
  if (hostDir) return path.dirname(path.resolve(hostDir));
  const devSuffix = N(process.env.PI_WEB_DEV_DIR);
  return process.env.PI_WEB_DEV_DIST === "1"
    ? path.join(require("os").homedir(), ".pi", devSuffix ? `web-${devSuffix}` : "web-dev")
    : path.join(require("os").homedir(), ".pi", "web");
}

// The two roots a developer's own instances own. Tests build fake packages in
// tmpdir but inherit the ambient HOME, so a missing env override used to write a
// manifest and a failed marker into the real ~/.pi/web — the running instance then
// reported a broken bundled-dependency install that never happened there.
function isAmbientHomeRoot(root) {
  const home = require("os").homedir();
  return root === path.join(home, ".pi", "web") || root === path.join(home, ".pi", "web-dev");
}

function listExtensionDirs(pkgDir) {
  const root = path.join(pkgDir, "extensions");
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  // Dot directories (.build-root etc.) are build scaffolding, not extensions: their
  // package.json may carry CI-absolute file: dependencies (shared build root) and a
  // union including those would fail with ENOENT on a user machine.
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => path.join(root, e.name));
}

function readDeps(extDir) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(extDir, "package.json"), "utf8"));
    return p.dependencies || null;
  } catch { return null; }
}

function readPkgVersion(pkgDir) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    return typeof p.version === "string" ? p.version : "";
  } catch { return ""; }
}

// ── Minimal semver range matcher (conservative: unparsable → false) ──────────────
// Only used to decide "may we reuse the main package's installed copy instead of
// installing again". A false negative just falls back to the normal install, so
// this stays deliberately small: exact / ^ / ~ / comparison / partial / * / ||.
// Prerelease versions only match a comparator that names the same major.minor.patch
// with a prerelease tag (npm semantics — ^1.1.0 must NOT satisfy 1.2.0-beta.15).

function parseVersion(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text).trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split(".") : [] };
}

function cmpVersion(a, b) {
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;   // 1.0.0 > 1.0.0-beta
  if (!b.pre.length) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { if (+x !== +y) return +x < +y ? -1 : 1; }
    else if (nx) return -1;
    else if (ny) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function parseComparator(text) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*v?(\d+|x|\*)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?$/.exec(text);
  if (!m) return null;
  const part = (v) => (v === undefined || v === "x" || v === "*") ? null : +v;
  const major = part(m[2]);
  if (major === null) return { op: "*" };
  return { op: m[1] || "=", major, minor: part(m[3]), patch: part(m[4]), pre: m[5] || "" };
}

function testComparator(v, c) {
  if (c.op === "*") return true;
  const base = { major: c.major, minor: c.minor ?? 0, patch: c.patch ?? 0, pre: c.pre ? c.pre.split(".") : [] };
  if (c.op === "=") {
    if (c.minor == null) return v.major === c.major;
    if (c.patch == null) return v.major === c.major && v.minor === c.minor;
    return cmpVersion(v, base) === 0;
  }
  if (c.op === ">") return cmpVersion(v, base) > 0;
  if (c.op === ">=") return cmpVersion(v, base) >= 0;
  if (c.op === "<") return cmpVersion(v, base) < 0;
  if (c.op === "<=") return cmpVersion(v, base) <= 0;
  if (c.op === "~") {
    // ~1.2.3 → >=1.2.3 <1.3.0 ; ~1.2 → >=1.2.0 <1.3.0 ; ~1 → >=1.0.0 <2.0.0
    if (cmpVersion(v, base) < 0) return false;
    if (c.minor == null) return v.major === c.major;
    return v.major === c.major && v.minor === c.minor;
  }
  if (c.op === "^") {
    // ^1.2.3 → >=1.2.3 <2.0.0 ; ^0.2.3 → >=0.2.3 <0.3.0 ; ^0.0.3 → >=0.0.3 <0.0.4
    if (cmpVersion(v, base) < 0) return false;
    if (c.major > 0) return v.major === c.major;
    if ((c.minor ?? 0) > 0) return v.major === 0 && v.minor === c.minor;
    if ((c.patch ?? 0) > 0) return v.major === 0 && v.minor === 0 && v.patch === c.patch;
    return v.major === 0 && v.minor === 0 && v.patch === 0;
  }
  return false;
}

function satisfies(version, range) {
  const v = parseVersion(version);
  if (!v) return false;
  const groups = String(range ?? "").split("||").map((s) => s.trim()).filter(Boolean);
  if (!groups.length) return false;
  return groups.some((group) => {
    const comps = group.split(/\s+/).filter(Boolean).map(parseComparator);
    if (!comps.length || comps.some((c) => !c)) return false; // unparsable range → do not reuse
    if (v.pre.length) {
      const namesSameTriple = comps.some((c) =>
        c !== null && c.pre && c.major === v.major && (c.minor ?? 0) === v.minor && (c.patch ?? 0) === v.patch);
      if (!namesSameTriple) return false;
    }
    return comps.every((c) => testComparator(v, c));
  });
}

/** Version of `<pkgDir>/node_modules/<name>` (scoped names supported), or null. */
function readInstalledVersion(pkgDir, name) {
  return readVersionAt(path.join(pkgDir, "node_modules"), name);
}

/** Version of `<dir>/<name>` (scoped names supported), or null. */
function readVersionAt(dir, name) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(dir, ...name.split("/"), "package.json"), "utf8"));
    return typeof p.version === "string" ? p.version : null;
  } catch { return null; }
}

/**
 * Lowest version a range admits, or null when the range is not one simple comparator.
 * Used only to decide which of several declarations wins the shared-root union — a
 * null ("no opinion": `||`, multi-comparator, `*`, only upper bounds) never overrides
 * a parseable declaration.
 */
function rangeFloor(range) {
  const text = String(range ?? "").trim();
  if (!text || text.includes("||")) return null;
  const comps = text.split(/\s+/).filter(Boolean);
  if (comps.length !== 1) return null;
  const c = parseComparator(comps[0]);
  if (!c || c.op === "*" || c.op === "<" || c.op === "<=") return null;
  if (c.major === null || c.major === undefined) return null;
  return { major: c.major, minor: c.minor ?? 0, patch: c.patch ?? 0, pre: c.pre ? c.pre.split(".") : [] };
}

/**
 * Union spec for one dependency name across every bundled extension: the declaration
 * with the HIGHEST floor wins.
 *
 * "First declaration wins" (the old rule) silently pinned the shared root to whichever
 * extension package.json happened to be read first — e.g. `@aiti-ai/ext-shared@^0.1.12`
 * from the alphabetically first extension. npm then treats an already-installed 0.1.37
 * as satisfying and never upgrades, while newer extensions import subpaths only 0.1.40
 * ships (`@aiti-ai/ext-shared/paths`) — those extensions fail to load on every boot and
 * disappear from the UI with only a stderr line. Taking the highest floor makes the
 * install spec move forward with the extensions that need it.
 *
 * Cross-family conflicts (^0.2.x vs ^0.1.x) still collapse to one version — the shared
 * root has single-version semantics (same trade-off as extman's reconcile); the caller
 * warns about declarations the resolved version cannot satisfy.
 */
/** Parsed floor back into a version string `satisfies()` accepts. */
function floorVersion(floor) {
  const base = `${floor.major}.${floor.minor}.${floor.patch}`;
  return floor.pre && floor.pre.length ? `${base}-${floor.pre.join(".")}` : base;
}

/**
 * Union spec for one dependency name across every bundled extension: the declaration
 * with the HIGHEST floor wins — but only when that version is acceptable to every
 * other declaration too.
 *
 * "First declaration wins" (the old rule) silently pinned the shared root to whichever
 * extension package.json happened to be read first — e.g. `@aiti-ai/ext-shared@^0.1.12`
 * from the alphabetically first extension. npm then treats an already-installed 0.1.37
 * as satisfying and never upgrades, while newer extensions import subpaths only 0.1.40
 * ships (`@aiti-ai/ext-shared/paths`) — those extensions fail to load on every boot and
 * disappear from the UI with only a stderr line. Taking the highest floor makes the
 * install spec move forward with the extensions that need it.
 *
 * Cross-family conflicts (^2.x vs ^3.x, ^0.2.x vs ^0.1.x) are NOT promoted: the
 * highest floor is not acceptable to the older family, and silently upgrading would
 * break those extensions at runtime. Those keep the old first-declaration behaviour;
 * the caller reports the declarations the resolved version cannot satisfy.
 */
function unionSpec(declarations) {
  let best = null;
  for (const d of declarations) {
    const floor = rangeFloor(d.spec);
    if (!best) { best = { spec: d.spec, floor }; continue; }
    if (!floor) continue;
    if (!best.floor || cmpVersion(floor, best.floor) > 0) best = { spec: d.spec, floor };
  }
  if (!best || !best.floor) return declarations[0].spec;
  // Cross-family declarations (^2.x vs ^3.x) cannot be expressed as one range. Take the
  // higher floor anyway: the call sites behind these floors use the stable open/fromBuffer
  // surface, so a stale declaration keeps working on the newer API, while pinning the root
  // to the older family silently breaks the extension that already moved on (the yauzl
  // ^2.10.0 vs ^3.4.0 case: aiti-editor failed to load its zip path on every boot).
  return best.spec;
}

/** Names whose version on disk is missing or no longer satisfies the union spec. */
function unsatisfiedInstalled(sharedRoot, deps) {
  const out = [];
  for (const [name, spec] of Object.entries(deps)) {
    const v = readVersionAt(sharedRoot, name);
    if (!v || !satisfies(v, spec)) out.push(name);
  }
  return out;
}

/** Declarations the resolved versions cannot satisfy (cross-family conflicts, registry lag). */
function unmetDeclarations(declarations, versions) {
  const out = [];
  for (const [name, list] of Object.entries(declarations)) {
    const v = versions[name] ?? null;
    if (!v) {
      for (const d of list) out.push({ name, version: null, ext: d.ext, spec: d.spec });
      continue;
    }
    for (const d of list) if (!satisfies(v, d.spec)) out.push({ name, version: v, ext: d.ext, spec: d.spec });
  }
  return out;
}

function depsFingerprint(deps, reuse, pkgVersion) {
  const hash = createHash("sha256");
  for (const name of Object.keys(deps).sort()) hash.update(`install:${name}@${deps[name]}\n`);
  for (const name of Object.keys(reuse).sort()) hash.update(`reuse:${name}@${reuse[name]}\n`);
  hash.update(`pkg:${pkgVersion}\n`);
  return hash.digest("hex").slice(0, 16);
}

// Asynchronous counterpart of the old spawnSync: bin/pi-web.js runs the
// reconcile in the background while the server is already serving traffic —
// a synchronous spawn would freeze the event loop for the whole install.
function spawnShell(cmdLine, timeoutMs, cwd) {
  return new Promise((resolve) => {
    const child = spawn(cmdLine, {
      shell: true,
      cwd,
      windowsHide: true, // console-less parents (mintty, GUI launch) would otherwise pop a cmd.exe window per install
      env: { ...process.env, npm_config_update_notifier: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d) => { output += d; });
    child.stderr.on("data", (d) => { output += d; });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: timedOut ? -1 : code, stdout: output, stderr: output });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ status: -1, stdout: "", stderr: String(error && error.message ? error.message : error) });
    });
  });
}

/**
 * Sync the shared root's manifest for the dependency names the bundled extensions
 * declare:
 *   - installed this run → the declared spec (so npm keeps them in the tree);
 *   - reused from the app → removed (the shared root gets a link, an installed copy
 *     would shadow it — `npm install --prefix` reads this manifest and would bring
 *     back the old source-compiled node-pty).
 * Entries owned by other flows (extman-managed shared packages such as the bridge or
 * vendor libs) are left untouched — this manifest is shared, not ours alone.
 */
function writeManifest(sharedRoot, deps, reuse) {
  const manifest = path.join(path.dirname(sharedRoot), "package.json");
  let pj = {};
  try { pj = JSON.parse(fs.readFileSync(manifest, "utf8")); } catch {}
  if (!pj || typeof pj !== "object" || Array.isArray(pj)) pj = {};
  const depsMap = { ...(pj.dependencies ?? {}) };
  for (const name of Object.keys(deps)) depsMap[name] = deps[name];
  for (const name of Object.keys(reuse)) delete depsMap[name];
  pj.private = true;
  pj.dependencies = depsMap;
  try { fs.writeFileSync(manifest, JSON.stringify(pj, null, 2) + "\n"); } catch { /* best-effort */ }
}

function lstatOrNull(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

/**
 * Point the shared root at the main package's copy for every reused dependency.
 * Idempotent and safe to call on every boot (also on the fingerprint-match path —
 * a previous install may have left a different version behind). A real directory
 * with a matching version is kept as-is; a mismatching one is moved aside
 * (`.reconcile-bak-<ts>`) and replaced by a link. Failures never abort the boot:
 * the caller's npm install still covers whatever could not be linked.
 */
function ensureReuseLinks(sharedRoot, pkgDir, reuse) {
  const linked = [];
  for (const [name, version] of Object.entries(reuse)) {
    const from = path.join(pkgDir, "node_modules", ...name.split("/"));
    const to = path.join(sharedRoot, ...name.split("/"));
    // Compare through realpath: a dep inside pkgDir may itself be a link pointing
    // at the shared root (worktree / monorepo layouts) — a lexical resolve misses
    // that aliasing and the symlinkSync below would create a to -> from -> to loop.
    const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    if (realOf(from) === realOf(to)) continue; // shared root IS the app tree (docker layout), or already aliased
    let current = null;
    try { current = JSON.parse(fs.readFileSync(path.join(to, "package.json"), "utf8")).version; } catch {}
    const st = lstatOrNull(to);
    if (st && !st.isSymbolicLink()) {
      if (current === version) continue;           // already correct
      try {
        fs.renameSync(to, `${to}.reconcile-bak-${Date.now()}`);
      } catch {
        continue;                                   // locked (Windows/in-use) → leave it; install covers the rest
      }
    } else if (st && st.isSymbolicLink()) {
      let target = "";
      try { target = fs.realpathSync(to); } catch { try { target = fs.readlinkSync(to); } catch {} }
      let fromReal = from;
      try { fromReal = fs.realpathSync(from); } catch {}
      if (target === fromReal) continue;
      try { fs.unlinkSync(to); } catch { continue; }
    }
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.symlinkSync(from, to, process.platform === "win32" ? "junction" : "dir");
      linked.push(name);
    } catch {
      // Windows without symlink privilege: the normal install path below still runs.
    }
  }
  return linked;
}

function writeMarker(markerPath, value) {
  try { fs.writeFileSync(markerPath, JSON.stringify(value)); } catch { /* best-effort */ }
}

function readMarker(markerPath) {
  try { return JSON.parse(fs.readFileSync(markerPath, "utf8")); } catch { return null; }
}

/**
 * Versions the shared root actually resolves after an install/reuse pass. Written into
 * the marker so the next boot can tell "nothing to install" apart from "the install ran
 * but the registry still serves no satisfying version" (the latter must not retry).
 */
function resolvedVersions(sharedRoot, names, reuse) {
  const out = {};
  for (const name of names) out[name] = readVersionAt(sharedRoot, name);
  for (const [name, fallbackVersion] of Object.entries(reuse)) {
    out[name] = readVersionAt(sharedRoot, name) ?? fallbackVersion;
  }
  return out;
}

// The installer for the shared root. npm stays the historical path; a bun-only
// host (bun ships a package manager, npm does not) installs through bun. Both
// read the same <webRoot>/package.json manifest writeManifest() maintains, so
// `bun install --cwd` installs exactly the desired state npm's `--prefix` would.
function resolveOnPath(name, { platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const exts = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  const separator = platform === "win32" ? ";" : ":";
  const dirs = String(env.PATH || env.Path || "").split(separator).filter(Boolean);
  const home = env.HOME || env.USERPROFILE || "";
  // A service-started host has a narrow PATH: the user toolchain dirs are not in it.
  if (home) dirs.push(path.join(home, ".bun", "bin"), path.join(home, ".local", "bin"));
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (exists(candidate)) return candidate;
      } catch {
        // unreadable PATH entry
      }
    }
  }
  return null;
}

function resolveInstallManager({
  platform = process.platform,
  env = process.env,
  exists = fs.existsSync,
  execPath = process.execPath,
  isBun = Boolean(process.versions && process.versions.bun),
} = {}) {
  if (resolveOnPath("npm", { platform, env, exists })) return { manager: "npm", command: "npm" };
  const bun = resolveOnPath("bun", { platform, env, exists });
  if (bun) return { manager: "bun", command: `"${bun}"` };
  // A service-started bun process can have a PATH without bun (systemd starts it
  // by absolute path); the running binary is still bun. An empty PATH keeps the
  // historical npm path, so the failure message stays what it was.
  if (isBun && String(env.PATH || env.Path || "").trim()) {
    return { manager: "bun", command: `"${execPath}"` };
  }
  return { manager: "npm", command: "npm" };
}

/**
 * Reconcile bundled extensions' runtime dependencies into the shared root.
 * Async: the npm install runs without blocking the caller (server boot).
 * @returns {Promise<{ran:boolean, installed:boolean, skipped:string, count:number, reuse:number}|null>} null = nothing to do
 */
// __REGISTRY_PICK__

const NPMJS = "https://registry.npmjs.org/";
const NPM_MIRROR = "https://registry.npmmirror.com/";

/**
 * Which registry the install should use. A CN network reaches npmjs slowly (each
 * tarball is a separate round trip; the 32-package install went from minutes to
 * seconds on npmmirror), so probe both with a short budget and take the faster
 * one. Explicit configuration always wins and never probes:
 *   AITI_NPM_MIRROR          → exact URL, no detection
 *   NPM_CONFIG_REGISTRY /    → npm's own setting (a corporate or private mirror);
 *   npm_config_registry        respected as-is, e.g. offline/air-gapped setups
 * A local registry (localhost/127.0.0.1/.local/.internal/.lan) is never treated as
 * "fast" evidence for replacing it — it stays what the user configured.
 *
 * Returns { registry, source } where source is "env" | "user-config" | "probe:npmjs"
 * | "probe:mirror" | "probe:fallback". Bounded: two parallel probes, 2.5 s each.
 */
async function pickRegistry({ fetchImpl = globalThis.fetch, timeoutMs = 2500 } = {}) {
  const explicit = (process.env.AITI_NPM_MIRROR || "").trim();
  if (explicit) return { registry: ensureSlash(explicit), source: "env" };
  const user = (process.env.NPM_CONFIG_REGISTRY || process.env.npm_config_registry || "").trim();
  if (user) return { registry: ensureSlash(user), source: "user-config" };

  const probe = async (base) => {
    const started = Date.now();
    try {
      const res = await fetchImpl(`${base}-/ping`, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
      if (!res.ok) return null;
      // Drain so the timing includes the response the registry actually served.
      await res.text();
      return Date.now() - started;
    } catch {
      return null;
    }
  };
  const [npmjsMs, mirrorMs] = await Promise.all([probe(NPMJS), probe(NPM_MIRROR)]);
  if (npmjsMs === null && mirrorMs === null) return { registry: NPMJS, source: "probe:fallback" };
  if (npmjsMs === null) return { registry: NPM_MIRROR, source: "probe:mirror" };
  if (mirrorMs === null) return { registry: NPMJS, source: "probe:npmjs" };
  return mirrorMs < npmjsMs ? { registry: NPM_MIRROR, source: "probe:mirror" } : { registry: NPMJS, source: "probe:npmjs" };
}

function ensureSlash(url) {
  return url.endsWith("/") ? url : `${url}/`;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return error && error.code === "EPERM";
  }
}

/**
 * Whether a progress marker can no longer describe a live install.
 *
 * A killed process (SIGKILL, taskkill /F, container stop, reboot) never reaches
 * the reconcile's cleanup, so its marker says "installing" forever: the boot gate
 * keeps waiting, every refresh shows the same overlay, and the fingerprint-match
 * path below never runs an install that would overwrite it. Trust the marker only
 * while its writer is alive (same host) and it is younger than the spawn cap.
 *
 * Mirrored by `progressMarkerStale()` in lib/ext/bundled-reconcile.ts (the host
 * reader; TS is outside this script's runtime). Keep them in sync.
 */
function progressStale(marker, now = Date.now()) {
  const startedAt = typeof marker.startedAt === "number"
    ? marker.startedAt
    : Date.parse(typeof marker.at === "string" ? marker.at : "");
  if (!Number.isFinite(startedAt)) return true;
  const age = now - startedAt;
  if (age > MAX_PROGRESS_MS) return true;
  // Far-future timestamps mean clock skew, not a run we can trust.
  if (age < -60_000) return true;
  const pid = marker.pid;
  const host = marker.host;
  // Liveness is only meaningful on the host that wrote it; a marker seen over a
  // shared home from another machine falls back to the age cap above.
  if (typeof pid === "number" && pid > 0 && (typeof host !== "string" || host === require("os").hostname())) {
    return !processAlive(pid);
  }
  return false;
}

/** Drop a progress marker left behind by a dead or over-age install. */
function clearStaleProgress(sharedRoot) {
  const progressPath = path.join(sharedRoot, PROGRESS);
  let marker;
  try { marker = JSON.parse(fs.readFileSync(progressPath, "utf8")); } catch { return; }
  if (!marker || marker.state !== "running" || !progressStale(marker)) return;
  try { fs.unlinkSync(progressPath); } catch { /* already gone */ }
}

async function reconcileBundledExtensions(pkgDir) {
  const extDirs = listExtensionDirs(pkgDir);
  if (extDirs.length === 0) return null;
  const depsUnion = {};
  const declarations = {}; // name → [{ ext, spec }] — kept for the post-install verdict
  let withDeps = 0;
  for (const dir of extDirs) {
    const deps = readDeps(dir);
    if (!deps) continue;
    withDeps++;
    for (const [name, spec] of Object.entries(deps)) {
      (declarations[name] ??= []).push({ ext: path.basename(dir), spec });
    }
  }
  // Same-name dependency: the HIGHEST floor wins (see unionSpec). A shared root that
  // only satisfies a lower floor must be upgraded, not silently kept.
  for (const [name, decls] of Object.entries(declarations)) depsUnion[name] = unionSpec(decls);

  // Reuse what the main package already installed when it satisfies the range.
  const pkgVersion = readPkgVersion(pkgDir);
  const reuse = {};
  for (const name of Object.keys(depsUnion)) {
    const installed = readInstalledVersion(pkgDir, name);
    if (installed && satisfies(installed, depsUnion[name])) reuse[name] = installed;
  }
  for (const name of Object.keys(reuse)) delete depsUnion[name];

  const webRootDir = webRootFor(pkgDir);
  // node:test marks its file processes with NODE_TEST_CONTEXT. Refuse to touch the
  // ambient home root from there: the fixture packages live in tmpdir, so writing
  // into ~/.pi/web can only be a missing env override — and it would scar the
  // developer's live instance. The test fails loudly with the `test-guard` skip.
  if (process.env.NODE_TEST_CONTEXT && isAmbientHomeRoot(webRootDir)) {
    process.stderr.write(`[pi-web] bundled reconcile refused the ambient web root during a test run: ${webRootDir}\n`);
    return { ran: false, installed: false, skipped: "test-guard", count: withDeps, reuse: Object.keys(reuse).length };
  }
  const sharedRoot = path.join(webRootDir, "node_modules");
  // A marker from a killed run must not survive into this one: the skip paths
  // below return without touching it, and the boot gate would then wait forever.
  clearStaleProgress(sharedRoot);

  // Walk-up resolution guarantee (runs on the fingerprint-match path too): bundled
  // extensions live at <pkgDir>/extensions/<id>/ and their resolution chain is
  // extensions/<id> → extensions → <pkgDir> → … which never passes through
  // ~/.pi/web. A node_modules symlink under extensions/ sits on that chain; Node/jiti
  // follow directory symlinks for ancestor node_modules lookups (monorepo semantics).
  const linkPath = path.join(pkgDir, "extensions", "node_modules");
  try {
    let linkStat = null;
    try {
      linkStat = fs.lstatSync(linkPath);
    } catch {
      /* missing */
    }
    if (linkStat && !linkStat.isSymbolicLink()) {
      // Windows gotcha: npm can materialize a junction into a real directory
      // during installs. A real node_modules here shadows the shared root and
      // breaks walk-up resolution — park it aside, never silently delete.
      const aside = `${linkPath}.stale-${Date.now()}`;
      fs.renameSync(linkPath, aside);
      process.stderr.write(`[pi-web] extensions/node_modules was a real directory — parked at ${path.basename(aside)}\n`);
      linkStat = null;
    }
    if (!linkStat) {
      // Windows: "dir" symlinks require SeCreateSymbolicLinkPrivilege — a junction needs
      // no privilege, resolves identically, and accepts a dangling target (the shared
      // root may not exist yet on first launch).
      const type = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(sharedRoot, linkPath, type);
      process.stderr.write(`[pi-web] extensions/node_modules → ${sharedRoot} (${type})\n`);
    }
  } catch (e) {
    const hint = process.platform === "win32"
      ? `manual fix: cmd /c mklink /J "${linkPath}" "${sharedRoot}"`
      : `manual fix: ln -s "${sharedRoot}" "${linkPath}" (or set NODE_PATH=${sharedRoot})`;
    process.stderr.write(`[pi-web] extensions/node_modules link 创建失败（${hint}）: ${e.message}\n`);
  }

  fs.mkdirSync(sharedRoot, { recursive: true });
  writeManifest(sharedRoot, depsUnion, reuse);

  const markerPath = path.join(sharedRoot, MARKER);
  const fingerprint = depsFingerprint(depsUnion, reuse, pkgVersion);
  const prev = readMarker(markerPath);
  if (prev && prev.fingerprint === fingerprint) {
    if (!prev.failed) {
      ensureReuseLinks(sharedRoot, pkgDir, reuse);
      // The marker only proves "this dependency set was installed once". Verify what is
      // actually on disk too: a shared root written by an older pi-web (or trimmed by
      // another flow) can satisfy an old fingerprint while missing subpaths the current
      // extensions import — the fingerprint alone would keep that state pinned forever.
      const stale = unsatisfiedInstalled(sharedRoot, depsUnion);
      const resolved = prev.resolved && typeof prev.resolved === "object" ? prev.resolved : null;
      // Already tried for exactly this on-disk state and the registry still serves
      // nothing satisfying → retrying every boot would only stall startup; report the
      // state once per boot instead.
      const stuck = stale.length > 0 && resolved !== null
        && stale.every((name) => resolved[name] === readVersionAt(sharedRoot, name));
      if (stale.length === 0 || stuck) {
        if (stale.length > 0) {
          const seen = stale.map((name) => `${name}@${readVersionAt(sharedRoot, name) ?? "missing"}`).join(", ");
          process.stderr.write(`[pi-web] bundled 依赖仍不满足当前扩展声明（registry 无匹配版本？）: ${seen}\n`);
        }
        return { ran: true, installed: false, skipped: stale.length > 0 ? "fingerprint-match-stale" : "fingerprint-match", count: withDeps, reuse: Object.keys(reuse).length };
      }
      process.stderr.write(`[pi-web] 共享根依赖版本落后于扩展声明，重新安装: ${stale.join(", ")}\n`);
      // fall through to a fresh install below
    } else {
      const age = prev.at ? Date.now() - new Date(prev.at).getTime() : Infinity;
      if (age < FAIL_COOLDOWN_MS) {
        return { ran: false, installed: false, skipped: "failed-cooldown", count: withDeps, reuse: Object.keys(reuse).length };
      }
      // cool-down expired — fall through and retry
    }
  }

  const names = Object.keys(depsUnion).sort();
  if (names.length === 0) {
    // Everything resolves to the main package's own tree — nothing to install.
    ensureReuseLinks(sharedRoot, pkgDir, reuse);
    writeMarker(markerPath, { fingerprint, at: new Date().toISOString(), count: 0, reused: Object.keys(reuse).length, pkg: pkgVersion, resolved: resolvedVersions(sharedRoot, [], reuse) });
    return { ran: true, installed: false, skipped: "reuse-only", count: withDeps, reuse: Object.keys(reuse).length };
  }

  // Windows cannot use an args array with shell:true here: the array is joined
  // with spaces and handed to cmd.exe, which eats the "^" in semver ranges as an
  // escape character (^0.2.4 → 0.2.4), degrading the range into an exact version.
  // When the registry lacks that exact version the whole shared-root install fails
  // (ETARGET). Build a single command-line string instead, double-quoting every
  // argument: cmd and sh treat "^" inside quotes literally, so npm receives the
  // full range; this also removes the DEP0190 deprecation warning.
  const SAFE_SPEC = /^[A-Za-z0-9@/._^~><=*+-]+$/; // name@range whitelist: keep dirty package.json data out of the shell
  const specs = names.map((n) => {
    const spec = `${n}@${depsUnion[n]}`;
    if (!SAFE_SPEC.test(spec)) throw new Error(`unsafe dependency spec skipped install: ${spec}`);
    return `"${spec}"`;
  });
  const installer = resolveInstallManager();
  const picked = await pickRegistry();
  if (picked.source !== "user-config") {
    process.stderr.write(`[pi-web] bundled 扩展依赖装包源: ${picked.registry} (${picked.source})\n`);
  }
  // The registry is interpolated into a shell command line (a project .npmrc can set
  // npm_config_registry): only a plain http(s) URL without shell metacharacters is accepted.
  // Anything else falls back to the default registry instead of reaching the shell.
  const SAFE_REGISTRY = /^https?:\/\/[A-Za-z0-9._:\/@-]+\/?$/;
  const registry = SAFE_REGISTRY.test(picked.registry) ? picked.registry : NPMJS;
  if (registry !== picked.registry) {
    process.stderr.write(`[pi-web] 忽略含 shell 元字符的 registry 配置: ${picked.registry}\n`);
  }
  // Install into the shared root through the child's cwd, not a --prefix/--cwd argument:
  // the path then never reaches the shell command line.
  const installCwd = path.dirname(sharedRoot);
  const cmdLine = installer.manager === "bun"
    // bun reads the same <prefix>/package.json manifest; --production is npm's
    // --omit=dev. It also writes its own bun.lock next to the manifest.
    ? `${installer.command} install --production --registry "${registry}"`
    : `npm install --registry "${registry}" --omit=dev --legacy-peer-deps --no-save --no-audit --no-fund --loglevel=error ${specs.join(" ")}`;
  const progressPath = path.join(sharedRoot, PROGRESS);
  writeMarker(progressPath, {
    state: "running",
    at: new Date().toISOString(),
    startedAt: Date.now(),
    pid: process.pid,
    host: require("os").hostname(),
    pkg: pkgVersion,
    count: names.length,
    reused: Object.keys(reuse).length,
    packages: names,
    // Everything the first-run UI needs to hand out a copy-paste replay of this
    // exact install: the specs (ranges included, not just names), the registry npm
    // resolved to, and the prefix it installed into.
    specs: names.map((n) => `${n}@${depsUnion[n]}`),
    registry: picked.registry,
    root: path.dirname(sharedRoot),
    installer: installer.manager,
  });
  const clearProgress = () => { try { fs.unlinkSync(progressPath); } catch { /* absent */ } };
  const shell = await spawnShell(cmdLine, 10 * 60_000, installCwd);
  if (shell.status !== 0) {
    const tail = (shell.stderr || shell.stdout || "").trim().split("\n").slice(-12).join("\n").slice(-1200);
    process.stderr.write(`[pi-web] bundled 扩展依赖 reconcile 失败（扩展将按缺失依赖降级）:\n${tail}\n`);
    clearProgress();
    writeMarker(markerPath, { fingerprint, failed: true, at: new Date().toISOString(), error: tail, registry: picked.registry, installer: installer.manager });
    return { ran: true, installed: false, skipped: "failed", count: withDeps, reuse: Object.keys(reuse).length };
  }
  ensureReuseLinks(sharedRoot, pkgDir, reuse);
  clearProgress();
  const resolved = resolvedVersions(sharedRoot, names, reuse);
  // Single-version shared root: cross-family declarations (^0.2.x vs ^0.1.x) or a
  // registry that lags the highest floor can still leave some extension unsatisfied.
  // Say which ones, instead of letting them vanish from the UI without a trace.
  const unmet = unmetDeclarations(declarations, resolved);
  if (unmet.length > 0) {
    const lines = unmet.slice(0, 12).map((u) => `  - ${u.ext}: needs ${u.name}@${u.spec}, shared root has ${u.version ?? "missing"}`);
    process.stderr.write(`[pi-web] bundled 扩展依赖仍有 ${unmet.length} 条声明未满足（共享根单版本 / registry 无匹配版本）:\n${lines.join("\n")}\n`);
  }
  writeMarker(markerPath, { fingerprint, at: new Date().toISOString(), count: names.length, reused: Object.keys(reuse).length, pkg: pkgVersion, installed: names, resolved, installer: installer.manager });
  return { ran: true, installed: true, skipped: "", count: withDeps, deps: names.length, reuse: Object.keys(reuse).length };
}

module.exports = { reconcileBundledExtensions, _internal: { satisfies, depsFingerprint, pickRegistry, rangeFloor, unionSpec, unsatisfiedInstalled, unmetDeclarations, resolveInstallManager } };

// CLI direct run (bin/pi-web.js, the docker entrypoint, and manual ops use this —
// node bin/bundled-extensions-reconcile.js).
if (require.main === module) {
  // Manual runs (container entrypoint, ops) may point at a layout where the app
  // and the bundled extensions/ are sibling dirs — honor the same env the host uses.
  const pkgDir = path.resolve(N(process.env.PI_WEB_PKG_DIR) || path.join(__dirname, ".."));
  const t0 = Date.now();
  reconcileBundledExtensions(pkgDir)
    .then((res) => {
      if (!res) { console.log("[pi-web] 无 bundled 扩展，跳过 reconcile"); return; }
      if (res.installed) console.log(`[pi-web] bundled 扩展依赖已 reconcile（${res.count} 个扩展，install ${res.deps ?? 0} 项，reuse ${res.reuse} 项，${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      else if (res.skipped === "reuse-only") console.log(`[pi-web] bundled 扩展依赖全部复用主包（${res.count} 个扩展，reuse ${res.reuse} 项）`);
      else if (res.skipped === "fingerprint-match") console.log(`[pi-web] bundled 扩展依赖指纹未变，跳过 reconcile（reuse ${res.reuse} 项）`);
      else if (res.skipped === "fingerprint-match-stale") console.log("[pi-web] bundled 依赖已是最新可获取版本，但仍不满足部分扩展声明（详见 stderr）");
      else if (res.skipped === "failed-cooldown") console.log("[pi-web] bundled 扩展依赖上次安装失败，冷却期内跳过重试（可清 marker 或由宿主重试入口立即重试）");
      else if (res.skipped === "test-guard") console.log("[pi-web] 测试进程拒绝写入用户真实 web root（缺少 PI_WEB_EXTENSIONS_ROOT/PI_WEB_EXTENSIONS_DIR 隔离），跳过 reconcile");
      else if (res.skipped === "failed") process.exitCode = 1;
    })
    .catch((error) => {
      console.error(`[pi-web] bundled 扩展依赖 reconcile 异常: ${error && error.message ? error.message : error}`);
      process.exitCode = 1;
    });
}
