import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildMediaProgram, prepareMediaAssets, prepareDynamicMediaAsset, readMediaAssets, parseSubtitleFile, burnableOverlay } from "../server/media.ts";
import { defaultScene, validateScene } from "../server/scene.ts";

function pngFile(file) {
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", file], { stdio: "ignore" });
  return file;
}
function project() {
  const root = mkdtempSync(join(tmpdir(), "video-media-test-"));
  mkdirSync(join(root, "assets"), { recursive: true });
  return root;
}
function mediaScene(src = "assets/intro.png") {
  const scene = defaultScene("media");
  scene.target.viewport = { width: 320, height: 240, deviceScaleFactor: 1 };
  scene.steps = [
    { action: "media", kind: "image", src, durationMs: 500, fit: "contain", subtitle: { text: "IMG" } },
  ];
  return scene;
}

test("media action validates image source/duration/fit/subtitle", () => {
  assert.deepEqual(validateScene(mediaScene()).errors, []);
  const bad = mediaScene();
  bad.steps[0] = { action: "media", kind: "image", src: "../x.png", durationMs: 10 };
  assert.ok(validateScene(bad).errors.some((e) => e.includes("src") || e.includes("durationMs")));
  const video = mediaScene();
  video.steps[0] = { action: "media", kind: "video", src: "assets/a.mp4", durationMs: 1000 };
  assert.deepEqual(validateScene(video).errors, []);
});

