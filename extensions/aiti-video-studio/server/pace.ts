/**
 * pace — post-compose editorial pace review (TypeScript port of Cinetic Studio's tempo.py).
 * Algorithm ported from Cinetic Studio (https://github.com/Leonxlnx/cinetic, MIT; see THIRD-PARTY-NOTICES.md).
 *
 * Decodes a small proxy (longest side 192 px) at the source frame rate and compares
 * each sampled picture with the sample 200 ms earlier (100 ms sampling). Reports
 * sustained low-activity passages and windows worth a second look. Signals only —
 * never a quality score, and never an automatic edit.
 */
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { execFileP } from "./tools.ts";

export interface PaceSample {
  t: number;
  frame: number;
  previous: number;
  area: number;
  center: number;
  outside: number;
}

export interface PaceSpan {
  start: number;
  end: number;
  first: number;
  last: number;
  mean_area: number;
  peak_area: number;
  /** Overlapping cue labels supplied by the caller (subtitle / narration lines). */
  context?: string[];
}

export interface PaceCue {
  text: string;
  tStartMs: number;
  tEndMs: number;
}

export interface PaceSummary {
  file: string;
  seconds: number;
  preview: [number, number];
  frames: number;
  source_fps?: number;
  body_seconds: number;
  tail_ignored: number;
  median_area: number;
  median_center: number;
  median_outside: number;
  localized_fraction: number;
  broad_fraction: number;
  quiet_runs: PaceSpan[];
  inspect: PaceSpan[];
  strongest: PaceSpan | null;
  /** Present only when the caller asked for the per-sample rows. */
  samples?: PaceSample[];
}

export interface PacePictureMeta {
  width: number;
  height: number;
  /** Presentation timestamps relative to the first frame (seconds). */
  times: number[];
  duration: number;
  fps: number;
}

export interface AnalyzePaceOptions {
  ffmpegBin: string;
  ffprobeBin: string;
  file: string;
  /** Ignore the final hold (seconds). Default 1.2. */
  tail?: number;
  /** Length of suggested review windows (seconds). Default 1.4. */
  window?: number;
  includeSamples?: boolean;
}

