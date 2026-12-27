/**
 * setup.test — scene.setup: pre-launch services, Playwright verification and the
 * cleanup phase (postComplete script → stop processes → delete files).
 *
 * Layers:
 *   1. validateScene matrix (schema-level, no fs)
 *   2. env-setup.mjs unit tests (interpolation, command resolution, clean-path safety)
 *   3. cleanup-matrix e2e (real spawned service, no browser): default stops+cleans,
 *      never keeps, reuse skips spawn
 *   4. full-runner e2e (check mode, real chromium): setup.launch + setup.verify +
 *      verify step action + setup-log.json
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateScene } from "../server/scene.ts";
import { interpolateSetupValue, resolveService, resolveCleanPath, probeTcp, runEnvironmentSetup, cleanupEnvironment, evalVerifyEntry } from "../runner/env-setup.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const EXT_DIR = join(HERE, "..");
const RUNNER = join(EXT_DIR, "runner", "runner.mjs");
const SYSTEM_RUNNER = join(EXT_DIR, "runner", "system-runner.mjs");

const baseScene = () => ({
  name: "t",
  target: { url: "https://example.com/", viewport: { width: 1280, height: 720 }, browser: "chromium", headless: true },
  steps: [{ action: "goto", url: "{{target.url}}" }],
});

/** Minimal valid desktop scene (surface=desktop needs system + no target.url). */
const desktopScene = () => ({
  name: "d",
  surface: "desktop",
  system: { driver: "native", capture: { region: { x: 0, y: 0, width: 320, height: 200 }, fps: 5 } },
  target: { display: "host", viewport: { width: 320, height: 200 } },
  steps: [{ action: "os-wait", ms: 300 }],
});

function freePort() {
  return new Promise((resolvePort) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolvePort(port));
    });
  });
}

function waitPortGone(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) {
      if (!(await probeTcp(port, 300))) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  })();
}

// ── 1. validation matrix ─────────────────────────────────────────────────────

test("setup: valid scene with launch/clean/postComplete/verify passes", () => {
  const v = validateScene({
    ...baseScene(),
    setup: {
      cleanup: "never",
      launch: [
        { name: "app", type: "npx", request: "launch", package: "serve", args: ["-l", "3000"], cwd: "${projectDir}", ready: { url: "http://127.0.0.1:3000/" }, timeoutMs: 30000 },
        { name: "db", type: "docker", image: "postgres:16-alpine", ports: ["55432:5432"], env: { POSTGRES_PASSWORD: "x" }, ready: { port: 55432 }, stop: "keep", cleanPaths: ["${projectDir}/.pgdata"] },
        { name: "api", type: "node", program: "server.mjs", args: ["--p", "1"], ready: { pattern: "listening", stream: "stdout" } },
        { name: "tool", type: "command", command: "ffmpeg", args: ["-version"] },
      ],
      clean: ["${projectDir}/.demo-tmp", "${runDir}/scratch"],
      postComplete: { module: "scripts/cleanup.mjs", entry: "cleanup", args: { a: 1 }, timeoutMs: 30000 },
      verify: [{ name: "home", url: "http://127.0.0.1:3000/", waitUntil: "load", asserts: [{ kind: "title", value: "X" }, { kind: "count", selector: ".c", op: ">=", value: 1 }] }],
    },
    steps: [...baseScene().steps, { action: "verify", asserts: [{ kind: "visible", selector: "#app" }], url: "{{target.url}}" }],
  });
  assert.deepEqual(v.errors, []);
});

