/**
 * cli-qa.test — full CLI coverage for the commands added in this cycle:
 * `vs pace`, `vs verify`, `vs beat` (all flags, modes, outputs, exit codes, errors).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, usage } from "../cli/args.mjs";

const CLI = fileURLToPath(new URL("../cli/aiti-video-studio.mjs", import.meta.url));
const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return false;
  } catch { return "needs ffmpeg/ffprobe"; }
})();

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

/** Web-spec clean clip: 320x180 @30fps H.264 BT.709 + 48 kHz stereo AAC sine. */
function makeCleanVideo(path, seconds = 2) {
  execFileSync("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=size=320x180:rate=30:duration=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    "-vf", "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=yuv420p",
    "-c:v", "libx264", "-preset", "ultrafast",
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", path,
  ], { stdio: "ignore" });
}

/** Web-spec clean clip without audio (solid colour). */
function makeSilentVideo(path, seconds = 2) {
  execFileSync("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=gray:size=320x180:rate=30:duration=${seconds}`,
    "-vf", "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=yuv420p",
    "-c:v", "libx264", "-preset", "ultrafast",
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv", path,
  ], { stdio: "ignore" });
}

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

/** 120 BPM kick pattern at 16 kHz (first beat at offset seconds). */
function makeClickWav(path, { seconds = 8, bpm = 120, offset = 0.25, rate = 16000 } = {}) {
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

/** MP4 whose audio track is the click pattern (for project run-video beat fallback). */
function makeClickVideo(path, wavPath, seconds = 6) {
  execFileSync("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=black:size=320x180:rate=30:duration=${seconds}`,
    "-i", wavPath,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", path,
  ], { stdio: "ignore" });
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

function makeToneWav(path, seconds = 1) {
  const rate = 48000;
  const n = rate * seconds;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / rate);
  writeWav(path, rate, x);
}

/** Create a minimal project with runs r1 (r1Video) and r2 (r2Video); returns its dir. */
function makeProject(dir, files) {
  mkdirSync(join(dir, "runs"), { recursive: true });
  writeFileSync(join(dir, "scene.json"), "{}", "utf8");
  for (const [runId, src] of Object.entries(files)) {
    const rdir = join(dir, "runs", runId);
    mkdirSync(rdir, { recursive: true });
    copyFileSync(src, join(rdir, "final.mp4"));
  }
  return dir;
}

// ── parser / usage ──────────────────────────────────────────────────────────

test("CLI parser accepts every new QA-command flag; usage and --help list pace/verify/beat", async () => {
  const pace = parseArgs(["pace", "x", "--run", "r1", "--tail", "1.2", "--window=2", "--samples", "--out", "p.json", "--json"]);
  assert.equal(pace._[0], "pace");
  assert.equal(pace.run, "r1");
  assert.equal(pace.tail, "1.2");
  assert.equal(pace.window, "2");
  assert.equal(pace.samples, true);
  assert.equal(pace.out, "p.json");
  assert.equal(pace.json, true);

  const ver = parseArgs(["verify", "x", "--run", "latest", "--web", "--fps", "30", "--size", "320x180", "--minimum", "1", "--max-peak", "-1", "--silent", "--no-sheet", "--sheet-width", "256", "--out", "dir", "--json"]);
  assert.equal(ver._[0], "verify");
  assert.equal(ver.web, true);
  assert.equal(ver.silent, true);
  assert.equal(ver.noSheet, true);
  assert.equal(ver.sheet, undefined);
  assert.equal(ver.fps, "30");
  assert.equal(ver.size, "320x180");
  assert.equal(ver.minimum, "1");
  assert.equal(ver.maxPeak, "-1");
  assert.equal(ver.sheetWidth, "256");
  assert.equal(ver.out, "dir");

  const beat = parseArgs(["beat", "x", "--run", "r1", "--start", "1", "--seconds", "2", "--bpm", "120", "--zero", "0.5", "--fps", "60", "--fx", "--frame", "10", "--out", "dir", "--json"]);
  assert.equal(beat._[0], "beat");
  assert.equal(beat.start, "1");
  assert.equal(beat.seconds, "2");
  assert.equal(beat.bpm, "120");
  assert.equal(beat.zero, "0.5");
  assert.equal(beat.fps, "60");
  assert.equal(beat.fx, true);
  assert.equal(beat.frame, "10");
  assert.equal(beat.out, "dir");

  for (const name of ["pace", "verify", "beat"]) {
    assert.match(usage(), new RegExp(`pi-web vs ${name}\\s+<`), `usage() should document ${name}`);
  }
  assert.match(usage(), /Direct execution \(without the pi-web launcher\)/);
  assert.match(usage(), /node <extDir>\/cli\/aiti-video-studio\.mjs/);
});

