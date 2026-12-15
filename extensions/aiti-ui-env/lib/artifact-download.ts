/**
 * Artifact download layer: justget (multi-connection racing) → fetch fallback → size/sha check.
 *
 * Why a shared helper instead of two hand-written `fetch()` calls (what we had):
 *   - justget splits the file into ranges and races mirrors; on a 2.4 MB installer over a slow
 *     line this halved the wall time (15-21s single stream → 8.4s, measured 2026-12-11).
 *   - Windows installers are re-downloaded on every retry unless the cache is validated, so a
 *     hit check (size + sha256) matters more than raw speed for the second run.
 *   - Neither TightVNC nor UltraVNC has a public mirror, so mirrors are *opt-in* through env
 *     (`*_MIRRORS`); when a user points at an internal mirror justget races it against the
 *     official URL and any bad copy is caught by the checks below.
 *
 * Integrity policy: sha256 is advisory (cache-hit test + mirror sanity warning), the code
 * signature checked by the caller is authoritative — an upstream re-publish of the same version
 * must not brick installs, but a tampered/broken mirror must never be executed.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

export interface ArtifactSpec {
  /** Short name for logs and cache bookkeeping (e.g. "tightvnc-msi"). */
  name: string;
  /** [primary, ...fallbacks]; `*_MIRRORS` env entries are appended by the caller. */
  urls: string[];
  /** Absolute output path (inside ctx.cacheDir). */
  output: string;
  /** Expected sha256 (lowercase hex). Advisory: see the integrity policy above. */
  sha256?: string;
  /** Reject anything smaller (catches HTML error pages / interrupted installers). */
  minBytes: number;
  /** Known size; used for the cache-hit test and to flag an upstream re-publish. */
  expectedBytes?: number;
  timeoutMs?: number;
}

export interface ArtifactResult {
  ok: boolean;
  /** true = the cached file was good, no network was used. */
  reused: boolean;
  via?: "cache" | "justget" | "fetch";
  source?: string;
  bytes?: number;
  ms?: number;
  sha256Actual?: string;
  hashMatched?: boolean;
  error?: string;
}

type JgDownload = (opts: { url: string; output: string; mirrors?: string[]; options?: Record<string, unknown> }) => Promise<unknown>;
let _jg: JgDownload | null | undefined;

/** justget is resolved from the shared runtime root at call time (it is not vendored into the
 *  extension directory); a resolution failure must degrade to fetch, never fail the install. */
async function loadJustget(): Promise<JgDownload | null> {
  if (_jg !== undefined) return _jg;
  try {
    const mod: any = await import("justget");
    _jg = typeof mod?.download === "function" ? (mod.download as JgDownload) : null;
  } catch { _jg = null; }
  return _jg;
}

function fileSize(file: string): number {
  try { return statSync(file).size; } catch { return -1; }
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (d) => h.update(d))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}

/** Append one JSON line per attempt; failures here must never break a download. */
function logLine(output: string, name: string, entry: Record<string, unknown>): void {
  try {
    const dir = join(dirname(output), "logs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.download.log`), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { flag: "a" });
  } catch { /* best effort */ }
}

async function justgetToFile(urls: string[], target: string, timeoutMs: number): Promise<boolean> {
  const dl = await loadJustget();
  if (!dl) return false;
  const [url, ...mirrors] = urls;
  // Chunk count defaults to justget's own 'auto' strategy; operators on a very fast/large-file
  // path can pin it (16 chunks measured ~15% better on a small installer over a saturated line).
  const chunks = Number(process.env.UI_ENV_DOWNLOAD_CHUNKS || 0);
  rmSync(target, { force: true });
  try {
    await dl({ url, output: target, mirrors, options: { timeout: timeoutMs, ...(chunks > 0 ? { chunks } : {}) } });
    return fileSize(target) > 0;
  } catch {
    rmSync(target, { force: true });
    return false;
  }
}

/** Open a URL with plain http/https (no keep-alive agent), following redirects.
 *  Deliberately not fetch(): undici's global pool keeps sockets alive past the
 *  response, and on Windows a force-exit (test runner) can then trip a libuv
 *  assertion while the async close handle is still pending. A non-keep-alive
 *  request closes its socket as soon as the body ends. */
function openUrl(url: string, timeoutMs: number, redirects = 5): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const attempt = (u: string, left: number) => {
      const request = u.startsWith("https:") ? httpsRequest : httpRequest;
      const req = request(u, { agent: false, timeout: timeoutMs }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && left > 0) {
          res.resume(); // drain the redirect body
          attempt(new URL(res.headers.location, u).toString(), left - 1);
          return;
        }
        if (status < 200 || status >= 300) { res.resume(); reject(new Error(`HTTP ${status}`)); return; }
        resolve(res);
      });
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end();
    };
    attempt(url, redirects);
  });
}

