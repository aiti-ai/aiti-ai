import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeVideo } from "../server/compose.ts";

function grayFrameMax(runDir, file = "final.mp4") {
  const raw = execFileSync("ffmpeg", ["-v", "error", "-ss", "0.3", "-i", join(runDir, file), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 4 * 1024 * 1024 });
  let max = 0;
  for (const b of raw) if (b > max) max = b;
  return max;
}

test("burnSubtitles=false keeps frames clean while sidecar and soft track still work", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "vs-subtitle-mode-"));
  try {
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", join(runDir, "raw.mp4")], { stdio: "ignore" });
    const cues = [{ text: "should stay out of the picture", tStartMs: 0, durMs: 600 }];
    const meta = await composeVideo({
      runDir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 1000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: cues, language: "en-US",
      burnSubtitles: false, embedSubtitles: true, ffmpegBin: "ffmpeg",
    });
    assert.ok(meta.outFile);
    assert.ok(existsSync(join(runDir, "final.srt")));
    assert.ok(grayFrameMax(runDir) < 40, "unburned frame should stay black");
    const streams = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", join(runDir, "final.mp4")], { stdio: ["ignore", "pipe", "ignore"] })).streams;
    assert.ok(streams.some((s) => s.codec_type === "subtitle" && s.codec_name === "mov_text"), "soft track still embeds when requested");

    const burned = await composeVideo({
      runDir, projectId: "test2", videoFile: "raw.mp4", videoDurationMs: 1000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: cues, burnSubtitles: true, embedSubtitles: false, ffmpegBin: "ffmpeg",
    });
    assert.ok(burned.outFile);
    assert.ok(grayFrameMax(runDir) > 100, "burned frame should contain bright subtitle text");
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});
