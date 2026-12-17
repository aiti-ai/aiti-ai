/**
 * aiti-editor · image OCR (server side).
 *
 * Why server side: every image the app shows already lives on the backend (message
 * attachments are base64 in the session store, file images are on disk), and the host
 * usually has an OCR engine installed. Doing it here keeps the browser bundle small and
 * makes the result cacheable for every client.
 *
 * Provider seam (config: `<configDir>/ocr.json`, optional):
 *   { "provider": "tesseract" | "mcp",
 *     "langs": "chi_sim+eng",
 *     "bin": "C:/Program Files/Tesseract-OCR/tesseract.exe",   // when PATH lies (Windows services)
 *     "mcp": { "url": "http://127.0.0.1:8931/mcp", "tool": "ocr_image",
 *              "args": { "image": "{{dataUrl}}" }, "headers": { "authorization": "Bearer …" } } }
 * - `tesseract` (default): word-level boxes → the client can lay a transparent text layer
 *   over the image for drag-to-select.
 * - `mcp`: calls an image-capable MCP server over streamable HTTP. Most such tools return
 *   plain text only, so the result carries `plain: true` and the client falls back to a
 *   copyable text panel (no geometry).
 *
 * Caching: `<cacheDir>/ocr/<sha256(bytes)+langs+provider>.json`. OCR is expensive (seconds
 * per image, CPU-bound) and the same image is opened repeatedly, so the disk cache is the
 * primary path — same idea as the TTS cache.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileAsync, whichBin } from "@aiti-ai/ext-shared/exec-async";

export interface OcrWord {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  /** tesseract confidence 0-100 */
  conf: number;
}

export interface OcrResult {
  ok: boolean;
  provider: string;
  width: number;
  height: number;
  words: OcrWord[];
  /** Provider returned text without geometry (MCP-style): the client shows a text panel. */
  plain?: boolean;
  text?: string;
  cached?: boolean;
  ms?: number;
  langs?: string[];
  error?: string;
}

/** Input guard: OCR is CPU-heavy, so refuse absurd payloads before spawning anything. */
export const OCR_MAX_BYTES = 24 * 1024 * 1024;
/** One image at a time: tesseract is CPU-bound and pi-web must stay responsive. */
const OCR_CONCURRENCY = 1;
const OCR_TIMEOUT_MS = 90_000;
/** MCP request cap (initialize / tools-call round trips). */
const MCP_TIMEOUT_MS = 60_000;
const LANGS_TTL_MS = 10 * 60 * 1000;


/**
 * Identify an image by its magic bytes. The declared mime/ext is a hint from the
 * caller (a data URL prefix, a file suffix) — trusting it means handing arbitrary
 * files to tesseract, which answers with a wall of Leptonica errors instead of a
 * usable message.
 */
export function sniffImage(buf: Buffer): { mime: string; ext: string } | null {
  if (!buf || buf.length < 4) return null;
  const b = buf;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: "image/png", ext: "png" };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { mime: "image/gif", ext: "gif" };
  if (b[0] === 0x42 && b[1] === 0x4d) return { mime: "image/bmp", ext: "bmp" };
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0)) return { mime: "image/tiff", ext: "tif" };
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return { mime: "image/webp", ext: "webp" };
  return null;
}

// ── engine discovery ────────────────────────────────────────────────────────

let binCache: { path: string; bin: string | null } | null = null;

function isExecutable(p: string): boolean {
  try {
    return whichBin(p) !== null;
  } catch {
    return false;
  }
}

/**
 * Path of the tesseract CLI, or null when the host has none.
 * `ocr.json` may name it explicitly (`{ "bin": "C:/Program Files/Tesseract-OCR/tesseract.exe" }`):
 * a Windows service often keeps a PATH that predates the install, so discovery alone
 * would report "not installed" on a machine that has it.
 */
export function tesseractBin(configDir?: string): string | null {
  const override = configDir ? readOcrConfig(configDir)?.bin : undefined;
  // A stale/wrong override must degrade to discovery, never to "OCR unavailable".
  if (override && isExecutable(override)) return override;
  const path = process.env.PATH || "";
  if (binCache?.path === path) return binCache.bin;
  const bin = whichBin("tesseract");
  binCache = { path, bin };
  return bin;
}

