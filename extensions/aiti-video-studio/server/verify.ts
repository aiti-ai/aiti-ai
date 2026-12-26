/**
 * verify — post-export decode verification (TypeScript port of the core checks of
 * Cinetic Studio's review.py; https://github.com/Leonxlnx/cinetic, MIT — see THIRD-PARTY-NOTICES.md).
 * Pure ffmpeg/ffprobe work, no third-party dependencies:
 * container/stream specs, frame cadence, Rec.709 color tags (codec header vs container),
 * flashes / doubled frames / low-motion runs, EBU R128 loudness + true peak, plus an
 * optional per-frame delta CSV and a 36-frame contact sheet.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { execFileP, spawnP } from "./tools.ts";

const GRAY_W = 96;
const GRAY_H = 54;
const GRAY_BYTES = GRAY_W * GRAY_H;

export interface VerifyOptions {
  file: string;
  ffmpegBin: string;
  ffprobeBin: string;
  /** When present, delta.csv (and a contact sheet unless sheet:false) are written here. */
  outDir?: string;
  /** Enforce the web-master spec (H.264/yuv420p/bt709 tv + AAC stereo 48 kHz) and color headers. */
  web?: boolean;
  /** Expected frame rate (spec check + cadence check). */
  fps?: number;
  /** Expected dimensions [width, height]. */
  size?: [number, number];
  /** Minimum duration in seconds. */
  minimum?: number;
  /** Exact duration in seconds (frame-count check). */
  seconds?: number;
  /** Maximum decoded true peak (dBTP). Default 0. */
  maxPeak?: number;
  /** Allow missing audio (intentionally silent exports). */
  silent?: boolean;
  /** Write overview.png contact sheet when outDir is set. Default true. */
  sheet?: boolean;
  sheetWidth?: number;
  /** Write delta.csv when outDir is set. Default true. */
  deltaCsv?: boolean;
}

export interface VerifyAudio {
  codec: string | null;
  channels: number | null;
  rate: string | null;
  duration: string | null;
  offset_ms: number;
  integrated_lufs: number | null;
  true_peak_dbtp: number | null;
}

export interface VerifyReport {
  file: string;
  video_codec: string | null;
  fps: number;
  frames: number;
  pixel_format: string | null;
  colorspace: string | null;
  seconds: number;
  dimensions: [number, number];
  signal: {
    color_primaries: string | null;
    color_transfer: string | null;
    color_space: string | null;
    color_range: string | null;
    sample_aspect_ratio: string | null;
    field_order: string | null;
  };
  inspect: {
    irregular_timestamps: number[];
    possible_doubled_frames: Array<[number, number]>;
    local_flashes_xy: Record<string, [number, number]>;
    low_motion_runs: Array<[number, number]>;
    near_solid_runs: Array<[number, number]>;
    isolated_spikes: number[];
    largest_changes: number[];
  };
  errors: string[];
  headers?: { container: Record<string, number>; first_avc: Record<string, number>; coverage?: string };
  audio?: VerifyAudio;
  deltaFile?: string;
  sheet?: string;
}

interface StreamInfo {
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  field_order?: string;
  color_range?: string;
  color_primaries?: string;
  color_space?: string;
  color_transfer?: string;
  sample_aspect_ratio?: string;
  channels?: number;
  sample_rate?: string;
  duration?: string;
  start_time?: string;
}

