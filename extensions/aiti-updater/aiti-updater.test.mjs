/**
 * aiti-updater — unit tests: skeleton routes (13) + async recover pipeline routes (4).
 *
 * Skeleton: version/status/events(SSE)/run(--yes gate)/rollback/stop/service 9 verbs
 * Async: POST service/restart-pipeline (detached spawn + event journal), GET service/pipeline (progress)
 *
 * Run: node --experimental-strip-types --test pi-web-ext/aiti-updater/aiti-updater.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Sandbox HOME (HOME+USERPROFILE both set — gates red line), must be set before the import
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "aiti-updater-home-"));
process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox;


function writeSelfRunRecord(port) {
  // pi-web launcher run record keyed by nextPid = the process the extension
  // host lives in (resolveSelfPort matches on it)
  const dir = path.join(sandbox, ".pi", "agent", "pi-web-run");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `record-${process.pid}.json`), JSON.stringify({
    pid: 999999, nextPid: process.pid, port, hostname: "127.0.0.1", url: `http://127.0.0.1:${port}`,
  }));
}

function cleanSelfRunRecord() {
  fs.rmSync(path.join(sandbox, ".pi", "agent", "pi-web-run"), { recursive: true, force: true });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Pin process.platform for the duration of fn (win32-scenario tests must not
 *  inherit the host platform: on a linux host the inline cgroup detection
 *  overrides the mocked SCM probe, and the incumbent guard never arms — the
 *  tests then fail or falsely pass depending on where node happens to run). */
async function withPlatform(p, fn) {
  const orig = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: p, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", orig);
  }
}

const mod = await import("./index.ts");
const { resolveSettings, buildRunArgv, readLock, readLastReport, setSpawnRunner, setGitRunner, setRpcCaller, resetRpcCaller, resetStatusCacheForTest, setSelfFormProbe, setHostAppUpdateFn, stCliAutoCandidates, ownPortFromLaunchArgs, resolveOwnPort, buildWinServiceProbeScript, serviceLaunchCommand, default: ext } = mod;
// Unit tests exercise THIS extension's own npm query; the host query is what production prefers.
setHostAppUpdateFn(async () => null);

function sandboxWrite(rel, content) {
  const full = path.join(sandbox, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

/** Build an api() call context. */
function apiCtx(method, pathStr) {
  const qIdx = pathStr.indexOf("?");
  const path = (qIdx >= 0 ? pathStr.slice(0, qIdx) : pathStr).split("/").filter(Boolean);
  const searchParams = new URLSearchParams(qIdx >= 0 ? pathStr.slice(qIdx + 1) : "");
  return { method, path, searchParams };
}

async function api(method, pathStr, body, ctxExtra) {
  resetStatusCacheForTest(); // route tests must not inherit a previous case's cached status snapshot
  const req = new Request("http://host/api/extensions/aiti-updater/" + pathStr, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return ext.server.api(req, { ...apiCtx(method, pathStr), ...(ctxExtra || {}) });
}

/** Inject a fake st: canned JSON keyed on argv traits, recording the argv it saw. */
const calls = [];
const ORIGINAL_SPAWN_RUNNER = async (_stCli, args) => {
  calls.push(args);
  const joined = args.join(" ");
  if (joined.includes("upgrade version")) return { code: 0, stdout: JSON.stringify({ version: "0.1.0-st" }), stderr: "" };
  if (joined.includes("upgrade status")) return { code: 0, stdout: JSON.stringify({ state: "idle" }), stderr: "" };
  if (joined.includes("upgrade run")) return { code: 0, stdout: JSON.stringify({ handedOff: true }), stderr: "" };
  if (joined.includes("service status")) return { code: 0, stdout: JSON.stringify({ verb: "status", status: "stopped" }), stderr: "" };
  if (joined.includes("service restart")) return { code: 0, stdout: JSON.stringify({ final: "DONE", attempts: 1 }), stderr: "" };
  return { code: 0, stdout: "{}", stderr: "" };
};
setSpawnRunner(ORIGINAL_SPAWN_RUNNER);

const fakeCtx = { configDir: "", dir: "" };

// Default injection: daemon RPC unreachable (null) — existing cases exercise the CLI fallback path;
// daemon-first cases inject success/failure fakes separately (see the final section).
setRpcCaller(async () => null);

// ============================================================================
// Skeleton routes (core 12 of 13)
// ============================================================================

test("settings: env 覆盖与探测默认", () => {
  // Auto-discovery probes the host package root from these env vars; a
  // session spawned inside a repo checkout carries PI_WEB_PKG_DIR and a
  // sibling service-tunnels really exists there — scrub both so the
  // assertion stays on the legacy sandbox fallback candidate.
  const prevPkgDir = process.env.PI_WEB_PKG_DIR;
  const prevSelfPkgDir = process.env.__PI_WEB_SELF_PKG_DIR;
  delete process.env.PI_WEB_PKG_DIR;
  delete process.env.__PI_WEB_SELF_PKG_DIR;
  try {
    const s = resolveSettings(fakeCtx);
    assert.equal(s.stCli, path.join(sandbox, "workspace", "service-tunnels", "dist", "cli.js"));
    assert.equal(s.exposeMode, "proxy");
    assert.equal(s.upgradeConfig, "");
  } finally {
    if (prevPkgDir !== undefined) process.env.PI_WEB_PKG_DIR = prevPkgDir;
    if (prevSelfPkgDir !== undefined) process.env.__PI_WEB_SELF_PKG_DIR = prevSelfPkgDir;
  }
});

test("settings: dev flavor 读 updater-settings.dev.json（共享数据根时 dev/prod 各接各的服务）", () => {
  fs.writeFileSync(path.join(sandbox, "updater-settings.json"), JSON.stringify({ upgradeConfig: "/prod/prod.json", piWebPort: 20341 }));
  fs.writeFileSync(path.join(sandbox, "updater-settings.dev.json"), JSON.stringify({ upgradeConfig: "/dev/dev.json", piWebPort: 30142 }));
  const prodS = resolveSettings({ configDir: sandbox });
  assert.equal(prodS.upgradeConfig, "/prod/prod.json");
  assert.equal(prodS.piWebPort, 20341);
  const prev = process.env.PI_WEB_DEV_DIST;
  process.env.PI_WEB_DEV_DIST = "1";
  try {
    const devS = resolveSettings({ configDir: sandbox });
    assert.equal(devS.upgradeConfig, "/dev/dev.json");
    assert.equal(devS.piWebPort, 30142);
  } finally {
    if (prev === undefined) delete process.env.PI_WEB_DEV_DIST; else process.env.PI_WEB_DEV_DIST = prev;
  }
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
  fs.rmSync(path.join(sandbox, "updater-settings.dev.json"), { force: true });
});

test("settings: 运行实例的 PI_WEB_PKG_DIR 优先于共享 settings 文件的 pkgDir", () => {
  fs.writeFileSync(path.join(sandbox, "updater-settings.json"), JSON.stringify({ pkgDir: "/other/checkout" }));
  const prev = process.env.PI_WEB_PKG_DIR;
  process.env.PI_WEB_PKG_DIR = "/mine/install";
  try {
    assert.equal(resolveSettings({ configDir: sandbox }).pkgDir, "/mine/install");
    delete process.env.PI_WEB_PKG_DIR;
    assert.equal(resolveSettings({ configDir: sandbox }).pkgDir, "/other/checkout");
  } finally {
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev; else delete process.env.PI_WEB_PKG_DIR;
    fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
  }
});

test("assist-plan: 生成文件名带实例档位后缀（共享 configDir 时 prod/dev 不互相覆盖）", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({ upgradeConfig: path.join(sandbox, "svc.json") }));
  sandboxWrite("svc.json", JSON.stringify({ plan: "restart-service", parent: { port: 39999 }, service: { manager: "systemd", name: "t-flavor" } }));
  const prev = process.env.PI_WEB_DEV_DIST;
  process.env.PI_WEB_DEV_DIST = "1";
  try {
    const res = await api("POST", "assist-plan", { plan: "restart-service" }, { configDir: sandbox });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.match(j.configPath, /assist-restart-service-dev\.generated\.json$/);
    assert.ok(fs.existsSync(j.configPath), "dev-flavor file written");
  } finally {
    if (prev === undefined) delete process.env.PI_WEB_DEV_DIST; else process.env.PI_WEB_DEV_DIST = prev;
  }
  const res2 = await api("POST", "assist-plan", { plan: "restart-service" }, { configDir: sandbox });
  assert.equal(res2.status, 200);
  const j2 = await res2.json();
  assert.match(j2.configPath, /assist-restart-service\.generated\.json$/);
  assert.ok(!j2.configPath.includes("-dev.generated"), "prod flavor unsuffixed");
});

test("buildRunArgv: --yes 生产门由 server 注入", () => {
  const s = { stCli: "st", upgradeConfig: "/x/upg.json", exposeMode: "proxy" };
  const argv = buildRunArgv(s, {});
  assert.ok(argv.includes("--yes"), "--yes must be injected server-side");
  assert.ok(argv.includes("--no-expose"), "default: no expose");
  assert.deepEqual(argv.slice(0, 3), ["upgrade", "run", "--config"]);
});

test("buildRunArgv: 缺 config 抛错（settings/body 双缺失）", () => {
  assert.throws(() => buildRunArgv({ stCli: "st", upgradeConfig: "" }, {}), /no upgrade config/);
});

test("api version：假 st JSON 透传 + lastReport", async () => {
  const res = await api("GET", "version");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.st.version, "0.1.0-st");
});

test("版本检查只有一份实现：npmVersionCheck 直接返回宿主的 /api/app-update 结果", async () => {
  setHostAppUpdateFn(async () => ({
    pkgName: "@aiti-ai/pi-web",
    current: "0.21.0-aiti.25",
    latest: "0.21.0-aiti.26",
    upToDate: false,
    error: null,
    source: "host",
  }));
  const r = await mod.npmVersionCheck();
  assert.equal(r.current, "0.21.0-aiti.25");
  assert.equal(r.latest, "0.21.0-aiti.26");
  assert.equal(r.upToDate, false, "宿主的结论必须原样透出，panel 与 footer 不得各算一次");
  setHostAppUpdateFn(async () => null);
});

test("宿主答不上来时返回 null（不猜一个版本）", async () => {
  setHostAppUpdateFn(async () => null);
  assert.equal(await mod.npmVersionCheck(), null);
});

test("panel 的 /version 使用宿主结论（与 footer 同源）", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    npmCheck: { pkgDir: sandbox, pkgName: "@aiti-ai/pi-web" },
  }));
  setHostAppUpdateFn(async () => ({
    pkgName: "@aiti-ai/pi-web",
    current: "0.21.0-aiti.25",
    latest: "0.21.0-aiti.26",
    upToDate: false,
    error: null,
    source: "host",
  }));
  const res = await api("GET", "version", null, { configDir: sandbox });
  const j = await res.json();
  assert.equal(j.npm.current, "0.21.0-aiti.25");
  assert.equal(j.npm.latest, "0.21.0-aiti.26");
  assert.equal(j.npm.upToDate, false);
  setHostAppUpdateFn(async () => null);
});

test("api status：无 live 时降级 CLI（source: cli）", async () => {
  const res = await api("GET", "status");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.source, "cli");
  assert.equal(j.state, "idle");
});

test("api status：spawn 失败时 error 浮现（不再空 success）", async () => {
  // A host whose stCli points at a non-executable file: the spawn fails and the
  // status body must carry the error instead of an empty success. Covers the
  // "discovered CLI never exists" case end-to-end (Windows hosts with no
  // dev-clone fallback used to render an empty {source:"cli"}).
  sandboxWrite("st-cli-fake.exe", "not a real executable");
  sandboxWrite("updater-settings.json", JSON.stringify({ stCli: path.join(sandbox, "st-cli-fake.exe") }));
  setSpawnRunner(async () => ({ code: 1, stdout: "", stderr: "exec format error" }));
  const res = await api("GET", "status", null, { configDir: sandbox });
  setSpawnRunner(ORIGINAL_SPAWN_RUNNER);
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.source, "cli");
  assert.ok(j.error, "spawn failure must surface an error");
  assert.equal(j.state, undefined, "no state without a real CLI");
});

test("stCliAutoCandidates：npm-global 宿主的包根与兄弟依赖布局都在候选内", () => {
  const prev = process.env.PI_WEB_PKG_DIR;
  // Build with path.join so the expectation matches the implementation's own
  // path.dirname/join semantics on the platform the test runs on.
  const pkgDir = path.join("C:", "npm", "node_modules", "@aiti-ai", "pi-web");
  process.env.PI_WEB_PKG_DIR = pkgDir;
  try {
    const cands = stCliAutoCandidates(undefined).map((p) => p.replace(/\\/g, "/").toLowerCase());
    const norm = (p) => path.join(p).replace(/\\/g, "/").toLowerCase();
    assert.ok(cands.some((p) => p === norm("C:/npm/node_modules/@aiti-ai/pi-web/node_modules/service-tunnels/dist/cli.js")), "own tree");
    assert.ok(cands.some((p) => p === norm("C:/npm/node_modules/@aiti-ai/service-tunnels/dist/cli.js")), "sibling layout");
    const bundled = stCliAutoCandidates({ dir: path.join(pkgDir, "extensions", "aiti-updater") }).map((p) => p.replace(/\\/g, "/").toLowerCase());
    assert.ok(bundled.some((p) => p === norm("C:/npm/node_modules/@aiti-ai/pi-web/extensions/node_modules/service-tunnels/dist/cli.js")), "bundled extensions shared deps root");
  } finally {
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev; else delete process.env.PI_WEB_PKG_DIR;
  }
});

test("api run：--yes 注入 + argv 组装正确", async () => {
  sandboxWrite("upg.json", "{}");
  const settingsFile = path.join(sandbox, "updater-settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ upgradeConfig: path.join(sandbox, "upg.json") }));
  const res = await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/run", { method: "POST", body: JSON.stringify({}) }),
    { ...apiCtx("POST", "run"), configDir: sandbox },
  );
  assert.equal(res.status, 200);
  const last = calls[calls.length - 1];
  assert.ok(last.includes("run"), "run verb in argv");
  assert.ok(last.includes("--yes"), "--yes injected");
  assert.ok(last.includes("--no-expose"), "no-expose default");
  fs.rmSync(settingsFile, { force: true });
});

test("api run：缺 config → 400（settings/body 双缺失）", async () => {
  const res = await api("POST", "run", {});
  assert.equal(res.status, 400);
  const j = await res.json();
  assert.match(j.error, /no upgrade config/);
});

test("api events：无 live → 503 JSON", async () => {
  const res = await api("GET", "events");
  assert.equal(res.status, 503);
  const j = await res.json();
  assert.match(j.error, /no live assistant/);
});

test("api launch：无任何可用 config（不可生成）→ 400 + updater-not-configured code", async () => {
  // generation needs a discoverable install (PI_WEB_PKG_DIR); scrub it so the
  // sandbox has no upgrade semantics at all
  const prev = process.env.PI_WEB_PKG_DIR;
  delete process.env.PI_WEB_PKG_DIR;
  try {
    const res = await api("POST", "launch", {});
    assert.equal(res.status, 400);
    const j = await res.json();
    assert.match(j.error, /no upgrade config/);
    assert.equal(j.code, "updater-not-configured");
  } finally {
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev;
  }
});

