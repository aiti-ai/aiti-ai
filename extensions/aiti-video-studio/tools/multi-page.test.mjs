import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function baseScene(steps, extra = {}) {
  return { name: "multi-page", target: { url: "https://example.com/", headless: true }, steps, ...extra };
}

test("switch-page validates its target fields", () => {
  let v = validateScene(baseScene([{ action: "switch-page" }]));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /needs one of to\/urlContains\/titleContains\/index/);

  v = validateScene(baseScene([{ action: "switch-page", to: "sideways" }]));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /to: opener\|popup\|last/);

  v = validateScene(baseScene([{ action: "switch-page", to: "opener", index: -1 }]));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /index: integer >= 0/);

  v = validateScene(baseScene([{ action: "switch-page", urlContains: "example" }], { capture: { followPopup: "yes" } }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /capture\.followPopup: boolean/);

  v = validateScene(baseScene([{ action: "switch-page", urlContains: "example", titleContains: "Example", index: 0 }]));
  assert.equal(v.ok, true, v.errors.join("\n"));

  // capture.readySelector: pre-capture page readiness
  v = validateScene(baseScene([{ action: "waitFor", selector: "body" }], { capture: { readySelector: "" } }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /capture\.readySelector: non-empty/);
  v = validateScene(baseScene([{ action: "waitFor", selector: "body" }], { capture: { readySelector: "h1", settleMs: 20000 } }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /capture\.settleMs: 0\.\.10000/);
  v = validateScene(baseScene([{ action: "waitFor", selector: "body" }], { capture: { readySelector: "h1", settleMs: 500 } }));
  assert.equal(v.ok, true, v.errors.join("\n"));
});

test("runner follows a popup, switches back by to/title/url and forward again", { timeout: 120_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (String(req.url || "").startsWith("/child")) {
      res.end("<!doctype html><title>child page</title><h1 id=child>CHILD</h1>");
      return;
    }
    res.end("<!doctype html><title>opener page</title><h1 id=opener>OPENER</h1><a id=go href=\"/child\" target=\"_blank\" rel=\"opener\">open child</a>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-multi-page-"));
  try {
    const runDir = join(root, "run");
    const shotsDir = join(runDir, "shots");
    mkdirSync(shotsDir, { recursive: true });
    const base = `http://127.0.0.1:${fixture.address().port}`;
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "Multi Page",
        target: { url: `${base}/`, viewport: { width: 640, height: 360 }, headless: true },
        capture: { mode: "jpeg-stitch", fps: 10 },
        pacing: { preStepMs: 0, settleMs: 0, minStepMs: 0, holdScale: 1, postStepMs: 0, typingDelayMs: 0 },
        steps: [
          { action: "goto", url: `${base}/`, id: "open-opener" },
          { action: "click", selector: "#go", followPopup: true, id: "open-popup" },
          { action: "evaluate", fn: "document.querySelector('#child')?.textContent === 'CHILD'", id: "child-visible" },
          { action: "switch-page", to: "opener", id: "back-opener" },
          { action: "evaluate", fn: "document.querySelector('#opener')?.textContent === 'OPENER'", id: "opener-visible" },
          { action: "switch-page", to: "popup", id: "forward-popup" },
          { action: "evaluate", fn: "document.querySelector('#child')?.textContent === 'CHILD'", id: "child-again" },
          { action: "switch-page", to: "opener", id: "back-opener-2" },
          { action: "switch-page", urlContains: "/child", id: "by-url" },
          { action: "switch-page", to: "opener", id: "back-opener-3" },
          { action: "switch-page", titleContains: "child page", id: "by-title" },
          { action: "switch-page", to: "opener", id: "back-opener-4" },
          { action: "switch-page", index: 1, id: "by-index" },
          { action: "switch-page", to: "opener", id: "back-opener-5" },
          { action: "switch-page", to: "last", id: "by-last" },
          { action: "evaluate", fn: "document.querySelector('#child')?.textContent === 'CHILD'", id: "child-final" },
        ],
      },
      runDir, shotsDir, projectDir: root, videoDir: join(runDir, "video"),
      viewport: { width: 640, height: 360 }, headless: true,
      narrations: [],
    }, null, 2));

    const r = await runRunner(job);
    const out = `${r.stdout || ""}\n${r.stderr || ""}`;
    assert.equal(r.status, 0, `runner failed: ${out.slice(-1500)}`);
    const events = String(r.stdout || "").trim().split("\n").map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    const switches = events.filter((e) => e.t === "page-switch");
    assert.ok(switches.length >= 3, `expected >=3 page switches, got ${JSON.stringify(switches)}`);
    assert.ok(switches.some((e) => e.reason === "popup"), "click should follow the popup");
    assert.ok(switches.filter((e) => e.reason === "switch-page").length >= 7, `manual switches for every mode: ${JSON.stringify(switches)}`);
    const endedIds = events.filter((e) => e.t === "step-end").map((e) => e.action);
    assert.ok(endedIds.includes("evaluate"), "evaluate steps ran");
    const manifest = join(runDir, "frames", "frames.json");
    assert.ok(existsSync(manifest), "frames manifest written");
    const frames = JSON.parse(readFileSync(manifest, "utf8")).frames;
    assert.ok(frames.length > 0, "captured frames after page switches");
    for (let i = 1; i < frames.length; i++) {
      assert.ok(frames[i].tsSec >= frames[i - 1].tsSec - 0.05, `frame timestamps stay monotonic across pages (${i}: ${frames[i - 1].tsSec} -> ${frames[i].tsSec})`);
    }
  } finally {
    fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});
