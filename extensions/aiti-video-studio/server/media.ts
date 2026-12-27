/**
 * media — project-local/remote static assets + the segment prepass for image steps.
 *
 * P1a supports image assets only. Originals are never overwritten: local files stay in
 * place, remote files are downloaded once into the project assets cache. The final
 * `program.mp4` splices image segments into the recorded raw video; compose can then
 * run its existing subtitle/audio/effects pipeline on that program.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { basename, extname, join, resolve, sep } from "node:path";
import { execFileP, resolveBin, spawnP } from "./tools.ts";
import { resolveProjectRead, resolveSharedRoot } from "./shared-root.ts";
import type { DemoScene } from "./scene.ts";

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"]);
const VIDEO_EXT = new Set([".mp4", ".webm", ".mov", ".m4v"]);
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const AUDIO_MIME = new Set(["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/mp4", "audio/aac", "audio/ogg", "audio/flac"]);
const VIDEO_MIME = new Set(["video/mp4", "video/webm", "video/quicktime", "video/x-m4v"]);
const MAX_MEDIA_BYTES = 250 * 1024 * 1024;
const MEDIA_MANIFEST = "media-assets.json";

export interface MediaAsset {
  index: number;
  kind: "image" | "audio" | "video";
  /** Extracted source audio for video (original video untouched). */
  audioFile?: string | null;
  /** Still image for an audio segment (optional). */
  posterFile?: string | null;
  posterSource?: string | null;
  source: string;
  file: string;
  hash: string;
  size: number;
  remote: boolean;
}

interface MediaManifest { version: number; assets: MediaAsset[] }

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function assetsRoot(projectDir: string): string {
  return join(projectDir, "assets");
}

function isPrivateIp(ip: string): boolean {
  const v = ip.toLowerCase();
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80:");
}

async function assertRemoteHostAllowed(url: URL): Promise<void> {
  if (process.env.AITI_MEDIA_ALLOW_LOCAL === "1") return;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) throw new Error(`remote media host blocked: ${host}`);
  const ips = await lookup(host, { all: true }).catch(() => []);
  if (!ips.length) throw new Error(`remote media host cannot be resolved: ${host}`);
  if (ips.some((x) => isPrivateIp(x.address))) throw new Error(`remote media host resolves to a private address: ${host} (set AITI_MEDIA_ALLOW_LOCAL=1 to override)`);
}

function resolveLocalAsset(projectDir: string, src: string, kind: "image" | "audio" | "video"): string {
  const raw = String(src || "").trim();
  if (!raw || raw.startsWith("/") || raw.startsWith("\\") || /^[a-z][a-z0-9+.-]*:/i.test(raw)) throw new Error(`local media path must be relative: ${JSON.stringify(raw)}`);
  const resolved = resolveProjectRead(projectDir, raw, { subdir: "assets" });
  if (!resolved) {
    if (!existsSync(assetsRoot(projectDir)) && !resolveSharedRoot(projectDir)) throw new Error("project has no assets/ directory");
    throw new Error(`media asset not found: ${raw} (expected under assets/ or the shared root)`);
  }
  const abs = resolved.abs;
  const ext = extname(abs).toLowerCase();
  const allowed = kind === "image" ? IMAGE_EXT : kind === "audio" ? AUDIO_EXT : VIDEO_EXT;
  if (!allowed.has(ext)) throw new Error(`unsupported ${kind} asset: ${raw}`);
  const st = statSync(abs);
  if (!st.isFile()) throw new Error(`media asset is not a file: ${raw}`);
  if (st.size > MAX_MEDIA_BYTES) throw new Error(`media asset too large (${st.size} > ${MAX_MEDIA_BYTES}): ${raw}`);
  return abs;
}