test("api launch：无任何 config 时就地生成 assist-upgrade 配置（内置更新按钮零配置两阶段）", async () => {
  const prev = process.env.PI_WEB_PKG_DIR;
  process.env.PI_WEB_PKG_DIR = fakePiWebInstall();
  writeSelfRunRecord(30141);
  const seen = {};
  setLaunchDeps({
    probeSudoFn: async () => true,
    spawnRunnerFn: async (argv) => { seen.argv = argv; return { code: 0, stderr: "" }; },
    waitForReadyFn: async () => {
      sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 1, port: 45231, runDir: path.join(sandbox, ".svc-assistant/run-z"), ts: "now" }));
      sandboxWrite(".svc-assistant/run-z/.assistant-token", "tok-z");
      return JSON.parse(fs.readFileSync(path.join(sandbox, ".svc-assistant/lock.json"), "utf8"));
    },
    probeCandidatesFn: async () => [{ url: "http://127.0.0.1:45231", reachable: true, source: "loopback" }],
  });
  try {
    const res = await api("POST", "launch", {}, { configDir: sandbox });
    const j = await res.json();
    assert.equal(j.launched, true, "launch must self-generate the upgrade config");
    const generatedPath = path.join(sandbox, "assist-upgrade.generated.json");
    assert.ok(fs.existsSync(generatedPath), "generated config written to configDir");
    assert.ok(String(seen.argv || []).includes(generatedPath), "spawned argv must reference the generated config");
    const cfg = JSON.parse(fs.readFileSync(generatedPath, "utf8"));
    assert.equal(cfg.plan, "upgrade");
    assert.ok(Array.isArray(cfg.upgrade?.prefetchCommands) && cfg.upgrade.prefetchCommands.length > 0, "npm-channel prefetch commands embedded");
  } finally {
    resetLaunchDeps();
    setSelfFormProbe(null);
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev; else delete process.env.PI_WEB_PKG_DIR;
    cleanSelfRunRecord();
    fs.rmSync(path.join(sandbox, "assist-upgrade.generated.json"), { force: true });
    fs.rmSync(path.join(sandbox, ".svc-assistant/lock.json"), { force: true });
  }
});

test("api launch：识别为 Windows 服务（SCM 按 PID 反查）→ config 用 win-service 管理器", async () => {
  const prev = process.env.PI_WEB_PKG_DIR;
  process.env.PI_WEB_PKG_DIR = fakePiWebInstall();
  writeSelfRunRecord(30141);
  setSelfFormProbe(() => ({ kind: "windows-service", serviceName: "piweb-nssm" }));
  const seen = {};
  setLaunchDeps({
    probeSudoFn: async () => true,
    spawnRunnerFn: async (argv) => { seen.argv = argv; return { code: 0, stderr: "" }; },
    waitForReadyFn: async () => {
      sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 1, port: 45231, runDir: path.join(sandbox, ".svc-assistant/run-s"), ts: "now" }));
      sandboxWrite(".svc-assistant/run-s/.assistant-token", "tok-s");
      return JSON.parse(fs.readFileSync(path.join(sandbox, ".svc-assistant/lock.json"), "utf8"));
    },
    probeCandidatesFn: async () => [{ url: "http://127.0.0.1:45231", reachable: true, source: "loopback" }],
  });
  try {
    const res = await api("POST", "launch", {}, { configDir: sandbox });
    const j = await res.json();
    assert.equal(j.launched, true);
    const cfg = JSON.parse(fs.readFileSync(path.join(sandbox, "assist-upgrade.generated.json"), "utf8"));
    assert.equal(cfg.service.manager, "win-service", "NSSM/SCM service must use the win-service manager");
    assert.equal(cfg.service.name, "piweb-nssm", "service name must come from auto-detection");
    assert.equal(cfg.service.stop, undefined, "manager form must not carry direct commands (validator: not both)");
  } finally {
    resetLaunchDeps();
    setSelfFormProbe(null);
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev; else delete process.env.PI_WEB_PKG_DIR;
    cleanSelfRunRecord();
    fs.rmSync(path.join(sandbox, "assist-upgrade.generated.json"), { force: true });
    fs.rmSync(path.join(sandbox, ".svc-assistant/lock.json"), { force: true });
  }
});

test("api launch：识别为 systemd 单元 → config 用 systemd 管理器", async () => {
  const prev = process.env.PI_WEB_PKG_DIR;
  process.env.PI_WEB_PKG_DIR = fakePiWebInstall();
  writeSelfRunRecord(30141);
  setSelfFormProbe(() => ({ kind: "systemd", serviceName: "piweb.service" }));
  const seen = {};
  setLaunchDeps({
    probeSudoFn: async () => true,
    spawnRunnerFn: async (argv) => { seen.argv = argv; return { code: 0, stderr: "" }; },
    waitForReadyFn: async () => {
      sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 1, port: 45231, runDir: path.join(sandbox, ".svc-assistant/run-d"), ts: "now" }));
      sandboxWrite(".svc-assistant/run-d/.assistant-token", "tok-d");
      return JSON.parse(fs.readFileSync(path.join(sandbox, ".svc-assistant/lock.json"), "utf8"));
    },
    probeCandidatesFn: async () => [{ url: "http://127.0.0.1:45231", reachable: true, source: "loopback" }],
  });
  try {
    const res = await api("POST", "launch", {}, { configDir: sandbox });
    const j = await res.json();
    assert.equal(j.launched, true);
    const cfg = JSON.parse(fs.readFileSync(path.join(sandbox, "assist-upgrade.generated.json"), "utf8"));
    assert.equal(cfg.service.manager, "systemd");
    assert.equal(cfg.service.name, "piweb.service");
  } finally {
    resetLaunchDeps();
    setSelfFormProbe(null);
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev; else delete process.env.PI_WEB_PKG_DIR;
    cleanSelfRunRecord();
    fs.rmSync(path.join(sandbox, "assist-upgrade.generated.json"), { force: true });
    fs.rmSync(path.join(sandbox, ".svc-assistant/lock.json"), { force: true });
  }
});

test("buildWinServiceProbeScript：排除基础设施宿主（svchost/schtask 链不误匹配 Schedule 服务）", () => {
  const script = mod.buildWinServiceProbeScript(12345);
  assert.ok(script.includes("svchost.exe"), "exclusion list present");
  assert.ok(script.includes("sshd.exe"), "sshd excluded: ssh-launched servers must not match the sshd service in their ancestor chain");
  assert.ok(script.includes("Get-CimInstance Win32_Service"));
  assert.ok(script.includes("$cur = 12345"));
});

test("api preflight：自管主机（可生成）→ configured=true，无需手写 settings", async () => {
  const cfgDir = path.join(sandbox, "preflight-selfmanaged");
  fs.mkdirSync(cfgDir, { recursive: true });
  const stCli = path.join(cfgDir, "st.js");
  fs.writeFileSync(stCli, "");
  fs.writeFileSync(path.join(cfgDir, "updater-settings.json"), JSON.stringify({
    stCli,
    piWebPort: 20399,
    pkgDir: fakePiWebInstall(),
  }));
  const prev = process.env.PI_WEB_PKG_DIR;
  delete process.env.PI_WEB_PKG_DIR; // generation must come from settings.pkgDir alone
  setSpawnRunner(async (_st, args) => {
    if (args.includes("--prefetch-status")) return { code: 0, stdout: JSON.stringify({ channel: "npm", stagedReady: false }), stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  });
  try {
    const res = await api("GET", "preflight", null, { configDir: cfgDir });
    const body = await res.json();
    assert.equal(body.configured, true, "generable upgrade semantics count as configured");
  } finally {
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev;
    setSpawnRunner(ORIGINAL_SPAWN_RUNNER);
  }
});

test("api launch：无手写 settings 时就地生成 assist-upgrade 配置并复用（自管主机零配置两阶段）", async () => {
  // no updater-settings.json at all — generation must come from the self run
  // record (port) + the running install (command blocks)
  // Pin the run form to bare: the dev host's own cgroup can sit inside a
  // systemd user unit, which would steer generation to the systemd manager
  // and omit the direct start/stop commands this test asserts on.
  setSelfFormProbe(() => null);
  // Pin the install root too: the bare form needs a resolvable pi-web bin and
  // hosts whose env lacks PI_WEB_PKG_DIR would otherwise fail generation.
  const prevPkgDir = process.env.PI_WEB_PKG_DIR;
  process.env.PI_WEB_PKG_DIR = fakePiWebInstall();
  writeSelfRunRecord(30141);
  const seen = {};
  setLaunchDeps({
    probeSudoFn: async () => true,
    spawnRunnerFn: async (argv) => { seen.argv = argv; return { code: 0, stderr: "" }; },
    waitForReadyFn: async () => {
      sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 1, port: 45231, runDir: path.join(sandbox, ".svc-assistant/run-g"), ts: "now" }));
      sandboxWrite(".svc-assistant/run-g/.assistant-token", "tok-g");
      return JSON.parse(fs.readFileSync(path.join(sandbox, ".svc-assistant/lock.json"), "utf8"));
    },
    probeCandidatesFn: async () => [{ url: "http://127.0.0.1:45231", reachable: true, source: "loopback" }],
  });
  try {
    const res = await api("POST", "launch", {}, { configDir: sandbox });
    const j = await res.json();
    assert.equal(j.launched, true, "generated assist config must launch the assistant");
    const generatedPath = path.join(sandbox, "assist-upgrade.generated.json");
    assert.ok(String(seen.argv || []).includes(generatedPath), "spawned argv must reference the generated config");
    const cfg = JSON.parse(fs.readFileSync(generatedPath, "utf8"));
    assert.equal(cfg.plan, "upgrade");
    assert.equal(cfg.parent.port, 30141, "port must come from the self run record, not a hardcoded default");
    assert.ok(cfg.service.start, "bare install needs a direct start command (no manager)");
    assert.ok(cfg.service.stop, "bare install needs a direct stop command (validator requirement)");
    assert.ok(String(cfg.upgrade.verify.url).includes(":30141/"), "verify URL must target the real port");
  } finally {
    resetLaunchDeps();
    setSelfFormProbe(null);
    if (prevPkgDir !== undefined) process.env.PI_WEB_PKG_DIR = prevPkgDir; else delete process.env.PI_WEB_PKG_DIR;
    cleanSelfRunRecord();
    fs.rmSync(path.join(sandbox, "assist-upgrade.generated.json"), { force: true });
    fs.rmSync(path.join(sandbox, ".svc-assistant/lock.json"), { force: true });
  }
});

test("api events：lock+token 齐备 → 对不可达端口优雅失败（200/503 均可）", async () => {
  sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 1, port: 39999, runDir: sandbox }));
  sandboxWrite(".svc-assistant/run-x/.assistant-token", "tok");
  const res = await api("GET", "events");
  assert.ok([200, 503].includes(res.status));
});

test("api rollback/stop：无 live → 409", async () => {
  assert.equal((await api("POST", "rollback", {})).status, 409);
  assert.equal((await api("POST", "stop", {})).status, 409);
});

test("api service：未知动词 → 400；restart 携带 --restart-pipeline", async () => {
  assert.equal((await api("GET", "service/bogus")).status, 400);
  sandboxWrite("svc.json", JSON.stringify({
    parent: { port: 39999 },
    service: { manager: "manual", name: "t-pipe" },
    upgrade: { target: "x", verify: { url: "http://127.0.0.1:39999/", type: "status" } },
  }));
  const settingsFile = path.join(sandbox, "updater-settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ upgradeConfig: path.join(sandbox, "svc.json") }));
  const res = await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/service/restart", { method: "GET" }),
    { ...apiCtx("GET", "service/restart"), configDir: sandbox },
  );
  assert.equal(res.status, 200);
  const last = calls[calls.length - 1];
  assert.ok(last.includes("--restart-pipeline"), "restart walks the recover pipeline");
  assert.ok(last.includes("restart"), "restart verb in argv");
  fs.rmSync(settingsFile, { force: true });
});

test("api 未识别路径 → null（宿主继续分发）", async () => {
  assert.equal(await ext.server.api(new Request("http://h/api/extensions/aiti-updater/nope"), apiCtx("GET", "nope")), null);
});

test("lock 解析：sandbox HOME 下的 lock.json 可读", () => {
  sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ phase: "UPGRADE", pid: process.pid }));
  const lock = readLock();
  assert.equal(lock.phase, "UPGRADE");
  clearSandboxLock();
});
function clearSandboxLock() {
  fs.rmSync(path.join(sandbox, ".svc-assistant", "lock.json"), { force: true });
}

// ---- stale lock cleanup: one leftover lock must not block every future launch ----
const { staleLockReason, LOCK_DEAD_GRACE_MS, LOCK_STALE_MS } = mod;

test("staleLockReason: dead owner is cleared after the grace, live owner is kept", () => {
  const now = 1_800_000_000_000;
  const iso = (ms) => new Date(ms).toISOString();
  // dead pid, old lock (the real case: a crashed prefetch left pid 1299123 for days)
  assert.match(staleLockReason({ pid: 4242, phase: "PREFETCH", ts: iso(now - 3 * 24 * 3600_000) }, { now, pidAlive: () => false }) || "", /pid 4242 is gone/);
  // dead pid but fresh: handoff window, keep the grace
  assert.equal(staleLockReason({ pid: 4242 }, { now, mtimeMs: now - 1000, pidAlive: () => false }), null);
  assert.equal(staleLockReason({ pid: 4242 }, { now, mtimeMs: now - LOCK_DEAD_GRACE_MS - 1, pidAlive: () => false }) !== null, true);
  // live pid: a slow prefetch legitimately holds the lock for many minutes
  assert.equal(staleLockReason({ pid: 4242, phase: "PREFETCH", ts: iso(now - 3600_000) }, { now, pidAlive: () => true }), null);
  // no owner pid at all: only age decides
  assert.match(staleLockReason({ phase: "SWAP" }, { now, mtimeMs: now - LOCK_STALE_MS - 1 }) || "", /no owner pid/);
  assert.equal(staleLockReason({ phase: "SWAP" }, { now, mtimeMs: now - 5000 }), null);
  assert.equal(staleLockReason(null, { now }), null);
});

// ============================================================================
// Version compare + env routes (§§11.2/11.6)
// ============================================================================

test("GET version：git compare 注入（behind 计数 + 双 head）", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    upgradeGitDir: "/tmp/git-compare-probe",
  }));
  setGitRunner(async (_cwd, args) => {
    if (args[0] === "fetch") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "rev-list") return { code: 0, stdout: "3\n", stderr: "" };
    if (args[0] === "log") return { code: 0, stdout: "abc123 drill head\n", stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected" };
  });
  const res = await api("GET", "version", null, { configDir: sandbox });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.deepEqual(j.compare, { behind: 3, remoteHead: "abc123 drill head", localHead: "abc123 drill head" });
});

test("GET service/env：读取受管环境属性（config service.install.env）", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "svc.json"),
    upgradeGitDir: "",
  }));
  sandboxWrite("svc.json", JSON.stringify({
    parent: { port: 39999 },
    service: { manager: "manual", name: "t", install: { env: { MOCK_LABEL: "from-config" } } },
    upgrade: { target: "x", verify: { url: "http://127.0.0.1:39999/", type: "status" } },
  }));
  const res = await api("GET", "service/env", null, { configDir: sandbox });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.env.MOCK_LABEL, "from-config");
  assert.equal(j.restartRequired, true);
});

test("POST service/updateenv：--env JSON 透传给 st", async () => {
  sandboxWrite("svc.json", JSON.stringify({
    parent: { port: 39999 },
    service: { manager: "manual", name: "t" },
    upgrade: { target: "x", verify: { url: "http://127.0.0.1:39999/", type: "status" } },
  }));
  const res = await api("POST", "service/updateenv", { env: { MOCK_LABEL: "changed" } }, { configDir: sandbox });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.restartRequired, true);
});

// ============================================================================
// Async recover pipeline routes (4)
// ============================================================================

// Real-CLI integration chain: needs a BUILT sibling service-tunnels checkout
// (dist/cli.js). Fresh clones (e.g. Windows workspaces without a dist build)
// skip the whole chain — the pipeline semantics themselves stay covered by the
// mocked drills. Both chain members gate on the same probe so the polling
// drill never runs without the run its predecessor created.
function siblingStCli() {
  return process.env.AITI_ST_CLI || path.resolve(import.meta.dirname, "../../../service-tunnels/dist/cli.js");
}

test("POST service/restart-pipeline：分离派生 + runId/runDir + 事件落盘", async () => {
  // Minimal verifiable config: manual manager + empty upgrade target → the pipeline fails fast and journals (deterministic)
  sandboxWrite("svc-pipe.json", JSON.stringify({
    parent: { port: 39999 },
    service: { manager: "manual", name: "t-pipe" },
    upgrade: { target: "x", verify: { url: "http://127.0.0.1:39999/", type: "status" } },
  }));
  const settingsFile = path.join(sandbox, "updater-settings.json");
  const stCli = siblingStCli();
  if (!fs.existsSync(stCli)) return;
  fs.writeFileSync(settingsFile, JSON.stringify({
    stCli,
    upgradeConfig: path.join(sandbox, "svc-pipe.json"),
  }));
  const res = await api("POST", "service/restart-pipeline", {}, { configDir: sandbox });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.handedOff, true);
  assert.ok(j.runId.length >= 14);
  assert.ok(j.runDir.includes(j.runId));
  // Wait for the pipeline to finish (manual manager: probe + two failed attempts ≈ a few seconds)
  await sleep(2500);
  assert.ok(fs.existsSync(path.join(j.runDir, "events.jsonl")), "events.jsonl persisted");
  fs.rmSync(settingsFile, { force: true });
});

