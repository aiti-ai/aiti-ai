import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeVideo } from "../server/compose.ts";

test("compose mixes system audio from t=0", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "vs-compose-sys-"));
  try {
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", join(runDir, "raw.mp4")], { stdio: "ignore" });
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=1", "-c:a", "pcm_s16le", join(runDir, "system-audio.wav")], { stdio: "ignore" });
    const meta = await composeVideo({
      runDir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 1000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], systemAudio: { file: join(runDir, "system-audio.wav"), volume: 0.8 },
      ffmpegBin: "ffmpeg",
    });
    assert.ok(meta.outFile);
    const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", join(runDir, "final.mp4")], { encoding: "utf8" });
    assert.match(probe, /audio/);
    assert.ok(!meta.warnings.some((w) => w.includes("only the silent video")), "system audio should not be reported as silent");
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});
