/**
 * ffmpeg bootstrap — fetch a portable ffmpeg suite into cacheDir when the host
 * has no ffmpeg on PATH.
 *
 * Sources: BtbN/FFmpeg-Builds GitHub release as primary + gh-proxy mirrors,
 * downloaded with justget (multi-source racing). The cache is disposable:
 * <cacheRoot>/downloads/<archive> and <cacheRoot>/bin/{ffmpeg,ffprobe}[.exe].
 *
 * Linux uses the static tar.xz build; Windows uses the win64 zip. The Linux
 * extraction shells out to tar; Windows extraction uses yauzl (already a
 * video-studio dependency). macOS is intentionally not auto-downloaded: there
 * is no BtbN darwin asset and Homebrew/evermeet is the platform-native path.
 */
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, copyFileSync, chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { execFile } from "node:child_process";

const require_ = createRequire(import.meta.url);

export interface FfmpegSuite {
  ffmpeg: string;
  ffprobe: string;
  source: "cache" | "download";
  archive?: string;
  elapsedMs?: number;
}

interface Asset {
  name: string;
  archive: string;
  kind: "tar.xz" | "zip";
  binaries: string[];
}

export interface EnsureOptions {
  force?: boolean;
  /** Test seam: replace justget. */
  downloadImpl?: (opts: { url: string; mirrors: string[]; output: string; options: Record<string, unknown> }) => Promise<unknown>;
  onLog?: (line: string) => void;
  /** Skip the optional checksums.sha256 lookup (tests/offline). */
  skipChecksum?: boolean;
  /** Explicit expected sha256 (overrides checksums.sha256). */
  checksum?: string;
  /**
   * Fail when no checksum can be obtained. Default reads
   * AITI_FFMPEG_STRICT_CHECKSUMS=1 so a locked-down host can require verification.
   */
  strictChecksum?: boolean;
}

let ensured: Promise<FfmpegSuite> | null = null;
let ensuredRoot = "";

function platformAsset(): Asset | null {
  const arch = process.arch;
  if (process.platform === "linux" && (arch === "x64" || arch === "arm64")) {
    const tag = arch === "x64" ? "linux64" : "linuxarm64";
    const name = `ffmpeg-master-latest-${tag}-gpl.tar.xz`;
    return { name, archive: name, kind: "tar.xz", binaries: ["ffmpeg", "ffprobe"] };
  }
  if (process.platform === "win32" && (arch === "x64" || arch === "arm64")) {
    const tag = arch === "x64" ? "win64" : "winarm64";
    const name = `ffmpeg-master-latest-${tag}-gpl.zip`;
    return { name, archive: name, kind: "zip", binaries: ["ffmpeg.exe", "ffprobe.exe"] };
  }
  return null;
}

/** GitHub primary + China-friendly GitHub proxies. Override with AITI_FFMPEG_MIRRORS. */
/** Asset name for this host, or null when no portable build exists. */
export function ffmpegAssetName(): string | null {
  return platformAsset()?.name ?? null;
}

export function ffmpegSources(name: string): { url: string; mirrors: string[] } {
  const url = `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/${name}`;
  const env = String(process.env.AITI_FFMPEG_MIRRORS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const mirrors = env.length
    ? env.map((prefix) => prefix.endsWith("/") ? `${prefix}${url}` : `${prefix}/${url}`)
    : [
        // Windows host measured: gh-proxy.cc supports HEAD/full streams; the
        // older three return 403/timeouts. Keep them as last-resort racers.
        `https://gh-proxy.cc/${url}`,
        `https://gh-proxy.com/${url}`,
        `https://ghproxy.net/${url}`,
        `https://ghfast.top/${url}`,
      ];
  return { url, mirrors };
}

function cacheBin(root: string, name: string): string {
  return join(root, "bin", process.platform === "win32" ? `${name}.exe` : name);
}

function findFile(root: string, wanted: string): string | null {
  const queue = [root];
  while (queue.length) {
    const dir = queue.shift()!;
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) queue.push(p);
      else if (e.isFile() && e.name.toLowerCase() === wanted.toLowerCase()) return p;
    }
  }
  return null;
}