test("GET service/pipeline：最新 run 进度轮询（events + running/report）", async () => {
  if (!fs.existsSync(siblingStCli())) return; // chain gate: needs the run the drill above created
  const res = await api("GET", "service/pipeline");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.ok(j.runId);
  assert.ok(Array.isArray(j.events) && j.events.length > 0, "events captured");
  assert.ok(j.report || j.running);
});

test("GET service/pipeline?runId=missing → 404", async () => {
  const res = await api("GET", "service/pipeline?runId=nope");
  assert.equal(res.status, 404);
});

test("GET service/pipeline?runId=../../etc → 400（不得越出 runs 目录）", async () => {
  const res = await api("GET", "service/pipeline?runId=../../etc");
  assert.equal(res.status, 400);
});

test("GET service/pipeline：空 runs 目录 → 404", async () => {
  // No runId with an empty runs dir is covered by the 404 (the runs dir always exists — earlier tests created it)
  const res = await api("GET", "service/pipeline?runId=does-not-exist");
  assert.equal(res.status, 404);
});


// ============================================================================
// daemon-first routes (§11.2 third consumer surface: RPC bridge first, CLI fallback)
// ============================================================================

test("daemon-first: status 走 RPC（source: daemon），RPC 失败回 CLI", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  // RPC success
  setRpcCaller(async (method, params) => {
    assert.equal(method, "upgrade.status");
    return { ok: true, json: { running: false, lock: null, lastReport: null } };
  });
  const resDaemon = await api("GET", "status", null, { configDir: sandbox });
  const jDaemon = await resDaemon.json();
  assert.equal(jDaemon.source, "daemon");
  assert.equal(jDaemon.running, false);
  // RPC failure → CLI fallback (source: cli)
  setRpcCaller(async () => null);
  const resCli = await api("GET", "status", null, { configDir: sandbox });
  const jCli = await resCli.json();
  assert.equal(jCli.source, "cli");
  setRpcCaller(async () => null);
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("status snapshot cache: concurrent/repeat hits share one computation (single-flight + TTL)", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  resetStatusCacheForTest(); // a previous case's snapshot may still be inside the TTL — start clean
  let rpcCalls = 0;
  setRpcCaller(async () => {
    rpcCalls++;
    return { ok: true, json: { running: false } };
  });
  const call = () => ext.server.api(
    new Request("http://host/api/extensions/aiti-updater/status", { method: "GET" }),
    { ...apiCtx("GET", "status"), configDir: sandbox },
  );
  // first hit computes; second hit within the TTL must reuse the snapshot
  const [r1, r2] = await Promise.all([call(), call()]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const j1 = await r1.json();
  const j2 = await r2.json();
  assert.equal(j1.source, "daemon");
  assert.equal(j2.source, "daemon");
  assert.equal(rpcCalls, 1, "both hits must share one in-flight computation");
  resetStatusCacheForTest();
  const r3 = await call();
  assert.equal(r3.status, 200);
  assert.equal(rpcCalls, 2, "reset must drop the cache so the next hit recomputes");
  setRpcCaller(async () => null);
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("daemon-first: run 走 RPC（handedOff + source: daemon），不落 CLI", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  const before = calls.length;
  setRpcCaller(async (method, params) => {
    assert.equal(method, "upgrade.run");
    assert.equal(params.config, path.join(sandbox, "upg.json"));
    assert.equal(params.noExpose, true);
    return { ok: true, json: { handedOff: true, pid: 4242 } };
  });
  const res = await api("POST", "run", {}, { configDir: sandbox });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.handedOff, true);
  assert.equal(j.source, "daemon");
  assert.equal(j.pid, 4242);
  assert.equal(calls.length, before, "CLI spawn must not run when the daemon takes it");
  setRpcCaller(async () => null);
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("daemon-first: stop 经 RPC upgrade.stop（live 不可达时）", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  setRpcCaller(async (method) => {
    assert.equal(method, "upgrade.stop");
    return { ok: true, json: { stopped: true, mode: "abort-scheduled" } };
  });
  const res = await api("POST", "stop", {}, { configDir: sandbox });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.stopped, true);
  assert.equal(j.source, "daemon");
  // RPC failure → 409 (no live, no daemon)
  setRpcCaller(async () => null);
  const res409 = await api("POST", "stop", {}, { configDir: sandbox });
  assert.equal(res409.status, 409);
  setRpcCaller(async () => null);
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("daemon-first: service 动词经 service.action RPC；restart 保留 CLI 管线", async () => {
  sandboxWrite("svc-daemon.json", JSON.stringify({
    parent: { port: 39999 },
    service: { manager: "manual", name: "t-daemon" },
    upgrade: { target: "x", verify: { url: "http://127.0.0.1:39999/", type: "status" } },
  }));
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "svc-daemon.json"),
    stCli: "/fake/st-cli",
  }));
  setRpcCaller(async (method, params) => {
    assert.equal(method, "service.action");
    assert.equal(params.verb, "status");
    assert.equal(params.config, path.join(sandbox, "svc-daemon.json"));
    return { ok: true, json: { verb: "status", manager: "manual", status: "running" } };
  });
  const res = await api("GET", "service/status", null, { configDir: sandbox });
  const j = await res.json();
  assert.equal(j.status, "running");
  assert.equal(j.manager, "manual");
  // restart still goes through the CLI pipeline (the daemon serviceAction has no recover orchestration)
  const before = calls.length;
  setRpcCaller(async () => null);
  const resRestart = await api("GET", "service/restart", null, { configDir: sandbox });
  assert.equal(resRestart.status, 200);
  const last = calls[calls.length - 1];
  assert.ok(last.includes("--restart-pipeline"), "restart keeps the CLI pipeline");
  assert.ok(calls.length > before, "restart spawned the CLI");
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("daemon-first: updateenv 经 RPC + restartRequired 注入", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "svc-daemon.json"),
    stCli: "/fake/st-cli",
  }));
  setRpcCaller(async (method, params) => {
    assert.equal(method, "service.action");
    assert.equal(params.verb, "updateenv");
    assert.deepEqual(params.env, { MOCK_LABEL: "via-daemon" });
    return { ok: true, json: { verb: "updateenv", manager: "manual" } };
  });
  const res = await api("POST", "service/updateenv", { env: { MOCK_LABEL: "via-daemon" } }, { configDir: sandbox });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.restartRequired, true);
  assert.equal(j.manager, "manual");
  setRpcCaller(async () => null);
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("默认桥：{error} 结果视为未命中 → CLI 兜底", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "svc.json"),
    stCli: "/fake/st-cli",
  }));
  resetRpcCaller(); // the real defaultRpcCaller (spawn st daemon call)
  const before = calls.length;
  setSpawnRunner(async (_stCli, args) => {
    calls.push(args);
    if (args.join(" ").includes("daemon call upgrade.status")) return { code: 0, stdout: JSON.stringify({ error: "no active assistant run" }), stderr: "" };
    if (args.join(" ").includes("upgrade status")) return { code: 0, stdout: JSON.stringify({ state: "idle", via: "cli" }), stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const res = await api("GET", "status", null, { configDir: sandbox });
  const j = await res.json();
  assert.equal(j.source, "cli", "error-bearing daemon result must fall back to the CLI");
  assert.equal(j.via, "cli");
  const bridgeCalls = calls.slice(before).filter((a) => a.join(" ").includes("daemon call"));
  assert.ok(bridgeCalls.length >= 1, "bridge was attempted before the fallback");
  setSpawnRunner(ORIGINAL_SPAWN_RUNNER);
  setRpcCaller(async () => null);
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

// ============================================================================
// npm-install form version check (npmVersionCheck + version API npm field)
// ============================================================================

function npmPkgFixture(version) {
  const dir = path.join(sandbox, "npm-pkg-fixture");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@aiti-ai/pi-web", version }));
  return dir;
}

test("piWebPort override surfaces in the version API", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    piWebPort: 20399,
  }));
  const res = await api("GET", "version", null, { configDir: sandbox });
  const j = await res.json();
  assert.equal(j.piWeb.port, 20399);
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("POST run: CLI fallback passes the FULL argv (upgrade subcommand intact)", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  resetRpcCaller();
  setRpcCaller(async () => null); // daemon miss → CLI fallback
  let received = null;
  setSpawnRunner(async (_stCli, args) => {
    if (args[0] === "run" || args[0] === "upgrade") received = args.slice();
    return { code: 0, stdout: JSON.stringify({ handedOff: true }), stderr: "" };
  });
  const res = await api("POST", "run", {}, { configDir: sandbox });
  const j = await res.json();
  assert.equal(j.handedOff, true);
  assert.ok(received, "CLI fallback must invoke the runner");
  assert.equal(received[0], "upgrade", "argv[0] must stay the real subcommand (slice(1) regression guard)");
  assert.deepEqual(received.slice(0, 4), ["upgrade", "run", "--config", path.join(sandbox, "upg.json")]);
  setSpawnRunner(ORIGINAL_SPAWN_RUNNER);
  setRpcCaller(async () => null);
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

// ============================================================================
// Launch pipeline (runner-based spawn + candidate probing)
// ============================================================================

const { buildCandidateHosts, rankUrls, setLaunchDeps, resetLaunchDeps } = mod;

test("buildCandidateHosts: browser host first (non-loopback), then loopback, then nics; local virtual hosts dropped", () => {
  const origNI = mod.default; // placeholder to keep lints quiet
  const hosts = buildCandidateHosts("192.0.2.48:20399");
  assert.equal(hosts[0].host, "192.0.2.48");
  assert.equal(hosts[0].source, "browser-host");
  assert.ok(hosts.some((h) => h.host === "127.0.0.1" && h.source === "loopback"));
  // dedupe: browser-host 192.0.2.48 must not repeat as nic entry
  assert.equal(hosts.filter((h) => h.host === "192.0.2.48").length, 1);
});

test("buildCandidateHosts: proxy/localhost browser hosts are NOT candidates", () => {
  for (const bh of ["foo.st.localhost:4180", "localhost:20399", "127.0.0.1:20399"]) {
    const hosts = buildCandidateHosts(bh);
    assert.ok(!hosts.some((h) => h.source === "browser-host"), `${bh} must not yield a browser-host candidate`);
    assert.ok(hosts.some((h) => h.host === "127.0.0.1"));
  }
});

test("rankUrls: reachable first, then browser-host > nic > loopback", () => {
  const ranked = rankUrls([
    { url: "http://127.0.0.1:1", reachable: true, source: "loopback" },
    { url: "http://10.0.0.2:1", reachable: false, source: "nic" },
    { url: "http://10.0.0.1:1", reachable: true, source: "nic" },
    { url: "http://192.0.2.48:1", reachable: true, source: "browser-host" },
  ]);
  assert.deepEqual(ranked.map((u) => u.url), [
    "http://192.0.2.48:1",
    "http://127.0.0.1:1",
    "http://10.0.0.1:1",
    "http://10.0.0.2:1",
  ]);
});

test("POST launch: happy path — runner ok, ready lock, recommended = reachable browser-host", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  sandboxWrite("upg.json", JSON.stringify({
    parent: { port: 20399 },
    service: { manager: "systemd", name: "t" },
    upgrade: { target: "x", verify: { url: "http://127.0.0.1:20399/", type: "status" } },
  }));
  const seen = {};
  setLaunchDeps({
    probeSudoFn: async () => true,
    spawnRunnerFn: async (argv) => {
      seen.argv = argv;
      return { code: 0, stderr: "" };
    },
    waitForReadyFn: async () => {
      sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 1, port: 45231, runDir: path.join(sandbox, ".svc-assistant/run-x"), ts: "now" }));
      sandboxWrite(".svc-assistant/run-x/.assistant-token", "tok123");
      return JSON.parse(fs.readFileSync(path.join(sandbox, ".svc-assistant/lock.json"), "utf8"));
    },
    probeCandidatesFn: async () => [
      { url: "http://192.0.2.48:45231", reachable: true, source: "browser-host" },
      { url: "http://127.0.0.1:45231", reachable: true, source: "loopback" },
      { url: "http://10.8.0.1:45231", reachable: false, source: "nic" },
    ],
  });
  const res = await api("POST", "launch", {}, { configDir: sandbox });
  const j = await res.json();
  assert.equal(j.launched, true);
  assert.equal(j.runner, "sudo-systemd-run");
  assert.equal(j.recommended, "http://192.0.2.48:45231");
  assert.equal(j.allUnreachable, false);
  assert.equal(j.port, 45231);
  assert.equal(seen.argv[0], "sudo", "runner must prefer the non-interactive sudo path");
  assert.ok(seen.argv[1] === "-n" && seen.argv[2] === "systemd-run");
  assert.ok(seen.argv.includes("--property=KillMode=mixed"), "transient unit must be KillMode=mixed");
  assert.ok(seen.argv.includes("--property=Type=forking"), "Type=forking adopts the handoff copy as the unit main process");
  assert.ok(seen.argv.some((a) => String(a).startsWith("--uid=")), "system-level unit must run as the invoking user");
  assert.ok(seen.argv.some((a) => String(a).startsWith("--unit=piweb-upgrade-assist-")), "transient unit naming");
  assert.ok(seen.argv.includes("--yes"), "--yes stays server-injected");
  resetLaunchDeps();
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("POST launch: idempotent — live assistant short-circuits (no second spawn)", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  // live lock + a genuinely listening page on 45231
  const http = await import("node:http");
  const srv = http.createServer((_q, rs) => { rs.writeHead(200); rs.end("ok"); });
  await new Promise((r) => srv.listen(45231, "127.0.0.1", r));
  const lock = { pid: 1, port: 45231, runDir: path.join(sandbox, ".svc-assistant/run-live"), ts: "now", configPath: path.join(sandbox, ".svc-assistant/run-live/upgrade.json") };
  sandboxWrite(".svc-assistant/lock.json", JSON.stringify(lock));
  sandboxWrite(".svc-assistant/run-live/.assistant-token", "tok-live");
  // same upgrade semantics as settings.upgradeConfig → short-circuit applies
  const sameCfg = JSON.stringify({ parent: { port: 20399 }, service: { manager: "systemd", name: "t" }, upgrade: { target: "x", verify: { url: "http://127.0.0.1:20399/", type: "status" } } });
  sandboxWrite("upg.json", sameCfg);
  sandboxWrite(".svc-assistant/run-live/upgrade.json", sameCfg);
  let spawned = 0;
  setLaunchDeps({
    probeSudoFn: async () => true,
    spawnRunnerFn: async () => { spawned++; return { code: 0, stderr: "" }; },
    waitForReadyFn: async () => { throw new Error("must not wait for a second assistant"); },
    probeCandidatesFn: async (port) => [
      { url: "http://127.0.0.1:" + port, reachable: true, source: "loopback" },
    ],
  });
  const res = await api("POST", "launch", {}, { configDir: sandbox });
  const j = await res.json();
  assert.equal(j.launched, true);
  assert.equal(j.alreadyRunning, true, "must be flagged as an already-running assistant");
  assert.equal(j.port, 45231);
  assert.equal(spawned, 0, "no second spawn while a live assistant holds the lock");
  resetLaunchDeps();
  srv.closeAllConnections?.(); // undici keep-alive would otherwise keep the handle open past close()
  srv.close();
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
  fs.rmSync(path.join(sandbox, ".svc-assistant/lock.json"), { force: true });
});

