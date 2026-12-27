/**
 * env-setup.mjs — aiti-video-studio pre-launch environment (scene.setup).
 *
 * Three pieces, shared by record / dryrun / live and the standalone CLI:
 *   1. setup.launch[]  — VS Code launch.json-style services (npx / docker / node / command),
 *                        spawned before the browser, readiness-waited, cleaned up at run end.
 *   2. setup.verify[] / action verify — Playwright assertions (title/url/visible/hidden/
 *                        text/count/attribute/status); all failures are collected, not just the first.
 *   3. cleanup phase   — postComplete script (while services are still up) → stop processes
 *                        → delete junk files (cleanPaths / setup.clean).
 *
 * Cleanup policy (3 tiers): scene `setup.cleanup` / per-service `stop` / run param
 * `setupCleanup` (default|always|never). Services whose readiness probe already passed
 * before spawn are `reused` and never belong to cleanup.
 *
 * Variable syntax in setup fields: ${projectDir} ${workspaceFolder} (alias) ${runDir} ${env:NAME}.
 */
import net from "node:net";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { normalizeSharedRoot, resolveRunnerReadPath } from "./shared-path.mjs";
import { isWindowsShim, spawnBin } from "./spawn-bin.mjs";
import { fromVerifyAssert, isNativeCheck, runSingleCheck } from "./checks.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLEAN_DENYLIST = ["scene.json", "scripts", "assets", "blocks", "auth", ".git"];
const SERVICE_KINDS = { npx: "package", docker: "image", node: "program", command: "command" };

// ── variable interpolation (${projectDir} / ${workspaceFolder} / ${runDir} / ${env:NAME}) ──

export function interpolateSetupValue(value, vars) {
  const missing = [];
  const text = String(value ?? "").replace(/\$\{(projectDir|workspaceFolder|runDir|env:([A-Za-z_][A-Za-z0-9_]*))\}/g, (_m, name, envName) => {
    if (name === "projectDir") return String(vars.projectDir ?? "");
    if (name === "workspaceFolder") return String(vars.projectDir ?? ""); // launch.json alias
    if (name === "runDir") return String(vars.runDir ?? "");
    const v = vars.env?.[envName];
    if (v === undefined || v === "") { missing.push(`env:${envName}`); return ""; }
    return String(v);
  });
  return { text, missing };
}

export function interpolateSetupDeep(value, vars) {
  if (typeof value === "string") {
    const r = interpolateSetupValue(value, vars);
    if (r.missing.length) throw new Error(`setup variables missing: ${r.missing.join(", ")}`);
    return r.text;
  }
  if (Array.isArray(value)) return value.map((v) => interpolateSetupDeep(v, vars));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolateSetupDeep(v, vars);
    return out;
  }
  return value;
}

// ── command resolution ────────────────────────────────────────────────────────

export function serviceSlug(name) {
  const slug = String(name || "service").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return `aiti-vs-${slug || "service"}`;
}

/** Resolve one launch entry into (bin, args). No shell involved (execFile semantics). */
export function resolveService(entry, platform = process.platform) {
  const type = String(entry.type || "");
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  if (type === "npx") {
    if (!entry.package) throw new Error(`setup.launch "${entry.name}": package required`);
    const bin = platform === "win32" ? "npx.cmd" : "npx";
    return { bin, args: ["--yes", String(entry.package), ...args], kind: "process" };
  }
  if (type === "node") {
    if (!entry.program) throw new Error(`setup.launch "${entry.name}": program required`);
    return { bin: "node", args: [String(entry.program), ...args], kind: "process" };
  }
  if (type === "command") {
    if (!entry.command) throw new Error(`setup.launch "${entry.name}": command required`);
    return { bin: String(entry.command), args, kind: "process" };
  }
  if (type === "docker") {
    if (!entry.image) throw new Error(`setup.launch "${entry.name}": image required`);
    const slug = serviceSlug(entry.name);
    const ports = Array.isArray(entry.ports) ? entry.ports.flatMap((p) => ["-p", String(p)]) : [];
    const env = [];
    for (const [k, v] of Object.entries(entry.env || {})) env.push("-e", `${k}=${v}`);
    const volumes = [];
    for (const v of Array.isArray(entry.volumes) ? entry.volumes : []) {
      if (typeof v === "string") { volumes.push("-v", v); continue; }
      if (!v || typeof v !== "object" || !v.host || !v.container) continue;
      volumes.push("-v", `${v.host}:${v.container}${v.readOnly ? ":ro" : ""}`);
    }
    const labels = [];
    for (const [k, v] of Object.entries(entry.labels || {})) labels.push("--label", `${k}=${v}`);
    const network = entry.network ? ["--network", String(entry.network)] : [];
    const pull = entry.pull ? ["--pull", String(entry.pull)] : [];
    const init = entry.init === true ? ["--init"] : [];
    const imageArgs = Array.isArray(entry.imageArgs) ? entry.imageArgs.map(String) : [];
    return {
      bin: "docker",
      args: ["run", "-d", "--rm", "--name", slug, ...init, ...pull, ...network, ...ports, ...env, ...volumes, ...labels, ...args, String(entry.image), ...imageArgs],
      kind: "docker",
      slug,
    };
  }
  throw new Error(`setup.launch "${entry.name}": unknown type "${type}"`);
}

