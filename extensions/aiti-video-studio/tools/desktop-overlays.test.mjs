import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDesktopOverlayProgram } from "../server/desktop-overlays.ts";

const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function pixelAt(file, x, y, atSec) {
  return execFileSync("ffmpeg", ["-v", "error", "-ss", String(atSec), "-i", file, "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-"], { maxBuffer: 16 });
}

test("desktop text overlays are burned with animation and preserve duration", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-desktop-overlay-"));
  try {
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x101010:s=640x360:r=30", "-t", "2", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const out = await buildDesktopOverlayProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 2000,
      width: 640, height: 360, fps: 30,
      timeline: { leadMs: 0, steps: [{ index: 0, tStart: 200, tEnd: 1400, action: "os-wait" }] },
      sceneSteps: [{ action: "os-wait", overlay: { type: "lower-third", text: "DESKTOP OVERLAY", animate: true, animationMs: 300 } }],
      onLog: () => {},
    });
    assert.ok(out);
    assert.equal(out.count, 1);
    assert.equal(out.durationMs, 2000);
    const program = join(root, "desktop-overlay.mp4");
    const before = pixelAt(program, 80, 300, 0.1);
    const during = pixelAt(program, 80, 300, 0.8);
    assert.ok(before[0] + before[1] + before[2] < 100, `before should be dark, got ${[...before]}`);
    assert.ok(during[0] + during[1] + during[2] > 150, `overlay should light pixels, got ${[...during]}`);
    const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", program], { encoding: "utf8" }).trim());
    assert.ok(Math.abs(dur - 2) < 0.2, `duration should stay ~2s, got ${dur}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("desktop image-card overlays local assets", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-desktop-image-"));
  try {
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x101010:s=640x360:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const img = join(root, "card.png");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=120x80", "-frames:v", "1", img], { stdio: "ignore" });
    const out = await buildDesktopOverlayProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      width: 640, height: 360, fps: 30, projectDir: root,
      timeline: { leadMs: 0, steps: [{ index: 0, tStart: 0, tEnd: 900, action: "os-wait" }] },
      sceneSteps: [{ action: "os-wait", overlay: { type: "image-card", src: "card.png" } }],
      onLog: () => {},
    });
    assert.ok(out);
    const px = pixelAt(join(root, "desktop-overlay.mp4"), 580, 260, 0.4);
    assert.ok(px[0] > 150 && px[1] < 90, `image card should be red, got ${[...px]}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("desktop arrow overlays and animated image-card are supported", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-desktop-arrow-"));
  try {
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x101010:s=640x360:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const img = join(root, "card.png");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=120x80", "-frames:v", "1", img], { stdio: "ignore" });
    const out = await buildDesktopOverlayProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      width: 640, height: 360, fps: 30, projectDir: root,
      timeline: { leadMs: 0, steps: [
        { index: 0, tStart: 0, tEnd: 900, action: "os-wait" },
        { index: 1, tStart: 0, tEnd: 900, action: "os-wait" },
      ] },
      sceneSteps: [
        { action: "os-wait", overlay: { type: "image-card", src: "card.png", animate: true, animationMs: 200 } },
        { action: "os-wait", overlay: { type: "arrow", direction: "right", label: "NEXT", animate: true } },
      ],
      onLog: () => {},
    });
    assert.ok(out);
    assert.equal(out.count, 2);
    const px = pixelAt(join(root, "desktop-overlay.mp4"), 320, 260, 0.5);
    assert.ok(px[0] + px[1] + px[2] > 100, `arrow should be visible, got ${[...px]}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("desktop image-card fetches remote images into the run dir", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-desktop-remote-"));
  const http = await import("node:http");
  let server;
  try {
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x101010:s=640x360:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const img = join(root, "card.png");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=120x80", "-frames:v", "1", img], { stdio: "ignore" });
    const bytes = (await import("node:fs")).readFileSync(img);
    server = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(bytes); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const out = await buildDesktopOverlayProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      width: 640, height: 360, fps: 30, projectDir: root,
      timeline: { leadMs: 0, steps: [{ index: 0, tStart: 0, tEnd: 900, action: "os-wait" }] },
      sceneSteps: [{ action: "os-wait", overlay: { type: "image-card", src: `http://127.0.0.1:${port}/card.png` } }],
      onLog: () => {},
    });
    assert.ok(out);
    const px = pixelAt(join(root, "desktop-overlay.mp4"), 580, 260, 0.4);
    assert.ok(px[0] > 150 && px[1] < 90, `remote image card should be red, got ${[...px]}`);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop block overlays render through the browser template", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-desktop-block-"));
  try {
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x101010:s=640x360:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const out = await buildDesktopOverlayProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      width: 640, height: 360, fps: 30, projectDir: root,
      timeline: { leadMs: 0, steps: [{ index: 0, tStart: 0, tEnd: 900, action: "os-wait" }] },
      sceneSteps: [{ action: "os-wait", overlay: { type: "block", block: "flowchart", props: { title: "PIPE", steps: ["A", "B"] } } }],
      onLog: () => {},
    });
    assert.ok(out);
    assert.ok(out.supported.includes("block"));
    const px = pixelAt(join(root, "desktop-overlay.mp4"), 320, 260, 0.5);
    assert.ok(px[0] + px[1] + px[2] > 30, `block frame should be visible, got ${[...px]}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("desktop animated custom block renders frame-by-frame", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-desktop-anim-"));
  try {
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x101010:s=640x360:r=30", "-t", "1.5", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const html = '<style>@keyframes fadein{from{opacity:0}to{opacity:1}}#box{width:170px;height:70px;background:#dc2626;animation:fadein 800ms linear both}</style><div id="box"></div>';
    const out = await buildDesktopOverlayProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1500,
      width: 640, height: 360, fps: 30, projectDir: root,
      timeline: { leadMs: 0, steps: [{ index: 0, tStart: 200, tEnd: 1300, action: "os-wait" }] },
      sceneSteps: [{ action: "os-wait", overlay: { type: "block", block: "custom", html, animate: true, animationMs: 800, animationFps: 10 } }],
      onLog: () => {},
    });
    assert.ok(out);
    assert.ok(out.supported.includes("block"));
    const program = join(root, "desktop-overlay.mp4");
    const before = pixelAt(program, 320, 260, 0.35);
    const after = pixelAt(program, 320, 260, 0.95);
    assert.ok(before[0] + before[1] + before[2] < 150, `early animation should be mostly dark, got ${[...before]}`);
    assert.ok(after[0] > 120 && after[1] < 100, `late animation should be red, got ${[...after]}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("desktop custom block HTML renders transparently", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-desktop-custom-"));
  try {
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x101010:s=640x360:r=30", "-t", "1", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const out = await buildDesktopOverlayProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 1000,
      width: 640, height: 360, fps: 30, projectDir: root,
      timeline: { leadMs: 0, steps: [{ index: 0, tStart: 0, tEnd: 900, action: "os-wait" }] },
      sceneSteps: [{ action: "os-wait", overlay: { type: "block", block: "custom", html: '<div style="width:160px;height:70px;background:#dc2626;color:#fff">CUSTOM</div>' } }],
      onLog: () => {},
    });
    assert.ok(out);
    const px = pixelAt(join(root, "desktop-overlay.mp4"), 320, 260, 0.5);
    assert.ok(px[0] > 120 && px[1] < 100, `custom block should be red, got ${[...px]}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("desktop annotation burns numbered marks and skips DOM-only anchors", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-desktop-annotate-"));
  try {
    const raw = join(root, "raw.mp4");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x101010:s=640x360:r=30", "-t", "2", "-pix_fmt", "yuv420p", raw], { stdio: "ignore" });
    const logs = [];
    const out = await buildDesktopOverlayProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "raw.mp4", videoDurationMs: 2000,
      width: 640, height: 360, fps: 30,
      timeline: { leadMs: 0, steps: [{ index: 0, tStart: 200, tEnd: 1400, action: "os-wait" }] },
      sceneSteps: [{
        action: "os-wait",
        annotate: {
          marks: [
            { selector: "#ignored-on-desktop" },
            { rect: { x: 100, y: 100, width: 200, height: 100 }, label: "Target", level: "fail" },
          ],
          legend: { title: "Legend" },
        },
      }],
      onLog: (msg) => logs.push(msg),
    });
    assert.ok(out);
    assert.equal(out.count, 1);
    assert.ok(out.supported.includes("annotation"));
    assert.ok(logs.some((l) => /selector needs a DOM/.test(l)), logs.join("\n"));
    const program = join(root, "desktop-overlay.mp4");
    const before = pixelAt(program, 100, 100, 0.1);
    const during = pixelAt(program, 100, 100, 0.8);
    assert.ok(before[0] + before[1] + before[2] < 100, `before should be dark, got ${[...before]}`);
    assert.ok(during[0] > 120 && during[1] < 110, `badge should be red, got ${[...during]}`);
    const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", program], { encoding: "utf8" }).trim());
    assert.ok(Math.abs(dur - 2) < 0.2, `duration should stay ~2s, got ${dur}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("desktop burn-in skips steps already rendered by the annotation widget", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-desktop-ann-widget-"));
  try {
    writeFileSync(join(root, "annotate-widget.json"), JSON.stringify({ steps: [0] }));
    const out = await buildDesktopOverlayProgram({
      ffmpegBin: "ffmpeg", runDir: root, videoFile: "missing.mp4", videoDurationMs: 1000,
      width: 640, height: 360, fps: 30,
      timeline: { leadMs: 0, steps: [{ index: 0, tStart: 0, tEnd: 900, action: "os-wait" }] },
      sceneSteps: [{ action: "os-wait", annotate: { marks: [{ rect: { x: 10, y: 10, width: 100, height: 50 }, label: "A" }] } }],
      onLog: () => {},
    });
    assert.equal(out, null, "no burn-in cues when the widget already rendered the step");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