async function downloadAsset(projectDir: string, src: string, kind: "image" | "audio" | "video"): Promise<{ file: string; remote: true; hash: string; size: number }> {
  let url: URL;
  try { url = new URL(src); } catch { throw new Error(`invalid media URL: ${src}`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`media URL must be http(s): ${src}`);
  await assertRemoteHostAllowed(url);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20_000);
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: "follow" });
    if (!res.ok) throw new Error(`media download ${res.status}: ${url.href}`);
    const ct = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const clen = Number(res.headers.get("content-length") || 0);
    if (clen && clen > MAX_MEDIA_BYTES) throw new Error(`remote media too large (${clen} > ${MAX_MEDIA_BYTES}): ${url.href}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_MEDIA_BYTES) throw new Error(`remote media too large (${buf.length} > ${MAX_MEDIA_BYTES}): ${url.href}`);
    const allowed = kind === "image" ? IMAGE_EXT : kind === "audio" ? AUDIO_EXT : VIDEO_EXT;
    const ext = extname(url.pathname).toLowerCase() || (kind === "image" ? (ct === "image/png" ? ".png" : ct === "image/jpeg" ? ".jpg" : ct === "image/webp" ? ".webp" : ct === "image/gif" ? ".gif" : "") : (ct.includes("wav") ? ".wav" : ct.includes("mp4") ? ".m4a" : ct.includes("ogg") ? ".ogg" : ".mp3"));
    if (!allowed.has(ext)) throw new Error(`remote media is not a supported ${kind} (content-type=${ct || "?"}): ${url.href}`);
    const mimes = kind === "image" ? IMAGE_MIME : AUDIO_MIME;
    if (ct && !mimes.has(ct) && !ct.startsWith("application/octet-stream")) throw new Error(`remote media content-type not ${kind}: ${ct}`);
    const hash = sha256(buf);
    const dir = join(assetsRoot(projectDir), "media", "remote");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${hash.slice(0, 20)}${ext}`);
    if (!existsSync(file)) writeFileSync(file, buf);
    return { file, remote: true, hash, size: buf.length };
  } finally {
    clearTimeout(timer);
  }
}

async function extractVideoAudio(file: string, out: string): Promise<string | null> {
  const ffprobe = await resolveBin("ffprobe");
  if (!ffprobe) throw new Error("ffprobe not found (needed to inspect video media)");
  let has = "";
  try {
    has = await execFileP(ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", file], 10_000);
  } catch { return null; }
  if (!String(has).trim()) return null;
  const ffmpeg = await resolveBin("ffmpeg");
  if (!ffmpeg) throw new Error("ffmpeg not found (needed to extract video audio)");
  const r = await spawnP(ffmpeg, ["-y", "-i", file, "-vn", "-c:a", "aac", "-b:a", "192k", out], { timeoutMs: 10 * 60_000 });
  if (r.code !== 0) throw new Error(`video audio extraction failed (${r.code}): ${r.stderr.slice(-1000)}`);
  return out;
}

async function resolveMediaAsset(projectDir: string, runDir: string, step: Record<string, any>, index: number): Promise<MediaAsset> {
  const kind = String(step.kind || "image");
  if (kind !== "image" && kind !== "audio" && kind !== "video") throw new Error(`media step ${index}: kind must be image|audio|video`);
  const src = String(step.src || "").trim();
  if (!src) throw new Error(`media step ${index}: src required`);
  if (/^https?:\/\//i.test(src)) {
    const d = await downloadAsset(projectDir, src, kind);
    const audioFile = kind === "video" ? await extractVideoAudio(d.file, join(runDir, `media-audio-${index}.m4a`)) : null;
    let posterFile: string | null = null;
    const poster = String(step.poster || "").trim();
    if (kind === "audio" && poster) {
      posterFile = /^https?:\/\//i.test(poster)
        ? (await downloadAsset(projectDir, poster, "image")).file
        : resolveLocalAsset(projectDir, poster, "image");
    }
    return { index, kind, source: src, file: d.file, hash: d.hash, size: d.size, remote: true, audioFile, posterFile, posterSource: poster || null };
  }
  const file = resolveLocalAsset(projectDir, src, kind);
  const st = statSync(file);
  const audioFile = kind === "video" ? await extractVideoAudio(file, join(runDir, `media-audio-${index}.m4a`)) : null;
  let posterFile: string | null = null;
  const poster = String(step.poster || "").trim();
  if (kind === "audio" && poster) {
    posterFile = /^https?:\/\//i.test(poster)
      ? (await downloadAsset(projectDir, poster, "image")).file
      : resolveLocalAsset(projectDir, poster, "image");
  }
  return { index, kind, source: src, file, hash: sha256(readFileSync(file)), size: st.size, remote: false, audioFile, posterFile, posterSource: poster || null };
}

/** Prefetch one runtime-generated media step (dynamic P1b live) and append it to the run manifest. */
export async function prepareDynamicMediaAsset(projectDir: string, runDir: string, step: Record<string, any>, index: number): Promise<MediaAsset> {
  const asset = await resolveMediaAsset(projectDir, runDir, step, index);
  const prior = readMediaAssets(runDir).filter((a) => Number(a.index) !== Number(index));
  prior.push(asset);
  writeFileSync(join(runDir, MEDIA_MANIFEST), JSON.stringify({ version: 1, assets: prior }, null, 2), "utf8");
  return asset;
}

/** Resolve every media step's source; remote images are cached under project assets/media/remote. */
export async function prepareMediaAssets(scene: DemoScene, projectDir: string, runDir: string): Promise<MediaAsset[]> {
  const steps = Array.isArray(scene.steps) ? scene.steps : [];
  const mediaSteps = steps.filter((s) => s.action === "media");
  const prior = readMediaAssets(runDir);
  // Runtime dynamic media uses high indices and must survive the static prepass rewrite.
  const dynamicPrior = prior.filter((a) => Number(a.index) >= 100000);
  const priorStatic = prior.filter((a) => Number(a.index) < 100000);
  if (priorStatic.length === mediaSteps.length && priorStatic.every((a, i) => a.source === String((mediaSteps[i] as any).src || "") && (a.posterSource || null) === (String((mediaSteps[i] as any).poster || "") || null))) return prior;
  const assets: MediaAsset[] = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].action !== "media") continue;
    assets.push(await resolveMediaAsset(projectDir, runDir, steps[i] as Record<string, any>, i));
  }
  const all = [...assets, ...dynamicPrior];
  writeFileSync(join(runDir, MEDIA_MANIFEST), JSON.stringify({ version: 1, assets: all }, null, 2), "utf8");
  return all;
}

