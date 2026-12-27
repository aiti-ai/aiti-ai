/**
 * audio-mix.test — BGM ducking under narration windows and two-pass EBU R128 loudnorm.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDuckVolumeExpr,
  composeVideo,
  loudnormSecondPassFilter,
  measureLoudnorm,
  resolveDuckOptions,
} from "../server/compose.ts";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return false;
  } catch { return "needs ffmpeg/ffprobe"; }
})();

test("resolveDuckOptions: defaults, shorthand and clamping", () => {
  assert.equal(resolveDuckOptions(undefined), null);
  assert.equal(resolveDuckOptions(false), null);
  assert.deepEqual(resolveDuckOptions(true), { db: 8, attackMs: 120, releaseMs: 260 });
  assert.deepEqual(resolveDuckOptions({ db: 12, attackMs: 80 }), { db: 12, attackMs: 80, releaseMs: 260 });
  assert.deepEqual(resolveDuckOptions({ db: 99, attackMs: 1, releaseMs: 99999 }), { db: 30, attackMs: 5, releaseMs: 5000 });
  assert.deepEqual(resolveDuckOptions({ db: 0, attackMs: -5, releaseMs: 0 }), { db: 1, attackMs: 5, releaseMs: 5 });
});

test("buildDuckVolumeExpr: trapezoid per cue, clamped overlap, empty intervals", () => {
  const opt = { db: 8, attackMs: 120, releaseMs: 260 };
  const single = buildDuckVolumeExpr([{ start: 1.5, end: 2.5 }], 0.5, opt, 5);
  assert.ok(single?.startsWith("0.500 * (1 - "));
  assert.ok(single?.includes("(t - (1.380)) / 0.120")); // attack starts 120 ms before the cue
  assert.ok(single?.includes("(t - (2.500)) / 0.260")); // release starts at cue end
  assert.ok(!single?.includes(" + "));
  const two = buildDuckVolumeExpr([{ start: 0.5, end: 1.5 }, { start: 3.0, end: 4.0 }], 0.15, opt, 5);
  assert.ok(two?.includes("min(1, "));
  assert.ok(two?.includes(" + "));
  assert.equal(buildDuckVolumeExpr([], 0.5, opt, 5), null);
  assert.equal(buildDuckVolumeExpr([{ start: 2, end: 2 }], 0.5, opt, 5), null);
  // intervals outside the movie are clamped (a cue past the end still yields a valid term)
  const clamped = buildDuckVolumeExpr([{ start: 4.9, end: 99 }], 0.5, opt, 5);
  assert.ok(clamped?.includes("(t - (5.000)) / 0.260"));
  assert.equal(buildDuckVolumeExpr([{ start: -5, end: -1 }], 0.5, opt, 5), null);
});

test("loudnormSecondPassFilter carries measured values with linear=true", () => {
  const f = loudnormSecondPassFilter({
    input_i: "-21.75", input_tp: "-18.06", input_lra: "0.00", input_thresh: "-31.75", target_offset: "-0.05",
  });
  assert.equal(
    f,
    "loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=-21.75:measured_TP=-18.06:measured_LRA=0.00:measured_thresh=-31.75:offset=-0.05:linear=true",
  );
});

function makeVideo(dir, seconds) {
  execFileSync("ffmpeg", [
    "-y", "-v", "error", "-f", "lavfi", "-i", `color=c=black:size=320x240:rate=30:duration=${seconds}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", join(dir, "raw.mp4"),
  ], { stdio: "ignore" });
}

function makeTone(path, seconds, freq = 440, extra = []) {
  execFileSync("ffmpeg", [
    "-y", "-v", "error", "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${seconds}`,
    ...extra, "-c:a", "pcm_s16le", path,
  ], { stdio: "ignore" });
}

function decodeMono(file) {
  const raw = execFileSync("ffmpeg", [
    "-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "-",
  ], { maxBuffer: 128 * 1024 * 1024 });
  return new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 4));
}

function rms(samples, a, b) {
  let sum = 0;
  let n = 0;
  for (let i = Math.floor(a * 48000); i < Math.floor(b * 48000) && i < samples.length; i++, n++) sum += samples[i] * samples[i];
  return n ? Math.sqrt(sum / n) : 0;
}

test("compose ducks BGM under narration windows when output.audio.duck is set", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-duck-test-"));
  try {
    makeVideo(dir, 5);
    makeTone(join(dir, "bgm.wav"), 5);
    // silent narration clip named like the TTS mp3 compose expects (WAV payload is fine)
    execFileSync("ffmpeg", [
      "-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "1",
      "-f", "wav", join(dir, "silent.mp3"),
    ], { stdio: "ignore" });

    const base = {
      runDir: dir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 5000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [{ mp3: "silent.mp3", text: "x", tStartMs: 1500, durMs: 800 }],
      ffmpegBin: "ffmpeg",
    };
    await composeVideo({ ...base, audio: { loudnorm: false, musicAbs: join(dir, "bgm.wav"), musicVolume: 0.5, duck: { db: 12, attackMs: 120, releaseMs: 260 } } });
    const ducked = decodeMono(join(dir, "final.mp4"));
    const attBefore = rms(ducked, 0.2, 1.2);
    const attDuring = rms(ducked, 1.7, 2.2);
    const db = 20 * Math.log10(attDuring / attBefore);
    assert.ok(db < -10 && db > -14, `expected ~-12 dB under narration, got ${db.toFixed(2)} dB`);
    // duck: false keeps a constant BGM level through the same narration cue
    await composeVideo({ ...base, audio: { loudnorm: false, musicAbs: join(dir, "bgm.wav"), musicVolume: 0.5, duck: false } });
    const plain = decodeMono(join(dir, "final.mp4"));
    const ratioDb = 20 * Math.log10(rms(plain, 1.7, 2.2) / rms(plain, 0.2, 1.2));
    assert.ok(Math.abs(ratioDb) < 1.5, `duck:false should keep constant BGM level, got ${ratioDb.toFixed(2)} dB`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compose applies two-pass linear loudnorm to reach -16 LUFS", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-loudness-test-"));
  try {
    makeVideo(dir, 3);
    makeTone(join(dir, "quiet.wav"), 3, 440, ["-af", "volume=0.05"]);
    const base = {
      runDir: dir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 3000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], mediaAudio: [{ file: join(dir, "quiet.wav"), tStartMs: 200, durMs: 2500, volume: 1 }],
      ffmpegBin: "ffmpeg",
    };
    await composeVideo({ ...base, audio: { loudnorm: true } });
    let verify = JSON.parse(readFileSync(join(dir, "verify.json"), "utf8"));
    assert.deepEqual(verify.errors, []);
    assert.ok(verify.audio.integrated_lufs > -16.8 && verify.audio.integrated_lufs < -15.2, `got ${verify.audio.integrated_lufs} LUFS`);
    assert.ok(verify.audio.true_peak_dbtp === null || verify.audio.true_peak_dbtp <= -1.0, `true peak ${verify.audio.true_peak_dbtp}`);
    const measured = await measureLoudnorm("ffmpeg", join(dir, "pass-a.mp4"));
    assert.ok(measured && Number.isFinite(Number(measured.input_i)));

    // without loudnorm the quiet mix stays quiet (< -30 LUFS) and the pass-A measurement fails-safe on silence
    await composeVideo({ ...base, audio: { loudnorm: false } });
    verify = JSON.parse(readFileSync(join(dir, "verify.json"), "utf8"));
    assert.ok(verify.audio.integrated_lufs < -30, `expected quiet mix without loudnorm, got ${verify.audio.integrated_lufs} LUFS`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loudnorm on a silent mix skips normalization without failing", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-loudness-silent-"));
  try {
    makeVideo(dir, 2);
    await composeVideo({
      runDir: dir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 2000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], audio: { loudnorm: true }, ffmpegBin: "ffmpeg",
    });
    const verify = JSON.parse(readFileSync(join(dir, "verify.json"), "utf8"));
    assert.deepEqual(verify.errors, []);
    assert.equal(verify.audio?.rate, "48000");
    assert.equal(await measureLoudnorm("ffmpeg", join(dir, "pass-a.mp4")), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compose writes music credit/terms into the report Credits section", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-credits-test-"));
  try {
    makeVideo(dir, 2);
    makeTone(join(dir, "bgm.wav"), 2);
    await composeVideo({
      runDir: dir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 2000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], ffmpegBin: "ffmpeg",
      audio: {
        loudnorm: false, musicAbs: join(dir, "bgm.wav"), musicVolume: 0.1,
        musicCredit: "Sunrise — Test Artist (CC BY 4.0)", musicTerms: "https://example.com/terms",
      },
    });
    const report = readFileSync(join(dir, "report.md"), "utf8");
    assert.ok(report.includes("## Credits"));
    assert.ok(report.includes("- music: Sunrise — Test Artist (CC BY 4.0)"));
    assert.ok(report.includes("- terms: https://example.com/terms"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
