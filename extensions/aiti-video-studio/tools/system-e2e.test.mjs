import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDesktopMonitors, resolveDesktopEnv } from "../server/desktop-probe.ts";
import { desktopWidgetBin } from "../runner/caption-server.mjs";

/** Desktop env pinned by run-tests.mjs so a test that mutates process.env cannot leak. */
const desktopEnv = {
  ...(process.env.AITI_TEST_DISPLAY ? { DISPLAY: process.env.AITI_TEST_DISPLAY } : {}),
  ...(process.env.AITI_TEST_XAUTHORITY ? { XAUTHORITY: process.env.AITI_TEST_XAUTHORITY } : {}),
};
/** Re-checked at test start: the shared Xvfb can die mid-suite (OOM/crash). */
function displayAlive() {
  try { execFileSync("xdpyinfo", [], { stdio: "ignore", env: { ...process.env, ...desktopEnv } }); return true; } catch { return false; }
}
const hasDisplay = displayAlive();
const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const has = (bin) => { try { execFileSync("which", [bin], { stdio: "ignore" }); return true; } catch { return false; } };
const hasProbeWindow = (() => { for (const bin of ["xclock", "xmessage"]) { if (has(bin)) return bin; } return ""; })();

/** Run the desktop runner and surface its stdout on failure (JSONL events only). */
function runSystemRunner(runner, job, env, timeout = 60000) {
  try {
    return execFileSync(process.execPath, [runner, "--job", job], { timeout, stdio: ["ignore", "pipe", "pipe"], env });
  } catch (e) {
    const out = String(e?.stdout || "") + String(e?.stderr || "");
    const lines = out.split("\n").filter(Boolean).slice(-12);
    throw new Error(`system-runner failed (${e?.status ?? "?"}): ${lines.join(" | ").slice(-1200)}`);
  }
}

function spawnProbeWindow(title, preferred) {
  const app = preferred || (hasProbeWindow === "xclock" && has("xmessage") ? "xmessage" : hasProbeWindow);
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    const args = app === "xclock"
      ? ["-name", title, "-title", title, "-bg", "#ff0000", "-geometry", "320x200+40+40"]
      : ["-name", title, "-title", title, "-bg", "#ff0000", "-geometry", "320x200+40+40", "window probe"];
    const win = spawn(app, args, { stdio: "ignore" });
    try {
      const id = execFileSync("xdotool", ["search", "--sync", "--name", title], { timeout: 15000, encoding: "utf8" }).trim().split("\n")[0];
      try { execFileSync("wmctrl", ["-r", title, "-b", "add,above"], { timeout: 3000, stdio: "ignore" }); } catch { /* optional */ }
      // X11 has no guaranteed backing store: another window left over from an earlier
      // test can sit on top and the screen grab would sample its pixels instead.
      try { execFileSync("xdotool", ["windowraise", id], { timeout: 3000, stdio: "ignore" }); } catch { /* optional */ }
      try { execFileSync("xdotool", ["windowactivate", "--sync", id], { timeout: 3000, stdio: "ignore" }); } catch { /* needs EWMH */ }
      execFileSync("sleep", ["0.4"]);
      return win;
    } catch (e) {
      last = e;
      try { win.kill("SIGTERM"); } catch { /* gone */ }
      execFileSync("sleep", ["0.4"]);
    }
  }
  throw last;
}