export function unzipSelected(archive: string, tempDir: string, wanted: string[]): Promise<void> {
  const yauzl = require_("yauzl");
  return new Promise((resolve, reject) => {
    yauzl.open(archive, { lazyEntries: true }, (err: Error | null, zip: any) => {
      if (err || !zip) { reject(err || new Error("cannot open zip")); return; }
      let pending = 0;
      let ended = false;
      const finish = () => { if (ended && pending === 0) resolve(); };
      zip.on("entry", (entry: any) => {
        const name = basename(String(entry.fileName || ""));
        if (!wanted.includes(name) || /\/$/.test(entry.fileName)) { zip.readEntry(); return; }
        zip.openReadStream(entry, (e: Error | null, stream: any) => {
          if (e || !stream) { reject(e || new Error(`cannot read ${entry.fileName}`)); return; }
          pending++;
          const out = join(tempDir, name);
          const ws = createWriteStream(out);
          stream.pipe(ws);
          ws.on("close", () => { pending--; finish(); zip.readEntry(); });
          ws.on("error", reject);
        });
      });
      zip.on("end", () => { ended = true; finish(); });
      zip.on("error", reject);
      zip.readEntry();
    });
  });
}

function execFileP(bin: string, args: string[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 1024 * 1024 }, (err, _stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr || "") }));
      else resolve();
    });
  });
}

async function extractTar(archive: string, tempDir: string): Promise<void> {
  const tar = process.env.TAR_BIN || "tar";
  await execFileP(tar, ["-xJf", archive, "-C", tempDir], 10 * 60_000);
}

export function parseChecksums(text: string, file: string): string | null {
  const want = file.replace(/^.*\//, "").toLowerCase();
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(line.trim());
    if (m && m[2].replace(/^.*\//, "").toLowerCase() === want) return m[1].toLowerCase();
  }
  return null;
}

/** Fetch BtbN's checksums.sha256 (best effort; mirrors reuse the same URL list). */
async function fetchChecksum(name: string, opts: EnsureOptions, log: (s: string) => void): Promise<string | null> {
  if (opts.checksum) return opts.checksum;
  if (opts.skipChecksum) return null;
  const sources = ffmpegSources("checksums.sha256");
  for (const url of [sources.url, ...sources.mirrors]) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) continue;
      const hash = parseChecksums(await r.text(), name);
      if (hash) { log(`checksum ${hash.slice(0, 12)}… from ${url}`); return hash; }
    } catch { /* try next */ }
  }
  return assertChecksum(null, name, opts, log);
}

/**
 * Strict-mode gate: a host can require archive verification
 * (AITI_FFMPEG_STRICT_CHECKSUMS=1) instead of the default warn-and-continue.
 */
export function assertChecksum(hash: string | null, name: string, opts: EnsureOptions, log: (s: string) => void): string | null {
  if (hash) return hash;
  const strict = opts.strictChecksum === true || /^(1|true|yes)$/i.test(String(process.env.AITI_FFMPEG_STRICT_CHECKSUMS || ""));
  if (strict) throw new Error(`checksum unavailable for ${name}: set AITI_FFMPEG_STRICT_CHECKSUMS=0 (or skipChecksum) to allow an unverified download`);
  log("checksum unavailable; continuing without archive verification");
  return null;
}

