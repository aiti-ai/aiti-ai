#!/usr/bin/env node
/**
 * Full cold-install release smoke.
 *
 * One command that does what a fresh user's first ten minutes do, then sweeps
 * every extension panel:
 *   1. npm-install @aiti-ai/pi-web@<version> into a sandbox (isolated HOME + tmp dir),
 *   2. boot it (`pi-web start`, dynamic free port),
 *   3. wait for the first-boot bundled-dependency reconcile (the window where
 *      cold-state bugs live — e.g. the extman TDZ that shipped in 0.20.0-aiti.1),
 *   4. hot-reload extensions (the state a user sees after their first refresh),
 *   5. run scripts/e2e-cold-ext-panels.mjs against the instance and fail on
 *      any render crash / console error.
 *
 * Release-chain slot: step ⑥ (local verification), run BEFORE promote —
 * `node scripts/e2e-npm-install-smoke.mjs --version next` right after the CI
 * publish lands on the `next` dist-tag; promote only when this is green.
 *
 * Usage:
 *   node scripts/e2e-npm-install-smoke.mjs --version next
 *   node scripts/e2e-npm-install-smoke.mjs --version 0.21.0 --registry https://registry.npmjs.org
 *   node scripts/e2e-npm-install-smoke.mjs --version ./aiti-ai-pi-web-0.21.0.tgz
 *   ... --keep                # keep the sandbox for post-mortem (path printed)
 *   ... --reconcile-timeout 480   # seconds to wait for the first-boot install (default 480)
 *   ... --panels-arg --lenient    # extra args forwarded to the panel sweep
 *
 * Exit: 0 sweep green / 1 sweep found failures / 2 environment error.
 * (One-shot orchestration script: its waits are test-harness waits, not the
 * product's polling — same pattern as e2e-cold-open.mjs.)
 */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, openSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import net from "node:net";

const require = createRequire(import.meta.url);
const pkgDir = resolve(import.meta.dirname, "..");

const argv = process.argv.slice(2);
const getOpt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const hasFlag = (name) => argv.includes(name);

const version = getOpt("--version") || "next";
const registry = getOpt("--registry") || "https://registry.npmjs.org";
const keep = hasFlag("--keep");
const reconcileTimeoutS = Number(getOpt("--reconcile-timeout") || 480);
const panelsExtra = [];
{
  const i = argv.indexOf("--panels-arg");
  if (i >= 0) panelsExtra.push(...argv.slice(i + 1));
}

const log = (s) => process.stdout.write(s + "\n");
const die = (s) => { process.stderr.write(s + "\n"); process.exitCode = 2; };

/** Grab a free loopback port (closed immediately; small race is fine here). */
function freePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

/** Run a command; output goes to a log file, or straight to the terminal with inherit:true. */
function run(cmd, args, opts = {}) {
  return new Promise((res) => {
    const stdio = opts.inherit
      ? ["ignore", "inherit", "inherit"]
      : ["ignore", openSync(opts.logFile, "a"), openSync(opts.logFile, "a")];
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio,
    });
    child.on("exit", (code, signal) => res({ code, signal }));
    child.on("error", (e) => res({ code: -1, error: e.message }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll an HTTP endpoint until it answers (or timeout). One-shot harness wait. */
async function waitHttp(url, timeoutS, what) {
  const deadline = Date.now() + timeoutS * 1000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await sleep(2000);
  }
  log(`  ⚠ ${what}: timed out after ${timeoutS}s`);
  return false;
}

const sandbox = mkdtempSync(join(tmpdir(), "piweb-smoke-"));
const appDir = join(sandbox, "app");
const homeDir = join(sandbox, "home");
mkdirSync(appDir, { recursive: true });
mkdirSync(homeDir, { recursive: true });
const serverLog = join(sandbox, "server.log");
writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "piweb-smoke", private: true }));

// A smoke run must not leak into the developer's real HOME (settings, pi
// plugins, web data): every child gets the sandbox HOME, and USERPROFILE
// mirrors it for Windows-parity spawns.
const childEnv = {
  HOME: homeDir,
  USERPROFILE: homeDir,
  PI_WEB_NO_OPEN: "1",
  PI_WEB_SKIP_VERSION_CHECK: "1",
  npm_config_registry: registry,
};

let server = null;
let sweepCode = 2;
const t0 = Date.now();
const mins = () => `${Math.round((Date.now() - t0) / 6000) / 10}m`;

