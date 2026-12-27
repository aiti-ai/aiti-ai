import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBrowserCaptureProgram } from "../server/browser-capture.ts";

const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function pixelAt(file, x, y, atSec) {
  return execFileSync("ffmpeg", ["-v", "error", "-ss", String(atSec), "-i", file, "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-"], { maxBuffer: 16 });
}

test("browser step segments hard-cut into the desktop video", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-browser-capture-"));
  try {
    mkdirSync(join(root, "browser-segments"), { recursive: true });
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const seg = join(root, "browser-segments", "seg-01.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x240:r=30", "-t", "0.4", "-pix_fmt", "yuv420p", seg], { stdio: "ignore" });
    const out = await buildBrowserCaptureProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 1, tStart: 200, tEnd: 600, action: "browser-click", browserSegment: { file: "browser-segments/seg-01.mp4" } }] },
      fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.file, "surface.mp4");
    assert.equal(out?.segments, 1);
    const program = join(root, "surface.mp4");
    const before = pixelAt(program, 10, 10, 0.1);
    const inside = pixelAt(program, 10, 10, 0.3);
    const after = pixelAt(program, 10, 10, 0.8);
    assert.ok(before[2] > 150 && before[0] < 90, `before should be blue, got ${[...before]}`);
    assert.ok(inside[0] > 150 && inside[2] < 90, `inside should be red, got ${[...inside]}`);
    assert.ok(after[2] > 150 && after[0] < 90, `after should be blue, got ${[...after]}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("browser segment boundaries support dip-to-black without duration drift", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-browser-transition-"));
  try {
    mkdirSync(join(root, "browser-segments"), { recursive: true });
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const seg = join(root, "browser-segments", "seg-01.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x240:r=30", "-t", "0.4", "-pix_fmt", "yuv420p", seg], { stdio: "ignore" });
    const out = await buildBrowserCaptureProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 1, tStart: 200, tEnd: 600, action: "browser-click", browserSegment: { file: "browser-segments/seg-01.mp4" } }] },
      segmentTransition: { type: "dip", ms: 100 },
      fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.transition, "dip");
    const program = join(root, "surface.mp4");
    const boundary = pixelAt(program, 10, 10, 0.15);
    const inside = pixelAt(program, 10, 10, 0.4);
    assert.ok(boundary[2] < 130 && boundary[0] < 80, `boundary should be dimmed, got ${[...boundary]}`);
    assert.ok(inside[0] > 150 && inside[2] < 90, `segment should be red, got ${[...inside]}`);
    const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", program], { encoding: "utf8" }).trim());
    assert.ok(Math.abs(dur - 1) < 0.12, `duration should stay ~1s, got ${dur}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("browser segment boundaries support crossfade with mixed pixels and no duration drift", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-browser-crossfade-"));
  try {
    mkdirSync(join(root, "browser-segments"), { recursive: true });
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const seg = join(root, "browser-segments", "seg-01.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x240:r=30", "-t", "0.4", "-pix_fmt", "yuv420p", seg], { stdio: "ignore" });
    const out = await buildBrowserCaptureProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 1, tStart: 200, tEnd: 600, action: "browser-click", browserSegment: { file: "browser-segments/seg-01.mp4" } }] },
      segmentTransition: { type: "crossfade", ms: 100 },
      fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.transition, "crossfade");
    const program = join(root, "surface.mp4");
    const before = pixelAt(program, 10, 10, 0.1);
    const mixed = pixelAt(program, 10, 10, 0.25);
    const inside = pixelAt(program, 10, 10, 0.4);
    assert.ok(before[2] > 150 && before[0] < 90, `before should be blue, got ${[...before]}`);
    assert.ok(mixed[0] > 80 && mixed[2] > 40 && mixed[0] < 230 && mixed[2] < 220, `transition should be mixed, got ${[...mixed]}`);
    assert.ok(inside[0] > 150 && inside[2] < 90, `segment should be red, got ${[...inside]}`);
    const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", program], { encoding: "utf8" }).trim());
    assert.ok(Math.abs(dur - 1) < 0.12, `duration should stay ~1s, got ${dur}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("browser segment boundaries support wipe-left without duration drift", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-browser-wipe-"));
  try {
    mkdirSync(join(root, "browser-segments"), { recursive: true });
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const seg = join(root, "browser-segments", "seg-01.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x240:r=30", "-t", "0.4", "-pix_fmt", "yuv420p", seg], { stdio: "ignore" });
    const out = await buildBrowserCaptureProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 1, tStart: 200, tEnd: 600, action: "browser-click", browserSegment: { file: "browser-segments/seg-01.mp4" } }] },
      segmentTransition: { type: "wipe-left", ms: 100 },
      fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.transition, "wipe-left");
    const program = join(root, "surface.mp4");
    const mid = pixelAt(program, 10, 10, 0.25);
    assert.ok(mid[0] + mid[1] + mid[2] > 50, `wipe boundary should not be black, got ${[...mid]}`);
    const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", program], { encoding: "utf8" }).trim());
    assert.ok(Math.abs(dur - 1) < 0.12, `duration should stay ~1s, got ${dur}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