function roundTo(x: number, digits: number): number {
  if (!Number.isFinite(x)) return x;
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function parseRate(value: unknown): number {
  const s = String(value ?? "").trim();
  const m = /^(\d+)(?:\/(\d+))?$/.exec(s);
  if (!m) {
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }
  const den = m[2] ? Number(m[2]) : 1;
  return den ? Number(m[1]) / den : 0;
}

/** Inclusive [start, end] spans where `yes` stays true for at least `minimum` entries. */
export function booleanRuns(yes: boolean[], minimum: number): Array<[number, number]> {
  const result: Array<[number, number]> = [];
  let start = -1;
  for (let i = 0; i <= yes.length; i++) {
    const on = i < yes.length && yes[i];
    if (on && start < 0) start = i;
    if (!on && start >= 0) {
      if (i - start >= minimum) result.push([start, i - 1]);
      start = -1;
    }
  }
  return result;
}

/**
 * One-frame local flash detector (port of review.py local_flash): a 4x4 block whose
 * middle frame differs sharply from both neighbours while the neighbours agree.
 * Returns [x, y] normalised position, or null.
 */
export function localFlash(a: Uint8Array, b: Uint8Array, c: Uint8Array): [number, number] | null {
  const vertical = new Array<number>(GRAY_W).fill(0);
  let length = 0;
  const size = Math.min(a.length, b.length, c.length);
  for (let i = 0; i < size; i++) {
    const before = a[i];
    const mid = b[i];
    const after = c[i];
    if (Math.abs(before - mid) > 15 && Math.abs(before - after) < 9 && Math.abs(mid - after) > 15) {
      const x = i % GRAY_W;
      length = x ? length + 1 : 1;
      if (length >= 4) {
        vertical[x] += 1;
        if (vertical[x] >= 4) {
          return [roundTo((x - 1) / GRAY_W, 3), roundTo((Math.floor(i / GRAY_W) - 1) / GRAY_H, 3)];
        }
        continue;
      }
    } else {
      length = 0;
    }
    vertical[i % GRAY_W] = 0;
  }
  return null;
}

/**
 * Sustained repeated pictures during motion (port of review.py cadence_windows),
 * including the common pulldown patterns at 60 Hz.
 */
export function cadenceWindows(changes: number[], fps: number): Array<[number, number]> {
  const trace = changes.map((v) => (v < 0.065 ? "0" : v > 0.55 ? "1" : "?")).join("");
  const matches: Array<[number, number]> = [];
  const patterns: Array<[number, number]> = [[1, 2], [1, 3], [1, 4], [1, 5], [2, 5], [5, 12], [5, 6]];
  for (const [distinct, period] of patterns) {
    let pattern = "";
    for (let i = 0; i < period; i++) {
      pattern += String(Math.floor(((i + 1) * distinct) / period) - Math.floor((i * distinct) / period));
    }
    const window = Math.max(3 * period, Math.round(fps * (distinct === 1 ? 0.2 : 0.36)));
    const repeated = pattern.repeat(Math.floor(window / period) + 2);
    const phases = new Set<string>();
    for (let j = 0; j < period; j++) phases.add(repeated.substr(j, window));
    const valid: boolean[] = [];
    for (let i = 0; i + window <= trace.length; i++) valid.push(phases.has(trace.substr(i, window)));
    for (const [a, b] of booleanRuns(valid, 1)) matches.push([Math.max(0, a - 1), b + window - 1]);
  }
  const merged: Array<[number, number]> = [];
  for (const [a, b] of matches.sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    if (merged.length && a <= merged[merged.length - 1][1] + 1) {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], b);
    } else {
      merged.push([a, b]);
    }
  }
  return merged;
}

function decodeGrayFrames(ffmpegBin: string, file: string, onFrame: (px: Buffer, index: number) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const args = [
      "-nostdin", "-v", "error", "-xerror", "-threads", "3", "-filter_threads", "2",
      "-i", file, "-map", "0:v:0",
      "-vf", `scale=${GRAY_W}:${GRAY_H}:flags=area,format=gray`,
      "-fps_mode", "passthrough", "-pix_fmt", "gray", "-threads", "1", "-f", "rawvideo", "-",
    ];
    const child = spawn(ffmpegBin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let pending: Buffer = Buffer.alloc(0);
    let stderr = "";
    let frameIndex = 0;
    let failure: Error | null = null;
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < 65_536) stderr += d.toString(); });
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      try {
        while (pending.length >= GRAY_BYTES) {
          const frame = pending.subarray(0, GRAY_BYTES);
          onFrame(frame, frameIndex++);
          pending = pending.subarray(GRAY_BYTES);
        }
      } catch (e) {
        failure = e as Error;
        try { child.kill("SIGKILL"); } catch { /* raced exit */ }
      }
    });
    child.on("error", (e) => reject(e));
    child.on("close", (code) => {
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error(`verify: picture decode failed (code ${code}): ${stderr.slice(-400)}`));
      if (pending.length) return reject(new Error("verify: incomplete frame in decoder"));
      resolve(frameIndex);
    });
  });
}

async function cadenceIrregular(ffprobeBin: string, file: string, fps: number): Promise<number[]> {
  const raw = await execFileP(
    ffprobeBin,
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "json", file],
    120_000,
  );
  const parsed = JSON.parse(raw) as { packets?: Array<{ pts_time?: string | number }> };
  const pts = (parsed.packets || [])
    .filter((p) => p.pts_time !== undefined)
    .map((p) => Number(p.pts_time))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const irregular: number[] = [];
  for (let i = 1; i < pts.length; i++) {
    if (Math.abs((pts[i] - pts[i - 1]) * fps - 1) > 0.15) irregular.push(i);
  }
  return irregular;
}