test("setup: invalid type/fields/ready/cleanup/postComplete rejected", () => {
  const v = validateScene({
    ...baseScene(),
    setup: {
      cleanup: "sometimes",
      launch: [
        { name: "", type: "helm" },
        { name: "a", type: "docker", image: "i", ready: { pattern: "x" } },
        { name: "b", type: "npx", ready: {} },
        { name: "c", type: "node", program: "x.mjs", timeoutMs: 99 },
        { name: "d", type: "command", command: "x", ports: ["80"] },
        { name: "e", type: "npx", package: "p", stop: "maybe" },
        { name: "f", type: "npx", package: "p", env: { "1bad": "v" } },
        { name: "g", type: "npx", package: "p", cleanPaths: ["/etc", "a/../b"] },
        { name: "h", type: "npx", package: "p", request: "attach" },
      ],
      clean: ["assets", "${projectDir}/scene.json", "${projectDir}/scripts"],
      postComplete: { module: "outside.js" },
      verify: [{ asserts: [{ kind: "nope" }, { kind: "count", selector: ".c", value: "x" }, { kind: "status", url: "/h", status: 999 }] }],
    },
  });
  for (const frag of [
    "setup.cleanup", "launch[0].name", "launch[0].type", "launch[1].ready.pattern", "launch[2].ready",
    "launch[3].timeoutMs", "launch[4].ports", "launch[5].stop", "launch[6].env", "launch[7].cleanPaths",
    "launch[8].request", "clean[0]", "clean[1]", "clean[2]", "postComplete.module",
    "asserts[0].kind", "asserts[1].value", "asserts[2].status",
  ]) {
    assert.ok(v.errors.some((e) => e.includes(frag)), `missing error for ${frag}: ${v.errors.join("; ")}`);
  }
  assert.equal(v.ok, false);
});

test("setup: desktop surface accepts the setup block (surface-aware validate)", () => {
  const v = validateScene({
    ...desktopScene(),
    setup: {
      cleanup: "never",
      launch: [
        { name: "app", type: "node", program: "server.mjs", cwd: "${projectDir}", ready: { port: 3000 }, cleanPaths: ["${projectDir}/.junk"] },
        { name: "db", type: "docker", image: "postgres:16-alpine", ports: ["55432:5432"], ready: { port: 55432 }, stop: "keep" },
      ],
      clean: ["${runDir}/scratch"],
      postComplete: { module: "scripts/cleanup.mjs", entry: "cleanup" },
      verify: [{ name: "api", asserts: [{ kind: "status", url: "http://127.0.0.1:3000/health", status: 200 }] }],
    },
  });
  assert.deepEqual(v.errors, []);
  assert.ok(v.warnings.some((w) => w.includes("throwaway headless browser")), "desktop verify warning expected");
});

test("setup: desktop verify page-based asserts require an absolute url", () => {
  const v = validateScene({ ...desktopScene(), setup: { verify: [{ name: "home", asserts: [{ kind: "title", value: "X" }] }] } });
  assert.ok(v.errors.some((e) => e.includes("setup.verify[0].url") && e.includes("surface=desktop")), v.errors.join("; "));
});

test("verify step on desktop: scene.browser or absolute url; no {{templates}}", () => {
  const step = (extra = {}) => ({ ...desktopScene(), steps: [{ action: "verify", asserts: [{ kind: "title", value: "x" }], ...extra }] });
  assert.ok(validateScene(step()).errors.some((e) => e.includes("needs scene.browser or an absolute url")));
  assert.ok(validateScene(step({ url: "{{target.url}}" })).errors.some((e) => e.includes("browser-surface only")));
  assert.deepEqual(validateScene(step({ url: "http://127.0.0.1:3000/" })).errors, []);
  const withBrowser = step();
  withBrowser.browser = { url: "http://127.0.0.1:3000/" };
  assert.deepEqual(validateScene(withBrowser).errors, []);
});

test("verify step: missing asserts / bad url rejected; scene-template url allowed", () => {
  const v1 = validateScene({ ...baseScene(), steps: [{ action: "verify" }] });
  assert.ok(v1.errors.some((e) => e.includes("asserts")));
  const v2 = validateScene({ ...baseScene(), steps: [{ action: "verify", asserts: [{ kind: "title", value: "x" }], url: "not-a-url" }] });
  assert.ok(v2.errors.some((e) => e.includes("steps[0].url")));
  const v3 = validateScene({ ...baseScene(), steps: [{ action: "verify", asserts: [{ kind: "url", pattern: "/dashboard" }], url: "{{target.url}}" }] });
  assert.deepEqual(v3.errors, []);
});

