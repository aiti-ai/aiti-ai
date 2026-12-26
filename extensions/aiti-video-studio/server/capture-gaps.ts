/**
 * capture-gaps — logical pauses recorded when the capture could not be paused
 * (Playwright recordVideo, desktop continuous recording, pause failure).
 *
 * The runner writes `<runDir>/capture-gaps.json` with runner-clock windows
 * (startVideoMs/endVideoMs). During composition those windows are physically
 * cut out of the recording and every timeline-derived time is shifted by the
 * removed duration, so narration, subtitles, chapters and camera marks stay
 * aligned. Pure helpers live here so they can be unit-tested without ffmpeg.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface CaptureGap {
  phase?: string;
  step?: number;
  reason?: string;
  startVideoMs?: number;
  endVideoMs?: number;
  deduct?: boolean;
}

export interface TimeWindow { startMs: number; endMs: number }

/** Read the runner's gap markers (missing/invalid file = no gaps). */
export function readCaptureGaps(runDir: string): CaptureGap[] {
  const file = join(runDir, "capture-gaps.json");
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { gaps?: CaptureGap[] };
    return Array.isArray(raw?.gaps) ? raw.gaps : [];
  } catch {
    return [];
  }
}

/**
 * Gap windows in video time. Runner times are pre-lead (same convention as the
 * timeline rows), so leadMs is added before clamping to the recording.
 * Overlapping/touching windows are merged; sub-100ms slivers are ignored.
 */
export function gapWindows(gaps: CaptureGap[], leadMs: number, durationMs: number): TimeWindow[] {
  const lead = Number(leadMs) || 0;
  const duration = Math.max(0, Number(durationMs) || 0);
  const raw = (gaps || [])
    .filter((g) => g && g.deduct !== false)
    .map((g) => ({ startMs: Number(g.startVideoMs) + lead, endMs: Number(g.endVideoMs) + lead }))
    .filter((w) => Number.isFinite(w.startMs) && Number.isFinite(w.endMs) && w.endMs > w.startMs)
    .map((w) => ({ startMs: Math.max(0, Math.min(duration, w.startMs)), endMs: Math.max(0, Math.min(duration, w.endMs)) }))
    .filter((w) => w.endMs - w.startMs >= 100)
    .sort((a, b) => a.startMs - b.startMs);
  const merged: TimeWindow[] = [];
  for (const w of raw) {
    const last = merged[merged.length - 1];
    if (last && w.startMs <= last.endMs + 50) last.endMs = Math.max(last.endMs, w.endMs);
    else merged.push({ ...w });
  }
  return merged;
}

/** Segments of [0, duration) that survive the cuts. */
export function keptSegments(windows: TimeWindow[], durationMs: number): TimeWindow[] {
  const duration = Math.max(0, Number(durationMs) || 0);
  const out: TimeWindow[] = [];
  let cursor = 0;
  for (const w of [...(windows || [])].sort((a, b) => a.startMs - b.startMs)) {
    if (w.startMs > cursor) out.push({ startMs: cursor, endMs: Math.min(w.startMs, duration) });
    cursor = Math.max(cursor, w.endMs);
    if (cursor >= duration) break;
  }
  if (cursor < duration) out.push({ startMs: cursor, endMs: duration });
  return out.filter((s) => s.endMs - s.startMs >= 1);
}

/** How much time was removed before `tMs` (tMs in the same clock as the windows). */
export function removedBefore(tMs: number, windows: TimeWindow[]): number {
  let removed = 0;
  for (const w of windows || []) {
    if (tMs <= w.startMs) break;
    removed += Math.min(tMs, w.endMs) - w.startMs;
  }
  return removed;
}

/**
 * Map a runner-clock time (pre-lead) through the cuts, returning another
 * runner-clock time so the existing `+ leadMs` consumers keep working.
 * Times inside a cut collapse to the cut's start.
 */
export function mapRunnerTime(tMs: number, windows: TimeWindow[], leadMs = 0): number {
  const n = Number(tMs);
  if (!Number.isFinite(n)) return n;
  const lead = Number(leadMs) || 0;
  const v = Math.max(0, n + lead);
  const mapped = v - removedBefore(v, windows);
  return Math.max(0, Math.round(mapped - lead));
}

export function totalKeptMs(segments: TimeWindow[]): number {
  return Math.round((segments || []).reduce((sum, s) => sum + Math.max(0, s.endMs - s.startMs), 0));
}

const sec = (ms: number) => (Math.max(0, ms) / 1000).toFixed(3);

/** ffmpeg filter_complex cutting video to the kept segments (output label [v]). */
export function trimVideoFilter(segments: TimeWindow[]): string {
  const list = (segments || []).filter((s) => s.endMs > s.startMs);
  if (!list.length) throw new Error("no kept segments");
  if (list.length === 1) return `[0:v]trim=start=${sec(list[0].startMs)}:end=${sec(list[0].endMs)},setpts=PTS-STARTPTS[v]`;
  const parts = list.map((s, i) => `[0:v]trim=start=${sec(s.startMs)}:end=${sec(s.endMs)},setpts=PTS-STARTPTS[v${i}]`);
  parts.push(`${list.map((_, i) => `[v${i}]`).join("")}concat=n=${list.length}:v=1:a=0[v]`);
  return parts.join(";");
}

/** ffmpeg filter_complex cutting audio to the kept segments (output label [a]). */
export function trimAudioFilter(segments: TimeWindow[]): string {
  const list = (segments || []).filter((s) => s.endMs > s.startMs);
  if (!list.length) throw new Error("no kept segments");
  if (list.length === 1) return `[0:a]atrim=start=${sec(list[0].startMs)}:end=${sec(list[0].endMs)},asetpts=PTS-STARTPTS[a]`;
  const parts = list.map((s, i) => `[0:a]atrim=start=${sec(s.startMs)}:end=${sec(s.endMs)},asetpts=PTS-STARTPTS[a${i}]`);
  parts.push(`${list.map((_, i) => `[a${i}]`).join("")}concat=n=${list.length}:v=0:a=1[a]`);
  return parts.join(";");
}
