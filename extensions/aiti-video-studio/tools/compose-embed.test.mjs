import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeVideo } from "../server/compose.ts";

function makeBaseVideo(runDir, file = "raw.mp4", seconds = 2) {
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=black:s=320x240:r=30:duration=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", join(runDir, file)], { stdio: "ignore" });
}

function probeStreams(runDir, file = "final.mp4") {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,codec_type", "-show_entries", "stream_tags=language",
    "-show_entries", "format_tags=title,artist,description", "-of", "json", join(runDir, file)], { stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(out);
}

function probeChapters(runDir, file = "final.mp4") {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_chapters", "-of", "json", join(runDir, file)], { stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(out).chapters || [];
}

const CUES = [{ text: "第一条字幕", tStartMs: 200, durMs: 800 }, { text: "second cue", tStartMs: 1200, durMs: 600 }];

test("compose embeds a mov_text soft subtitle track by default", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "vs-embed-"));
  try {
    makeBaseVideo(runDir);
    const meta = await composeVideo({
      runDir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 2000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: CUES, language: "zh-CN", ffmpegBin: "ffmpeg",
    });
    const streams = probeStreams(runDir).streams.filter((s) => s.codec_type === "subtitle");
    assert.equal(streams.length, 1);
    assert.equal(streams[0].codec_name, "mov_text");
    assert.equal(streams[0].tags?.language, "chi");
    assert.deepEqual(meta.embeddedSubtitleTracks, ["chi"]);
    // extraction roundtrip matches the sidecar
    const extracted = execFileSync("ffmpeg", ["-y", "-v", "error", "-i", join(runDir, "final.mp4"), "-map", "0:s:0", "-f", "srt", "-"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
    assert.ok(extracted.includes("第一条字幕"));
    assert.equal(extracted.trim(), readFileSync(join(runDir, "final.srt"), "utf8").trim());
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});

test("compose embedSubtitles=false and empty subtitles skip the soft track", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "vs-embed-off-"));
  try {
    makeBaseVideo(runDir);
    const meta = await composeVideo({
      runDir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 2000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: CUES, embedSubtitles: false, ffmpegBin: "ffmpeg",
    });
    assert.equal(probeStreams(runDir).streams.filter((s) => s.codec_type === "subtitle").length, 0);
    assert.deepEqual(meta.embeddedSubtitleTracks, []);
    // no cues at all → no track, no crash
    makeBaseVideo(runDir, "raw2.mp4");
    const meta2 = await composeVideo({
      runDir, projectId: "test", videoFile: "raw2.mp4", videoDurationMs: 2000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: [], ffmpegBin: "ffmpeg",
    });
    assert.equal(probeStreams(runDir).streams.filter((s) => s.codec_type === "subtitle").length, 0);
    assert.deepEqual(meta2.embeddedSubtitleTracks, []);
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});

test("compose writes explicit metadata atoms and chapters", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "vs-embed-meta-"));
  try {
    makeBaseVideo(runDir, "raw.mp4", 3);
    const meta = await composeVideo({
      runDir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 3000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: CUES, language: "en-US",
      metadata: { title: "测试视频", artist: "video-studio", description: "demo" },
      chapters: [{ title: "第一章", tStartMs: 0 }, { title: "chapter two", tStartMs: 1500 }],
      ffmpegBin: "ffmpeg",
    });
    const fmt = probeStreams(runDir);
    assert.equal(fmt.format?.tags?.title, "测试视频");
    assert.equal(fmt.format?.tags?.artist, "video-studio");
    assert.equal(fmt.format?.tags?.description, "demo");
    const chapters = probeChapters(runDir);
    assert.equal(chapters.length, 2);
    assert.equal(Number(chapters[0].start_time), 0);
    assert.equal(Number(chapters[1].start_time), 1.5);
    // default (no metadata given) → no title atom written
    const meta2 = await composeVideo({
      runDir, projectId: "test2", videoFile: "raw.mp4", videoDurationMs: 3000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: [], ffmpegBin: "ffmpeg",
    });
    assert.ok(meta2);
    assert.equal(probeStreams(runDir).format?.tags?.title, undefined);
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});

test("compose muxes per-language i18n rows as additional mov_text tracks", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "vs-embed-i18n-"));
  try {
    makeBaseVideo(runDir);
    const meta = await composeVideo({
      runDir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 2000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: CUES, language: "zh-CN",
      subtitleI18nRows: { "en-US": CUES.map((c) => ({ text: `[EN] ${c.text}`, tStartMs: c.tStartMs, durMs: c.durMs })) },
      ffmpegBin: "ffmpeg",
    });
    const streams = probeStreams(runDir).streams.filter((s) => s.codec_type === "subtitle");
    assert.equal(streams.length, 2);
    assert.equal(streams[0].tags?.language, "chi");
    assert.equal(streams[1].tags?.language, "eng");
    assert.deepEqual(meta.embeddedSubtitleTracks, ["chi", "eng"]);
    const extracted = execFileSync("ffmpeg", ["-y", "-v", "error", "-i", join(runDir, "final.mp4"), "-map", "0:s:1", "-f", "srt", "-"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
    assert.ok(extracted.includes("[EN] 第一条字幕"));
    // per-language intermediate SRTs are cleaned up
    assert.ok(!existsSync(join(runDir, ".final.en-US.srt")));
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});

test("compose embeds the soft track into 9:16 derivates", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "vs-embed-916-"));
  try {
    makeBaseVideo(runDir);
    await composeVideo({
      runDir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 2000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: CUES, language: "en-US", formats: ["9:16"],
      ffmpegBin: "ffmpeg",
    });
    assert.ok(existsSync(join(runDir, "final-9x16.mp4")));
    const streams = probeStreams(runDir, "final-9x16.mp4").streams.filter((s) => s.codec_type === "subtitle");
    assert.equal(streams.length, 1);
    assert.equal(streams[0].codec_name, "mov_text");
    assert.equal(streams[0].tags?.language, "eng");
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});

test("buildChapters uses uppercase [CHAPTER] sections (ffmetadata demuxer contract)", () => {
  // regression guard: lowercase sections are silently dropped by ffmpeg
  const doc = readFileSync(join(import.meta.dirname, "..", "server", "compose.ts"), "utf8");
  assert.ok(doc.includes('"[CHAPTER]"'), "buildChapters must emit uppercase [CHAPTER]");
});