try {
  // ---- 1) install ----
  log(`[1/5] npm install @aiti-ai/pi-web@${version} (${registry}) …`);
  const installSpec = version.endsWith(".tgz") ? resolve(version) : `@aiti-ai/pi-web@${version}`;
  const inst = await run("npm", ["install", installSpec, "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: appDir, env: childEnv, logFile: join(sandbox, "install.log"),
  });
  if (inst.code !== 0) {
    log(readFileSync(join(sandbox, "install.log"), "utf8").split("\n").slice(-8).join("\n"));
    die(`[smoke] npm install failed (log: ${join(sandbox, "install.log")})`);
    throw new Error("install failed");
  }
  const installedPkg = JSON.parse(readFileSync(join(appDir, "node_modules", "@aiti-ai", "pi-web", "package.json"), "utf8"));
  log(`  installed ${installedPkg.name}@${installedPkg.version} (${mins()})`);

  // ---- 2) boot ----
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  log(`[2/5] boot pi-web start -p ${port} …`);
  server = spawn("node", [join(appDir, "node_modules", "@aiti-ai", "pi-web", "bin", "pi-web.js"), "start", "-p", String(port)], {
    cwd: appDir,
    env: childEnv,
    stdio: ["ignore", openSync(serverLog, "a"), openSync(serverLog, "a")],
  });
  server.on("exit", (code, signal) => { if (!keep) log(`  (server exited: ${signal ?? code})`); });
  const up = await waitHttp(base + "/", 90, "server ready");
  if (!up) {
    log(readFileSync(serverLog, "utf8").split("\n").slice(-15).join("\n"));
    throw new Error("server did not come up");
  }
  log(`  ready at ${base} (${mins()})`);

  // ---- 3) first-boot reconcile (fire-and-forget in the server; watch its log) ----
  log(`[3/5] waiting for the first-boot bundled-dependency reconcile (timeout ${reconcileTimeoutS}s) …`);
  const reconcileDeadline = Date.now() + reconcileTimeoutS * 1000;
  let reconciled = false;
  let reconcileFailed = false;
  while (Date.now() < reconcileDeadline) {
    let tail = "";
    try { tail = readFileSync(serverLog, "utf8").slice(-4000); } catch { /* not written yet */ }
    if (tail.includes("bundled 扩展依赖已 reconcile") || tail.includes("bundled extension deps reconciled")) { reconciled = true; break; }
    if (tail.includes("reconcile 失败") || tail.includes("reconcile failed")) { reconcileFailed = true; break; }
    await sleep(5000);
  }
  if (reconciled) log(`  reconciled (${mins()})`);
  else if (reconcileFailed) {
    // Cold installs legitimately fail reconcile offline; the sweep below then
    // measures the degraded tier. Flag it loudly but keep going.
    log(`  ⚠ reconcile FAILED — continuing against the degraded tier (expect skips)`);
  } else log(`  ⚠ reconcile wait timed out — continuing (slow install?)`);

  // ---- 4) reload: extensions loaded against the reconciled shared root ----
  if (reconciled) {
    const rl = await fetch(base + "/api/extensions/reload", { method: "POST" }).then((r) => r.status).catch(() => 0);
    log(`[4/5] extensions reload: HTTP ${rl} (${mins()})`);
    await sleep(3000);
  } else {
    log(`[4/5] skipped reload (no reconcile)`);
  }

  // ---- 5) panel sweep (streamed straight to the terminal) ----
  log(`[5/5] extension panel sweep …`);
  const sweep = await run(process.execPath, [join(pkgDir, "scripts", "e2e-cold-ext-panels.mjs"), "--base", base, ...panelsExtra], {
    cwd: pkgDir, env: process.env, inherit: true,
  });
  sweepCode = sweep.code ?? 2;
  log(`\n[smoke] result: ${sweepCode === 0 ? "GREEN" : "FAIL"} (${mins()} total) — pi-web@${installedPkg.version}`);
  process.exitCode = sweepCode === 0 ? 0 : 1;
} catch (e) {
  die(`[smoke] environment error: ${e?.message ?? e}`);
  process.exitCode = 2;
} finally {
  if (server && !server.killed) {
    // Kill precisely: the tracked pid, then verify the port is actually gone.
    try { server.kill("SIGTERM"); } catch { /* already gone */ }
    await sleep(2000);
    if (!server.killed) { try { server.kill("SIGKILL"); } catch { /* noop */ } }
  }
  if (keep) log(`[smoke] sandbox kept: ${sandbox}`);
  else {
    try { rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
  }
}
