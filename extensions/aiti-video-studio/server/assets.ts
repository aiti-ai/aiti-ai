/**
 * project assets — upload/preview/list/trim files under <project>/assets.
 *
 * Accepts media and subtitle files only; names are reduced to a basename and
 * collisions get a numeric suffix. Reads are containment-checked and refuse
 * symlinks so scene paths can never escape the project directory.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { isSharedOnlyPath, listSharedFiles, resolveProjectReadPath } from "./shared-root.ts";

export const ASSET_MAX_BYTES = 250 * 1024 * 1024;
const ALLOWED = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".mp4", ".webm", ".mov", ".m4a", ".mp3", ".wav", ".ogg", ".flac", ".srt", ".vtt"]);

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);
const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".ogg", ".flac"]);
const VIDEO_EXT = new Set([".mp4", ".webm", ".mov"]);
const SUBTITLE_EXT = new Set([".srt", ".vtt"]);

export type AssetKind = "image" | "audio" | "video" | "subtitle" | "other";

export interface ProjectAssetInfo {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  kind: AssetKind;
  /** Scene step indexes that reference this asset (0-based). */
  usage: number[];
  /** Resolved from the read-only shared root (no project-local override). */
  readOnly?: boolean;
}

export function sanitizeAssetName(name: string): string {
  const base = basename(String(name || "")).replace(/[^\w.\- ()\u4e00-\u9fff]/g, "_").trim();
  if (!base || base === "." || base === "..") throw new Error("invalid asset name");
  if (!ALLOWED.has(extname(base).toLowerCase())) throw new Error(`unsupported asset type: ${extname(base) || "(none)"}`);
  return base.slice(0, 160);
}

export function assetKindOf(path: string): AssetKind {
  const ext = extname(String(path || "")).toLowerCase();
  if (IMAGE_EXT.has(ext)) return "image";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (VIDEO_EXT.has(ext)) return "video";
  if (SUBTITLE_EXT.has(ext)) return "subtitle";
  return "other";
}

export function saveProjectAsset(projectDir: string, name: string, buf: Buffer): { path: string; size: number } {
  if (!buf.length) throw new Error("empty asset");
  if (buf.length > ASSET_MAX_BYTES) throw new Error("asset exceeds 250MB");
  const safe = sanitizeAssetName(name);
  const dir = join(projectDir, "assets");
  mkdirSync(dir, { recursive: true });
  const stem = safe.slice(0, safe.length - extname(safe).length);
  const ext = extname(safe);
  let file = safe;
  for (let i = 1; existsSync(join(dir, file)); i++) file = `${stem}-${i}${ext}`;
  const abs = join(dir, file);
  writeFileSync(abs, buf);
  return { path: `assets/${file}`, size: statSync(abs).size };
}

/** Resolve a readable asset path: project assets/ first, then the read-only shared root. */
export function resolveProjectAssetRead(projectDir: string, rel: string): string | null {
  return resolveProjectReadPath(projectDir, rel, { subdir: "assets" });
}

/** Resolve an asset that may be written to; shared-only assets are read-only. */
function resolveWritableAsset(projectDir: string, rel: string): string {
  const abs = resolveProjectAsset(projectDir, rel);
  if (abs) return abs;
  if (isSharedOnlyPath(projectDir, rel)) {
    throw new Error(`asset is in the read-only shared root and cannot be modified: ${rel}`);
  }
  throw new Error("asset not found");
}

/** Overwrite an existing asset while keeping its path (used by the assets workbench). */
export function replaceProjectAsset(projectDir: string, rel: string, buf: Buffer): { path: string; size: number } {
  if (!buf.length) throw new Error("empty asset");
  if (buf.length > ASSET_MAX_BYTES) throw new Error("asset exceeds 250MB");
  const abs = resolveWritableAsset(projectDir, rel);
  sanitizeAssetName(basename(abs));
  writeFileSync(abs, buf);
  return { path: String(rel).replace(/\\/g, "/"), size: statSync(abs).size };
}

