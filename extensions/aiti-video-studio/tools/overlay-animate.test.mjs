import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareMediaAssets } from "../server/media.ts";
import { defaultScene } from "../server/scene.ts";

const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

test("complex overlay animation is captured to a transparent WebM", { skip: !hasFfmpeg ? "needs ffmpeg" : false, timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-overlay-anim-"));
  try {
    mkdirSync(join(root, "assets"), { recursive: true });
    const backdrop = join(root, "assets", "backdrop.png");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x0b1020:s=320x240", "-frames:v", "1", backdrop], { stdio: "ignore" });
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const scene = defaultScene("overlay animation");
    scene.target = { url: "data:text/html,<html><body style='margin:0;background:%230b1020'>animation probe</body></html>", viewport: { width: 320, height: 240, deviceScaleFactor: 1 }, headless: true };
    scene.capture = { mode: "jpeg-stitch", fps: 10, quality: 70 };
    scene.pacing = { preStepMs: 0, settleMs: 0, minStepMs: 0, postStepMs: 0 };
    scene.steps = [{
      action: "media", kind: "image", src: "assets/backdrop.png", durationMs: 1000, fit: "contain",
      overlay: {
        type: "block", block: "flowchart", placement: "center",
        animate: true, animationMs: 400, animationFps: 10,
        props: { title: "ANIM", steps: ["A", "B", "C"] },
      },
    }];
    const media = await prepareMediaAssets(scene, root, runDir);
    assert.equal(media.length, 1);
    const jobFile = join(root, "job.json");
    writeFileSync(jobFile, JSON.stringify({
      mode: "record", record: true, scene, vars: {}, target: { url: scene.target.url },
      locale: null, isMobile: false, hasTouch: false, viewport: scene.target.viewport,
      headless: true, display: "host", storageStateAbs: null, projectDir: root,
      runDir, shotsDir: join(runDir, "shots"), videoDir: join(runDir, ".video"),
      narrations: [], until: null,
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "runner.mjs");
    const r = spawnSync(process.execPath, [runner, "--job", jobFile], { timeout: 90000, encoding: "utf8" });
    assert.equal(r.status, 0, `runner failed: ${r.stderr?.slice(-800) || r.stdout?.slice(-800)}`);
    const events = r.stdout.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const end = events.find((e) => e.t === "step-end");
    assert.ok(end, "step-end event");
    assert.equal(end.mediaOverlay?.animated, true);
    const webm = join(runDir, "shots", end.mediaOverlay.file);
    assert.ok(existsSync(webm), "overlay webm exists");
    const probe = execFileSync("ffprobe", ["-v", "error", "-show_streams", webm], { encoding: "utf8" });
    assert.match(probe, /alpha_mode=1/);
    assert.match(probe, /codec_name=vp9/);
    assert.ok(end.tEnd > end.tStart, "overlay capture consumes step time");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
