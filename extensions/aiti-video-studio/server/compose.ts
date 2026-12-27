/**
 * compose — the ffmpeg export pipeline (Argo-parity feature set).
 *
 * Pass A (composite): normalise/fps → camera zoompan (post-export marks) → scene
 * transitions (split+trim+fade+concat, duration preserving) → Screen-Studio frame
 * (padding/rounded corners/shadow/background) → narration + music mix (loudnorm + optional
 * BGM ducking under narration) →
 * high-quality intermediate.
 * Pass B (final): optional speed ramp (gap compression + per-step playbackSpeed,
 * video AND audio), subtitle burn (remapped timeline), CAS sharpen, chapter metadata,
 * BT.709 / aq-mode=3 encode with hardware encoder auto-detection.
 * Then optional extra formats: 9:16 / 1:1 blur-fill and palette-optimised GIF.
 *
 * Pure helpers (SRT/VTT/chapters/speed segments/remap/camera/transition strings) are
 * exported for unit tests; every ffmpeg invocation is argv-based (never a shell).
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { hasEncoder, hasFilter, probeAverageColor, probeDuration, probeVideoEncoder, resolveBin, spawnP, type VideoEncoderInfo } from "./tools.ts";
import { verifyVideo, verifyReportSection } from "./verify.ts";
import { analyzePace, attachPaceContext, paceReportSection } from "./pace.ts";
import { iso6392Tag } from "../shared/languages.ts";

/** Output audio sample rate: AAC 48 kHz (web-master standard, matches `verify --web`). */
const AUDIO_RATE = 48000;

/** A soft subtitle track muxed into the MP4: clean SRT file + optional ISO 639-2 tag. */
export interface SubtitleTrackInput {
  /** SRT path relative to runDir (clean cues, no ASS placement tags). */
  srtFile: string;
  /** BCP-47 language; mapped to ISO 639-2 for the MP4 stream tag (omit = und). */
  language?: string;
}

export interface TimelineStepRow {
  index: number;
  action: string;
  tStart: number;
  tEnd: number;
  narration?: string;
  narrationAudio?: string;
  narrationDur?: number;
}

export interface NarrationRow {
  mp3: string;
  /** Already lead-corrected (video time). */
  tStartMs: number;
  durMs: number;
  text: string;
}

export interface CameraMark {
  index?: number;
  tStart: number;
  tEnd: number;
  box: { x: number; y: number; width: number; height: number };
  scale: number;
  durationMs: number;
  holdMs: number;
}

export interface SpeedStep { tStartMs: number; tEndMs: number; speed: number }
export interface SpeedSegment { startMs: number; endMs: number; speed: number }

export interface CheckGateStat { ok: number; fail: number; ms: number; retries: number }
/** guard/expect outcomes aggregated by the server from runner check events. */
export interface CheckStats {
  byStep: Record<string, { action?: string; pre?: CheckGateStat; post?: CheckGateStat; fixes?: number }>;
  byKind: Record<string, CheckGateStat>;
  fixes: number;
  retries: number;
}

export interface ComposeInput {
  runDir: string;
  /** Project id (report header / metadata). */
  projectId?: string;
  /** Active narration/subtitle language (BCP-47). */
  language?: string;
  videoFile: string;
  videoDurationMs: number;
  /** Output canvas (CSS-pixel viewport size). Captured frames may be 2x supersampled. */
  outWidth: number;
  outHeight: number;
  fps: number;
  crf: number;
  preset: string;
  fontName?: string;
  subtitleStyle?: string;
  subtitleFontSize?: number;
  /** Drop a cue-final full stop from subtitle display text (SRT/VTT/burn); audio unchanged. */
  stripTrailingPeriod?: boolean;
  /** tStartMs values must already be lead-corrected by the caller. */
  narrations: NarrationRow[];
  /** false = do not burn subtitle cues into the picture (desktop overlay capture or subtitle.mode:"off"). */
  burnSubtitles?: boolean;
  /** Static per-step subtitle cues (no TTS audio), already lead-corrected. */
  staticSubtitles?: Array<{ text: string; tStartMs: number; durMs: number }>;
  /** Per-step source audio (media kind:audio), already lead-corrected. */
  mediaAudio?: Array<{ file: string; tStartMs: number; durMs: number; volume: number }>;
  /** Desktop system audio (PulseAudio monitor), mixed from t=0. */
  systemAudio?: { file: string; volume?: number } | null;
  chapters?: Array<{ title: string; tStartMs: number }>;
  transitions?: { type: string; durationMs: number } | null;
  /** Transition boundaries in video ms (pre-speed-ramp). */
  boundaries?: number[];
  camera?: CameraMark[];
  speedRamp?: { gapSpeed?: number; minGapMs?: number; steps?: SpeedStep[] } | null;
  audio?: { loudnorm?: boolean; musicAbs?: string; musicVolume?: number; duck?: boolean | AudioDuckOptions | null; musicCredit?: string; musicTerms?: string } | null;
  frame?: { padding?: number; borderRadius?: number; shadow?: number; background?: { type?: string; value?: string } } | null;
  sharpen?: false | { strength?: number };
  motionBlur?: boolean | { intensity?: number } | null;
  formats?: string[];
  /** false = do not mux mov_text soft subtitle tracks into final.mp4 (default: embed). */
  embedSubtitles?: boolean;
  /** Descriptive MP4 metadata atoms; written only when explicitly provided (no auto-fill). */
  metadata?: { title?: string; artist?: string; description?: string; comment?: string; copyright?: string };
  /** Extra per-language subtitle rows (video-time, pre-ramp) muxed as additional mov_text tracks. */
  subtitleI18nRows?: Record<string, Array<{ text: string; tStartMs: number; durMs: number }>>;
  /** guard/expect outcomes from the run (rendered in report.md). */
  checkStats?: CheckStats;
  /** Logical-pause time already cut out of this video (report wording). */
  gapsDeductedMs?: number;
  gpu?: boolean;
  ffmpegBin: string;
  onLog?: (msg: string) => void;
}

export interface ComposeMeta {
  srtFile: string;
  vttFile: string;
  outFile: string;
  videoDurationMs: number;
  outputDurationMs: number;
  audioEndMs: number;
  warnings: string[];
  composedAt: string;
  encoder: string;
  speedRampApplied: boolean;
  transitions: number;
  cameraMoves: number;
  chapters: number;
  formats: string[];
  /** Languages of the mov_text tracks embedded in final.mp4 (empty = none). */
  embeddedSubtitleTracks: string[];
  reportFile?: string;
  waveformFile?: string;
  /** Decoded export verification report (verify.json in the run dir). */
  verifyFile?: string;
  /** Editorial pace review (pace.json in the run dir). */
  paceFile?: string;
}

export interface AudioDuckOptions {
  /** Attenuation in dB while narration is active (default 8, range 1..30). */
  db?: number;
  /** Attack ramp before a narration cue starts (ms, default 120). */
  attackMs?: number;
  /** Release ramp after a narration cue ends (ms, default 260). */
  releaseMs?: number;
}

export interface ResolvedDuck {
  db: number;
  attackMs: number;
  releaseMs: number;
}