// ── 2. unit tests ────────────────────────────────────────────────────────────

test("interpolateSetupValue: projectDir/workspaceFolder/runDir/env with missing report", () => {
  const vars = { projectDir: "/p", runDir: "/r", env: { T: "1" } };
  const r = interpolateSetupValue("${projectDir}/x ${workspaceFolder} ${runDir} ${env:T}", vars);
  assert.equal(r.text, "/p/x /p /r 1");
  const r2 = interpolateSetupValue("${env:NOPE}", vars);
  assert.deepEqual(r2.missing, ["env:NOPE"]);
});

test("resolveService: per-type argv (no shell)", () => {
  assert.deepEqual(resolveService({ name: "a", type: "npx", package: "serve", args: ["-l", "3000"] }, "win32"), { bin: "npx.cmd", args: ["--yes", "serve", "-l", "3000"], kind: "process" });
  assert.deepEqual(resolveService({ name: "s", type: "node", program: "srv.mjs", args: ["--x"] }), { bin: "node", args: ["srv.mjs", "--x"], kind: "process" });
  const d = resolveService({ name: "db", type: "docker", image: "postgres:16", ports: ["1:2"], env: { PW: "x" }, args: ["--tmpfs", "/pg"], imageArgs: ["-N", "1"] });
  assert.equal(d.kind, "docker");
  assert.deepEqual(d.args, ["run", "-d", "--rm", "--name", "aiti-vs-db", "-p", "1:2", "-e", "PW=x", "--tmpfs", "/pg", "postgres:16", "-N", "1"]);
  assert.deepEqual(resolveService({ name: "c", type: "command", command: "ffmpeg", args: ["-version"] }), { bin: "ffmpeg", args: ["-version"], kind: "process" });
  assert.throws(() => resolveService({ name: "x", type: "npx" }), /package required/);
});

test("resolveCleanPath: containment + denylist + interpolation", () => {
  const vars = { projectDir: "/tmp/vs-setup-test/proj", runDir: "/tmp/vs-setup-test/run", env: {} };
  mkdirSync(join(vars.projectDir, "sub"), { recursive: true });
  assert.equal(resolveCleanPath("${projectDir}/.tmp", vars).ok, true);
  assert.equal(resolveCleanPath("sub/data.db", vars).ok, true);
  assert.ok(resolveCleanPath("assets", vars).reason.includes("project-structural"));
  assert.ok(resolveCleanPath("${projectDir}/scene.json", vars).reason.includes("project-structural"));
  assert.ok(resolveCleanPath("${projectDir}/scripts", vars).reason.includes("project-structural"));
  assert.ok(resolveCleanPath("${projectDir}/../evil", vars).reason.includes(".."));
  assert.ok(resolveCleanPath("/etc/passwd", vars).reason.includes("absolute path"));
  rmSync("/tmp/vs-setup-test", { recursive: true, force: true });
});

// ── 3. cleanup-matrix e2e (real service, no browser) ─────────────────────────

async function makeProject(policy) {
  const root = join("/tmp", `vs-setup-e2e-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  const projectDir = join(root, "proj");
  const runDir = join(root, "run");
  mkdirSync(join(projectDir, "scripts"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  const port = await freePort();
  const junk = join(projectDir, ".demo-junk");
  const job = {
    mode: "check", record: false,
    scene: {
      name: "e2e",
      target: { url: `http://127.0.0.1:${port}/` },
      steps: [{ action: "goto", url: "{{target.url}}" }],
      setup: {
        cleanup: policy,
        launch: [{ name: "srv", type: "node", program: "server.mjs", args: [String(port), ".demo-junk"], cwd: "${projectDir}", ready: { port }, cleanPaths: ["${projectDir}/.demo-junk"] }],
        clean: ["${projectDir}/.demo-extra"],
      },
    },
    vars: {}, target: { url: `http://127.0.0.1:${port}/` },
    projectDir, runDir, shotsDir: join(runDir, "shots"), videoDir: join(runDir, ".video"),
    narrations: [], until: null, setupCleanup: policy,
  };
  // the service fixture lives in the project's scripts dir? No — program is relative to cwd,
  // copy it next to the project so `node server.mjs` resolves
  const fixture = join(EXT_DIR, "tools", "fixtures", "setup-server.mjs");
  return { root, projectDir, runDir, port, junk, job, fixture, extra: join(projectDir, ".demo-extra") };
}

