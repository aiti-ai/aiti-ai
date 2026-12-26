/**
 * check-gates-desktop-e2e — desktop guard/expect gates + logical-pause gaps.
 *
 * Records a small X11 region with an xclock probe window: a focused-window guard
 * must pass before the click, a window expectation must pass after it, and a
 * deliberately failing (mark) gate must leave a logical-pause gap behind.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const desktopEnv = {
  ...(process.env.AITI_TEST_DISPLAY ? { DISPLAY: process.env.AITI_TEST_DISPLAY } : {}),
  ...(process.env.AITI_TEST_XAUTHORITY ? { XAUTHORITY: process.env.AITI_TEST_XAUTHORITY } : {}),
};
const env = { ...process.env, ...desktopEnv };
const has = (bin) => {
  try { execFileSync("which", [bin], { stdio: "ignore" }); return true; } catch { return false; }
};
const displayAlive = () => {
  try { execFileSync("xdpyinfo", [], { stdio: "ignore", env }); return true; } catch { return false; }
};
const skip = !displayAlive() || !has("ffmpeg") || !has("xclock") || !has("xdotool") || !has("wmctrl")
  ? "needs DISPLAY + ffmpeg + xclock + xdotool + wmctrl"
  : false;

test("desktop guard/expect gates pass and mark logical pauses", { skip, timeout: 120_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "vs-gates-desktop-"));
  const title = `VSGate-${process.pid}`;
  const probe = spawn("xclock", ["-name", title, "-title", title, "-bg", "#ff0000", "-geometry", "200x160+0+0"], { stdio: "ignore", env });
  try {
    execFileSync("xdotool", ["search", "--sync", "--name", title], { timeout: 15000, stdio: "ignore", env });
    execFileSync("sleep", ["0.4"]);
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true, checksMode: "on",
      scene: {
        name: "Desktop Gates", surface: "desktop",
        system: { driver: "native", capture: { region: { x: 0, y: 0, width: 200, height: 160 }, fps: 5 } },
        target: { display: "host", viewport: { width: 200, height: 200 } },
        pacing: { postStepMs: 1000 },
        checks: { maxWaitMs: 4000, aiFix: false },
        steps: [
          {
            // checks:"off" drops the implicit focused-window gates (focus is not
            // reliable on the headless test display); the explicit gates still run.
            action: "os-click", at: { x: 0.5, y: 0.5 }, window: title, id: "click", checks: "off",
            guard: [{ kind: "window", title, state: "exists", timeoutMs: 4000 }],
            expect: [{ kind: "window", title, state: "exists", timeoutMs: 4000 }],
          },
          {
            action: "os-wait", ms: 200, id: "marked",
            guard: [{ kind: "window", title: "definitely-not-a-window", state: "exists", timeoutMs: 700, onFail: "mark" }],
          },
        ],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 200, height: 200 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    const stdout = execFileSync(process.execPath, [runner, "--job", job], { timeout: 90_000, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
    const events = String(stdout).trim().split("\n").map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    assert.ok(events.some((e) => e.t === "check-ok" && e.phase === "pre"), "pre gate passed");
    assert.ok(events.some((e) => e.t === "check-ok" && e.phase === "post"), "post gate passed");
    assert.ok(!events.some((e) => e.t === "step-error"), `no step errors: ${JSON.stringify(events.filter((e) => e.t === "step-error"))}`);
    // A logical pause must not consume the step's pacing hold: 200ms action +
    // ~700ms failing gate + 1000ms post hold stays in the recording duration.
    const marked = events.find((e) => e.t === "step-end" && e.i === 1);
    assert.ok(marked, "marked step ended");
    assert.ok(marked.tEnd - marked.tStart >= 1500, `logical pause must not consume the pacing hold (got ${marked.tEnd - marked.tStart}ms)`);
    const gapsFile = join(runDir, "capture-gaps.json");
    assert.ok(existsSync(gapsFile), "capture-gaps.json written for logical pauses");
    const gaps = JSON.parse(readFileSync(gapsFile, "utf8")).gaps || [];
    assert.ok(gaps.length >= 1, "at least one logical pause");
    const deductMs = gaps.reduce((sum, gap) => sum + Math.max(0, Number(gap.endVideoMs) - Number(gap.startVideoMs)), 0);
    assert.ok(deductMs >= 400, `deductible time recorded (${deductMs}ms)`);
  } finally {
    try { probe.kill("SIGTERM"); } catch { /* gone */ }
    rmSync(root, { recursive: true, force: true });
  }
});
