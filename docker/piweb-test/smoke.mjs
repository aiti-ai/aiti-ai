#!/usr/bin/env node
/**
 * piweb-test smoke — cold-install / release-archive verification inside a container.
 *
 * This is the container-side twin of a host cold-install smoke run: same
 * seven-step shape (install → boot → first-boot reconcile → reload → panel
 * sweep → real pi-subprocess probe → isolated-directory audit), but it also
 * understands release archives and runs in a throwaway environment that cannot
 * be polluted by the host.
 *
 * Usage (inside the container; the entrypoint wires these up):
 *   smoke.mjs archive /releases/aiti-web-vX-universal.tar.xz [--port N] [--lenient] [--keep]
 *   smoke.mjs npm     next [--registry https://registry.npmjs.org] [--port N] [--keep]
 *   smoke.mjs --serve archive /releases/file.tar.xz [--port N]
 *
 * Mounts:
 *   /aiti      aiti-ai checkout — e2e scripts; when absent or playwright-version
 *              mismatched, the copies baked into /opt/piweb-test/e2e are used
 *   /work      scratch space; each run gets /work/run-<id> and removes it unless --keep
 *   /home/node/.npmrc  mounted npmrc is mirrored into the sandbox HOME (custom registry)
 *
 * Exit: 0 green / 1 sweep or probe failed / 2 environment or usage error.
 * (One-shot harness waits — not product polling.)
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// ---------------------------------------------------------------- argv ----
const argv = process.argv.slice(2);
const VALUED = new Set(["--port", "--registry", "--aiti-root", "--work-dir", "--reconcile-timeout", "--timeout"]);
const hasFlag = (f) => argv.includes(f);
const getOpt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (VALUED.has(a)) { i += 1; continue; }
  if (a.startsWith("--")) continue;
  positional.push(a);
}

const serve = hasFlag("--serve");
const mode = positional[0] || "";
const spec = positional[1] || "";
const lenient = hasFlag("--lenient");
const keep = hasFlag("--keep");
const port = Number(getOpt("--port", process.env.PORT || 30142));
const aitiRoot = getOpt("--aiti-root", process.env.AITI_ROOT || "/aiti");
const workRoot = getOpt("--work-dir", process.env.WORK_DIR || "/work");
const reconcileTimeoutS = Number(getOpt("--reconcile-timeout", 480));
const readyTimeoutS = Number(getOpt("--timeout", 180));
const externalRegistry = getOpt("--registry", process.env.NPM_CONFIG_REGISTRY || "");

const log = (s) => process.stdout.write(s + "\n");
const die = (s, code = 2) => { process.stderr.write(`[piweb-test] ${s}\n`); process.exit(code); };

if (!["archive", "npm"].includes(mode) || !spec) {
  die("usage: smoke.mjs [--serve] <archive|npm> <spec> [--port N] [--registry URL] [--lenient] [--keep]");
}

// ---------------------------------------------------------------- paths ----
const runId = `${Date.now().toString(36)}-${process.pid}`;
const runDir = join(workRoot, `run-${runId}`);
const homeDir = join(runDir, "home");
const serverLog = join(runDir, "server.log");
const manifestPath = join(runDir, "run.json");
mkdirSync(homeDir, { recursive: true });

const base = `http://127.0.0.1:${port}`;
const t0 = Date.now();
const mins = () => `${Math.round((Date.now() - t0) / 6000) / 10}m`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

writeFileSync(manifestPath, JSON.stringify({ mode, spec, port, aitiRoot, startedAt: new Date().toISOString() }, null, 2));

/** Mounted ~/.npmrc → sandbox HOME (an isolated HOME would otherwise lose private-registry auth). */
function mirrorNpmrc() {
  const candidates = [join(homedir(), ".npmrc"), join(process.env.HOME || "", ".npmrc")];
  for (const src of candidates) {
    if (!src || !existsSync(src)) continue;
    try {
      const dst = join(homeDir, ".npmrc");
      if (src === dst) return true;
      writeFileSync(dst, readFileSync(src), { mode: 0o600 });
      log(`  npmrc mirrored from ${src}`);
      return true;
    } catch { /* try the next candidate */ }
  }
  return false;
}

function pkgVersion(p) {
  try { return JSON.parse(readFileSync(p, "utf8")).version; } catch { return null; }
}

// ------------------------------------------------------------ artifact ----
function extractArchive(file, dest) {
  mkdirSync(dest, { recursive: true });
  let r;
  if (/\.(tar\.xz|txz)$/.test(file)) r = spawnSync("tar", ["-xJf", file, "-C", dest], { stdio: "inherit" });
  else if (/\.(tar\.gz|tgz)$/.test(file)) r = spawnSync("tar", ["-xzf", file, "-C", dest], { stdio: "inherit" });
  else if (/\.tar$/.test(file)) r = spawnSync("tar", ["-xf", file, "-C", dest], { stdio: "inherit" });
  else if (/\.zip$/.test(file)) r = spawnSync("unzip", ["-q", file, "-d", dest], { stdio: "inherit" });
  else die(`unsupported archive type: ${file} (expected .tar.xz/.tar.gz/.tgz/.tar/.zip)`);
  if (r.status !== 0) die(`extract failed (${r.status}): ${file}`);
}

