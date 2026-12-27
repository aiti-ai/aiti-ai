/**
 * setup-p1.test — P1 additions for scene.setup:
 *   - envFile parsing + merge precedence (explicit env wins) through a real spawned service
 *   - ready.pattern stream selection (stderr-only patterns must ignore stdout noise)
 *   - stopLeftoverServices (CLI `vs setup-stop` engine) against a real kept service
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnvFile, openLog, probeTcp, resolveService, runEnvironmentSetup, cleanupEnvironment, stopLeftoverServices } from "../runner/env-setup.mjs";
import { validateScene } from "../server/scene.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const EXT_DIR = join(HERE, "..");

function freePort() {
  return new Promise((resolvePort) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitPortGone(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probeTcp(port, 300))) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

const projectRoots = [];
after(() => { for (const root of projectRoots) rmSync(root, { recursive: true, force: true }); });

function makeProject() {
  const root = mkdtempSync(join(tmpdir(), "vs-setup-p1-"));
  projectRoots.push(root);
  const projectDir = join(root, "proj");
  const runDir = join(root, "run");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  return { root, projectDir, runDir };
}

test("parseEnvFile: KEY=VALUE, quotes, comments, ${env:} refs, bad lines warned", () => {
  const dir = makeProject().projectDir;
  writeFileSync(join(dir, ".env"), "# c\nA=1\nB=\"two words\"\nC='${env:VS_P1_X}'\nbroken line\n1bad=x\n\nD=\n");
  const r = parseEnvFile(join(dir, ".env"), { projectDir: dir, runDir: dir, env: { VS_P1_X: "resolved" } });
  assert.deepEqual(r.vars.A, "1");
  assert.deepEqual(r.vars.B, "two words");
  assert.equal(r.vars.C, "resolved");
  assert.equal(r.vars.D, "");
  assert.equal(r.warnings.length, 2, JSON.stringify(r.warnings));
  rmSync(dir, { recursive: true, force: true });
});

test("ready.pattern stream: stderr-only patterns ignore stdout lines", () => {
  const dir = makeProject().runDir;
  const log = openLog(dir, "stream-test");
  log.write("stdout: listening on http://127.0.0.1:1\n", "stdout");
  log.write("stderr: ready (worker attached)\n", "stderr");
  assert.equal(log.matchPattern("ready \\(worker", "stderr"), true, "stderr pattern matches stderr line");
  assert.equal(log.matchPattern("worker attached", "stdout"), false, "stderr line must not match stdout-only pattern");
  assert.equal(log.matchPattern("listening on"), true, "unscoped pattern sees all streams");
  rmSync(dir, { recursive: true, force: true });
});

test("envFile e2e: values reach the service; explicit env wins over envFile", async () => {
  const p = makeProject();
  const port = await freePort();
  try {
    writeFileSync(join(p.projectDir, ".env"), "VS_ENV_PROBE=from-file\nFROM_FILE=only-file\n");
    writeFileSync(join(p.projectDir, "server.mjs"), readFileSync(join(EXT_DIR, "tools", "fixtures", "setup-server.mjs"), "utf8"));
    const probe = join(p.projectDir, "env-probe.txt");
    const setup = {
      cleanup: "default",
      launch: [{
        name: "srv", type: "node", program: "server.mjs", cwd: "${projectDir}",
        args: [String(port), "junk.txt", "env-probe.txt"],
        envFile: ".env",
        env: { VS_ENV_PROBE: "from-env-explicit" }, // explicit wins
        ready: { port },
        cleanPaths: ["${projectDir}/junk.txt", "${projectDir}/env-probe.txt"],
      }],
    };
    const handles = await runEnvironmentSetup(setup, { projectDir: p.projectDir, runDir: p.runDir }, { emit: () => {}, setupCleanup: "default" });
    assert.equal(handles.services.length, 1);
    assert.equal(handles.services[0].envFile, ".env");
    assert.ok(await probeTcp(port, 800), "service up");
    assert.equal(readFileSync(probe, "utf8"), "from-env-explicit", "explicit env must override envFile");
    const summary = await cleanupEnvironment(handles, { emit: () => {} });
    assert.deepEqual(summary.stopped, ["srv"]);
    assert.equal(existsSync(probe), false, "probe file cleaned via cleanPaths");
    assert.ok(await waitPortGone(port));
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("cleanup policy matrix: always force-stops keep services; default respects them", async () => {
  const p = makeProject();
  const port = await freePort();
  try {
    writeFileSync(join(p.projectDir, "server.mjs"), readFileSync(join(EXT_DIR, "tools", "fixtures", "setup-server.mjs"), "utf8"));
    const setup = {
      cleanup: "default",
      launch: [{ name: "kept", type: "node", program: "server.mjs", cwd: "${projectDir}", args: [String(port), "junk.txt"], ready: { port }, stop: "keep" }],
    };
    const handles = await runEnvironmentSetup(setup, { projectDir: p.projectDir, runDir: p.runDir }, { emit: () => {}, setupCleanup: "default" });
    const s1 = await cleanupEnvironment(handles, { emit: () => {} });
    assert.deepEqual(s1.stopped, [], "default tier respects stop:keep");
    assert.deepEqual(s1.kept, ["kept"]);
    assert.ok(await probeTcp(port, 500));
    // same handles, forced always → force-stop
    handles.policy = "always";
    const s2 = await cleanupEnvironment(handles, { emit: () => {} });
    assert.deepEqual(s2.stopped, ["kept"], "always force-stops keep services");
    assert.ok(await waitPortGone(port));
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("stopLeftoverServices: stops kept services from a setup-log snapshot", async () => {
  const p = makeProject();
  const port = await freePort();
  try {
    writeFileSync(join(p.projectDir, "server.mjs"), readFileSync(join(EXT_DIR, "tools", "fixtures", "setup-server.mjs"), "utf8"));
    const setup = {
      cleanup: "never",
      launch: [{ name: "kept", type: "node", program: "server.mjs", cwd: "${projectDir}", args: [String(port), "junk.txt"], ready: { port } }],
    };
    const handles = await runEnvironmentSetup(setup, { projectDir: p.projectDir, runDir: p.runDir }, { emit: () => {}, setupCleanup: "never" });
    const summary = await cleanupEnvironment(handles, { emit: () => {} });
    assert.deepEqual(summary.stopped, [], "never keeps everything");
    assert.ok(await probeTcp(port, 500), "service still up");
    // engine used by `vs setup-stop`: feed the persisted summary back
    const snap = JSON.parse(readFileSync(join(p.runDir, "setup", "setup-log.json"), "utf8"));
    const result = await stopLeftoverServices(snap);
    assert.deepEqual(result.stopped, ["kept"]);
    assert.ok(await waitPortGone(port), "leftover service stopped by setup-stop engine");
    // idempotent: second pass skips everything
    const again = await stopLeftoverServices({ ...snap, stopped: result.stopped });
    assert.equal(again.stopped.length, 0);
    assert.equal(again.skipped, 1);
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("setup.launch wait:true runs one-shot prepare and fails on non-zero exit", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "vs-setup-wait-"));
  try {
    const proj = join(root, "proj");
    const run = join(root, "run");
    mkdirSync(join(proj, "scripts"), { recursive: true });
    mkdirSync(run, { recursive: true });
    writeFileSync(join(proj, "scripts", "prep.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2], "ready");\n');
    const setup = {
      wait: true,
      launch: [{
        name: "prep", type: "node", request: "launch", program: "scripts/prep.mjs",
        args: ["${runDir}/prepared.txt"], cwd: "${projectDir}",
        wait: true, timeoutMs: 10000,
      }],
    };
    const handles = await runEnvironmentSetup(setup, { projectDir: proj, runDir: run }, { emit: () => {}, setupCleanup: "default" });
    // wait is not a top-level setup field in the schema but runner must ignore unknown top-level keys
    if (!existsSync(join(run, "prepared.txt"))) throw new Error("prepare step did not run");
    if (!handles.services[0]?.oneShot) throw new Error("one-shot record missing");
    await cleanupEnvironment(handles, { emit: () => {} });
    const bad = {
      launch: [{
        name: "bad", type: "node", request: "launch", program: "scripts/prep.mjs",
        args: [], cwd: "${projectDir}", wait: true, timeoutMs: 10000,
      }],
    };
    let failed = false;
    try { await runEnvironmentSetup(bad, { projectDir: proj, runDir: run }, { emit: () => {} }); } catch (e) { failed = /exited with code/.test(String(e?.message || e)); }
    if (!failed) throw new Error("non-zero wait prepare did not fail");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("docker setup structured fields validate + resolve; host port conflicts fail fast", async () => {
  const scene = { name: "s", target: { url: "https://example.com/" }, steps: [{ action: "wait", ms: 1, checks: "off" }], setup: { launch: [{
    name: "docker-x", type: "docker", image: "example:1",
    ports: ["127.0.0.1:30141:30141", "7681:7681/tcp"],
    volumes: ["/a:/b:ro", { host: "/c", container: "/d", readOnly: true }],
    network: "vs-net", labels: { "x.y": "1" }, pull: "always", init: true,
  }] } };
  const v = validateScene(scene);
  assert.deepEqual(v.errors, []);
  const d = resolveService(scene.setup.launch[0]);
  assert.equal(d.kind, "docker");
  assert.ok(d.args.includes("--init") && d.args.includes("--pull") && d.args.includes("--network"));
  assert.ok(d.args.includes("/a:/b:ro") && d.args.includes("/c:/d:ro") && d.args.includes("x.y=1"));
  assert.ok(d.args.includes("127.0.0.1:30141:30141") && d.args.includes("7681:7681/tcp"));
  const bad = validateScene({ ...scene, setup: { launch: [{ ...scene.setup.launch[0], ports: ["bad"], wait: true }] } });
  assert.ok(bad.errors.some((e) => e.includes("ports[0]")));
  assert.ok(bad.errors.some((e) => e.includes("wait")));

  const srv = net.createServer();
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  const port = srv.address().port;
  try {
    await assert.rejects(
      runEnvironmentSetup({ launch: [{ name: "conflict", type: "docker", image: "none:1", ports: [`127.0.0.1:${port}:9`] }] }, { projectDir: tmpdir(), runDir: tmpdir() }, { emit: () => {} }),
      /port \d+ is already in use/,
    );
  } finally {
    await new Promise((res) => srv.close(res));
  }
});
