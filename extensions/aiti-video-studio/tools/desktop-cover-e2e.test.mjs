/**
 * desktop-cover-e2e — a system recording really contains the cover pixels.
 *
 * Records a red probe window with a `system.redact` region over its left half, then samples
 * the encoded frame: covered pixels must be the cover color, the rest must stay red.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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
const widgetBinary = (() => {
  const explicit = String(process.env.AITI_DESKTOP_WIDGET_BIN || "").trim();
  if (explicit && existsSync(explicit)) return explicit;
  const candidate = join(homedir(), ".pi", "bin", process.platform === "win32" ? "aiti-desktop-widget.exe" : "aiti-desktop-widget");
  return existsSync(candidate) ? candidate : "";
})();
const hasWidgetPackage = await import("@aiti-ai/widget-interaction").then(() => true).catch(() => false);
const skip = !displayAlive() || !has("ffmpeg") || !has("ffprobe") || !has("xclock") || !has("xdotool")
  ? "needs DISPLAY + ffmpeg/ffprobe + xclock + xdotool"
  : !widgetBinary
    ? "needs the aiti-desktop-widget binary (AITI_DESKTOP_WIDGET_BIN or ~/.pi/bin)"
    : !hasWidgetPackage
      ? "needs @aiti-ai/widget-interaction in node_modules"
      : false;

function pixel(file, x, y) {
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `crop=1:1:${x}:${y},format=rgb24`, "-f", "rawvideo", "-"], { maxBuffer: 16 });
  return [raw[0], raw[1], raw[2]];
}

test("system.redact covers its region in the recorded video", { skip }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-cover-e2e-"));
  const title = `VS Cover ${process.pid}`;
  const probe = spawn("xclock", ["-name", title, "-title", title, "-bg", "#ff0000", "-geometry", "200x160+0+0"], { stdio: "ignore", env });
  try {
    execFileSync("xdotool", ["search", "--sync", "--name", title], { timeout: 15000, stdio: "ignore", env });
    execFileSync("sleep", ["0.4"]);
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "Cover E2E", surface: "desktop",
        system: {
          driver: "native",
          capture: { region: { x: 0, y: 0, width: 200, height: 160 }, fps: 5 },
          redact: [{ region: { x: 0, y: 0, width: 100, height: 160 }, color: "#00ff00" }],
        },
        target: { display: "host", viewport: { width: 200, height: 160 } },
        steps: [{ action: "os-wait", ms: 1400 }],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 200, height: 160 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    const started = Date.now();
    execFileSync(process.execPath, [runner, "--job", job], { timeout: 60000, stdio: ["ignore", "pipe", "pipe"], env });
    const raw = join(runDir, "raw.mp4");
    assert.ok(existsSync(raw), "raw.mp4");
    const frame = join(root, "frame.png");
    // Covers settle before the recorder starts, so even the first frames must be covered.
    execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", "0.1", "-i", raw, "-frames:v", "1", frame]);
    const covered = pixel(frame, 20, 80);
    const visible = pixel(frame, 180, 80);
    t.diagnostic(`covered=${covered.join(",")} visible=${visible.join(",")} in ${Date.now() - started}ms`);
    assert.ok(covered[1] > 200 && covered[0] < 90 && covered[2] < 90, `covered half should be the green cover, got ${covered.join(",")}`);
    assert.ok(visible[0] > 200 && visible[1] < 90 && visible[2] < 90, `uncovered half should stay red, got ${visible.join(",")}`);
  } finally {
    probe.kill("SIGTERM");
    rmSync(root, { recursive: true, force: true });
  }
});

test("system.redact mosaic is applied to the recording", { skip: !displayAlive() || !has("ffmpeg") || !has("ffprobe") ? "needs DISPLAY + ffmpeg/ffprobe" : false }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-mosaic-e2e-"));
  try {
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "Mosaic E2E", surface: "desktop",
        system: {
          driver: "native",
          capture: { region: { x: 0, y: 0, width: 200, height: 200 }, fps: 5 },
          redact: [{ region: { x: 0, y: 0, width: 120, height: 120 }, mode: "mosaic", blocks: 12 }],
        },
        target: { display: "host", viewport: { width: 200, height: 200 } },
        steps: [{ action: "os-wait", ms: 700 }],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 200, height: 200 }, headless: true, display: "host",
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    const out = String(execFileSync(process.execPath, [runner, "--job", job], { timeout: 60000, stdio: ["ignore", "pipe", "pipe"], env }));
    t.diagnostic(out.split("\n").filter((line) => line.includes("mosaic")).join(" | "));
    assert.match(out, /desktop mosaic applied/);
    const raw = join(runDir, "raw.mp4");
    assert.ok(existsSync(raw), "raw.mp4 rewritten in place");
    const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", raw], { encoding: "utf8" }).trim());
    assert.ok(duration > 0.3, `mosaic pass keeps a playable video (got ${duration}s)`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
