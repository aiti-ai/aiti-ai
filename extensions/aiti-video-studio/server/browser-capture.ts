/**
 * browser-capture — splice per-step browser (CDP) segments into the desktop video.
 *
 * Hybrid runs record the whole desktop with x11grab. When `browser.captureSegments`
 * is enabled, system-runner also captures each browser-* step from the page and
 * writes a short segment. This module replaces the matching desktop intervals with
 * those crisp segments, preserving duration so TTS/SRT time stays valid.
 *
 * Boundary transition: default hard cut; optional dip-to-black (fade out/in) or
 * crossfade with `browser.segmentTransition`. Transitions only touch pixels, never
 * duration: crossfade freezes the outgoing tail for the transition window and then
 * trims the final output to the original duration.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnP } from "./tools.ts";

interface BrowserSegment { file: string; durationMs?: number; frames?: number }
interface TimelineRow {
  index: number; tStart?: number; tEnd?: number; action?: string;
  browserSegment?: BrowserSegment;
}
export interface SegmentTransition { type?: "none" | "dip" | "fade" | "crossfade" | "wipe-left" | "wipe-right"; ms?: number }
export interface BrowserCaptureResult { file: string; durationMs: number; segments: number; transition: string }

type Part = { kind: "raw"; start: number; end: number } | { kind: "segment"; start: number; end: number; file: string };

/**
 * Hard-cut by default; `dip`/`fade` fades each side of a browser-segment boundary
 * to black for `ms` (50..1000). Duration is unchanged.
 */
