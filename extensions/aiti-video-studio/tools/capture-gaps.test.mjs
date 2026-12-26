/**
 * capture-gaps.test — logical-pause window math + the ffmpeg cut filters.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gapWindows, keptSegments, mapRunnerTime, readCaptureGaps, removedBefore, totalKeptMs, trimAudioFilter, trimVideoFilter } from "../server/capture-gaps.ts";

const has = (bin) => { try { execFileSync("which", [bin], { stdio: "ignore" }); return true; } catch { return false; } };

test("gapWindows: clamps, merges adjacent windows and drops slivers", () => {
  const gaps = [
    { startVideoMs: 1000, endVideoMs: 2000 },
    { startVideoMs: 1900, endVideoMs: 2500 },
    { startVideoMs: -500, endVideoMs: 300 },
    { startVideoMs: 6000, endVideoMs: 8000 }, // beyond duration
    { startVideoMs: 9000, endVideoMs: 9050 }, // sliver
    { startVideoMs: 10_000, endVideoMs: 11_000, deduct: false },
  ];
  const w = gapWindows(gaps, 0, 7000);
  assert.deepEqual(w, [{ startMs: 0, endMs: 300 }, { startMs: 1000, endMs: 2500 }, { startMs: 6000, endMs: 7000 }]);
});

test("gapWindows: lead is added to runner-clock windows", () => {
  const w = gapWindows([{ startVideoMs: 1000, endVideoMs: 2000 }], 500, 10_000);
  assert.deepEqual(w, [{ startMs: 1500, endMs: 2500 }]);
});

test("keptSegments / removedBefore / mapRunnerTime", () => {
  const w = [{ startMs: 1000, endMs: 3000 }, { startMs: 5000, endMs: 6000 }];
  assert.deepEqual(keptSegments(w, 8000), [{ startMs: 0, endMs: 1000 }, { startMs: 3000, endMs: 5000 }, { startMs: 6000, endMs: 8000 }]);
  assert.equal(totalKeptMs(keptSegments(w, 8000)), 5000);
  assert.equal(removedBefore(500, w), 0);
  assert.equal(removedBefore(2000, w), 1000);
  assert.equal(removedBefore(5500, w), 2500);
  assert.equal(mapRunnerTime(500, w), 500);
  assert.equal(mapRunnerTime(2000, w), 1000, "inside a cut collapses to its start");
  assert.equal(mapRunnerTime(3500, w), 1500);
  assert.equal(mapRunnerTime(5500, w), 3000);
  assert.equal(mapRunnerTime(7000, w), 4000);
  // with a lead, the returned value stays in runner clock
  const wl = gapWindows([{ startVideoMs: 1000, endVideoMs: 2000 }], 500, 10_000);
  assert.equal(mapRunnerTime(2000, wl, 500), 1000);
  assert.equal(mapRunnerTime(3000, wl, 500), 2000);
});

test("readCaptureGaps: missing or malformed file reads as no gaps", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gaps-"));
  try {
    assert.deepEqual(readCaptureGaps(dir), []);
    writeFileSync(join(dir, "capture-gaps.json"), "{not json");
    assert.deepEqual(readCaptureGaps(dir), []);
    writeFileSync(join(dir, "capture-gaps.json"), JSON.stringify({ gaps: [{ startVideoMs: 1, endVideoMs: 2 }] }));
    assert.equal(readCaptureGaps(dir).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("trim filters cut video and audio with ffmpeg", { skip: !has("ffmpeg") || !has("ffprobe") ? "needs ffmpeg/ffprobe" : false }, () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gaps-ffmpeg-"));
  try {
    execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=160x120:rate=10", join(dir, "in.mp4")]);
    const segments = keptSegments([{ startMs: 1000, endMs: 2000 }], 3000);
    execFileSync("ffmpeg", ["-y", "-v", "error", "-i", join(dir, "in.mp4"), "-filter_complex", trimVideoFilter(segments), "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", join(dir, "out.mp4")]);
    const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(dir, "out.mp4")], { encoding: "utf8" }).trim());
    assert.ok(Math.abs(dur - 2) < 0.2, `trimmed video should be ~2s, got ${dur}`);

    execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", join(dir, "in.wav")]);
    execFileSync("ffmpeg", ["-y", "-v", "error", "-i", join(dir, "in.wav"), "-filter_complex", trimAudioFilter(segments), "-map", "[a]", join(dir, "out.wav")]);
    const adur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(dir, "out.wav")], { encoding: "utf8" }).trim());
    assert.ok(Math.abs(adur - 2) < 0.2, `trimmed audio should be ~2s, got ${adur}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