/** Resolve a project-relative asset path; rejects traversal, symlinks and misses. */
export function resolveProjectAsset(projectDir: string, rel: string): string | null {
  const clean = String(rel || "").replace(/\\/g, "/");
  if (!clean || clean.startsWith("/") || clean.split("/").some((p) => p === "..")) return null;
  const abs = resolve(projectDir, clean);
  if (!abs.startsWith(resolve(projectDir) + sep)) return null;
  try {
    if (!existsSync(abs) || lstatSync(abs).isSymbolicLink() || !statSync(abs).isFile()) return null;
    return abs;
  } catch { return null; }
}

export function readProjectAssetText(projectDir: string, rel: string): string {
  const abs = resolveProjectAssetRead(projectDir, rel);
  if (!abs) throw new Error("asset not found");
  if (statSync(abs).size > 1024 * 1024) throw new Error("asset too large");
  return readFileSync(abs, "utf8");
}

function walkStrings(value: unknown, visit: (s: string) => void): void {
  if (typeof value === "string") { visit(value); return; }
  if (Array.isArray(value)) { for (const v of value) walkStrings(v, visit); return; }
  if (value && typeof value === "object") for (const v of Object.values(value as Record<string, unknown>)) walkStrings(v, visit);
}

function normalizeRef(s: string): string | null {
  let p = String(s || "").trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  return p.startsWith("assets/") ? p : null;
}

/** Map asset path → step indexes that reference it (scene steps only). */
export function assetUsageByStep(scene: unknown): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const steps = (scene as { steps?: unknown[] } | null)?.steps;
  if (!Array.isArray(steps)) return out;
  steps.forEach((step, index) => {
    const seen = new Set<string>();
    walkStrings(step, (s) => {
      const p = normalizeRef(s);
      if (p) seen.add(p);
    });
    for (const p of seen) {
      const list = out.get(p) || [];
      list.push(index);
      out.set(p, list);
    }
  });
  return out;
}

/** Recursively list assets under <project>/assets (skips .trash/.thumbs/symlinks). */
export function listProjectAssets(projectDir: string, scene?: unknown): ProjectAssetInfo[] {
  const root = join(projectDir, "assets");
  if (!existsSync(root)) return [];
  const usage = assetUsageByStep(scene);
  const rows: ProjectAssetInfo[] = [];
  const visit = (dir: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const abs = join(dir, ent.name);
      let lst;
      try { lst = lstatSync(abs); } catch { continue; }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) { visit(abs); continue; }
      if (!lst.isFile()) continue;
      const rel = relative(projectDir, abs).replace(/\\/g, "/");
      const st = statSync(abs);
      rows.push({
        path: rel,
        name: ent.name,
        size: st.size,
        mtimeMs: st.mtimeMs,
        kind: assetKindOf(rel),
        usage: usage.get(rel) || [],
      });
    }
  };
  visit(root);
  const seen = new Set(rows.map((row) => row.path));
  for (const file of listSharedFiles(projectDir, "assets")) {
    if (seen.has(file.path)) continue;
    rows.push({
      path: file.path,
      name: basename(file.path),
      size: file.size,
      mtimeMs: file.mtimeMs,
      kind: assetKindOf(file.path),
      usage: usage.get(file.path) || [],
      readOnly: true,
    });
  }
  rows.sort((a, b) => a.path.localeCompare(b.path, "en"));
  return rows;
}

function run(cmd: string, args: string[], timeoutMs = 15000): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr?.on("data", (d) => { err = (err + d.toString()).slice(-2000); });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } reject(new Error(`${cmd} timed out`)); }, timeoutMs);
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolvePromise();
      else reject(new Error(`${cmd} exited ${code}${err ? `: ${err.trim()}` : ""}`));
    });
  });
}

/**
 * Delete an asset. Prefer the desktop trash (gio/trash-put); fall back to
 * assets/.trash so a mistaken delete is still recoverable inside the project.
 */