test("cleanup matrix: default stops + deletes, never keeps, reuse skips spawn", async () => {
  // default: stop process + delete junk
  const a = await makeProject("default");
  try {
    writeFileSync(join(a.projectDir, "server.mjs"), readFileSync(a.fixture, "utf8"));
    writeFileSync(a.extra, "x");
    const handles = await runEnvironmentSetup(a.job.scene.setup, a.job, { emit: () => {}, setupCleanup: "default" });
    assert.equal(handles.services.length, 1);
    assert.equal(handles.services[0].reused, false);
    assert.ok(await probeTcp(a.port, 800), "service should be up after setup");
    const summary = await cleanupEnvironment(handles, { emit: () => {} });
    assert.deepEqual(summary.stopped, ["srv"]);
    assert.equal(existsSync(a.junk), false, "service junk file should be deleted");
    assert.equal(existsSync(a.extra), false, "scene clean[] should be deleted");
    assert.ok(await waitPortGone(a.port), "port should be closed after cleanup");
  } finally {
    rmSync(a.root, { recursive: true, force: true });
  }

  // never: keep process + junk; clean[] not applied; leftover paths reported
  const b = await makeProject("never");
  let keptPid = null;
  try {
    writeFileSync(join(b.projectDir, "server.mjs"), readFileSync(b.fixture, "utf8"));
    const handles = await runEnvironmentSetup(b.job.scene.setup, b.job, { emit: () => {}, setupCleanup: "never" });
    const summary = await cleanupEnvironment(handles, { emit: () => {} });
    assert.deepEqual(summary.stopped, []);
    assert.deepEqual(summary.kept, ["srv"]);
    assert.ok(summary.keptPaths.includes("${projectDir}/.demo-extra"), "leftover paths reported");
    assert.ok(await probeTcp(b.port, 800), "service should stay up under never");
    keptPid = Number(readFileSync(b.junk, "utf8"));
  } finally {
    if (keptPid) { try { process.kill(keptPid, "SIGKILL"); } catch { /* already gone */ } }
    await waitPortGone(b.port);
    rmSync(b.root, { recursive: true, force: true });
  }

  // reuse: readiness already satisfied → reused=true, spawn skipped, never stopped
  const c = await makeProject("default");
  let reusedPid = null;
  try {
    writeFileSync(join(c.projectDir, "server.mjs"), readFileSync(c.fixture, "utf8"));
    const child = spawn("node", [join(c.projectDir, "server.mjs"), String(c.port), ".demo-junk"], { cwd: c.projectDir, stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 400));
    const handles = await runEnvironmentSetup(c.job.scene.setup, c.job, { emit: () => {}, setupCleanup: "default" });
    assert.equal(handles.services[0].reused, true, "pre-running service must be reused, not respawned");
    const summary = await cleanupEnvironment(handles, { emit: () => {} });
    assert.deepEqual(summary.stopped, [], "reused services are never stopped");
    assert.deepEqual(summary.kept, ["srv"]);
    assert.equal(existsSync(c.junk), true, "reused service files untouched");
    assert.ok(await probeTcp(c.port, 800), "reused service still up");
    reusedPid = child.pid;
  } finally {
    if (reusedPid) { try { process.kill(-reusedPid); } catch { try { process.kill(reusedPid); } catch { /* gone */ } } }
    await waitPortGone(c.port);
    rmSync(c.root, { recursive: true, force: true });
  }
});

