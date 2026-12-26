/**
 * tools — external binary probes + async exec helpers (ffmpeg / ffprobe / edge-tts).
 *
 * Server red line: never execFileSync a >1s program — every probe/synth here is
 * async (execFile / spawn). Probe order for user binaries: env override → PATH →
 * ~/.local/bin → pipx venvs (aiti-ai-speek same convention).
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { cachedFfmpeg, ensureFfmpeg, ffmpegCacheBin } from "./ffmpeg-bootstrap.ts";

export function execFileP(bin: string, args: string[], timeoutMs: number, opts: { cwd?: string; maxBuffer?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024, cwd: opts.cwd }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr || "") }));
      else resolve(String(stdout || ""));
    });
  });
}

/** Spawn without shell, streaming-safe (used for long-running synth/compose). */
export function spawnP(bin: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = opts.timeoutMs ? setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* raced exit */ } }, opts.timeoutMs) : null;
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", (e) => { if (timer) clearTimeout(timer); reject(e); });
    child.on("close", (code) => { if (timer) clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
  });
}

// ── binary resolution (async probes, cached per process) ─────────────────────

const probeCache = new Map<string, string | null>();
let binaryRoot = "";

/** Set the disposable cache root used by the portable ffmpeg bootstrap. */
export function setBinaryCacheRoot(root: string): void { binaryRoot = root; probeCache.clear(); }

/** Directory to prepend to PATH for child runners. */
export function binaryPathDir(): string { return binaryRoot ? ffmpegCacheBin(binaryRoot) : ""; }

async function whichP(bin: string): Promise<string | null> {
  try {
    const out = await execFileP(process.platform === "win32" ? "where" : "which", [bin], 3000);
    const first = String(out || "").split("\n")[0]?.trim();
    return first || null;
  } catch { return null; }
}

/** Locate an external binary. env overrides: AITI_FFMPEG_BIN / AITI_FFPROBE_BIN / AITI_EDGE_TTS_BIN.
 *  For ffmpeg/ffprobe the disposable cache is checked too; if still missing and
 *  bootstrap is enabled, the portable BtbN suite is downloaded via justget. */
export async function resolveBin(
  name: "ffmpeg" | "ffprobe" | "edge-tts",
  customPath?: string,
  opts: { bootstrap?: boolean } = {},
): Promise<string | null> {
  const envKey = name === "ffmpeg" ? "AITI_FFMPEG_BIN" : name === "ffprobe" ? "AITI_FFPROBE_BIN" : "AITI_EDGE_TTS_BIN";
  if (customPath && existsSync(customPath)) return customPath;
  const cacheKey = `${name}:${customPath || ""}:${process.env[envKey] || ""}:${binaryRoot}`;
  if (probeCache.has(cacheKey)) return probeCache.get(cacheKey)!;
  let found: string | null = null;
  const env = process.env[envKey];
  if (env && existsSync(env)) found = env;
  if (!found && binaryRoot && (name === "ffmpeg" || name === "ffprobe")) {
    const cached = cachedFfmpeg(binaryRoot);
    if (cached) found = name === "ffmpeg" ? cached.ffmpeg : cached.ffprobe;
  }
  if (!found) found = await whichP(name);
  if (!found) {
    const local = join(homedir(), ".local", "bin", name);
    if (existsSync(local)) found = local;
  }
  if (!found && name === "edge-tts") {
    const pipx = join(homedir(), ".local", "pipx", "venvs", "edge-tts", "bin", "edge-tts");
    if (existsSync(pipx)) found = pipx;
  }
  if (!found && binaryRoot && (name === "ffmpeg" || name === "ffprobe") && opts.bootstrap !== false) {
    try {
      const suite = await ensureFfmpeg(binaryRoot);
      found = name === "ffmpeg" ? suite.ffmpeg : suite.ffprobe;
    } catch (e) {
      console.warn(`[video-studio/tools] ffmpeg bootstrap failed: ${(e as Error).message}`);
    }
  }
  if (found) probeCache.set(cacheKey, found);
  return found;
}