test("local image assets are hashed and written to manifest without copying", async () => {
  const root = project();
  try {
    const img = pngFile(join(root, "assets", "intro.png"));
    const run = join(root, "run"); mkdirSync(run);
    const assets = await prepareMediaAssets(mediaScene(), root, run);
    assert.equal(assets.length, 1);
    assert.equal(assets[0].file, join(root, "assets", "intro.png"));
    assert.equal(assets[0].remote, false);
    assert.ok(assets[0].hash);
    assert.deepEqual(readMediaAssets(run).map((a) => a.source), ["assets/intro.png"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("remote images are cached as originals and path traversal is rejected", async () => {
  const root = project();
  const remotePng = pngFile(join(root, "assets", "remote.png"));
  const remoteBytes = readFileSync(remotePng);
  const srv = createServer((_req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(remoteBytes); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  process.env.AITI_MEDIA_ALLOW_LOCAL = "1";
  try {
    const port = srv.address().port;
    const run = join(root, "run"); mkdirSync(run);
    const assets = await prepareMediaAssets(mediaScene(`http://127.0.0.1:${port}/intro.png`), root, run);
    assert.equal(assets[0].remote, true);
    assert.ok(existsSync(assets[0].file));
    assert.ok(assets[0].file.includes("/assets/media/remote/"));
  } finally {
    delete process.env.AITI_MEDIA_ALLOW_LOCAL;
    await new Promise((r) => srv.close(r));
    rmSync(root, { recursive: true, force: true });
  }
});

test("media program splices an image into raw video while preserving duration", async () => {
  const root = project();
  try {
    pngFile(join(root, "assets", "intro.png"));
    const run = join(root, "run"); mkdirSync(run);
    const raw = join(run, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const scene = mediaScene();
    const assets = await prepareMediaAssets(scene, root, run);
    const out = await buildMediaProgram({
      ffmpegBin: "ffmpeg", projectDir: root, runDir: run, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 0, action: "media", tStart: 200, tEnd: 700 }] },
      scene, assets, fps: 30, width: 320, height: 240,
    });
    assert.ok(out?.file === "program.mp4");
    assert.ok(existsSync(join(run, "program.mp4")));
    const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(run, "program.mp4")], { encoding: "utf8" }).trim());
    assert.ok(Math.abs(duration - 1) < 0.15, `program duration ${duration}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("media program splices a runtime dynamic row by mediaIndex/mediaConfig", async () => {
  const root = project();
  try {
    pngFile(join(root, "assets", "dyn.png"));
    const run = join(root, "run"); mkdirSync(run);
    const raw = join(run, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const scene = defaultScene();
    scene.steps = [];
    const assets = [await prepareDynamicMediaAsset(root, run, { action: "media", kind: "image", src: "assets/dyn.png", durationMs: 500 }, 100000)];
    const out = await buildMediaProgram({
      ffmpegBin: "ffmpeg", projectDir: root, runDir: run, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 1, action: "media", mediaIndex: 100000, mediaConfig: { kind: "image", fit: "contain" }, tStart: 200, tEnd: 700 }] },
      scene, assets, fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.file, "program.mp4");
    assert.ok(existsSync(join(run, "program.mp4")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("audio media validates and prepares a local source", async () => {
  const root = project();
  try {
    const audio = join(root, "assets", "tone.mp3");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3", "-q:a", "9", audio], { stdio: "ignore" });
    const run = join(root, "run"); mkdirSync(run);
    const scene = mediaScene("assets/tone.mp3");
    scene.steps[0] = { action: "media", kind: "audio", src: "assets/tone.mp3", durationMs: 300, audioVolume: 0.5 };
    assert.deepEqual(validateScene(scene).errors, []);
    const assets = await prepareMediaAssets(scene, root, run);
    assert.equal(assets[0].kind, "audio");
    assert.equal(assets[0].file, audio);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("audio media rejects image extensions", () => {
  const scene = mediaScene("assets/tone.png");
  scene.steps[0] = { action: "media", kind: "audio", src: "assets/tone.png", durationMs: 300 };
  assert.ok(validateScene(scene).errors.some((e) => e.includes("audio extension")));
});


test("video media accepts duration/trim/audioVolume and caches source audio", async () => {
  const root = project();
  try {
    const video = join(root, "assets", "clip.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=30", "-f", "lavfi", "-i", "sine=frequency=660:duration=0.4", "-t", "0.4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video], { stdio: "ignore" });
    const run = join(root, "run"); mkdirSync(run);
    const scene = mediaScene("assets/clip.mp4");
    scene.steps[0] = { action: "media", kind: "video", src: "assets/clip.mp4", durationMs: 500, trimStartMs: 100, audioVolume: 0.5 };
    assert.deepEqual(validateScene(scene).errors, []);
    const assets = await prepareMediaAssets(scene, root, run);
    assert.equal(assets[0].kind, "video");
    assert.ok(assets[0].audioFile && existsSync(assets[0].audioFile));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("media subtitle SRT/VTT parsing and loop/source validation", () => {
  const srt = "1\n00:00:01,000 --> 00:00:02,500\nHello\n\n2\n00:00:03.000 --> 00:00:04.000\nWorld\n";
  const cues = parseSubtitleFile(srt, "srt", 500);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].startMs, 1500);
  assert.equal(cues[0].endMs, 3000);
  assert.equal(cues[1].text, "World");
  const vtt = "WEBVTT\n\n00:00:02.000 --> 00:00:03.000\nVTT text\n";
  assert.equal(parseSubtitleFile(vtt, "vtt")[0].startMs, 2000);
  const scene = mediaScene("assets/intro.png");
  scene.steps[0].loop = true;
  scene.steps[0].subtitle = { src: "assets/intro.srt", offsetMs: 100 };
  assert.deepEqual(validateScene(scene).errors, []);
  scene.steps[0].subtitle.src = "../subtitle.srt";
  assert.ok(validateScene(scene).errors.some((e) => e.includes("subtitle.src")));
});

test("dynamic media prefetch appends a high-index asset to the run manifest", async () => {
  const dir = project();
  const img = pngFile(join(dir, "assets", "dyn.png"));
  const run = join(dir, "run");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "media-assets.json"), JSON.stringify({ version: 1, assets: [] }));
  const asset = await prepareDynamicMediaAsset(dir, run, { action: "media", kind: "image", src: "assets/dyn.png", durationMs: 1000 }, 100000);
  assert.equal(asset.index, 100000);
  assert.equal(asset.kind, "image");
  assert.equal(readMediaAssets(run).length, 1);
  assert.equal(readMediaAssets(run)[0].file, img);
});

test("static prepass preserves runtime dynamic assets in the manifest", async () => {
  const dir = project();
  pngFile(join(dir, "assets", "dyn.png"));
  const run = join(dir, "run");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "media-assets.json"), JSON.stringify({ version: 1, assets: [] }));
  await prepareDynamicMediaAsset(dir, run, { action: "media", kind: "image", src: "assets/dyn.png", durationMs: 500 }, 100000);
  const scene = defaultScene();
  scene.steps = [];
  const all = await prepareMediaAssets(scene, dir, run);
  assert.equal(all.length, 1);
  assert.equal(all[0].index, 100000);
  assert.equal(readMediaAssets(run).length, 1);
});

test("audio media poster becomes a still segment", async () => {
  const root = project();
  try {
    const audio = join(root, "assets", "tone.wav");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "-c:a", "pcm_s16le", audio], { stdio: "ignore" });
    pngFile(join(root, "assets", "poster.png"));
    const run = join(root, "run"); mkdirSync(run);
    const scene = mediaScene("assets/tone.wav");
    scene.steps[0] = { action: "media", kind: "audio", src: "assets/tone.wav", durationMs: 600, poster: "assets/poster.png" };
    assert.deepEqual(validateScene(scene).errors, []);
    const assets = await prepareMediaAssets(scene, root, run);
    assert.ok(assets[0].posterFile && existsSync(assets[0].posterFile));
    const raw = join(run, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const out = await buildMediaProgram({
      ffmpegBin: "ffmpeg", projectDir: root, runDir: run, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 0, action: "media", tStart: 100, tEnd: 700 }] },
      scene, assets, fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.file, "program.mp4");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("poster only applies to audio and rejects traversal", () => {
  const scene = mediaScene("assets/intro.png");
  scene.steps[0].poster = "assets/poster.png";
  assert.ok(validateScene(scene).errors.some((e) => e.includes("poster: only media kind audio")));
  scene.steps[0] = { action: "media", kind: "audio", src: "assets/tone.mp3", durationMs: 300, poster: "../poster.png" };
  assert.ok(validateScene(scene).errors.some((e) => e.includes("poster")));
});

test("browser-captured media rows are not spliced by the prepass", async () => {
  const root = project();
  try {
    pngFile(join(root, "assets", "intro.png"));
    const run = join(root, "run"); mkdirSync(run);
    const raw = join(run, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const scene = mediaScene();
    const assets = await prepareMediaAssets(scene, root, run);
    const out = await buildMediaProgram({
      ffmpegBin: "ffmpeg", projectDir: root, runDir: run, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 0, action: "media", mediaCaptured: true, tStart: 200, tEnd: 700 }] },
      scene, assets, fps: 30, width: 320, height: 240,
    });
    assert.equal(out, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("media capture flag is boolean and media-only", () => {
  const scene = mediaScene();
  scene.steps[0].capture = true;
  assert.deepEqual(validateScene(scene).errors, []);
  scene.steps[0].capture = "yes";
  assert.ok(validateScene(scene).errors.some((e) => e.includes("capture: boolean")));
});

test("text media overlay is burned into the segment", async () => {
  const root = project();
  try {
    pngFile(join(root, "assets", "intro.png"));
    const run = join(root, "run"); mkdirSync(run);
    const raw = join(run, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const scene = mediaScene();
    scene.steps[0].overlay = { type: "lower-third", text: "SEGMENT OVERLAY" };
    const assets = await prepareMediaAssets(scene, root, run);
    const out = await buildMediaProgram({
      ffmpegBin: "ffmpeg", projectDir: root, runDir: run, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 0, action: "media", tStart: 100, tEnd: 700 }] },
      scene, assets, fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.file, "program.mp4");
    assert.equal(readFileSync(join(run, "overlay-0.txt"), "utf8"), "SEGMENT OVERLAY");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("burnable overlay classification leaves SVG/HTML overlays for capture", () => {
  assert.ok(burnableOverlay({ type: "lower-third", text: "text" }));
  assert.ok(burnableOverlay({ type: "arrow", label: "arrow", direction: "down" }));
  assert.equal(burnableOverlay({ type: "block", block: "x-post" }), null);
});

test("local image-card overlay is composited into the segment", async () => {
  const root = project();
  try {
    pngFile(join(root, "assets", "intro.png"));
    pngFile(join(root, "assets", "card.png"));
    const run = join(root, "run"); mkdirSync(run);
    const raw = join(run, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const scene = mediaScene();
    scene.steps[0].overlay = { type: "image-card", src: "assets/card.png", title: "Card" };
    const assets = await prepareMediaAssets(scene, root, run);
    const out = await buildMediaProgram({
      ffmpegBin: "ffmpeg", projectDir: root, runDir: run, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 0, action: "media", tStart: 100, tEnd: 700 }] },
      scene, assets, fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.file, "program.mp4");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("arrow media overlay is burned as a glyph + label", async () => {
  const root = project();
  try {
    pngFile(join(root, "assets", "intro.png"));
    const run = join(root, "run"); mkdirSync(run);
    const raw = join(run, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const scene = mediaScene();
    scene.steps[0].overlay = { type: "arrow", direction: "down", label: "ARROW", color: "#ff0000" };
    const assets = await prepareMediaAssets(scene, root, run);
    const out = await buildMediaProgram({
      ffmpegBin: "ffmpeg", projectDir: root, runDir: run, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 0, action: "media", tStart: 100, tEnd: 700 }] },
      scene, assets, fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.file, "program.mp4");
    assert.match(readFileSync(join(run, "overlay-0.txt"), "utf8"), /ARROW/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("timeline overlay snapshot is composited over the media segment", async () => {
  const root = project();
  try {
    pngFile(join(root, "assets", "intro.png"));
    const run = join(root, "run"); mkdirSync(join(run, "shots"), { recursive: true });
    const raw = join(run, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const overlay = join(run, "shots", "overlay-00.png");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=green:s=40x30", "-frames:v", "1", overlay], { stdio: "ignore" });
    const scene = mediaScene();
    const assets = await prepareMediaAssets(scene, root, run);
    const out = await buildMediaProgram({
      ffmpegBin: "ffmpeg", projectDir: root, runDir: run, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 0, action: "media", tStart: 100, tEnd: 700, mediaOverlay: { file: "overlay-00.png", x: 20, y: 30 } }] },
      scene, assets, fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.file, "program.mp4");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function pixelAt(file, x, y, atSec = 0.2) {
  return execFileSync("ffmpeg", ["-v", "error", "-ss", String(atSec), "-i", file, "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-"], { maxBuffer: 16 });
}

test("animated transparent overlay is composited over the media segment", async () => {
  const root = project();
  try {
    const blue = join(root, "assets", "blue.png");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240", "-frames:v", "1", blue], { stdio: "ignore" });
    const run = join(root, "run"); mkdirSync(join(run, "shots"), { recursive: true });
    const raw = join(run, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const ov = join(run, "shots", "overlay.webm");
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black@0.0:s=40x30:r=10:d=0.6",
      "-vf", "drawbox=x=5:y=5:w=20:h=20:color=red@1:t=fill,format=yuva420p",
      "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "32", "-an", ov,
    ], { stdio: "ignore" });
    const scene = mediaScene("assets/blue.png");
    const assets = await prepareMediaAssets(scene, root, run);
    const out = await buildMediaProgram({
      ffmpegBin: "ffmpeg", projectDir: root, runDir: run, videoFile: "raw.mp4", videoDurationMs: 1000,
      timeline: { leadMs: 0, steps: [{ index: 0, action: "media", tStart: 100, tEnd: 700, mediaOverlay: { file: "overlay.webm", x: 20, y: 30, width: 40, height: 30, animated: true } }] },
      scene, assets, fps: 30, width: 320, height: 240,
    });
    assert.equal(out?.file, "program.mp4");
    const program = join(run, "program.mp4");
    const inside = pixelAt(program, 25, 35);
    const outside = pixelAt(program, 5, 5);
    assert.ok(inside[0] > 180 && inside[1] < 90, `overlay pixel should be red, got ${[...inside].join(",")}`);
    assert.ok(outside[2] > 150 && outside[0] < 90, `background pixel should stay blue, got ${[...outside].join(",")}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("overlay snapshot/animation timing fields validate", () => {
  const good = mediaScene();
  good.steps[0].overlay = { type: "block", block: "x-post", animate: true, animationMs: 500, animationFps: 8, snapshotDelayMs: 120 };
  assert.deepEqual(validateScene(good).errors, []);
  const bad = mediaScene();
  bad.steps[0].overlay = { type: "block", block: "x-post", animate: "yes", animationMs: 10, animationFps: 99, snapshotDelayMs: 9000 };
  const errors = validateScene(bad).errors.join("; ");
  assert.match(errors, /animate: boolean/);
  assert.match(errors, /animationMs: 100\.\.5000/);
  assert.match(errors, /animationFps: 2\.\.20/);
  assert.match(errors, /snapshotDelayMs: 0\.\.5000/);
});