// ── readiness probes ─────────────────────────────────────────────────────────

export function probeTcp(port, timeoutMs = 800) {
  return new Promise((resolveProbe) => {
    const sock = net.connect({ host: "127.0.0.1", port: Number(port) });
    const done = (ok) => { try { sock.destroy(); } catch { /* already closed */ } resolveProbe(ok); };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

export async function probeHttp(url, expectedStatus, timeoutMs = 1500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    if (expectedStatus !== undefined && expectedStatus !== null) return res.status === Number(expectedStatus);
    return res.status < 599; // any HTTP response counts as ready
  } catch {
    return false;
  }
}

/** Bounded log: file on disk + ring buffer of recent lines (with stream tag) for errors/patterns. */
export function openLog(runDir, slug) {
  const dir = join(runDir, "setup");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${slug}.log`);
  const lines = [];
  let partial = "";
  const pushChunk = (chunk, stream) => {
    appendFileSync(file, chunk);
    for (const rawLine of (partial + chunk).split("\n").slice(0, -1)) {
      lines.push({ text: rawLine, stream });
      if (lines.length > 40) lines.shift();
    }
    partial = (partial + chunk).split("\n").pop() || "";
  };
  return {
    file,
    write: (chunk, stream = "stdout") => pushChunk(chunk, stream),
    tail: () => [...(partial ? [{ text: partial, stream: "stdout" }] : []), ...lines].slice(-12).map((l) => l.text),
    matchPattern: (pattern, stream) => {
      let re;
      try { re = new RegExp(pattern); } catch { return false; }
      const source = stream === "stdout" || stream === "stderr" ? lines.filter((l) => l.stream === stream) : lines;
      return source.some((l) => re.test(l.text));
    },
  };
}

/** Single-shot probe used for reuse detection before spawning. */
async function probeReadyOnce(ready) {
  if (!ready) return false;
  if (ready.port !== undefined) return probeTcp(ready.port, 1200);
  if (ready.url !== undefined) return probeHttp(ready.url, ready.status, 1500);
  return false; // pattern-based readiness cannot be probed before spawn
}

async function waitReady(ready, log, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready?.port !== undefined && (await probeTcp(ready.port, 500))) return true;
    if (ready?.url !== undefined && (await probeHttp(ready.url, ready.status, 1500))) return true;
    if (ready?.pattern !== undefined && log.matchPattern(ready.pattern, ready.stream)) return true;
    await sleep(250);
  }
  return false;
}

// ── setup phase ──────────────────────────────────────────────────────────────

function projectLabel(projectDir) {
  return createHash("sha1").update(resolve(String(projectDir || "."))).digest("hex").slice(0, 12);
}

function parseHostPort(mapping) {
  const noProto = String(mapping || "").split("/")[0];
  const parts = noProto.split(":");
  if (parts.length === 3) return parts[1];
  if (parts.length === 2) return parts[0];
  return "";
}

/** Remove stale containers left by an interrupted earlier run of this exact project/service. */
function cleanupStaleDocker(project, slug, log) {
  const ps = spawnSync("docker", ["ps", "-aq",
    "--filter", `label=aiti-video-studio.project=${project}`,
    "--filter", `label=aiti-video-studio.service=${slug}`,
  ], { encoding: "utf8", timeout: 8000 });
  if (ps.status !== 0) return;
  const ids = String(ps.stdout || "").split(/\s+/).filter(Boolean);
  for (const id of ids) {
    spawnSync("docker", ["rm", "-f", id], { stdio: "ignore", timeout: 10000 });
    try { log?.write(`cleaned stale container ${id}\n`); } catch { /* ignore */ }
  }
}

/**
 * Spawn every setup.launch entry, wait for readiness. Throws (after stopping the
 * services already started) when a service fails or is not ready in time.
 * Returns the handles object consumed by cleanupEnvironment().
 */
/** @param {any} setup @param {any} job @param {{ emit?: (ev: any) => void, mode?: string, setupCleanup?: string }} [opts] */
export async function runEnvironmentSetup(setup, job, { emit, mode, setupCleanup } = {}) {
  const entries = Array.isArray(setup?.launch) ? setup.launch : [];
  const vars = { projectDir: job.projectDir, runDir: job.runDir, env: process.env };
  const sharedRoot = normalizeSharedRoot(job.sharedRoot);
  const services = [];
  const policy = setupCleanup || setup?.cleanup || "default";
  if (!entries.length && !setup?.verify?.length && !setup?.postComplete) return { services, policy, vars };

  if (entries.length && emit) emit({ t: "setup-start-total", count: entries.length, policy });
  for (const rawEntry of entries) {
    const entry = interpolateSetupDeep(rawEntry, vars);
    const cwd = entry.cwd ? resolve(String(vars.projectDir || "."), entry.cwd) : (vars.projectDir ? String(vars.projectDir) : undefined);
    const timeoutMs = Math.max(1000, Math.min(120000, Number(entry.timeoutMs) || 30000));
    const name = String(entry.name);
    const slug = serviceSlug(name);
    const log = openLog(job.runDir, slug);
    // node programs may live in the read-only shared root (e.g. shared/site/serve.mjs)
    if (entry.type === "node" && entry.program && sharedRoot && !isAbsolute(String(entry.program))) {
      const base = cwd || String(vars.projectDir || ".");
      if (!existsSync(resolve(base, String(entry.program)))) {
        const hit = resolveRunnerReadPath(vars.projectDir, sharedRoot, entry.program);
        if (hit) entry.program = hit.abs;
      }
    }
    // envFile first, explicit env wins over it (VS Code semantics)
    const fileEnv = {};
    if (entry.envFile) {
      let envFileAbs = resolve(String(vars.projectDir || "."), String(entry.envFile));
      if (!existsSync(envFileAbs) && sharedRoot) {
        const hit = resolveRunnerReadPath(vars.projectDir, sharedRoot, entry.envFile);
        if (hit) envFileAbs = hit.abs;
      }
      if (!existsSync(envFileAbs)) {
        if (emit) emit({ t: "setup-error", name, error: `envFile not found: ${entry.envFile}` });
        await cleanupEnvironment({ services, policy, vars }, { emit, quiet: true });
        throw new Error(`setup service "${name}": envFile not found: ${entry.envFile}`);
      }
      Object.assign(fileEnv, parseEnvFile(envFileAbs, vars).vars);
    }
    const entryEnv = { ...fileEnv, ...(entry.env || {}) };
    // docker builds its -e flags from entry.env inside resolveService — feed the merged map
    entry.env = entryEnv;
    const readyDesc = entry.ready ? Object.entries(entry.ready).filter(([k]) => ["port", "url", "pattern", "status"].includes(k)).map(([k, v]) => `${k}=${v}`).join(" ") : "(none)";
    const record = { name, type: entry.type, slug, logFile: log.file, reused: false, readyMs: null, child: null, stop: entry.stop === "keep" ? "keep" : "auto", port: entry.ready?.port ?? null, url: entry.ready?.url ?? null, cwd: cwd || null, readyDesc, envFile: entry.envFile ? String(entry.envFile) : null };

    // reuse: readiness already satisfied → never spawn, never stop (not ours)
    if (await probeReadyOnce(entry.ready)) {
      record.reused = true;
      record.readyMs = 0;
      services.push(record);
      if (emit) emit({ t: "setup-ready", name, reused: true, readyMs: 0 });
      continue;
    }

    if (entry.type === "docker") {
      const project = projectLabel(vars.projectDir);
      // Merge default labels on the interpolated entry (not persisted to scene.json).
      entry.labels = {
        "aiti-video-studio.project": project,
        "aiti-video-studio.service": slug,
        ...(job.runId ? { "aiti-video-studio.run": String(job.runId) } : {}),
        ...(entry.labels || {}),
      };
      cleanupStaleDocker(project, slug, log);
      for (const mapping of Array.isArray(entry.ports) ? entry.ports : []) {
        const hp = parseHostPort(mapping);
        const n = Number(hp);
        if (!Number.isInteger(n) || n <= 0) continue;
        if (await probeTcp(n, 400)) {
          const msg = `port ${n} is already in use before starting "${name}" (stop the other process/container or change ports)`;
          if (emit) emit({ t: "setup-error", name, error: msg });
          await cleanupEnvironment({ services, policy, vars }, { emit, quiet: true });
          throw new Error(`setup service "${name}": ${msg}`);
        }
      }
    }

    let resolved;
    try { resolved = resolveService(entry); } catch (e) {
      if (emit) emit({ t: "setup-error", name, error: String(e?.message || e) });
      await cleanupEnvironment({ services, policy, vars }, { emit, quiet: true });
      throw e;
    }

    if (emit) emit({ t: "setup-start", name, type: entry.type, bin: resolved.bin });
    record.bin = resolved.bin;
    record.argsText = [resolved.bin, ...resolved.args].join(" ").slice(0, 300);
    const startedAt = Date.now();
    let child;
    try {
      // spawnBin wraps .cmd/.bat shims (npx on Windows) with cmd.exe; plain binaries spawn directly
      child = spawnBin(resolved.bin, resolved.args, {
        ...(resolved.kind === "docker" ? {} : { cwd }),
        env: { ...process.env, ...(sharedRoot ? { AITI_VIDEO_STUDIO_SHARED_ROOT: sharedRoot } : {}), ...entryEnv },
        stdio: ["ignore", "pipe", "pipe"],
        // POSIX: own process group so cleanup can kill the whole tree; Windows uses taskkill /T
        detached: process.platform !== "win32",
      });
    } catch (e) {
      const msg = `failed to start: ${String(e?.message || e)}`;
      if (emit) emit({ t: "setup-error", name, error: msg });
      await cleanupEnvironment({ services, policy, vars }, { emit, quiet: true });
      throw new Error(`setup service "${name}" ${msg}`);
    }
    record.child = child;
    record.pid = child.pid;
    if (resolved.kind === "docker") record.container = resolved.slug;
    child.stdout?.on("data", (d) => log.write(d.toString(), "stdout"));
    child.stderr?.on("data", (d) => log.write(d.toString(), "stderr"));

    if (entry.wait === true) {
      const code = await new Promise((resolveExit) => {
        let done = false;
        const finish = (c) => { if (done) return; done = true; clearTimeout(timer); resolveExit(c); };
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* gone */ }
          finish(-2);
        }, timeoutMs);
        child.once("exit", (exitCode, signal) => finish(exitCode === null ? (signal ? -3 : -1) : exitCode));
        child.once("error", () => finish(-1));
      });
      if (code !== 0) {
        const why = code === -2 ? `timed out after ${timeoutMs}ms` : code === -3 ? "terminated by signal" : `exited with code ${code}`;
        const msg = `setup prepare "${name}" ${why} (log: ${log.file})` + (log.tail().length ? `\nlast output:\n  ${log.tail().join("\n  ")}` : "");
        if (emit) emit({ t: "setup-error", name, error: msg });
        await cleanupEnvironment({ services, policy, vars }, { emit, quiet: true });
        throw new Error(msg);
      }
      record.oneShot = true;
      record.exitCode = 0;
      record.readyMs = Date.now() - startedAt;
      record.child = null;
      services.push(record);
      if (emit) emit({ t: "setup-ready", name, reused: false, readyMs: record.readyMs });
      continue;
    }

    const hasProbe = !!entry.ready && ["port", "url", "pattern"].some((k) => entry.ready[k] !== undefined);
    if (!hasProbe) {
      record.readyMs = Date.now() - startedAt;
      services.push(record);
      if (emit) emit({ t: "setup-ready", name, reused: false, readyMs: record.readyMs });
      continue;
    }

    if (resolved.kind === "docker") {
      // `docker run -d` returns as soon as the container is detached — client exit is expected;
      // only a non-zero client exit is a failure. Readiness is probed afterwards.
      const exitCode = await Promise.race([
        new Promise((r) => child.once("exit", (code) => r(code))),
        sleep(15000).then(() => -2),
      ]);
      if (exitCode !== 0 && exitCode !== -2) {
        const msg = `docker exited with code ${exitCode} (log: ${log.file})\nlast output:\n  ${log.tail().join("\n  ")}`;
        if (emit) emit({ t: "setup-error", name, error: msg });
        await cleanupEnvironment({ services, policy, vars }, { emit, quiet: true });
        throw new Error(`setup service "${name}" docker exited with code ${exitCode} (log: ${log.file})`);
      }
    }

    const ok = await (async () => {
      if (resolved.kind !== "docker") {
        // a process that exits before readiness is a failure
        const earlyExit = new Promise((fail) => child.once("exit", (code) => fail(code)));
        /** @type {any} */
        const r = await Promise.race([waitReady(entry.ready, log, timeoutMs).then((v) => ({ ok: v })), earlyExit.then((code) => ({ exit: code }))]);
        if (r && r.exit !== undefined) return { failed: `exited with code ${r.exit} before becoming ready` };
        return { ok: r.ok };
      }
      return { ok: await waitReady(entry.ready, log, timeoutMs) };
    })();
    if (ok.failed || !ok.ok) {
      const msg = ok.failed || `not ready within ${timeoutMs}ms (${Object.keys(entry.ready).filter((k) => ["port", "url", "pattern"].includes(k)).join("/")})`;
      const tail = log.tail().length ? `\nlast output:\n  ${log.tail().join("\n  ")}` : "";
      if (emit) emit({ t: "setup-error", name, error: msg });
      await cleanupEnvironment({ services, policy, vars }, { emit, quiet: true });
      throw new Error(`setup service "${name}" ${msg} (log: ${log.file})${tail}`);
    }
    record.readyMs = Date.now() - startedAt;
    services.push(record);
    if (emit) emit({ t: "setup-ready", name, reused: false, readyMs: record.readyMs });
  }
  return { services, policy, vars, setup };
}

// ── envFile (KEY=VALUE; # comments; values support ${env:NAME}) ───────────────

/** Parse a dotenv-style file. Returns { vars, warnings }; missing file throws. */
export function parseEnvFile(absPath, vars = { projectDir: "", runDir: "", env: process.env }) {
  const text = readFileSync(absPath, "utf8");
  const out = {};
  const warnings = [];
  for (const [i, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) { warnings.push(`line ${i + 1}: not KEY=VALUE, skipped`); continue; }
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) { warnings.push(`line ${i + 1}: invalid key ${JSON.stringify(key)}, skipped`); continue; }
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    const r = interpolateSetupValue(value, { ...vars, env: { ...process.env, ...(vars.env || {}) } });
    if (r.missing.length) warnings.push(`line ${i + 1}: unresolved variables (${r.missing.join(", ")}), value kept empty`);
    out[key] = r.text;
  }
  return { vars: out, warnings };
}

// ── cleanup phase (postComplete script → stop processes → delete files) ─────

function realpathSafe(p) {
  try { return realpathSync(p); } catch { return p; }
}

/** realpath containment check: nearest existing ancestor must live inside projectDir or runDir. */
function containmentCheck(candidate, roots) {
  let cur = candidate;
  const suffix = [];
  while (true) {
    if (existsSync(cur)) break;
    const parent = resolve(cur, "..");
    if (parent === cur) return { ok: false, reason: "path has no existing ancestor" };
    suffix.unshift(relative(parent, cur));
    cur = parent;
  }
  const realCur = realpathSync(cur);
  if (lstatSync(cur).isSymbolicLink()) return { ok: false, reason: "path resolves through a symlink" };
  for (const root of roots) {
    if (!root) continue;
    const realRoot = realpathSafe(root);
    if (realCur === realRoot || realCur.startsWith(realRoot + sep)) {
      const realPath = [realCur, ...suffix.filter(Boolean)].join(sep);
      return { ok: true, realPath, realRoot };
    }
  }
  return { ok: false, reason: "path must stay inside ${projectDir} or ${runDir}" };
}

/**
 * Resolve + safety-check one clean path. Returns { ok, path } or { ok: false, reason }.
 * Guards: containment (projectDir/runDir, realpath), structural denylist, root protection.
 */
export function resolveCleanPath(raw, vars) {
  const rawStr = String(raw ?? "");
  if (!rawStr.trim()) return { ok: false, reason: "empty path" };
  // safety checks run on the RAW string; interpolation may legitimately produce absolute paths
  if (rawStr.startsWith("/") || rawStr.startsWith("\\") || /^[A-Za-z]:/.test(rawStr)) return { ok: false, reason: "absolute path not allowed (prefix ${projectDir} or ${runDir})" };
  if (rawStr.split(/[\\/]/).some((p) => p === "..")) return { ok: false, reason: '".." segments are not allowed' };
  const { text, missing } = interpolateSetupValue(rawStr, vars);
  if (missing.length) return { ok: false, reason: `unresolved variables: ${missing.join(", ")}` };
  if (!text.trim()) return { ok: false, reason: "path resolves to empty" };
  const candidate = resolve(String(vars.projectDir || "."), text);
  const chk = containmentCheck(candidate, [vars.projectDir, vars.runDir]);
  if (!chk.ok) return chk;
  const realProject = realpathSafe(String(vars.projectDir || ""));
  const rel = relative(realProject, chk.realPath);
  const first = rel.split(sep)[0]?.toLowerCase();
  if (rel && CLEAN_DENYLIST.includes(first)) return { ok: false, reason: `"${first}" is project-structural and cannot be cleaned` };
  if (!rel || rel === "") return { ok: false, reason: "cannot clean the project root" };
  if (vars.runDir && realpathSafe(String(vars.runDir)) === chk.realPath) return { ok: false, reason: "cannot clean the run directory root" };
  return { ok: true, path: chk.realPath };
}

function rmCleanPath(p) {
  rmSync(p, { recursive: true, force: true });
}

function shouldStopService(svc, policy) {
  if (svc.oneShot || svc.reused) return false;
  if (policy === "never") return false;
  if (policy === "always") return true;
  return svc.stop !== "keep"; // default tier: per-service stop field
}

async function runCommand(bin, args, timeoutMs = 10000) {
  return new Promise((resolveRun) => {
    let settled = false;
    const done = (code) => { if (!settled) { settled = true; resolveRun(code); } };
    let child;
    try { child = spawnBin(bin, args, { stdio: "ignore", shell: false }); } catch (e) { return done(-1); }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } done(-1); }, timeoutMs);
    child.once("exit", (code) => { clearTimeout(timer); done(code ?? -1); });
    child.once("error", () => { clearTimeout(timer); done(-1); });
  });
}

async function stopPidTree(pid) {
  pid = Number(pid);
  if (!pid || pid === process.pid || pid <= 1) return false; // refuse to kill ourselves/init
  if (process.platform === "win32") {
    return (await runCommand("taskkill", ["/T", "/F", "/PID", String(pid)], 8000)) === 0;
  }
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { return true; } }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try { process.kill(-pid, 0); } catch { return true; }
    await sleep(100);
  }
  try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  return true;
}

async function stopProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return true;
  return stopPidTree(child.pid);
}

/**
 * Stop services left running by a previous run (CLI `setup-stop`; kept via stop:"keep"
 * or cleanup policy "never"). `setupLog` is a parsed <runDir>/setup/setup-log.json.
 * Services already listed in setupLog.stopped are skipped.
 */
/** @param {any} setupLog @param {{ emit?: (ev: any) => void }} [opts] */
export async function stopLeftoverServices(setupLog, { emit } = {}) {
  const alreadyStopped = new Set(Array.isArray(setupLog?.stopped) ? setupLog.stopped.map(String) : []);
  const services = Array.isArray(setupLog?.services) ? setupLog.services : [];
  const result = { stopped: [], failed: [], skipped: 0 };
  for (const svc of services) {
    if (!svc || svc.oneShot || alreadyStopped.has(String(svc.name))) { result.skipped++; continue; }
    let ok = true;
    try {
      if (svc.container) ok = (await runCommand("docker", ["rm", "-f", String(svc.container)], 15000)) === 0;
      else if (svc.pid) ok = await stopPidTree(svc.pid);
      else ok = false;
    } catch { ok = false; }
    if (ok) { result.stopped.push(String(svc.name)); if (emit) emit({ t: "setup-stop", name: String(svc.name), manual: true }); }
    else { result.failed.push(String(svc.name)); if (emit) emit({ t: "setup-stop-failed", name: String(svc.name), container: svc.container || null }); }
  }
  return result;
}

/**
 * Cleanup phase. Order: postComplete script (services still up) → stop processes →
 * delete files. Failures warn but never fail the run.
 */
/** @param {any} handles @param {{ emit?: (ev: any) => void, quiet?: boolean }} [opts] */
export async function cleanupEnvironment(handles, { emit, quiet } = {}) {
  if (!handles) return null;
  const { services, policy, vars, setup } = handles;
  const summary = { policy, stopped: [], kept: [], cleaned: [], keptPaths: [], errors: [] };

  // ① postComplete script — runs while services are still up (graceful shutdown hooks).
  const pc = setup?.postComplete;
  if (pc && handles.runPostComplete) {
    try {
      const cleanPath = async (raw) => {
        const r = resolveCleanPath(raw, vars);
        if (!r.ok) {
          summary.errors.push(`cleanPath(${raw}): ${r.reason}`);
          if (emit) emit({ t: "setup-clean-skipped", path: String(raw), reason: r.reason });
          return false;
        }
        rmCleanPath(r.path);
        summary.cleaned.push(r.path);
        return true;
      };
      await handles.runPostComplete({
        services: services.map(({ child, ...rest }) => ({ ...rest, pid: child?.pid ?? null })),
        policy, projectDir: vars.projectDir, runDir: vars.runDir,
        args: pc.args || {},
        log: (msg) => { if (emit) emit({ t: "setup-script-log", msg: String(msg) }); },
        cleanPath,
      });
    } catch (e) {
      summary.errors.push(`postComplete: ${String(e?.message || e)}`);
      if (emit) emit({ t: "setup-script-error", error: String(e?.message || e) });
    }
  }

  // ② stop processes
  for (const svc of services) {
    if (svc.oneShot) continue;
    if (!shouldStopService(svc, policy)) { summary.kept.push(svc.name); if (emit && !quiet) emit({ t: "setup-kept", name: svc.name, type: svc.type, reused: svc.reused, container: svc.container || null }); continue; }
    let ok = true;
    try {
      if (svc.container) ok = (await runCommand("docker", ["rm", "-f", svc.container], 15000)) === 0;
      else ok = await stopProcessTree(svc.child);
    } catch { ok = false; }
    if (ok) { summary.stopped.push(svc.name); if (emit && !quiet) emit({ t: "setup-stop", name: svc.name }); }
    else { summary.errors.push(`stop ${svc.name}: failed`); if (emit && !quiet) emit({ t: "setup-stop-failed", name: svc.name, container: svc.container || null }); }
  }

  // ③ delete files: stopped services' cleanPaths + scene-level setup.clean.
  // Under policy=never nothing is deleted — targets are reported as leftover files instead.
  const cleanTargets = [];
  for (const rawEntry of Array.isArray(setup?.launch) ? setup.launch : []) {
    const svc = services.find((s) => s.name === String(rawEntry.name));
    if (svc && !shouldStopService(svc, policy)) continue; // kept service keeps its files
    for (const p of Array.isArray(rawEntry.cleanPaths) ? rawEntry.cleanPaths : []) cleanTargets.push(p);
  }
  for (const p of Array.isArray(setup?.clean) ? setup.clean : []) cleanTargets.push(p);
  for (const raw of cleanTargets) {
    if (policy === "never") { summary.keptPaths.push(String(raw)); continue; }
    const r = resolveCleanPath(raw, vars);
    if (!r.ok) { summary.errors.push(`clean ${raw}: ${r.reason}`); if (emit && !quiet) emit({ t: "setup-clean-skipped", path: String(raw), reason: r.reason }); continue; }
    try { rmCleanPath(r.path); summary.cleaned.push(r.path); if (emit && !quiet) emit({ t: "setup-clean", path: r.path }); }
    catch (e) { summary.errors.push(`clean ${raw}: ${String(e?.message || e)}`); }
  }

  try {
    mkdirSync(join(handles.vars.runDir, "setup"), { recursive: true });
    writeFileSync(join(handles.vars.runDir, "setup", "setup-log.json"), JSON.stringify({ ...summary, services: services.map(({ child, ...rest }) => ({ ...rest, pid: child?.pid ?? null })), finishedAt: Date.now() }, null, 2));
  } catch { /* best effort */ }
  return summary;
}

// ── Playwright verification (setup.verify entries + verify step action) ──────

const clampTimeout = (v, dflt) => Math.max(1000, Math.min(120000, Number(v) || dflt));

/**
 * One verify assert through the shared check engine (runner/checks.mjs).
 * The outer loop keeps the legacy per-assert timeout semantics; the engine owns
 * the actual assertion semantics (visible/hidden → selector state, text source,
 * exact vs contains, status → node-side fetch, …).
 */
async function evalAssert(page, a, timeoutMs, baseUrl) {
  void baseUrl; // status asserts resolve relative URLs against page.url() after the optional goto
  const ctx = { surface: "browser", page, target: page, vars: {}, step: {}, phase: "verify", index: 0 };
  const item = fromVerifyAssert(a);
  const deadline = Date.now() + timeoutMs;
  /** @type {{ ok: boolean, reason?: string | null, actual?: string }} */
  let last = { ok: false, reason: null };
  for (;;) {
    try { last = await runSingleCheck(ctx, { ...item, timeoutMs: Math.max(500, Math.min(1000, timeoutMs)) }); }
    catch (e) { last = { ok: false, reason: String(e?.message || e).slice(0, 200) }; }
    if (last.ok) return { ok: true };
    if (Date.now() >= deadline) return { ok: false, actual: last.reason || "assertion failed" };
    await sleep(250);
  }
}

/**
 * Evaluate one verify entry: optional goto + all asserts (failures collected, not first-fail).
 * `page` may be null for status-only entries (node-side fetch, no DOM): the desktop preflight
 * skips the throwaway browser when every assert is a `status` check.
 * Returns { failures: [{ index, kind, error }] }.
 */
/** @param {any} page @param {any} entry @param {{ interpolate?: (s: string) => string, projectDir?: string, sharedRoot?: string, mode?: string }} [opts] */
export async function evalVerifyEntry(page, entry, { interpolate, projectDir, sharedRoot, mode } = {}) {
  const failures = [];
  const timeoutMs = clampTimeout(entry.timeoutMs, 10000);
  const asserts = Array.isArray(entry.asserts) ? entry.asserts : [];
  const needsPage = !!entry.url || asserts.some((a) => String(a?.kind || "") !== "status");
  if (needsPage && !page) throw new Error("verify entry needs a page (only status asserts can run without one)");
  let baseUrl = null;
  if (entry.url) {
    const url = interpolate ? interpolate(entry.url) : entry.url;
    if (!/^https?:\/\//i.test(url)) throw new Error(`verify url must be absolute http(s): ${url}`);
    await page.goto(url, { waitUntil: entry.waitUntil || "load", timeout: Math.min(timeoutMs, 30000) });
    baseUrl = url;
  } else if (page) {
    // no entry url: resolve relative status urls against the page the step/browser is on
    const current = page.url();
    if (/^https?:\/\//i.test(current)) baseUrl = current;
  }
  for (let i = 0; i < asserts.length; i++) {
    const a = asserts[i] || {};
    if (isNativeCheck(a)) {
      // Native CheckItem: full shared engine (idle/script/fn/…), retried until the entry budget.
      const ctx = { surface: "browser", page, target: page, vars: {}, step: {}, phase: "verify", index: i, projectDir, sharedRoot, mode };
      const budget = Math.min(timeoutMs, 15000);
      const deadline = Date.now() + budget;
      /** @type {{ ok: boolean, reason?: string | null, actual?: string }} */
      let r = { ok: false, reason: "not evaluated" };
      for (;;) {
        try { r = await runSingleCheck(ctx, { ...a, timeoutMs: Math.max(500, Math.min(1000, budget)) }); }
        catch (e) { r = { ok: false, reason: String(e?.message || e).slice(0, 200) }; }
        if (r.ok || Date.now() >= deadline) break;
        await sleep(250);
      }
      const onFail = String(a?.onFail || "abort");
      if (!r.ok && onFail !== "mark") failures.push({ index: i, kind: String(a.kind), selector: a.selector ? String(a.selector) : undefined, error: r.reason || "assertion failed" });
      continue;
    }
    const r = await evalAssert(page, a, a.kind === "status" ? Math.min(timeoutMs, 8000) : timeoutMs, baseUrl);
    if (!r.ok) failures.push({ index: i, kind: String(a.kind), selector: a.selector || undefined, error: r.actual || "assertion failed" });
  }
  return { failures };
}

export function formatVerifyFailures(failures, label = "verify") {
  return `${label}: ${failures.length} assertion(s) failed — ${failures.map((f) => `#${f.index + 1} ${f.kind}${f.selector ? ` ${f.selector}` : ""}: ${f.error}`).join("; ")}`;
}

/**
 * Pre-flight verify pass (setup.verify[]): runs with the given page before recording.
 * Throws with every failure listed when any entry fails. `page` may be null when every
 * entry is status-only (desktop surface without a verification browser).
 */
/** @param {any} page @param {any} entries @param {{ emit?: (ev: any) => void, interpolate?: (s: string) => string, projectDir?: string, sharedRoot?: string, mode?: string }} [opts] */
export async function runVerifyPass(page, entries, { emit, interpolate, projectDir, sharedRoot, mode } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    const label = `setup.verify${entry?.name ? ` "${entry.name}"` : ""}`;
    const { failures } = await evalVerifyEntry(page, entry, { interpolate, projectDir, sharedRoot, mode });
    if (failures.length) {
      const msg = formatVerifyFailures(failures, label);
      if (emit) emit({ t: "setup-verify-error", name: entry?.name || null, failures, error: msg });
      throw new Error(msg);
    }
    if (emit) emit({ t: "setup-verify-ok", name: entry?.name || null });
  }
}
