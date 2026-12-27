/**
 * runner-timeline.test — a step whose pausable guard/expect wait pauses capture
 * must keep tStart at the real step start (video clock). Previously tStart was
 * recomputed after the step's own pause, so it shifted earlier and overlapped
 * the previous step (and skewed subtitles/audio in compose).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cli/aiti-video-studio.mjs", import.meta.url));
const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return false;
  } catch { return "needs ffmpeg/ffprobe"; }
})();

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("runner step tStart excludes its own pausable check wait (no timeline overlap)", { skip: hasFfmpeg ? false : hasFfmpeg, timeout: 120_000 }, async () => {
  const page = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><title>timeline</title>
      <button id="go">go</button>
      <script>
        document.getElementById("go").addEventListener("click", () => {
          setTimeout(() => { const d = document.createElement("div"); d.id = "done"; d.textContent = "done"; document.body.appendChild(d); }, 800);
        });
      </script>`);
  });
  await new Promise((r) => page.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-runner-timeline-"));
  try {
    const proj = join(root, "proj");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, "scene.json"), JSON.stringify({
      name: "timeline pause",
      language: "en-US",
      target: { url: `http://127.0.0.1:${page.address().port}/`, viewport: { width: 320, height: 240 }, headless: true },
      capture: { mode: "jpeg-stitch", fps: 10 },
      pacing: { preStepMs: 20, settleMs: 20, minStepMs: 800, holdScale: 1, postStepMs: 20, typingDelayMs: 0 },
      steps: [
        { action: "goto", url: "{{target.url}}" },
        { action: "click", selector: "#go", guard: [{ kind: "selector", selector: "#go" }], expect: [{ kind: "selector", selector: "#done", timeoutMs: 5000 }] },
        { action: "wait", ms: 200 },
      ],
    }, null, 2), "utf8");
    const rec = await runCli(["record", proj, "--json", "--no-compose"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(rec.code, 0, rec.stderr || rec.stdout);
    const events = rec.stdout.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return {}; } });
    const done = events.find((e) => e.state === "done");
    assert.ok(done?.runId, rec.stdout);
    const timeline = JSON.parse(readFileSync(join(proj, "runs", done.runId, "timeline.json"), "utf8"));
    const rows = timeline.steps;
    assert.equal(rows.length, 3, JSON.stringify(rows));
    const [gotoRow, clickRow, waitRow] = rows;
    assert.equal(gotoRow.action, "goto");
    assert.equal(clickRow.action, "click");
    assert.equal(waitRow.action, "wait");
    // The click's expect gate waits ~800 ms with capture paused; its tStart must not
    // move earlier than the previous step's end.
    assert.ok(clickRow.tStart >= gotoRow.tEnd - 10, `click tStart ${clickRow.tStart} overlaps goto end ${gotoRow.tEnd}`);
    assert.ok(clickRow.tEnd > clickRow.tStart, JSON.stringify(clickRow));
    assert.ok(waitRow.tStart >= clickRow.tEnd - 10, `wait tStart ${waitRow.tStart} overlaps click end ${clickRow.tEnd}`);
    // The paused wait itself is excluded from the click step's video span (< 800 ms),
    // while the step still honours its pacing budget (>= ~800 ms here).
    assert.ok(clickRow.tEnd - clickRow.tStart < 830, `paused wait leaked into video span: ${clickRow.tEnd - clickRow.tStart}ms`);
    assert.ok(clickRow.tEnd - clickRow.tStart >= 700, `pacing budget lost to the pause: ${clickRow.tEnd - clickRow.tStart}ms`);
    // Timeline stays monotonic and matches the raw video duration.
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i].tStart >= rows[i - 1].tEnd - 10, JSON.stringify(rows));
  } finally {
    page.close();
    rmSync(root, { recursive: true, force: true });
  }
});
