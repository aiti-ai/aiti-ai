import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWindowFollowProgram } from "../server/window-follow.ts";

const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function pixelAt(file, x, y, atSec) {
  return execFileSync("ffmpeg", ["-v", "error", "-ss", String(atSec), "-i", file, "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-"], { maxBuffer: 16 });
}

test("window follow crops each step to its sampled box", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-window-follow-"));
  try {
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=640x480:r=30", "-vf", "drawbox=x=320:y=0:w=320:h=480:color=red:t=fill", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const out = await buildWindowFollowProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      sourceWidth: 640, sourceHeight: 480,
      timeline: { leadMs: 0, steps: [
        { index: 0, tStart: 0, tEnd: 500, captureBox: { x: 0, y: 0, width: 320, height: 240 } },
        { index: 1, tStart: 500, tEnd: 1000, captureBox: { x: 320, y: 240, width: 320, height: 240 } },
      ] },
      fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.file, "window.mp4");
    assert.equal(out?.steps, 2);
    const program = join(root, "window.mp4");
    const first = pixelAt(program, 20, 20, 0.2);
    const second = pixelAt(program, 20, 20, 0.7);
    assert.ok(first[2] > 150 && first[0] < 90, `first crop should be blue, got ${[...first]}`);
    assert.ok(second[0] > 150 && second[2] < 90, `second crop should be red, got ${[...second]}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
