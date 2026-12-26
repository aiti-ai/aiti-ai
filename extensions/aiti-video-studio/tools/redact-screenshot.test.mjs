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