let langsCache: { at: number; langs: string[] } | null = null;
/** Drop engine/language probes after an install changed the machine (PATH string unchanged). */
export function invalidateOcrCaches(): void {
  binCache = null;
  langsCache = null;
}
/** Installed tessdata languages (cached; `refresh` re-probes). */
export async function tesseractLangs(configDir?: string, refresh = false): Promise<string[]> {
  if (!refresh && langsCache && Date.now() - langsCache.at < LANGS_TTL_MS) return langsCache.langs;
  const bin = tesseractBin(configDir);
  if (!bin) return [];
  const tessdataDir = readOcrConfig(configDir)?.tessdataDir;
  try {
    const out = await execFileAsync(bin, tessdataDir ? ["--tessdata-dir", tessdataDir, "--list-langs"] : ["--list-langs"], { timeoutMs: 15_000 });
    const langs = out.split(/\r?\n/).map((s) => s.trim())
      .filter((s) => s && !/^list of available/i.test(s) && !s.includes(":"));
    langsCache = { at: Date.now(), langs };
    return langs;
  } catch {
    return [];
  }
}

/** Requested `+`-separated languages, narrowed to the ones actually installed. */
export function pickLangs(available: string[], requested?: string): string[] {
  const want = String(requested || "").split("+").map((s) => s.trim()).filter(Boolean);
  const pool = want.length ? want : ["chi_sim", "eng"];
  const picked = pool.filter((l) => available.includes(l));
  if (picked.length) return picked;
  return available.filter((l) => l !== "osd").slice(0, 1);
}

// ── TSV parsing ─────────────────────────────────────────────────────────────

/** Parse tesseract's `tsv` output: page size from level 1, words from level 5. */
export function parseTsv(tsv: string): { width: number; height: number; words: OcrWord[] } {
  let width = 0, height = 0;
  const words: OcrWord[] = [];
  const lines = String(tsv || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.charCodeAt(0) < 48 || line.charCodeAt(0) > 57) continue; // header / blank
    const cols = line.split("\t");
    if (cols.length < 12) continue;
    const level = Number(cols[0]);
    if (level === 1) {
      width = Number(cols[8]) || 0;   // page width lives in the word columns for level 1
      height = Number(cols[9]) || 0;
      continue;
    }
    if (level !== 5) continue;
    const text = cols.slice(11).join("\t").trim();
    if (!text) continue;
    const conf = Number(cols[10]);
    const left = Number(cols[6]) || 0;
    const top = Number(cols[7]) || 0;
    const w = Number(cols[8]) || 0;
    const h = Number(cols[9]) || 0;
    if (!w || !h) continue;
    words.push({
      text,
      left,
      top,
      width: w,
      height: h,
      conf: Number.isFinite(conf) ? Math.max(0, Math.round(conf * 10) / 10) : 0,
    });
  }
  return { width, height, words };
}

// ── concurrency gate ────────────────────────────────────────────────────────

let active = 0;
const waiters: Array<() => void> = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  // `while` (not `if`): a caller that woke up must re-check, or two queued calls plus a
  // fresh one would run together and OCR would hammer the CPU twice over.
  while (active >= OCR_CONCURRENCY) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  active++;
  try {
    return await fn();
  } finally {
    active--;
    const next = waiters.shift();
    if (next) next();
  }
}

// ── cache ───────────────────────────────────────────────────────────────────

function cacheDirOf(cacheDir: string): string {
  const dir = join(cacheDir, "ocr");
  try { mkdirSync(dir, { recursive: true }); } catch { /* created by another request */ }
  return dir;
}

function cacheKey(buf: Buffer, langs: string[], provider: string): string {
  return createHash("sha256").update(buf).update("|" + provider + "|" + langs.join("+")).digest("hex").slice(0, 40);
}

async function readCache(cacheDir: string, key: string): Promise<OcrResult | null> {
  try {
    const raw = await readFile(join(cacheDirOf(cacheDir), key + ".json"), "utf8");
    const parsed = JSON.parse(raw) as OcrResult;
    return parsed && parsed.ok ? { ...parsed, cached: true, ms: 0 } : null;
  } catch {
    return null;
  }
}

async function writeCache(cacheDir: string, key: string, result: OcrResult): Promise<void> {
  try {
    const target = join(cacheDirOf(cacheDir), key + ".json");
    const tmp = target + "." + process.pid + ".tmp";
    await writeFile(tmp, JSON.stringify({ ...result, cached: undefined, ms: undefined }));
    await rename(tmp, target);
  } catch { /* a cache write failure must never fail the request */ }
}

// ── tesseract ───────────────────────────────────────────────────────────────