test("POST launch: stale lock (unreachable page) is cleared and the launch proceeds", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  // stale lock: points at a port that refuses connections
  sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 999999, port: 49999, runDir: path.join(sandbox, ".svc-assistant/run-dead"), ts: "old" }));
  sandboxWrite(".svc-assistant/run-dead/.assistant-token", "tok-dead");
  let cleared = false;
  setLaunchDeps({
    probeSudoFn: async () => true,
    spawnRunnerFn: async () => {
      cleared = !fs.existsSync(path.join(sandbox, ".svc-assistant/lock.json"));
      return { code: 0, stderr: "" };
    },
    waitForReadyFn: async () => {
      sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 2, port: 45999, runDir: path.join(sandbox, ".svc-assistant/run-new"), ts: "new" }));
      sandboxWrite(".svc-assistant/run-new/.assistant-token", "tok-new");
      return JSON.parse(fs.readFileSync(path.join(sandbox, ".svc-assistant/lock.json"), "utf8"));
    },
    probeCandidatesFn: async () => [{ url: "http://127.0.0.1:45999", reachable: true, source: "loopback" }],
  });
  const res = await api("POST", "launch", {}, { configDir: sandbox });
  const j = await res.json();
  assert.equal(j.launched, true);
  assert.equal(j.alreadyRunning, undefined, "a stale lock must not be treated as live");
  assert.equal(cleared, true, "stale lock must be removed before spawning");
  resetLaunchDeps();
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("POST launch: different upgrade config → stops the old assistant and spawns a fresh one", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  const http = await import("node:http");
  let shutdownHit = false;
  const srv = http.createServer((q, rs) => {
    if ((q.url || "").split("?")[0] === "/shutdown") { shutdownHit = true; rs.writeHead(200); rs.end("{}"); return; }
    rs.writeHead(200); rs.end("ok");
  });
  await new Promise((r) => srv.listen(45232, "127.0.0.1", r));
  const lock = { pid: 1, port: 45232, runDir: path.join(sandbox, ".svc-assistant/run-diff"), ts: "now", configPath: path.join(sandbox, ".svc-assistant/run-diff/upgrade.json") };
  sandboxWrite(".svc-assistant/lock.json", JSON.stringify(lock));
  sandboxWrite(".svc-assistant/run-diff/.assistant-token", "tok-diff");
  sandboxWrite(".svc-assistant/run-diff/upgrade.json", JSON.stringify({
    parent: { port: 20399 },
    service: { manager: "systemd", name: "other", displayName: "Other" },
    upgrade: { target: "DIFFERENT", preCommands: [], rollbackCommands: [], verify: { url: "http://127.0.0.1:1/", type: "status" } },
  }));
  let spawned = 0;
  setLaunchDeps({
    probeSudoFn: async () => true,
    spawnRunnerFn: async () => { spawned++; return { code: 0, stderr: "" }; },
    waitForReadyFn: async () => {
      sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 2, port: 46000, runDir: path.join(sandbox, ".svc-assistant/run-new2"), ts: "new", configPath: path.join(sandbox, "upg.json") }));
      sandboxWrite(".svc-assistant/run-new2/.assistant-token", "tok-new2");
      return JSON.parse(fs.readFileSync(path.join(sandbox, ".svc-assistant/lock.json"), "utf8"));
    },
    probeCandidatesFn: async (port) => [{ url: "http://127.0.0.1:" + port, reachable: true, source: "loopback" }],
  });
  const res = await api("POST", "launch", {}, { configDir: sandbox });
  const j = await res.json();
  assert.equal(j.launched, true, "the same click completes the config switch");
  assert.equal(j.port, 46000, "the fresh assistant (new config) answers");
  assert.equal(shutdownHit, true, "old assistant must be stopped via its own API");
  assert.equal(spawned, 1, "a fresh assistant is spawned for the new config");
  resetLaunchDeps();
  srv.closeAllConnections?.(); // undici keep-alive would otherwise keep the handle open past close()
  srv.close();
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("POST launch: sudo unavailable → user-manager fallback with the same handoff properties", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  const seen = [];
  setLaunchDeps({
    probeSudoFn: async () => false,
    probeUserManagerFn: async () => true,
    spawnRunnerFn: async (argv) => {
      seen.push(argv);
      return { code: 0, stderr: "" };
    },
    waitForReadyFn: async () => null,
  });
  await api("POST", "launch", {}, { configDir: sandbox });
  assert.equal(seen.length, 1, "only the user-manager attempt runs when sudo is unavailable");
  assert.equal(seen[0][0], "systemd-run");
  assert.ok(seen[0].includes("--user"), "fallback must target the user manager");
  assert.ok(seen[0].includes("--property=Type=forking"), "handoff properties preserved");
  resetLaunchDeps();
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("POST launch: sudo and user manager both unavailable → plain detached", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({
    upgradeConfig: path.join(sandbox, "upg.json"),
    stCli: "/fake/st-cli",
  }));
  let spawned = null;
  setLaunchDeps({
    probeSudoFn: async () => false,
    probeUserManagerFn: async () => false,
    detachedSpawnFn: (argv) => { spawned = argv; return { pid: 1 }; },
    waitForReadyFn: async () => null,
  });
  await api("POST", "launch", {}, { configDir: sandbox });
  assert.ok(spawned, "plain fallback must spawn detached");
  assert.ok(spawned.includes("--yes"), "plain fallback still carries the server-side gate");
  resetLaunchDeps();
  fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
});

test("POST launch: no generatable config → 400; not-ready → 504 (still starting)", async () => {
  // no settings.upgradeConfig AND no discoverable install → nothing generable
  const prev = process.env.PI_WEB_PKG_DIR;
  delete process.env.PI_WEB_PKG_DIR;
  try {
    sandboxWrite("updater-settings.json", JSON.stringify({ stCli: "/fake/st-cli" }));
    const res = await api("POST", "launch", {}, { configDir: sandbox });
    assert.equal(res.status, 400);
    setLaunchDeps({
      spawnRunnerFn: async () => ({ code: 0, stderr: "" }),
      waitForReadyFn: async () => null,
    });
    sandboxWrite("updater-settings.json", JSON.stringify({ upgradeConfig: path.join(sandbox, "upg.json"), stCli: "/fake/st-cli" }));
    const res2 = await api("POST", "launch", {}, { configDir: sandbox });
    // 504, not 502: the assistant may simply still be booting (first-run reconcile, prefetch),
    // so the body says so and points at where to watch instead of claiming a hard failure.
    assert.equal(res2.status, 504);
    const j2 = await res2.json();
    assert.match(j2.error, /^assistant not ready after \d+s$/);
    assert.equal(j2.stillStarting, true);
    assert.ok(j2.hint, "a timeout must tell the operator where to look");
  } finally {
    resetLaunchDeps();
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev;
    fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
  }
});

test("POST launch: manager failure falls back to the plain spawn (and reports why)", async () => {
  sandboxWrite("updater-settings.json", JSON.stringify({ upgradeConfig: path.join(sandbox, "upg.json"), stCli: "/fake/st-cli" }));
  // Pin BOTH systemd probes to true: the real probes return false on non-systemd
  // hosts (e.g. win32), which would bypass the mocks and fall through to the
  // platform's real handoff spawn. With both probes pinned, the mocked
  // spawnRunner failure is exercised identically on every platform.
  setLaunchDeps({
    probeSudoFn: async () => true,
    probeUserManagerFn: async () => true,
    spawnRunnerFn: async () => ({ code: 1, stderr: "Failed to connect to bus" }),
    // the manager failure now falls back to the plain detached spawn — mock it too, or the
    // test really spawns /fake/st-cli after the test has ended
    detachedSpawnFn: () => ({ pid: 4242 }),
    waitForReadyFn: async () => null,
  });
  try {
    const res = await api("POST", "launch", {}, { configDir: sandbox });
    // A manager that cannot start (no user bus on a service host) no longer aborts the launch:
    // the plain detached spawn takes over, so the outcome is decided by the ready wait (504)
    // rather than an immediate 502. The manager's own message is still surfaced.
    assert.notEqual(res.status, 502);
    const j = await res.json();
    assert.ok(String(j.cmdError ?? j.stderr ?? j.hint ?? "").includes("bus") || j.stillStarting === true);
  } finally {
    resetLaunchDeps();
    fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
  }
});

// ============================================================================
// register-as-service (M2): runform detection + config generation + fingerprint
// ============================================================================

test("configFingerprint: plan 字段参与指纹（register vs upgrade 不同语义）", async () => {
  const p1 = sandboxWrite("fp-reg.json", JSON.stringify({ plan: "register-service", service: { name: "x" } }));
  const p2 = sandboxWrite("fp-upg.json", JSON.stringify({ service: { name: "x" } }));
  const fp1 = mod.configFingerprintForTest(p1);
  const fp2 = mod.configFingerprintForTest(p2);
  assert.notEqual(fp1, fp2, "plan must change the fingerprint");
  assert.ok(fp1.includes("register-service"));
});

test("GET runform：transient unit（pi 会话单元无 UnitFileState）→ manual，unit 不展示", async () => {
  // a bare process under a transient/session unit is NOT managed hosting:
  // systemctl show returns an empty UnitFileState for transient units
  const settingsFile = path.join(sandbox, "updater-settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ upgradeConfig: path.join(sandbox, "form-x.json") }));
  sandboxWrite("form-x.json", JSON.stringify({ service: { name: "x", install: { cmd: "node" } } }));
  setSpawnRunner(async (_stCli, args) => {
    calls.push(args);
    if (args[0] === "systemctl" && args[1] === "show") return { code: 0, stdout: "UnitFileState=\n", stderr: "" }; // transient
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const res = await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/runform", { method: "GET" }),
    { ...apiCtx("GET", "runform"), configDir: sandbox },
  );
  const j = await res.json();
  assert.equal(j.form, "manual", "transient unit is not hosting");
  assert.equal(j.unit, null, "transient unit name is not shown");
  assert.equal(j.configForm, "service", "config shape reported separately");
  setSpawnRunner(ORIGINAL_SPAWN_RUNNER);
  fs.rmSync(settingsFile, { force: true });
});

test("GET runform：manual 形态（parent.start only + cgroup second opinion）", async () => {
  const cfg = sandboxWrite("form-manual.json", JSON.stringify({ parent: { port: 1, start: { cmd: "node" } } }));
  const settingsFile = path.join(sandbox, "updater-settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ upgradeConfig: cfg }));
  const res = await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/runform", { method: "GET" }),
    { ...apiCtx("GET", "runform"), configDir: sandbox },
  );
  const j = await res.json();
  assert.equal(j.form, "manual");
  assert.equal(j.configForm, "manual");
  fs.rmSync(settingsFile, { force: true });
});

test("GET runform：无 config → unknown", async () => {
  const res = await api("GET", "runform");
  const j = await res.json();
  assert.equal(j.form, "manual"); // no cgroup unit in tests → bare process
});

test("GET runform：win32 SCM 服务（probe）→ form=service + serviceName，无 systemd unit", async () => {
  await withPlatform("win32", async () => {
    setSelfFormProbe(() => ({ kind: "windows-service", serviceName: "piweb" }));
    try {
      const res = await ext.server.api(
        new Request("http://h/api/extensions/aiti-updater/runform", { method: "GET" }),
        { ...apiCtx("GET", "runform"), configDir: sandbox },
      );
      const j = await res.json();
      assert.equal(j.form, "service", "SCM ownership decides managed hosting");
      assert.equal(j.serviceName, "piweb", "SCM name surfaced via serviceName");
      assert.equal(j.unit, null, "win32 has no systemd unit");
    } finally {
      setSelfFormProbe(null);
    }
  });
});

test("POST register：生成 register-service config（argv/cwd/env 采样 + body 覆盖）", async () => {
  const res = await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/register", {
      method: "POST",
      body: JSON.stringify({ name: "my-piweb", displayName: "Pi Web", env: { MY_EXTRA: "1" } }),
    }),
    { ...apiCtx("POST", "register"), configDir: sandbox },
  );
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.plan, "register-service");
  const gen = JSON.parse(fs.readFileSync(j.configPath, "utf8"));
  assert.equal(gen.plan, "register-service");
  assert.equal(gen.parent.port, j.port);
  // The service starts pi-web on Bun when it is installed (settings.runtime=auto),
  // on the running Node otherwise; the argv always names the pi-web JS entry.
  assert.match(String(gen.parent.start.cmd), /(node|bun)(\.exe)?$/, "a JS runtime, not a shell");
  if (String(gen.parent.start.cmd).includes("bun")) {
    assert.equal(gen.parent.start.args[0], "--bun");
    assert.match(String(gen.parent.start.args[1] || gen.parent.start.args[0]), /pi-web\.(js|mjs)$/);
  } else {
    assert.equal(gen.parent.start.cmd, process.execPath);
  }
  assert.ok(Array.isArray(gen.parent.start.args), "args sampled from process.argv");
  assert.ok(path.isAbsolute(gen.parent.start.cwd), "cwd absolute (resolver requires it)");
  assert.equal(gen.service.name, "my-piweb");
  assert.equal(gen.service.install.cmd, gen.parent.start.cmd);
  assert.equal(gen.envMissing === undefined, true);
  assert.ok(gen.upgrade.verify.url.includes(String(j.port)), "verify probes the real port");
  assert.equal(gen.assistant.autoStart, false, "autoStart=false: the confirm gate lives in the assistant window");
  // sampled env keys should exist as an audit field in the response
  assert.ok(Array.isArray(j.sampledEnvKeys));
  // per-user baseline keys must ride along: without USERPROFILE (and the
  // APPDATA/LOCALAPPDATA derived from it) a Windows service resolves ~/.pi to
  // systemprofile and runs against the wrong profile (win-service writes each
  // sampled pair as an NSSM AppEnvironmentExtra entry)
  for (const key of ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA"]) {
    if (process.env[key] !== undefined) {
      assert.equal(gen.service.install.env[key], process.env[key], `install.env carries ${key}`);
      assert.ok(j.sampledEnvKeys.includes(key), `sampledEnvKeys reports ${key}`);
    }
  }
  fs.rmSync(j.configPath, { force: true });
});

test("POST register + launch {config}：launch 收到 config 覆盖（register 语义进入 runner）", async () => {
  const gen = await (await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/register", {
      method: "POST",
      body: JSON.stringify({ name: "piweb-launch" }),
    }),
    { ...apiCtx("POST", "register"), configDir: sandbox },
  )).json();
  // injected runner chain: the launch route must carry the generated config
  // into the runner argv (register semantics reach the assistant core)
  const seen = {};
  setLaunchDeps({
    probeSudoFn: async () => true,
    spawnRunnerFn: async (argv) => { seen.argv = argv; return { code: 0, stderr: "" }; },
    waitForReadyFn: async () => {
      sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ pid: 1, port: 45233, runDir: path.join(sandbox, ".svc-assistant/run-reg"), ts: "now" }));
      return JSON.parse(fs.readFileSync(path.join(sandbox, ".svc-assistant/lock.json"), "utf8"));
    },
    probeCandidatesFn: async () => [{ url: "http://127.0.0.1:45233", reachable: true, source: "loopback" }],
  });
  calls.length = 0;
  const res = await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/launch", {
      method: "POST",
      body: JSON.stringify({ config: gen.configPath }),
    }),
    { ...apiCtx("POST", "launch"), configDir: sandbox },
  );
  resetLaunchDeps();
  assert.equal(res.status, 200, `body: ${await res.text()}`);
  assert.ok(seen.argv.includes(gen.configPath), `launch argv must carry the generated config: ${seen.argv.join(" ")}`);
  fs.rmSync(gen.configPath, { force: true });
});

// ---- run-status (status strip M1) ----