export interface LoudnormMeasurement {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

/** Normalize output.audio.duck (true | {db, attackMs, releaseMs}) into concrete values. */
export function resolveDuckOptions(duck: boolean | AudioDuckOptions | null | undefined): ResolvedDuck | null {
  if (!duck) return null;
  const cfg = typeof duck === "object" ? duck : {};
  const clamp = (v: unknown, fallback: number, lo: number, hi: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
  };
  return {
    db: clamp(cfg.db, 8, 1, 30),
    attackMs: clamp(cfg.attackMs, 120, 5, 2000),
    releaseMs: clamp(cfg.releaseMs, 260, 5, 5000),
  };
}

/**
 * Volume expression for BGM ducking under narration windows, usable as
 * `volume=volume='EXPR':eval=frame` (0..1 multiplier with the base volume folded in).
 * Each interval contributes a trapezoid: attack ramp before the start, full duck through
 * the cue, release ramp after the end. Overlapping cues clamp to the full duck depth.
 */
export function buildDuckVolumeExpr(
  intervals: Array<{ start: number; end: number }>,
  baseVolume: number,
  duck: ResolvedDuck,
  durationSec: number,
): string | null {
  const f = (x: number) => x.toFixed(3);
  const atk = duck.attackMs / 1000;
  const rel = duck.releaseMs / 1000;
  const depth = 1 - 10 ** (-duck.db / 20);
  const terms: string[] = [];
  for (const raw of intervals) {
    const start = Math.max(0, Math.min(durationSec, Number(raw.start)));
    const end = Math.max(start, Math.min(durationSec, Number(raw.end)));
    if (!(end > start)) continue;
    const a1 = start - atk;
    terms.push(`(min(1, max(0, (t - (${f(a1)})) / ${f(atk)})) - min(1, max(0, (t - (${f(end)})) / ${f(rel)})))`);
  }
  if (!terms.length) return null;
  const bump = terms.length === 1 ? terms[0] : `min(1, ${terms.join(" + ")})`;
  return `${f(Math.max(0, Math.min(1, baseVolume)))} * (1 - ${f(depth)} * ${bump})`;
}

/**
 * Measure the pass-A mix for a linear (two-pass) EBU R128 loudnorm. Returns null
 * when the mix is silent or unmeasurable so the caller can skip normalization.
 */
export async function measureLoudnorm(ffmpegBin: string, file: string): Promise<LoudnormMeasurement | null> {
  const r = await spawnP(ffmpegBin, [
    "-hide_banner", "-nostats", "-nostdin", "-i", file, "-map", "0:a:0",
    "-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-",
  ], { timeoutMs: 10 * 60_000 });
  if (r.code !== 0) return null;
  const start = r.stderr.lastIndexOf("{");
  const end = r.stderr.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let data: Record<string, unknown>;
  try { data = JSON.parse(r.stderr.slice(start, end + 1)) as Record<string, unknown>; } catch { return null; }
  const keys = ["input_i", "input_tp", "input_lra", "input_thresh", "target_offset"] as const;
  for (const key of keys) {
    const v = Number(data[key]);
    if (!Number.isFinite(v)) return null;
  }
  return {
    input_i: String(data.input_i),
    input_tp: String(data.input_tp),
    input_lra: String(data.input_lra),
    input_thresh: String(data.input_thresh),
    target_offset: String(data.target_offset),
  };
}

/** Second-pass linear loudnorm filter built from measured values (EBU R128 -16 LUFS, -1.5 dBTP). */
export function loudnormSecondPassFilter(m: LoudnormMeasurement): string {
  return `loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
}

// ── subtitles ────────────────────────────────────────────────────────────────

export function srtTime(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  const h = Math.floor(t / 3600000);
  const m = Math.floor((t % 3600000) / 60000);
  const s = Math.floor((t % 60000) / 1000);
  const mm = String(t % 1000).padStart(3, "0");
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${mm}`;
}

/** Build an SRT document from timeline rows that carry narration.
 *  `stripTrailingPeriod` drops a cue-final full stop (subtitle style, display only). */
export function buildSrt(rows: TimelineStepRow[], stripTrailingPeriod = false): string {
  const parts: string[] = [];
  let n = 0;
  for (const r of rows) {
    if (!r.narration || r.narrationDur === undefined) continue;
    const start = r.tStart;
    const end = r.tStart + r.narrationDur;
    if (end <= start) continue;
    n++;
    const text = cleanSubtitleText(r.narration, stripTrailingPeriod);
    parts.push(`${n}\n${srtTime(start)} --> ${srtTime(end)}\n${text}`);
  }
  return parts.length ? parts.join("\n\n") + "\n" : "";
}

/** One-line subtitle text; optionally drops a trailing full stop (。 / ． / .).
 *  A trailing ellipsis ("...") is kept: only a lone final period is removed. */
export function cleanSubtitleText(text: string, stripTrailingPeriod = false): string {
  const flat = String(text).replace(/\s*\n\s*/g, " ").trim();
  if (!stripTrailingPeriod) return flat;
  return flat.replace(/[。．]\s*$/, "").replace(/(?<!\.)\.\s*$/, "");
}

function vttTime(ms: number): string {
  return srtTime(ms).replace(",", ".");
}

/** Build a WebVTT document (same cues as the SRT; external players / web playback). */
export function buildVtt(rows: TimelineStepRow[], stripTrailingPeriod = false): string {
  const parts: string[] = ["WEBVTT", ""];
  let n = 0;
  for (const r of rows) {
    if (!r.narration || r.narrationDur === undefined) continue;
    const start = r.tStart;
    const end = r.tStart + r.narrationDur;
    if (end <= start) continue;
    n++;
    const text = cleanSubtitleText(r.narration, stripTrailingPeriod);
    parts.push(`${n}`, `${vttTime(start)} --> ${vttTime(end)}`, text, "");
  }
  return parts.length > 2 ? parts.join("\n") : "WEBVTT\n";
}

/** ffmetadata chapter document (`;FFMETADATA1`), one chapter per narration cue. */
/**
 * report.md section for guard/expect outcomes: per-step gate table + totals by
 * kind. Pure so it can be unit-tested; returns "" when the run had no gates.
 */
export function renderCheckSection(stats: CheckStats | undefined): string {
  if (!stats) return "";
  const rows = Object.entries(stats.byStep || {}).sort((a, b) => Number(a[0]) - Number(b[0]));
  const kinds = Object.entries(stats.byKind || {}).sort((a, b) => (b[1].ok + b[1].fail) - (a[1].ok + a[1].fail));
  if (!rows.length && !kinds.length) return "";
  const cell = (g?: CheckGateStat) => !g || g.ok + g.fail === 0 ? "–" : g.fail ? `❌ ${g.ok}/${g.ok + g.fail}` : `✅ ${g.ok}/${g.ok + g.fail}`;
  const totals = (phase: "pre" | "post") => rows.reduce((acc, [, row]) => {
    const g = row[phase];
    if (g) { acc.ok += g.ok; acc.fail += g.fail; }
    return acc;
  }, { ok: 0, fail: 0 });
  const pct = (g: { ok: number; fail: number }) => g.ok + g.fail ? `${Math.round((g.ok / (g.ok + g.fail)) * 100)}%` : "–";
  const pre = totals("pre");
  const post = totals("post");
  const lines = [
    "## Recording check gates", "",
    `- guard: ${pre.ok}/${pre.ok + pre.fail} (${pct(pre)}) · expect: ${post.ok}/${post.ok + post.fail} (${pct(post)}) · retries: ${stats.retries || 0} · ai-fixes: ${stats.fixes || 0}`,
    "",
    "| step | action | guard | expect | fixes |",
    "|---|---|---|---|---|",
    ...rows.slice(0, 200).map(([k, row]) => `| ${Number(k) + 1} | ${row.action || "?"} | ${cell(row.pre)} | ${cell(row.post)} | ${row.fixes || ""} |`),
  ];
  if (rows.length > 200) lines.push(`| … | ${rows.length - 200} more step(s) | | | |`);
  if (kinds.length) lines.push("", `By kind: ${kinds.map(([kind, g]) => `${kind} ${g.ok}/${g.ok + g.fail}`).join(" · ")}`);
  return lines.join("\n") + "\n";
}

/**
 * Subtitle/narration reading-speed warnings. CJK text is measured in characters per
 * second (space-delimited word counts do not apply to Chinese); Latin text in words
 * per second. Defaults: 5.5 CJK chars/s, 4.5 words/s.
 */
export function subtitleReadingWarnings(cues: Array<{ text: string; tStartMs: number; durMs: number }>, limits: { cjkRate?: number; wordRate?: number } = {}): string[] {
  const cjkLimit = limits.cjkRate ?? 5.5;
  const wordLimit = limits.wordRate ?? 4.5;
  const out: string[] = [];
  for (const cue of cues) {
    const durSec = Math.max(0, Number(cue.durMs) || 0) / 1000;
    if (!durSec) continue;
    const text = String(cue.text || "").replace(/\{\\an\d+\}/g, "").trim();
    if (!text) continue;
    const cjk = (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) || []).length;
    const words = (text.match(/[A-Za-z0-9][A-Za-z0-9'’-]*/g) || []).length;
    const reasons: string[] = [];
    if (cjk >= 2 && cjk / durSec > cjkLimit) reasons.push(`${(cjk / durSec).toFixed(1)} CJK chars/s > ${cjkLimit}`);
    if (words >= 2 && words / durSec > wordLimit) reasons.push(`${(words / durSec).toFixed(1)} words/s > ${wordLimit}`);
    if (reasons.length) {
      const flat = text.replace(/\s+/g, " ");
      const excerpt = flat.length > 32 ? `${flat.slice(0, 31)}…` : flat;
      out.push(`subtitle reading speed too fast for "${excerpt}" (${reasons.join("; ")}) — shorten the line or give it more time`);
    }
  }
  return out;
}

export function buildChapters(rows: Array<{ title: string; tStartMs: number }>, totalMs: number): string {
  const sorted = rows.filter((r) => r.tStartMs >= 0 && r.tStartMs < totalMs).sort((a, b) => a.tStartMs - b.tStartMs);
  if (!sorted.length) return "";
  const lines = [";FFMETADATA1"];
  for (let i = 0; i < sorted.length; i++) {
    const start = Math.round(sorted[i].tStartMs);
    const end = Math.round(i < sorted.length - 1 ? sorted[i + 1].tStartMs : totalMs);
    if (end <= start) continue;
    lines.push("", "[CHAPTER]", "TIMEBASE=1/1000", `START=${start}`, `END=${end}`, `title=${String(sorted[i].title).replace(/[\r\n]+/g, " ")}`);
  }
  return lines.length > 1 ? lines.join("\n") + "\n" : "";
}

// ── speed ramp ───────────────────────────────────────────────────────────────

/**
 * Build speed segments covering [0, totalMs): step spans keep their own playbackSpeed,
 * inter-step gaps use `gapSpeed` when longer than `minGapMs`. Returns [] when nothing
 * would change (all speeds 1) so the caller can skip the ramp pass entirely.
 */
export function planSpeedSegments(steps: SpeedStep[], totalMs: number, cfg: { gapSpeed?: number; minGapMs?: number } | null | undefined): SpeedSegment[] {
  const gapSpeed = Math.max(1, Number(cfg?.gapSpeed) || 1);
  const minGap = Math.max(0, Number(cfg?.minGapMs) ?? 500);
  const sanitized = (steps || [])
    .filter((s) => Number.isFinite(s.tStartMs) && Number.isFinite(s.tEndMs) && s.tEndMs > s.tStartMs)
    .map((s) => ({ tStartMs: Math.max(0, s.tStartMs), tEndMs: Math.min(totalMs, s.tEndMs), speed: Math.max(0.25, Math.min(4, Number(s.speed) || 1)) }))
    .filter((s) => s.tEndMs > s.tStartMs)
    .sort((a, b) => a.tStartMs - b.tStartMs);
  if (gapSpeed <= 1 && sanitized.every((s) => s.speed === 1)) return [];
  const raw: SpeedSegment[] = [];
  let cursor = 0;
  const gapFor = (len: number) => (gapSpeed > 1 && len >= minGap ? gapSpeed : 1);
  for (const st of sanitized) {
    if (st.tStartMs > cursor) raw.push({ startMs: cursor, endMs: st.tStartMs, speed: gapFor(st.tStartMs - cursor) });
    raw.push({ startMs: st.tStartMs, endMs: st.tEndMs, speed: st.speed });
    cursor = Math.max(cursor, st.tEndMs);
  }
  if (totalMs > cursor) raw.push({ startMs: cursor, endMs: totalMs, speed: gapFor(totalMs - cursor) });
  // merge adjacent segments with identical speed
  const merged: SpeedSegment[] = [];
  for (const seg of raw) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(prev.speed - seg.speed) < 1e-6 && Math.abs(prev.endMs - seg.startMs) < 1) prev.endMs = seg.endMs;
    else merged.push({ ...seg });
  }
  if (merged.every((s) => s.speed === 1)) return [];
  return merged;
}

/** Remap a source timestamp (ms) through the speed segments. */
export function remapTimeMs(timeMs: number, segments: SpeedSegment[]): number {
  if (!segments.length) return Math.max(0, Math.round(timeMs));
  let out = 0;
  for (const seg of segments) {
    const len = seg.endMs - seg.startMs;
    if (timeMs >= seg.endMs) { out += len / seg.speed; continue; }
    if (timeMs > seg.startMs) out += (timeMs - seg.startMs) / seg.speed;
    return Math.round(out);
  }
  return Math.round(out + (timeMs - segments[segments.length - 1].endMs) / segments[segments.length - 1].speed);
}

function atempoChain(speed: number): string {
  const parts: string[] = [];
  let remaining = speed;
  while (remaining > 100) { parts.push("atempo=100"); remaining /= 100; }
  while (remaining < 0.5) { parts.push("atempo=0.5"); remaining /= 0.5; }
  parts.push(`atempo=${remaining.toFixed(4)}`);
  return parts.join(",");
}

/** Build the split/trim/setpts/atempo/concat filter for the ramp pass. */
export function buildSpeedRampFilter(segments: SpeedSegment[], fps = 30): string | null {
  if (!segments.length || segments.every((s) => s.speed === 1)) return null;
  const parts: string[] = [];
  const vLabels: string[] = [];
  const aLabels: string[] = [];
  segments.forEach((seg, i) => {
    const start = (seg.startMs / 1000).toFixed(4);
    const end = (seg.endMs / 1000).toFixed(4);
    parts.push(`[0:v]trim=start=${start}:end=${end},setpts=PTS-STARTPTS[sr_v${i}]`);
    parts.push(`[0:a]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS[sr_a${i}]`);
    if (Math.abs(seg.speed - 1) > 1e-6) {
      parts.push(`[sr_v${i}]setpts=${(1 / seg.speed).toFixed(6)}*PTS[sr_vs${i}]`);
      parts.push(`[sr_a${i}]${atempoChain(seg.speed)}[sr_as${i}]`);
      vLabels.push(`[sr_vs${i}]`);
      aLabels.push(`[sr_as${i}]`);
    } else {
      vLabels.push(`[sr_v${i}]`);
      aLabels.push(`[sr_a${i}]`);
    }
  });
  const n = segments.length;
  const interleaved = vLabels.map((v, i) => `${v}${aLabels[i]}`).join("");
  parts.push(`${interleaved}concat=n=${n}:v=1:a=1[sr_vout][sr_aout]`);
  void fps;
  return parts.join(";");
}

// ── transitions ──────────────────────────────────────────────────────────────

/**
 * Video-only fade/warp transitions at scene boundaries. Duration preserving: each
 * segment fades out into the next segment's fade-in (split → trim → fade → concat),
 * which is the only reliable way to apply multiple fades to one stream.
 * Wipes use time-gated drawboxes instead (no concat needed).
 */
export function buildTransitionChain(label: string, boundariesMs: number[], totalMs: number, type: string, durationMs: number, fps = 30): string | null {
  const boundaries = boundariesMs
    .map((b) => b / 1000)
    .filter((b) => b > 0.25 && b < totalMs / 1000 - 0.25)
    .sort((a, b) => a - b);
  if (!boundaries.length) return null;
  // ffmpeg-native "shader-lite" pack: duration-preserving, time-gated full-frame effects
  // (substitutes Argo's WebGL pre-render pipeline without a second browser pass)
  if (type === "flash-white" || type === "chromatic" || type === "glitch") {
    const win = type === "flash-white" ? 0.09 : type === "chromatic" ? 0.14 : 0.18;
    const enable = boundaries
      .map((b) => `between(t\\,${(b - win).toFixed(3)}\\,${(b + win).toFixed(3)})`)
      .join("+");
    if (type === "flash-white") return `[${label}]drawbox=x=0:y=0:w=iw:h=ih:color=white@0.88:t=fill:enable='${enable}'[vtr]`;
    if (type === "chromatic") return `[${label}]rgbashift=rh=12:bh=-12:enable='${enable}'[vtr]`;
    return `[${label}]noise=alls=22:allf=t+u:enable='${enable}',rgbashift=rh=7:bh=-7:enable='${enable}'[vtr]`;
  }
  const half = Math.max(0.05, durationMs / 2000);
  if (type === "wipe-left" || type === "wipe-right") {
    const parts: string[] = [];
    for (const b of boundaries) {
      const coverStart = b - half;
      const revealEnd = b + half;
      const cover = `if(between(t\\,${coverStart.toFixed(3)}\\,${b.toFixed(3)})\\,(t-${coverStart.toFixed(3)})/${half.toFixed(3)}*iw\\,0)`;
      const reveal = `if(between(t\\,${b.toFixed(3)}\\,${revealEnd.toFixed(3)})\\,(1-(t-${b.toFixed(3)})/${half.toFixed(3)})*iw\\,0)`;
      if (type === "wipe-left") {
        parts.push(`drawbox=x='iw-if(between(t\\,${coverStart.toFixed(3)}\\,${b.toFixed(3)})\\,(t-${coverStart.toFixed(3)})/${half.toFixed(3)}*iw\\,0)':y=0:w='${cover}':h=ih:color=black:t=fill`);
        parts.push(`drawbox=x=0:y=0:w='${reveal}':h=ih:color=black:t=fill`);
      } else {
        parts.push(`drawbox=x=0:y=0:w='${cover}':h=ih:color=black:t=fill`);
        parts.push(`drawbox=x='iw-if(between(t\\,${b.toFixed(3)}\\,${revealEnd.toFixed(3)})\\,(1-(t-${b.toFixed(3)})/${half.toFixed(3)})*iw\\,0)':y=0:w='${reveal}':h=ih:color=black:t=fill`);
      }
    }
    return `[${label}]${parts.join(",")}[vtr]`;
  }
  const isDissolve = type === "dissolve";
  if (isDissolve) {
    // True crossfade at every boundary (xfade), duration preserving: each segment is
    // extended d/2 past its boundary so neighbours overlap by exactly d, and xfade
    // consumes d per boundary. The old fade-out/fade-in pair dipped through black.
    const totalSec = totalMs / 1000;
    const fpsS = 1 / Math.max(10, fps);
    const gaps = boundaries.map((b, i) => (i === 0 ? b : b - boundaries[i - 1]));
    gaps.push(totalSec - boundaries[boundaries.length - 1]);
    const d = Math.max(fpsS, Math.min(durationMs / 1000, ...gaps));
    const half = d / 2;
    const n = boundaries.length + 1;
    const parts: string[] = [];
    parts.push(`[${label}]split=${n}${Array.from({ length: n }, (_, i) => `[vs${i}]`).join("")}`);
    const lens: number[] = [];
    for (let i = 0; i < n; i++) {
      const start = i === 0 ? 0 : Math.max(0, boundaries[i - 1] - half);
      const end = i === n - 1 ? null : Math.min(totalSec, boundaries[i] + half);
      lens.push((end ?? totalSec) - start);
      parts.push(`[vs${i}]trim=start=${start.toFixed(4)}${end !== null ? `:end=${end.toFixed(4)}` : ""},setpts=PTS-STARTPTS[sd${i}]`);
    }
    let acc = lens[0];
    let prev = "sd0";
    for (let i = 1; i < n; i++) {
      const out = i === n - 1 ? "vtr" : `xd${i}`;
      const offset = Math.max(0, acc - d);
      parts.push(`[${prev}][sd${i}]xfade=transition=fade:duration=${d.toFixed(4)}:offset=${offset.toFixed(4)}[${out}]`);
      acc = acc + lens[i] - d;
      prev = out;
    }
    return parts.join(";");
  }
  const fadeDur = half;
  const frameSec = 1 / Math.max(10, fps);
  const n = boundaries.length + 1;
  const parts: string[] = [];
  parts.push(`[${label}]split=${n}${Array.from({ length: n }, (_, i) => `[vs${i}]`).join("")}`);
  for (let i = 0; i < n; i++) {
    const start = i === 0 ? 0 : boundaries[i - 1];
    const end = i < boundaries.length ? boundaries[i] : null;
    let chain = `[vs${i}]trim=start=${start.toFixed(4)}${end !== null ? `:end=${end.toFixed(4)}` : ""},setpts=PTS-STARTPTS`;
    if (end !== null) {
      const segDur = Math.max(0, end - start);
      const fadeEnd = Math.max(0, segDur - frameSec);
      const eff = Math.min(fadeDur, fadeEnd);
      if (eff > 0) chain += `,fade=t=out:st=${Math.max(0, fadeEnd - eff).toFixed(4)}:d=${eff.toFixed(4)}`;
    }
    if (i > 0) chain += `,fade=t=in:st=0:d=${fadeDur.toFixed(4)}`;
    parts.push(`${chain}[vt${i}]`);
  }
  parts.push(`${Array.from({ length: n }, (_, i) => `[vt${i}]`).join("")}concat=n=${n}:v=1:a=0[vtr]`);
  return parts.join(";");
}

// ── camera moves (post-export zoompan) ──────────────────────────────────────

function easeOut(p: string): string {
  return `(1-pow(1-(${p})\\,3))`;
}

/**
 * Build the zoompan filter for camera marks. Input is upscaled 2x before the zoom so
 * the synthesized crop has headroom (no integer-pixel jitter / soft edges); the focus
 * moves are time-gated with nested `if(between(in_time,...))` chains.
 */
export function buildCameraFilter(moves: CameraMark[], outWidth: number, outHeight: number, fps = 30): string | null {
  const valid = (moves || []).filter((m) => Number(m.scale) > 1.001 && m.tEnd > m.tStart);
  if (!valid.length) return null;
  const IW = outWidth * 2;
  const IH = outHeight * 2;
  const wins = valid.map((m) => {
    const t0 = Math.max(0, m.tStart) / 1000;
    const d = Math.max(0.1, (Number(m.durationMs) || 900) / 1000);
    const hold = Math.max(0, (Number(m.holdMs) || 0) / 1000);
    return { t0, t1: t0 + d, t2: t0 + d + hold, t3: t0 + d + hold + d };
  });
  const scaleOf = (i: number) => Math.max(1.001, Math.min(4, Number(valid[i].scale) || 1.35));
  const zPart = (i: number, phase: 0 | 1 | 2): string => {
    const s = scaleOf(i);
    const w = wins[i];
    if (phase === 1) return `${s}`;
    if (phase === 0) {
      const p = `(in_time-${w.t0.toFixed(3)})/${Math.max(0.001, w.t1 - w.t0).toFixed(3)}`;
      return `1+(${s}-1)*${easeOut(p)}`;
    }
    const p = `(in_time-${w.t2.toFixed(3)})/${Math.max(0.001, w.t3 - w.t2).toFixed(3)}`;
    return `1+(${s}-1)*(1-${easeOut(p)})`;
  };
  // zoom must interpolate inside each window, so build it phase by phase (not via nest)
  let zoom = "1";
  for (let i = valid.length - 1; i >= 0; i--) {
    const w = wins[i];
    const inner = zoom;
    const outSeg = `if(between(in_time\\,${w.t2.toFixed(3)}\\,${w.t3.toFixed(3)})\\,${zPart(i, 2)}\\,${inner})`;
    zoom = w.t2 > w.t1
      ? `if(between(in_time\\,${w.t0.toFixed(3)}\\,${w.t1.toFixed(3)})\\,${zPart(i, 0)}\\,if(between(in_time\\,${w.t1.toFixed(3)}\\,${w.t2.toFixed(3)})\\,${zPart(i, 1)}\\,${outSeg}))`
      : `if(between(in_time\\,${w.t0.toFixed(3)}\\,${w.t3.toFixed(3)})\\,${zPart(i, 0)}\\,${inner})`;
  }
  const clampX = (cx: string) => `clip(${cx}-${(IW / 2).toFixed(2)}/(${zoom})\\,0\\,${IW}-${IW}/(${zoom}))`;
  const clampY = (cy: string) => `clip(${cy}-${(IH / 2).toFixed(2)}/(${zoom})\\,0\\,${IH}-${IH}/(${zoom}))`;
  let xExpr = `${(IW / 2).toFixed(2)}-${(IW / 2).toFixed(2)}/(${zoom})`;
  let yExpr = `${(IH / 2).toFixed(2)}-${(IH / 2).toFixed(2)}/(${zoom})`;
  for (let i = 0; i < valid.length; i++) {
    const w = wins[i];
    const cx = Math.max(0, Math.min(IW, (valid[i].box.x + valid[i].box.width / 2) * 2)).toFixed(2);
    const cy = Math.max(0, Math.min(IH, (valid[i].box.y + valid[i].box.height / 2) * 2)).toFixed(2);
    const prevX = xExpr, prevY = yExpr;
    xExpr = `if(between(in_time\\,${w.t0.toFixed(3)}\\,${w.t3.toFixed(3)})\\,${clampX(cx)}\\,${prevX})`;
    yExpr = `if(between(in_time\\,${w.t0.toFixed(3)}\\,${w.t3.toFixed(3)})\\,${clampY(cy)}\\,${prevY})`;
  }
  return `scale=iw*2:ih*2:flags=lanczos,zoompan=z='${zoom}':x='${xExpr}':y='${yExpr}':d=1:s=${outWidth}x${outHeight}:fps=${fps},setpts=N/FRAME_RATE/TB`;
}

// ── subtitle style ──────────────────────────────────────────────────────────

export function subtitleStyleFor(style: string | undefined, fontName: string, fontSize?: number): string {
  const size = Number(fontSize) || 22;
  const base = `FontName=${fontName},FontSize=${size},PrimaryColour=&H00FFFFFF,Spacing=0.4`;
  switch (style) {
    case "bottom-box":
      return `${base},BorderStyle=3,Outline=1,Shadow=0,BackColour=&HC0000000,Alignment=2,MarginV=24`;
    case "top-bar":
      // ffmpeg/libass force_style maps Alignment=6 to top-center (8 renders mid-left).
      return `${base},BorderStyle=4,Outline=0,Shadow=0,BackColour=&H96000000,Alignment=6,MarginV=18`;
    case "minimal":
      return `${base},BorderStyle=1,Outline=1.2,Shadow=0,BackColour=&H80000000,Alignment=2,MarginV=20`;
    case "bottom-bar":
    default:
      return `${base},BorderStyle=4,BackColour=&H96000000,Alignment=2,MarginV=16`;
  }
}

// ── frame ("Screen Studio" look) ────────────────────────────────────────────

function parseGradient(value: string | undefined): { c0: string; c1: string; angle: number } | null {
  if (!value) return null;
  const m = value.match(/linear-gradient\(\s*(\d+)deg\s*,\s*(#[0-9a-fA-F]{3,8})\s*,\s*(#[0-9a-fA-F]{3,8})\s*\)/);
  return m ? { angle: Number(m[1]), c0: m[2], c1: m[3] } : null;
}

function fitBox(outW: number, outH: number, padding: number) {
  const innerW = outW - padding * 2;
  const innerH = outH - padding * 2;
  const dar = outW / outH;
  const innerDar = innerW / innerH;
  let fitW: number, fitH: number;
  if (innerDar > dar) { fitH = innerH; fitW = Math.round(innerH * dar); }
  else { fitW = innerW; fitH = Math.round(innerW / dar); }
  const even = (n: number) => (n % 2 === 0 ? n : n - 1);
  const w = even(fitW), h = even(fitH);
  return { fitW: w, fitH: h, offX: Math.round((outW - w) / 2), offY: Math.round((outH - h) / 2) };
}

/** Pre-render the frame PNG: background + rounded-corner hole + soft drop shadow. */
async function buildFramePng(opts: {
  ffmpegBin: string; outPath: string; outW: number; outH: number;
  padding: number; borderRadius: number; shadow: number; background: { type?: string; value?: string };
  videoFile: string; runDir: string; onLog?: (m: string) => void;
}): Promise<boolean> {
  const { outW, outH } = opts;
  const box = fitBox(outW, outH, Math.max(1, opts.padding));
  if (box.fitW < 2 || box.fitH < 2) return false;
  let bgType = opts.background?.type || "solid";
  let value = opts.background?.value || "#0b1020";
  if (bgType === "auto") {
    const avg = await probeAverageColor(opts.ffmpegBin, join(opts.runDir, opts.videoFile));
    value = avg || "#111827";
    bgType = "gradient";
    opts.onLog?.(`frame background auto → ${value} (gradient from video average color)`);
  }
  let bgFilter: string;
  const grad = bgType === "gradient" ? parseGradient(value) : null;
  if (grad) {
    bgFilter = `gradients=s=${outW}x${outH}:c0=${grad.c0}:c1=${grad.c1}:duration=1:speed=0,format=rgba`;
  } else {
    const hex = /#[0-9a-fA-F]{3,8}/.exec(value)?.[0] || "#0b1020";
    bgFilter = `color=c=${hex}:s=${outW}x${outH}:d=1,format=rgba`;
  }
  const r = Math.max(0, Math.min(Math.floor(Math.min(box.fitW, box.fitH) / 2), Math.round(opts.borderRadius)));
  const x1 = box.offX, y1 = box.offY;
  const x2 = box.offX + box.fitW - 1, y2 = box.offY + box.fitH - 1;
  const dx = `if(lt(X-${x1}\\,${r})\\,${r}-(X-${x1})\\,if(gt(X-${x1}\\,${box.fitW - 1 - r})\\,(X-${x1})-(${box.fitW - 1 - r})\\,0))`;
  const dy = `if(lt(Y-${y1}\\,${r})\\,${r}-(Y-${y1})\\,if(gt(Y-${y1}\\,${box.fitH - 1 - r})\\,(Y-${y1})-(${box.fitH - 1 - r})\\,0))`;
  // distance outside the rounded rect (0 inside/at edge) → shadow falloff
  const outDist = `max(0\\,max(${x1}-X\\,max(X-${x2}\\,max(${y1}-Y\\,Y-${y2}))))`;
  const shadow = Math.max(0, Math.min(1, opts.shadow));
  const falloff = shadow > 0 ? `1-${(shadow * 0.55).toFixed(3)}*max(0\\,1-${outDist}/34)` : "1";
  const holeAlpha = r > 0
    ? `if(between(X\\,${x1}\\,${x2})*between(Y\\,${y1}\\,${y2})\\,if(lte(min(${dx}\\,${dy})\\,0)\\,0\\,clip(255-255*(${r}+1-hypot(${dx}\\,${dy}))\\,0\\,255))\\,255)`
    : `if(between(X\\,${x1}\\,${x2})*between(Y\\,${y1}\\,${y2})\\,0\\,255)`;
  const geq = `geq=r='r(X,Y)*${falloff}':g='g(X,Y)*${falloff}':b='b(X,Y)*${falloff}':a='${holeAlpha}'`;
  const res = await spawnP(opts.ffmpegBin, [
    "-y", "-f", "lavfi", "-i", bgFilter,
    "-vf", geq, "-frames:v", "1", "-update", "1", opts.outPath,
  ], { timeoutMs: 120000 });
  if (res.code !== 0) {
    opts.onLog?.(`frame png failed: ${res.stderr.slice(-400)}`);
    return false;
  }
  return existsSync(opts.outPath);
}

// ── encoder args ────────────────────────────────────────────────────────────

function encodeArgs(gpu: VideoEncoderInfo | null, crf: number, preset: string): string[] {
  if (gpu) {
    return [
      ...gpu.qualityArgs(crf),
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
    ];
  }
  return [
    "-c:v", "libx264", "-preset", preset, "-crf", String(crf), "-pix_fmt", "yuv420p",
    // aq-mode=3 redistributes bits into dark flat regions (kills gradient banding)
    "-x264-params", "aq-mode=3:aq-strength=0.8:deblock=1,1",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
  ];
}

// ── main composition ────────────────────────────────────────────────────────

export async function composeVideo(input: ComposeInput): Promise<ComposeMeta> {
  const warnings: string[] = [];
  const outW = Math.max(2, Math.round(input.outWidth || 1280));
  const outH = Math.max(2, Math.round(input.outHeight || 720));
  const fps = Math.max(10, Math.min(60, Math.round(input.fps || 30)));
  const srtFile = join(input.runDir, "final.srt");
  // Burn copy: per-cue ASS placement tags ({\an8}) must not leak into the delivered
  // SRT/VTT sidecars, so the burn file is kept separate from final.srt.
  const burnSrtFile = join(input.runDir, ".final.burn.srt");
  const vttFile = join(input.runDir, "final.vtt");
  const outFile = join(input.runDir, "final.mp4");
  const videoAbs = join(input.runDir, input.videoFile);
  if (!existsSync(videoAbs)) throw new Error(`video input missing: ${input.videoFile}`);

  const font = input.fontName || "Noto Sans CJK SC";
  const style = input.subtitleStyle || "bottom-bar";

  // 1) speed plan + time remap
  const steps = input.speedRamp?.steps || [];
  const segments = planSpeedSegments(steps, input.videoDurationMs, input.speedRamp || null);
  const ramped = segments.length > 0;
  const ramp = (t: number) => (ramped ? remapTimeMs(t, segments) : Math.round(t));
  const outDurationMs = ramped ? remapTimeMs(input.videoDurationMs, segments) : input.videoDurationMs;
  if (ramped) {
    input.onLog?.(`speed ramp: ${segments.length} segments → ${input.videoDurationMs}ms ⇒ ${outDurationMs}ms`);
  }

  // 2) subtitle rows (remapped), chapters, SRT/VTT
  const narrationRows: TimelineStepRow[] = input.narrations.map((n) => {
    const start = ramp(n.tStartMs);
    const dur = ramped ? remapTimeMs(n.tStartMs + n.durMs, segments) - start : n.durMs;
    return { index: 0, action: "narration", tStart: start, tEnd: start + dur, narration: n.text, narrationDur: dur };
  });
  const staticRows: TimelineStepRow[] = (input.staticSubtitles || []).map((n) => {
    const start = ramp(n.tStartMs);
    const dur = ramped ? remapTimeMs(n.tStartMs + n.durMs, segments) - start : n.durMs;
    return { index: 0, action: "subtitle", tStart: start, tEnd: start + dur, narration: n.text, narrationDur: dur };
  });
  const subRows = [...narrationRows, ...staticRows].sort((a, b) => a.tStart - b.tStart);
  const stripPeriod = input.stripTrailingPeriod === true;
  const srt = buildSrt(subRows, stripPeriod);
  const stripAlign = (doc: string) => doc.replace(/\{\\an\d\}/g, "");
  writeFileSync(srtFile, stripAlign(srt), "utf8");
  if (srt) writeFileSync(burnSrtFile, srt, "utf8");
  writeFileSync(vttFile, stripAlign(buildVtt(subRows, stripPeriod)), "utf8");
  if (!srt) {
    const hasSourceAudio = (input.mediaAudio || []).length > 0 || !!input.systemAudio;
    warnings.push(hasSourceAudio
      ? "no narrations/subtitles — SRT/VTT are empty; source audio is still mixed"
      : "no narrations/subtitles — SRT/VTT are empty and only the silent video is composed");
  }

  const chaptersIn = (input.chapters || []).map((c) => ({ title: c.title, tStartMs: ramp(c.tStartMs) }));
  const chaptersTxt = input.chapters && input.chapters.length ? buildChapters(chaptersIn, outDurationMs) : "";
  const chaptersFile = join(input.runDir, "chapters.txt");
  if (chaptersTxt) writeFileSync(chaptersFile, chaptersTxt, "utf8");

  const audioEndMs = Math.max(
    input.narrations.reduce((acc, n) => Math.max(acc, n.tStartMs + n.durMs), 0),
    (input.mediaAudio || []).reduce((acc, n) => Math.max(acc, n.tStartMs + n.durMs), 0),
  );
  if (audioEndMs > input.videoDurationMs + 200) {
    warnings.push(`narration audio ends at ${audioEndMs}ms but video is ${input.videoDurationMs}ms — tail narration may be cut; shorten text or re-record`);
  }
  for (const w of subtitleReadingWarnings(subRows.map((r) => ({ text: r.narration || "", tStartMs: r.tStart, durMs: r.narrationDur ?? 0 })))) warnings.push(w);

  // 3) encoder selection (hardware probe actually encodes a few frames; env/scene can opt out)
  const gpuWanted = input.gpu !== false && process.env.AITI_DEMO_GPU !== "0";
  const gpu = gpuWanted ? await probeVideoEncoder(input.ffmpegBin) : null;
  if (gpuWanted && gpu) input.onLog?.(`hardware encoder: ${gpu.encoder}`);
  const casAvailable = await hasFilter(input.ffmpegBin, "cas");

  // 4) pass A — composite video effects + audio mix (intermediate, near-lossless)
  const passA = join(input.runDir, "pass-a.mp4");
  const intensity = typeof input.sharpen === "object" ? Number(input.sharpen?.strength ?? 0.5) : 0.5;
  let framePng: string | null = null;
  if (input.frame && (input.frame.padding || 0) > 0) {
    const pngPath = join(input.runDir, "frame.png");
    const ok = await buildFramePng({
      ffmpegBin: input.ffmpegBin, outPath: pngPath, outW, outH,
      padding: Number(input.frame.padding) || 40,
      borderRadius: Number(input.frame.borderRadius) || 0,
      shadow: Number(input.frame.shadow) || 0,
      background: input.frame.background || { type: "solid", value: "#0b1020" },
      videoFile: input.videoFile, runDir: input.runDir, onLog: input.onLog,
    });
    if (ok) framePng = pngPath;
    else warnings.push("frame requested but the frame PNG could not be rendered — exporting without the frame");
  }

  const gpuInput = gpu?.inputArgs || [];
  const aArgs: string[] = ["-y", ...gpuInput, "-i", input.videoFile,
    "-f", "lavfi", "-t", (input.videoDurationMs / 1000).toFixed(3), "-i", `anullsrc=r=${AUDIO_RATE}:cl=stereo`];
  const musicAbs = input.audio?.musicAbs && existsSync(input.audio.musicAbs) ? input.audio.musicAbs : null;
  if (input.audio?.musicAbs && !musicAbs) warnings.push(`background music not found: ${input.audio.musicAbs} — mixing without it`);
  for (const n of input.narrations) aArgs.push("-i", basename(n.mp3));
  const mediaAudio = input.mediaAudio || [];
  for (const m of mediaAudio) aArgs.push("-i", m.file);
  const systemAbs = input.systemAudio?.file && existsSync(input.systemAudio.file) ? input.systemAudio.file : null;
  const systemIdx = systemAbs ? 2 + input.narrations.length + mediaAudio.length : -1;
  if (systemAbs) aArgs.push("-i", systemAbs);
  const musicIdx = musicAbs ? 2 + input.narrations.length + mediaAudio.length + (systemAbs ? 1 : 0) : -1;
  if (musicAbs) aArgs.push("-stream_loop", "-1", "-i", musicAbs);
  const frameIdx = framePng ? 2 + input.narrations.length + mediaAudio.length + (systemAbs ? 1 : 0) + (musicAbs ? 1 : 0) : -1;
  if (framePng) aArgs.push("-i", framePng);

  const af: string[] = [];
  let musicDuckLog = "";
  // ── video chain
  af.push(`[0:v]fps=${fps},scale=${outW}:${outH}:flags=lanczos:force_original_aspect_ratio=decrease,setsar=1,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p[vbase]`);
  let vLabel = "vbase";
  const cameraFilter = buildCameraFilter(input.camera || [], outW, outH, fps);
  if (cameraFilter) {
    af.push(`[${vLabel}]${cameraFilter}[vcam]`);
    vLabel = "vcam";
  }
  if (input.motionBlur && (input.camera || []).length > 0) {
    // time-gated frame blending only during camera move windows (static frames stay sharp)
    const enable = (input.camera || [])
      .map((m) => `between(t\\,${(Math.max(0, m.tStart) / 1000).toFixed(3)}\\,${(Math.max(0, m.tEnd) / 1000).toFixed(3)})`)
      .join("+");
    af.push(`[${vLabel}]tblend=all_mode=average:enable='${enable}'[vmb]`);
    vLabel = "vmb";
  }
  if (input.transitions && input.transitions.type && (input.boundaries || []).length) {
    const chain = buildTransitionChain(vLabel, input.boundaries || [], input.videoDurationMs, input.transitions.type, Number(input.transitions.durationMs) || 500, fps);
    if (chain) { af.push(chain); vLabel = "vtr"; }
  }
  if (framePng) {
    const pad = Number(input.frame?.padding) || 40;
    const box = fitBox(outW, outH, pad);
    const bgHex = /#[0-9a-fA-F]{3,8}/.exec(String(input.frame?.background?.value || "#0b1020"))?.[0] || "#0b1020";
    af.push(`[${vLabel}]scale=${box.fitW}:${box.fitH}:flags=lanczos,setsar=1,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:${bgHex}[vfpad]`);
    af.push(`[${frameIdx}:v]loop=-1:1:0,setpts=N/FRAME_RATE/TB[vfpng]`);
    af.push(`[vfpad][vfpng]overlay=0:0:format=auto:shortest=1[vframe]`);
    vLabel = "vframe";
  }
  const gpuTail = gpu?.preFilter ? `${gpu.preFilter}[vout]` : "null[vout]";
  af.push(`[${vLabel}]setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,${gpuTail}`);

  // ── audio chain
  const mixIns: string[] = ["[1:a]"];
  input.narrations.forEach((n, i) => {
    const idx = 2 + i;
    const d = Math.max(0, Math.round(n.tStartMs));
    af.push(`[${idx}:a]aresample=${AUDIO_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,adelay=${d}|${d}[d${i}]`);
    mixIns.push(`[d${i}]`);
  });
  mediaAudio.forEach((m, i) => {
    const idx = 2 + input.narrations.length + i;
    const start = Math.max(0, Math.round(m.tStartMs));
    const dur = Math.max(0, Math.min(m.durMs, input.videoDurationMs - start)) / 1000;
    if (dur <= 0) return;
    const vol = Math.max(0, Math.min(1, Number(m.volume) ?? 1));
    af.push(`[${idx}:a]aresample=${AUDIO_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${vol},atrim=0:${dur.toFixed(3)},adelay=${start}|${start}[ma${i}]`);
    mixIns.push(`[ma${i}]`);
  });
  if (systemAbs) {
    const vol = Math.max(0, Math.min(1, Number(input.systemAudio?.volume) ?? 0.6));
    const dur = input.videoDurationMs / 1000;
    af.push(`[${systemIdx}:a]aresample=${AUDIO_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${vol},atrim=0:${dur.toFixed(3)}[sys]`);
    mixIns.push("[sys]");
  }
  if (musicAbs) {
    const vol = Math.max(0, Math.min(1, Number(input.audio?.musicVolume) ?? 0.15));
    const dur = input.videoDurationMs / 1000;
    const fade = 2;
    const fadeStart = Math.max(0, dur - fade);
    const fadeTail = `afade=t=out:st=${fadeStart.toFixed(3)}:d=${Math.min(fade, dur).toFixed(3)}`;
    const duckCfg = resolveDuckOptions(input.audio?.duck);
    const duckIntervals = input.narrations
      .filter((n) => Number(n.durMs) > 0)
      .map((n) => ({ start: Number(n.tStartMs) / 1000, end: (Number(n.tStartMs) + Number(n.durMs)) / 1000 }));
    const duckExpr = duckCfg ? buildDuckVolumeExpr(duckIntervals, vol, duckCfg, dur) : null;
    if (duckExpr && duckCfg) {
      af.push(`[${musicIdx}:a]aresample=${AUDIO_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${dur.toFixed(3)},volume=volume='${duckExpr}':eval=frame,${fadeTail}[bgm]`);
      musicDuckLog = ` (duck -${duckCfg.db}dB)`;
    } else {
      af.push(`[${musicIdx}:a]aresample=${AUDIO_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${vol},atrim=0:${dur.toFixed(3)},${fadeTail}[bgm]`);
    }
    mixIns.push("[bgm]");
  }
  af.push(`${mixIns.join("")}amix=inputs=${mixIns.length}:duration=first:normalize=0[amix]`);
  // Loudness normalisation runs as a linear second pass in pass B (measure pass-A first).
  af.push("[amix]anull[aud]");

  aArgs.push("-filter_complex", af.join(";"), "-map", "[vout]", "-map", "[aud]");
  aArgs.push(...encodeArgs(gpu, 14, "veryfast"), "-c:a", "aac", "-ar", String(AUDIO_RATE), "-b:a", "192k", "-movflags", "+faststart", "-t", (input.videoDurationMs / 1000).toFixed(3), basename(passA));
  input.onLog?.(`compose pass A: ${input.narrations.length} narration inputs${systemAbs ? " + system audio" : ""}${musicAbs ? ` + music${musicDuckLog}` : ""}${framePng ? " + frame" : ""}${cameraFilter ? " + camera" : ""}`);
  const resA = await spawnP(input.ffmpegBin, aArgs, { cwd: input.runDir, timeoutMs: 30 * 60_000 });
  if (resA.code !== 0) throw new Error(`ffmpeg composite pass failed (code ${resA.code}): ${resA.stderr.slice(-3000)}`);

  // 5) pass B — optional ramp + subtitles + sharpen + chapters + final encode
  const bArgs: string[] = ["-y", ...gpuInput, "-i", basename(passA)];
  // Input options must precede every later input, so the chapters demuxer goes first.
  // passA is input 0, the chapters demuxer 1, soft subtitle tracks come after.
  let muxInputIdx = 1;
  const chaptersInput = chaptersTxt ? (bArgs.push("-f", "ffmetadata", "-i", "chapters.txt"), muxInputIdx++) : -1;
  // Soft subtitle tracks: clean SRT cues muxed as mov_text streams — machine-readable
  // subtitles inside the MP4 (QuickTime/VLC CC) without depending on the sidecar.
  // Track 0 = active language (final.srt); extra tracks from per-language i18n rows.
  const embeddedTracks: Array<{ file: string; language?: string }> = [];
  const perLangSrtFiles: string[] = [];
  if (srt && input.embedSubtitles !== false) embeddedTracks.push({ file: basename(srtFile), language: iso6392Tag(input.language) });
  if (input.embedSubtitles !== false) {
    for (const [lang, rows] of Object.entries(input.subtitleI18nRows || {})) {
      if (lang === input.language) continue;
      const mapped = rows
        .map((r) => {
          const start = ramp(r.tStartMs);
          const dur = ramped ? remapTimeMs(r.tStartMs + r.durMs, segments) - start : r.durMs;
          return { index: 0, action: "subtitle", tStart: start, tEnd: start + dur, narration: r.text, narrationDur: dur } as TimelineStepRow;
        })
        .sort((a, b) => a.tStart - b.tStart);
      const doc = stripAlign(buildSrt(mapped, input.stripTrailingPeriod === true));
      if (!doc) continue;
      const srtName = `.final.${lang}.srt`;
      writeFileSync(join(input.runDir, srtName), doc, "utf8");
      perLangSrtFiles.push(srtName);
      embeddedTracks.push({ file: srtName, language: iso6392Tag(lang) });
    }
  }
  const movTextOk = embeddedTracks.length ? await hasEncoder(input.ffmpegBin, "mov_text") : true;
  if (embeddedTracks.length && !movTextOk) {
    warnings.push("ffmpeg has no mov_text encoder — soft subtitle tracks skipped (sidecar SRT/VTT still delivered)");
    embeddedTracks.length = 0;
  }
  const bf: string[] = [];
  // ffmpeg is order-sensitive: all -i inputs must precede output options like -filter_complex/-map.
  const trackBaseIdx = muxInputIdx;
  for (const t of embeddedTracks) bArgs.push("-i", t.file);
  let vIn = "0:v";
  let aIn = "0:a";
  const rampFilter = ramped ? buildSpeedRampFilter(segments, fps) : null;
  if (rampFilter) {
    bf.push(rampFilter);
    vIn = "sr_vout";
    aIn = "sr_aout";
  }
  const vFilters: string[] = [];
  if (srt && input.burnSubtitles !== false) vFilters.push(`subtitles=${basename(burnSrtFile)}:force_style='${subtitleStyleFor(style, font, input.subtitleFontSize)}'`);
  if (input.sharpen) {
    if (casAvailable) vFilters.push(`cas=strength=${Math.max(0, Math.min(1, intensity)).toFixed(2)}`);
    else warnings.push("output.sharpen requested but this ffmpeg has no cas filter — skipped");
  }
  if (gpu?.preFilter) vFilters.push(gpu.preFilter);
  bf.push(vFilters.length ? `[${vIn}]${vFilters.join(",")}[vfinal]` : `[${vIn}]null[vfinal]`);
  // Two-pass EBU R128 loudnorm: measure the pass-A mix, apply a linear gain in pass B.
  let finalAudioFilter = "anull";
  if (input.audio?.loudnorm) {
    const measured = await measureLoudnorm(input.ffmpegBin, passA);
    if (measured) finalAudioFilter = loudnormSecondPassFilter(measured);
    else input.onLog?.("loudnorm: silent/unmeasurable pass-A mix — normalization skipped");
  }
  bf.push(`[${aIn}]${finalAudioFilter}[afinal]`);
  bArgs.push("-filter_complex", bf.join(";"), "-map", "[vfinal]", "-map", "[afinal]");
  embeddedTracks.forEach((t, i) => bArgs.push("-map", `${trackBaseIdx + i}:s`));
  if (embeddedTracks.length) bArgs.push("-c:s", "mov_text");
  embeddedTracks.forEach((t, i) => { if (t.language) bArgs.push("-metadata:s:s:" + i, `language=${t.language}`); });
  for (const [k, v] of Object.entries(input.metadata || {})) if (v) bArgs.push("-metadata", `${k}=${v}`);
  if (chaptersInput >= 0) bArgs.push("-map_metadata", String(chaptersInput), "-map_chapters", String(chaptersInput));
  bArgs.push(...encodeArgs(gpu, input.crf, input.preset || "medium"));
  bArgs.push("-c:a", "aac", "-ar", String(AUDIO_RATE), "-b:a", "192k", "-movflags", "+faststart", "-t", (outDurationMs / 1000).toFixed(3), basename(outFile));
  input.onLog?.(`compose pass B: burn=${srt && input.burnSubtitles !== false ? "yes" : "no"} ramp=${rampFilter ? "yes" : "no"} chapters=${chaptersTxt ? "yes" : "no"} crf=${input.crf} softTracks=${embeddedTracks.length}`);
  const resB = await spawnP(input.ffmpegBin, bArgs, { cwd: input.runDir, timeoutMs: 30 * 60_000 });
  for (const f of perLangSrtFiles) { try { rmSync(join(input.runDir, f), { force: true }); } catch { /* best effort */ } }
  if (resB.code !== 0) throw new Error(`ffmpeg final pass failed (code ${resB.code}): ${resB.stderr.slice(-3000)}`);

  // 6) extra formats (blur-fill vertical/square + palette GIF)
  const produced: string[] = [];
  const embedFirst = embeddedTracks.length > 0;
  const embedFirstLang = embedFirst ? iso6392Tag(input.language) : undefined;
  // Formats are derived from the composite pass (no burned subtitles): the blurred
  // backdrop of a vertical/square cut must not contain giant caption ghosts. The speed
  // ramp is re-applied in the same pass so duration/timing matches final.mp4 exactly.
  const rampChain = ramped ? buildSpeedRampFilter(segments, fps) : null;
  for (const fmt of input.formats || []) {
    try {
      if (fmt === "9:16" || fmt === "1:1") {
        const [w, h] = fmt === "9:16" ? [1080, 1920] : [1080, 1080];
        const name = fmt === "9:16" ? "final-9x16.mp4" : "final-1x1.mp4";
        const graph = [
          ...(rampChain ? [rampChain] : []),
          `[${rampChain ? "sr_vout" : "0:v"}]split=2[bg][fg]`,
          `[bg]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},gblur=sigma=40[bgb]`,
          `[fg]scale=${w}:${h}:force_original_aspect_ratio=decrease[fgs]`,
          `[bgb][fgs]overlay=(W-w)/2:(H-h)/2[v]`,
        ].join(";");
        const r = await spawnP(input.ffmpegBin, [
          "-y", "-i", basename(passA),
          ...(embedFirst ? ["-i", basename(srtFile)] : []),
          "-filter_complex", graph,
          "-map", "[v]", "-map", rampChain ? "[sr_aout]" : "0:a",
          ...(embedFirst ? ["-map", "1:s"] : []),
          "-c:v", "libx264", "-preset", "medium", "-crf", String(input.crf),
          "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", String(AUDIO_RATE), "-b:a", "160k", "-movflags", "+faststart",
          ...(embedFirst ? ["-c:s", "mov_text", ...(embedFirstLang ? ["-metadata:s:s:0", `language=${embedFirstLang}`] : [])] : []),
          "-t", (outDurationMs / 1000).toFixed(3), name,
        ], { cwd: input.runDir, timeoutMs: 30 * 60_000 });
        if (r.code !== 0) throw new Error(r.stderr.slice(-1500));
        produced.push(name);
      } else if (fmt === "gif") {
        const gifChain = `[${rampChain ? "sr_vout" : "0:v"}]fps=10,scale=720:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160[p];[b][p]paletteuse=dither=sierra2_4a[gifout]`;
        // muted gifs still need every labelled pad consumed, or ffmpeg rejects the graph
        const graph = rampChain ? `${rampChain};${gifChain};[sr_aout]anullsink` : gifChain;
        const r = await spawnP(input.ffmpegBin, [
          "-y", "-i", basename(passA), "-filter_complex", graph, "-map", "[gifout]",
          "-t", (outDurationMs / 1000).toFixed(3), "-loop", "0", "final.gif",
        ], { cwd: input.runDir, timeoutMs: 30 * 60_000 });
        if (r.code !== 0) throw new Error(r.stderr.slice(-1500));
        produced.push("final.gif");
      }
    } catch (e) {
      warnings.push(`format ${fmt} failed: ${String((e as Error)?.message || e).slice(-300)}`);
    }
  }

  // 6b) duration sanity: compare the encoded file against the planned timeline
  let actualDurationMs = outDurationMs;
  try {
    const ffprobe = await resolveBin("ffprobe");
    if (!ffprobe) throw new Error("ffprobe not found");
    const probed = await probeDuration(ffprobe, outFile);
    actualDurationMs = Math.round(probed * 1000);
    if (Math.abs(actualDurationMs - outDurationMs) > 300) {
      warnings.push(`final.mp4 duration ${actualDurationMs}ms differs from planned ${outDurationMs}ms (>300ms) — check speed ramp/subtitle alignment`);
    }
  } catch { /* ffprobe missing — planned duration stands */ }

  // 6c) waveform strip (panel seek strip / visual QA)
  let waveformFile: string | undefined;
  try {
    const wf = join(input.runDir, "waveform.png");
    const r = await spawnP(input.ffmpegBin, [
      "-y", "-v", "error", "-i", basename(outFile),
      "-filter_complex", "showwavespic=s=1280x180:colors=#5b8cff:scale=sqrt",
      "-frames:v", "1", basename(wf),
    ], { cwd: input.runDir, timeoutMs: 120000 });
    if (r.code === 0 && existsSync(wf)) waveformFile = "waveform.png";
    else warnings.push("waveform strip failed (showwavespic filter missing?)");
  } catch { warnings.push("waveform strip failed"); }

  // 6d) decoded export verification + editorial pace review on the actual final file
  const expectsAudio = input.narrations.length > 0 || (input.mediaAudio || []).length > 0 || !!systemAbs || !!musicAbs;
  const ffprobeBin = (await resolveBin("ffprobe")) || "ffprobe";
  let verifySection = "";
  let verifyFile: string | undefined;
  let paceSection = "";
  let paceFile: string | undefined;
  try {
    const v = await verifyVideo({
      file: outFile, ffmpegBin: input.ffmpegBin, ffprobeBin, outDir: input.runDir,
      web: false, fps, size: [outW, outH], maxPeak: 0, silent: !expectsAudio, sheet: false, deltaCsv: true,
    });
    verifyFile = "verify.json";
    writeFileSync(join(input.runDir, verifyFile), JSON.stringify(v, null, 2), "utf8");
    for (const issue of v.errors) {
      const line = `verify: ${issue}`;
      if (!warnings.includes(line)) warnings.push(line);
    }
    verifySection = verifyReportSection(v);
  } catch (e) {
    warnings.push(`export verification skipped: ${(e as Error)?.message || e}`);
  }
  try {
    const cues = subRows.map((r) => ({ text: r.narration || "", tStartMs: r.tStart, tEndMs: r.tEnd }));
    const pace = attachPaceContext(await analyzePace({ ffmpegBin: input.ffmpegBin, ffprobeBin, file: outFile }), cues);
    paceFile = "pace.json";
    writeFileSync(join(input.runDir, paceFile), JSON.stringify(pace, null, 2), "utf8");
    paceSection = paceReportSection(pace);
  } catch (e) {
    warnings.push(`pace analysis skipped: ${(e as Error)?.message || e}`);
  }

  // 7) scene report (Argo's scene report: per-cue timing + config summary)
  const reportFile = join(input.runDir, "report.md");
  const rows = input.narrations.map((n, i) => {
    const start = ramp(n.tStartMs);
    const dur = ramped ? remapTimeMs(n.tStartMs + n.durMs, segments) - start : n.durMs;
    return `| ${i + 1} | ${(start / 1000).toFixed(2)}s | ${(dur / 1000).toFixed(2)}s | ${String(n.text).replace(/\|/g, "\\|").slice(0, 80)} |`;
  });
  // environment/setup summary (scene.setup): read the runner's setup-log.json when present
  let setupSection = "";
  try {
    const raw = readFileSync(join(input.runDir, "setup", "setup-log.json"), "utf8");
    const s = JSON.parse(raw) as { policy?: string; stopped?: string[]; kept?: string[]; cleaned?: string[]; keptPaths?: string[]; errors?: string[]; services?: Array<{ name?: string; type?: string; reused?: boolean; readyMs?: number | null; readyDesc?: string; argsText?: string; pid?: number | null; container?: string | null }> };
    if (s && (s.services?.length || s.cleaned?.length || s.errors?.length)) {
    const rows = (s.services || []).map((svc) => {
      const meta = [`${svc.type}${svc.reused ? ", reused" : ""}`, svc.readyMs != null ? `ready ${svc.readyMs}ms` : null, svc.readyDesc ? `probe ${svc.readyDesc}` : null].filter(Boolean).join(", ");
      const cmd = svc.argsText ? ` · \`${svc.argsText}\`` : "";
      return `- ${svc.name} (${meta}) → ${s.stopped?.includes(svc.name || "") ? "stopped" : "kept running"}${cmd}`;
    }).join("\n");
      const parts = [`## Environment (policy: ${s.policy || "default"})`, "", rows || "- (no services)"];
      if (s.cleaned?.length) parts.push("", `Cleaned: ${s.cleaned.length} path(s)\n${s.cleaned.map((p) => `- ${p}`).join("\n")}`);
      if (s.keptPaths?.length) parts.push("", `Leftover files kept (setupCleanup=never):\n${s.keptPaths.map((p) => `- ${p}`).join("\n")}`);
      if (s.errors?.length) parts.push("", `Cleanup errors:\n${s.errors.map((e) => `- ${e}`).join("\n")}`);
      const kept = s.services?.filter((svc) => !s.stopped?.includes(svc.name || "")) || [];
      if (kept.length) parts.push("", `Services still running (inspect manually, or run \`aiti-video-studio setup-stop <project>\`):\n${kept.map((svc) => `- ${svc.name}${svc.pid ? ` (pid ${svc.pid})` : ""}${svc.container ? ` (docker: ${svc.container})` : ""}`).join("\n")}`);
      setupSection = parts.join("\n") + "\n";
    }
  } catch (e) { if (process.env.VS_SETUP_DEBUG) console.error(`[setup-section] skipped: ${(e as Error)?.message || e}`); /* no setup block — skip section */ }
  // check gates: logical pauses recorded when the capture could not be paused
  let captureGapSection = "";
  try {
    const g = JSON.parse(readFileSync(join(input.runDir, "capture-gaps.json"), "utf8")) as { gaps?: Array<{ phase?: string; step?: number; reason?: string; startVideoMs?: number; endVideoMs?: number }> };
    const gaps = Array.isArray(g.gaps) ? g.gaps : [];
    if (gaps.length) {
      const deductMs = gaps.reduce((sum, gap) => sum + Math.max(0, Number(gap.endVideoMs || 0) - Number(gap.startVideoMs || 0)), 0);
      const deducted = Number(input.gapsDeductedMs) || 0;
      captureGapSection = [
        "## Recording gaps (logical pauses)", "",
        deducted > 0
          ? `Capture could not pause for ${gaps.length} check/fix window(s); they were cut from this video (-${(deducted / 1000).toFixed(1)}s).`
          : `Capture could not pause for ${gaps.length} check/fix window(s); ~${(deductMs / 1000).toFixed(1)}s to deduct when editing.`,
        ...gaps.slice(0, 30).map((gap) => `- step ${Number(gap.step) + 1} · ${gap.phase || ""} · ${((Number(gap.endVideoMs || 0) - Number(gap.startVideoMs || 0)) / 1000).toFixed(2)}s · ${String(gap.reason || "")}`),
      ].join("\n") + "\n";
    }
  } catch { /* no logical pauses */ }
  const checkSection = renderCheckSection(input.checkStats);
  const creditLines: string[] = [];
  if (input.audio?.musicCredit) creditLines.push(`- music: ${String(input.audio.musicCredit).slice(0, 512)}`);
  if (input.audio?.musicTerms) creditLines.push(`- terms: ${String(input.audio.musicTerms).slice(0, 512)}`);
  const creditsSection = creditLines.length ? ["## Credits", "", ...creditLines].join("\n") + "\n" : "";
  const report = [
    "# Demo scene report", "",
    `- project: ${input.projectId || input.runDir.split("/").slice(-3, -2)[0] || ""}`,
    `- language: ${input.language || "default"}`,
    `- video: ${input.videoFile} · ${input.videoDurationMs}ms → ${outDurationMs}ms${ramped ? " (speed-ramped)" : ""}`,
    `- output: ${outW}x${outH} @ ${fps}fps · crf ${input.crf} · ${gpu ? gpu.encoder : "libx264"}`,
    `- narration cues: ${input.narrations.length}`,
    `- transitions: ${input.transitions?.type || "none"} · camera moves: ${(input.camera || []).length} · chapters: ${chaptersTxt ? chaptersIn.length : 0}`,
    `- formats: ${produced.join(", ") || "main only"}`,
    `- burned subtitles: ${srt && input.burnSubtitles !== false ? "yes" : "no"}`,
    `- embedded subtitles: ${embeddedTracks.map((t) => t.language || t.file).join(", ") || "none"}${input.embedSubtitles === false ? " (embedSubtitles=false)" : ""}`,
    ...Object.entries(input.metadata || {}).filter(([, v]) => v).map(([k, v]) => `- metadata ${k}: ${String(v).slice(0, 80)}`), "",
    `- motion blur: ${input.motionBlur ? "camera-window tblend" : "off"}`,
    "| # | start | duration | narration |", "|---|---|---|---|", ...rows, "",
    warnings.length ? `## Warnings\n\n${warnings.map((w) => `- ${w}`).join("\n")}\n` : "",
    setupSection,
    captureGapSection,
    checkSection,
    verifySection,
    paceSection,
    creditsSection,
  ].join("\n");
  writeFileSync(reportFile, report, "utf8");
  // The burn copy is an intermediate; deliver only final.srt/final.vtt.
  try { rmSync(burnSrtFile, { force: true }); } catch { /* already gone */ }

  return {
    srtFile, vttFile, outFile,
    videoDurationMs: input.videoDurationMs,
    outputDurationMs: outDurationMs,
    audioEndMs,
    warnings,
    composedAt: new Date().toISOString(),
    encoder: gpu ? gpu.encoder : "libx264",
    speedRampApplied: ramped,
    transitions: input.transitions?.type ? (input.boundaries || []).length : 0,
    cameraMoves: (input.camera || []).length,
    chapters: chaptersTxt ? chaptersIn.length : 0,
    embeddedSubtitleTracks: embeddedTracks.map((t) => t.language || t.file),
    formats: produced,
    reportFile,
    waveformFile,
    verifyFile,
    paceFile,
  };
}

export function formatList(meta: ComposeMeta): string[] {
  return ["final.mp4", "final.srt", "final.vtt", "report.md", ...meta.formats];
}

/** Bytes → human string (report/UI logging). */
export function humanBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i ? 1 : 0)}${units[i]}`;
}
