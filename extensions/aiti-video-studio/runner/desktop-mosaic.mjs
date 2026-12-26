/**
 * Desktop mosaic for system recordings.
 *
 * `scene.system.redact` rules with `mode: "mosaic"` do not open a window: the region is
 * pixelated inside the recorded video after the recorder stops. Real mosaic (content still
 * visible, just blocky) without screen-capture permissions — the runner already owns the
 * pixels, so a single ffmpeg pass is enough.
 *
 * Coordinates are relative to `system.capture.region`, i.e. they map 1:1 onto video pixels.
 */

import { execFile } from "node:child_process";
import { existsSync, renameSync, unlinkSync } from "node:fs";

/** Regions that need the mosaic pass (pure). */
export function mosaicRegions(scene, capture) {
  const rules = Array.isArray(scene?.system?.redact) ? scene.system.redact : [];
  const maxWidth = Math.max(1, Number(capture?.width) || 0);
  const maxHeight = Math.max(1, Number(capture?.height) || 0);
  const out = [];
  for (const rule of rules) {
    if (rule?.mode !== "mosaic") continue;
    const region = rule?.region;
    if (!region) continue;
    const x = Math.max(0, Math.round(Number(region.x) || 0));
    const y = Math.max(0, Math.round(Number(region.y) || 0));
    const width = Math.round(Number(region.width) || 0);
    const height = Math.round(Number(region.height) || 0);
    if (width < 8 || height < 8) continue;
    const w = Math.max(8, Math.min(width, maxWidth - x));
    const h = Math.max(8, Math.min(height, maxHeight - y));
    const blocks = Math.min(64, Math.max(4, Math.round(Number(rule.blocks) || 12)));
    out.push({ x, y, width: w, height: h, blocks });
  }
  return out;
}

/**
 * ffmpeg filter graph that pixelates every region of the first video stream.
 *
 * Each region: crop → downscale with nearest → upscale with nearest (block edges stay hard)
 * → overlay back at the original position. `blocks` is the block size in source pixels.
 */
export function mosaicFilter(regions) {
  if (!regions.length) return "";
  const count = regions.length;
  // split feeds one base stream plus one crop branch per region; every label is consumed once.
  const splitOut = ["[base]", ...regions.map((_, index) => `[r${index}]`)].join("");
  const parts = [`[0:v]split=${count + 1}${splitOut}`];
  regions.forEach((region, index) => {
    const blocks = Math.max(4, Math.min(64, Math.round(region.blocks || 12)));
    const smallW = Math.max(2, Math.round(region.width / blocks));
    const smallH = Math.max(2, Math.round(region.height / blocks));
    parts.push(
      `[r${index}]crop=${region.width}:${region.height}:${region.x}:${region.y},` +
        `scale=${smallW}:${smallH}:flags=neighbor,scale=${region.width}:${region.height}:flags=neighbor[m${index}]`,
    );
  });
  let previous = "[base]";
  regions.forEach((region, index) => {
    const out = index === count - 1 ? "[vout]" : `[v${index}]`;
    parts.push(`${previous}[m${index}]overlay=${region.x}:${region.y}${out}`);
    previous = out;
  });
  return parts.join(";");
}

function ffmpegPath() {
  return process.env.FFMPEG_PATH || "ffmpeg";
}

/**
 * Rewrite `videoPath` with the mosaic applied. Returns true when the file was replaced.
 * Failures keep the original (a mosaic miss must never lose the recording).
 */
export async function applyDesktopMosaic({ videoPath, regions, emit, timeoutMs = 120000 }) {
  if (!regions.length) return false;
  if (!existsSync(videoPath)) return false;
  const filter = mosaicFilter(regions);
  if (!filter) return false;
  const temp = videoPath.replace(/\.mp4$/i, "") + ".mosaic.mp4";
  try {
    await new Promise((resolve, reject) => {
      execFile(
        ffmpegPath(),
        ["-y", "-loglevel", "error", "-i", videoPath, "-filter_complex", filter, "-map", "[vout]", "-map", "0:a?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", temp],
        { timeout: timeoutMs },
        (error) => (error ? reject(error) : resolve()),
      );
    });
    renameSync(temp, videoPath);
    emit?.({ t: "warn", msg: `desktop mosaic applied: ${regions.length} region(s)` });
    return true;
  } catch (error) {
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      /* best effort */
    }
    emit?.({ t: "warn", msg: `desktop mosaic failed (${String(error?.message || error)}); recording left unmosaic` });
    return false;
  }
}