function webChecks(video: StreamInfo, audio: StreamInfo | undefined, fps: number, offset: number): string[] {
  const errors: string[] = [];
  const videoSpec: Array<[keyof StreamInfo, string]> = [
    ["codec_name", "h264"],
    ["pix_fmt", "yuv420p"],
    ["field_order", "progressive"],
    ["color_range", "tv"],
    ["color_primaries", "bt709"],
    ["color_space", "bt709"],
    ["color_transfer", "bt709"],
    ["sample_aspect_ratio", "1:1"],
  ];
  for (const [key, expected] of videoSpec) {
    const got = video[key];
    if (String(got ?? "") !== expected) errors.push(`Video ${String(key)} is ${got === undefined || got === null ? "unspecified" : got}, expected ${expected}.`);
  }
  if (audio) {
    const audioSpec: Array<[keyof StreamInfo, string]> = [
      ["codec_name", "aac"],
      ["channels", "2"],
      ["sample_rate", "48000"],
    ];
    for (const [key, expected] of audioSpec) {
      const got = audio[key];
      if (String(got ?? "") !== expected) errors.push(`Audio ${String(key)} is ${got === undefined || got === null ? "unspecified" : got}, expected ${expected}.`);
    }
  }
  if (audio && Math.abs(offset) > 0.55 / fps) {
    const ms = 1000 * offset;
    errors.push(`Audio starts ${ms >= 0 ? "+" : ""}${ms.toFixed(1)} ms from the first picture.`);
  }
  return errors;
}

async function colorHeaders(ffmpegBin: string, file: string): Promise<{
  checks: { container: Record<string, number>; first_avc: Record<string, number>; coverage?: string };
  problems: string[];
}> {
  const fields = ["colour_primaries", "transfer_characteristics", "matrix_coefficients", "video_full_range_flag"] as const;
  const r = await spawnP(ffmpegBin, [
    "-nostdin", "-hide_banner", "-loglevel", "trace", "-threads", "1",
    "-i", file, "-map", "0:v:0", "-frames:v", "1", "-an", "-c:v", "copy", "-bsf:v", "trace_headers", "-f", "null", "-",
  ], { timeoutMs: 120_000 });
  const coded: Record<string, number> = {};
  const container: Record<string, number> = {};
  const reField = /^\[trace_headers @ [^\]]+\]\s+\d+\s+(\w+)\s+[01]+\s+=\s+(\d+)\s*$/;
  const reBox = /\] (?:nclx|nclc): pri (\d+) trc (\d+) matrix (\d+)(?: full (\d+))?/;
  for (const line of r.stderr.split("\n")) {
    const hit = reField.exec(line);
    if (hit) {
      if ((fields as readonly string[]).includes(hit[1]) && !(hit[1] in coded)) coded[hit[1]] = Number(hit[2]);
      continue;
    }
    // mov demuxer logs the container colour atom as `[mov, ...]` or `[in#0 @ ...]`.
    const box = reBox.exec(line);
    if (box) {
      const vals = [box[1], box[2], box[3], box[4]];
      fields.forEach((key, i) => {
        if (vals[i] !== undefined && !(key in container)) container[key] = Number(vals[i]);
      });
    }
  }
  const checks: { container: Record<string, number>; first_avc: Record<string, number>; coverage?: string } = { container, first_avc: coded };
  const required: Record<string, number> = {
    colour_primaries: 1,
    transfer_characteristics: 1,
    matrix_coefficients: 1,
    video_full_range_flag: 0,
  };
  const problems: string[] = [];
  for (const [side, tags] of [["container", container], ["first_avc", coded]] as const) {
    const wrong = Object.entries(tags).filter(([k, v]) => v !== required[k]).map(([k, v]) => `${k}=${v}`);
    if (wrong.length) problems.push(`Check ${side} for limited Rec.709. Found ${wrong.join(", ")}.`);
  }
  if (r.code !== 0 || Object.keys(coded).length !== fields.length || Object.keys(container).length !== fields.length) {
    checks.coverage = "Partial. Inspect any missing tags independently.";
  }
  return { checks, problems };
}

