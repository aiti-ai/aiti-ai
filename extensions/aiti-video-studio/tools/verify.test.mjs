/**
 * verify.test — decoded export verification (TS port of Cinetic Studio review.py
 * core checks), subtitle reading speed, and compose integration.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { booleanRuns, cadenceWindows, localFlash, verifyVideo } from "../server/verify.ts";
import { composeVideo, subtitleReadingWarnings } from "../server/compose.ts";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return false;
  } catch { return "needs ffmpeg/ffprobe"; }
})();

function makeCleanVideo(path) {
  execFileSync("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
    "-vf", "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=yuv420p",
    "-c:v", "libx264", "-preset", "ultrafast",
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", path,
  ], { stdio: "ignore" });
}

function makeBadVideo(path) {
  execFileSync("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=white:size=320x180:rate=30:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", path,
  ], { stdio: "ignore" });
}

function makeSilentVideo(path) {
  execFileSync("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=black:size=320x180:rate=30:duration=1",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path,
  ], { stdio: "ignore" });
}

test("localFlash detects a one-frame 4x4 patch and ignores identical frames", () => {
  const a = new Uint8Array(96 * 54).fill(10);
  const b = new Uint8Array(96 * 54).fill(10);
  const c = new Uint8Array(96 * 54).fill(10);
  for (let y = 5; y <= 8; y++) for (let x = 10; x <= 13; x++) b[y * 96 + x] = 30;
  assert.deepEqual(localFlash(a, b, c), [0.125, 0.13]);
  assert.equal(localFlash(a, a, a), null);
});

test("cadenceWindows flags doubled frames and stays quiet on per-frame motion", () => {
  const doubled = Array.from({ length: 60 }, (_, i) => (i % 2 ? 0.01 : 1.0));
  const spans = cadenceWindows(doubled, 30);
  assert.deepEqual(spans, [[0, 59]]);
  const moving = Array.from({ length: 60 }, (_, i) => 0.2 + (i % 3) * 0.25);
  assert.deepEqual(cadenceWindows(moving, 30), []);
});

test("booleanRuns returns inclusive spans meeting the minimum length", () => {
  assert.deepEqual(booleanRuns([true, true, false, true, true, true], 2), [[0, 1], [3, 5]]);
  assert.deepEqual(booleanRuns([true, false], 2), []);
  assert.deepEqual(booleanRuns([], 1), []);
});

test("verifyVideo passes a clean web-spec export and writes delta.csv + overview.png", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-verify-"));
  try {
    const file = join(dir, "clean.mp4");
    makeCleanVideo(file);
    const outDir = join(dir, "out");
    const r = await verifyVideo({ file, ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", outDir, web: true, fps: 30, size: [320, 180], maxPeak: 0 });
    assert.deepEqual(r.errors, []);
    assert.equal(r.frames, 60);
    assert.equal(r.fps, 30);
    assert.equal(r.audio?.rate, "48000");
    assert.equal(r.audio?.channels, 2);
    assert.ok(Number(r.audio?.integrated_lufs) < 0);
    assert.equal(r.headers?.first_avc.colour_primaries, 1);
    assert.equal(r.headers?.first_avc.transfer_characteristics, 1);
    assert.equal(r.headers?.first_avc.matrix_coefficients, 1);
    assert.equal(r.headers?.first_avc.video_full_range_flag, 0);
    assert.equal(r.headers?.container.colour_primaries, 1);
    assert.equal(r.deltaFile, "delta.csv");
    assert.equal(r.sheet, "overview.png");
    assert.ok(existsSync(join(outDir, "delta.csv")));
    assert.ok(existsSync(join(outDir, "overview.png")));
    const lines = readFileSync(join(outDir, "delta.csv"), "utf8").trim().split("\n");
    assert.equal(lines[0], "frame,seconds,delta,luma,mono_peak_dbfs");
    assert.equal(lines.length, 61);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyVideo reports spec violations and missing audio", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-verify-bad-"));
  try {
    const bad = join(dir, "bad.mp4");
    makeBadVideo(bad);
    const r = await verifyVideo({ file: bad, ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", web: true, deltaCsv: false, sheet: false });
    assert.ok(r.errors.some((e) => /Audio sample_rate is 44100, expected 48000/.test(e)), r.errors.join(" | "));
    assert.ok(r.errors.some((e) => /Audio channels is 1, expected 2/.test(e)), r.errors.join(" | "));
    assert.ok(r.errors.some((e) => /Video color_primaries is unspecified, expected bt709/.test(e)), r.errors.join(" | "));

    const silent = join(dir, "silent.mp4");
    makeSilentVideo(silent);
    const strict = await verifyVideo({ file: silent, ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", sheet: false, deltaCsv: false });
    assert.ok(strict.errors.some((e) => /No audio stream/.test(e)));
    const allowed = await verifyVideo({ file: silent, ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", silent: true, sheet: false, deltaCsv: false });
    assert.ok(!allowed.errors.some((e) => /No audio stream/.test(e)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subtitleReadingWarnings: CJK per character, Latin per word, slow lines pass", () => {
  const fastCjk = subtitleReadingWarnings([{ text: "这是非常长的一句话用来测试阅读速度是否过快", tStartMs: 0, durMs: 900 }]);
  assert.equal(fastCjk.length, 1);
  assert.match(fastCjk[0], /CJK chars\/s/);
  assert.deepEqual(subtitleReadingWarnings([{ text: "这是正常长度的一句话", tStartMs: 0, durMs: 2000 }]), []);
  const fastEn = subtitleReadingWarnings([{ text: "one two three four five six", tStartMs: 0, durMs: 900 }]);
  assert.equal(fastEn.length, 1);
  assert.match(fastEn[0], /words\/s/);
  assert.deepEqual(subtitleReadingWarnings([{ text: "one two three", tStartMs: 0, durMs: 1800 }]), []);
  // ASS placement tags are not counted as text
  assert.deepEqual(subtitleReadingWarnings([{ text: "{\\an8}好", tStartMs: 0, durMs: 1000 }]), []);
});

test("compose writes verify.json + pace.json, report sections, and reading warnings", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-compose-qa-"));
  try {
    execFileSync("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "color=c=black:s=320x240:r=30:duration=2",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
      join(dir, "raw.mp4"),
    ], { stdio: "ignore" });
    const meta = await composeVideo({
      runDir: dir, projectId: "test", videoFile: "raw.mp4", videoDurationMs: 2000,
      outWidth: 320, outHeight: 240, fps: 30, crf: 28, preset: "ultrafast",
      narrations: [], staticSubtitles: [{ text: "第一条字幕", tStartMs: 200, durMs: 800 }],
      language: "zh-CN", ffmpegBin: "ffmpeg",
    });
    assert.equal(meta.verifyFile, "verify.json");
    assert.equal(meta.paceFile, "pace.json");
    const verify = JSON.parse(readFileSync(join(dir, "verify.json"), "utf8"));
    assert.deepEqual(verify.errors, []);
    assert.equal(verify.frames, 60);
    assert.equal(verify.audio?.rate, "48000", "compose must emit 48 kHz AAC");
    // A freshly composed file satisfies the --web master spec out of the box.
    const web = await verifyVideo({ file: join(dir, "final.mp4"), ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", web: true, fps: 30, size: [320, 240], silent: true, maxPeak: 0, sheet: false, deltaCsv: false });
    assert.deepEqual(web.errors, []);
    assert.equal(web.headers?.first_avc.colour_primaries, 1);
    assert.equal(web.headers?.first_avc.transfer_characteristics, 1);
    assert.equal(web.headers?.first_avc.matrix_coefficients, 1);
    assert.equal(web.headers?.first_avc.video_full_range_flag, 0);
    assert.equal(web.headers?.container.colour_primaries, 1);
    const pace = JSON.parse(readFileSync(join(dir, "pace.json"), "utf8"));
    assert.equal(pace.frames, 60);
    assert.ok(Array.isArray(pace.quiet_runs));
    const report = readFileSync(join(dir, "report.md"), "utf8");
    assert.ok(report.includes("## Export verification"));
    assert.ok(report.includes("## Pace review"));
    assert.ok(report.includes("- issues: none"));
    assert.ok(meta.warnings.some((w) => w.includes("subtitle reading speed too fast")), meta.warnings.join(" | "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeStaticCleanVideo(path, seconds = 3) {
  execFileSync("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=gray:size=320x180:rate=30:duration=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    "-vf", "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=yuv420p",
    "-c:v", "libx264", "-preset", "ultrafast",
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", path,
  ], { stdio: "ignore" });
}

test("verifyVideo honors expectation options and optional outputs", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-verify-opts-"));
  try {
    const file = join(dir, "clean.mp4");
    makeCleanVideo(file);
    const outDir = join(dir, "out");
    const r = await verifyVideo({
      file, ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe",
      fps: 25, size: [640, 360], minimum: 5, seconds: 3, maxPeak: -50,
      outDir, sheet: false, deltaCsv: false,
    });
    assert.ok(r.errors.some((e) => /Unexpected frame rate/.test(e)), r.errors.join(" | "));
    assert.ok(r.errors.some((e) => /Unexpected picture dimensions/.test(e)), r.errors.join(" | "));
    assert.ok(r.errors.some((e) => /shorter than requested/.test(e)), r.errors.join(" | "));
    assert.ok(r.errors.some((e) => /Wrong number of frames/.test(e)), r.errors.join(" | "));
    assert.ok(r.errors.some((e) => /Decoded audio exceeds -50 dBTP/.test(e)), r.errors.join(" | "));
    assert.equal(r.deltaFile, undefined);
    assert.equal(r.sheet, undefined);
    assert.ok(!existsSync(join(outDir, "delta.csv")));
    assert.ok(!existsSync(join(outDir, "overview.png")));
    const ok = await verifyVideo({ file, ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", fps: 30, size: [320, 180], minimum: 1.9, seconds: 2, sheet: false, deltaCsv: false });
    assert.deepEqual(ok.errors, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CLI = fileURLToPath(new URL("../cli/aiti-video-studio.mjs", import.meta.url));

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI pace/verify on a standalone file: JSON, exit codes, default out dir, --no-sheet", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-qa-cli-"));
  try {
    const clean = join(dir, "clean.mp4");
    const bad = join(dir, "bad.mp4");
    makeCleanVideo(clean);
    makeBadVideo(bad);
    const env = { AITI_VS_DATA_ROOT: join(dir, "data") };

    const paceOut = join(dir, "pace.json");
    const p = await runCli(["pace", clean, "--tail", "0.4", "--window", "0.6", "--samples", "--out", paceOut, "--json"], env);
    assert.equal(p.code, 0, p.stderr);
    const pace = JSON.parse(p.stdout);
    assert.equal(pace.frames, 60);
    assert.ok(Array.isArray(pace.samples) && pace.samples.length > 0);
    assert.ok(existsSync(paceOut));

    const q = await runCli(["verify", clean, "--web", "--fps", "30", "--size", "320x180", "--max-peak", "0", "--json"], env);
    assert.equal(q.code, 0, q.stderr);
    const rep = JSON.parse(q.stdout);
    assert.deepEqual(rep.errors, []);
    assert.equal(rep.sheet, "overview.png");
    assert.ok(existsSync(join(dir, "clean.review", "verify.json")));
    assert.ok(existsSync(join(dir, "clean.review", "overview.png")));
    assert.ok(existsSync(join(dir, "clean.review", "delta.csv")));

    const outBad = join(dir, "bad-out");
    const b = await runCli(["verify", bad, "--web", "--out", outBad, "--no-sheet", "--json"], env);
    assert.equal(b.code, 1, b.stderr);
    const brep = JSON.parse(b.stdout);
    assert.ok(brep.errors.length > 0);
    assert.ok(existsSync(join(outBad, "delta.csv")));
    assert.ok(!existsSync(join(outBad, "overview.png")));

    const miss = await runCli(["pace", join(dir, "nope.mp4"), "--json"], env);
    assert.notEqual(miss.code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI pace/verify resolve a project directory (latest run) and attach SRT cues", { skip: hasFfmpeg ? false : hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-qa-cli-proj-"));
  try {
    const proj = join(dir, "proj");
    const runDir = join(proj, "runs", "r1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(proj, "scene.json"), "{}", "utf8");
    makeStaticCleanVideo(join(runDir, "final.mp4"), 3);
    writeFileSync(join(runDir, "final.srt"), "1\n00:00:00,500 --> 00:00:01,500\n开场字幕\n", "utf8");
    const env = { AITI_VS_DATA_ROOT: join(dir, "data") };

    const paceRun = await runCli(["pace", proj, "--tail", "0.6"], env);
    assert.equal(paceRun.code, 0, paceRun.stderr);
    const paceFile = join(runDir, "pace.json");
    assert.ok(existsSync(paceFile));
    const pace = JSON.parse(readFileSync(paceFile, "utf8"));
    assert.equal(pace.file, "final.mp4");
    assert.equal(pace.frames, 90);
    assert.ok(pace.quiet_runs.length >= 1);
    assert.ok(pace.quiet_runs[0].context.includes("开场字幕"), JSON.stringify(pace.quiet_runs[0]));

    const verifyRun = await runCli(["verify", proj, "--run", "r1"], env);
    assert.equal(verifyRun.code, 0, verifyRun.stderr);
    const vdir = join(runDir, "verify");
    assert.ok(existsSync(join(vdir, "verify.json")));
    assert.ok(existsSync(join(vdir, "overview.png")));
    assert.ok(existsSync(join(vdir, "delta.csv")));
    assert.deepEqual(JSON.parse(readFileSync(join(vdir, "verify.json"), "utf8")).errors, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
