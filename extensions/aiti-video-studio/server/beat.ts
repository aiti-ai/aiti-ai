/**
 * beat — music beat grid and one-shot attack detection
 * (TypeScript port of Cinetic Studio's rhythm.py; https://github.com/Leonxlnx/cinetic, MIT —
 * see THIRD-PARTY-NOTICES.md).
 *
 * Pure Node + ffmpeg/ffprobe, no Python/numpy. Features are 4 ms spectral-flux bands at
 * 16 kHz; tempo candidates come from autocorrelation scoring over 65..186 BPM; the beat
 * phase is a kick-timescale circular histogram of the flux. `--fx` mode reports transient
 * candidates for placing a sound effect on a picture frame.
 */
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { execFileP } from "./tools.ts";

export const HZ = 250;

export interface BeatRow {
  beat: number;
  source_s: number;
  edit_s: number;
  frame: number;
  rise_ms: number;
  attack: number;
  rms_db: number;
  bass_db_rel: number;
}

export interface BeatReport {
  file: string;
  bpm: number;
  guesses: number[];
  zero: number;
  second: number;
  measured: number;
  rival: number;
  activity: number;
  duration: number;
  fps: number;
  rows: BeatRow[];
}

export interface AttackCandidate {
  attack_ms: number;
  peak_ms: number;
  level_db: number;
  place_s?: number;
}

export interface AttackReport {
  file: string;
  candidates: AttackCandidate[];
}

export interface BeatOptions {
  ffmpegBin: string;
  ffprobeBin: string;
  file: string;
  start?: number;
  seconds?: number;
  bpm?: number;
  zero?: number;
  fps?: number;
}

export interface AttackOptions {
  ffmpegBin: string;
  ffprobeBin: string;
  file: string;
  start?: number;
  seconds?: number;
  fps?: number;
  frame?: number;
}

// ── FFT (radix-2 Cooley-Tukey, cached plans) ─────────────────────────────────

interface FFTPlan {
  n: number;
  rev: Uint32Array;
  cosTable: Float64Array[];
  sinTable: Float64Array[];
}

const planCache = new Map<number, FFTPlan>();

function getPlan(n: number): FFTPlan {
  const cached = planCache.get(n);
  if (cached) return cached;
  if (n < 2 || (n & (n - 1)) !== 0) throw new Error(`beat: FFT size must be a power of two (got ${n})`);
  const bits = Math.log2(n) | 0;
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const cosTable: Float64Array[] = [];
  const sinTable: Float64Array[] = [];
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const c = new Float64Array(half);
    const s = new Float64Array(half);
    for (let k = 0; k < half; k++) {
      const angle = (2 * Math.PI * k) / len;
      c[k] = Math.cos(angle);
      s[k] = Math.sin(angle);
    }
    cosTable.push(c);
    sinTable.push(s);
  }
  const plan = { n, rev, cosTable, sinTable };
  planCache.set(n, plan);
  return plan;
}