function looksLikeApp(dir) {
  return existsSync(join(dir, "package.json")) && existsSync(join(dir, "bin", "pi-web.js"));
}

/** Archive roots carry a single aiti-web/ dir; tolerate a bare app dir too. */
function findAppDir(root) {
  if (looksLikeApp(root)) return root;
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const cand = join(root, e.name);
    if (looksLikeApp(cand)) return cand;
  }
  die(`no pi-web app (package.json + bin/pi-web.js) found under ${root}`);
}

function installArtifact() {
  if (mode === "archive") {
    const file = spec;
    if (!existsSync(file)) die(`archive not found: ${file} (mount it, e.g. -v $PWD/releases:/releases:ro)`);
    log(`[1/7] extract ${file} …`);
    const dest = join(runDir, "artifact");
    extractArchive(file, dest);
    const appDir = findAppDir(dest);
    const ver = pkgVersion(join(appDir, "package.json")) || "unknown";
    log(`  app ${appDir} (pi-web ${ver}, ${mins()})`);
    return appDir;
  }

  log(`[1/7] npm install ${spec}${externalRegistry ? ` (registry ${externalRegistry})` : ""} …`);
  const appDir = join(runDir, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "piweb-test-app", private: true }, null, 2));
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
  if (externalRegistry) env.NPM_CONFIG_REGISTRY = externalRegistry;
  const installSpec = spec.endsWith(".tgz") ? spec : `@aiti-ai/pi-web@${spec}`;
  const r = spawnSync("npm", ["install", installSpec, "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: appDir, env, stdio: "inherit",
  });
  if (r.status !== 0) die(`npm install failed (${r.status})`, 2);
  const installed = join(appDir, "node_modules", "@aiti-ai", "pi-web");
  if (!looksLikeApp(installed)) die(`installed package is missing bin/pi-web.js: ${installed}`);
  const ver = pkgVersion(join(installed, "package.json")) || "unknown";
  log(`  installed pi-web ${ver} (${mins()})`);
  return installed;
}

// -------------------------------------------------------------- server ----
function startServer(appDir, inherit) {
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PI_WEB_NO_OPEN: "1",
    PI_WEB_SKIP_VERSION_CHECK: "1",
    PATH: `${join(appDir, "node_modules", ".bin")}:${process.env.PATH || ""}`,
    // PI_CODING_AGENT_DIR is deliberately left unset: the agent-start probe
    // exists to cover the unset-fallback path (see e2e-cold-pi-agent-start.mjs).
  };
  const args = [join(appDir, "bin", "pi-web.js"), "start", "-p", String(port), "-H", "127.0.0.1"];
  if (inherit) {
    return spawn(process.execPath, args, { cwd: appDir, env, stdio: ["ignore", "inherit", "inherit"] });
  }
  const fd = openSync(serverLog, "a");
  return spawn(process.execPath, args, { cwd: appDir, env, stdio: ["ignore", fd, fd] });
}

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

function logTail(n = 15) {
  try { log(readFileSync(serverLog, "utf8").split("\n").slice(-n).join("\n")); } catch { /* no log yet */ }
}

/** First-boot bundled-dependency reconcile is fire-and-forget — watch the log. */
async function waitReconcile(timeoutS) {
  const deadline = Date.now() + timeoutS * 1000;
  while (Date.now() < deadline) {
    let tail = "";
    try { tail = readFileSync(serverLog, "utf8").slice(-8000); } catch { /* not written yet */ }
    if (tail.includes("bundled 扩展依赖已 reconcile") || tail.includes("bundled extension deps reconciled")) return "ok";
    if (tail.includes("reconcile 失败") || tail.includes("reconcile failed")) return "failed";
    await sleep(5000);
  }
  return "timeout";
}

// ----------------------------------------------------------------- e2e ----
/** Prefer a mounted checkout only when its playwright matches the image's (browser revision). */
function chooseE2E(name) {
  const mounted = join(aitiRoot, "scripts", name);
  const builtin = join("/opt/piweb-test/e2e", name);
  const imagePw = pkgVersion("/opt/piweb-test/node_modules/playwright/package.json");
  const hostPw = pkgVersion(join(aitiRoot, "node_modules", "playwright", "package.json"));
  const mountedOk = existsSync(mounted);
  const builtinOk = existsSync(builtin);
  if (mountedOk && builtinOk && imagePw && hostPw && imagePw !== hostPw) {
    log(`  ⚠ mounted playwright ${hostPw} ≠ image ${imagePw} — using the image's e2e copies`);
    return { script: builtin, cwd: "/opt/piweb-test" };
  }
  if (mountedOk) return { script: mounted, cwd: aitiRoot };
  if (builtinOk) return { script: builtin, cwd: "/opt/piweb-test" };
  return null;
}