test("postComplete: runs while services are up and can use cleanPath helper", async () => {
  const a = await makeProject("default");
  try {
    writeFileSync(join(a.projectDir, "server.mjs"), readFileSync(a.fixture, "utf8"));
    writeFileSync(join(a.projectDir, "scripts", "cleanup.mjs"), `
      export async function cleanup(ctx) {
        if (!ctx.services?.length) throw new Error("services list missing");
        const svc = ctx.services[0];
        if (svc.name !== "srv" || !svc.pid) throw new Error("service record incomplete: " + JSON.stringify(svc));
        if (!await fetch("http://127.0.0.1:" + svc.port + "/health").then(r => r.ok).catch(() => false)) throw new Error("service not reachable from postComplete");
        ctx.log("graceful shutdown would go here");
        await ctx.cleanPath("\${projectDir}/.script-cleaned");
      }`);
    writeFileSync(join(a.projectDir, ".script-cleaned"), "x");
    a.job.scene.setup.postComplete = { module: "scripts/cleanup.mjs", entry: "cleanup" };
    const handles = await runEnvironmentSetup(a.job.scene.setup, a.job, { emit: () => {}, setupCleanup: "default" });
    handles.runPostComplete = async (ctx) => {
      const { pathToFileURL } = await import("node:url");
      const mod = await import(pathToFileURL(join(a.projectDir, "scripts", "cleanup.mjs")).href);
      await mod.cleanup(ctx);
    };
    const summary = await cleanupEnvironment(handles, { emit: () => {} });
    assert.equal(existsSync(join(a.projectDir, ".script-cleaned")), false, "postComplete cleanPath should delete");
    assert.ok(await waitPortGone(a.port));
  } finally {
    rmSync(a.root, { recursive: true, force: true });
  }
});

// ── 4. full-runner e2e (check mode, real chromium) ───────────────────────────

function runRunner(jobFile) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, "--job", jobFile], { stdio: ["ignore", "pipe", "pipe"] });
    const events = [];
    let out = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
      for (const line of d.toString().split("\n")) {
        if (!line.startsWith("{")) continue;
        try { events.push(JSON.parse(line)); } catch { /* partial */ }
      }
    });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.once("exit", (code) => resolveRun({ code, events, stderr }));
  });
}

test("runner e2e (check): setup.launch + setup.verify + verify step + setup-log.json", async () => {
  const a = await makeProject("default");
  try {
    writeFileSync(join(a.projectDir, "server.mjs"), readFileSync(a.fixture, "utf8"));
    a.job.scene.steps = [{ action: "verify", url: "{{target.url}}", asserts: [{ kind: "title", value: "Setup Demo" }, { kind: "visible", selector: "#app" }] }];
    a.job.scene.setup.verify = [{ name: "preflight", url: `http://127.0.0.1:${a.port}/`, asserts: [{ kind: "text", selector: "h1", value: "Setup Demo" }, { kind: "count", selector: ".card", op: ">=", value: 3 }, { kind: "attribute", selector: "#app", name: "id", value: "app" }, { kind: "status", url: "/health", status: 200 }] }];
    const jobFile = join(a.runDir, "runner-job.json");
    writeFileSync(jobFile, JSON.stringify(a.job));
    const r = await runRunner(jobFile);
    assert.equal(r.code, 0, `runner failed: ${r.stderr} ${r.events.filter((e) => e.t === "fatal").map((e) => e.error).join("; ")}`);
    assert.ok(r.events.some((e) => e.t === "setup-ready" && e.name === "srv"), "setup-ready event expected");
    assert.ok(r.events.some((e) => e.t === "setup-verify-ok" && e.name === "preflight"), "preflight verify event expected");
    const stepEnd = r.events.find((e) => e.t === "step-end" && e.action === "verify");
    assert.ok(stepEnd, "verify step should complete");
    const setupLog = JSON.parse(readFileSync(join(a.runDir, "setup", "setup-log.json"), "utf8"));
    assert.deepEqual(setupLog.stopped, ["srv"]);
    assert.equal(existsSync(a.junk), false);
    assert.ok(await waitPortGone(a.port));
  } finally {
    rmSync(a.root, { recursive: true, force: true });
  }
}, 120_000);