test("CLI --help lists the new pace / verify / beat commands", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-cli-help-"));
  try {
    const help = await runCli(["--help"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /pi-web vs pace\s+<project\|video>/);
    assert.match(help.stdout, /pi-web vs verify\s+<project\|video>/);
    assert.match(help.stdout, /pi-web vs beat\s+<project\|audio\|video>/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── vs pace ─────────────────────────────────────────────────────────────────

test("CLI pace: flags, samples, sidecar SRT context, human output, project --run", { skip: hasFfmpeg ? false : hasFfmpeg, timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-cli-pace-"));
  try {
    const env = { AITI_VS_DATA_ROOT: join(root, "data") };
    const clean = join(root, "clean.mp4");
    const static3 = join(root, "static3.mp4");
    makeSilentVideo(clean, 2);
    makeSilentVideo(static3, 3);
    writeFileSync(join(root, "static3.srt"), "1\n00:00:00,500 --> 00:00:01,500\nStatic sidecar cue\n", "utf8");

    // JSON + --samples + --tail/--window + nested --out
    const outJson = join(root, "nested", "dir", "pace.json");
    const j = await runCli(["pace", clean, "--tail", "0.4", "--window", "0.6", "--samples", "--json", "--out", outJson], env);
    assert.equal(j.code, 0, j.stderr);
    const js = JSON.parse(j.stdout);
    assert.equal(js.file, "clean.mp4");
    assert.equal(js.frames, 60);
    assert.deepEqual(js.preview, [192, 108]);
    assert.equal(js.tail_ignored, 0.4);
    assert.ok(Array.isArray(js.samples) && js.samples.length > 0);
    assert.ok(existsSync(outJson), "--out writes the JSON file (creating parent dirs)");
    assert.equal(JSON.parse(readFileSync(outJson, "utf8")).frames, 60);

    // human output + sidecar SRT cue labels
    const h = await runCli(["pace", static3, "--tail", "0.6"], env);
    assert.equal(h.code, 0, h.stderr);
    assert.equal(h.stdout, "", "human summary goes to stderr");
    assert.match(h.stderr, /\[pace\] static3\.mp4/);
    assert.match(h.stderr, /median changed area/);
    assert.match(h.stderr, /A cue to look, not a quality score\./);
    assert.ok(h.stderr.includes("Static sidecar cue"), "sidecar SRT labels quiet passages");

    // JSON without --samples omits samples and writes nothing by default for a standalone file
    const filesBefore = readdirSync(root).sort();
    const ns = await runCli(["pace", clean, "--tail", "0.4", "--window", "0.6", "--json"], env);
    assert.equal(ns.code, 0, ns.stderr);
    assert.equal(JSON.parse(ns.stdout).samples, undefined);
    assert.deepEqual(readdirSync(root).sort(), filesBefore, "standalone pace without --out writes no file");

    // project mode: --run picks r1; default (no --run) picks latest run r2
    const proj = makeProject(join(root, "proj"), { r1: static3, r2: clean });
    writeFileSync(join(proj, "runs", "r1", "final.srt"), "1\n00:00:00,500 --> 00:00:01,500\nProject cue\n", "utf8");
    const p1 = await runCli(["pace", proj, "--run", "r1", "--tail", "0.6", "--json"], env);
    assert.equal(p1.code, 0, p1.stderr);
    const p1s = JSON.parse(p1.stdout);
    assert.equal(p1s.frames, 90);
    assert.ok(p1s.quiet_runs[0].context.includes("Project cue"));
    assert.ok(existsSync(join(proj, "runs", "r1", "pace.json")));
    assert.ok(!existsSync(join(proj, "runs", "r2", "pace.json")));
    const latest = await runCli(["pace", proj, "--run", "latest", "--tail", "0.4", "--json"], env);
    assert.equal(latest.code, 0, latest.stderr);
    assert.equal(JSON.parse(latest.stdout).frames, 60, "default resolves the latest run (r2)");
    assert.ok(existsSync(join(proj, "runs", "r2", "pace.json")));
    const customOut = join(root, "custom-pace.json");
    const po = await runCli(["pace", proj, "--run", "r1", "--tail", "0.6", "--out", customOut, "--json"], env);
    assert.equal(po.code, 0, po.stderr);
    assert.ok(existsSync(customOut));

    // invalid values / targets
    const emptyProj = join(root, "empty-proj");
    mkdirSync(emptyProj, { recursive: true });
    writeFileSync(join(emptyProj, "scene.json"), "{}", "utf8");
    const bad = [
      [["pace", clean, "--tail", "999", "--json"], /tail/],
      [["pace", clean, "--window", "0.1", "--json"], /window/],
      [["pace", clean, "--tail", "abc"], /--tail must be a finite number/],
      [["pace", join(root, "missing.mp4"), "--json"], /project or video file not found/],
      [["pace", emptyProj, "--json"], /no runs in/],
      [["pace", proj, "--run", "r9", "--json"], /run not found: r9/],
      [["pace"], /pace requires <project-dir\|project-key\|video>/],
    ];
    for (const [args, re] of bad) {
      const r = await runCli(args, env);
      assert.notEqual(r.code, 0, `expected failure for ${args.join(" ")}`);
      assert.match(r.stderr, re, `stderr for ${args.join(" ")}: ${r.stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── vs verify ───────────────────────────────────────────────────────────────

test("CLI verify: flags (web/fps/size/minimum/max-peak/silent/sheet-width/no-sheet/out), human output, project --run", { skip: hasFfmpeg ? false : hasFfmpeg, timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-cli-verify-"));
  try {
    const env = { AITI_VS_DATA_ROOT: join(root, "data") };
    const clean = join(root, "clean.mp4");
    const silent = join(root, "silent.mp4");
    makeCleanVideo(clean, 2);
    makeSilentVideo(silent, 2);

    // all passing expectations + custom sheet width + custom out dir
    const out1 = join(root, "out1");
    const ok = await runCli(["verify", clean, "--web", "--fps", "30", "--size", "320x180", "--minimum", "1", "--max-peak", "0", "--sheet-width", "128", "--out", out1, "--json"], env);
    assert.equal(ok.code, 0, ok.stderr || ok.stdout);
    const okr = JSON.parse(ok.stdout);
    assert.deepEqual(okr.errors, []);
    assert.equal(okr.sheet, "overview.png");
    assert.equal(okr.deltaFile, "delta.csv");
    assert.equal(okr.audio.rate, "48000");
    assert.ok(existsSync(join(out1, "verify.json")));
    assert.ok(existsSync(join(out1, "delta.csv")));
    const sheetDims = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", join(out1, "overview.png")]).toString().trim();
    assert.equal(sheetDims, "768,432", "--sheet-width 128 → 6-column tile is 768px wide");

    // expectation failures in one invocation (exit 1, one error per flag)
    const fails = await runCli(["verify", clean, "--minimum", "5", "--fps", "25", "--size", "640x360", "--max-peak", "-30", "--out", join(root, "fails"), "--json"], env);
    assert.equal(fails.code, 1);
    const fe = JSON.parse(fails.stdout).errors;
    assert.ok(fe.some((e) => /shorter than requested/.test(e)), fe.join(" | "));
    assert.ok(fe.some((e) => /Unexpected frame rate/.test(e)), fe.join(" | "));
    assert.ok(fe.some((e) => /Unexpected picture dimensions/.test(e)), fe.join(" | "));
    assert.ok(fe.some((e) => /Decoded audio exceeds -30 dBTP/.test(e)), fe.join(" | "));

    // missing audio: error by default, --silent allows it; delta.csv drops the mono peak column
    const noAudio = await runCli(["verify", silent, "--out", join(root, "noaudio"), "--json"], env);
    assert.equal(noAudio.code, 1);
    assert.ok(JSON.parse(noAudio.stdout).errors.some((e) => /No audio stream\. Use --silent for intentional silence\./.test(e)));
    const withSilent = await runCli(["verify", silent, "--silent", "--out", join(root, "silented"), "--json"], env);
    assert.equal(withSilent.code, 0, withSilent.stderr || withSilent.stdout);
    const sr = JSON.parse(withSilent.stdout);
    assert.deepEqual(sr.errors, []);
    assert.equal(sr.audio, undefined);
    assert.equal(readFileSync(join(root, "silented", "delta.csv"), "utf8").split("\n")[0], "frame,seconds,delta,luma");

    // --no-sheet suppresses overview.png but keeps delta.csv + verify.json
    const noSheet = await runCli(["verify", clean, "--no-sheet", "--out", join(root, "nosheet"), "--json"], env);
    assert.equal(noSheet.code, 0, noSheet.stderr || noSheet.stdout);
    assert.equal(JSON.parse(noSheet.stdout).sheet, undefined);
    assert.ok(!existsSync(join(root, "nosheet", "overview.png")));
    assert.ok(existsSync(join(root, "nosheet", "delta.csv")));
    assert.ok(existsSync(join(root, "nosheet", "verify.json")));

    // human output to stderr
    const human = await runCli(["verify", clean, "--out", join(root, "human")], env);
    assert.equal(human.code, 0, human.stderr);
    assert.equal(human.stdout, "");
    assert.match(human.stderr, /\[verify\] clean\.mp4 · 320x180 @ 30\.000fps · 60 frames · 2\.000s · h264\/yuv420p/);
    assert.match(human.stderr, /signal bt709 \/ bt709 \/ tv \/ progressive/);
    assert.match(human.stderr, /cadence:/);
    assert.match(human.stderr, /issues: none/);
    assert.match(human.stderr, /wrote .*verify\.json · overview\.png · delta\.csv/);

    // project mode: latest default → r2/verify, explicit --run r1 → custom --out
    const proj = makeProject(join(root, "proj"), { r1: clean, r2: silent });
    const r1custom = join(root, "r1-out");
    const p1 = await runCli(["verify", proj, "--run", "r1", "--out", r1custom, "--json"], env);
    assert.equal(p1.code, 0, p1.stderr || p1.stdout);
    assert.deepEqual(JSON.parse(p1.stdout).errors, []);
    assert.ok(existsSync(join(r1custom, "verify.json")));
    assert.ok(!existsSync(join(proj, "runs", "r1", "verify", "verify.json")));
    const p2 = await runCli(["verify", proj, "--run", "latest", "--silent", "--json"], env);
    assert.equal(p2.code, 0, p2.stderr || p2.stdout);
    assert.ok(existsSync(join(proj, "runs", "r2", "verify", "verify.json")));
    assert.ok(!existsSync(join(proj, "runs", "r1", "verify", "verify.json")));
    const p2h = await runCli(["verify", proj, "--silent", "--no-sheet"], env);
    assert.equal(p2h.code, 0, p2h.stderr || p2h.stdout);
    assert.ok(existsSync(join(proj, "runs", "r2", "verify", "delta.csv")));

    // invalid arguments
    const bad = [
      [["verify", clean, "--size", "320"], /--size must be WIDTHxHEIGHT/],
      [["verify", clean, "--fps", "abc"], /--fps must be a finite number/],
      [["verify", clean, "--max-peak", "abc"], /--max-peak must be a finite number/],
      [["verify", join(root, "missing.mp4")], /project or video file not found/],
      [["verify", proj, "--run", "r9"], /run not found: r9/],
      [["verify"], /verify requires <project-dir\|project-key\|video>/],
    ];
    for (const [args, re] of bad) {
      const r = await runCli(args, env);
      assert.notEqual(r.code, 0, `expected failure for ${args.join(" ")}`);
      assert.match(r.stderr, re, `stderr for ${args.join(" ")}: ${r.stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── vs beat ─────────────────────────────────────────────────────────────────

test("CLI beat: start/seconds/bpm/zero/fps/out dir/human output, project music + video fallback, errors", { skip: hasFfmpeg ? false : hasFfmpeg, timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-cli-beat-"));
  try {
    const env = { AITI_VS_DATA_ROOT: join(root, "data") };
    const click6 = join(root, "click6.wav");
    const oneshots = join(root, "oneshots.wav");
    const short = join(root, "short.wav");
    const silentVideo = join(root, "silent.mp4");
    makeClickWav(click6, { seconds: 6, bpm: 120, offset: 0.25 });
    makeOneshots(oneshots);
    makeToneWav(short, 1);
    makeSilentVideo(silentVideo, 1);

    // subrange + --bpm/--zero/--fps overrides
    const sub = await runCli(["beat", click6, "--start", "1", "--seconds", "3", "--bpm", "60", "--zero", "0.5", "--fps", "60", "--json"], env);
    assert.equal(sub.code, 0, sub.stderr);
    const sr = JSON.parse(sub.stdout);
    assert.equal(sr.file, "click6.wav");
    assert.equal(sr.bpm, 60);
    assert.equal(sr.zero, 0.5);
    assert.equal(sr.fps, 60);
    assert.ok(Math.abs(sr.duration - 3) < 0.05);
    assert.equal(sr.rows.length, 3);
    assert.ok(Math.abs(sr.rows[0].edit_s - 0.5) < 1e-6);
    assert.equal(sr.rows[0].frame, 30);
    assert.ok(Math.abs(sr.rows[0].source_s - 1.5) < 1e-6);
    assert.ok(Math.abs((sr.rows[1].edit_s - sr.rows[0].edit_s) - 1) < 1e-6);

    // --out directory writes beats.json + timing.csv
    const outDir = join(root, "beat-dir");
    const dj = await runCli(["beat", click6, "--start", "1", "--seconds", "3", "--out", outDir, "--json"], env);
    assert.equal(dj.code, 0, dj.stderr);
    const djReport = JSON.parse(dj.stdout);
    assert.ok(existsSync(join(outDir, "beats.json")));
    assert.ok(existsSync(join(outDir, "timing.csv")));
    assert.equal(JSON.parse(readFileSync(join(outDir, "beats.json"), "utf8")).bpm, djReport.bpm);
    assert.ok(readFileSync(join(outDir, "timing.csv"), "utf8").startsWith("beat,source_s,edit_s,frame,rise_ms,attack,rms_db,bass_db_rel\n"));

    // human output + --out dir
    const humanDir = join(root, "beat-human");
    const h = await runCli(["beat", click6, "--out", humanDir], env);
    assert.equal(h.code, 0, h.stderr);
    assert.equal(h.stdout, "");
    assert.match(h.stderr, /\[beat\] click6\.wav · 6\.00s · 30fps/);
    assert.match(h.stderr, /candidate tempos 120, 80, 160 → using 120 BPM/);
    assert.match(h.stderr, /beat zero 0\.\d+s in source · measured phase/);
    assert.match(h.stderr, /first clear activity near/);
    assert.match(h.stderr, /beat\s+0\s+frame/);
    assert.match(h.stderr, /wrote .*beat-human/);
    assert.ok(existsSync(join(humanDir, "beats.json")));

    // standalone JSON without --out writes no file
    const before = readdirSync(root).sort();
    const plainJson = await runCli(["beat", click6, "--json"], env);
    assert.equal(plainJson.code, 0, plainJson.stderr);
    assert.deepEqual(readdirSync(root).sort(), before);
    assert.equal(JSON.parse(plainJson.stdout).rows[0].beat, 0);
    // --out *.json writes a single JSON report file
    const beatJson = join(root, "beats-single.json");
    const bj = await runCli(["beat", click6, "--start", "1", "--seconds", "3", "--out", beatJson, "--json"], env);
    assert.equal(bj.code, 0, bj.stderr);
    assert.ok(existsSync(beatJson));
    assert.equal(JSON.parse(readFileSync(beatJson, "utf8")).rows.length, JSON.parse(bj.stdout).rows.length);

    // --fx: subrange + frame placement + --out dir / file, human output
    const fxDir = join(root, "fx-dir");
    const fx = await runCli(["beat", oneshots, "--fx", "--start", "0.2", "--seconds", "2", "--frame", "30", "--fps", "60", "--out", fxDir, "--json"], env);
    assert.equal(fx.code, 0, fx.stderr);
    const fxr = JSON.parse(fx.stdout);
    assert.equal(fxr.candidates.length, 3);
    assert.ok(Math.abs(fxr.candidates[0].attack_ms - 300) < 2, `attack ${fxr.candidates[0].attack_ms}`);
    assert.ok(Math.abs(fxr.candidates[0].place_s - (0.5 - fxr.candidates[0].attack_ms / 1000)) < 1e-6);
    assert.ok(existsSync(join(fxDir, "attacks.json")));
    const fxFile = join(root, "fx.json");
    const fx2 = await runCli(["beat", oneshots, "--fx", "--frame", "30", "--fps", "60", "--out", fxFile, "--json"], env);
    assert.equal(fx2.code, 0, fx2.stderr);
    assert.ok(existsSync(fxFile));
    assert.equal(JSON.parse(readFileSync(fxFile, "utf8")).candidates.length, 3);
    const fxh = await runCli(["beat", oneshots, "--fx", "--frame", "60", "--fps", "60"], env);
    assert.equal(fxh.code, 0, fxh.stderr);
    assert.equal(fxh.stdout, "");
    assert.match(fxh.stderr, /\[beat --fx\] oneshots\.wav/);
    assert.match(fxh.stderr, /attack 500\.\d+ ms · peak 500\.\d+ ms · -6\.1 dBFS · place trimmed take at 0\.49\d+ s/);
    assert.match(fxh.stderr, /Choose the candidate that matches the picture/);

    // project mode with scene.output.audio.music: --run r1 writes r1/beats.json; default latest → r2
    const proj = join(root, "proj");
    mkdirSync(join(proj, "assets"), { recursive: true });
    copyFileSync(click6, join(proj, "assets", "bgm.wav"));
    writeFileSync(join(proj, "scene.json"), JSON.stringify({ name: "p", output: { audio: { music: "assets/bgm.wav" } } }), "utf8");
    for (const r of ["r1", "r2"]) {
      mkdirSync(join(proj, "runs", r), { recursive: true });
      copyFileSync(click6, join(proj, "runs", r, "final.mp4")); // not decoded when music exists
    }
    const p1 = await runCli(["beat", proj, "--run", "r1", "--json"], env);
    assert.equal(p1.code, 0, p1.stderr);
    assert.equal(JSON.parse(p1.stdout).file, "bgm.wav");
    assert.ok(existsSync(join(proj, "runs", "r1", "beats.json")));
    assert.ok(existsSync(join(proj, "runs", "r1", "timing.csv")));
    assert.ok(!existsSync(join(proj, "runs", "r2", "beats.json")));
    const latest = await runCli(["beat", proj, "--run", "latest", "--json"], env);
    assert.equal(latest.code, 0, latest.stderr);
    assert.ok(existsSync(join(proj, "runs", "r2", "beats.json")));

    // project without scene music falls back to the run's final.mp4 audio
    const projV = join(root, "proj-video");
    const runDir = join(projV, "runs", "r1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(projV, "scene.json"), "{}", "utf8");
    const clickVideo = join(runDir, "final.mp4");
    makeClickVideo(clickVideo, click6, 6);
    const pv = await runCli(["beat", projV, "--run", "r1", "--json"], env);
    assert.equal(pv.code, 0, pv.stderr);
    const pvr = JSON.parse(pv.stdout);
    assert.equal(pvr.file, "final.mp4");
    assert.equal(pvr.bpm, 120);
    assert.ok(existsSync(join(runDir, "beats.json")));
    assert.ok(existsSync(join(runDir, "timing.csv")));

    // errors
    const bad = [
      [["beat", short, "--json"], /at least 3 seconds/],
      [["beat", silentVideo, "--json"], /no audio stream/],
      [["beat", click6, "--bpm", "20", "--json"], /--bpm must be 30\.\.300/],
      [["beat", click6, "--seconds", "abc", "--json"], /--seconds must be a finite number/],
      [["beat", oneshots, "--fx", "--frame", "-1", "--json"], /--frame must be a non-negative integer/],
      [["beat", join(root, "missing.wav"), "--json"], /project or audio\/video file not found/],
      [["beat", projV, "--run", "r2", "--json"], /run not found: r2/],
      [["beat"], /beat requires <project-dir\|project-key\|audio\|video>/],
    ];
    for (const [args, re] of bad) {
      const r = await runCli(args, env);
      assert.notEqual(r.code, 0, `expected failure for ${args.join(" ")}`);
      assert.match(r.stderr, re, `stderr for ${args.join(" ")}: ${r.stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