/** In-place complex FFT; forward uses e^(-2πik/N), inverse uses e^(+2πik/N) and divides by N. */
export function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const plan = getPlan(re.length);
  const n = plan.n;
  for (let i = 0; i < n; i++) {
    const j = plan.rev[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2, stage = 0; len <= n; len <<= 1, stage++) {
    const half = len >> 1;
    const cosT = plan.cosTable[stage];
    const sinT = plan.sinTable[stage];
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const reW = cosT[k];
        const imW = inverse ? sinT[k] : -sinT[k];
        const a = i + k;
        const b = a + half;
        const tr = re[b] * reW - im[b] * imW;
        const ti = re[b] * imW + im[b] * reW;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

function nextPow2AtLeast(x: number): number {
  let n = 1;
  while (n < x) n <<= 1;
  return n;
}

/** Linear-interpolated percentile (numpy default). */
export function percentile(values: ArrayLike<number>, q: number): number {
  const sorted = Array.from(values as ArrayLike<number>).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const pos = ((sorted.length - 1) * q) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** numpy.interp(x, 0..len-1, r, right=0) with left defaulting to r[0]. */
function interpRightZero(r: Float64Array, x: number): number {
  if (x <= 0) return r[0] ?? 0;
  if (x >= r.length - 1) return 0;
  const i = Math.floor(x);
  const frac = x - i;
  return r[i] + (r[i + 1] - r[i]) * frac;
}

// ── audio decoding ───────────────────────────────────────────────────────────

async function probeChannels(ffprobeBin: string, file: string): Promise<number> {
  const raw = await execFileP(ffprobeBin, [
    "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels",
    "-of", "csv=p=0", file,
  ], 30_000);
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("beat: no audio stream");
  return trimmed === "1" ? 1 : 2;
}

/** Decode an excerpt to mono float samples (louder channel for stereo, like rhythm.decode). */
export async function decodeAudio(
  ffmpegBin: string,
  ffprobeBin: string,
  file: string,
  opts: { start?: number; seconds?: number; rate?: number } = {},
): Promise<Float32Array> {
  const rate = opts.rate ?? 16000;
  const start = opts.start ?? 0;
  const channels = await probeChannels(ffprobeBin, file);
  const args = [
    "-nostdin", "-v", "error", "-threads", "2", "-ss", String(start), "-i", file,
  ];
  if (opts.seconds !== undefined) args.push("-t", String(opts.seconds));
  args.push("-vn", "-map", "0:a:0", "-ac", String(channels), "-ar", String(rate), "-f", "f32le", "-");
  const raw = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(ffmpegBin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < 65_536) stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`beat: audio decode failed (code ${code}): ${stderr.slice(-300)}`));
      else resolve(Buffer.concat(chunks));
    });
  });
  const frames = Math.floor(raw.length / 4 / channels);
  if (!frames) throw new Error("beat: no samples in excerpt");
  const mono = new Float32Array(frames);
  if (channels === 1) {
    for (let i = 0; i < frames; i++) mono[i] = raw.readFloatLE(i * 4);
  } else {
    // Pick the louder channel (avoids phase-cancelling stereo folds).
    let sumL = 0;
    let sumR = 0;
    for (let i = 0; i < frames; i++) {
      const l = raw.readFloatLE(i * 8);
      const r = raw.readFloatLE(i * 8 + 4);
      sumL += l * l;
      sumR += r * r;
    }
    const useRight = sumR > sumL;
    for (let i = 0; i < frames; i++) mono[i] = raw.readFloatLE(i * 8 + (useRight ? 4 : 0));
  }
  let peak = 0;
  for (let i = 0; i < frames; i++) {
    const v = mono[i];
    if (!Number.isFinite(v)) throw new Error("beat: empty, silent or invalid excerpt");
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  if (peak < 1e-6) throw new Error("beat: empty, silent or invalid excerpt");
  return mono;
}

// ── features / tempo / pulse (ports of rhythm.py) ───────────────────────────

export interface FeatureResult {
  flux: Float64Array;
  kick: Float64Array;
  power: Float64Array;
}