test("system runner records an X11 frame without browser capture", { skip: !hasDisplay || !hasFfmpeg ? "needs a reachable DISPLAY + ffmpeg" : false }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-system-e2e-"));
  if (!displayAlive()) { t.skip("shared virtual display died mid-suite"); return; }
  try {
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "System E2E", surface: "desktop",
        system: { driver: "native", capture: { region: { x: 0, y: 0, width: 200, height: 160 }, fps: 5 } },
        target: { display: "host", viewport: { width: 200, height: 160 } },
        steps: [{ action: "os-wait", ms: 1000 }],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 200, height: 160 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    runSystemRunner(runner, job, { ...process.env, ...desktopEnv });
    const raw = join(runDir, "raw.mp4");
    assert.ok(existsSync(raw), "raw.mp4");
    assert.ok(statSync(raw).size > 0, "raw.mp4 non-empty");
    const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", raw], { encoding: "utf8" }).trim());
    assert.ok(dur >= 0.8 && dur <= 2.5, `static wait should record ~1s (got ${dur}s)`);
    assert.match(readFileSync(join(runDir, "timeline-source.json"), "utf8"), /"surface": "desktop"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("system runner locks capture to a window's client geometry", { skip: !hasDisplay || !hasFfmpeg || !hasProbeWindow ? "needs DISPLAY + ffmpeg + xclock/xmessage" : false }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-system-window-"));
  if (!displayAlive()) { t.skip("shared virtual display died mid-suite"); return; }
  const title = `VS Win ${process.pid}`;
  const win = spawnProbeWindow(title, "xclock");
  try {
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "System Window E2E", surface: "desktop",
        system: { driver: "native", capture: { window: title, fps: 10 } },
        target: { display: "host", viewport: { width: 320, height: 200 } },
        steps: [{ action: "os-wait", ms: 900 }, { action: "os-screenshot", name: "win" }],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 320, height: 200 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    runSystemRunner(runner, job, { ...process.env, ...desktopEnv });
    const raw = join(runDir, "raw.mp4");
    const dims = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", raw], { encoding: "utf8" }).trim();
    assert.equal(dims, "320,200", `capture should use client geometry, got ${dims}`);
    const shot = join(runDir, "shots", "win.png");
    assert.ok(existsSync(shot), "window screenshot");
    const rgb = execFileSync("ffmpeg", ["-v", "error", "-i", shot, "-vf", "crop=1:1:5:5,format=rgb24", "-f", "rawvideo", "-"], { maxBuffer: 16 });
    assert.ok(rgb[0] > 200 && rgb[1] < 80 && rgb[2] < 80, `window background should be red, got ${[...rgb].join(",")}`);
  } finally { win.kill("SIGTERM"); rmSync(root, { recursive: true, force: true }); }
});

test("window follow records the client window via window_id", { skip: !hasDisplay || !hasFfmpeg || !hasProbeWindow ? "needs DISPLAY + ffmpeg + xclock/xmessage" : false }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-window-follow-"));
  if (!displayAlive()) { t.skip("shared virtual display died mid-suite"); return; }
  const title = `VS Follow ${process.pid}`;
  const win = spawnProbeWindow(title);
  try {
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "Window Follow E2E", surface: "desktop",
        system: { driver: "native", capture: { window: title, fps: 10, follow: true } },
        target: { display: "host", viewport: { width: 320, height: 200 } },
        steps: [
          { action: "os-wait", ms: 600 },
          { action: "os-window", title, x: 500, y: 260, width: 320, height: 200 },
          { action: "os-wait", ms: 600 },
        ],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 320, height: 200 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    runSystemRunner(runner, job, { ...process.env, ...desktopEnv });
    const raw = join(runDir, "raw.mp4");
    const dims = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", raw], { encoding: "utf8" }).trim();
    assert.equal(dims, "320,200", `window_id capture should use client size, got ${dims}`);
    const source = JSON.parse(readFileSync(join(runDir, "timeline-source.json"), "utf8"));
    assert.equal(source.follow, true);
    assert.equal(source.followMode, "window_id");
    assert.ok(Number(source.windowId) > 0);
  } finally { win.kill("SIGTERM"); rmSync(root, { recursive: true, force: true }); } 
});

test("window resize falls back to screen-crop instead of fixed window_id", { skip: !hasDisplay || !hasFfmpeg || !hasProbeWindow ? "needs DISPLAY + ffmpeg + xclock/xmessage" : false }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-window-resize-"));
  if (!displayAlive()) { t.skip("shared virtual display died mid-suite"); return; }
  const title = `VS Resize ${process.pid}`;
  const win = spawnProbeWindow(title);
  try {
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "Window Resize E2E", surface: "desktop",
        system: { driver: "native", capture: { window: title, fps: 10, follow: true } },
        target: { display: "host", viewport: { width: 320, height: 200 } },
        steps: [
          { action: "os-wait", ms: 400 },
          { action: "os-window", title, x: 220, y: 180, width: 400, height: 250 },
          { action: "os-wait", ms: 500 },
        ],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 320, height: 200 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    runSystemRunner(runner, job, { ...process.env, ...desktopEnv });
    const raw = join(runDir, "raw.mp4");
    const dims = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", raw], { encoding: "utf8" }).trim();
    assert.notEqual(dims, "320,200", `resize should use full-screen fallback, got ${dims}`);
    const source = JSON.parse(readFileSync(join(runDir, "timeline-source.json"), "utf8"));
    assert.equal(source.follow, true);
    assert.equal(source.followMode, "screen-crop");
  } finally { win.kill("SIGTERM"); rmSync(root, { recursive: true, force: true }); }
});