function runE2E(name, label) {
  const picked = chooseE2E(name);
  if (!picked) { log(`  ⚠ ${label}: script not found (mount aiti-ai at ${aitiRoot}) — skipped`); return 0; }
  const args = [picked.script, "--base", base];
  if (lenient) args.push("--lenient");
  log(`  ${label}: ${picked.script}`);
  const r = spawnSync(process.execPath, args, { stdio: "inherit", cwd: picked.cwd, env: process.env });
  return r.status ?? 2;
}

/**
 * Directory-variable audit of the installed artifact: starts a second instance with a
 * throwaway HOME and a throwaway PI_* root, then asserts that nothing was written into
 * the HOME. Catches a code path that ignores the directory variables — invisible in a
 * normal smoke because the sandbox HOME happens to be where the instance is supposed to
 * write anyway. Needs the audit script from the checkout (an installed artifact has no
 * scripts/), so it is skipped rather than failed when only the artifact is mounted.
 */
function runIsolationAudit(appDir) {
  const script = [join(aitiRoot, "scripts", "audit-isolated-dirs.mjs"), join("/opt/piweb-test/e2e", "audit-isolated-dirs.mjs")]
    .find((p) => existsSync(p));
  if (!script) { log("  ⚠ audit script not found (mount the aiti-ai checkout at " + aitiRoot + ") — skipped"); return 0; }
  log(`  ${script} --app ${appDir}`);
  const r = spawnSync(process.execPath, [script, "--app", appDir], { stdio: "inherit", cwd: dirname(script), env: process.env });
  return r.status ?? 2;
}

// --------------------------------------------------------------- main ----
let server = null;
let exitCode = 2;

function killServer() {
  if (!server || server.killed) return;
  try { server.kill("SIGTERM"); } catch { /* already gone */ }
}

process.on("SIGINT", () => { killServer(); process.exit(130); });
process.on("SIGTERM", () => { killServer(); process.exit(143); });

try {
  log(`[piweb-test] ${mode} · port ${port} · work ${runDir}`);
  mirrorNpmrc();
  const appDir = installArtifact();

  if (serve) {
    log(`[serve] booting pi-web on 0.0.0.0:${port} (Ctrl-C to stop) …`);
    // Serve mode listens on all interfaces so `-p` mappings work.
    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      PI_WEB_NO_OPEN: "1",
      PI_WEB_SKIP_VERSION_CHECK: "1",
      PATH: `${join(appDir, "node_modules", ".bin")}:${process.env.PATH || ""}`,
    };
    server = spawn(process.execPath, [join(appDir, "bin", "pi-web.js"), "start", "-p", String(port), "-H", "0.0.0.0"], {
      cwd: appDir, env, stdio: "inherit",
    });
    server.on("exit", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
    await new Promise(() => {});
  }

  log(`[2/7] boot pi-web start -p ${port} …`);
  server = startServer(appDir, false);
  const up = await waitHttp(`${base}/api/home`, readyTimeoutS, "server ready");
  if (!up) { logTail(); throw new Error("server did not come up"); }
  log(`  ready at ${base} (${mins()})`);

  log(`[3/7] first-boot reconcile (timeout ${reconcileTimeoutS}s) …`);
  const reconcile = await waitReconcile(reconcileTimeoutS);
  if (reconcile === "ok") log(`  reconciled (${mins()})`);
  else if (reconcile === "failed") log("  ⚠ reconcile FAILED — continuing against the degraded tier");
  else log("  ⚠ reconcile wait timed out — continuing");

  if (reconcile === "ok") {
    const rl = await fetch(`${base}/api/extensions/reload`, { method: "POST" })
      .then((r) => r.status).catch(() => 0);
    log(`[4/7] extensions reload: HTTP ${rl} (${mins()})`);
    await sleep(3000);
  } else {
    log("[4/7] skipped reload (no reconcile)");
  }

  log("[5/7] extension panel sweep …");
  const panels = runE2E("e2e-cold-ext-panels.mjs", "panel sweep");

  log("[6/7] pi subprocess agent start probe …");
  const piAgent = runE2E("e2e-cold-pi-agent-start.mjs", "pi agent probe");

  log("[7/7] isolated-directory audit (a second instance, throwaway HOME and root) …");
  const isolation = runIsolationAudit(appDir);

  exitCode = panels === 0 && piAgent === 0 && isolation === 0 ? 0 : 1;
  log(
    `\n[piweb-test] result: ${exitCode === 0 ? "GREEN" : "FAIL"} (${mins()} total)` +
      ` · panels=${panels} pi-agent=${piAgent} isolation=${isolation}`,
  );
} catch (e) {
  process.stderr.write(`[piweb-test] environment error: ${e?.message ?? e}\n`);
  exitCode = 2;
} finally {
  killServer();
  await sleep(1500);
  if (!keep) {
    try { rmSync(runDir, { recursive: true, force: true }); } catch { /* busy files, leave it */ }
  } else {
    log(`[piweb-test] run dir kept: ${runDir}`);
  }
  process.exit(exitCode);
}
