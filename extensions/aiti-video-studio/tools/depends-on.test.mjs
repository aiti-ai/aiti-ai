import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { validateScene } from "../server/scene.ts";
import { missingDependencies } from "../runner/runner.mjs";

const CLI = new URL("../cli/aiti-video-studio.mjs", import.meta.url).pathname;

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env, AITI_TEST_USE_HOST_DESKTOP: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function scene(steps, extra = {}) {
  return {
    name: "depends-on",
    target: { url: "https://example.com/", viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    steps,
    ...extra,
  };
}

test("dependsOn validates: earlier references pass", () => {
  const v = validateScene(scene([
    { action: "goto", id: "start", url: "https://example.com" },
    { action: "wait", id: "ready", ms: 100, dependsOn: ["start"] },
    { action: "wait", name: "typed", ms: 100, dependsOn: ["ready", "start"] },
  ]));
  assert.equal(v.ok, true, v.errors.join("\n"));
});

test("dependsOn rejects unknown, forward, self and duplicate entries", () => {
  const v = validateScene(scene([
    { action: "wait", id: "a", ms: 10, dependsOn: ["ghost"] },
    { action: "wait", id: "b", ms: 10, dependsOn: ["c"] },
    { action: "wait", id: "c", ms: 10, dependsOn: ["b"] },
    { action: "wait", id: "d", ms: 10, dependsOn: ["d"] },
    { action: "wait", id: "e", ms: 10, dependsOn: ["a", "a"] },
  ]));
  assert.equal(v.ok, false);
  const joined = v.errors.join("\n");
  assert.match(joined, /unknown step "ghost"/);
  assert.match(joined, /must be an earlier step/);
  assert.match(joined, /self-reference "d"/);
  assert.match(joined, /duplicate "a"/);
});

test("dependsOn must be an array of strings", () => {
  const v = validateScene(scene([{ action: "wait", id: "a", ms: 10, dependsOn: "start" }]));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /dependsOn: array/);
});

test("missingDependencies reports only unfinished ids", () => {
  const done = new Set(["goto", "ready"]);
  assert.deepEqual(missingDependencies(["goto", "ready"], done), []);
  assert.deepEqual(missingDependencies(["goto", "later"], done), ["later"]);
  assert.deepEqual(missingDependencies(undefined, done), []);
});

test("check run skips a step whose dependency was skipped and keeps independent steps", { timeout: 90_000 }, async () => {
  const fixture = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>dep fixture</title><h1 id=title>dependsOn</h1>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-depends-on-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify(scene([
    { action: "goto", id: "start", url: `http://127.0.0.1:${fixture.address().port}/` },
    // skipped by `when` → its dependents must skip too
    { action: "wait", id: "optional", ms: 50, when: "vars.optional" },
    { action: "wait", id: "needs-optional", ms: 50, dependsOn: ["optional"] },
    { action: "wait", id: "needs-start", ms: 50, dependsOn: ["start"] },
  ], { vars: { optional: false } }), null, 2));
  try {
    const res = await runCli(["check", project, "--json"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 0, res.stderr);
    const runsDir = join(project, "runs");
    const run = readdirSync(runsDir).sort().at(-1);
    const status = JSON.parse(readFileSync(join(runsDir, run, "status.json"), "utf8"));
    const byId = Object.fromEntries(Object.entries(status.steps).map(([k, st]) => [k, st]));
    const rows = Object.values(byId);
    const skippedOptional = rows.find((st) => st.state === "skip" && st.skipReason === "when");
    const skippedDependent = rows.find((st) => st.state === "skip" && st.skipReason === "dependency");
    assert.ok(skippedOptional, JSON.stringify(status.steps));
    assert.ok(skippedDependent, JSON.stringify(status.steps));
    assert.deepEqual(skippedDependent.missing, ["optional"]);
    const doneRows = rows.filter((st) => st.state === "done");
    assert.equal(doneRows.length, 2, JSON.stringify(status.steps));
  } finally {
    fixture.close();
  }
});