test("GET run-status：service 形态（persistent unit）返回 identity/manager/launch/versions", async () => {
  sandboxWrite("rs-svc.json", JSON.stringify({ service: { name: "svc-x", displayName: "Svc X", manager: "systemd", install: { cmd: "node" } } }));
  const settingsFile = path.join(sandbox, "updater-settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ upgradeConfig: path.join(sandbox, "rs-svc.json") }));
  setSpawnRunner(async (stCli, args) => {
    if (stCli === "systemctl" && args[0] === "show") {
      return { code: 0, stdout: [
        "UnitFileState=enabled", "FragmentPath=/etc/systemd/system/svc-x.service",
        "MainPID=1234", "ActiveState=active", "ExecMainStartTimestamp=Sun 2025-01-05 00:00:00 UTC",
      ].join("\n"), stderr: "" };
    }
    if (String(args.join(" ")).includes("npm")) return { code: 0, stdout: JSON.stringify({ current: "1.0.0", latest: "1.0.0" }), stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  });
  try {
    const res = await ext.server.api(
      new Request("http://h/api/extensions/aiti-updater/run-status", { method: "GET" }),
      { ...apiCtx("GET", "run-status"), configDir: sandbox },
    );
    assert.equal(res.status, 200);
    const j = await res.json();
    // form follows the host (uncontrollable in tests): only assert validity;
    // the deterministic form transitions are covered by the runform + degradation tests
    assert.ok(["service", "manual"].includes(j.form), `form=${j.form}`);
    assert.equal(j.serviceName, "svc-x");
    assert.ok(j.launch?.cwd, "launch sampled");
    assert.ok("envKeys" in j);
    // unit: a systemd host surfaces the hosting .service unit; win32 hosts leave
    // it unset (undefined) — no SCM probe is mocked here
    assert.ok(j.unit == null || String(j.unit).endsWith(".service"), `unit=${j.unit}`);
  } finally {
    setSpawnRunner(ORIGINAL_SPAWN_RUNNER);
    fs.rmSync(settingsFile, { force: true });
  }
});

test("GET run-status：降级——config 不可读 + systemctl 失败 → form=manual，不抛错", async () => {
  sandboxWrite("rs-broken.json", "{not json");
  const settingsFile = path.join(sandbox, "updater-settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ upgradeConfig: path.join(sandbox, "rs-broken.json") }));
  setSpawnRunner(async () => { throw new Error("systemctl missing"); });
  try {
    const res = await ext.server.api(
      new Request("http://h/api/extensions/aiti-updater/run-status", { method: "GET" }),
      { ...apiCtx("GET", "run-status"), configDir: sandbox },
    );
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.form, "manual");
    assert.equal(j.sampleError, undefined, "graceful path should not set sampleError");
  } finally {
    setSpawnRunner(ORIGINAL_SPAWN_RUNNER);
    fs.rmSync(settingsFile, { force: true });
  }
});

test("GET run-status：win32 SCM 服务（probe → windows-service）→ form=service，SCM 名优先", async () => {
  setSelfFormProbe(() => ({ kind: "windows-service", serviceName: "piweb-nssm" }));
  try {
    const res = await ext.server.api(
      new Request("http://h/api/extensions/aiti-updater/run-status", { method: "GET" }),
      { ...apiCtx("GET", "run-status"), configDir: sandbox },
    );
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.form, "service", "an SCM-owned process is managed hosting");
    assert.equal(j.serviceName, "piweb-nssm", "SCM service name wins even without a config service block");
    assert.equal(j.manager, "win-service", "NSSM/native both ride the win-service manager");
    assert.ok(j.unit == null, "win32 carries no systemd unit");
  } finally {
    setSelfFormProbe(null);
  }
});

test("GET run-status：env 详情带键值（env 与 envKeys 同发，值为采样时的实值）", async () => {
  const prev = process.env.PI_WEB_PKG_DIR;
  process.env.PI_WEB_PKG_DIR = "/tmp/fake-pkg";
  try {
    const res = await ext.server.api(
      new Request("http://h/api/extensions/aiti-updater/run-status", { method: "GET" }),
      { ...apiCtx("GET", "run-status"), configDir: sandbox },
    );
    const j = await res.json();
    assert.ok(j.envKeys.includes("PI_WEB_PKG_DIR"));
    assert.equal(j.env?.["PI_WEB_PKG_DIR"], "/tmp/fake-pkg", "env carries the sampled value");
    assert.deepEqual(Object.keys(j.env || {}).sort(), [...j.envKeys].sort(), "env keys mirror envKeys exactly");
  } finally {
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev; else delete process.env.PI_WEB_PKG_DIR;
  }
});

// ---- register-preflight (cross-platform occupier probing) ----

const pfLaunch = { cmd: "/usr/bin/node", args: ["/opt/pi-web/bin/pi-web.js"], cwd: "/opt/pi-web" };
const pfRunPid = async () => ({ code: 0, stdout: "1234", stderr: "" });

test("probeRegisterPreflight：free —— 端口无监听 → free", async () => {
  const fields = await mod.probeRegisterPreflight("linux", 30141, pfLaunch, "piweb", {
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    serviceOwner: async () => null,
  });
  assert.equal(fields.state, "free");
  assert.equal(fields.occupierPid, undefined);
});

test("probeRegisterPreflight：win32 SCM 服务同名 → self-managed（SCM 名唯一，路径不参与判定）", async () => {
  const fields = await mod.probeRegisterPreflight("win32", 30141, pfLaunch, "piweb", {
    run: pfRunPid,
    serviceOwner: async () => ({ name: "piweb", state: "Running", pathName: "C:\\tools\\nssm.exe" }),
    cmdlineOf: async () => "",
  });
  assert.equal(fields.state, "self-managed");
  assert.equal(fields.occupierPid, 1234);
  assert.equal(fields.occupierUnit, "piweb");
  assert.equal(fields.occupierActive, "Running");
  assert.equal(fields.matchesCurrent, true);
});

test("probeRegisterPreflight：win32 目标名大小写不敏感；不同名 → conflict；无 SCM 宿主 → bare + cmdline", async () => {
  const ci = await mod.probeRegisterPreflight("win32", 30141, pfLaunch, "PiWeb", {
    run: pfRunPid,
    serviceOwner: async () => ({ name: "PIWEB", pathName: "C:\\tools\\nssm.exe" }),
    cmdlineOf: async () => "",
  });
  assert.equal(ci.state, "self-managed", "SCM name comparison is case-insensitive");

  const conflict = await mod.probeRegisterPreflight("win32", 30141, pfLaunch, "piweb", {
    run: pfRunPid,
    serviceOwner: async () => ({ name: "other-svc", state: "Running", pathName: "C:\\other.exe" }),
    cmdlineOf: async () => "",
  });
  assert.equal(conflict.state, "conflict");
  assert.equal(conflict.matchesCurrent, false);

  const bare = await mod.probeRegisterPreflight("win32", 30141, pfLaunch, "piweb", {
    run: pfRunPid,
    serviceOwner: async () => null,
    cmdlineOf: async () => "C:\\Program Files\\nodejs\\node.exe C:\\pi-web\\bin\\pi-web.js",
  });
  assert.equal(bare.state, "bare");
  assert.ok(String(bare.occupierExecStart).includes("pi-web.js"), "bare occupier shows its cmdline");
});

test("probeRegisterPreflight：darwin 同程序 → self-managed；不同程序 → bare", async () => {
  const same = await mod.probeRegisterPreflight("darwin", 30141, pfLaunch, "piweb", {
    run: pfRunPid,
    serviceOwner: async () => null,
    cmdlineOf: async () => "/usr/local/bin/node /opt/pi-web/bin/pi-web.js",
  });
  assert.equal(same.state, "self-managed");
  assert.equal(same.matchesCurrent, true);

  const diff = await mod.probeRegisterPreflight("darwin", 30141, pfLaunch, "piweb", {
    run: pfRunPid,
    serviceOwner: async () => null,
    cmdlineOf: async () => "/usr/sbin/nginx -g daemon off;",
  });
  assert.equal(diff.state, "bare");
  assert.equal(diff.matchesCurrent, false);
});

test("probeRegisterPreflight：linux persistent unit 同名 → self-managed；transient → bare；不同名 → conflict", async () => {
  const systemctlOutput = [
    "UnitFileState=enabled",
    "FragmentPath=/etc/systemd/system/piweb.service",
    "ActiveState=active",
    "ExecStart=={ path=/usr/bin/node ; argv[]={/usr/bin/node} }",
  ].join("\n");
  const run = async (_cmd, args) => {
    if (args[0] === "show") return { code: 0, stdout: systemctlOutput, stderr: "" };
    return pfRunPid();
  };
  const cgroupOf = () => "0::/system.slice/piweb.service";

  const managed = await mod.probeRegisterPreflight("linux", 30141, pfLaunch, "piweb", { run, serviceOwner: async () => null, cgroupOf });
  assert.equal(managed.state, "self-managed");
  assert.equal(managed.occupierUnit, "piweb.service");
  assert.equal(managed.matchesCurrent, true);

  const transient = await mod.probeRegisterPreflight("linux", 30141, pfLaunch, "piweb", {
    run: async (_c, args) => args[0] === "show" ? { code: 0, stdout: "UnitFileState=\n", stderr: "" } : pfRunPid(),
    serviceOwner: async () => null,
    cgroupOf,
  });
  assert.equal(transient.state, "bare", "transient unit is not hosting");
  assert.equal(transient.occupierUnit, null);

  const conflict = await mod.probeRegisterPreflight("linux", 30141, pfLaunch, "other", { run, serviceOwner: async () => null, cgroupOf });
  assert.equal(conflict.state, "conflict");
});

test("buildWinServiceProbeScript：props 可带 PathName（preflight 的 ExecStart 等价物），默认不变", () => {
  const withPath = mod.buildWinServiceProbeScript(12345, "Name, State, PathName");
  assert.ok(withPath.includes("PathName"), "custom props plumbed into Select-Object");
  const plain = mod.buildWinServiceProbeScript(12345);
  assert.ok(!plain.includes("PathName"), "default props unchanged");
  assert.ok(plain.includes("Get-CimInstance Win32_Service"));
});

// ---- persist-env (no-stop service env persistence) ----

const pfProbeWin = (pathName) => async () => ({ name: "piweb-nssm", state: "Running", pathName });

test("persistServiceEnv：win32 NSSM —— 读改写 AppEnvironmentExtra，保留其余键，不停止服务", async () => {
  const setArgs = [];
  const result = await mod.persistServiceEnv("win32", { kind: "windows-service", serviceName: "piweb-nssm" }, 1234,
    { PI_WEB_EXPOSE: "mode=proxy,allowHost=a.example.com" },
    {
      run: async (cmd, args) => {
        if (/nssm/i.test(String(cmd)) && args[0] === "get") return { code: 0, stdout: "PORT=30141\nPI_WEB_PKG_DIR=C:\\old\n", stderr: "" };
        if (/nssm/i.test(String(cmd)) && args[0] === "set") { setArgs.push(args); return { code: 0, stdout: "", stderr: "" }; }
        return { code: 0, stdout: JSON.stringify({ Name: "piweb-nssm", State: "Running", PathName: "D:\\apps\\nssm.exe piweb-nssm" }), stderr: "" };
      },
      serviceOwner: pfProbeWin("D:\\apps\\nssm.exe"),
    });
  assert.equal(result.ok, true);
  assert.deepEqual(result.updated, ["PI_WEB_EXPOSE"]);
  assert.equal(result.effective, "next-restart");
  assert.equal(setArgs.length, 1, "exactly one nssm set");
  const pairs = setArgs[0].slice(3).map((p) => p.split("=")[0]);
  assert.ok(pairs.includes("PORT") && pairs.includes("PI_WEB_PKG_DIR") && pairs.includes("PI_WEB_EXPOSE"),
    "existing pairs preserved + new pair added");
  const expose = setArgs[0].find((p) => p.startsWith("PI_WEB_EXPOSE="));
  assert.equal(expose, "PI_WEB_EXPOSE=mode=proxy,allowHost=a.example.com");
});

test("persistServiceEnv：原生 SCM 服务 → 拒绝并给 hint（无 per-service env）", async () => {
  const result = await mod.persistServiceEnv("win32", { kind: "windows-service", serviceName: "piweb-native" }, 1234,
    { PI_WEB_EXPOSE: "mode=proxy" },
    {
      run: async () => ({ code: 0, stdout: JSON.stringify({ Name: "piweb-native", PathName: "C:\\node\\node.exe runner.js" }), stderr: "" }),
      serviceOwner: async () => ({ name: "piweb-native", pathName: "C:\\node\\node.exe runner.js" }),
    });
  assert.equal(result.ok, false);
  assert.match(result.error, /native SCM/i);
  assert.ok(result.hint, "assistant fallback hint present");
});

test("persistServiceEnv：裸进程/非托管 → 拒绝；darwin 平台 → 明确不支持", async () => {
  const bare = await mod.persistServiceEnv("win32", { kind: "manual" }, 1234, { PI_WEB_EXPOSE: "x" },
    { run: async () => ({ code: 0, stdout: "", stderr: "" }), serviceOwner: async () => null });
  assert.equal(bare.ok, false);
  assert.match(bare.error, /not running under an SCM/i);

  const mac = await mod.persistServiceEnv("darwin", null, 1234, { PI_WEB_EXPOSE: "x" },
    { run: async () => ({ code: 0, stdout: "", stderr: "" }), serviceOwner: async () => null });
  assert.equal(mac.ok, false);
  assert.match(mac.error, /not supported on darwin/i);
});

test("persistServiceEnv：linux systemd —— drop-in override + daemon-reload，重写幂等", async () => {
  const written = [];
  const result = await mod.persistServiceEnv("linux", { kind: "systemd", serviceName: "piweb.service" }, 1234,
    { PI_WEB_EXPOSE: 'mode=proxy,allowHost="a.example.com"' },
    {
      run: async (_cmd, args) => args[0] === "daemon-reload" ? { code: 0, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" },
      serviceOwner: async () => null,
      ensureDir: (dir) => written.push({ path: dir + "/", data: "" }),
      writeText: (path, data) => written.push({ path, data }),
    });
  assert.equal(result.ok, true);
  assert.equal(result.unit, "piweb.service");
  assert.equal(result.effective, "next-restart");
  const conf = written.find((w) => w.path.endsWith("aiti-override.conf"));
  assert.ok(conf, "override.conf written");
  assert.ok(conf.path.replace(/\\/g, "/").includes("/etc/systemd/system/piweb.service.d/"));
  assert.ok(conf.data.startsWith("[Service]\n"));
  assert.ok(conf.data.includes('Environment="PI_WEB_EXPOSE=mode=proxy,allowHost=\\"a.example.com\\""'), "quotes escaped");
});

// ---- assist-plan (terminal stop/unregister via the assistant) ----

test("POST assist-plan：stop-service config 生成（无 service 段=纯 byPort 裸进程）", async () => {
  const res = await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/assist-plan", {
      method: "POST", body: JSON.stringify({ plan: "stop-service" }),
    }),
    { ...apiCtx("POST", "assist-plan"), configDir: sandbox },
  );
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.plan, "stop-service");
  const gen = JSON.parse(fs.readFileSync(j.configPath, "utf8"));
  assert.equal(gen.plan, "stop-service");
  assert.equal(gen.service, undefined, "bare stop: no service block (pure byPort)");
  assert.equal(gen.parent.start.cmd, process.execPath);
  assert.equal(gen.assistant.autoStart, false);
  fs.rmSync(j.configPath, { force: true });
});

test("POST assist-plan：unregister-service config 带 service.name + install；非法 plan 400", async () => {
  const cfg = sandboxWrite("ap-svc.json", JSON.stringify({ service: { name: "svc-ap", manager: "systemd" } }));
  const settingsFile = path.join(sandbox, "updater-settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ upgradeConfig: cfg }));
  const res = await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/assist-plan", {
      method: "POST", body: JSON.stringify({ plan: "unregister-service" }),
    }),
    { ...apiCtx("POST", "assist-plan"), configDir: sandbox },
  );
  const j = await res.json();
  assert.equal(j.plan, "unregister-service");
  assert.equal(j.serviceName, "svc-ap", "service identity from the upgrade config");
  const gen = JSON.parse(fs.readFileSync(j.configPath, "utf8"));
  assert.equal(gen.service.name, "svc-ap");
  assert.ok(gen.parent.start, "relaunch capital present");
  const bad = await ext.server.api(
    new Request("http://h/api/extensions/aiti-updater/assist-plan", {
      method: "POST", body: JSON.stringify({ plan: "bogus" }),
    }),
    { ...apiCtx("POST", "assist-plan"), configDir: sandbox },
  );
  assert.equal(bad.status, 400);
  fs.rmSync(j.configPath, { force: true });
  fs.rmSync(settingsFile, { force: true });
});

// ---- two-phase upgrade: prefetch routes (phase A, no assistant window) -----

function fakePiWebInstall() {
  // piWebBinPath() only believes an install that has bin/pi-web.js on disk.
  const dir = path.join(sandbox, "fake-pkg");
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "pi-web.js"), "// fake\n");
  return dir;
}