export interface ProbeReport {
  ffmpeg: string | null;
  ffprobe: string | null;
  edgeTts: string | null;
  chromium: string | null;
  chromiumError?: string;
}

/** One-shot environment health report (API /health): resolved binaries + chromium executable path.
 *  extDir = deployed extension dir; its grandparent node_modules is the shared webRoot. */
export async function probeEnvironment(extDir?: string): Promise<ProbeReport> {
  const [ffmpeg, ffprobe, edgeTts] = await Promise.all([
    resolveBin("ffmpeg", undefined, { bootstrap: false }),
    resolveBin("ffprobe", undefined, { bootstrap: false }),
    resolveBin("edge-tts", undefined, { bootstrap: false }),
  ]);
  let chromium: string | null = null;
  const errs: string[] = [];
  // 1) plain ESM import (works when resolution walk-up reaches the shared root)
  try {
    const pw = await import("playwright");
    chromium = pw.chromium.executablePath() || null;
    if (chromium && !existsSync(chromium)) { errs.push(`esm: missing ${chromium}`); chromium = null; }
  } catch (e) { errs.push(`esm: ${String((e as Error).message).split("\n")[0]}`); }
  // 2) explicit require against the shared webRoot node_modules
  if (!chromium && extDir) {
    try {
      const req = createRequire(join(extDir, "..", "..", "node_modules", "probe-anchor.js"));
      const pw = req("playwright");
      chromium = pw.chromium.executablePath() || null;
      if (chromium && !existsSync(chromium)) { errs.push(`req: missing ${chromium}`); chromium = null; }
    } catch (e) { errs.push(`req: ${String((e as Error).message).split("\n")[0]}`); }
  }
  return { ffmpeg, ffprobe, edgeTts, chromium, ...(errs.length ? { chromiumError: errs.join(" | ") } : {}) };
}

// ── ffprobe duration (seconds, float) ────────────────────────────────────────

export async function probeDuration(ffprobeBin: string, file: string): Promise<number> {
  const out = await execFileP(ffprobeBin, ["-v", "error", "-show_entries", "format=duration", "-of", "json", file], 15000);
  const json = JSON.parse(out) as { format?: { duration?: string } };
  const d = Number(json?.format?.duration);
  if (!Number.isFinite(d) || d < 0) throw new Error(`ffprobe: no duration for ${file}`);
  return d;
}

// ── media probes used by the export pipeline (Argo parity) ───────────────────

/** Read 1 RGB pixel (average of a downscaled frame) → "#rrggbb" (null on failure). */
export async function probeAverageColor(ffmpegBin: string, file: string, atSec = 0.5): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(ffmpegBin, [
      "-v", "error", "-ss", String(Math.max(0, atSec)), "-i", file, "-frames:v", "1",
      "-vf", "scale=1:1,format=rgb24", "-f", "rawvideo", "-",
    ], { encoding: "buffer", timeout: 20000, maxBuffer: 1024 }, (err, stdout) => {
      if (err || !stdout || stdout.length < 3) { resolve(null); return; }
      const hex = (n: number) => n.toString(16).padStart(2, "0");
      resolve(`#${hex(stdout[0])}${hex(stdout[1])}${hex(stdout[2])}`);
    });
  });
}

const filterCache = new Map<string, boolean>();
const encoderNameCache = new Map<string, boolean>();

/** True when ffmpeg lists `name` among its encoders (e.g. mov_text for MP4 soft subs). */
export async function hasEncoder(ffmpegBin: string, name: string): Promise<boolean> {
  const key = `${ffmpegBin}:${name}`;
  if (encoderNameCache.has(key)) return encoderNameCache.get(key)!;
  let ok = false;
  try {
    const out = await execFileP(ffmpegBin, ["-hide_banner", "-encoders"], 15000);
    ok = new RegExp(`\\b${name}\\b`).test(out);
  } catch { ok = false; }
  encoderNameCache.set(key, ok);
  return ok;
}

