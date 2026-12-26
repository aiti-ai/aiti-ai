/**
 * beat.test — music beat grid and one-shot attack detection (TS port of rhythm.py).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeAttackCandidates, analyzeBeatGrid, beatsCsv, percentile, pulseEstimate, tempoCandidates, extractFeatures } from "../server/beat.ts";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return false;
  } catch { return "needs ffmpeg/ffprobe"; }
})();

function writeWav(path, rate, samples) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  writeFileSync(path, buf);
}

/** 120 BPM kick pattern at 16 kHz with the first beat at `offset` seconds. */
function makeClickTrack(path, { seconds = 8, bpm = 120, offset = 0.25, rate = 16000 } = {}) {
  const n = Math.round(rate * seconds);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.02 * Math.sin((2 * Math.PI * 220 * i) / rate);
  const step = 60 / bpm;
  for (let k = 0; offset + k * step < seconds; k++) {
    const s = Math.round((offset + k * step) * rate);
    const len = Math.round(0.1 * rate);
    for (let j = 0; j < len && s + j < n; j++) {
      const tt = j / rate;
      x[s + j] += 0.6 * Math.exp(-tt * 30) * Math.sin(2 * Math.PI * 70 * tt);
    }
  }
  writeWav(path, rate, x);
}

/** Three decaying 1 kHz clicks at 0.5 s, 1.234 s and 2.1 s (48 kHz). */
function makeOneshots(path) {
  const rate = 48000;
  const n = rate * 3;
  const x = new Float32Array(n);
  for (const t0 of [0.5, 1.234, 2.1]) {
    const s = Math.round(t0 * rate);
    for (let j = 0; j < 0.08 * rate && s + j < n; j++) {
      const tt = j / rate;
      x[s + j] += 0.5 * Math.exp(-tt * 45) * Math.sin(2 * Math.PI * 1000 * tt);
    }
  }
  writeWav(path, rate, x);
}

const CLI = fileURLToPath(new URL("../cli/aiti-video-studio.mjs", import.meta.url));

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("percentile uses linear interpolation like numpy", () => {
  assert.equal(percentile([1, 2, 3, 4], 50), 2.5);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([1, 2, 3, 4, 5], 100), 5);
  assert.equal(percentile([1, 2, 3, 4, 5], 0), 1);
});

test("extractFeatures: flux starts at zero and needs 3 seconds", () => {
  assert.throws(() => extractFeatures(new Float32Array(16000)), /at least 3 seconds/);
  const x = new Float32Array(16000 * 3);
  for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.1;
  const f = extractFeatures(x);
  assert.equal(f.flux[0], 0);
  assert.ok(f.flux.length > 700);
  assert.ok(f.kick.some((v) => v > 0));
  assert.ok(tempoCandidates(f.flux).length === 3);
  const p = pulseEstimate(f.flux, 120, true);
  assert.ok(Array.isArray(p) && p[1] >= 0 && p[1] <= 1);
});

