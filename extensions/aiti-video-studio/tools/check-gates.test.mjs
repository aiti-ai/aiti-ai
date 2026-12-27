/**
 * check-gates.test — end-to-end guard/expect gates in the browser runner.
 * A local fixture page; no dev server, no desktop.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const runner = join(import.meta.dirname, "..", "runner", "runner.mjs");

function runRunner(job) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runner, "--job", job], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("guard blocks the action; expect waits for the effect", { timeout: 120_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>gates</title>"
      + "<button id=blocked onclick=\"window.clicked=true\">blocked</button>"
      + "<button id=slow onclick=\"setTimeout(()=>{document.getElementById('out').textContent='done'},300)\">go</button>"
      + "<div id=out></div>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-gates-"));
  try {
    const runDir = join(root, "run");
    const shotsDir = join(runDir, "shots");
    mkdirSync(shotsDir, { recursive: true });
    const base = `http://127.0.0.1:${fixture.address().port}`;
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "check",
      checksMode: "on",
      scene: {
        name: "Check Gates",
        target: { url: `${base}/`, viewport: { width: 720, height: 480 }, headless: true },
        capture: { mode: "jpeg-stitch", fps: 10 },
        pacing: { preStepMs: 0, settleMs: 0, minStepMs: 0, holdScale: 1, postStepMs: 0, typingDelayMs: 0 },
        steps: [
          { action: "goto", url: `${base}/`, id: "open" },
          {
            action: "click", selector: "#blocked", id: "guarded",
            guard: [{ kind: "selector", selector: "#never-there", onFail: "skip-step", timeoutMs: 600 }],
          },
          { action: "evaluate", fn: "window.clicked !== true", id: "blocked-did-not-run" },
          {
            action: "click", selector: "#slow", id: "effect",
            expect: [{ kind: "text", text: "done", timeoutMs: 8000 }],
          },
          { action: "evaluate", fn: "document.getElementById('out').textContent === 'done'", id: "effect-landed" },
        ],
      },
      runDir, shotsDir, projectDir: root,
      viewport: { width: 720, height: 480 }, headless: true,
      narrations: [],
    }, null, 2));

    const r = await runRunner(job);
    const out = `${r.stdout || ""}\n${r.stderr || ""}`;
    assert.equal(r.status, 0, `runner failed: ${out.slice(-1500)}`);
    const events = String(r.stdout || "").trim().split("\n").map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    assert.ok(events.some((e) => e.t === "step-skip" && e.id === undefined && String(e.reason || "").includes("check:")), "guarded step skipped by its check");
    assert.ok(events.some((e) => e.t === "check-ok" && e.phase === "post"), "post gate passed");
    assert.ok(!events.some((e) => e.t === "step-error"), `no step errors: ${JSON.stringify(events.filter((e) => e.t === "step-error"))}`);
  } finally {
    fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime checks:off skips explicit gates too", { timeout: 120_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>off</title><button id=blocked onclick=\"window.clicked=true\">blocked</button>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-gates-off-"));
  try {
    const runDir = join(root, "run");
    const shotsDir = join(runDir, "shots");
    mkdirSync(shotsDir, { recursive: true });
    const base = `http://127.0.0.1:${fixture.address().port}`;
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "check",
      checksMode: "off",
      scene: {
        name: "Checks Off",
        target: { url: `${base}/`, viewport: { width: 720, height: 480 }, headless: true },
        capture: { mode: "jpeg-stitch", fps: 10 },
        pacing: { preStepMs: 0, settleMs: 0, minStepMs: 0, holdScale: 1, postStepMs: 0, typingDelayMs: 0 },
        steps: [
          { action: "goto", url: `${base}/`, id: "open" },
          {
            action: "click", selector: "#blocked", id: "guarded",
            guard: [{ kind: "selector", selector: "#never-there", onFail: "skip-step", timeoutMs: 600 }],
          },
          { action: "evaluate", fn: "window.clicked === true", id: "ran-anyway" },
        ],
      },
      runDir, shotsDir, projectDir: root,
      viewport: { width: 720, height: 480 }, headless: true,
      narrations: [],
    }, null, 2));

    const r = await runRunner(job);
    const out = `${r.stdout || ""}\n${r.stderr || ""}`;
    assert.equal(r.status, 0, `runner failed: ${out.slice(-1500)}`);
    const events = String(r.stdout || "").trim().split("\n").map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    assert.ok(!events.some((e) => String(e.t).startsWith("check-")), "no gate events with checks:off");
    assert.ok(!events.some((e) => e.t === "step-skip"), "the guarded step was not skipped");
    assert.ok(!events.some((e) => e.t === "step-error"), `no step errors: ${JSON.stringify(events.filter((e) => e.t === "step-error"))}`);
  } finally {
    fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});


/** Run the runner while acting as its server: answer fix-request events. */
function runRunnerWithServer(job, onEvent) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runner, "--job", job], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      stdout += `${line}\n`;
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      const answer = onEvent?.(ev);
      if (answer) child.stdin.write(`${JSON.stringify(answer)}\n`);
    });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("ai-fix gate failure patches the assertion, re-runs the post gate and never repeats the action", { timeout: 120_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>fix</title><button id=go onclick=\"window.clicks=(window.clicks||0)+1;document.getElementById('out').textContent='done'\">go</button><div id=out></div>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-gates-fix-"));
  try {
    const runDir = join(root, "run");
    const shotsDir = join(runDir, "shots");
    mkdirSync(shotsDir, { recursive: true });
    const base = `http://127.0.0.1:${fixture.address().port}`;
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "check",
      scene: {
        name: "Gate Fix",
        target: { url: `${base}/`, viewport: { width: 720, height: 480 }, headless: true },
        capture: { mode: "jpeg-stitch", fps: 10 },
        pacing: { preStepMs: 0, settleMs: 0, minStepMs: 0, holdScale: 1, postStepMs: 0, typingDelayMs: 0 },
        checks: { aiFix: true },
        heal: { maxFixes: 2 },
        steps: [
          { action: "goto", url: `${base}/`, id: "open" },
          {
            action: "click", selector: "#go", id: "effect",
            expect: [{ kind: "text", text: "never-happens", timeoutMs: 600 }],
          },
          { action: "evaluate", fn: "window.clicks === 1", id: "clicked-once" },
        ],
      },
      runDir, shotsDir, projectDir: root,
      viewport: { width: 720, height: 480 }, headless: true,
      narrations: [],
    }, null, 2));

    const fixRequests = [];
    const r = await runRunnerWithServer(job, (ev) => {
      if (ev.t !== "fix-request") return null;
      fixRequests.push(ev);
      return { kind: "fix", id: ev.id, i: ev.i, patch: { expect: [{ kind: "text", text: "done", timeoutMs: 2000 }] } };
    });
    const out = `${r.stdout || ""}\n${r.stderr || ""}`;
    assert.equal(r.status, 0, `runner failed: ${out.slice(-1500)}`);
    assert.equal(fixRequests.length, 1, "one fix request");
    assert.equal(fixRequests[0].check?.phase, "post", "fix carries the failed gate phase");
    const events = String(r.stdout || "").trim().split("\n").map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    assert.ok(events.some((e) => e.t === "fix-applied" && e.phase === "post"), "patch applied in the post phase");
    assert.ok(!events.some((e) => e.t === "step-error"), `no step errors: ${JSON.stringify(events.filter((e) => e.t === "step-error"))}`);
  } finally {
    fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("pausable capture excludes gate waits from video time", { timeout: 120_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>pause</title><h1 id=ready>ready</h1>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-gates-pause-"));
  try {
    const runDir = join(root, "run");
    const shotsDir = join(runDir, "shots");
    mkdirSync(shotsDir, { recursive: true });
    const base = `http://127.0.0.1:${fixture.address().port}`;
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "Pause",
        target: { url: `${base}/`, viewport: { width: 720, height: 480 }, headless: true },
        capture: { mode: "jpeg-stitch", fps: 10 },
        pacing: { preStepMs: 0, settleMs: 0, minStepMs: 0, holdScale: 1, postStepMs: 1000, typingDelayMs: 0 },
        steps: [
          { action: "goto", url: `${base}/`, id: "open" },
          { action: "wait", ms: 100, id: "gated", guard: [{ kind: "text", text: "never-there", onFail: "mark", timeoutMs: 700 }] },
        ],
      },
      runDir, shotsDir, videoDir: join(runDir, ".video"), projectDir: root,
      viewport: { width: 720, height: 480 }, headless: true,
      narrations: [],
    }, null, 2));

    const r = await runRunner(job);
    const out = `${r.stdout || ""}\n${r.stderr || ""}`;
    assert.equal(r.status, 0, `runner failed: ${out.slice(-1500)}`);
    const events = String(r.stdout || "").trim().split("\n").map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    assert.ok(events.some((e) => e.t === "check-paused"), "capture was physically paused");
    assert.ok(!events.some((e) => e.t === "capture-gap"), "no logical gap when capture is pausable");
    const end = events.find((e) => e.t === "step-end" && e.i === 1);
    assert.ok(end, "gated step ended");
    // ~100ms action + ~1000ms pacing; the 700ms gate wait is not in video time.
    assert.ok(end.tEnd - end.tStart >= 800 && end.tEnd - end.tStart <= 1500, `pacing hold kept (got ${end.tEnd - end.tStart}ms)`);
  } finally {
    fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});