/** Check an ffmpeg filter exists (`ffmpeg -filters`). */
export async function hasFilter(ffmpegBin: string, name: string): Promise<boolean> {
  const key = `${ffmpegBin}:${name}`;
  if (filterCache.has(key)) return filterCache.get(key)!;
  let ok = false;
  try {
    const out = await execFileP(ffmpegBin, ["-hide_banner", "-filters"], 15000);
    ok = new RegExp(`\\b${name}\\b`).test(out);
  } catch { ok = false; }
  filterCache.set(key, ok);
  return ok;
}

export interface VideoEncoderInfo {
  /** "libx264" | "h264_nvenc" | "h264_qsv" | "h264_vaapi" | "h264_videotoolbox" */
  encoder: string;
  /** Extra global input args (e.g. -vaapi_device). */
  inputArgs: string[];
  /** Filter chain that must be appended before the encoder (e.g. format=nv12,hwupload). */
  preFilter?: string;
  /** Encoder-specific quality args for the requested CRF-ish value. */
  qualityArgs: (crf: number) => string[];
}

const encoderCache = new Map<string, VideoEncoderInfo | null>();

async function testEncode(ffmpegBin: string, info: VideoEncoderInfo, preFilter?: string): Promise<boolean> {
  const vf = preFilter ? ["-vf", preFilter] : [];
  const probe = await spawnP(ffmpegBin, [
    "-v", "error", "-hide_banner",
    ...info.inputArgs,
    "-f", "lavfi", "-i", "color=c=black:s=256x144:d=0.2",
    "-frames:v", "3",
    ...vf,
    "-c:v", info.encoder,
    ...info.qualityArgs(23),
    "-f", "null", "-",
  ], { timeoutMs: 30000 });
  return probe.code === 0;
}

/**
 * Detect a usable H.264 hardware encoder by actually encoding 3 tiny frames —
 * `-encoders` listing an encoder proves nothing (AMD/VAAPI and NVENC often fail at
 * init on mismatched drivers). Cache per ffmpeg binary.
 *
 * Disable with env AITI_DEMO_GPU=0 or scene output.gpu=false (caller decides).
 */
export async function probeVideoEncoder(ffmpegBin: string): Promise<VideoEncoderInfo | null> {
  if (encoderCache.has(ffmpegBin)) return encoderCache.get(ffmpegBin)!;
  const candidates: VideoEncoderInfo[] = [];
  if (process.platform === "darwin") {
    candidates.push({
      encoder: "h264_videotoolbox", inputArgs: [], qualityArgs: () => ["-b:v", "8M", "-pix_fmt", "yuv420p"],
    });
  }
  candidates.push({
    encoder: "h264_nvenc", inputArgs: [],
    qualityArgs: (crf) => ["-preset", "p5", "-rc", "vbr", "-cq", String(crf), "-b:v", "0", "-pix_fmt", "yuv420p"],
  });
  candidates.push({
    encoder: "h264_qsv", inputArgs: [],
    qualityArgs: (crf) => ["-global_quality", String(crf), "-pix_fmt", "nv12"],
  });
  const vaapiDev = process.env.AITI_VAAPI_DEVICE || "/dev/dri/renderD128";
  if (existsSync(vaapiDev)) {
    candidates.push({
      encoder: "h264_vaapi", inputArgs: ["-vaapi_device", vaapiDev], preFilter: "format=nv12,hwupload",
      qualityArgs: (crf) => ["-qp", String(crf), "-pix_fmt", "vaapi_vld"],
    });
  }
  for (const cand of candidates) {
    try {
      if (await testEncode(ffmpegBin, cand)) { encoderCache.set(ffmpegBin, cand); return cand; }
    } catch { /* next candidate */ }
  }
  encoderCache.set(ffmpegBin, null);
  return null;
}

/** Relative path helper for ffmpeg filter arguments (subtitles= needs escaping). */
export function ffmpegFilterPath(p: string): string {
  // ffmpeg filter argument escaping: backslash, colon and single quotes.
  return String(p).replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/,/g, "\\,");
}