test("analyzeBeatGrid detects a 120 BPM click track with phase and rows", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-beat-"));
  try {
    const file = join(dir, "click120.wav");
    makeClickTrack(file, { seconds: 8, bpm: 120, offset: 0.25 });
    const r = await analyzeBeatGrid({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file, fps: 30 });
    assert.equal(r.bpm, 120);
    assert.equal(r.guesses[0], 120);
    assert.ok(Math.abs(r.zero - 0.25) < 0.02, `zero ${r.zero}`);
    assert.ok(Math.abs(r.zero - r.measured) < 1e-6);
    assert.ok(r.rows.length >= 15 && r.rows.length <= 16, `rows ${r.rows.length}`);
    assert.equal(r.rows[0].frame, Math.round(r.zero * 30));
    const stepFrames = r.rows[1].frame - r.rows[0].frame;
    assert.ok(stepFrames >= 14 && stepFrames <= 16, `step frames ${stepFrames}`);
    assert.ok(Math.abs(r.rows[0].attack - r.rows[1].attack) < 5);
    const csv = beatsCsv(r);
    assert.ok(csv.startsWith("beat,source_s,edit_s,frame,rise_ms,attack,rms_db,bass_db_rel\n"));
    assert.equal(csv.trim().split("\n").length, r.rows.length + 1);

    // --bpm override and a sub-range (--start/--seconds) keep source/edit offsets consistent
    const half = await analyzeBeatGrid({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file, bpm: 60, fps: 30 });
    assert.equal(half.bpm, 60);
    assert.ok(Math.abs((half.rows[1].edit_s - half.rows[0].edit_s) - 1.0) < 0.05);
    const sub = await analyzeBeatGrid({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file, start: 2, seconds: 4, fps: 30 });
    assert.ok(Math.abs(sub.duration - 4) < 0.05);
    assert.ok(sub.rows.every((row) => row.edit_s >= 0 && row.edit_s < 4));
    assert.ok(sub.rows.every((row) => Math.abs(row.source_s - (row.edit_s + 2)) < 1e-6));

    const one = join(dir, "one.wav");
    makeClickTrack(one, { seconds: 1, bpm: 120, offset: 0 });
    await assert.rejects(() => analyzeBeatGrid({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file: one }), /at least 3 seconds/);
    const silent = join(dir, "silent.wav");
    writeWav(silent, 16000, new Float32Array(16000 * 4));
    await assert.rejects(() => analyzeBeatGrid({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file: silent }), /silent or invalid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analyzeAttackCandidates finds one-shot onsets and placement seconds", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-beat-fx-"));
  try {
    const file = join(dir, "oneshots.wav");
    makeOneshots(file);
    const r = await analyzeAttackCandidates({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file, frame: 30, fps: 30 });
    assert.equal(r.candidates.length, 3);
    const expected = [500.02, 1234.02, 2100.02];
    r.candidates.forEach((c, i) => {
      assert.ok(Math.abs(c.attack_ms - expected[i]) < 1.5, `${c.attack_ms} vs ${expected[i]}`);
      assert.ok(Math.abs(c.peak_ms - c.attack_ms - 0.23) < 0.3, `${c.peak_ms}`);
      assert.ok(c.level_db < -4 && c.level_db > -8, `level ${c.level_db}`);
    });
    // frame 30 @30fps = 1.0 s; the first take (attack at 0.500 s) must start at ~0.49998 s
    assert.ok(Math.abs(r.candidates[0].place_s - 0.49998) < 0.002, `place ${r.candidates[0].place_s}`);
    const noFrame = await analyzeAttackCandidates({ ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", file });
    assert.equal(noFrame.candidates[0].place_s, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI beat: standalone --json / --fx and project music resolution", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-beat-cli-"));
  try {
    const wav = join(dir, "bgm.wav");
    makeClickTrack(wav, { seconds: 6, bpm: 120, offset: 0.25 });
    const env = { AITI_VS_DATA_ROOT: join(dir, "data") };

    const jsonOut = join(dir, "beats.json");
    const p = await runCli(["beat", wav, "--json", "--out", jsonOut], env);
    assert.equal(p.code, 0, p.stderr);
    assert.equal(JSON.parse(p.stdout).bpm, 120);
    assert.ok(existsSync(jsonOut));

    const fx = await runCli(["beat", wav, "--fx", "--json"], env);
    assert.equal(fx.code, 0, fx.stderr);
    assert.ok(Array.isArray(JSON.parse(fx.stdout).candidates));

    // project mode: prefer scene output.audio.music and write runs/<run>/beats.json + timing.csv
    const proj = join(dir, "proj");
    const runDir = join(proj, "runs", "r1");
    mkdirSync(join(proj, "assets"), { recursive: true });
    mkdirSync(runDir, { recursive: true });
    copyFileSync(wav, join(proj, "assets", "bgm.wav"));
    writeFileSync(join(proj, "scene.json"), JSON.stringify({ name: "p", output: { audio: { music: "assets/bgm.wav" } } }), "utf8");
    const q = await runCli(["beat", proj, "--json"], env);
    assert.equal(q.code, 0, q.stderr);
    const rep = JSON.parse(q.stdout);
    assert.equal(rep.file, "bgm.wav");
    assert.equal(rep.bpm, 120);
    assert.ok(existsSync(join(runDir, "beats.json")));
    assert.ok(existsSync(join(runDir, "timing.csv")));
    assert.ok(readFileSync(join(runDir, "timing.csv"), "utf8").includes("beat,source_s,edit_s,frame"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
