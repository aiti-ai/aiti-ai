/**
 * desktop-mosaic.test — region math, filter graph and a real ffmpeg pixelation pass.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDesktopMosaic, mosaicFilter, mosaicRegions } from "../runner/desktop-mosaic.mjs";
import { desktopCoverRects } from "../runner/desktop-cover.mjs";
import { validateScene } from "../server/scene.ts";

const hasFfmpeg = (() => {
  try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; }
})();

test("mosaicRegions only picks mosaic rules and clamps to the capture area", () => {
  const scene = { system: { redact: [
    { region: { x: 10, y: 20, width: 100, height: 80 }, mode: "mosaic", blocks: 8 },
    { region: { x: 0, y: 0, width: 100, height: 100 }, color: "#000" },
    { region: { x: 150, y: 60, width: 400, height: 400 }, mode: "mosaic" },
  ] } };
  const regions = mosaicRegions(scene, { width: 200, height: 120 });
  assert.equal(regions.length, 2);
  assert.deepEqual(regions[0], { x: 10, y: 20, width: 100, height: 80, blocks: 8 });
  assert.deepEqual(regions[1], { x: 150, y: 60, width: 50, height: 60, blocks: 12 });
});

test("cover rules ignore mosaic entries", () => {
  const scene = { system: { redact: [
    { region: { x: 0, y: 0, width: 50, height: 50 }, mode: "mosaic" },
    { region: { x: 0, y: 0, width: 50, height: 50 }, mode: "cover", color: "#111" },
  ] } };
  const rects = desktopCoverRects(scene, { x: 0, y: 0, width: 200, height: 200 });
  assert.equal(rects.length, 1);
});

test("mosaicFilter builds a crop/scale/overlay chain per region", () => {
  const filter = mosaicFilter([{ x: 10, y: 20, width: 100, height: 80, blocks: 10 }]);
  assert.match(filter, /\[0:v\]split=2\[base\]\[r0\]/);
  assert.match(filter, /\[r0\]crop=100:80:10:20,scale=10:8:flags=neighbor,scale=100:80:flags=neighbor\[m0\]/);
  assert.match(filter, /\[base\]\[m0\]overlay=10:20\[vout\]/);

  const two = mosaicFilter([
    { x: 0, y: 0, width: 60, height: 40, blocks: 10 },
    { x: 60, y: 0, width: 60, height: 40, blocks: 10 },
  ]);
  assert.match(two, /\[0:v\]split=3\[base\]\[r0\]\[r1\]/);
  assert.match(two, /\[base\]\[m0\]overlay=0:0\[v0\]/);
  assert.match(two, /\[v0\]\[m1\]overlay=60:0\[vout\]/);
  assert.equal(mosaicFilter([]), "");
});

test("scene validation accepts mosaic mode/blocks and rejects bad values", () => {
  const base = (rule) => ({
    name: "t", surface: "desktop",
    target: { url: "https://example.com/", viewport: { width: 640, height: 360 }, browser: "chromium", headless: true },
    steps: [{ action: "os-wait", ms: 100 }],
    system: { redact: [rule] },
  });
  const ok = validateScene(base({ region: { x: 0, y: 0, width: 120, height: 60 }, mode: "mosaic", blocks: 16 }));
  assert.ok(ok.ok, JSON.stringify(ok.errors));
  const bad = validateScene(base({ region: { x: 0, y: 0, width: 120, height: 60 }, mode: "pixelate" }));
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((error) => /mode: cover\|mosaic/.test(error)), bad.errors.join("; "));
  const badBlocks = validateScene(base({ region: { x: 0, y: 0, width: 120, height: 60 }, mode: "mosaic", blocks: 2 }));
  assert.ok(badBlocks.errors.some((error) => /blocks: 4\.\.64/.test(error)), badBlocks.errors.join("; "));
});

test("applyDesktopMosaic pixelates the region in a real video", { skip: hasFfmpeg ? false : "needs ffmpeg" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-mosaic-"));
  try {
    const video = join(dir, "raw.mp4");
    // 200x200, 1px vertical stripes: pixelation must merge neighbouring stripes into blocks.
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=200x200:d=0.5:r=10", "-vf", "geq=lum='if(mod(X,2),235,20)':cb=128:cr=128", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "0", "-pix_fmt", "yuv420p", video]);
    // Convert first: yuv420p rejects 1x1 crops, planar gray does not.
    const sample = (file, x, y) => execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `format=gray,crop=1:1:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-"], { maxBuffer: 8 })[0];
    const spread = (file, xs, y) => {
      const values = xs.map((x) => sample(file, x, y));
      return Math.max(...values) - Math.min(...values);
    };
    const stripes = [41, 42, 43, 44, 45, 46];
    assert.ok(spread(video, stripes, 100) > 150, "stripes should differ before the pass");

    const ok = await applyDesktopMosaic({ videoPath: video, regions: [{ x: 40, y: 40, width: 120, height: 120, blocks: 10 }] });
    assert.equal(ok, true);
    const inside = spread(video, stripes, 100);
    assert.ok(inside < 40, `pixels inside one block must be close after the pass (got ${inside})`);
    const outside = spread(video, [11, 12, 13, 14, 15, 16], 10);
    assert.ok(outside > 150, `outside the region stripes stay sharp (got ${outside})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