export function readMediaAssets(runDir: string): MediaAsset[] {
  try { return (JSON.parse(readFileSync(join(runDir, MEDIA_MANIFEST), "utf8")) as MediaManifest).assets || []; }
  catch { return []; }
}

const BURN_OVERLAY_TYPES = new Set(["lower-third", "callout", "headline-card", "badge", "arrow"]);
const ARROW_GLYPHS: Record<string, string> = { up: "↑", down: "↓", left: "←", right: "→", "up-left": "↖", "up-right": "↗", "down-left": "↙", "down-right": "↘" };

/** Local image-card overlays can be composited by ffmpeg; remote/HTML overlays stay capture. */
export function burnableImageOverlay(projectDir: string, cue: unknown): { file: string; title?: string; body?: string } | null {
  if (!cue || typeof cue !== "object" || Array.isArray(cue)) return null;
  const c = cue as Record<string, any>;
  if (String(c.type || "") !== "image-card") return null;
  const src = typeof c.src === "string" ? c.src.trim() : "";
  if (!src || /^https?:\/\//i.test(src)) return null;
  try { return { file: resolveLocalAsset(projectDir, src, "image"), title: c.title ? String(c.title) : undefined, body: c.body ? String(c.body) : undefined }; }
  catch { return null; }
}

/** Text overlays that can be burned into a segment with ffmpeg drawtext.
 * Complex overlays (arrow/image-card/block/custom) still use browser capture. */
export function burnableOverlay(cue: unknown): { text: string; type: string; x: string; y: string; color?: string; size?: number; fontFile?: string } | null {
  if (!cue || typeof cue !== "object" || Array.isArray(cue)) return null;
  const c = cue as Record<string, any>;
  const type = String(c.type || "");
  if (!BURN_OVERLAY_TYPES.has(type)) return null;
  let text = "";
  if (type === "headline-card") text = [c.kicker, c.title, c.body].filter(Boolean).join("  ·  ");
  else if (type === "arrow") text = [ARROW_GLYPHS[String(c.direction || "down")] || "↓", c.label].filter(Boolean).join(" ");
  else text = String(c.text || "");
  text = text.trim();
  if (!text) return null;
  const placement = String(c.placement || "bottom-center");
  const pos = placement === "center" ? { x: "(w-text_w)/2", y: "(h-text_h)/2" }
    : placement === "top-left" || placement === "top-right" ? { x: placement === "top-left" ? "40" : "w-text_w-40", y: "40" }
    : placement === "bottom-left" || placement === "bottom-right" ? { x: placement === "bottom-left" ? "40" : "w-text_w-40", y: "h-text_h-60" }
    : { x: "(w-text_w)/2", y: "h-text_h-70" };
  return {
    text, type, x: pos.x, y: pos.y,
    color: type === "arrow" && typeof c.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(c.color) ? c.color : undefined,
    size: type === "arrow" ? 1.6 : 1,
    fontFile: type === "arrow" && existsSync("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf") ? "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf" : undefined,
  };
}

export interface SubtitleCue { text: string; startMs: number; endMs: number }

/** Parse a simple SRT/VTT file with millisecond precision. */
export function parseSubtitleFile(content: string, kind: "srt" | "vtt", offsetMs = 0): SubtitleCue[] {
  const text = String(content || "").replace(/\r\n/g, "\n");
  const time = (v: string): number => {
    const m = /(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})/.exec(v);
    if (!m) return 0;
    return ((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4].padEnd(3, "0")));
  };
  const cues: SubtitleCue[] = [];
  const blocks = text.split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim());
    const idx = lines.findIndex((l) => /\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*-->/.test(l));
    if (idx < 0) continue;
    const m = /(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})/.exec(lines[idx]);
    if (!m) continue;
    const start = time(m[1]) + Math.max(0, Number(offsetMs) || 0);
    const end = time(m[2]) + Math.max(0, Number(offsetMs) || 0);
    const body = lines.slice(idx + 1).join("\n").trim();
    if (body && end > start) cues.push({ text: body, startMs: start, endMs: end });
  }
  return cues;
}

