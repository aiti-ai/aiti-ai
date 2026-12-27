import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { composeVideo } from "../server/compose.ts";

test("delivered SRT/VTT carry no ASS placement tags", { timeout: 120_000 }, async () => {
  const runDir = mkdtempSync(join(tmpdir(), "vs-srt-clean-"));
  const raw = join(runDir, "raw.mp4");
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=#102030:s=320x180:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", raw]);
  const ffmpeg = execFileSync("which", ["ffmpeg"], { encoding: "utf8" }).trim();
  const res = await composeVideo({
    ffmpegBin: ffmpeg,
    runDir,
    projectId: "clean",
    videoFile: "raw.mp4",
    videoDurationMs: 2000,
    outWidth: 320,
    outHeight: 180,
    fps: 10,
    crf: 28,
    preset: "ultrafast",
    narrations: [],
    staticSubtitles: [{ text: "{\\an8}TOP CUE", tStartMs: 0, durMs: 1500 }],
    burnSubtitles: false,
  });
  const srt = readFileSync(res.srtFile, "utf8");
  const vtt = readFileSync(res.vttFile, "utf8");
  assert.match(srt, /TOP CUE/);
  assert.ok(!srt.includes("{\\an8}"), `SRT must not carry ASS tags:\n${srt}`);
  assert.ok(!vtt.includes("{\\an8}"), `VTT must not carry ASS tags:\n${vtt}`);
});