function roundTo(x: number, digits: number): number {
  if (!Number.isFinite(x)) return x;
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

function mean(xs: number[]): number {
  if (!xs.length) return 0;
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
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

/** ffprobe: picture dimensions (rotation-aware), ordered presentation times, duration. */
export async function probePictureMeta(ffprobeBin: string, file: string): Promise<PacePictureMeta> {
  const raw = await execFileP(
    ffprobeBin,
    [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "packet=pts_time,duration_time,flags:stream=width,height,avg_frame_rate:stream_side_data=rotation",
      "-of", "json", file,
    ],
    120_000,
  );
  const m = JSON.parse(raw) as {
    streams?: Array<{ width?: number; height?: number; avg_frame_rate?: string; side_data_list?: Array<{ rotation?: number }> }>;
    packets?: Array<{ pts_time?: string | number; duration_time?: string | number; flags?: string }>;
  };
  if (!m.streams?.length || !m.packets?.length) throw new Error("pace: need a local movie with a readable picture track");
  const st = m.streams[0];
  let w = Number(st.width);
  let h = Number(st.height);
  if (!(w > 0) || !(h > 0)) throw new Error("pace: picture dimensions missing");
  if ((st.side_data_list || []).some((r) => Math.abs(Number(r.rotation) || 0) % 180)) [w, h] = [h, w];
  // A stream-copy trim can retain an earlier keyframe and its dependencies; ffmpeg
  // decodes that preroll but never presents packets flagged discard.
  const packets = (m.packets || []).filter((p) => !String(p.flags || "").includes("D"));
  if (!packets.every((p) => p.pts_time !== undefined)) throw new Error("pace: this video needs presentation timestamps on each picture");
  const rawTimes = packets.map((p) => Number(p.pts_time)).sort((a, b) => a - b);
  if (rawTimes.length < 2) throw new Error("pace: need at least two frames");
  for (let i = 1; i < rawTimes.length; i++) {
    if (!(rawTimes[i] > rawTimes[i - 1])) throw new Error("pace: need distinct ordered timestamps");
  }
  const t0 = rawTimes[0];
  const times = rawTimes.map((t) => t - t0);
  const last = packets.reduce((best, p) => (Number(p.pts_time) > Number(best.pts_time) ? p : best), packets[0]);
  let tail = Number(last.duration_time) || 0;
  if (!tail) {
    const diffs: number[] = [];
    for (let i = 1; i < rawTimes.length; i++) diffs.push(rawTimes[i] - rawTimes[i - 1]);
    tail = median(diffs);
  }
  const duration = times[times.length - 1] + tail;
  const fps = parseRate(st.avg_frame_rate) || times.length / duration;
  return { width: w, height: h, times, duration, fps };
}

/** numpy.searchsorted(times, t) + nearest-neighbour pick from study.py's _nearest. */
function nearestIndex(times: number[], t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0 || lo === times.length) return Math.min(lo, times.length - 1);
  return t - times[lo - 1] <= times[lo] - t ? lo - 1 : lo;
}

/** Port of tempo._measure: per-pixel max-channel delta > 16, overall / inner / outer fractions. */
export function measureDiff(one: Buffer, two: Buffer, w: number, h: number): { area: number; center: number; outside: number } {
  const x0 = Math.floor(w / 4);
  const x1 = w - Math.floor(w / 4);
  const y0 = Math.floor(h / 4);
  const y1 = h - Math.floor(h / 4);
  let total = 0;
  let inside = 0;
  for (let y = 0; y < h; y++) {
    const inRow = y >= y0 && y < y1;
    let p = y * w * 3;
    for (let x = 0; x < w; x++, p += 3) {
      const d0 = Math.abs(one[p] - two[p]);
      const d1 = Math.abs(one[p + 1] - two[p + 1]);
      const d2 = Math.abs(one[p + 2] - two[p + 2]);
      if (d0 > 16 || d1 > 16 || d2 > 16) {
        total++;
        if (inRow && x >= x0 && x < x1) inside++;
      }
    }
  }
  const pixels = w * h;
  const insidePixels = Math.max(1, (x1 - x0) * (y1 - y0));
  const outsidePixels = Math.max(1, pixels - (x1 - x0) * (y1 - y0));
  return {
    area: total / pixels,
    center: inside / insidePixels,
    outside: (total - inside) / outsidePixels,
  };
}

/** Stream decoded RGB frames (bgr24 order; channels are compared symmetrically). */
function decodeFrames(
  ffmpegBin: string,
  file: string,
  w: number,
  h: number,
  onFrame: (frame: Buffer, index: number) => void,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const frameBytes = w * h * 3;
    const args = [
      "-nostdin", "-v", "error", "-xerror", "-threads", "2",
      "-i", file, "-map", "0:v:0", "-an", "-filter_threads", "1",
      "-vf", `scale=${w}:${h}:flags=area,format=bgr24`,
      "-fps_mode", "passthrough", "-f", "rawvideo", "-",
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
        while (pending.length >= frameBytes) {
          const frame = pending.subarray(0, frameBytes);
          onFrame(frame, frameIndex++);
          pending = pending.subarray(frameBytes);
        }
      } catch (e) {
        failure = e as Error;
        try { child.kill("SIGKILL"); } catch { /* raced exit */ }
      }
    });
    child.on("error", (e) => reject(e));
    child.on("close", (code) => {
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error(`pace: ffmpeg decode failed (code ${code}): ${stderr.slice(-400)}`));
      if (pending.length) return reject(new Error("pace: unexpected partial decoded frame"));
      resolve(frameIndex);
    });
  });
}

/**
 * Port of tempo.summarize: sustained quiet runs and review windows from the sample rows.
 * Exported separately so the statistics can be unit-tested without decoding a video.
 */