async function ebur128(ffmpegBin: string, file: string): Promise<{ lufs: number | null; peak: number | null }> {
  const r = await spawnP(ffmpegBin, [
    "-hide_banner", "-nostats", "-xerror", "-i", file, "-map", "0:a:0", "-af", "ebur128=peak=true", "-f", "null", "-",
  ], { timeoutMs: 10 * 60_000 });
  if (r.code !== 0) throw new Error(`verify: loudness scan failed (code ${r.code}): ${r.stderr.slice(-300)}`);
  const summary = r.stderr.split("Summary:").pop() || "";
  const l = /I:\s+(-?[\d.]+)\s+LUFS/.exec(summary);
  const p = /Peak:\s+(-?[\d.]+)\s+dBFS/.exec(summary);
  return { lufs: l ? Number(l[1]) : null, peak: p ? Number(p[1]) : null };
}

/** Mono per-frame peak (dBFS) from decoded float PCM; frame boundaries follow review.py audio_curve. */
function audioFramePeaks(
  ffmpegBin: string,
  file: string,
  frames: number,
  fps: number,
  offsetSec: number,
  rate: number,
): Promise<number[]> {
  const peakAbs = new Array<number>(frames).fill(1e-5);
  const starts = new Array<number>(frames + 1);
  for (let i = 0; i <= frames; i++) starts[i] = Math.max(0, Math.round((i / fps - offsetSec) * rate));
  return new Promise((resolve, reject) => {
    const args = [
      "-nostdin", "-v", "error", "-threads", "2", "-i", file, "-map", "0:a:0",
      "-filter_threads", "1", "-af", "aresample=ochl=mono:rematrix_maxval=1",
      "-ar", String(rate), "-f", "f32le", "-",
    ];
    const child = spawn(ffmpegBin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let carry: Buffer = Buffer.alloc(0);
    let sampleIdx = 0;
    let frameIdx = 0;
    let stderr = "";
    let failure: Error | null = null;
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < 32_768) stderr += d.toString(); });
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      try {
        const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        const usable = Math.floor(buf.length / 4) * 4;
        let off = 0;
        for (; off < usable; off += 4) {
          while (frameIdx < frames && sampleIdx >= starts[frameIdx + 1]) frameIdx++;
          if (frameIdx >= frames) break;
          const av = Math.abs(buf.readFloatLE(off));
          if (sampleIdx >= starts[frameIdx] && av > peakAbs[frameIdx]) peakAbs[frameIdx] = av;
          sampleIdx++;
        }
        carry = off < usable ? Buffer.alloc(0) : Buffer.from(buf.subarray(off));
      } catch (e) {
        failure = e as Error;
        try { child.kill("SIGKILL"); } catch { /* raced exit */ }
      }
    });
    child.on("error", (e) => reject(e));
    child.on("close", (code) => {
      if (failure) return reject(failure);
      if (code !== 0 && code !== null) return reject(new Error(`verify: audio decode failed (code ${code}): ${stderr.slice(-300)}`));
      resolve(peakAbs.map((p) => 20 * Math.log10(Math.max(1e-5, p))));
    });
  });
}

async function writeContactSheet(args: {
  ffmpegBin: string;
  file: string;
  outPath: string;
  frameCount: number;
  width: number;
}): Promise<boolean> {
  const step = Math.max(1, Math.round(args.frameCount / 36));
  const vf = `select='not(mod(n\\,${step}))',scale=${Math.max(64, Math.round(args.width))}:-2,tile=6x6`;
  const r = await spawnP(args.ffmpegBin, [
    "-y", "-v", "error", "-i", args.file, "-vf", vf, "-frames:v", "1", args.outPath,
  ], { timeoutMs: 10 * 60_000 });
  return r.code === 0 && existsSync(args.outPath);
}