test("runner e2e (check): failing setup.verify aborts with all failures listed", async () => {
  const a = await makeProject("default");
  try {
    writeFileSync(join(a.projectDir, "server.mjs"), readFileSync(a.fixture, "utf8"));
    a.job.scene.setup.verify = [{ name: "bad", timeoutMs: 3000, url: `http://127.0.0.1:${a.port}/`, asserts: [{ kind: "title", value: "Wrong Title" }, { kind: "visible", selector: "#does-not-exist" }] }];
    const jobFile = join(a.runDir, "runner-job.json");
    writeFileSync(jobFile, JSON.stringify(a.job));
    const r = await runRunner(jobFile);
    assert.equal(r.code, 1, "failing preflight must exit non-zero");
    const fatal = r.events.find((e) => e.t === "fatal");
    assert.ok(fatal, "fatal event expected");
    assert.ok(/2 assertion\(s\) failed/.test(fatal.error), "all failures listed");
    assert.ok(/#does-not-exist/.test(fatal.error), "selector in message");
    assert.ok(/Setup Demo/.test(fatal.error), "actual title reported");
    assert.ok(await waitPortGone(a.port), "services cleaned up on preflight failure");
  } finally {
    rmSync(a.root, { recursive: true, force: true });
  }
}, 120_000);

// ── 4b. status-only verification without a page (desktop preflight fast path) ──

test("evalVerifyEntry: status-only entries run without a page; page asserts reject null", async () => {
  const port = await freePort();
  const srv = spawn("node", [join(EXT_DIR, "tools", "fixtures", "setup-server.mjs"), String(port)], { stdio: "ignore" });
  try {
    for (const deadline = Date.now() + 6000; Date.now() < deadline && !(await probeTcp(port, 300));) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const ok = await evalVerifyEntry(null, { asserts: [{ kind: "status", url: `http://127.0.0.1:${port}/health`, status: 200 }] });
    assert.deepEqual(ok.failures, []);
    const bad = await evalVerifyEntry(null, { asserts: [{ kind: "status", url: `http://127.0.0.1:${port}/health`, status: 404 }] });
    assert.equal(bad.failures.length, 1);
    assert.match(bad.failures[0].error, /HTTP 200/);
    await assert.rejects(() => evalVerifyEntry(null, { asserts: [{ kind: "title", value: "x" }] }), /needs a page/);
  } finally {
    try { srv.kill("SIGKILL"); } catch { /* gone */ }
    await waitPortGone(port);
  }
});

// ── 5. desktop e2e (system-runner; needs DISPLAY + ffmpeg) ───────────────────

function desktopEnv() {
  return {
    ...process.env,
    ...(process.env.AITI_TEST_DISPLAY ? { DISPLAY: process.env.AITI_TEST_DISPLAY } : {}),
    ...(process.env.AITI_TEST_XAUTHORITY ? { XAUTHORITY: process.env.AITI_TEST_XAUTHORITY } : {}),
  };
}

const desktopSkip = (() => {
  try { execFileSync("xdpyinfo", [], { stdio: "ignore", env: desktopEnv() }); } catch { return "needs a reachable DISPLAY (suite runs on aiti-ui-env)"; }
  try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); } catch { return "needs ffmpeg"; }
  return false;
})();

function runSystemRunner(jobFile) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SYSTEM_RUNNER, "--job", jobFile], { stdio: ["ignore", "pipe", "pipe"], env: desktopEnv() });
    const events = [];
    child.stdout.on("data", (d) => {
      for (const line of d.toString().split("\n")) {
        if (!line.startsWith("{")) continue;
        try { events.push(JSON.parse(line)); } catch { /* partial */ }
      }
    });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.once("exit", (code) => resolveRun({ code, events, stderr }));
  });
}