export function extractFeatures(x: Float32Array): FeatureResult {
  const n = x.length;
  if (n < 16000 * 3) throw new Error("beat: music needs at least 3 seconds (use --fx for one-shots)");
  const frameCount = Math.floor(n / 64) + 1;
  const WIN = 512;
  const hop = 64;
  const half = 256;
  const win = new Float64Array(WIN);
  for (let i = 0; i < WIN; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
  const plan = getPlan(WIN);
  const re = new Float64Array(WIN);
  const im = new Float64Array(WIN);
  const low = new Float64Array(frameCount);
  const mid = new Float64Array(frameCount);
  const high = new Float64Array(frameCount);
  const kick = new Float64Array(frameCount);
  const power = new Float64Array(frameCount);
  const zeroLog = new Float64Array(257);
  let logPrev2: Float64Array = zeroLog; // log[j-2]
  let logPrev1: Float64Array = zeroLog; // log[j-1] (needed only as next logPrev2)
  const seg = new Float64Array(WIN);
  for (let j = 0; j < frameCount; j++) {
    const start = j * hop - half;
    let sumSq = 0;
    for (let i = 0; i < WIN; i++) {
      const idx = start + i;
      const v = idx >= 0 && idx < n ? x[idx] : 0;
      seg[i] = v;
      sumSq += v * v;
      re[i] = v * win[i];
      im[i] = 0;
    }
    power[j] = sumSq / WIN;
    fft(re, im);
    const log = new Float64Array(257);
    const ref = j >= 2 ? logPrev2 : zeroLog;
    let lSum = 0;
    let mSum = 0;
    let hSum = 0;
    let kSum = 0;
    for (let k = 0; k <= 256; k++) {
      const mag = Math.hypot(re[k], im[k]);
      log[k] = Math.log1p(2 * mag);
      if (k >= 1 && k <= 5) kSum += mag * mag;
      const d = log[k] - ref[k];
      if (d > 0) {
        if (k >= 1 && k <= 5) lSum += d;
        else if (k >= 6 && k <= 53) mSum += d;
        else if (k >= 54) hSum += d;
      }
    }
    low[j] = lSum;
    mid[j] = mSum;
    high[j] = hSum;
    kick[j] = kSum;
    logPrev2 = logPrev1;
    logPrev1 = log;
  }
  const norm = (a: Float64Array) => {
    const p = percentile(a, 98.5);
    const denom = Math.max(1e-10, p);
    const out = new Float64Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = Math.min(2, a[i] / denom);
    return out;
  };
  const nLow = norm(low);
  const nMid = norm(mid);
  const nHigh = norm(high);
  const onset = new Float64Array(frameCount);
  for (let i = 0; i < frameCount; i++) onset[i] = 0.44 * nLow[i] + 0.36 * nMid[i] + 0.2 * nHigh[i];
  const flux = new Float64Array(frameCount);
  flux[0] = 0;
  for (let i = 1; i < frameCount; i++) flux[i] = onset[i - 1];
  return { flux, kick, power };
}

export function tempoCandidates(flux: Float64Array): number[] {
  let mean = 0;
  for (let i = 0; i < flux.length; i++) mean += flux[i];
  mean /= Math.max(1, flux.length);
  const len = flux.length;
  const n = nextPow2AtLeast(len * 2 - 1);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < len; i++) re[i] = flux[i] - mean;
  fft(re, im);
  for (let i = 0; i < n; i++) {
    const p = re[i] * re[i] + im[i] * im[i];
    re[i] = p;
    im[i] = 0;
  }
  fft(re, im, true);
  const r = re.slice(0, len);
  const count = 2420; // 65.0 .. 185.95 step 0.05
  const bpms = new Float64Array(count);
  const score = new Float64Array(count);
  for (let i = 0; i < count; i++) bpms[i] = 65 + i * 0.05;
  for (let k = 1; k <= 16; k++) {
    const weight = ((k === 1 || k === 2 || k === 4 || k === 8) ? 1.5 : 0.75) / (1 + 0.055 * k);
    for (let j = 0; j < count; j++) {
      const lag = (k * (60 * HZ)) / bpms[j];
      score[j] += weight * interpRightZero(r, lag);
    }
  }
  const order = Array.from({ length: count }, (_, i) => i).sort((a, b) => score[b] - score[a] || a - b);
  const choices: number[] = [];
  for (const i of order) {
    const b = Math.round(bpms[i] * 100) / 100;
    if (choices.every((v) => Math.abs(b - v) > 2)) choices.push(b);
    if (choices.length === 3) break;
  }
  return choices;
}

export function pulseEstimate(flux: Float64Array, bpm: number, details = false): number | [number, number, number] {
  const period = 60 / bpm;
  const hist = new Float64Array(1024);
  for (let j = 0; j < flux.length; j++) {
    let p = Math.round((j / (HZ * period)) * 1024) % 1024;
    if (p < 0) p += 1024;
    hist[p] += flux[j];
  }
  const dist = new Float64Array(1024);
  const kernel = new Float64Array(1024);
  for (let k = 0; k < 1024; k++) {
    dist[k] = Math.min(k, 1024 - k) * (period / 1024);
    const z = dist[k] / 0.011;
    kernel[k] = Math.exp(-0.5 * z * z);
  }
  const hRe = new Float64Array(1024);
  hRe.set(hist);
  const hIm = new Float64Array(1024);
  fft(hRe, hIm);
  const kRe = new Float64Array(1024);
  kRe.set(kernel);
  const kIm = new Float64Array(1024);
  fft(kRe, kIm);
  const sRe = new Float64Array(1024);
  const sIm = new Float64Array(1024);
  for (let i = 0; i < 1024; i++) {
    sRe[i] = hRe[i] * kRe[i] - hIm[i] * kIm[i];
    sIm[i] = hRe[i] * kIm[i] + hIm[i] * kRe[i];
  }
  fft(sRe, sIm, true);
  const smooth = sRe;
  let peakIdx = 0;
  for (let i = 1; i < 1024; i++) if (smooth[i] > smooth[peakIdx]) peakIdx = i;
  let bestJ = 0;
  let bestVal = -Infinity;
  for (let k = 0; k < 1024; k++) {
    const rotated = smooth[(k + peakIdx) % 1024];
    if (dist[k] > 0.08 && rotated > bestVal) {
      bestVal = rotated;
      bestJ = k;
    }
  }
  const phase = (period * peakIdx) / 1024;
  const score = Math.round((bestVal / Math.max(smooth[peakIdx], 1e-12)) * 1000) / 1000;
  if (!details) return phase;
  const rival = (period * ((peakIdx + bestJ) % 1024)) / 1024;
  return [phase, score, rival];
}