async function downloadArchive(asset: Asset, root: string, opts: EnsureOptions, log: (s: string) => void): Promise<string> {
  const dir = join(root, "downloads");
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, asset.name);
  if (opts.force) rmSync(archive, { force: true });
  if (existsSync(archive) && statSync(archive).size > 1024 * 1024) {
    log(`using cached archive ${archive}`);
    return archive;
  }
  const { url, mirrors } = ffmpegSources(asset.name);
  const expected = await fetchChecksum(asset.name, opts, log);
  log(`downloading ${asset.name} (${platformLabel()}) with justget: primary + ${mirrors.length} mirrors`);
  const impl = opts.downloadImpl || (async (o) => {
    const jg: any = await import("justget");
    return jg.download(o);
  });
  try {
    await impl({
      url,
      mirrors,
      output: archive,
      options: {
        timeout: 20 * 60_000,
        connectTimeout: 15_000,
        // Start mirrors fast: a missing/failing GitHub should not stall the job.
        primaryWarmupTime: 1500,
        speedThreshold: 256 * 1024,
        fastPrimaryThreshold: 2 * 1024 * 1024,
        sizeThreshold: 10 * 1024 * 1024,
        retries: 2,
        ...(expected ? { checksum: expected, checksumAlgorithm: "sha256" } : {}),
        onProgress: (p: any) => {
          if (!p || !Number.isFinite(p.percentage)) return;
          if (Math.floor(p.percentage) % 10 === 0) log(`download ${p.percentage.toFixed(0)}% · ${(p.speed / 1048576).toFixed(1)} MiB/s`);
        },
      },
    });
  } catch (e) {
    // justget missing or all sources failed: sequential fetch fallback is still
    // useful for constrained hosts, but never hides the original error detail.
    log(`justget failed (${(e as Error).message}); trying sequential fetch`);
    let last: unknown = e;
    for (const u of [url, ...mirrors]) {
      try {
        const r = await fetch(u, { signal: AbortSignal.timeout(20 * 60_000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 1024 * 1024) throw new Error(`short file ${buf.length}`);
        if (expected) {
          const { createHash } = await import("node:crypto");
          const got = createHash("sha256").update(buf).digest("hex");
          if (got !== expected) throw new Error(`checksum mismatch expected ${expected} got ${got}`);
        }
        const { writeFileSync } = await import("node:fs");
        writeFileSync(archive, buf);
        return archive;
      } catch (x) { last = x; }
    }
    throw new Error(`ffmpeg download failed: ${(last as Error)?.message || String(last)}`);
  }
  if (!existsSync(archive)) throw new Error("ffmpeg download produced no archive");
  return archive;
}

function platformLabel(): string {
  return `${process.platform}-${process.arch}`;
}

/** Download/extract the portable suite once per process (single-flight). */
export async function ensureFfmpeg(root: string, opts: EnsureOptions = {}): Promise<FfmpegSuite> {
  const log = opts.onLog || ((s) => console.log(`[video-studio/ffmpeg] ${s}`));
  const ffmpeg = cacheBin(root, "ffmpeg");
  const ffprobe = cacheBin(root, "ffprobe");
  if (!opts.force && existsSync(ffmpeg) && existsSync(ffprobe)) {
    return { ffmpeg, ffprobe, source: "cache" };
  }
  if (!opts.force && ensured && ensuredRoot === root) return ensured;
  if (ensured && ensuredRoot === root && opts.force) { /* re-download */ }
  const run = (async (): Promise<FfmpegSuite> => {
    if (process.env.AITI_FFMPEG_DISABLE_DOWNLOAD === "1") throw new Error("ffmpeg missing and AITI_FFMPEG_DISABLE_DOWNLOAD=1");
    const asset = platformAsset();
    if (!asset) throw new Error(`no portable ffmpeg asset for ${platformLabel()} — install ffmpeg or set AITI_FFMPEG_BIN`);
    const started = Date.now();
    const archive = await downloadArchive(asset, root, opts, log);
    const temp = join(root, "extract");
    rmSync(temp, { recursive: true, force: true });
    mkdirSync(temp, { recursive: true });
    if (asset.kind === "tar.xz") await extractTar(archive, temp);
    else await unzipSelected(archive, temp, asset.binaries);
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    for (const b of asset.binaries) {
      const src = findFile(temp, b);
      if (!src) throw new Error(`archive did not contain ${b}`);
      const dest = join(binDir, b);
      copyFileSync(src, dest);
      if (process.platform !== "win32") chmodSync(dest, 0o755);
    }
    rmSync(temp, { recursive: true, force: true });
    await execFileP(ffmpeg, ["-version"], 15_000);
    await execFileP(ffprobe, ["-version"], 15_000);
    log(`ready ${ffmpeg} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    return { ffmpeg, ffprobe, source: "download", archive, elapsedMs: Date.now() - started };
  })();
  ensured = run;
  ensuredRoot = root;
  try { return await run; } finally { if (ensured === run) ensured = null; }
}

export function cachedFfmpeg(root: string): FfmpegSuite | null {
  const ffmpeg = cacheBin(root, "ffmpeg");
  const ffprobe = cacheBin(root, "ffprobe");
  return existsSync(ffmpeg) && existsSync(ffprobe) ? { ffmpeg, ffprobe, source: "cache" } : null;
}

export function ffmpegCacheBin(root: string): string {
  return join(root, "bin");
}

export function removeCachedFfmpeg(root: string): void {
  rmSync(join(root, "bin"), { recursive: true, force: true });
  rmSync(join(root, "downloads"), { recursive: true, force: true });
  rmSync(join(root, "extract"), { recursive: true, force: true });
}
