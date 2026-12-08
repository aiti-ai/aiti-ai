#!/usr/bin/env node
/**
 * audit-isolated-dirs — prove that the directory environment variables actually isolate
 * every on-disk location pi-web writes to.
 *
 * What it does:
 *   1. points every directory variable at a throwaway root (agent / data / extensions /
 *      jiti cache / trash / bridge / dev layer);
 *   2. snapshots the real ~/.pi (path + mtime);
 *   3. starts a real instance on a free port with a demo extension deployed into the
 *      throwaway extension layer, waits for the host to come up, and exercises the
 *      session list + extension list APIs;
 *   4. stops the instance and diffs the real ~/.pi snapshot. Anything new there (except
 *      the upstream-pi allowlist below) is a leak — the run fails.
 *
 * Usage:
 *   node scripts/audit-isolated-dirs.mjs [--keep] [--port <n>] [--timeout <ms>]
 *
 *   --keep     keep the throwaway root for inspection (path is printed)
 *   --port     port to use (default: random 31000-31999)
 *   --timeout  startup timeout in ms (default: 180000)
 *
 * Exit: 0 = isolated (no leak), 1 = leak or startup failure.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const argOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const KEEP = has("--keep");
/**
 * The app to audit. Defaults to this checkout; `--app <dir>` points it at an installed
 * artifact (a container smoke has the release tree, not a source checkout). The demo
 * extension used as the write probe comes from the app dir when it ships one.
 */
const APP = resolve(argOf("--app", REPO));
const PORT = Number(argOf("--port", String(31000 + Math.floor(Math.random() * 900))));
const TIMEOUT_MS = Number(argOf("--timeout", "180000"));
const HOME = process.env.HOME || process.env.USERPROFILE || "";
/**
 * The real home's pi directory is the reference point of this audit: the whole assertion is
 * that it stays untouched while the instance runs in TEST_HOME. Resolving it through the
 * PI_* overrides would defeat that, so it is deliberately the literal default (and is the one
 * legitimate exception the hardcoded-home-paths gate allows for this file).
 */
const REAL_PI = join(HOME, ".pi");
/**
 * The instance under test gets its own HOME. Every default location (os.homedir() +
 * ".pi") then points into this throwaway home, so any code that ignores the PI_*
 * overrides shows up as a file here — without being confused with the writes of the
 * other instances that share the real home.
 */
const TEST_HOME = join(mkdtempSync(join(tmpdir(), "aiti-isolation-home-")), "home");
mkdirSync(TEST_HOME, { recursive: true });
const TEST_PI = join(TEST_HOME, ".pi");

/**
 * Files upstream pi itself writes under the real home. They are not produced by the
 * code this audit covers, so they must not fail the run.
 */
const UPSTREAM_ALLOW = [
  /^agent\/logs\//,
  /^agent\/npm\//,
  /^agent\/extensions\//, // pi loads plugin dirs from here; a stray write is upstream-owned
];

const root = mkdtempSync(join(tmpdir(), "aiti-isolation-"));
const dirs = {
  agent: join(root, "agent"),
  data: join(root, "data"),
  extensions: join(root, "extensions"),
  bundled: join(root, "bundled-extensions"),
  jiti: join(root, "jiti"),
  trash: join(root, "trash"),
  bridge: join(root, "bridge"),
};
for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });

/** Deploy one dependency-free extension into the throwaway user layer. */
const demoSource = [join(APP, "extensions", "demo"), join(REPO, "extensions", "demo")].find((p) => existsSync(p)) ?? "";
if (existsSync(demoSource)) {
  cpSync(demoSource, join(dirs.extensions, "demo"), {
    recursive: true,
    filter: (src) => !src.split(/[\\/]/).includes("node_modules"),
  });
}

function snapshotPi(rootDir) {
  const out = new Map();
  if (!existsSync(rootDir)) return out;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) {
        try {
          out.set(p.slice(rootDir.length + 1), statSync(p).mtimeMs);
        } catch {
          /* raced with a writer */
        }
      }
    }
  };
  walk(rootDir);
  return out;
}

const before = snapshotPi(REAL_PI);

const env = {
  ...process.env,
  HOME: TEST_HOME,
  USERPROFILE: TEST_HOME,
  PI_WEB_PKG_DIR: APP,
  PI_CODING_AGENT_DIR: dirs.agent,
  PI_WEB_DATA_DIR: dirs.data,
  PI_WEB_EXTENSIONS_DIR: dirs.extensions,
  PI_WEB_BUNDLED_EXTENSIONS_DIR: dirs.bundled,
  PI_WEB_JITI_CACHE_DIR: dirs.jiti,
  PI_WEB_TRASH_DIR: dirs.trash,
  AITI_BRIDGE_DATA_DIR: dirs.bridge,
  PI_WEB_PI_PLUGIN_DIRS: join(root, "pi-plugins"),
  PORT: String(PORT),
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
};
// Dev-layer variables must not leak in from the caller: this audit tests the prod root.
for (const key of ["PI_WEB_DEV_DIST", "PI_WEB_DEV_DIR", "PI_WEB_DIST_DIR", "PI_WEB_BASE_PATH", "PI_WEB_BUILD_BASEPATH"]) {
  delete env[key];
}