function roundTo(x: number, digits: number): number {
  if (!Number.isFinite(x)) return x;
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** Detect the beat grid of an audio/video excerpt (port of rhythm.analyze). */
export async function analyzeBeatGrid(opts: BeatOptions): Promise<BeatReport> {
  const start = opts.start ?? 0;
  const fps = opts.fps ?? 30;
  if (!(Number.isFinite(start) && start >= 0 && Number.isFinite(fps) && fps > 0)) throw new Error("beat: invalid start/fps");
  if (opts.seconds !== undefined && !(Number.isFinite(opts.seconds) && opts.seconds > 0)) throw new Error("beat: --seconds must be positive");
  if (opts.bpm !== undefined && !(opts.bpm >= 30 && opts.bpm <= 300)) throw new Error("beat: --bpm must be 30..300");
  if (opts.zero !== undefined && !Number.isFinite(opts.zero)) throw new Error("beat: --zero must be finite");
  const x = await decodeAudio(opts.ffmpegBin, opts.ffprobeBin, opts.file, { start, seconds: opts.seconds, rate: 16000 });
  const { flux, kick: bass, power: energy } = extractFeatures(x);
  const guesses = tempoCandidates(flux);
  const bpm = opts.bpm ?? guesses[0];
  const pulse = pulseEstimate(flux, bpm, true) as [number, number, number];
  const [phase, second, rivalPhase] = pulse;
  const step = 60 / bpm;
  let maxEnergy = 0;
  for (let i = 0; i < energy.length; i++) if (energy[i] > maxEnergy) maxEnergy = energy[i];
  let firstIdx = 0;
  for (let i = 0; i < energy.length; i++) {
    if (energy[i] > maxEnergy * 1e-3) { firstIdx = i; break; }
  }
  const firstSignal = start + firstIdx / HZ;
  let zero = opts.zero;
  if (zero === undefined) {
    zero = start + phase;
    if (phase > step - 0.018) zero = start;
  }
  const dur = x.length / 16000;
  const firstBeat = Math.ceil((start - zero) / step - 1e-8);
  const strong = percentile(flux, 95);
  const at = (t: number) => Math.max(0, Math.min(flux.length, Math.round(t * HZ)));
  const toDb = (v: number) => roundTo(10 * Math.log10(Math.max(1e-12, v)), 1);
  let meanBass = 0;
  for (let i = 0; i < bass.length; i++) meanBass += bass[i];
  meanBass = Math.max(1e-9, meanBass / Math.max(1, bass.length));
  const rows: BeatRow[] = [];
  const lastBeat = Math.ceil((start + dur - zero) / step);
  for (let k = firstBeat; k < lastBeat; k++) {
    const t = zero + k * step - start;
    if (t >= dur || Math.round(t * fps) >= Math.round(dur * fps)) continue;
    let a = at(t - 0.055);
    let c = at(t + 0.055);
    let peak = a;
    if (c > a) {
      let best = -Infinity;
      for (let idx = a; idx < c; idx++) {
        if (flux[idx] > best) { best = flux[idx]; peak = idx; }
      }
    }
    a = at(t);
    c = at(t + step);
    if (a >= c) continue;
    let eSum = 0;
    let bSum = 0;
    for (let idx = a; idx < c; idx++) {
      eSum += energy[idx];
      bSum += bass[idx];
    }
    const nSlice = c - a;
    rows.push({
      beat: k === 0 ? 0 : k,
      source_s: roundTo(start + t, 6),
      edit_s: roundTo(t, 6),
      frame: Math.round(t * fps),
      rise_ms: roundTo((peak / HZ - t) * 1000, 0),
      attack: roundTo(flux[peak] / Math.max(1e-9, strong), 2),
      rms_db: toDb(eSum / nSlice),
      bass_db_rel: toDb(bSum / nSlice / meanBass),
    });
  }
  if (!rows.length) throw new Error("beat: the excerpt has no complete pulse at this frame rate");
  return {
    file: basename(opts.file),
    bpm,
    guesses,
    zero: roundTo(zero, 6),
    second,
    measured: roundTo(start + phase, 6),
    rival: roundTo(start + rivalPhase, 6),
    activity: roundTo(firstSignal, 6),
    duration: roundTo(dur, 6),
    fps,
    rows,
  };
}

/** One-shot attack candidates in ms (port of rhythm.take). */
export function takeCandidates(x: Float32Array): Array<[number, number, number]> {
  const len = x.length;
  const buckets = Math.ceil(len / 48);
  const p = new Float64Array(buckets * 48);
  for (let i = 0; i < len; i++) p[i] = x[i];
  const rms = new Float64Array(buckets);
  for (let i = 0; i < buckets; i++) {
    let sum = 0;
    for (let j = 0; j < 48; j++) {
      const v = p[i * 48 + j];
      sum += v * v;
    }
    rms[i] = Math.sqrt(sum / 48);
  }
  // 5 ms moving average (zero-padded both sides)
  const sm = new Float64Array(buckets);
  for (let i = 0; i < buckets; i++) {
    let sum = 0;
    for (let j = i - 2; j <= i + 2; j++) if (j >= 0 && j < buckets) sum += rms[j];
    sm[i] = sum / 5;
  }
  // previous 20 ms average ending 5 ms before the current bucket (zero-padded start)
  const prev = new Float64Array(buckets);
  for (let i = 0; i < buckets; i++) {
    let sum = 0;
    for (let m = i - 24; m <= i - 5; m++) if (m >= 0 && m < buckets) sum += sm[m];
    prev[i] = sum / 20;
  }
  const attack = new Float64Array(buckets);
  let maxAttack = 0;
  for (let i = 0; i < buckets; i++) {
    const d = sm[i] - prev[i];
    if (d > 0) attack[i] = d;
    if (attack[i] > maxAttack) maxAttack = attack[i];
  }
  if (!(maxAttack > 0)) return [];
  const order = Array.from({ length: buckets }, (_, i) => i).sort((a, b) => attack[b] - attack[a] || a - b);
  const peaks: number[] = [];
  for (const i of order) {
    if (attack[i] < 0.08 * maxAttack || peaks.length >= 10) break;
    if (peaks.some((k) => Math.abs(i - k) < 65)) continue;
    peaks.push(i);
  }
  peaks.sort((a, b) => a - b);
  const result: Array<[number, number, number]> = [];
  for (const i of peaks) {
    const stop = Math.min(len, (i + 49) * 48);
    const startIdx = Math.max(0, (i - 5) * 48);
    let body = startIdx;
    let bestAbs = -1;
    for (let idx = startIdx; idx < stop; idx++) {
      const a = Math.abs(x[idx]);
      if (a > bestAbs) { bestAbs = a; body = idx; }
    }
    let j = i;
    let bestR = -1;
    for (let idx = i; idx < Math.min(buckets, i + 10); idx++) {
      if (rms[idx] > bestR) { bestR = rms[idx]; j = idx; }
    }
    const gate = 0.095 * rms[j];
    const floorJ = Math.max(0, i - 26);
    while (j > floorJ && rms[j - 1] >= gate) j--;
    let onsetIdx = 0;
    for (let idx = 0; idx < 48; idx++) {
      if (Math.abs(p[j * 48 + idx]) >= gate) { onsetIdx = idx; break; }
    }
    const onset = j * 48 + onsetIdx;
    result.push([
      roundTo(onset / 48, 2),
      roundTo(body / 48, 2),
      roundTo(20 * Math.log10(Math.max(1e-9, Math.abs(x[body]))), 1),
    ]);
  }
  return result;
}

export async function analyzeAttackCandidates(opts: AttackOptions): Promise<AttackReport> {
  const start = opts.start ?? 0;
  const fps = opts.fps ?? 30;
  if (!(Number.isFinite(start) && start >= 0 && Number.isFinite(fps) && fps > 0)) throw new Error("beat: invalid start/fps");
  if (opts.seconds !== undefined && !(Number.isFinite(opts.seconds) && opts.seconds > 0)) throw new Error("beat: --seconds must be positive");
  if (opts.frame !== undefined && !(Number.isInteger(opts.frame) && opts.frame >= 0)) throw new Error("beat: --frame must be a non-negative integer");
  const x = await decodeAudio(opts.ffmpegBin, opts.ffprobeBin, opts.file, { start, seconds: opts.seconds, rate: 48000 });
  const found = takeCandidates(x);
  const candidates: AttackCandidate[] = found.map(([attackMs, peakMs, levelDb]) => {
    const c: AttackCandidate = { attack_ms: attackMs, peak_ms: peakMs, level_db: levelDb };
    if (opts.frame !== undefined) c.place_s = roundTo(opts.frame / fps - attackMs / 1000, 6);
    return c;
  });
  return { file: basename(opts.file), candidates };
}

/** CSV rows for the beat table (same columns as rhythm.py timing.csv). */
export function beatsCsv(report: BeatReport): string {
  const header = "beat,source_s,edit_s,frame,rise_ms,attack,rms_db,bass_db_rel";
  const lines = report.rows.map((r) => `${r.beat},${r.source_s},${r.edit_s},${r.frame},${r.rise_ms},${r.attack},${r.rms_db},${r.bass_db_rel}`);
  return [header, ...lines].join("\n") + "\n";
}
