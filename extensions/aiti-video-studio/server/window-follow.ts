/**
 * window-follow — crop a full-screen desktop capture to a window box per step.
 *
 * `system.capture.follow` records the full screen (no x11grab restarts/gaps) and
 * system-runner samples the target window geometry at every step. This module
 * crops each step interval to its sampled box and concatenates the result, so a
 * moving/resized window stays centered in the final video. Mid-step movement is
 * intentionally frozen to the sampled box (manual re-lock = next step).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnP } from "./tools.ts";

interface CaptureBox { x: number; y: number; width: number; height: number }
interface Row { index: number; tStart?: number; tEnd?: number; captureBox?: CaptureBox; action?: string }
export interface WindowFollowResult { file: string; durationMs: number; steps: number }

function evenDown(n: number): number { return Math.max(2, Math.floor(n / 2) * 2); }

function clampBox(box: CaptureBox | undefined, sw: number, sh: number): CaptureBox {
  const b = box || { x: 0, y: 0, width: sw, height: sh };
  let x = Math.max(0, Math.min(sw - 2, Math.round(b.x)));
  let y = Math.max(0, Math.min(sh - 2, Math.round(b.y)));
  x = evenDown(x); y = evenDown(y);
  let width = Math.max(2, Math.min(sw - x, Math.round(b.width)));
  let height = Math.max(2, Math.min(sh - y, Math.round(b.height)));
  width = evenDown(width); height = evenDown(height);
  return { x, y, width, height };
}

export async function buildWindowFollowProgram(args: {
  ffmpegBin: string;
  runDir: string;
  videoFile: string;
  videoDurationMs: number;
  sourceWidth: number;
  sourceHeight: number;
  timeline: { leadMs?: number; steps: Row[] };
  fps: number;
  width: number;
  height: number;
  onLog?: (msg: string) => void;
}): Promise<WindowFollowResult | null> {
  const lead = Number(args.timeline.leadMs) || 0;
  const sw = Math.max(2, Math.round(args.sourceWidth) || args.width);
  const sh = Math.max(2, Math.round(args.sourceHeight) || args.height);
  const rawDur = args.videoDurationMs / 1000;
  const rows = (args.timeline.steps || [])
    .filter((r) => r.captureBox && Number.isFinite(r.tStart) && Number.isFinite(r.tEnd) && (r.tEnd as number) > (r.tStart as number))
    .map((r) => ({
      start: Math.max(0, ((r.tStart as number) + lead) / 1000),
      end: Math.min(rawDur, ((r.tEnd as number) + lead) / 1000),
      box: clampBox(r.captureBox, sw, sh),
    }))
    .filter((r) => r.end > r.start + 0.01)
    .sort((a, b) => a.start - b.start);
  if (!rows.length) return null;

  const rawPath = join(args.runDir, String(args.videoFile));
  if (!existsSync(rawPath)) throw new Error(`window follow: raw video not found: ${args.videoFile}`);
  const argsIn: string[] = ["-y", "-i", rawPath];
  const filters: string[] = [];
  const labels: string[] = [];
  const full = { x: 0, y: 0, width: sw, height: sh };
  const addPart = (kind: "raw" | "crop", start: number, end: number, box: CaptureBox) => {
    if (end <= start + 0.01) return;
    const label = `v${labels.length}`;
    const dur = (end - start).toFixed(3);
    if (kind === "raw") {
      filters.push(`[0:v]trim=start=${start.toFixed(3)}:end=${end.toFixed(3)},setpts=PTS-STARTPTS,scale=${args.width}:${args.height}:force_original_aspect_ratio=decrease,pad=${args.width}:${args.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${args.fps},format=yuv420p[${label}]`);
    } else {
      const crop = `crop=${box.width}:${box.height}:${box.x}:${box.y}`;
      filters.push(`[0:v]trim=start=${start.toFixed(3)}:end=${end.toFixed(3)},setpts=PTS-STARTPTS,${crop},scale=${args.width}:${args.height}:force_original_aspect_ratio=decrease,pad=${args.width}:${args.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${args.fps},format=yuv420p[${label}]`);
    }
    labels.push(label);
  };
  let prev = 0;
  for (const row of rows) {
    const start = Math.max(prev, row.start);
    if (row.end <= start + 0.01) continue;
    if (start > prev + 0.01) addPart("raw", prev, start, full);
    addPart("crop", start, row.end, row.box);
    prev = Math.max(prev, row.end);
  }
  if (prev < rawDur - 0.01) addPart("raw", prev, rawDur, full);
  if (!labels.length) return null;
  filters.push(`${labels.map((l) => `[${l}]`).join("")}concat=n=${labels.length}:v=1:a=0[vout]`);
  const out = "window.mp4";
  const ffArgs = [
    ...argsIn, "-filter_complex", filters.join(";"), "-map", "[vout]", "-an",
    "-c:v", "libx264", "-crf", "17", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", "-t", (args.videoDurationMs / 1000).toFixed(3), out,
  ];
  args.onLog?.(`window follow: ${rows.length} step box(es), source ${sw}x${sh}`);
  const r = await spawnP(args.ffmpegBin, ffArgs, { cwd: args.runDir, timeoutMs: 30 * 60_000 });
  if (r.code !== 0) throw new Error(`window follow program failed (code ${r.code}): ${r.stderr.slice(-2000)}`);
  return { file: out, durationMs: args.videoDurationMs, steps: rows.length };
}