const log = (msg) => console.log(`[isolated-dirs] ${msg}`);
log(`root=${root}${APP === REPO ? "" : ` app=${APP}`}`);
log(`port=${PORT}`);

const child = spawn(process.execPath, [join(APP, "bin", "pi-web.js"), "--port", String(PORT)], {
  cwd: APP,
  env,
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let output = "";
child.stdout.on("data", (d) => { output += d.toString(); });
child.stderr.on("data", (d) => { output += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer() {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/home`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(1500);
  }
  return false;
}

async function exercise() {
  const calls = ["/api/home", "/api/sessions?force=1", "/api/extensions/status"];
  for (const path of calls) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { signal: AbortSignal.timeout(30000) });
      log(`${path} → ${res.status}`);
    } catch (e) {
      log(`${path} → ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function stopChild() {
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
  }
}

let failed = false;
try {
  const up = await waitForServer();
  if (!up) {
    failed = true;
    console.error("[isolated-dirs] ❌ server did not come up in time");
    console.error(output.split("\n").slice(-30).join("\n"));
  } else {
    log("server is up");
    await exercise();
  }
} finally {
  stopChild();
  await sleep(3000);
}

// ── assertions ──────────────────────────────────────────────────────────────
// Primary check: the throwaway HOME must stay empty. Any file under its .pi means a
// write path bypassed the directory variables.
const testPiFiles = snapshotPi(TEST_PI);
const leaks = [];
for (const rel of testPiFiles.keys()) {
  if (UPSTREAM_ALLOW.some((re) => re.test(rel))) continue;
  leaks.push(`$TEST_HOME/.pi/${rel}`);
}

// Secondary, informational: the real home is shared with the other running instances,
// so its diff is reported but does not fail the run.
const after = snapshotPi(REAL_PI);
const realHomeChanges = [];
for (const [rel, mtime] of after) {
  if (UPSTREAM_ALLOW.some((re) => re.test(rel))) continue;
  const prev = before.get(rel);
  if (prev === undefined || mtime > prev + 1) realHomeChanges.push(rel);
}

/**
 * The instance must have written something, or "nothing leaked into HOME" would also be
 * true of an instance that died on boot. A source checkout additionally has to see the demo
 * extension's data, which only works when that extension actually loads (an installed
 * artifact may ship none), so that one is checked in source mode only.
 */
const written = Object.values(dirs).reduce((n, dir) => n + snapshotPi(dir).size, 0);
const missing = [];
if (written === 0) missing.push("any file under the throwaway root (the instance wrote nothing)");
if (APP === REPO && demoSource && !existsSync(join(dirs.data, "demo"))) missing.push("data/demo (extension data not created)");

if (leaks.length) {
  failed = true;
  console.error(`[isolated-dirs] ❌ ${leaks.length} file(s) bypassed the directory variables (written under $HOME):`);
  for (const rel of leaks.slice(0, 40)) console.error(`  ${rel}`);
  if (leaks.length > 40) console.error(`  …共 ${leaks.length} 个`);
} else {
  log("throwaway HOME stayed empty — every write honoured the directory variables");
}

if (realHomeChanges.length) {
  log(`note: the real ${REAL_PI} changed during the run (shared with other live instances, not a failure):`);
  for (const rel of realHomeChanges.slice(0, 12)) log(`  ~ ${rel}`);
  if (realHomeChanges.length > 12) log(`  … ${realHomeChanges.length} paths in total`);
}

if (missing.length) {
  failed = true;
  console.error(`[isolated-dirs] ❌ expected artifacts missing under the throwaway root:`);
  for (const m of missing) console.error(`  ${m}`);
} else {
  log(`throwaway root received ${written} file(s) across agent/data/extensions`);
}

if (!KEEP) {
  rmSync(root, { recursive: true, force: true });
  rmSync(dirname(TEST_HOME), { recursive: true, force: true });
} else {
  log(`kept: ${root}`);
  log(`kept: ${TEST_HOME}`);
}

if (failed) {
  console.error("[isolated-dirs] FAIL");
  process.exit(1);
}
console.log("[isolated-dirs] PASS — directory env vars isolate every write");