export async function verifyVideo(opts: VerifyOptions): Promise<VerifyReport> {
  const ffmpegBin = opts.ffmpegBin || "ffmpeg";
  const ffprobeBin = opts.ffprobeBin || "ffprobe";
  const probeRaw = await execFileP(ffprobeBin, ["-v", "error", "-show_streams", "-of", "json", opts.file], 60_000);
  const probe = JSON.parse(probeRaw) as { streams?: StreamInfo[] };
  const streams = probe.streams || [];
  const vids = streams.filter((s) => s.codec_type === "video");
  const audios = streams.filter((s) => s.codec_type === "audio");
  if (!vids.length) throw new Error("verify: no video stream");
  const video = vids[0];
  const audio = audios[0];
  let fps = parseRate(video.avg_frame_rate);
  if (!fps) fps = parseRate(video.r_frame_rate);
  if (!(fps > 0)) throw new Error("verify: invalid playback rate");
  const width = Number(video.width);
  const height = Number(video.height);
  if (!(width > 0) || !(height > 0)) throw new Error("verify: invalid picture dimensions");
  const offset = audio ? (Number(audio.start_time ?? 0) || 0) - (Number(video.start_time ?? 0) || 0) : 0;

  // One pass over a gray proxy: frame deltas, solid/level runs, local flashes.
  let prior: Buffer | null = null;
  let prev: Buffer | null = null;
  const change: number[] = [];
  const solid: boolean[] = [];
  const levels: number[] = [];
  const flashes: Record<number, [number, number]> = {};
  const frames = await decodeGrayFrames(ffmpegBin, opts.file, (px) => {
    let delta = 0;
    if (prev) {
      let sum = 0;
      for (let i = 0; i < GRAY_BYTES; i++) {
        const d = px[i] - prev[i];
        sum += d < 0 ? -d : d;
      }
      delta = sum / GRAY_BYTES;
    }
    change.push(delta);
    let mn = 255;
    let mx = 0;
    let sum = 0;
    for (let i = 0; i < GRAY_BYTES; i++) {
      const v = px[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      sum += v;
    }
    solid.push(mx - mn < 9);
    levels.push(roundTo(sum / GRAY_BYTES, 1));
    if (prior && prev) {
      const xy = localFlash(prior, prev, px);
      if (xy) flashes[change.length - 2] = xy;
    }
    prior = prev;
    prev = Buffer.from(px);
  });
  if (!frames) throw new Error("verify: frame decode produced no pictures");

  const irregular = await cadenceIrregular(ffprobeBin, opts.file, fps);
  const alternating = cadenceWindows(change, fps);
  const jumps: number[] = [];
  for (let i = 3; i < frames - 3; i++) {
    const others = median([...change.slice(i - 3, i), ...change.slice(i + 1, i + 4)]);
    if (change[i] > Math.max(2.1, 4.5 * others)) jumps.push(i);
  }
  const lowMotion = booleanRuns(change.map((x) => x < 0.075), Math.max(3, Math.round(fps * 0.26)))
    .sort((a, b) => (a[0] - a[1]) - (b[0] - b[1]));
  const spikes = Array.from({ length: Math.max(0, frames - 1) }, (_, i) => i + 1).sort((a, b) => change[b] - change[a] || a - b);
  const events: number[] = [];
  for (const j of spikes) {
    if (events.every((k) => Math.abs(j - k) > 0.68 * fps)) events.push(j);
    if (events.length >= 8) break;
  }

  const issues: string[] = [];
  if (opts.web) issues.push(...webChecks(video, audio, fps, offset));
  if (irregular.length && (opts.fps || opts.web)) issues.push("Irregular presentation timestamps for a constant frame rate export.");
  if (opts.size && `${opts.size[0]}x${opts.size[1]}` !== `${width}x${height}`) issues.push("Unexpected picture dimensions.");
  const checkFps = opts.fps || fps;
  if (opts.minimum !== undefined && frames / checkFps + 1e-6 < opts.minimum) issues.push("The movie is shorter than requested.");
  if (opts.seconds !== undefined && frames !== Math.round(opts.seconds * checkFps)) issues.push("Wrong number of frames for the requested running time.");
  if (opts.fps !== undefined && Math.abs(fps - opts.fps) > 0.001) issues.push("Unexpected frame rate.");
  if (!audio && !opts.silent) issues.push("No audio stream. Use --silent for intentional silence.");

  const report: VerifyReport = {
    file: basename(opts.file),
    video_codec: video.codec_name ?? null,
    fps,
    frames,
    pixel_format: video.pix_fmt ?? null,
    colorspace: video.color_space ?? null,
    seconds: frames / fps,
    dimensions: [width, height],
    signal: {
      color_primaries: video.color_primaries ?? null,
      color_transfer: video.color_transfer ?? null,
      color_space: video.color_space ?? null,
      color_range: video.color_range ?? null,
      sample_aspect_ratio: video.sample_aspect_ratio ?? null,
      field_order: video.field_order ?? null,
    },
    inspect: {
      irregular_timestamps: irregular.slice(0, 24),
      possible_doubled_frames: alternating.slice(0, 16),
      local_flashes_xy: flashes,
      low_motion_runs: lowMotion.slice(0, 16),
      near_solid_runs: booleanRuns(solid, 1),
      isolated_spikes: jumps,
      largest_changes: events,
    },
    errors: issues,
  };

  if (opts.web && vids.length === 1) {
    const hd = await colorHeaders(ffmpegBin, opts.file);
    report.headers = hd.checks;
    issues.push(...hd.problems);
  }

  let curve: number[] | null = null;
  if (audio) {
    const rate = Number(audio.sample_rate) || 48_000;
    const eb = await ebur128(ffmpegBin, opts.file);
    report.audio = {
      codec: audio.codec_name ?? null,
      channels: audio.channels ?? null,
      rate: audio.sample_rate ?? null,
      duration: audio.duration ?? null,
      offset_ms: roundTo(offset * 1000, 3),
      integrated_lufs: eb.lufs,
      true_peak_dbtp: eb.peak,
    };
    const maxPeak = opts.maxPeak ?? 0;
    if (!opts.silent && (!eb.lufs || !eb.peak || eb.lufs < -57)) issues.push("Silent or unmeasurable audio.");
    if (eb.peak !== null && eb.peak > maxPeak) issues.push(`Decoded audio exceeds ${maxPeak} dBTP.`);
    if (audio.duration !== undefined && Math.abs(Number(audio.duration) - frames / fps) > Math.max(0.08, 1 / fps)) {
      issues.push("Audio and picture differ in duration.");
    }
    if (opts.outDir && opts.deltaCsv !== false) {
      try { curve = await audioFramePeaks(ffmpegBin, opts.file, frames, fps, offset, rate); } catch { curve = null; }
    }
  }

  if (opts.outDir) {
    mkdirSync(opts.outDir, { recursive: true });
    if (opts.deltaCsv !== false) {
      const rows = [`frame,seconds,delta,luma${audio ? ",mono_peak_dbfs" : ""}`];
      for (let i = 0; i < frames; i++) {
        rows.push(`${i},${(i / fps).toFixed(6)},${change[i].toFixed(5)},${levels[i]}${audio ? `,${curve ? curve[i].toFixed(2) : ""}` : ""}`);
      }
      const deltaPath = join(opts.outDir, "delta.csv");
      writeFileSync(deltaPath, rows.join("\n") + "\n", "utf8");
      report.deltaFile = "delta.csv";
    }
    if (opts.sheet !== false) {
      const sheetPath = join(opts.outDir, "overview.png");
      if (await writeContactSheet({ ffmpegBin, file: opts.file, outPath: sheetPath, frameCount: frames, width: opts.sheetWidth ?? 288 })) {
        report.sheet = "overview.png";
      }
    }
  }
  return report;
}

function pctOrDash(x: number | null | undefined, digits = 1): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "?";
  return Number(x).toFixed(digits);
}