export async function deleteProjectAsset(projectDir: string, rel: string): Promise<{ path: string; trashedTo: string }> {
  const abs = resolveWritableAsset(projectDir, rel);
  try { await run("gio", ["trash", abs], 8000); return { path: rel, trashedTo: "system trash" }; } catch { /* try next */ }
  try { await run("trash-put", [abs], 8000); return { path: rel, trashedTo: "system trash" }; } catch { /* fall back */ }
  const dir = join(projectDir, "assets", ".trash");
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, `${Date.now()}-${basename(abs)}`);
  renameSync(abs, dest);
  return { path: rel, trashedTo: relative(projectDir, dest).replace(/\\/g, "/") };
}

/** Trim audio/video into a new asset (re-encode for frame-accurate cut points). */
export async function trimProjectAsset(
  projectDir: string,
  rel: string,
  startMs: number,
  endMs: number,
  outName?: string,
): Promise<{ path: string; size: number; durationMs: number }> {
  const abs = resolveWritableAsset(projectDir, rel);
  const kind = assetKindOf(rel);
  if (kind !== "audio" && kind !== "video") throw new Error("only audio/video can be trimmed");
  const start = Math.max(0, Math.round(Number(startMs) || 0));
  const end = Math.round(Number(endMs) || 0);
  if (!(end > start + 50)) throw new Error("endMs must be greater than startMs by at least 50ms");
  const ext = extname(abs).toLowerCase();
  const stem = basename(abs, extname(abs));
  const target = outName
    ? sanitizeAssetName(outName)
    : `${stem}-trim-${start}-${end}${ext}`;
  if (extname(target).toLowerCase() !== ext) throw new Error(`output name must end with ${ext}`);
  const dir = join(projectDir, "assets");
  const safeStem = target.slice(0, target.length - extname(target).length);
  let file = target;
  for (let i = 1; existsSync(join(dir, file)); i++) file = `${safeStem}-${i}${ext}`;
  const out = join(dir, file);
  const sec = (ms: number) => (ms / 1000).toFixed(3);
  const codec = kind === "video"
    ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"]
    : ext === ".wav" ? ["-vn", "-c:a", "pcm_s16le"]
      : ext === ".mp3" ? ["-vn", "-c:a", "libmp3lame", "-q:a", "2"]
        : ext === ".m4a" ? ["-vn", "-c:a", "aac", "-b:a", "128k"]
          : ext === ".ogg" ? ["-vn", "-c:a", "libvorbis", "-q:a", "4"]
            : ["-vn"];
  await run("ffmpeg", ["-y", "-loglevel", "error", "-ss", sec(start), "-i", abs, "-t", sec(end - start), ...codec, out], 120000);
  return { path: `assets/${file}`, size: statSync(out).size, durationMs: end - start };
}

/** Render a cached thumbnail/waveform for an asset image/video/audio. */
export async function renderAssetThumb(
  projectDir: string,
  rel: string,
  cacheDir: string,
  width = 320,
): Promise<string> {
  const abs = resolveProjectAssetRead(projectDir, rel);
  if (!abs) throw new Error("asset not found");
  const kind = assetKindOf(rel);
  if (kind !== "image" && kind !== "video" && kind !== "audio") throw new Error("no thumbnail for this asset type");
  const w = Math.max(80, Math.min(800, Math.round(Number(width) || 320)));
  const st = statSync(abs);
  const hash = createHash("sha1").update(`${abs}|${st.size}|${st.mtimeMs}|${w}|v2`).digest("hex").slice(0, 20);
  const dir = join(cacheDir, "video-studio", "asset-thumbs");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${hash}.jpg`);
  if (existsSync(out)) return out;
  const args = kind === "image"
    ? ["-y", "-loglevel", "error", "-i", abs, "-vf", `scale=${w}:-2:force_original_aspect_ratio=decrease,format=rgb24`, "-frames:v", "1", "-q:v", "4", out]
    : kind === "video"
      ? ["-y", "-loglevel", "error", "-ss", "1", "-i", abs, "-frames:v", "1", "-vf", `scale=${w}:-2:force_original_aspect_ratio=decrease,format=rgb24`, "-q:v", "4", out]
      : ["-y", "-loglevel", "error", "-i", abs, "-filter_complex", `showwavespic=s=${w}x${Math.round(w * 0.38)}:colors=#6366f1`, "-frames:v", "1", out];
  await run("ffmpeg", args, 30000);
  return out;
}