export function summarizePace(
  rows: PaceSample[],
  duration: number,
  opts: { tail?: number; window?: number } = {},
): Omit<PaceSummary, "file" | "preview" | "frames" | "source_fps" | "samples"> {
  const tail = opts.tail ?? 1.2;
  const window = opts.window ?? 1.4;
  if (!(Number.isFinite(duration) && duration > 0 && Number.isFinite(tail) && tail >= 0 && tail < duration && window >= 0.4 && window <= 30)) {
    throw new Error("pace: use 0 <= tail < duration and a window from 0.4 to 30 seconds");
  }
  // Python compared row["t"] (already rounded to 1 decimal) against duration - tail - 1e-8.
  const body = rows.filter((r) => r.t < duration - tail - 1e-8);
  if (!body.length) throw new Error("pace: need more than 200 ms of picture after subtracting the tail");
  const area = body.map((r) => r.area);
  const center = body.map((r) => r.center);
  const outside = body.map((r) => r.outside);
  const n = area.length;

  const passage = (lo: number, hi: number): PaceSpan => {
    const slice = area.slice(lo, hi);
    return {
      start: roundTo(body[lo].t - 0.2, 1),
      end: body[hi - 1].t,
      first: body[lo].previous,
      last: body[hi - 1].frame,
      mean_area: roundTo(mean(slice), 5),
      peak_area: roundTo(Math.max(...slice), 5),
    };
  };

  // A sustained lull: low changed area AND low activity in the central crop.
  // Merge a single low excursion inside an otherwise quiet passage only.
  const quiet: boolean[] = area.map((a, i) => a < 0.035 && center[i] < 0.085);
  if (n > 2) {
    const src = quiet.slice();
    for (let i = 1; i < n - 1; i++) {
      if (src[i - 1] && src[i + 1] && area[i] < 0.065) quiet[i] = true;
    }
  }
  const spans: Array<[number, number]> = [];
  let runStart = -1;
  for (let i = 0; i <= n; i++) {
    const on = i < n && quiet[i];
    if (on && runStart < 0) runStart = i;
    if (!on && runStart >= 0) {
      if (i - runStart >= 9) spans.push([runStart, i]);
      runStart = -1;
    }
  }
  const lulls = spans
    .slice()
    .sort((a, b) => (a[0] - a[1]) - (b[0] - b[1]))
    .map(([a, b]) => passage(a, b));

  const width = Math.min(n, Math.max(1, Math.round(10 * window) - 1));
  const weighted = area.map((a, i) => 0.72 * a + 0.28 * center[i]);
  const costs: number[] = [];
  for (let s = 0; s + width <= n; s++) {
    let sum = 0;
    for (let t = 0; t < width; t++) sum += weighted[s + t];
    costs.push(sum / width);
  }
  const order = costs.map((_, i) => i).sort((a, b) => (costs[a] - costs[b]) || (a - b));
  const edits: number[] = [];
  for (const j of order) {
    if (edits.every((k) => Math.abs(j - k) >= width + 1)) edits.push(j);
    if (edits.length === 3) break;
  }
  let best = 0;
  for (let i = 1; i < costs.length; i++) if (costs[i] > costs[best]) best = i;

  return {
    seconds: roundTo(duration, 6),
    body_seconds: roundTo(duration - tail, 4),
    tail_ignored: tail,
    median_area: roundTo(median(area), 5),
    median_center: roundTo(median(center), 5),
    median_outside: roundTo(median(outside), 5),
    localized_fraction: roundTo(mean(area.map((a) => (a < 0.01 ? 1 : 0))), 5),
    broad_fraction: roundTo(mean(area.map((a) => (a >= 0.08 ? 1 : 0))), 5),
    quiet_runs: lulls,
    inspect: edits.map((j) => passage(j, j + width)),
    strongest: costs.length ? passage(best, best + width) : null,
  };
}

export async function analyzePace(opts: AnalyzePaceOptions): Promise<PaceSummary> {
  const meta = await probePictureMeta(opts.ffprobeBin, opts.file);
  const tail = opts.tail ?? 1.2;
  const window = opts.window ?? 1.4;
  const scale = 192 / Math.max(meta.width, meta.height);
  const pw = Math.max(2, Math.round(meta.width * scale));
  const ph = Math.max(2, Math.round(meta.height * scale));
  const instants: number[] = [];
  for (let k = 0; ; k++) {
    // Mirrors numpy.arange(0, duration - 1e-8, 0.10): stop strictly before the end.
    const t = k * 0.1;
    if (t >= meta.duration - 1e-8) break;
    instants.push(t);
  }
  if (instants.length < 4) throw new Error("pace: movie too short to analyze");
  const take = instants.map((t) => nearestIndex(meta.times, t));
  let j = 0;
  const rows: PaceSample[] = [];
  const history: Array<{ i: number; pic: Buffer }> = [];
  const frameCount = await decodeFrames(opts.ffmpegBin, opts.file, pw, ph, (frame, i) => {
    while (j < take.length && take[j] === i) {
      history.push({ i, pic: Buffer.from(frame) });
      if (history.length > 3) history.shift();
      if (history.length === 3) {
        const old = history[0];
        const m = measureDiff(old.pic, frame, pw, ph);
        rows.push({
          t: roundTo(instants[j], 1),
          frame: i,
          previous: old.i,
          area: roundTo(m.area, 5),
          center: roundTo(m.center, 5),
          outside: roundTo(m.outside, 5),
        });
      }
      j++;
    }
  });
  if (frameCount !== meta.times.length) {
    throw new Error(`pace: decoded ${frameCount} picture(s) but ffprobe listed ${meta.times.length}`);
  }
  if (j !== take.length) throw new Error("pace: decoded picture count differs from the timestamp count");
  const summary = summarizePace(rows, meta.duration, { tail, window });
  const out: PaceSummary = {
    file: basename(opts.file),
    seconds: roundTo(meta.duration, 6),
    preview: [pw, ph],
    frames: meta.times.length,
    source_fps: roundTo(meta.fps, 3),
    ...summary,
  };
  if (opts.includeSamples) out.samples = rows;
  return out;
}

