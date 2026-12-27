/**
 * pace.test — editorial pace review (TS port of Cinetic Studio tempo.py).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzePace, attachPaceContext, parseSrtCues, summarizePace } from "../server/pace.ts";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return false;
  } catch { return "needs ffmpeg/ffprobe"; }
})();

function rowsFor(duration, areaAt) {
  const rows = [];
  for (let k = 2; k * 0.1 < duration - 1e-8; k++) {
    const t = Math.round(k) / 10;
    const area = areaAt(t);
    rows.push({ t, frame: k, previous: k - 2, area, center: area, outside: area });
  }
  return rows;
}

test("summarizePace finds a sustained quiet run and review windows", () => {
  const rows = rowsFor(6, (t) => (t >= 1.0 && t <= 4.0 ? 0.02 : 0.2));
  const s = summarizePace(rows, 6, { tail: 1.0, window: 1.0 });
  assert.equal(s.body_seconds, 5);
  assert.equal(s.tail_ignored, 1);
  assert.equal(s.quiet_runs.length, 1);
  assert.deepEqual(s.quiet_runs[0], {
    start: 0.8, end: 4.0, first: 8, last: 40, mean_area: 0.02, peak_area: 0.02,
  });
  assert.equal(s.inspect.length, 3);
  assert.equal(s.inspect[0].start, 0.8);
  assert.ok(s.strongest);
  assert.equal(s.median_area, 0.02);
});

test("summarizePace rejects invalid window/tail and empty bodies", () => {
  const rows = rowsFor(3, () => 0.01);
  assert.throws(() => summarizePace(rows, 3, { tail: 3, window: 1.4 }), /tail/);
  assert.throws(() => summarizePace(rows, 3, { tail: 0.5, window: 0.1 }), /window/);
  assert.throws(() => summarizePace(rowsFor(1.2, () => 0.01), 1.2, { tail: 1.2, window: 1.4 }));
  // rows all inside the ignored tail → empty body
  const late = rows.map((r) => ({ ...r, t: r.t + 3 }));
  assert.throws(() => summarizePace(late, 3, { tail: 0.5, window: 1.4 }), /200 ms/);
});

test("parseSrtCues + attachPaceContext label quiet passages with nearby lines", () => {
  const srt = "1\n00:00:00,500 --> 00:00:02,000\n欢迎来到演示\n\n2\n00:00:04,000 --> 00:00:06,000\n{\\an8}收尾\n";
  const cues = parseSrtCues(srt);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues[0], { text: "欢迎来到演示", tStartMs: 500, tEndMs: 2000 });
  assert.equal(cues[1].tStartMs, 4000);
  const summary = {
    file: "x.mp4", seconds: 6, preview: [192, 108], frames: 180, body_seconds: 4.8, tail_ignored: 1.2,
    median_area: 0, median_center: 0, median_outside: 0, localized_fraction: 1, broad_fraction: 0,
    quiet_runs: [{ start: 0.8, end: 4.5, first: 24, last: 135, mean_area: 0.01, peak_area: 0.02 }],
    inspect: [], strongest: null,
  };
  const out = attachPaceContext(summary, cues);
  assert.deepEqual(out.quiet_runs[0].context, ["欢迎来到演示", "收尾"]);
  // non-overlapping cue is not attached (ends exactly where the span starts)
  const edge = attachPaceContext({ ...summary, quiet_runs: [{ ...summary.quiet_runs[0], start: 2.0, end: 2.5 }] }, cues);
  assert.deepEqual(edge.quiet_runs[0].context, []);
});

test("analyzePace finds the static half of a moving-then-static clip", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-pace-"));
  try {
    const file = join(dir, "clip.mp4");
    execFileSync("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=1.2",
      "-f", "lavfi", "-i", "color=c=blue:size=320x180:rate=30:duration=2.8",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]",
      "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", file,
    ], { stdio: "ignore" });
    const r = await analyzePace({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file, tail: 0.6, window: 1.0 });
    assert.equal(r.frames, 120);
    assert.equal(Number(r.seconds.toFixed(2)), 4);
    assert.deepEqual(r.preview, [192, 108]);
    assert.equal(r.tail_ignored, 0.6);
    assert.ok(r.quiet_runs.length >= 1, "expected a sustained quiet run in the static tail");
    const lull = r.quiet_runs.find((s) => s.start >= 1.1 && s.end <= 3.5 && s.end - s.start > 1.5);
    assert.ok(lull, `static section not found: ${JSON.stringify(r.quiet_runs)}`);
    assert.ok(lull.mean_area < 0.01);
    assert.ok(r.strongest && r.strongest.mean_area > 0.1, "moving section should be the strongest window");
    assert.equal(r.samples, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analyzePace handles portrait clips and returns samples on request", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-pace-portrait-"));
  try {
    const file = join(dir, "portrait.mp4");
    execFileSync("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=180x320:rate=30:duration=1.2",
      "-f", "lavfi", "-i", "color=c=blue:size=180x320:rate=30:duration=2.8",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]",
      "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", file,
    ], { stdio: "ignore" });
    const r = await analyzePace({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file, tail: 0.6, window: 1.0, includeSamples: true });
    assert.deepEqual(r.preview, [108, 192]);
    assert.ok(r.quiet_runs.length >= 1);
    assert.ok(Array.isArray(r.samples));
    assert.equal(r.samples.length, 38);
    assert.deepEqual(Object.keys(r.samples[0]).sort(), ["area", "center", "frame", "outside", "previous", "t"]);
    assert.equal(r.samples[0].t, 0.2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analyzePace handles low frame-rate clips and rejects very short movies", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-pace-lows-"));
  try {
    const low = join(dir, "low.mp4");
    execFileSync("ffmpeg", [
      "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=5:duration=1",
      "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", low,
    ], { stdio: "ignore" });
    const r = await analyzePace({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file: low, tail: 0.4, window: 0.6 });
    assert.equal(r.frames, 5);
    assert.ok(r.seconds >= 0.9 && r.seconds <= 1.01);

    const tiny = join(dir, "tiny.mp4");
    execFileSync("ffmpeg", [
      "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:size=160x90:rate=30:duration=0.25",
      "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", tiny,
    ], { stdio: "ignore" });
    await assert.rejects(() => analyzePace({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file: tiny, tail: 0.1, window: 0.6 }), /too short/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
