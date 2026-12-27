import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { validateScene } from "../server/scene.ts";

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

test("frame validates as a non-empty iframe selector", () => {
  const scene = (step) => ({ name: "frame", target: { url: "https://example.com/", headless: true }, steps: [step] });
  let v = validateScene(scene({ action: "click", selector: "#x", frame: "" }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /frame: non-empty iframe selector/);
  v = validateScene(scene({ action: "click", selector: "#x", frame: "iframe#inner" }));
  assert.equal(v.ok, true, v.errors.join("\n"));
});

test("runner scopes click/type/evaluate/expect to step.frame", { timeout: 120_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (String(req.url || "").startsWith("/inner")) {
      res.end("<!doctype html><title>inner</title><input id=name><select id=lv><option>6</option><option>9</option></select><button id=btn onclick=\"document.getElementById('out').textContent='hi '+document.getElementById('name').value\">go</button><div id=out></div>");
      return;
    }
    res.end("<!doctype html><title>outer</title><h1 id=outer>OUTER</h1><iframe id=inner src=\"/inner\" style=\"width:500px;height:300px\"></iframe>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-frame-"));
  try {
    const runDir = join(root, "run");
    const shotsDir = join(runDir, "shots");
    mkdirSync(shotsDir, { recursive: true });
    const base = `http://127.0.0.1:${fixture.address().port}`;
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "check",
      scene: {
        name: "Frame Steps",
        target: { url: `${base}/`, viewport: { width: 720, height: 480 }, headless: true },
        capture: { mode: "jpeg-stitch", fps: 10 },
        pacing: { preStepMs: 0, settleMs: 0, minStepMs: 0, holdScale: 1, postStepMs: 0, typingDelayMs: 0 },
        steps: [
          { action: "goto", url: `${base}/`, id: "outer" },
          { action: "type", frame: "#inner", selector: "#name", text: "abc", id: "frame-type" },
          { action: "click", frame: "#inner", selector: "#btn", id: "frame-click" },
          { action: "select", frame: "#inner", selector: "#lv", value: "9", id: "frame-select" },
          { action: "evaluate", frame: "#inner", fn: "document.querySelector('#lv')?.value === '9'", id: "frame-select-value" },
          { action: "evaluate", frame: "#inner", fn: "document.querySelector('#out')?.textContent === 'hi abc'", id: "frame-eval" },
          { action: "wait", ms: 50, frame: "#inner", expect: [{ kind: "text", text: "hi abc" }], id: "frame-expect" },
          { action: "evaluate", fn: "document.querySelector('#outer')?.textContent === 'OUTER'", id: "back-outer" },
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
    const ended = events.filter((e) => e.t === "step-end").map((e) => e.id || e.action);
    assert.ok(ended.length >= 5, `steps ran: ${JSON.stringify(ended)}`);
    assert.ok(!events.some((e) => e.t === "step-error"), `no step errors: ${JSON.stringify(events.filter((e) => e.t === "step-error"))}`);
  } finally {
    fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});