/** Markdown section for report.md (compose) sharing the same wording as the CLI summary. */
export function verifyReportSection(report: VerifyReport, expectedWeb = false): string {
  const lines: string[] = ["## Export verification", ""];
  const sig = report.signal;
  lines.push(
    `- video: ${report.video_codec || "?"} · ${report.pixel_format || "?"} · ${report.dimensions[0]}x${report.dimensions[1]} @ ${report.fps.toFixed(3)}fps · ${report.frames} frames · ${report.seconds.toFixed(3)}s`,
    `- signal: ${sig.color_primaries || "-"} / ${sig.color_space || "-"} / ${sig.color_range || "-"} / ${sig.field_order || "-"} / SAR ${sig.sample_aspect_ratio || "-"}`,
  );
  if (report.audio) {
    const a = report.audio;
    lines.push(
      `- audio: ${a.codec || "?"} ${a.channels ?? "?"}ch ${a.rate || "?"} Hz · integrated ${pctOrDash(a.integrated_lufs)} LUFS · true peak ${pctOrDash(a.true_peak_dbtp)} dBTP · a/v offset ${a.offset_ms} ms`,
    );
  } else {
    lines.push("- audio: none");
  }
  lines.push(
    `- cadence: ${report.inspect.irregular_timestamps.length} irregular timestamp(s) · ${report.inspect.possible_doubled_frames.length} doubled window(s) · ${Object.keys(report.inspect.local_flashes_xy).length} local flash(es) · ${report.inspect.isolated_spikes.length} isolated spike(s)`,
  );
  if (expectedWeb && report.headers) {
    lines.push(`- rec.709 headers: ${report.headers.coverage || "checked"}`);
  }
  if (report.errors.length) {
    lines.push(`- issues: ${report.errors.length}`);
    for (const e of report.errors) lines.push(`  - ${e}`);
  } else {
    lines.push("- issues: none");
  }
  return lines.join("\n") + "\n";
}