test("system runner records the selected monitor", { skip: !hasDisplay || !hasFfmpeg ? "needs DISPLAY + ffmpeg" : false }, async (t) => {
  let env, monitors;
  try {
    env = await resolveDesktopEnv("host");
    monitors = await listDesktopMonitors(env);
  } catch (e) {
    t.skip(`desktop host display unavailable: ${String(e?.message || e)}`);
    return;
  }
  if (!monitors.length) { t.skip(`xrandr reports no monitors on ${env.DISPLAY}`); return; }
  const mon = monitors[0];
  const root = mkdtempSync(join(tmpdir(), "vs-monitor-"));
  try {
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "Monitor E2E", surface: "desktop",
        system: { driver: "native", capture: { monitor: mon.name, fps: 10 } },
        target: { display: "host", viewport: { width: 640, height: 360 } },
        steps: [{ action: "os-wait", ms: 500 }],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 640, height: 360 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    // Use the same DISPLAY/XAUTHORITY that produced the monitor list; the runner
    // reads process.env.DISPLAY, so inheriting the test env alone breaks when the
    // resolved host display differs from the shell's DISPLAY.
    execFileSync(process.execPath, [runner, "--job", job], { env: { ...process.env, ...env }, timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
    const raw = join(runDir, "raw.mp4");
    const dims = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", raw], { encoding: "utf8" }).trim();
    assert.equal(dims, `${mon.width},${mon.height}`, `raw should be monitor size ${mon.name}`);
    const source = JSON.parse(readFileSync(join(runDir, "timeline-source.json"), "utf8"));
    assert.equal(source.monitor, mon.name);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("system runner maps os input to a MCP computer tool", { skip: !hasDisplay || !hasFfmpeg ? "needs DISPLAY + ffmpeg" : false }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-mcp-e2e-"));
  if (!displayAlive()) { t.skip("shared virtual display died mid-suite"); return; }
  try {
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const log = join(root, "mcp-calls.jsonl");
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "MCP Driver", surface: "desktop",
        system: {
          driver: "mcp",
          mcp: { command: process.execPath, args: [join(import.meta.dirname, "fixtures", "mcp-echo.mjs")] },
          capture: { region: { x: 0, y: 0, width: 320, height: 240 }, fps: 5 },
        },
        target: { display: "host", viewport: { width: 320, height: 240 } },
        steps: [
          { action: "os-click", at: { x: 0.5, y: 0.5 } },
          { action: "os-type", text: "mcp hello" },
        ],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 320, height: 240 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    execFileSync(process.execPath, [runner, "--job", job], { timeout: 30000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...desktopEnv, MCP_LOG: log } });
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(calls.some((c) => c.arguments?.action === "left_click"), "click mapped");
    assert.ok(calls.some((c) => c.arguments?.action === "type" && c.arguments.text === "mcp hello"), "type mapped");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("desktop annotation widget renders marks and writes the burn-in marker", { skip: !hasDisplay || !hasFfmpeg || !desktopWidgetBin() ? "needs DISPLAY + ffmpeg + aiti-desktop-widget" : false }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-system-annotate-"));
  if (!displayAlive()) { t.skip("shared virtual display died mid-suite"); return; }
  try {
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "System Annotate Widget", surface: "desktop",
        system: { driver: "native", capture: { region: { x: 0, y: 0, width: 400, height: 240 }, fps: 5 } },
        target: { display: "host", viewport: { width: 400, height: 240 } },
        steps: [
          { action: "os-wait", ms: 300, annotate: { surface: "widget", marks: [{ rect: { x: 40, y: 40, width: 160, height: 80 }, label: "LIVE", level: "fail" }], legend: { title: "Live" } } },
          { action: "os-wait", ms: 400 },
        ],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 400, height: 240 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    runSystemRunner(runner, job, { ...process.env, ...desktopEnv }, 90000);
    const marker = JSON.parse(readFileSync(join(runDir, "annotate-widget.json"), "utf8"));
    assert.deepEqual(marker.steps, [0], "the widget-rendered step is marked so burn-in skips it");
    assert.ok(existsSync(join(runDir, "annotate-widget-0.html")), "annotation page written");
    assert.match(readFileSync(join(runDir, "annotate-widget-0.html"), "utf8"), /vs-ann-box/);
    assert.ok(existsSync(join(runDir, "raw.mp4")), "raw.mp4 recorded");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