async function runTesseract(bin: string, file: string, langs: string[], tessdataDir?: string): Promise<{ width: number; height: number; words: OcrWord[] }> {
  const args = [file, "stdout", "-l", langs.join("+"), "--psm", "3"];
  // A user-writable tessdata (auto-install fallback when the system dir is not writable)
  // carries the language data; without the flag tesseract only sees its compiled default.
  if (tessdataDir) args.push("--tessdata-dir", tessdataDir);
  // Ask for TSV via -c instead of the `tsv` config file: config files live inside
  // tessdata/configs, which the fallback directory does not carry.
  args.push("-c", "tessedit_create_tsv=1");
  const out = await execFileAsync(bin, args, {
    timeoutMs: OCR_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  });
  return parseTsv(out);
}

// ── MCP provider (streamable HTTP JSON-RPC) ─────────────────────────────────

interface McpConfig {
  url: string;
  tool: string;
  args?: Record<string, string>;
  headers?: Record<string, string>;
}

/** Minimal streamable-HTTP MCP client: initialize → tools/call, text content only. */
async function mcpOcr(cfg: McpConfig, dataUrl: string): Promise<OcrResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(cfg.headers || {}),
  };
  let sessionId = "";
  const post = async (payload: unknown): Promise<any> => {
    const res = await fetch(cfg.url, {
      method: "POST",
      headers: sessionId ? { ...headers, "mcp-session-id": sessionId } : headers,
      body: JSON.stringify(payload),
      // A hung MCP server must not hold the single OCR slot forever.
      signal: AbortSignal.timeout(MCP_TIMEOUT_MS),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) sessionId = sid;
    const text = await res.text();
    if (!res.ok) throw new Error("MCP " + res.status + ": " + text.slice(0, 200));
    // The server answers as SSE (`event: message\ndata: {…}`) or as plain JSON; a stream may
    // carry several events (progress + result), so pick the JSON-RPC reply rather than glue them.
    const wanted = (payload as { id?: number })?.id;
    // NOTE: no outer array here — candidates must be string[] (an extra wrapper would make
    // JSON.parse receive a string[] and silently skip every SSE reply below).
    const candidates = /^data:/m.test(text)
      ? text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim())
      : [text.trim()];
    let fallback: any = null;
    for (const c of candidates) {
      if (!c) continue;
      let parsed: any;
      try { parsed = JSON.parse(c); } catch { continue; }
      if (parsed && typeof parsed === "object" && "jsonrpc" in parsed) {
        if (wanted === undefined || parsed.id === wanted) return parsed;
        fallback = fallback ?? parsed;
      }
    }
    return fallback;
  };

  await post({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "aiti-editor-ocr", version: "1.0" } },
  });
  await post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });

  const args: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.args || {})) args[k] = v === "{{dataUrl}}" ? dataUrl : v;
  if (!Object.keys(args).length) args.image = dataUrl;

  const reply = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: cfg.tool, arguments: args } });
  if (reply?.error) throw new Error("MCP tool error: " + (reply.error.message || "unknown"));
  const content = reply?.result?.content;
  const text = Array.isArray(content)
    ? content.filter((c: any) => c && c.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("\n")
    : (typeof reply?.result === "string" ? reply.result : "");
  return { ok: true, provider: "mcp", width: 0, height: 0, words: [], plain: true, text };
}

// ── public API ──────────────────────────────────────────────────────────────

export interface OcrOptions {
  langs?: string;
  /** Ignore the disk cache and run the engine again. */
  refresh?: boolean;
}