async function fetchToFile(url: string, target: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await openUrl(url, timeoutMs);
    rmSync(target, { force: true });
    await pipeline(res, createWriteStream(target));
    return fileSize(target) > 0;
  } catch {
    rmSync(target, { force: true });
    return false;
  }
}

/** Download (or reuse) one artifact. Never throws: every failure is reported in the result. */
export async function downloadArtifact(spec: ArtifactSpec, log?: (m: string) => void): Promise<ArtifactResult> {
  const t0 = Date.now();
  const say = (m: string) => { try { log?.(m); } catch { /* ignore */ } };
  const timeoutMs = spec.timeoutMs ?? Number(process.env.UI_ENV_DOWNLOAD_TIMEOUT_MS || 180_000);
  mkdirSync(dirname(spec.output), { recursive: true });

  // 1) Cache hit: no network at all (the common case for a retried install).
  const cached = fileSize(spec.output);
  if (cached >= spec.minBytes) {
    const hash = spec.sha256 ? await sha256File(spec.output) : undefined;
    const hashOk = !spec.sha256 || hash === spec.sha256.toLowerCase();
    const sizeOk = !spec.expectedBytes || cached === spec.expectedBytes;
    if (hashOk && sizeOk) {
      say(`reuse ${spec.output} (${cached}B)`);
      logLine(spec.output, spec.name, { via: "cache", bytes: cached, ms: Date.now() - t0, reused: true });
      return { ok: true, reused: true, via: "cache", bytes: cached, ms: Date.now() - t0, sha256Actual: hash, hashMatched: true };
    }
    // A stale/partial cache must not be reused: drop it and fetch a fresh copy.
    say(`cache rejected (size ${cached}, expected ${spec.expectedBytes ?? "?"}; hash ${hash ?? "-"})`);
    rmSync(spec.output, { force: true });
  }

  const urls = spec.urls.filter(Boolean);
  if (urls.length === 0) return { ok: false, reused: false, error: "no download url configured" };

  // 2) justget racing (skipped when the operator forces the plain path).
  const forceFetch = /^(1|true|yes)$/i.test(process.env.UI_ENV_DOWNLOAD_NO_JUSTGET || "");
  const part = spec.output + ".part";
  let via: "justget" | "fetch" | null = null;
  let source = "";
  if (!forceFetch && await justgetToFile(urls, part, timeoutMs)) {
    via = "justget";
    source = urls[0];
    say(`justget ok ${urls.length} source(s)`);
  } else {
    // 3) Fallback: sequential single-stream fetch (works even without justget installed).
    for (const url of urls) {
      if (await fetchToFile(url, part, timeoutMs)) { via = "fetch"; source = url; say(`fetch ok ${url}`); break; }
      say(`fetch failed ${url}`);
    }
  }
  if (!via) {
    logLine(spec.output, spec.name, { via: null, ms: Date.now() - t0, error: "all sources failed" });
    return { ok: false, reused: false, error: "download failed (justget and fetch)" };
  }

  const bytes = fileSize(part);
  if (bytes < spec.minBytes) {
    rmSync(part, { force: true });
    logLine(spec.output, spec.name, { via, source, bytes, ms: Date.now() - t0, error: "too small" });
    return { ok: false, reused: false, via, source, bytes, error: `downloaded ${bytes}B < ${spec.minBytes}B` };
  }

  renameSync(part, spec.output);
  const hashActual = spec.sha256 ? await sha256File(spec.output) : undefined;
  const hashMatched = !spec.sha256 || hashActual === spec.sha256.toLowerCase();
  if (!hashMatched) {
    // Advisory only: the caller's signature check decides. Log loudly so a mirror/user can see it.
    say(`sha256 mismatch: expected ${spec.sha256}, got ${hashActual} (continuing; signature decides)`);
  }
  logLine(spec.output, spec.name, { via, source, bytes, ms: Date.now() - t0, hashMatched });
  return { ok: true, reused: false, via, source, bytes, ms: Date.now() - t0, sha256Actual: hashActual, hashMatched };
}