/** Attach overlapping cue labels (subtitle / narration lines) to each reported span. */
export function attachPaceContext<T extends PaceSummary>(summary: T, cues: PaceCue[], maxCues = 4): T {
  if (!cues.length) return summary;
  const label = (span: { start: number; end: number }): string[] => {
    const a = span.start * 1000;
    const b = span.end * 1000;
    const labels: string[] = [];
    for (const c of cues) {
      if (!(c.tEndMs > a && c.tStartMs < b)) continue;
      const flat = String(c.text || "").replace(/\{\\an\d+\}/g, "").replace(/\s+/g, " ").trim();
      if (!flat) continue;
      labels.push(flat.length > 48 ? `${flat.slice(0, 47)}…` : flat);
      if (labels.length >= maxCues) break;
    }
    return labels;
  };
  return {
    ...summary,
    quiet_runs: summary.quiet_runs.map((s) => ({ ...s, context: label(s) })),
    inspect: summary.inspect.map((s) => ({ ...s, context: label(s) })),
    strongest: summary.strongest ? { ...summary.strongest, context: label(summary.strongest) } : null,
  };
}

/** Parse an SRT sidecar into cue windows (used to label quiet passages with nearby narration). */
export function parseSrtCues(srt: string): PaceCue[] {
  const out: PaceCue[] = [];
  const blocks = String(srt || "").replace(/\r/g, "").split(/\n{2,}/);
  const toMs = (s: string): number => {
    const m = /(\d+):(\d{1,2}):(\d{1,2})[,.](\d{1,3})/.exec(s);
    if (!m) return NaN;
    return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4].padEnd(3, "0"));
  };
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    if (!lines.length) continue;
    const tl = lines.findIndex((l) => l.includes("-->"));
    if (tl < 0) continue;
    const [a, b] = lines[tl].split("-->");
    const tStartMs = toMs(a);
    const tEndMs = toMs(b);
    if (!Number.isFinite(tStartMs) || !Number.isFinite(tEndMs) || tEndMs <= tStartMs) continue;
    const text = lines.slice(tl + 1).join(" ").trim();
    if (text) out.push({ text, tStartMs, tEndMs });
  }
  return out;
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

/** Markdown section for report.md (compose) sharing the same wording as the CLI summary. */
export function paceReportSection(summary: PaceSummary): string {
  const lines: string[] = [
    "## Pace review",
    "",
    `- proxy ${summary.preview[0]}x${summary.preview[1]} · samples every 100 ms (frames 200 ms apart) · tail ignored ${summary.tail_ignored}s`,
    `- median changed area ${pct(summary.median_area)} · under 1% in ${pct(summary.localized_fraction)} of comparisons · at least 8% in ${pct(summary.broad_fraction)}`,
  ];
  if (summary.quiet_runs.length) {
    lines.push("- quiet runs (low activity windows):");
    for (const s of summary.quiet_runs.slice(0, 5)) {
      const ctx = s.context?.length ? ` · cues: ${s.context.map((c) => `"${c}"`).join(" / ")}` : "";
      lines.push(`  - ${s.start.toFixed(1)}-${s.end.toFixed(1)}s · frames ${s.first}-${s.last} · mean ${pct(s.mean_area)}${ctx}`);
    }
  } else {
    lines.push("- quiet runs: none");
  }
  if (summary.inspect.length) {
    lines.push("- review windows (weakest):");
    for (const s of summary.inspect) {
      const ctx = s.context?.length ? ` · cues: ${s.context.map((c) => `"${c}"`).join(" / ")}` : "";
      lines.push(`  - ${s.start.toFixed(1)}-${s.end.toFixed(1)}s · frames ${s.first}-${s.last} · mean ${pct(s.mean_area)}${ctx}`);
    }
  }
  if (summary.strongest) {
    const s = summary.strongest;
    const ctx = s.context?.length ? ` · cues: ${s.context.map((c) => `"${c}"`).join(" / ")}` : "";
    lines.push(`- strongest window: ${s.start.toFixed(1)}-${s.end.toFixed(1)}s · frames ${s.first}-${s.last} · mean ${pct(s.mean_area)}${ctx}`);
  }
  lines.push("", "Signal only — a cue to look, never a quality score.");
  return lines.join("\n") + "\n";
}