interface TimelineStep { index: number; sourceIndex?: number; mediaIndex?: number; mediaCaptured?: boolean; mediaOverlay?: { file: string; x: number; y: number; width?: number; height?: number; animated?: boolean; durationMs?: number }; mediaConfig?: Record<string, any>; action?: string; tStart?: number; tEnd?: number }
interface MediaProgramResult { file: string; durationMs: number; segments: number }

function imageFilter(width: number, height: number, fit: string, background: string, fps: number): string {
  const bg = (/^#[0-9a-fA-F]{3,8}$/.test(background) ? background : "#0b1020").replace(/^#/, "0x");
  if (fit === "cover") {
    return `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,fps=${fps},format=yuv420p`;
  }
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:${bg},setsar=1,fps=${fps},format=yuv420p`;
}

/**
 * Splice image media segments into the recorded raw video at their timeline positions.
 * The replacement keeps the same time span, so existing subtitle/chapter/camera times
 * remain valid. Returns null when there are no media steps.
 */
export async function buildMediaProgram(args: {
  ffmpegBin: string;
  projectDir: string;
  runDir: string;
  videoFile: string;
  videoDurationMs: number;
  timeline: { leadMs?: number; steps: TimelineStep[] };
  scene: DemoScene;
  assets: MediaAsset[];
  fps: number;
  width: number;
  height: number;
  onLog?: (msg: string) => void;
}): Promise<MediaProgramResult | null> {
  const lead = Number(args.timeline.leadMs) || 0;
  const steps = args.scene.steps as Array<Record<string, any>>;
  const rows = [...(args.timeline.steps || [])]
    .filter((r) => r.action === "media" && !r.mediaCaptured && Number.isFinite(r.tStart) && Number.isFinite(r.tEnd) && (r.tEnd as number) > (r.tStart as number))
    .sort((a, b) => (a.tStart as number) - (b.tStart as number));
  if (!rows.length) return null;
  const rawDur = args.videoDurationMs / 1000;
  const intervals = rows.map((r) => {
    const dynamic = Number.isInteger(r.mediaIndex);
    const index = dynamic ? Number(r.mediaIndex) : (Number.isInteger(r.sourceIndex) ? Number(r.sourceIndex) : r.index);
    const step = dynamic ? (r.mediaConfig || {}) : (steps[index] || {});
    return {
      row: r,
      start: Math.max(0, ((r.tStart as number) + lead) / 1000),
      end: Math.min(rawDur + 0.05, ((r.tEnd as number) + lead) / 1000),
      step,
      asset: args.assets.find((a) => a.index === index),
      snapshot: r.mediaOverlay || null,
    };
  }).filter((x) => x.end > x.start + 0.01 && x.asset && (x.asset.kind === "image" || x.asset.kind === "video" || (x.asset.kind === "audio" && !!x.asset.posterFile)) && String(x.step.kind || x.asset.kind) === x.asset.kind);
  if (!intervals.length) return null;

  const rawPath = resolve(args.runDir, args.videoFile);
  if (!existsSync(rawPath)) throw new Error(`media program: raw video not found: ${args.videoFile}`);
  const argsIn: string[] = ["-y", "-i", rawPath];
  const filters: string[] = [];
  const labels: string[] = [];
  const parts: Array<{ kind: "raw"; start: number; end: number } | { kind: "image" | "video"; duration: number; asset: MediaAsset; step: Record<string, any>; file: string; overlay: { text: string; x: string; y: string; color?: string; size?: number; fontFile?: string } | null; image?: { file: string; title?: string; body?: string } | null; snapshot?: { file: string; x: number; y: number; width?: number; height?: number; animated?: boolean } | null }> = [];
  let prev = 0;
  for (const x of intervals) {
    if (x.start > prev + 0.01) parts.push({ kind: "raw", start: prev, end: Math.min(x.start, rawDur) });
    parts.push({
      kind: x.asset!.kind === "audio" ? "image" : x.asset!.kind as "image" | "video",
      duration: Math.max(0.02, x.end - x.start),
      asset: x.asset!,
      step: x.step,
      file: x.asset!.kind === "audio" ? String(x.asset!.posterFile) : x.asset!.file,
      overlay: burnableOverlay(x.step.overlay),
      image: burnableImageOverlay(args.projectDir, x.step.overlay),
      snapshot: x.snapshot,
    });
    prev = Math.max(prev, x.end);
  }
  if (prev < rawDur - 0.01) parts.push({ kind: "raw", start: prev, end: rawDur });

  let inputIndex = 1;
  for (const p of parts) {
    if (p.kind === "raw") {
      if (p.end <= p.start + 0.01) continue;
      const label = `v${labels.length}`;
      filters.push(`[0:v]trim=start=${p.start.toFixed(3)}:end=${p.end.toFixed(3)},setpts=PTS-STARTPTS,scale=${args.width}:${args.height}:force_original_aspect_ratio=decrease,pad=${args.width}:${args.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${args.fps},format=yuv420p[${label}]`);
      labels.push(label);
    } else {
      const file = p.file;
      const dur = p.duration.toFixed(3);
      if (p.kind === "image") {
        argsIn.push("-loop", "1", "-framerate", String(args.fps), "-t", dur, "-i", file);
      } else {
        const trimStart = Math.max(0, Number(p.step.trimStartMs) || 0) / 1000;
        if (p.step.loop === true) argsIn.push("-stream_loop", "-1");
        argsIn.push("-ss", trimStart.toFixed(3), "-t", dur, "-i", file);
      }
      const label = `v${labels.length}`;
      const bg = String(p.step.background || "#0b1020");
      const base = imageFilter(args.width, args.height, String(p.step.fit || "contain"), bg, args.fps);
      const pad = p.kind === "video" ? `,tpad=stop_mode=clone:stop_duration=${(Number(dur) + 1).toFixed(3)},trim=duration=${dur}` : `,trim=duration=${dur}`;
      let over = "";
      if (p.overlay) {
        const tf = join(args.runDir, `overlay-${p.asset.index}.txt`);
        writeFileSync(tf, p.overlay.text, "utf8");
        const fsz = Math.max(18, Math.round((args.width / 28) * (p.overlay.size || 1)));
        const color = p.overlay.color || "white";
        const font = p.overlay.fontFile ? `fontfile=${p.overlay.fontFile.replace(/\\/g, "/")}:` : "";
        over = `,drawtext=${font}textfile=${tf.replace(/\\/g, "/")}:fontcolor=${color}:fontsize=${fsz}:box=1:boxcolor=black@0.58:boxborderw=12:x=${p.overlay.x}:y=${p.overlay.y}`;
      }
      const mediaInputIndex = inputIndex;
      const overlays: Array<{ label: string; x: string; y: string; scale?: string; animated?: boolean }> = [];
      if (p.image) {
        const ovIndex = inputIndex + 1 + overlays.length;
        const ovLabel = `ov${labels.length}_${overlays.length}`;
        argsIn.push("-loop", "1", "-t", dur, "-i", p.image.file);
        filters.push(`[${ovIndex}:v]scale=${Math.max(120, Math.round(args.width * 0.42))}:-1,format=rgba[${ovLabel}]`);
        overlays.push({ label: ovLabel, x: "(W-w)/2", y: "(H-h)/2" });
      }
      if (p.snapshot?.file) {
        const snapFile = resolve(args.runDir, "shots", p.snapshot.file);
        if (existsSync(snapFile)) {
          const ovIndex = inputIndex + 1 + overlays.length;
          const ovLabel = `ov${labels.length}_${overlays.length}`;
          if (p.snapshot.animated) {
            // Transparent VP9 WebM: play the captured animation once, then hold the
            // last frame for the rest of the media segment.
            const w = Math.max(2, Math.round(Number(p.snapshot.width) || 0)) || args.width;
            const h = Math.max(2, Math.round(Number(p.snapshot.height) || 0)) || args.height;
            argsIn.push("-i", snapFile);
            filters.push(`[${ovIndex}:v]setpts=PTS-STARTPTS,scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba[${ovLabel}]`);
            overlays.push({ label: ovLabel, x: String(Math.round(p.snapshot.x)), y: String(Math.round(p.snapshot.y)), animated: true });
          } else {
            argsIn.push("-loop", "1", "-t", dur, "-i", snapFile);
            filters.push(`[${ovIndex}:v]format=rgba[${ovLabel}]`);
            overlays.push({ label: ovLabel, x: String(Math.round(p.snapshot.x)), y: String(Math.round(p.snapshot.y)) });
          }
        }
      }
      let current = label;
      filters.push(`[${mediaInputIndex}:v]${base}${pad}${over},setpts=PTS-STARTPTS[${current}]`);
      overlays.forEach((ov, oi) => {
        const next = oi === overlays.length - 1 ? label : `tmp${labels.length}_${oi}`;
        const eof = ov.animated ? ":eof_action=repeat:shortest=0" : "";
        filters.push(`[${current}][${ov.label}]overlay=${ov.x}:${ov.y}:format=auto${eof}[${next}]`);
        current = next;
      });
      labels.push(label);
      inputIndex += 1 + overlays.length;
    }
  }
  if (!labels.length) return null;
  filters.push(`${labels.map((l) => `[${l}]`).join("")}concat=n=${labels.length}:v=1:a=0[vout]`);
  const out = "program.mp4";
  const ffArgs = [...argsIn, "-filter_complex", filters.join(";"), "-map", "[vout]", "-an", "-c:v", "libx264", "-crf", "17", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-t", (args.videoDurationMs / 1000).toFixed(3), out];
  args.onLog?.(`media program: ${rows.length} media segment(s), ${parts.length} pieces`);
  const r = await spawnP(args.ffmpegBin, ffArgs, { cwd: args.runDir, timeoutMs: 30 * 60_000 });
  if (r.code !== 0) throw new Error(`media program failed (code ${r.code}): ${r.stderr.slice(-2000)}`);
  return { file: out, durationMs: args.videoDurationMs, segments: rows.length };
}