/** OCR one image buffer. Never throws: failures come back as `{ ok: false, error }`. */
export async function ocrImageBuffer(
  cacheDir: string,
  configDir: string,
  buf: Buffer,
  opts: OcrOptions = {},
): Promise<OcrResult> {
  const started = Date.now();
  if (!buf?.length) return { ok: false, provider: "none", width: 0, height: 0, words: [], error: "empty image" };
  if (buf.length > OCR_MAX_BYTES) {
    return { ok: false, provider: "none", width: 0, height: 0, words: [], error: "image is too large (" + Math.round(buf.length / 1048576) + "MB)" };
  }
  const sniffed = sniffImage(buf);
  if (!sniffed) {
    return { ok: false, provider: "none", width: 0, height: 0, words: [], error: "not a supported image (png/jpeg/gif/bmp/tiff/webp)" };
  }

  const cfg = readOcrConfig(configDir);
  const mcpCfg = cfg?.mcp;
  const useMcp = cfg?.provider === "mcp" && mcpCfg?.url && mcpCfg?.tool;
  const provider = useMcp ? "mcp" : "tesseract";
  const ext = sniffed.ext;
  const dataUrl = "data:" + sniffed.mime + ";base64," + buf.toString("base64");
  const requestedLangs = opts.langs || cfg?.langs;

  if (useMcp) {
    const key = cacheKey(buf, ["mcp"], provider);
    if (!opts.refresh) {
      const hit = await readCache(cacheDir, key);
      if (hit) return hit;
    }
    try {
      const result = await withSlot(() => mcpOcr(mcpCfg as McpConfig, dataUrl));
      result.ms = Date.now() - started;
      await writeCache(cacheDir, key, result);
      return result;
    } catch (e) {
      // Fall through to tesseract so a broken MCP entry degrades instead of failing.
      console.warn("[aiti-editor] OCR via MCP failed, falling back to tesseract: " + String((e as Error)?.message || e));
      if (!tesseractBin(configDir)) {
        return { ok: false, provider: "mcp", width: 0, height: 0, words: [], error: "MCP OCR failed (see server log)" };
      }
    }
  }

  const bin = tesseractBin(configDir);
  if (!bin) {
    return { ok: false, provider: "tesseract", width: 0, height: 0, words: [], error: "tesseract is not installed on the server" };
  }
  const langs = pickLangs(await tesseractLangs(configDir), requestedLangs);
  if (!langs.length) {
    return { ok: false, provider: "tesseract", width: 0, height: 0, words: [], error: "no OCR language data installed" };
  }

  const key = cacheKey(buf, langs, "tesseract");
  if (!opts.refresh) {
    const hit = await readCache(cacheDir, key);
    if (hit) return { ...hit, langs };
  }

  const tmpDir = join(tmpdir(), "aiti-editor-ocr");
  const tmpFile = join(tmpDir, key + "." + process.pid + "." + Date.now() + "." + ext);
  try {
    mkdirSync(tmpDir, { recursive: true });
    await writeFile(tmpFile, buf);
    const { width, height, words } = await withSlot(() => runTesseract(bin, tmpFile, langs, cfg?.tessdataDir));
    const result: OcrResult = { ok: true, provider: "tesseract", width, height, words, langs, ms: Date.now() - started };
    await writeCache(cacheDir, key, result);
    return result;
  } catch (e: any) {
    const msg = String(e?.stderr || e?.message || e);
    console.warn("[aiti-editor] tesseract OCR failed: " + msg);
    return { ok: false, provider: "tesseract", width: 0, height: 0, words: [], langs, error: "tesseract OCR failed (see server log)" };
  } finally {
    try { rmSync(tmpFile, { force: true }); } catch { /* already gone */ }
  }
}

/** OCR an on-disk image (file viewer path — no base64 round trip). */
export async function ocrImageFile(
  cacheDir: string,
  configDir: string,
  filePath: string,
  opts: OcrOptions = {},
): Promise<OcrResult> {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return { ok: false, provider: "none", width: 0, height: 0, words: [], error: "not a file" };
    if (st.size > OCR_MAX_BYTES) {
      return { ok: false, provider: "none", width: 0, height: 0, words: [], error: "image is too large (" + Math.round(st.size / 1048576) + "MB)" };
    }
  } catch {
    return { ok: false, provider: "none", width: 0, height: 0, words: [], error: "file not found" };
  }
  // Async read: OCR_MAX_BYTES is far above the 8MB sync-read red line for resident processes.
  return ocrImageBuffer(cacheDir, configDir, await readFile(filePath), opts);
}

interface OcrConfig { provider?: string; langs?: string; bin?: string; tessdataDir?: string; mcp?: McpConfig }

/** Optional per-install config; absent or malformed → tesseract defaults. */
export function readOcrConfig(configDir: string): OcrConfig | null {
  if (!configDir) return null;
  const file = join(configDir, "ocr.json");
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as OcrConfig;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Availability probe for the client (hides the toolbar button when nothing can OCR). */
export async function ocrStatus(configDir: string, refresh = false): Promise<{
  available: boolean; provider: string; langs: string[]; mcpConfigured: boolean; maxBytes: number; bin: string | null;
}> {
  const cfg = readOcrConfig(configDir);
  const mcpConfigured = Boolean(cfg?.provider === "mcp" && cfg?.mcp?.url && cfg?.mcp?.tool);
  const bin = tesseractBin(configDir);
  const langs = bin ? await tesseractLangs(configDir, refresh) : [];
  return {
    available: mcpConfigured || Boolean(bin),
    provider: mcpConfigured ? "mcp" : (bin ? "tesseract" : "none"),
    langs,
    mcpConfigured,
    maxBytes: OCR_MAX_BYTES,
    bin,
  };
}