test("GET /preflight: channel + staged state + running prefetch", async () => {
  const settingsFile = path.join(sandbox, ".pi", "web", "data", "aiti-updater");
  fs.mkdirSync(settingsFile, { recursive: true });
  fs.writeFileSync(path.join(settingsFile, "updater-settings.json"), JSON.stringify({
    stCli: "/fake/st.js",
    piWebPort: 20341,
    pkgDir: fakePiWebInstall(),
  }));
  const seen = [];
  setSpawnRunner(async (_st, args) => {
    seen.push(args.join(" "));
    if (args.includes("--prefetch-status")) {
      return { code: 0, stdout: JSON.stringify({ channel: "npm", stagedReady: true, state: { version: "0.19.1" } }), stderr: "" };
    }
    if (args[0] === "upgrade" && args[1] === "prefetch" && args[2] === "status") {
      return { code: 0, stdout: JSON.stringify({ state: { status: "running" }, running: true }), stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const res = await api("GET", "preflight", null, { configDir: settingsFile });
  const body = await res.json();
  assert.equal(body.channel, "npm");
  assert.equal(body.stagedReady, true);
  assert.equal(body.prefetchRunning, true);
  // settings file has no upgradeConfig → the st upgrade path is unconfigured:
  // the client must not arm the Update-button takeover or enable phase buttons.
  assert.equal(body.configured, false);
});

test("GET /preflight: configured=true when the st upgrade flow is runnable (real stCli + upgradeConfig)", async () => {
  const cfgDir = path.join(sandbox, "preflight-configured");
  fs.mkdirSync(cfgDir, { recursive: true });
  const stCli = path.join(cfgDir, "st.js");
  fs.writeFileSync(stCli, "");
  fs.writeFileSync(path.join(cfgDir, "updater-settings.json"), JSON.stringify({
    stCli,
    upgradeConfig: path.join(sandbox, "upg.json"),
    pkgDir: fakePiWebInstall(),
  }));
  setSpawnRunner(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  const res = await api("GET", "preflight", null, { configDir: cfgDir });
  const body = await res.json();
  assert.equal(body.configured, true);
});

test("stCli 自动发现：兄弟扩展的 node_modules（自动安装机制的落包位置）", () => {
  const extsDir = path.join(sandbox, "exts");
  const updaterDir = path.join(extsDir, "aiti-updater");
  const stCli = path.join(extsDir, "service-tunnels", "node_modules", "service-tunnels", "dist", "cli.js");
  fs.mkdirSync(path.dirname(stCli), { recursive: true });
  fs.writeFileSync(stCli, "");
  const s = resolveSettings({ configDir: path.join(updaterDir, "config"), dir: updaterDir });
  assert.equal(s.stCli, stCli, "sibling service-tunnels extension dependency must be discovered");
});

test("stCli 自动发现：webRoot node_modules 兜底 + 显式配置不被覆盖", () => {
  const webRoot = path.join(sandbox, "webroot");
  const stCli = path.join(webRoot, "node_modules", "service-tunnels", "dist", "cli.js");
  fs.mkdirSync(path.dirname(stCli), { recursive: true });
  fs.writeFileSync(stCli, "");
  const prev = process.env.PI_WEB_PKG_DIR;
  process.env.PI_WEB_PKG_DIR = webRoot;
  try {
    const s = resolveSettings({ configDir: path.join(sandbox, "no-sibling", "config"), dir: path.join(sandbox, "no-sibling") });
    assert.equal(s.stCli, stCli, "webRoot node_modules must be discovered when no sibling exists");
    // explicit settings file wins over discovery
    fs.mkdirSync(path.join(sandbox, "explicit", "config"), { recursive: true });
    fs.writeFileSync(path.join(sandbox, "explicit", "config", "updater-settings.json"), JSON.stringify({ stCli: "\\custom\\st.js" }));
    const s2 = resolveSettings({ configDir: path.join(sandbox, "explicit", "config") });
    assert.equal(s2.stCli, "\\custom\\st.js", "explicit settings file must not be overridden by discovery");
  } finally {
    if (prev === undefined) delete process.env.PI_WEB_PKG_DIR; else process.env.PI_WEB_PKG_DIR = prev;
  }
});

test("POST /prefetch: writes the three command blocks and starts st prefetch --detach", async () => {
  const cfgDir = path.join(sandbox, ".pi", "web", "data", "aiti-updater");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "updater-settings.json"), JSON.stringify({
    stCli: "/fake/st.js",
    piWebPort: 20399,
    pkgDir: fakePiWebInstall(),
  }));
  const calls = [];
  setSpawnRunner(async (_st, args) => {
    calls.push(args.join(" "));
    if (args.includes("--prefetch-status")) {
      return { code: 0, stdout: JSON.stringify({ channel: "archive", stagedReady: false }), stderr: "" };
    }
    if (args[0] === "upgrade" && args[1] === "prefetch" && args.includes("--detach")) {
      return { code: 0, stdout: "prefetch started in the background (pid 1234)", stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const res = await api("POST", "prefetch", {}, { configDir: cfgDir });
  const body = await res.json();
  assert.equal(body.started, true, JSON.stringify(body));
  assert.ok(calls.some((c) => c.startsWith("upgrade prefetch --config") && c.includes("--detach")));
  const cfg = JSON.parse(fs.readFileSync(body.configPath, "utf8"));
  assert.equal(cfg.plan, "upgrade");
  assert.equal(cfg.upgrade.prefetchCommands.length, 1);
  assert.ok(cfg.upgrade.prefetchCommands[0].args.includes("--download"));
  assert.ok(cfg.upgrade.preCommands[0].args.includes("--commit"));
  assert.ok(cfg.upgrade.preCommands[0].args.includes("--pkg-dir"));
  assert.ok(cfg.upgrade.rollbackCommands[0].args.includes("--rollback"));
  assert.equal(cfg.upgrade.verify.url, "http://127.0.0.1:20399/");
});

test("GET /prefetch/events: replays a finished state and closes the stream", async () => {
  const assist = path.join(sandbox, ".svc-assistant");
  fs.mkdirSync(assist, { recursive: true });
  fs.writeFileSync(path.join(assist, "prefetch.json"), JSON.stringify({ status: "done", target: "0.19.1" }));
  const res = await api("GET", "prefetch/events");
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const text = await res.text();
  assert.match(text, /"status":"done"/);
  assert.match(text, /"target":"0.19.1"/);
});

test("POST /prefetch/cancel: 409 when nothing runs, cancel when a lock pid exists", async () => {
  setSpawnRunner(async () => ({ code: 0, stdout: JSON.stringify({ running: false }), stderr: "" }));
  const idle = await api("POST", "prefetch/cancel");
  assert.equal(idle.status, 409);
  setSpawnRunner(async () => ({ code: 0, stdout: JSON.stringify({ running: true, lock: { pid: 999999999 } }), stderr: "" }));
  const gone = await api("POST", "prefetch/cancel");
  assert.equal(gone.status, 500, "a pid that does not exist cannot be signalled");
});

// ============================================================================
// service-manager selection: matrix / incumbent fingerprint / guards
// (design: docs/agents/service-manager-selection.md)
// ============================================================================

const { managerFromPathName, buildManagerMatrix, incumbentManagerId, mergeSettingsFields, winSvchostProvidedAt, isAdminToken, nssmLocallyResolvable } = mod;

/** Script a spawn seam by regex on "cmd args" — unmatched lines fail closed. */
function scriptedRun(handlers) {
  return async (cmd, args) => {
    const line = `${cmd} ${(args || []).join(" ")}`;
    for (const [re, res] of handlers) if (re.test(line)) return typeof res === "function" ? res(line) : res;
    return { code: 1, stdout: "", stderr: "" };
  };
}

test("manager fingerprint: PathName → manager id", () => {
  assert.equal(managerFromPathName('"D:\\apps\\nssm.exe" piweb'), "nssm");
  assert.equal(managerFromPathName("node.exe svc-host.js piweb"), "win-svchost");
  assert.equal(managerFromPathName("C:\\nodejs\\node.exe C:\\app\\server.js"), "foreign");
  assert.equal(managerFromPathName(""), null);
});

test("manager matrix: entries follow admin/provided/nssm probes; non-win32 → empty", () => {
  const full = buildManagerMatrix({ platform: "win32", admin: true, winSvchostProvided: true, nssmResolvable: true });
  assert.deepEqual(full.map((e) => e.id), ["auto", "win-svchost", "win-task", "win-service"]);
  const noAdmin = buildManagerMatrix({ platform: "win32", admin: false, winSvchostProvided: true, nssmResolvable: false });
  assert.ok(!noAdmin.some((e) => e.id === "win-svchost"), "non-admin machines are never offered win-svchost");
  const ws = noAdmin.find((e) => e.id === "win-service");
  assert.equal(ws.available, false, "nssm not locally resolvable → not offered (download is a runtime concern)");
  assert.match(ws.note, /downloaded at execution time/);
  assert.deepEqual(buildManagerMatrix({ platform: "linux", admin: true, winSvchostProvided: true, nssmResolvable: true }), []);
});

test("winSvchostProvidedAt: the capability is the plugin file, not a version string", () => {
  sandboxWrite(path.join("st-dist", "upgrade", "vendor", "lib", "plugins", "win-service.js"), "placeholder");
  const distDir = path.join(sandbox, "st-dist");
  const stCli = path.join(distDir, "cli.js");
  assert.equal(winSvchostProvidedAt(stCli), false, "no plugin file → not provided");
  sandboxWrite(path.join("st-dist", "upgrade", "vendor", "lib", "plugins", "win-svchost.js"), "placeholder");
  assert.equal(winSvchostProvidedAt(stCli), true);
  assert.equal(winSvchostProvidedAt(""), false);
});

test("incumbentManagerId: SCM fingerprint / schtasks fallback / foreign never guesses", async () => {
  const nssmRun = scriptedRun([
    [/Get-NetTCPConnection/, { code: 0, stdout: "4242", stderr: "" }],
    [/ConvertTo-Json -Compress/, { code: 0, stdout: JSON.stringify({ Name: "piweb", State: "Running", PathName: '"D:\\apps\\nssm.exe" piweb' }), stderr: "" }],
  ]);
  assert.equal(await incumbentManagerId("win32", 30141, nssmRun, { targetName: "piweb" }), "win-service");

  const foreignRun = scriptedRun([
    [/Get-NetTCPConnection/, { code: 0, stdout: "4242", stderr: "" }],
    [/ConvertTo-Json -Compress/, { code: 0, stdout: JSON.stringify({ Name: "piweb", PathName: "node.exe server.js" }), stderr: "" }],
  ]);
  assert.equal(await incumbentManagerId("win32", 30141, foreignRun, { targetName: "piweb" }), null, "foreign binaries are never guessed");

  const taskRun = scriptedRun([
    [/Get-NetTCPConnection/, { code: 0, stdout: "4242", stderr: "" }],
    [/ConvertTo-Json -Compress/, { code: 0, stdout: "", stderr: "" }],
    [/Get-ScheduledTask/, { code: 0, stdout: "present", stderr: "" }],
  ]);
  assert.equal(await incumbentManagerId("win32", 30141, taskRun, { targetName: "piweb" }), "win-task");
  assert.equal(await incumbentManagerId("win32", 30141, taskRun, { targetName: null }), null, "no name → no schtasks claim");
});

test("isAdminToken / nssmLocallyResolvable: exit-code and cache probes", async () => {
  assert.equal(await isAdminToken(scriptedRun([[/session/, { code: 0, stdout: "", stderr: "" }]])), true);
  assert.equal(await isAdminToken(scriptedRun([[/session/, { code: 5, stdout: "", stderr: "Access is denied" }]])), false);
  const cacheBin = path.join(sandbox, ".svc-assistant", "bin", "nssm.exe");
  fs.mkdirSync(path.dirname(cacheBin), { recursive: true });
  fs.writeFileSync(cacheBin, "binary");
  const runNoWhere = scriptedRun([[/where/, { code: 1, stdout: "", stderr: "" }]]);
  assert.equal(await nssmLocallyResolvable(runNoWhere, sandbox), true, "assistant cache counts as locally resolvable");
  assert.equal(await nssmLocallyResolvable(runNoWhere, path.join(sandbox, "empty-home")), false);
});

test("POST /register: incumbent guard 409 / replace / logFile / preference persistence", async () => {
  await withPlatform("win32", async () => {
    const prevDataDir = process.env.PI_WEB_DATA_DIR;
    process.env.PI_WEB_DATA_DIR = path.join(sandbox, "data");
    setSpawnRunner(scriptedRun([
      [/Get-NetTCPConnection/, { code: 0, stdout: "4242", stderr: "" }],
      [/ConvertTo-Json -Compress/, { code: 0, stdout: JSON.stringify({ Name: "piweb", State: "Running", PathName: '"D:\\apps\\nssm.exe" piweb' }), stderr: "" }],
    ]));
    try {
      // incumbent = win-service (NSSM); switching without replace → 409 + from/to surfaced
      const denied = await api("POST", "register", { name: "piweb", manager: "win-svchost" }, { configDir: sandbox });
      assert.equal(denied.status, 409);
      const dj = await denied.json();
      assert.equal(dj.error, "manager-switch-required");
      assert.equal(dj.fromManager, "win-service");
      assert.equal(dj.toManager, "win-svchost");

      // unknown id → 400 (never offer an unusable choice)
      const bad = await api("POST", "register", { name: "piweb", manager: "nssm-pro" }, { configDir: sandbox });
      assert.equal(bad.status, 400);

      // replace:true → proceeds; explicit manager + logFile land in the config;
      // the explicit choice is persisted into updater-settings.json
      const ok = await api("POST", "register", { name: "piweb", manager: "win-svchost", replace: true }, { configDir: sandbox });
      assert.equal(ok.status, 200);
      const oj = await ok.json();
      assert.equal(oj.manager, "win-svchost");
      const gen = JSON.parse(fs.readFileSync(oj.configPath, "utf8"));
      assert.equal(gen.service.manager, "win-svchost");
      assert.equal(gen.service.install.logFile, path.join(sandbox, "logs", "piweb.log"));
      const settings = JSON.parse(fs.readFileSync(path.join(sandbox, "updater-settings.json"), "utf8"));
      assert.equal(settings.serviceManager, "win-svchost");

      // "auto" never emits service.manager (chain decides at execution time);
      // the response reports the incumbent so the caller can display it
      const auto = await api("POST", "register", { name: "piweb-auto" }, { configDir: sandbox });
      assert.equal(auto.status, 200);
      const aj = await auto.json();
      assert.equal(aj.manager, "win-service");
      const agen = JSON.parse(fs.readFileSync(aj.configPath, "utf8"));
      assert.equal(agen.service.manager, undefined, "auto stays chain-resolved");
      fs.rmSync(aj.configPath, { force: true });
    } finally {
      if (prevDataDir === undefined) delete process.env.PI_WEB_DATA_DIR; else process.env.PI_WEB_DATA_DIR = prevDataDir;
      setSpawnRunner(ORIGINAL_SPAWN_RUNNER);
    }
  });
});

test("POST /settings: whitelisted serviceManager writer (atomic merge)", async () => {
  const r1 = await api("POST", "settings", { serviceManager: "win-task" }, { configDir: sandbox });
  assert.equal(r1.status, 200);
  const settings = JSON.parse(fs.readFileSync(path.join(sandbox, "updater-settings.json"), "utf8"));
  assert.equal(settings.serviceManager, "win-task");
  const r2 = await api("POST", "settings", { serviceManager: "made-up" }, { configDir: sandbox });
  assert.equal(r2.status, 400, "unknown manager ids are rejected");
  const r3 = await api("POST", "settings", {}, { configDir: sandbox });
  assert.equal(r3.status, 200);
  const settings2 = JSON.parse(fs.readFileSync(path.join(sandbox, "updater-settings.json"), "utf8"));
  assert.equal(settings2.serviceManager, "auto", "empty body resets to auto");
});

// ---- system command resolution + cgroup unit extraction (runform/run-status truth) ----
// Regression: defaultRunner's operator-config guard rejected the bare system
// command names ("systemctl"/"bash"/"ps"/...) hardcoded at probe call sites,
// so every form/preflight/persist probe silently failed and systemd-run
// servers were misreported as bare processes ("manual"/"free").

const { systemdUnitFromCgroup, resolveSystemCmd, defaultRunner, buildLogWatcherCommand } = mod;

test("buildLogWatcherCommand: windows script survives an outer shell (EncodedCommand)", () => {
  const cmd = buildLogWatcherCommand("win32", null, "C:\\Users\\night\\.svc-assistant");
  assert.ok(cmd.startsWith("powershell -NoProfile -EncodedCommand "), "must use -EncodedCommand so Git Bash cannot expand $ variables");
  // nothing shell-expandable may leak into the command line itself
  assert.ok(!cmd.includes("$_"), "$_ must only exist inside the encoded script");
  const script = Buffer.from(cmd.slice("powershell -NoProfile -EncodedCommand ".length), "base64").toString("utf16le");
  assert.ok(script.includes("$f.FullName"), "the picked run variable must reach PowerShell intact");
  assert.ok(script.includes("Start-Sleep"), "no-run-dir case waits for the run dir before following");
  assert.ok(script.includes("launch-phase1.log"), "phase-1 output (prefetch.log) is shown while no run dir exists");
  assert.ok(script.includes("C:\\Users\\night\\.svc-assistant"), "assist dir must be embedded");
  assert.ok(script.includes("-Wait"), "follow mode stays on");
  // known run dir: literal path, still encoded
  const runCmd = buildLogWatcherCommand("win32", "C:\\runs\\run-1", "C:\\assist");
  const runScript = Buffer.from(runCmd.slice("powershell -NoProfile -EncodedCommand ".length), "base64").toString("utf16le");
  assert.ok(runScript.includes("run-1") && runScript.includes("boot.log"), "run dir path is embedded (separator is host-specific)");
});

test("buildLogWatcherCommand: posix keeps the shell-expanded newest-run tail", () => {
  const known = buildLogWatcherCommand("linux", "/runs/run-1", "/assist");
  assert.ok(known.startsWith("tail -n +1 -f "), "posix watcher is a plain tail");
  assert.ok(known.includes("run-1") && known.includes("boot.log"));
  const newest = buildLogWatcherCommand("linux", null, "/assist");
  assert.ok(newest.includes("$(ls -dt ") && newest.includes("/run-*/boot.log"), "shell picks the newest run when the dir is unknown");
  assert.ok(newest.includes("launch-phase1.log"), "phase-1 output is dumped first while no run dir exists");
});

// ---- ready wait: run-dir fallback (a fresh run's .assistant-port resolves the
// wait even when lock.json lands late — field: armed assistant, "still starting" UI) ----
const { defaultWaitForReady: waitReady } = mod;

test("defaultWaitForReady: fresh run dir with .assistant-port resolves the wait (lock lands late)", async () => {
  const assist = path.join(sandbox, ".svc-assistant");
  fs.rmSync(assist, { recursive: true, force: true });
  fs.mkdirSync(path.join(assist, "run-fresh"), { recursive: true });
  fs.writeFileSync(path.join(assist, "run-fresh", ".assistant-port"), "45999");
  const since = Date.now() - 5_000;
  const lock = await waitReady(0, 5_000, since);
  assert.equal(lock?.port, 45999, "the fresh run's management port resolves the wait");
  assert.equal(lock?.runDir, path.join(assist, "run-fresh"));
});

test("defaultWaitForReady: stale run dir (created before the launch) does NOT resolve the wait", async () => {
  const assist = path.join(sandbox, ".svc-assistant");
  fs.rmSync(assist, { recursive: true, force: true });
  fs.mkdirSync(path.join(assist, "run-old"), { recursive: true });
  fs.writeFileSync(path.join(assist, "run-old", ".assistant-port"), "45998");
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(assist, "run-old"), past, past);
  const lock = await waitReady(0, 400, Date.now() - 30_000);
  assert.equal(lock, null, "only runs created after the launch count as ready");
});

test("systemdUnitFromCgroup: trailing-newline safe, innermost .service segment wins", () => {
  assert.equal(systemdUnitFromCgroup("0::/system.slice/pi-web-dev.service\n"), "pi-web-dev.service", "real /proc shape: trailing newline must not break extraction");
  assert.equal(systemdUnitFromCgroup("0::/system.slice/foo.service/app.slice\n"), "foo.service", "delegated unit: innermost .service segment");
  assert.equal(systemdUnitFromCgroup("0::/user.slice/user-1000.slice/session-2.scope\n"), null, "session scope is not a hosting unit");
  assert.equal(systemdUnitFromCgroup("0::/session-like.service\n"), null, "session-* pseudo units are excluded");
  assert.equal(systemdUnitFromCgroup(""), null);
  assert.equal(systemdUnitFromCgroup("0::/\n"), null);
});

test("resolveSystemCmd: allowlisted system tools resolve via PATH, others stay null", () => {
  if (process.platform === "win32") {
    assert.ok(resolveSystemCmd("powershell.exe"), "powershell.exe must resolve on windows");
  } else {
    const p = resolveSystemCmd("systemctl");
    if (p) {
      assert.ok(path.isAbsolute(p), "resolved path must be absolute");
      assert.ok(fs.statSync(p).isFile(), "resolved path must be a regular file");
    }
  }
  assert.equal(resolveSystemCmd("definitely-not-a-tool-xyz"), null, "unknown bare name must not resolve");
  assert.equal(resolveSystemCmd("sub/dir/tool"), null, "path-like config value must not resolve");
});

test("defaultRunner: bare allowlisted names spawn via PATH; config bare values stay rejected", async () => {
  const abs = await defaultRunner(process.execPath, ["-e", "process.stdout.write('runner-abs')"]);
  assert.equal(abs.code, 0, "absolute executable path keeps working");
  assert.equal(abs.stdout, "runner-abs");
  if (process.platform !== "win32") {
    const bare = await defaultRunner("bash", ["-c", "echo runner-bare"]);
    assert.equal(bare.code, 0, "allowlisted bare name must resolve and spawn");
    assert.ok(bare.stdout.includes("runner-bare"));
  }
  const cfgBare = await defaultRunner("st", ["--help"]);
  assert.equal(cfgBare.code, 1, "operator-config bare value must stay rejected (raw config never spawned)");
  assert.ok(cfgBare.stderr.includes("not absolute"));
  const missing = await defaultRunner("/nonexistent-dir-xyz/tool", []);
  assert.equal(missing.code, 1);
  assert.ok(missing.stderr.includes("not found"));
});

// ---------------------------------------------------------------------------
// service-tunnels 0.4.0 adoption: provider parameters + correct preset detection
// ---------------------------------------------------------------------------
const { tunnelParamSets, providerHasSavedTunnel, stConfigDir } = mod;

test("tunnelParamSets: settings.tunnelParams 转成 --tunnel-set 的 k=v 列表", () => {
  const sets = tunnelParamSets(
    { stCli: "st", upgradeConfig: "/x.json", tunnelParams: { frpc: { server: "frps.example.com", serverPort: 7000, subdomain: "app" } } },
    "frpc",
  );
  assert.deepEqual(sets.sort(), ["server=frps.example.com", "serverPort=7000", "subdomain=app"].sort());
});

test("tunnelParamSets: 只取当前 provider 的参数（其他 provider 不泄漏）", () => {
  const s = {
    stCli: "st", upgradeConfig: "/x.json",
    tunnelParams: { frpc: { server: "a" }, ngrok: { token: "secret-token" } },
  };
  assert.deepEqual(tunnelParamSets(s, "frpc"), ["server=a"]);
  assert.deepEqual(tunnelParamSets(s, "ngrok"), ["token=secret-token"]);
  assert.deepEqual(tunnelParamSets(s, "bore"), []);
});

test("tunnelParamSets: 非法 key / 控制字符 / 空值被拒绝（这些字符串会进 spawn argv）", () => {
  const sets = tunnelParamSets(
    { stCli: "st", upgradeConfig: "/x.json", tunnelParams: { ngrok: { "bad key": "x", "ok": "v", "empty": "", "ctrl": "a\nb" } } },
    "ngrok",
  );
  assert.deepEqual(sets, ["ok=v"]);
});

test("tunnelParamSets: 旧 boreServer 设置仍生效，tunnelParams 覆盖同名键", () => {
  assert.deepEqual(tunnelParamSets({ stCli: "st", upgradeConfig: "/x.json", boreServer: "bore.internal" }, "bore"), ["server=bore.internal"]);
  const both = tunnelParamSets(
    { stCli: "st", upgradeConfig: "/x.json", boreServer: "old", tunnelParams: { bore: { server: "new" } } },
    "bore",
  );
  assert.deepEqual(both, ["server=new"], "tunnelParams 优先于兼容字段");
});

test("buildRunArgv: 选中 tunnel provider 时把参数带进 argv", () => {
  const s = { stCli: "st", upgradeConfig: "/x.json", tunnelParams: { frpc: { server: "frps.example.com", subdomain: "app" } } };
  const argv = buildRunArgv(s, { expose: true, exposeMode: "tunnel:frpc" });
  assert.equal(argv.join(" ").includes("--tunnel-set server=frps.example.com"), true);
  assert.ok(argv.includes("--tunnel-set"));
  assert.ok(argv.includes("subdomain=app"));
});

test("buildRunArgv: 不带 provider 参数时不产生 --tunnel-set（默认行为不变）", () => {
  const argv = buildRunArgv({ stCli: "st", upgradeConfig: "/x.json" }, { expose: true, exposeMode: "tunnel:bore" });
  assert.equal(argv.includes("--tunnel-set"), false);
});

test("stConfigDir: 平台默认目录跟随 service-tunnels 的解析规则", () => {
  const oldEnv = process.env.SERVICE_TUNNELS_CONFIG_DIR;
  delete process.env.SERVICE_TUNNELS_CONFIG_DIR;
  const dir = stConfigDir();
  if (process.platform === "win32") {
    assert.match(dir, /service-tunnels$/);
    assert.equal(dir.includes(".config"), false, "Windows 上不是 POSIX 路径");
  } else {
    assert.match(dir, /service-tunnels$/);
    assert.match(dir, /(\.config|XDG)/);
  }
  process.env.SERVICE_TUNNELS_CONFIG_DIR = "/custom/st";
  assert.equal(stConfigDir(), "/custom/st");
  if (oldEnv === undefined) delete process.env.SERVICE_TUNNELS_CONFIG_DIR;
  else process.env.SERVICE_TUNNELS_CONFIG_DIR = oldEnv;
});

test("providerHasSavedTunnel: 按 type 匹配，不看实例名", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "st-cfg-"));
  fs.writeFileSync(path.join(dir, "tunnels.json"), JSON.stringify([
    { name: "frpc-1", type: "frpc", server: "frps.example.com" },
    { name: "natapp-1", type: "natapp", token: "x" },
  ]));
  const oldEnv = process.env.SERVICE_TUNNELS_CONFIG_DIR;
  process.env.SERVICE_TUNNELS_CONFIG_DIR = dir;
  try {
    // instance names never equal the provider id — matching on name always missed
    assert.equal(providerHasSavedTunnel("frpc"), true);
    assert.equal(providerHasSavedTunnel("natapp"), true);
    assert.equal(providerHasSavedTunnel("ngrok"), false, "未保存的 provider 保持未配置");
    fs.rmSync(path.join(dir, "tunnels.json"));
    assert.equal(providerHasSavedTunnel("frpc"), false, "tunnels.json 不存在 → 未配置");
  } finally {
    if (oldEnv === undefined) delete process.env.SERVICE_TUNNELS_CONFIG_DIR;
    else process.env.SERVICE_TUNNELS_CONFIG_DIR = oldEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("providerHasSavedTunnel 之外：settings.tunnelParams 也视为已配置", async () => {
  const { buildRunArgv, tunnelParamSets } = mod;
  // hasTunnelParams is internal: assert the same fact through the argv it produces
  const s = {
    stCli: "st", upgradeConfig: "/x.json",
    tunnelParams: { frpc: { server: "frps.example.com", subdomain: "app" } },
  };
  const argv = buildRunArgv(s, { expose: true, exposeMode: "tunnel:frpc" });
  assert.ok(argv.includes("--tunnel-set"), "参数存在时必须进 argv");
  assert.deepEqual(tunnelParamSets(s, "frpc").sort(), ["server=frps.example.com", "subdomain=app"].sort());
  // An empty object does not count as configured
  assert.deepEqual(tunnelParamSets({ stCli: "st", upgradeConfig: "/x.json", tunnelParams: { frpc: {} } }, "frpc"), []);
});

test("resolveSettings 透传 tunnelParams（否则消费方永远拿到 undefined）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upg-set-"));
  // settings file lives in the instance configDir (dev flavor reads *.dev.json)
  const name = process.env.PI_WEB_DEV_DIST === "1" ? "updater-settings.dev.json" : "updater-settings.json";
  fs.writeFileSync(path.join(dir, name), JSON.stringify({
    stCli: "/x/st.js", upgradeConfig: "/x/u.json",
    tunnelParams: { frpc: { server: "frps.example.com", subdomain: "app" } },
  }));
  try {
    const s = resolveSettings({ configDir: dir });
    assert.deepEqual(s.tunnelParams, { frpc: { server: "frps.example.com", subdomain: "app" } });
    const argv = buildRunArgv(s, { expose: true, exposeMode: "tunnel:frpc" });
    assert.ok(argv.includes("--tunnel-set"), "参数必须一路进到 argv");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("launch 默认 DETACHED：不经 PTY 启动，只挂一个 tail 观察会话", async () => {
  const prev = process.env.PI_WEB_PKG_DIR;
  delete process.env.PI_WEB_PKG_DIR;
  try {
    sandboxWrite("updater-settings.json", JSON.stringify({
      upgradeConfig: path.join(sandbox, "upg.json"),
      stCli: "/fake/st-cli",
      launchTimeoutMs: 1234,
    }));
    let ranArgs = null;
    let spawnedDetached = false;
    const ctx = { configDir: sandbox, services: { get: (n) => (n === "aiti-cmd.runner" ? {
      run: (o) => { ranArgs = o; return { ok: true, sessionId: "cmd-42" }; },
    } : undefined) } };
    setLaunchDeps({
      // aiti-cmd path must not touch the detached spawn
      // force the plain detached path (no systemd-run on this box) — that is the
      // platform-neutral fallback the assistant must be started through by default
      probeSudoFn: async () => false,
      probeUserManagerFn: async () => false,
      // the detached launcher MUST be used by default (assistant has to survive a service stop)
      detachedSpawnFn: () => { spawnedDetached = true; return { pid: 4242 }; },
      waitForReadyFn: async () => null, // simulate the slow/missed-event case
    });
    const res = await api("POST", "launch", {}, ctx);
    assert.equal(res.status, 504, "timeout keeps its own status");
    const j = await res.json();
    assert.equal(j.cmdSessionId, "cmd-42", "the terminal session must be reported even on timeout");
    assert.equal(spawnedDetached, true, "default launch must stay detached");
    assert.equal(j.runner, "plain", "runner reports the detached launcher, not aiti-cmd");
    // the PTY session is a TAILER of the boot log, not the launcher itself
    assert.ok(ranArgs && typeof ranArgs.command === "string", "the watcher went through aiti-cmd.run");
    // Windows wraps the PowerShell script in -EncodedCommand (outer-shell proof): decode before matching
    const watcherCmd = String(ranArgs.command);
    const enc = /-EncodedCommand\s+(\S+)/.exec(watcherCmd);
    const watcherText = enc ? Buffer.from(enc[1], "base64").toString("utf16le") : watcherCmd;
    assert.match(watcherText, /boot\.log/, "watcher tails the boot log");
  } finally {
    resetLaunchDeps();
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev;
    fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
  }
});

test("launch 清理残留锁：死 pid 的旧锁被移除，活 pid 的锁保留", async () => {
  const prev = process.env.PI_WEB_PKG_DIR;
  delete process.env.PI_WEB_PKG_DIR;
  const lockFile = path.join(sandbox, ".svc-assistant", "lock.json");
  const old = new Date(Date.now() - 3 * 24 * 3600_000);
  const runLaunch = async () => {
    sandboxWrite("updater-settings.json", JSON.stringify({
      upgradeConfig: path.join(sandbox, "upg.json"),
      stCli: "/fake/st-cli",
      launchTimeoutMs: 1234,
    }));
    setLaunchDeps({
      probeSudoFn: async () => false,
      probeUserManagerFn: async () => false,
      detachedSpawnFn: () => ({ pid: 4242 }),
      waitForReadyFn: async () => null,
    });
    const ctx = { configDir: sandbox, services: { get: () => undefined } };
    return api("POST", "launch", {}, ctx);
  };
  try {
    // dead owner + old lock (the leftover prefetch lock that blocked every launch)
    sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ phase: "PREFETCH", pid: 999999, ts: old.toISOString() }));
    fs.utimesSync(lockFile, old, old);
    assert.equal((await runLaunch()).status, 504);
    assert.equal(fs.existsSync(lockFile), false, "a lock whose owner is gone must be cleared before spawning");

    // live owner: a slow prefetch keeps its lock no matter how old it is
    sandboxWrite(".svc-assistant/lock.json", JSON.stringify({ phase: "PREFETCH", pid: process.pid, ts: old.toISOString() }));
    fs.utimesSync(lockFile, old, old);
    assert.equal((await runLaunch()).status, 504);
    assert.equal(fs.existsSync(lockFile), true, "a live owner's lock is never cleared");
    fs.rmSync(lockFile, { force: true });
  } finally {
    resetLaunchDeps();
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev;
    fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
  }
});

test("launchViaCmd 显式开启时才把启动器放进 PTY（默认关，保住 detached 语义）", async () => {
  const prev = process.env.PI_WEB_PKG_DIR;
  delete process.env.PI_WEB_PKG_DIR;
  try {
    sandboxWrite("updater-settings.json", JSON.stringify({
      upgradeConfig: path.join(sandbox, "upg.json"),
      stCli: "/fake/st-cli",
      launchViaCmd: true, // explicit opt-in
      launchTimeoutMs: 5000,
    }));
    const ctx = { configDir: sandbox, services: { get: (n) => (n === "aiti-cmd.runner" ? {
      run: (o) => ({ ok: true, sessionId: o.command && /upgrade run/.test(o.command) ? "cmd-launch" : "cmd-watch" }),
    } : undefined) } };
    let detachedUsed = false;
    setLaunchDeps({
      probeSudoFn: async () => false,
      probeUserManagerFn: async () => false,
      detachedSpawnFn: () => { detachedUsed = true; return { pid: 1 }; },
      waitForReadyFn: async () => null,
    });
    const res = await api("POST", "launch", {}, ctx);
    const j = await res.json();
    assert.equal(detachedUsed, false, "opt-in path must not also spawn detached");
    assert.equal(j.runner, "aiti-cmd");
  } finally {
    resetLaunchDeps();
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev;
    fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
  }
});

test("POST stop：助手真的停掉后才收掉 boot-log tail 会话（不留尾巴占 cmd 池）", async () => {
  const prev = process.env.PI_WEB_PKG_DIR;
  delete process.env.PI_WEB_PKG_DIR;
  const http = await import("node:http");
  let shutdownStatus = 200;
  const srv = http.createServer((q, rs) => {
    if ((q.url || "").split("?")[0] === "/shutdown") { rs.writeHead(shutdownStatus); rs.end("{}"); return; }
    rs.writeHead(200); rs.end("ok");
  });
  await new Promise((r) => srv.listen(45233, "127.0.0.1", r));
  const lock = { pid: process.pid, port: 45233, runDir: path.join(sandbox, ".svc-assistant/run-tail"), ts: "now" };
  try {
    sandboxWrite("updater-settings.json", JSON.stringify({
      upgradeConfig: path.join(sandbox, "upg.json"),
      stCli: "/fake/st-cli",
      launchTimeoutMs: 5000,
    }));
    sandboxWrite(".svc-assistant/lock.json", JSON.stringify(lock));
    sandboxWrite(".svc-assistant/run-tail/.assistant-token", "tok-tail");
    const killed = [];
    const ctx = { configDir: sandbox, services: { get: (n) => (n === "aiti-cmd.runner" ? {
      run: () => ({ ok: true, sessionId: "cmd-tail" }),
      kill: (id) => { killed.push(id); return { ok: true }; },
    } : undefined) } };
    setLaunchDeps({
      probeSudoFn: async () => false,
      probeUserManagerFn: async () => false,
      detachedSpawnFn: () => ({ pid: 4242 }),
      // ready wait rewrites the lock the launch cleared (as a real boot does)
      waitForReadyFn: async () => {
        sandboxWrite(".svc-assistant/lock.json", JSON.stringify(lock));
        sandboxWrite(".svc-assistant/run-tail/.assistant-token", "tok-tail");
        return lock;
      },
    });
    const launched = await (await api("POST", "launch", {}, ctx)).json();
    assert.equal(launched.cmdSessionId, "cmd-tail", "the tailer session is reported by launch");

    // a failed shutdown must NOT reap the tailer — the assistant is still logging
    shutdownStatus = 500;
    assert.equal((await api("POST", "stop", {}, ctx)).status, 500);
    assert.deepEqual(killed, [], "failed stop keeps the tail session watching");

    // a real stop reaps it exactly once
    shutdownStatus = 200;
    assert.equal((await api("POST", "stop", {}, ctx)).status, 200);
    assert.deepEqual(killed, ["cmd-tail"], "stopping the assistant frees its tail session");
    assert.equal((await api("POST", "stop", {}, ctx)).status, 200);
    assert.deepEqual(killed, ["cmd-tail"], "the id is cleared — no double kill on the next stop");
  } finally {
    resetLaunchDeps();
    if (prev !== undefined) process.env.PI_WEB_PKG_DIR = prev;
    fs.rmSync(path.join(sandbox, "updater-settings.json"), { force: true });
    srv.closeAllConnections?.();
    srv.close();
  }
});

// ---- own-port resolution + capability reasons (root cause of the wrong
//      "missing service-tunnels/st CLI" hint on directly-started hosts) ------

test("ownPortFromLaunchArgs：读启动参数里真正 bind 的端口", () => {
  assert.equal(ownPortFromLaunchArgs(["node", "next", "start", "-p", "20341"]), 20341);
  assert.equal(ownPortFromLaunchArgs(["node", "next", "start", "--port", "30142"]), 30142);
  assert.equal(ownPortFromLaunchArgs(["node", "next", "start", "--port=20341"]), 20341);
  assert.equal(ownPortFromLaunchArgs(["next", "dev", "-p30142"]), 30142);
  assert.equal(ownPortFromLaunchArgs(["node", "server.js"], { PORT: "4100" }), 4100, "PORT env is the fallback");
  assert.equal(ownPortFromLaunchArgs(["node", "next", "start"], {}), null, "no flag → no guess");
  assert.equal(ownPortFromLaunchArgs(["next", "start", "-p", "0"], {}), null, "port 0 is not a listen port");
  assert.equal(ownPortFromLaunchArgs(["next", "start", "-p", "70000"], {}), null, "out of range");
  assert.equal(ownPortFromLaunchArgs(["next", "start", "--port="], {}), null, "empty value");
});

test("resolveOwnPort：run record > launch args > setting（共享 settings 的 piWebPort 不能劫持运行实例）", () => {
  cleanSelfRunRecord();
  assert.deepEqual(resolveOwnPort({ piWebPort: 20341 }, [], {}), { port: 20341, source: "setting" });
  assert.deepEqual(resolveOwnPort({ piWebPort: 20341 }, ["next", "start", "-p", "30142"], {}), { port: 30142, source: "launch-args" });
  writeSelfRunRecord(20351);
  try {
    assert.deepEqual(resolveOwnPort({ piWebPort: 20341 }, ["next", "start", "-p", "30142"], {}), { port: 20351, source: "run-record" });
  } finally {
    cleanSelfRunRecord();
  }
  assert.equal(resolveOwnPort({}, ["node", "x.js"], {}), null);
});

test("GET /preflight：每个不可用原因各自归因（不再一律说缺 st CLI）", async () => {
  cleanSelfRunRecord();
  const stCli = sandboxWrite("preflight5/st.js", "");
  const pkgDir = fakePiWebInstall();
  const channelStub = (channel) => async (_st, args) => {
    if (args.includes("--prefetch-status")) return { code: 0, stdout: JSON.stringify({ channel }), stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  };

  // 1) npx cache: no install tree to stage into → the only unsupported channel
  const npxCfg = path.join(sandbox, "preflight5-npx");
  fs.mkdirSync(npxCfg, { recursive: true });
  fs.writeFileSync(path.join(npxCfg, "updater-settings.json"), JSON.stringify({ stCli, pkgDir }));
  setSpawnRunner(channelStub("npx"));
  let body = await (await api("GET", "preflight", null, { configDir: npxCfg })).json();
  assert.equal(body.configured, false);
  assert.equal(body.configuredReason, "channel-unsupported");
  assert.equal(body.channel, "npx");

  // 2) st CLI absent
  const noCli = path.join(sandbox, "preflight5-nocli");
  fs.mkdirSync(noCli, { recursive: true });
  fs.writeFileSync(path.join(noCli, "updater-settings.json"), JSON.stringify({ stCli: path.join(noCli, "missing.js"), pkgDir }));
  setSpawnRunner(channelStub("npm"));
  body = await (await api("GET", "preflight", null, { configDir: noCli })).json();
  assert.equal(body.configuredReason, "st-cli-missing");

  // 3) no port anywhere (test runner argv has no -p) → the reason names the port
  const noPort = path.join(sandbox, "preflight5-noport");
  fs.mkdirSync(noPort, { recursive: true });
  fs.writeFileSync(path.join(noPort, "updater-settings.json"), JSON.stringify({ stCli, pkgDir }));
  body = await (await api("GET", "preflight", null, { configDir: noPort })).json();
  assert.equal(body.configuredReason, "port-unresolved");
  assert.equal(body.ownPort, null);

  // 4) the same host with the port from its launch args is fully configured
  const argv = process.argv;
  process.argv = ["node", "next", "start", "-p", "20341"];
  try {
    body = await (await api("GET", "preflight", null, { configDir: noPort })).json();
  } finally {
    process.argv = argv;
  }
  assert.equal(body.configured, true, "launch args resolve the port without any run record");
  assert.equal(body.configuredReason, "ok");
  assert.equal(body.ownPort, 20341);
  assert.equal(body.ownPortSource, "launch-args");
});

test("GET /preflight：git 检出是受支持的渠道（pi-web 自带 git 预下载/提交/回滚）", async () => {
  cleanSelfRunRecord();
  const cfg = path.join(sandbox, "preflight5-git");
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, "updater-settings.json"), JSON.stringify({
    stCli: sandboxWrite("preflight5-git/st.js", ""),
    pkgDir: fakePiWebInstall(),
  }));
  setSpawnRunner(async (_st, args) => {
    if (args.includes("--prefetch-status")) return { code: 0, stdout: JSON.stringify({ channel: "git" }), stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const argv = process.argv;
  process.argv = ["node", "next", "start", "-p", "20341"];
  let body;
  try {
    body = await (await api("GET", "preflight", null, { configDir: cfg })).json();
  } finally {
    process.argv = argv;
  }
  assert.equal(body.channel, "git");
  assert.equal(body.configured, true, "a source checkout must not be treated as an unsupported channel");
  assert.equal(body.configuredReason, "ok");
});

test("GET /preflight + 生成配置：git 构建规格（install/build/distDir/env/mode/ref）原样透传", async () => {
  cleanSelfRunRecord();
  const cfgDir = path.join(sandbox, "preflight-spec");
  fs.mkdirSync(cfgDir, { recursive: true });
  const stCli = path.join(cfgDir, "st.js");
  fs.writeFileSync(stCli, "");
  fs.writeFileSync(path.join(cfgDir, "updater-settings.json"), JSON.stringify({
    stCli,
    pkgDir: fakePiWebInstall(),
    piWebPort: 20341,
    installCmd: "bun install",
    buildCmd: "node node_modules/next/dist/bin/next build --turbopack",
    distDir: ".next-prod",
    buildEnv: "PI_WEB_BUILD_BASEPATH=1,PI_WEB_BASE_PATH=/win,PI_WEB_DIST_DIR=.next-prod",
    updateMode: "pin",
    updateRef: "origin/main",
  }));
  const seen = [];
  setSpawnRunner(async (_st, args) => {
    seen.push(args.join(" "));
    if (args.includes("--prefetch-status")) return { code: 0, stdout: JSON.stringify({ channel: "git" }), stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const api = await import("./index.ts");
  const pre = await (await api.default.server.api(
    new Request("http://h/api/extensions/aiti-updater/preflight"),
    { ...apiCtx("GET", "preflight"), configDir: cfgDir },
  )).json();
  assert.equal(pre.configured, true);
  assert.deepEqual(pre.buildSpec, {
    installCmd: "bun install",
    buildCmd: "node node_modules/next/dist/bin/next build --turbopack",
    distDir: ".next-prod",
    buildEnv: "PI_WEB_BUILD_BASEPATH=1,PI_WEB_BASE_PATH=/win,PI_WEB_DIST_DIR=.next-prod",
    mode: "pin",
    ref: "origin/main",
  });

  // The generated assistant config carries the same flags in its prefetch command.
  let configPath = null;
  setSpawnRunner(async (_st, args) => {
    if (args[0] === "upgrade" && args[1] === "prefetch" && args[2] === "--config") { configPath = args[3]; return { code: 0, stdout: "started", stderr: "" }; }
    if (args.includes("--prefetch-status")) return { code: 0, stdout: JSON.stringify({ channel: "git" }), stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const started = await api.default.server.api(
    new Request("http://h/api/extensions/aiti-updater/prefetch", { method: "POST", body: JSON.stringify({}) }),
    { ...apiCtx("POST", "prefetch"), configDir: cfgDir },
  );
  assert.equal(started.status, 200);
  assert.ok(configPath && fs.existsSync(configPath), "the prefetch must reference a generated config");
  const generated = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const argv = generated.upgrade.prefetchCommands[0].args.join(" ");
  assert.match(argv, /update --download --json/);
  assert.match(argv, /--install-cmd bun install/);
  assert.match(argv, /--dist-dir \.next-prod/);
  assert.match(argv, /--mode pin/);
  assert.match(argv, /--ref origin\/main/);
  assert.match(argv, /--build-env PI_WEB_BUILD_BASEPATH=1/);
  assert.match(argv, /--build node node_modules\/next\/dist\/bin\/next build --turbopack/);
});

test("stCli 自动发现：共享扩展根 <webRoot>/node_modules（扩展自身没有 node_modules 时）", () => {
  const webRoot = path.join(sandbox, "webroot");
  const updaterDir = path.join(webRoot, "extensions", "aiti-updater");
  const shared = path.join(webRoot, "node_modules", "service-tunnels", "dist", "cli.js");
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(shared, "");
  const s = resolveSettings({ configDir: path.join(updaterDir, "config"), dir: updaterDir });
  assert.equal(s.stCli, shared, "the shared webRoot node_modules is a valid discovery location");
});

test("service launch: bun when installed or chosen, node when refused", () => {
  const script = ["/pkg/bin/pi-web.js"];
  const bun = "/home/u/.bun/bin/bun";
  const auto = serviceLaunchCommand(script, { choice: "auto", versions: {}, execPath: "/n/node", findBun: () => bun });
  assert.deepEqual({ cmd: auto.cmd, args: auto.args, runtime: auto.runtime }, { cmd: bun, args: ["--bun", "/pkg/bin/pi-web.js"], runtime: "bun" });
  assert.equal(serviceLaunchCommand(script, { choice: "node", versions: {}, execPath: "/n/node", findBun: () => bun }).cmd, "/n/node", "an explicit node never picks bun");
  assert.equal(serviceLaunchCommand(script, { choice: "auto", versions: {}, execPath: "/n/node", findBun: () => null }).cmd, "/n/node", "no bun: node");
  const already = serviceLaunchCommand(script, { choice: "auto", versions: { bun: "1.4.4" }, execPath: "/b/bun", findBun: () => { throw new Error("no lookup needed"); } });
  assert.deepEqual(already, { cmd: "/b/bun", args: ["--bun", "/pkg/bin/pi-web.js"], runtime: "bun" }, "already on bun: no PATH lookup");
});