export async function buildBrowserCaptureProgram(args: {
  ffmpegBin: string;
  runDir: string;
  videoFile: string;
  videoDurationMs: number;
  timeline: { leadMs?: number; steps: TimelineRow[] };
  segmentTransition?: SegmentTransition;
  fps: number;
  width: number;
  height: number;
  onLog?: (msg: string) => void;
}): Promise<BrowserCaptureResult | null> {
  const lead = Number(args.timeline.leadMs) || 0;
  const rawDur = args.videoDurationMs / 1000;
  const rows = (args.timeline.steps || [])
    .filter((r) => r.browserSegment?.file && Number.isFinite(r.tStart) && Number.isFinite(r.tEnd) && (r.tEnd as number) > (r.tStart as number))
    .map((r) => {
      const start = Math.max(0, ((r.tStart as number) + lead) / 1000);
      const end = Math.min(rawDur, ((r.tEnd as number) + lead) / 1000);
      const file = join(args.runDir, String(r.browserSegment!.file));
      return { start, end, file };
    })
    .filter((r) => r.end > r.start + 0.01 && existsSync(r.file))
    .sort((a, b) => a.start - b.start);
  if (!rows.length) return null;

  const requestedTransition = String(args.segmentTransition?.type || "");
  const transitionType = requestedTransition === "crossfade" || requestedTransition === "wipe-left" || requestedTransition === "wipe-right"
    ? requestedTransition
    : ["dip", "fade"].includes(requestedTransition) ? "dip" : "none";
  const useXfade = transitionType === "crossfade" || transitionType === "wipe-left" || transitionType === "wipe-right";
  let transitionMs = Math.max(50, Math.min(1000, Math.round(Number(args.segmentTransition?.ms) || 200)));
  const parts: Part[] = [];
  let prev = 0;
  for (const row of rows) {
    const start = Math.max(prev, row.start);
    if (row.end <= start + 0.01) continue;
    if (start > prev + 0.01) parts.push({ kind: "raw", start: prev, end: start });
    parts.push({ kind: "segment", start, end: row.end, file: row.file });
    prev = Math.max(prev, row.end);
  }
  if (prev < rawDur - 0.01) parts.push({ kind: "raw", start: prev, end: rawDur });
  if (!parts.length) return null;

  const fadeIn = new Set<number>();
  const fadeOut = new Set<number>();
  if (transitionType === "dip") {
    for (let i = 1; i < parts.length; i++) {
      if (parts[i - 1].kind === "segment" || parts[i].kind === "segment") {
        fadeOut.add(i - 1);
        fadeIn.add(i);
      }
    }
  }

  const rawPath = join(args.runDir, String(args.videoFile));
  if (!existsSync(rawPath)) throw new Error(`browser capture: raw video not found: ${args.videoFile}`);
  const argsIn: string[] = ["-y", "-i", rawPath];
  const filters: string[] = [];
  const labels: string[] = [];
  let inputIndex = 1;
  const durations: number[] = [];
  for (let pi = 0; pi < parts.length; pi++) {
    const p = parts[pi];
    const dur = p.end - p.start;
    durations.push(dur);
    const label = `v${labels.length}`;
    const fade = transitionType === "dip" ? (() => {
      const d = Math.min(transitionMs / 1000, dur / 2);
      let f = "";
      if (fadeIn.has(pi)) f += `,fade=t=in:st=0:d=${d.toFixed(3)}:color=black`;
      if (fadeOut.has(pi)) f += `,fade=t=out:st=${Math.max(0, dur - d).toFixed(3)}:d=${d.toFixed(3)}:color=black`;
      return f;
    })() : "";
    if (p.kind === "raw") {
      filters.push(`[0:v]trim=start=${p.start.toFixed(3)}:end=${p.end.toFixed(3)},setpts=PTS-STARTPTS,scale=${args.width}:${args.height}:force_original_aspect_ratio=decrease,pad=${args.width}:${args.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${args.fps},format=yuv420p${fade}[${label}]`);
    } else {
      argsIn.push("-i", p.file);
      filters.push(`[${inputIndex}:v]trim=duration=${dur.toFixed(3)},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${(dur + transitionMs / 1000 + 1).toFixed(3)},trim=duration=${dur.toFixed(3)},scale=${args.width}:${args.height}:force_original_aspect_ratio=decrease,pad=${args.width}:${args.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${args.fps},format=yuv420p${fade}[${label}]`);
      inputIndex++;
    }
    labels.push(label);
  }
  if (!labels.length) return null;
  if (useXfade) {
    // Crossfade/wipe needs overlapping handles. Extend every part with freeze frames,
    // xfade at the original boundaries, then trim the final freeze tail. Output
    // duration and all downstream timestamps stay identical.
    const fadeSec = Math.min(transitionMs / 1000, Math.min(...durations) / 2);
    transitionMs = Math.max(50, Math.round(fadeSec * 1000));
    // Rebuild filters with the clamped transition duration (the previous pass did
    // not add tpad for raw parts yet, so append it here).
    const withTpad = filters.map((f, i) => f.replace(/\[(v\d+)\]$/, `,tpad=stop_mode=clone:stop_duration=${(durations[i] + fadeSec).toFixed(3)}[$1]`));
    filters.length = 0;
    filters.push(...withTpad);
    let prevLabel = labels[0];
    let offset = durations[0];
    const xfadeName = transitionType === "wipe-left" ? "wipeleft" : transitionType === "wipe-right" ? "wiperight" : "fade";
    for (let i = 1; i < labels.length; i++) {
      const outLabel = `x${i}`;
      filters.push(`[${prevLabel}][${labels[i]}]xfade=transition=${xfadeName}:duration=${fadeSec.toFixed(3)}:offset=${offset.toFixed(3)}[${outLabel}]`);
      prevLabel = outLabel;
      offset += durations[i];
    }
    filters.push(`[${prevLabel}]trim=duration=${(args.videoDurationMs / 1000).toFixed(3)}[vout]`);
  } else {
    filters.push(`${labels.map((l) => `[${l}]`).join("")}concat=n=${labels.length}:v=1:a=0[vout]`);
  }
  const out = "surface.mp4";
  const ffArgs = [
    ...argsIn, "-filter_complex", filters.join(";"), "-map", "[vout]", "-an",
    "-c:v", "libx264", "-crf", "17", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", "-t", (args.videoDurationMs / 1000).toFixed(3), out,
  ];
  args.onLog?.(`browser capture: ${rows.length} segment(s), transition ${transitionType}${transitionType === "none" ? "" : ` ${transitionMs}ms`}`);
  const r = await spawnP(args.ffmpegBin, ffArgs, { cwd: args.runDir, timeoutMs: 30 * 60_000 });
  if (r.code !== 0) throw new Error(`browser capture program failed (code ${r.code}): ${r.stderr.slice(-2000)}`);
  return { file: out, durationMs: args.videoDurationMs, segments: rows.length, transition: transitionType };
}
