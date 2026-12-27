/**
 * stitch — turn CDP jpeg-stitch frames into a VFR→CFR video.
 *
 * The runner drops one JPEG per painted frame plus a `frames.json` manifest carrying
 * paint timestamps (Chrome clock, seconds) and arrival wallclock. Durations come from
 * paint deltas, so the stitched video is frame-exact regardless of transport jitter or
 * wallclock drift during recording. Static stretches emit no frames at all — the
 * concat demuxer holds the previous frame for the accumulated duration, which is
 * exactly the intended VFR behavior.
 *
 * The final frame's duration is padded (when needed) so the video always covers the
 * runner timeline (narration/subtitles never run past the picture).
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnP } from "./tools.ts";

export interface FrameEntry { file: string; tsSec: number; arrivalMs?: number; bytes?: number }
export interface FramesManifest {
  fps?: number;
  quality?: number;
  size?: { width: number; height: number };
  frames: FrameEntry[];
  wallOriginMs?: number;
  firstTsSec?: number | null;
  lastTsSec?: number | null;
  firstArrivalMs?: number | null;
  leadMs?: number;
  paintSpanMs?: number;
}

/**
 * Build concat-demuxer lines. Each `duration` applies to the file line that PRECEDES
 * it; the final file line must be repeated after its duration or ffmpeg ignores it
 * (a JPEG's intrinsic duration is 1/25s).
 *
 * `tailMs` extends the last frame so the video covers the runner timeline.
 */
export function buildConcatLines(frames: FrameEntry[], fallbackFps = 30, tailMs = 0): string[] {
  if (!frames.length) return [];
  const lines: string[] = [];
  const fallback = 1 / Math.max(1, Math.min(120, fallbackFps));
  for (let i = 0; i < frames.length; i++) {
    lines.push(`file '${frames[i].file}'`);
    let duration: number;
    if (i + 1 < frames.length) {
      duration = frames[i + 1].tsSec - frames[i].tsSec;
    } else {
      const span = frames[frames.length - 1].tsSec - frames[0].tsSec;
      duration = frames.length > 1 ? span / (frames.length - 1) : fallback;
      // tailMs is the EXTRA hold appended to the last frame (not a target total):
      // stitchFrames passes max(0, runEnd + lead - paintSpan).
      if (tailMs > 0) duration = Math.max(duration, tailMs / 1000);
    }
    if (!Number.isFinite(duration) || duration <= 0) duration = fallback;
    if (duration > 120) duration = 120;
    lines.push(`duration ${duration.toFixed(6)}`);
  }
  lines.push(`file '${frames[frames.length - 1].file}'`);
  return lines;
}

/** Sum of concat durations (seconds). */
export function concatTotalSeconds(frames: FrameEntry[], fallbackFps = 30, tailMs = 0): number {
  return buildConcatLines(frames, fallbackFps, tailMs)
    .filter((l) => l.startsWith("duration "))
    .reduce((a, l) => a + Number(l.slice(9)), 0);
}

export interface StitchResult {
  file: string;          // raw.mp4 (relative to runDir)
  durationMs: number;
  frameCount: number;
  paintSpanMs: number;
  leadMs: number;
  size?: { width: number; height: number };
}

/**
 * Near-black JPEG frames (navigation / reload flashes) compress to a few KB. Dropping
 * them lets the previous painted frame hold through the flash instead of showing a
 * black frame. Conservative: only frames below `minBytes`, never the first or last.
 */
export function dropNearBlackFrames(frames: FrameEntry[], minBytes = 6144): FrameEntry[] {
  if (frames.length <= 2) return frames;
  return frames.filter((f, i) => i === 0 || i === frames.length - 1 || !Number.isFinite(f.bytes) || Number(f.bytes) >= minBytes);
}

/**
 * Stitch `<runDir>/frames/` into `<runDir>/raw.mp4` via the concat demuxer + ffmpeg.
 * Frame JPEGs are deleted afterwards (they are an encode intermediate, often 10s–100s MB).
 */
export async function stitchFrames(opts: {
  runDir: string;
  ffmpegBin: string;
  /** Runner timeline end (ms, runner clock). Used to pad the last frame. */
  runEndMs: number;
  keepFrames?: boolean;
  onLog?: (msg: string) => void;
}): Promise<StitchResult> {
  const framesDir = join(opts.runDir, "frames");
  const manifestPath = join(framesDir, "frames.json");
  if (!existsSync(manifestPath)) throw new Error("frames.json missing — jpeg-stitch capture did not finish");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as FramesManifest;
  const rawFrames = (manifest.frames || []).filter((f) => f.file && Number.isFinite(f.tsSec));
  if (!rawFrames.length) throw new Error("jpeg-stitch captured 0 frames — nothing to stitch");
  const frames = dropNearBlackFrames(rawFrames);
  if (frames.length < rawFrames.length) opts.onLog?.(`dropped ${rawFrames.length - frames.length} near-black frame(s)`);

  const fps = Math.max(10, Math.min(60, Number(manifest.fps) || 30));
  const leadMs = Math.max(0, Number(manifest.leadMs) || 0);
  const paintSpanMs = Math.max(0, Math.round((frames[frames.length - 1].tsSec - frames[0].tsSec) * 1000));
  const tailMs = Math.max(0, opts.runEndMs + leadMs - paintSpanMs);
  const lines = buildConcatLines(frames, fps, tailMs);
  const concatPath = join(framesDir, "concat.txt");
  writeFileSync(concatPath, lines.join("\n") + "\n", "utf8");

  const outPath = join(opts.runDir, "raw.mp4");
  const args = [
    "-y",
    "-f", "concat", "-safe", "0", "-i", "concat.txt",
    // Force CFR: concat produces VFR whose avg_frame_rate is far below r_frame_rate,
    // which confuses downstream filter graphs (and makes duration math numeric-unstable).
    // Keep width/height even — libx264/yuv420p rejects odd dimensions (window resizes
    // mid-recording can land on odd sizes like 1379x900).
    "-vf", `fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2`,
    "-fps_mode", "cfr",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p",
    // keep timestamps monotonic and the container duration exact
    "-movflags", "+faststart",
    outPath,
  ];
  opts.onLog?.(`stitch ${frames.length} frames (${paintSpanMs}ms paint span, tail ${tailMs}ms) → raw.mp4`);
  const res = await spawnP(opts.ffmpegBin, args, { cwd: framesDir, timeoutMs: 15 * 60_000 });
  if (res.code !== 0) throw new Error(`ffmpeg stitch failed (code ${res.code}): ${res.stderr.slice(-2000)}`);

  const durationMs = Math.round(concatTotalSeconds(frames, fps, tailMs) * 1000);
  if (!opts.keepFrames) {
    try { rmSync(framesDir, { recursive: true, force: true }); } catch { /* leftover frames are regenerable */ }
  }
  return { file: "raw.mp4", durationMs, frameCount: frames.length, paintSpanMs, leadMs, size: manifest.size };
}
