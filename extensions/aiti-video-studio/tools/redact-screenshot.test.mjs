import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = new URL("../cli/aiti-video-studio.mjs", import.meta.url).pathname;

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env, AITI_TEST_USE_HOST_DESKTOP: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

test("scene redact also masks the screenshot (CSS filter applies before capture)", { skip: !hasFfmpeg ? "needs ffmpeg to sample pixels" : false, timeout: 120_000 }, async () => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="margin:0;background:#fff">
      <div id="secret" style="background:#ff0000;width:200px;height:200px"></div>
      <div id="plain" style="background:#00ff00;width:200px;height:200px"></div>
    </body></html>`);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-redact-shot-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "Redact shot",
    redact: [{ selector: "#secret", mode: "cover" }],
    target: { url: `http://127.0.0.1:${srv.address().port}/`, viewport: { width: 420, height: 240 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "screenshot", name: "after-redact" },
    ],
  }, null, 2));
  try {
    const res = await runCli(["record", project, "--json", "--no-compose"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 0, res.stderr);
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const shot = join(project, "runs", dirs[0], "shots", "after-redact.png");
    const sample = (xy) => [...execFileSync("ffmpeg", ["-v", "error", "-i", shot, "-vf", `crop=1:1:${xy},format=rgb24`, "-f", "rawvideo", "-"], { maxBuffer: 16 })];
    // The two blocks stack vertically (block layout): #secret at y=40, #plain at y=220.
    const secretPx = sample("40:40");
    const plainPx = sample("40:220");
    assert.ok(plainPx[1] > 180 && plainPx[0] < 80, `plain area should stay green: ${plainPx}`);
    assert.ok(!(secretPx[0] > 180 && secretPx[1] < 80), `redacted area must not be pure red anymore: ${secretPx}`);
  } finally { srv.close(); }
});

test("scene and step redact apply inside a same-origin iframe and restore after the step", { skip: !hasFfmpeg ? "needs ffmpeg to sample pixels" : false, timeout: 120_000 }, async () => {
  const frameHtml = `<!doctype html><html><body style="margin:0;background:#fff">
    <div id="inner-secret" style="background:#ff0000;width:120px;height:120px;display:inline-block"></div>
    <div id="inner-plain" style="background:#00ff00;width:120px;height:120px;display:inline-block"></div>
  </body></html>`;
  const mainHtml = `<!doctype html><html><body style="margin:0;background:#fff">
    <iframe id="child" src="/frame.html" style="display:block;border:0;width:360px;height:120px"></iframe>
    <div id="outer-plain" style="background:#00ff00;width:360px;height:120px"></div>
  </body></html>`;
  const srv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(req.url === "/frame.html" ? frameHtml : mainHtml);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-redact-iframe-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  const reloadFrame = `new Promise((resolve) => {
    const f = document.getElementById("child");
    f.addEventListener("load", () => resolve(true), { once: true });
    f.contentWindow.location.reload();
  })`;
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "Redact iframe",
    redact: [{ selector: "#inner-secret", mode: "cover" }],
    target: { url: `http://127.0.0.1:${srv.address().port}/`, viewport: { width: 420, height: 260 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "wait", name: "Mask", ms: 20, redact: [{ selector: "#inner-plain", mode: "cover" }] },
      { action: "wait", name: "After", ms: 20 },
      { action: "evaluate", name: "Reload frame", fn: reloadFrame, redact: [{ selector: "#inner-plain", mode: "cover" }] },
      { action: "wait", name: "Restore", ms: 20 },
    ],
  }, null, 2));
  try {
    const res = await runCli(["record", project, "--json", "--no-compose"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 0, res.stderr);
    const runDir = join(project, "runs", readdirSync(join(project, "runs")).find((d) => !d.startsWith(".")));
    const shot = (i) => join(runDir, "shots", `step-0${i}.png`);
    const sample = (file, xy) => [...execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `crop=1:1:${xy},format=rgb24`, "-f", "rawvideo", "-"], { maxBuffer: 16 })];
    const isRed = (px) => px[0] > 150 && px[1] < 80 && px[2] < 80;
    const isGreen = (px) => px[1] > 150 && px[0] < 80 && px[2] < 80;
    const secretAt = (file) => sample(file, "40:40");
    const plainAt = (file) => sample(file, "180:40");
    const outerAt = (file) => sample(file, "40:180");
    // Step 0 (goto): global scene rule masks #inner-secret inside the iframe; #inner-plain stays green.
    assert.ok(!isRed(secretAt(shot(0))), `iframe red block must be masked by scene.redact: ${secretAt(shot(0))}`);
    assert.ok(isGreen(plainAt(shot(0))), `iframe plain block must stay green before step redact: ${plainAt(shot(0))}`);
    assert.ok(isGreen(outerAt(shot(0))), `main page content must stay green: ${outerAt(shot(0))}`);
    // Step 1: step.redact reaches the same-origin iframe too.
    assert.ok(!isRed(secretAt(shot(1))), `iframe red block must stay masked during step: ${secretAt(shot(1))}`);
    assert.ok(!isGreen(plainAt(shot(1))), `iframe plain block must be masked by step.redact: ${plainAt(shot(1))}`);
    // Step 2: restoring the global plan clears the step mask inside the iframe.
    assert.ok(isGreen(plainAt(shot(2))), `iframe plain block must be restored after step: ${plainAt(shot(2))}`);
    // Step 3: reloading the iframe during a step re-applies the active step plan to the new document.
    assert.ok(!isGreen(plainAt(shot(3))), `iframe step.redact must survive iframe reload: ${plainAt(shot(3))}`);
    assert.ok(!isRed(secretAt(shot(3))), `global rule must survive iframe reload: ${secretAt(shot(3))}`);
    // Step 4: leaving the step restores the global-only plan on the reloaded iframe.
    assert.ok(isGreen(plainAt(shot(4))), `iframe plain block must be restored after reload step: ${plainAt(shot(4))}`);
  } finally { srv.close(); }
});