test("desktop e2e: setup.launch + setup.verify preflight + verify step + cleanup", { skip: desktopSkip, timeout: 180_000 }, async () => {
  const root = join("/tmp", `vs-setup-desktop-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  const projectDir = join(root, "proj");
  const runDir = join(root, "run");
  mkdirSync(join(projectDir, "scripts"), { recursive: true });
  mkdirSync(join(runDir, "shots"), { recursive: true });
  const port = await freePort();
  const junk = join(projectDir, ".demo-junk");
  const extra = join(projectDir, ".demo-extra");
  writeFileSync(extra, "x");
  const fixture = join(EXT_DIR, "tools", "fixtures", "setup-server.mjs");
  writeFileSync(join(projectDir, "server.mjs"), readFileSync(fixture, "utf8"));
  // postComplete proves the shared cleanup-script loader is wired into the desktop runner
  writeFileSync(join(projectDir, "scripts", "cleanup.mjs"), `
    export async function cleanup(ctx) {
      const reachable = await fetch("http://127.0.0.1:" + ctx.services[0].port + "/health").then((r) => r.ok).catch(() => false);
      if (!reachable) throw new Error("service not reachable from postComplete");
      const { writeFileSync } = await import("node:fs");
      writeFileSync(ctx.projectDir + "/.cleanup-ran", ctx.services[0].name);
    }`);
  const jobFile = join(root, "job.json");
  writeFileSync(jobFile, JSON.stringify({
    mode: "record", record: true,
    scene: {
      name: "desktop setup e2e", surface: "desktop",
      system: { driver: "native", capture: { region: { x: 0, y: 0, width: 320, height: 200 }, fps: 5 } },
      target: { display: "host", viewport: { width: 320, height: 200 } },
      browser: { url: `http://127.0.0.1:${port}/`, width: 600, height: 400 },
      setup: {
        launch: [{ name: "srv", type: "node", program: "server.mjs", args: [String(port), ".demo-junk"], cwd: "${projectDir}", ready: { port }, cleanPaths: ["${projectDir}/.demo-junk"] }],
        clean: ["${projectDir}/.demo-extra"],
        postComplete: { module: "scripts/cleanup.mjs", entry: "cleanup" },
        verify: [{ name: "preflight", url: `http://127.0.0.1:${port}/`, asserts: [
          { kind: "title", value: "Setup Demo" },
          { kind: "count", selector: ".card", op: ">=", value: 3 },
          { kind: "status", url: "/health", status: 200 },
        ] }],
      },
      steps: [
        { action: "os-wait", ms: 300 },
        { action: "verify", url: `http://127.0.0.1:${port}/`, asserts: [{ kind: "text", selector: "h1", value: "Setup Demo" }] },
        { action: "os-wait", ms: 300 },
      ],
    },
    runDir, shotsDir: join(runDir, "shots"), videoDir: join(runDir, ".video"),
    projectDir, viewport: { width: 320, height: 200 }, display: "host",
    narrations: [], vars: {}, setupCleanup: "default",
  }, null, 2));
  try {
    const r = await runSystemRunner(jobFile);
    const fatal = r.events.filter((e) => e.t === "fatal").map((e) => e.error).join("; ");
    assert.equal(r.code, 0, `desktop runner failed: ${fatal} ${r.stderr}`.slice(-1500));
    assert.ok(r.events.some((e) => e.t === "setup-ready" && e.name === "srv"), "setup-ready expected");
    assert.ok(r.events.some((e) => e.t === "setup-verify-ok" && e.name === "preflight"), "preflight verify expected");
    assert.ok(r.events.some((e) => e.t === "step-end" && e.action === "verify"), "desktop verify step should complete");
    assert.ok(existsSync(join(runDir, "raw.mp4")), "desktop recording expected");
    const setupLog = JSON.parse(readFileSync(join(runDir, "setup", "setup-log.json"), "utf8"));
    assert.deepEqual(setupLog.stopped, ["srv"]);
    assert.equal(readFileSync(join(projectDir, ".cleanup-ran"), "utf8"), "srv", "postComplete ran while the service was up");
    assert.equal(existsSync(junk), false, "service junk cleaned");
    assert.equal(existsSync(extra), false, "run-level clean applied");
    assert.ok(await waitPortGone(port), "service port closed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
