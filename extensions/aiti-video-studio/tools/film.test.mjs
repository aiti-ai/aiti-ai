/**
 * film.test — surface=film (seek-driven local HTML movies): schema validation,
 * film-runner cue events and the full CLI record → compose → verify path.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateScene } from "../server/scene.ts";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return false;
  } catch { return "needs ffmpeg/ffprobe"; }
})();

const CLI = fileURLToPath(new URL("../cli/aiti-video-studio.mjs", import.meta.url));
const FILM_RUNNER = fileURLToPath(new URL("../runner/film-runner.mjs", import.meta.url));

const baseFilmScene = () => ({
  name: "film demo",
  surface: "film",
  language: "en-US",
  target: { viewport: { width: 320, height: 240 } },
  film: { src: "film/index.html", durationMs: 2000, fps: 10 },
  steps: [],
});

const FILM_HTML = `<!doctype html><meta charset="utf-8"><title>film</title>
<canvas id="c"></canvas>
<script>
const meta = window.__FILM_META || { width: 320, height: 240, fps: 10, durationMs: 2000 };
const c = document.getElementById("c"); c.width = meta.width; c.height = meta.height;
const g = c.getContext("2d");
window.__seek = (t, frame) => {
  g.fillStyle = t < 1 ? "#ff0000" : "#0000ff";
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = "#ffffff";
  g.fillRect(20 + t * 60, 40, 40, 40);
  g.fillText("t=" + t.toFixed(2) + " f=" + frame, 10, 20);
};
</script>`;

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

function runNode(script, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function decodeFrameColor(file, seconds) {
  const raw = execFileSync("ffmpeg", [
    "-v", "error", "-ss", String(seconds), "-i", file, "-frames:v", "1",
    "-vf", "crop=16:16:296:216,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
  ]);
  return [raw[0], raw[1], raw[2]];
}

test("surface=film scene validation", () => {
  const ok = validateScene(baseFilmScene());
  assert.equal(ok.ok, true, ok.errors.join("; "));

  assert.equal(validateScene({ ...baseFilmScene(), target: { viewport: { width: 320, height: 240 } }, surface: "film" }).ok, true);
  // target.url optional; when provided it must still be http(s)
  assert.equal(validateScene({ ...baseFilmScene(), target: { viewport: { width: 320, height: 240 }, url: "https://example.com/" } }).ok, true);
  assert.equal(validateScene({ ...baseFilmScene(), target: { viewport: { width: 320, height: 240 }, url: "file:///tmp/a.html" } }).ok, false);
  // film object + fields
  const noFilm = baseFilmScene(); delete noFilm.film;
  assert.ok(validateScene(noFilm).errors.some((e) => e.includes("film: object required")));
  assert.equal(validateScene({ ...baseFilmScene(), surface: "cinema" }).errors.some((e) => e.includes("surface: browser|desktop|film")), true);
  for (const bad of [{ src: "/abs.html" }, { src: "../x.html" }, { src: "film/a.js" }, { durationMs: 50 }, { durationMs: 4000000 }, { fps: 2 }, { fps: 120 }, { seek: "bad name" }, { background: "#000;color:red" }]) {
    const sc = baseFilmScene();
    sc.film = { ...sc.film, ...bad };
    assert.equal(validateScene(sc).ok, false, `expected invalid film config: ${JSON.stringify(bad)}`);
  }
  // steps must be empty on film
  const badSteps = validateScene({ ...baseFilmScene(), steps: [{ action: "wait", ms: 100 }] });
  assert.ok(badSteps.errors.some((e) => e.includes("steps: must be an empty array")));
  const missingSteps = validateScene({ ...baseFilmScene(), steps: undefined });
  assert.ok(missingSteps.errors.some((e) => e.includes("steps: must be an empty array")));
  assert.equal(validateScene({ ...baseFilmScene(), steps: [{ action: "wait", ms: 100 }] }).ok, false);
  // extra film fields
  assert.equal(validateScene({ ...baseFilmScene(), film: { ...baseFilmScene().film, seekTimeoutMs: 500 } }).ok, true);
  for (const bad of [{ seekTimeoutMs: 100 }, { seekTimeoutMs: 999999 }, { src: 123 }, { background: 7 }, { cues: "nope" }]) {
    const sc = baseFilmScene();
    sc.film = { ...sc.film, ...bad };
    assert.equal(validateScene(sc).ok, false, `expected invalid film field: ${JSON.stringify(bad)}`);
  }
  assert.ok(validateScene({ ...baseFilmScene(), film: [] }).errors.some((e) => e.includes("film: object")));
  const cueWarn = baseFilmScene();
  cueWarn.film = { ...cueWarn.film, cues: [{ at: 0, text: "x", extra: 1 }] };
  const cueRes = validateScene(cueWarn);
  assert.equal(cueRes.ok, true);
  assert.ok(cueRes.warnings.some((w) => w.includes("film.cues[0].extra: unknown field")));
  // setup / capture / deviceScaleFactor handling
  assert.ok(validateScene({ ...baseFilmScene(), setup: { launch: [] } }).errors.some((e) => e.includes("setup: not supported")));
  const warn = validateScene({ ...baseFilmScene(), capture: { fps: 30 }, target: { viewport: { width: 320, height: 240, deviceScaleFactor: 2 } } });
  assert.equal(warn.ok, true);
  assert.ok(warn.warnings.some((w) => w.includes("capture: ignored")));
  assert.ok(warn.warnings.some((w) => w.includes("deviceScaleFactor is ignored")));
  // cues
  const withCues = baseFilmScene();
  withCues.film = { ...withCues.film, cues: [{ at: 100, text: "Hello" }, { at: 1500, text: "World", ms: 400, voice: "alloy" }] };
  assert.equal(validateScene(withCues).ok, true, validateScene(withCues).errors.join("; "));
  const unsorted = baseFilmScene();
  unsorted.film = { ...unsorted.film, cues: [{ at: 500, text: "B" }, { at: 100, text: "A" }] };
  assert.ok(validateScene(unsorted).errors.some((e) => e.includes("sorted by ascending at")));
  const late = baseFilmScene();
  late.film = { ...late.film, cues: [{ at: 9999, text: "late" }] };
  assert.equal(validateScene(late).ok, false);
  const emptyText = baseFilmScene();
  emptyText.film = { ...emptyText.film, cues: [{ at: 0, text: "  " }] };
  assert.equal(validateScene(emptyText).ok, false);
});

test("film-runner emits cue events and renders raw.mp4", { skip: hasFfmpeg ? false : hasFfmpeg, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-film-runner-"));
  try {
    const proj = join(dir, "proj");
    const runDir = join(dir, "run");
    mkdirSync(join(proj, "film"), { recursive: true });
    mkdirSync(join(runDir, "shots"), { recursive: true });
    writeFileSync(join(proj, "film", "index.html"), FILM_HTML, "utf8");
    const scene = baseFilmScene();
    scene.film = { ...scene.film, cues: [{ at: 200, text: "Hello" }, { at: 1200, text: "World", ms: 1500 }] };
    const jobFile = join(dir, "job.json");
    writeFileSync(jobFile, JSON.stringify({
      mode: "record", record: true, scene, film: scene.film,
      projectDir: proj, runDir, shotsDir: join(runDir, "shots"), videoDir: join(runDir, ".video"),
      viewport: { width: 320, height: 240 }, locale: "en-US",
      narrations: [{ index: 0, durMs: 800, text: "Hello" }, { index: 1, durMs: 1200, text: "World" }],
    }), "utf8");
    const res = await runNode(FILM_RUNNER, ["--job", jobFile], dir);
    assert.equal(res.code, 0, res.stderr || res.stdout);
    const events = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const ends = events.filter((e) => e.t === "step-end");
    assert.equal(ends.length, 2);
    assert.equal(ends[0].tStart, 200);
    assert.equal(ends[0].tEnd, 1000);
    assert.equal(ends[0].narration, "Hello");
    assert.equal(ends[0].narrationAudio, "narration-00.mp3");
    assert.equal(ends[0].narrationDur, 800);
    assert.equal(ends[1].tStart, 1200);
    assert.equal(ends[1].tEnd, 2000, "cue end clamps to the film duration");
    assert.equal(ends[1].narrationAudio, "narration-01.mp3");
    assert.ok(events.some((e) => e.t === "done"));
    assert.ok(events.some((e) => e.t === "film-progress" && e.total === 20));
    assert.ok(existsSync(join(runDir, "raw.mp4")));
    assert.ok(!existsSync(join(runDir, "film-frames")), "frame PNG sequence is cleaned after encoding");
    const probe = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate,nb_frames", "-of", "csv=p=0", join(runDir, "raw.mp4")]).toString().trim();
    assert.match(probe, /^320,240,10\/1,20$/);
    const early = decodeFrameColor(join(runDir, "raw.mp4"), 0.5);
    const late = decodeFrameColor(join(runDir, "raw.mp4"), 1.5);
    assert.ok(early[0] > 180 && early[2] < 60, `early frame should be red, got ${early}`);
    assert.ok(late[2] > 180 && late[0] < 60, `late frame should be blue, got ${late}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("film-runner supports custom async seek path, background and console warnings", { skip: hasFfmpeg ? false : hasFfmpeg, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-film-custom-"));
  try {
    const proj = join(dir, "proj");
    const runDir = join(dir, "run");
    mkdirSync(join(proj, "film"), { recursive: true });
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const html = `<!doctype html><meta charset="utf-8">
<canvas id="c"></canvas>
<script>
const m = window.__FILM_META;
const c = document.getElementById("c"); c.width = m.width; c.height = m.height;
const g = c.getContext("2d");
window.app = { render: async (t, i) => {
  if (i === 2) console.error("boom");
  g.clearRect(0, 0, m.width, m.height);
  g.fillStyle = i < 4 ? "#ff0000" : "#00ff00";
  g.fillRect(100, 100, 40, 40);
} };
</script>`;
    writeFileSync(join(proj, "film", "index.html"), html, "utf8");
    const scene = baseFilmScene();
    scene.film = { src: "film/index.html", durationMs: 800, fps: 10, seek: "app.render", background: "#123456" };
    const jobFile = join(dir, "job.json");
    writeFileSync(jobFile, JSON.stringify({
      mode: "record", record: true, scene, film: scene.film,
      projectDir: proj, runDir, shotsDir: join(runDir, "shots"), videoDir: join(runDir, ".video"),
      viewport: { width: 320, height: 240 }, locale: "en-US", narrations: [],
    }), "utf8");
    const res = await runNode(FILM_RUNNER, ["--job", jobFile], dir);
    assert.equal(res.code, 0, res.stderr || res.stdout);
    const events = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.t === "warn" && /film console error: boom/.test(e.msg)), JSON.stringify(events));
    assert.ok(events.some((e) => e.t === "done"));
    const video = join(runDir, "raw.mp4");
    const probe = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate,nb_frames", "-of", "csv=p=0", video]).toString().trim();
    assert.match(probe, /^320,240,10\/1,8$/);
    // frame <4 red center, frame >=4 green center; corner is the injected background
    const red = execFileSync("ffmpeg", ["-v", "error", "-ss", "0.2", "-i", video, "-frames:v", "1", "-vf", "crop=8:8:116:116,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    const green = execFileSync("ffmpeg", ["-v", "error", "-ss", "0.6", "-i", video, "-frames:v", "1", "-vf", "crop=8:8:116:116,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    assert.ok(red[0] > 180 && red[1] < 60, `frame 2 should be red, got ${[...red]}`);
    assert.ok(green[1] > 180 && green[0] < 60, `frame 6 should be green, got ${[...green]}`);
    const corner = execFileSync("ffmpeg", ["-v", "error", "-ss", "0.2", "-i", video, "-frames:v", "1", "-vf", "crop=8:8:4:4,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    assert.ok(Math.abs(corner[0] - 0x12) < 16 && Math.abs(corner[1] - 0x34) < 16 && Math.abs(corner[2] - 0x56) < 16, `background pixel ${[...corner]}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("film-runner fails fast on a missing seek function or missing entry", { skip: hasFfmpeg ? false : hasFfmpeg, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-film-fail-"));
  try {
    const proj = join(dir, "proj");
    mkdirSync(join(proj, "film"), { recursive: true });
    writeFileSync(join(proj, "film", "index.html"), "<!doctype html><title>no seek</title><h1>nothing</h1>", "utf8");
    const runDir = join(dir, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const scene = baseFilmScene();
    scene.film = { src: "film/index.html", durationMs: 500, fps: 5, seekTimeoutMs: 500 };
    const jobFile = join(dir, "job.json");
    writeFileSync(jobFile, JSON.stringify({
      mode: "record", record: true, scene, film: scene.film,
      projectDir: proj, runDir, shotsDir: join(runDir, "shots"), videoDir: join(runDir, ".video"),
      viewport: { width: 320, height: 240 }, locale: "en-US", narrations: [],
    }), "utf8");
    const started = Date.now();
    const res = await runNode(FILM_RUNNER, ["--job", jobFile], dir);
    assert.notEqual(res.code, 0);
    assert.ok(res.stdout.includes("film seek function") && res.stdout.includes("not found within 500ms"), res.stdout);
    assert.ok(Date.now() - started < 45_000, "missing seek should fail after seekTimeoutMs, not the default 15s/60s");
    assert.ok(!existsSync(join(runDir, "raw.mp4")));

    // missing film.src aborts before launching the browser
    const scene2 = baseFilmScene();
    scene2.film = { src: "film/missing.html", durationMs: 500 };
    const job2 = join(dir, "job2.json");
    writeFileSync(job2, JSON.stringify({
      mode: "record", record: true, scene: scene2, film: scene2.film,
      projectDir: proj, runDir: join(dir, "run2"), shotsDir: join(dir, "run2", "shots"), videoDir: join(dir, "run2", ".video"),
      viewport: { width: 320, height: 240 }, locale: "en-US", narrations: [],
    }), "utf8");
    const res2 = await runNode(FILM_RUNNER, ["--job", job2], dir);
    assert.notEqual(res2.code, 0);
    assert.ok(res2.stdout.includes("film: src not found in project"), res2.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("film-runner still mode renders requested times to PNG without encoding video", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-film-still-"));
  try {
    const proj = join(dir, "proj");
    const outDir = join(dir, "stills");
    mkdirSync(join(proj, "film"), { recursive: true });
    writeFileSync(join(proj, "film", "index.html"), FILM_HTML, "utf8");
    const scene = baseFilmScene();
    const jobFile = join(dir, "job.json");
    writeFileSync(jobFile, JSON.stringify({
      mode: "still", scene, film: scene.film, projectDir: proj, runDir: outDir,
      viewport: { width: 320, height: 240 }, locale: "en-US",
      stills: [{ t: 0.3, file: join(outDir, "a.png") }, { t: 1.5, file: join(outDir, "b.png") }],
    }), "utf8");
    const res = await runNode(FILM_RUNNER, ["--job", jobFile], dir);
    assert.equal(res.code, 0, res.stderr || res.stdout);
    const events = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const stills = events.filter((e) => e.t === "still");
    assert.equal(stills.length, 2);
    assert.equal(stills[0].at, 0.3);
    assert.equal(stills[0].frame, 3);
    assert.equal(stills[1].at, 1.5);
    assert.equal(stills[1].frame, 15);
    assert.ok(events.some((e) => e.t === "done"));
    assert.ok(existsSync(join(outDir, "a.png")) && existsSync(join(outDir, "b.png")));
    assert.ok(!existsSync(join(outDir, "raw.mp4")), "still mode must not encode a video");
    const early = decodeFrameColor(join(outDir, "a.png"), 0);
    const late = decodeFrameColor(join(outDir, "b.png"), 0);
    assert.ok(early[0] > 180 && early[2] < 60, `t=0.3 should be red, got ${early}`);
    assert.ok(late[2] > 180 && late[0] < 60, `t=1.5 should be blue, got ${late}`);
    // out-of-range time clamps to the last frame; missing file is a hard error
    const job2 = join(dir, "job2.json");
    writeFileSync(job2, JSON.stringify({
      mode: "still", scene, film: scene.film, projectDir: proj, runDir: outDir,
      viewport: { width: 320, height: 240 }, locale: "en-US",
      stills: [{ t: 99, file: join(outDir, "late.png") }],
    }), "utf8");
    const res2 = await runNode(FILM_RUNNER, ["--job", job2], dir);
    assert.equal(res2.code, 0, res2.stderr || res2.stdout);
    const lateEvent = res2.stdout.trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.t === "still");
    assert.equal(lateEvent.at, 1.9, "clamped to (totalFrames-1)/fps");
    const job3 = join(dir, "job3.json");
    writeFileSync(job3, JSON.stringify({
      mode: "still", scene, film: scene.film, projectDir: proj, runDir: outDir,
      viewport: { width: 320, height: 240 }, locale: "en-US", stills: [{ t: 0.5 }],
    }), "utf8");
    const res3 = await runNode(FILM_RUNNER, ["--job", job3], dir);
    assert.notEqual(res3.code, 0);
    assert.ok(res3.stdout.includes("still entry missing file"), res3.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI still renders stills, sheet and manifest for a film project", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-film-cli-still-"));
  try {
    const proj = join(root, "proj");
    const outDir = join(root, "out");
    mkdirSync(join(proj, "film"), { recursive: true });
    writeFileSync(join(proj, "film", "index.html"), FILM_HTML, "utf8");
    writeFileSync(join(proj, "scene.json"), JSON.stringify(baseFilmScene(), null, 2), "utf8");
    const res = await runCli(["still", proj, "--at", "0.3,1.5", "--out", outDir, "--json"]);
    assert.equal(res.code, 0, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.width, 320);
    assert.equal(out.height, 240);
    assert.equal(out.stills.length, 2);
    assert.equal(out.stills[0].at, 0.3);
    assert.equal(out.stills[1].at, 1.5);
    assert.ok(existsSync(join(outDir, "still-01.png")) && existsSync(join(outDir, "still-02.png")));
    assert.equal(out.sheet, join(outDir, "sheet.jpg"));
    assert.ok(existsSync(join(outDir, "sheet.jpg")));
    assert.ok(existsSync(join(outDir, "stills.json")));
    assert.ok(!existsSync(join(outDir, "still-job.json")), "job file cleaned up after success");
    const early = decodeFrameColor(join(outDir, "still-01.png"), 0);
    const late = decodeFrameColor(join(outDir, "still-02.png"), 0);
    assert.ok(early[0] > 180 && early[2] < 60, `still-01 should be red, got ${early}`);
    assert.ok(late[2] > 180 && late[0] < 60, `still-02 should be blue, got ${late}`);

    // default times (--count 3), size override and --no-sheet
    const out2 = join(root, "out2");
    const res2 = await runCli(["still", proj, "--count", "3", "--size", "160x120", "--no-sheet", "--out", out2, "--json"]);
    assert.equal(res2.code, 0, res2.stderr || res2.stdout);
    const out2Json = JSON.parse(res2.stdout);
    assert.equal(out2Json.stills.length, 3);
    assert.equal(out2Json.width, 160);
    assert.equal(out2Json.height, 120);
    assert.equal(out2Json.sheet, null);
    assert.ok(existsSync(join(out2, "still-03.png")));
    assert.ok(!existsSync(join(out2, "sheet.jpg")));

    // non-film scenes are rejected with a clear message
    const browserProj = join(root, "browser");
    mkdirSync(browserProj, { recursive: true });
    writeFileSync(join(browserProj, "scene.json"), JSON.stringify({ name: "b", target: { url: "https://example.com/" }, steps: [] }), "utf8");
    const bad = await runCli(["still", browserProj]);
    assert.notEqual(bad.code, 0);
    assert.ok(bad.stderr.includes("only surface=film"), bad.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("film-runner defaults: viewport 1280x720, fps 30, no cues → silent frames", { skip: hasFfmpeg ? false : hasFfmpeg, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-film-defaults-"));
  try {
    const proj = join(dir, "proj");
    const runDir = join(dir, "run");
    mkdirSync(join(proj, "film"), { recursive: true });
    mkdirSync(join(runDir, "shots"), { recursive: true });
    writeFileSync(join(proj, "film", "index.html"), `<!doctype html><canvas id="c"></canvas><script>
const m = window.__FILM_META; const c = document.getElementById("c"); c.width = m.width; c.height = m.height;
const g = c.getContext("2d");
window.__seek = (t, i) => { g.fillStyle = "#ffffff"; g.fillRect(0, 0, m.width, m.height); };
</script>`, "utf8");
    const scene = baseFilmScene();
    scene.film = { src: "film/index.html", durationMs: 200 }; // no fps / no viewport / no cues
    const jobFile = join(dir, "job.json");
    writeFileSync(jobFile, JSON.stringify({
      mode: "record", record: true, scene, film: scene.film,
      projectDir: proj, runDir, shotsDir: join(runDir, "shots"), videoDir: join(runDir, ".video"),
      viewport: null, locale: "en-US", narrations: [],
    }), "utf8");
    const res = await runNode(FILM_RUNNER, ["--job", jobFile], dir);
    assert.equal(res.code, 0, res.stderr || res.stdout);
    const events = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(!events.some((e) => e.t === "step-end"));
    const probe = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate,nb_frames", "-of", "csv=p=0", join(runDir, "raw.mp4")]).toString().trim();
    assert.match(probe, /^1280,720,30\/1,6$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI record + compose for a film scene with narration cues (mock TTS)", { skip: hasFfmpeg ? false : hasFfmpeg, timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-film-e2e-"));
  let ttsServer = null;
  try {
    const proj = join(root, "proj");
    mkdirSync(join(proj, "film"), { recursive: true });
    mkdirSync(join(proj, "assets"), { recursive: true });
    writeFileSync(join(proj, "film", "index.html"), FILM_HTML, "utf8");
    execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:duration=3", "-c:a", "libmp3lame", "-b:a", "128k", join(proj, "assets", "bgm.mp3")], { stdio: "ignore" });
    // Mock OpenAI-compatible speech endpoint returning a 1 s MP3 (content is irrelevant to film rendering)
    const mp3 = join(root, "voice.mp3");
    execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=330:duration=1", "-c:a", "libmp3lame", "-b:a", "64k", mp3], { stdio: "ignore" });
    const mp3Bytes = readFileSync(mp3);
    const requests = [];
    ttsServer = createServer((req, res) => {
      if (req.method === "POST" && /\/audio\/speech/.test(req.url || "")) {
        let body = "";
        req.on("data", (d) => { body += d; });
        req.on("end", () => {
          requests.push(JSON.parse(body || "{}"));
          res.writeHead(200, { "content-type": "audio/mpeg" });
          res.end(mp3Bytes);
        });
        return;
      }
      res.writeHead(404); res.end("nope");
    });
    await new Promise((r) => ttsServer.listen(0, "127.0.0.1", r));
    const ttsPort = ttsServer.address().port;
    const scene = {
      ...baseFilmScene(),
      tts: { engine: "openai", baseUrl: `http://127.0.0.1:${ttsPort}/v1`, voice: "alloy", apiKeyEnv: "NO_SUCH_KEY_ENV" },
      film: {
        src: "film/index.html", durationMs: 2000, fps: 10,
        cues: [{ at: 200, text: "Hello film", voice: "alloy" }, { at: 1200, text: "Second cue", ms: 700 }],
      },
      output: {
        preset: "ultrafast", crf: 24, formats: ["9:16"],
        transition: { type: "fade-through-black", durationMs: 300 },
        metadata: { title: "Film E2E title", artist: "video-studio" },
        audio: {
          loudnorm: true, music: "assets/bgm.mp3", musicVolume: 0.2, duck: true,
          musicCredit: "BGM — Test Artist (CC BY 4.0)", musicTerms: "https://example.com/terms",
        },
      },
    };
    writeFileSync(join(proj, "scene.json"), JSON.stringify(scene, null, 2), "utf8");
    const env = { AITI_VS_DATA_ROOT: join(root, "data") };
    const rec = await runCli(["record", proj, "--json"], env);
    assert.equal(rec.code, 0, rec.stderr || rec.stdout);
    const runsDir = join(proj, "runs");
    const runId = readdirSync(runsDir).sort().pop();
    if (!runId) throw new Error("no run dir created");
    const runDir = join(runsDir, runId);
    assert.equal(requests.length, 2, "TTS synthesized once per cue");
    assert.equal(requests[0].input, "Hello film");
    assert.equal(requests[1].input, "Second cue");
    assert.ok(existsSync(join(runDir, "final.mp4")));
    const verify = JSON.parse(readFileSync(join(runDir, "verify.json"), "utf8"));
    assert.deepEqual(verify.errors, []);
    assert.equal(verify.frames, 20);
    assert.equal(verify.fps, 10);
    const timeline = JSON.parse(readFileSync(join(runDir, "timeline.json"), "utf8"));
    assert.equal(timeline.steps.length, 2);
    assert.equal(timeline.steps[0].narration, "Hello film");
    assert.equal(timeline.steps[0].narrationAudio, "narration-00.mp3");
    assert.equal(timeline.steps[0].tStart, 200);
    assert.equal(timeline.steps[1].narration, "Second cue");
    assert.equal(timeline.steps[1].narrationAudio, "narration-01.mp3");
    const srt = readFileSync(join(runDir, "final.srt"), "utf8");
    assert.ok(srt.includes("Hello film"));
    assert.ok(srt.includes("Second cue"));
    assert.ok(srt.includes("00:00:00,200 -->"), `first cue should start at 200 ms: ${srt.slice(0, 80)}`);
    assert.ok(existsSync(join(runDir, "chapters.txt")));
    assert.ok(readFileSync(join(runDir, "chapters.txt"), "utf8").includes("Hello film"));
    assert.ok(existsSync(join(runDir, "final-9x16.mp4")), "film scene supports output.formats");
    assert.ok(verify.audio.integrated_lufs > -17.2 && verify.audio.integrated_lufs < -14.8, `loudnorm should reach ~-16 LUFS, got ${verify.audio.integrated_lufs}`);
    assert.ok(verify.audio.true_peak_dbtp === null || verify.audio.true_peak_dbtp <= -1.0, `true peak ${verify.audio.true_peak_dbtp}`);
    const report = readFileSync(join(runDir, "report.md"), "utf8");
    assert.ok(report.includes("## Export verification"));
    assert.ok(report.includes("## Pace review"));
    assert.ok(report.includes("## Credits"));
    assert.ok(report.includes("- music: BGM — Test Artist (CC BY 4.0)"));
    assert.ok(report.includes("- terms: https://example.com/terms"));
    assert.ok(report.includes("- metadata title: Film E2E title"));
    assert.ok(!/subtitle track .* without a verified translation/.test(report), "film cues are single-language: no stray translation-track warning");
    assert.deepEqual(verify.errors, []);

    // embedded soft subtitle track carries the active language; MP4 metadata atom lands
    const streams = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", join(runDir, "final.mp4")]).toString());
    const subs = streams.streams.filter((s) => s.codec_type === "subtitle");
    assert.equal(subs.length, 1);
    assert.equal(subs[0].codec_name, "mov_text");
    assert.equal(subs[0].tags?.language, "eng");
    assert.equal(streams.format.tags?.title, "Film E2E title");

    // freshly composed film satisfies the --web master spec (CLI verify --web exits 0)
    const web = await runCli(["verify", join(runDir, "final.mp4"), "--web", "--out", join(root, "webcheck"), "--json"], env);
    assert.equal(web.code, 0, web.stderr || web.stdout);
    assert.deepEqual(JSON.parse(web.stdout).errors, []);

    // check mode: loads the film page and verifies the seek function without rendering
    const chk = await runCli(["check", proj, "--json"], env);
    assert.equal(chk.code, 0, chk.stderr || chk.stdout);
    // re-compose without re-rendering the film frames
    const cmp = await runCli(["compose", proj, "--run", runId, "--json"], env);
    assert.equal(cmp.code, 0, cmp.stderr || cmp.stdout);
    assert.ok(existsSync(join(runDir, "final.mp4")));
  } finally {
    if (ttsServer) { try { ttsServer.close(); } catch { /* ignore */ } }
    rmSync(root, { recursive: true, force: true });
  }
});
