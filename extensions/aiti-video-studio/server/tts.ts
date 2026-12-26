/**
 * tts — narration synthesis with a content-hash cache.
 *
 *   edge   (default): spawns the `edge-tts` CLI (free, zh-CN friendly, cache-friendly).
 *   local           : prefers the aiti-ai-speek backend service (multi-model: model+voice
 *                     per request), falling back to its OpenAI-compatible HTTP endpoint.
 *   openai/vendor   : any OpenAI-compatible `POST {baseUrl}/audio/speech` server or
 *                     ElevenLabs/Gemini/Sarvam/Kokoro.
 *
 * Cache key = sha256(engine|baseUrl|model|voice|rate|pitch|text) so switching engines
 * never poisons a previous cache entry; unchanged text never re-synthesizes.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileP, resolveBin, spawnP } from "./tools.ts";

const TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_BYTES = 1024 * 1024 * 1024;    // 1 GB LRU cap
export const OPENAI_DEFAULT_BASE = "https://api.openai.com/v1";
export const OPENAI_DEFAULT_MODEL = "tts-1";
export const OPENAI_DEFAULT_VOICES = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"];
/** Local shared TTS service (speek / Hojo / Qwen3) — OpenAI-compatible. */
export const LOCAL_DEFAULT_BASE = "http://127.0.0.1:8768/v1";
export const LOCAL_DEFAULT_MODEL = "hojo-40m";
export const LOCAL_DEFAULT_VOICES = ["hojo_zh_f_01", "hojo_zh_f_02", "hojo_zh_m_01", "hojo_zh_m_02"];
export const VENDOR_DEFAULT_VOICES: Record<string, string[]> = {
  local: LOCAL_DEFAULT_VOICES,
  elevenlabs: ["Rachel", "Adam", "Bella", "Antoni", "Elli"],
  gemini: ["Kore", "Puck", "Charon", "Aoede", "Fenrir"],
  sarvam: ["anushka", "manisha", "vidya", "arya", "abhilash", "karun"],
  kokoro: ["af_heart", "af_bella", "am_michael", "bf_emma", "zf_xiaobei", "zm_yunjian"],
  openai: OPENAI_DEFAULT_VOICES,
};
/** Speek extension service (backend) — optional; local engine prefers it over raw HTTP. */
let ttsServiceRegistry: { get?: (name: string) => unknown } | null = null;
export function setTtsServiceRegistry(services: unknown): void {
  ttsServiceRegistry = (services && typeof services === "object") ? services as { get?: (name: string) => unknown } : null;
}
function getSpeekTts(): {
  ensure?: (opts?: { provider?: string }) => Promise<unknown>;
  synthesize?: (opts: { texts: string[]; voice?: string; model?: string }) => Promise<{ ok?: boolean; items?: Array<{ key?: string; cached?: boolean; ext?: string; speakable?: boolean; error?: string; code?: string }>; error?: string; code?: string }>;
  readCached?: (key: string) => Promise<{ buffer?: Buffer; ext?: string; contentType?: string } | null>;
  voices?: () => Promise<{ voices?: Array<{ id?: string; label?: string; name?: string }> }>;
  status?: () => Promise<{ running?: boolean; baseUrl?: string; provider?: string; status?: string }>;
} | null {
  try {
    const svc = ttsServiceRegistry?.get?.("aiti-ai-speek.tts");
    return svc && typeof svc === "object" ? svc as any : null;
  } catch { return null; }
}

const VENDOR_ENV: Record<string, string> = {
  openai: "OPENAI_API_KEY", elevenlabs: "ELEVENLABS_API_KEY", gemini: "GEMINI_API_KEY", sarvam: "SARVAM_API_KEY",
};
const VENDOR_BASE: Record<string, string> = {
  openai: OPENAI_DEFAULT_BASE,
  local: LOCAL_DEFAULT_BASE,
  elevenlabs: "https://api.elevenlabs.io/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  sarvam: "https://api.sarvam.ai",
};

export type TtsEngineName = "edge" | "openai" | "local" | "elevenlabs" | "gemini" | "sarvam" | "kokoro";

export interface TtsEngine {
  engine?: TtsEngineName | string;
  /** Engine API root override (vendor defaults below). */
  baseUrl?: string;
  model?: string;
  /** Env var holding the API key (never the key itself in scene.json). */
  apiKeyEnv?: string;
  /** Language hint for engines that need it (sarvam target_language_code). */
  lang?: string;
  apiKey?: string;
  apiKeyVault?: string;
  projectDir?: string;
}

export interface TtsOpts extends TtsEngine {
  cacheDir: string;
  outPath: string;
  voice: string;
  rate?: string;
  pitch?: string;
  edgeBin?: string;
  ffprobeBin?: string;
  timeoutMs?: number;
  onLog?: (msg: string) => void;
  /**
   * Speek shared cache dir (`<dataRoot>/aiti-ai-speek/cache/tts-cache`). When set and pitch
   * is the default, edge/local/kokoro syntheses read+write THAT cache (speek's own key
   * formula) instead of the private one — one audio file serves both extensions, and rule
   * changes re-synthesize only the affected sentences (key text = post-rewrite text).
   */
  speekCacheDir?: string;
}

export interface TtsResult { file: string; durMs: number; cached: boolean; bytes: number; engine: string }

/** edge rate string ("+10%") → OpenAI speed multiplier. */
export function rateToSpeed(rate: string | undefined): number {
  const m = /^([+-]?\d+(?:\.\d+)?)\s*%$/.exec(String(rate || "+0%").trim());
  if (!m) return 1;
  const n = 1 + Number(m[1]) / 100;
  return Math.max(0.25, Math.min(4, n));
}

export function cacheKeyFor(text: string, voice: string, rate: string, pitch: string, engineTag = "edge"): string {
  return createHash("sha256").update(`${engineTag}|${voice}|${rate}|${pitch}|${text}`).digest("hex");
}

/** Sharded path for the speek shared cache (first 2 hex chars of the key → 256 buckets). */
function sharedCacheFilePath(dir: string, key: string, ext: string): string {
  return join(dir, key.slice(0, 2), key + ext);
}

/**
 * Speek-side edge cache key (MUST stay in sync with aiti-ai-speek index.ts synthEdge):
 *   sha256(`edge|${voice}|${rateMult}|${text.trim()}`)
 * rate is speek's playback multiplier (1 = +0%); pitch is NOT part of the speek edge key
 * (speek never applies pitch) — non-default-pitch syntheses keep the private cache below.
 */
export function speekEdgeKey(text: string, voice: string, rateMult: number): string {
  return createHash("sha256").update(`edge|${voice}|${rateMult}|${text.trim()}`).digest("hex");
}

/** "+25%" -> 1.25, "-5%" -> 0.95, "+0%"/other -> 1 (speek playback multiplier semantics, clamped 0.5..2). */
export function rateToMult(rate: string): number {
  const m = /^([+-]?\d+(?:\.\d+)?)%$/.exec(String(rate || "").trim());
  if (!m) return 1;
  return Math.min(2, Math.max(0.5, 1 + Number(m[1]) / 100));
}

function engineNameOf(opts: TtsEngine): TtsEngineName {
  const e = String(opts.engine || "edge");
  return (["edge", "openai", "local", "elevenlabs", "gemini", "sarvam", "kokoro"].includes(e) ? e : "edge") as TtsEngineName;
}

function engineTagFor(opts: TtsEngine): string {
  const engine = engineNameOf(opts);
  if (engine === "edge") return "edge";
  const base = (opts.baseUrl || VENDOR_BASE[engine] || "").replace(/\/+$/, "");
  return `${engine}|${base}|${opts.model || ""}|${opts.lang || ""}`;
}

/** POST /audio/speech → mp3 bytes (async fetch, caller-owned timeout). */
async function synthOpenAI(text: string, opts: TtsOpts): Promise<Buffer> {
  const local = String(opts.engine || "") === "local";
  const base = (opts.baseUrl || (local ? LOCAL_DEFAULT_BASE : OPENAI_DEFAULT_BASE)).replace(/\/+$/, "");
  const url = `${base}/audio/speech`;
  const keyEnv = opts.apiKeyEnv || (local ? "" : "OPENAI_API_KEY");
  const key = opts.apiKey || (keyEnv ? process.env[keyEnv] || "" : "");
  const timeout = Math.max(5000, Number(opts.timeoutMs) || 120_000);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model: opts.model || (local ? LOCAL_DEFAULT_MODEL : OPENAI_DEFAULT_MODEL),
        input: text,
        voice: opts.voice,
        speed: rateToSpeed(opts.rate),
        response_format: "mp3",
      }),
      signal: ac.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`TTS server ${res.status} at ${url}: ${body.slice(0, 300)}`);
    }
    const ct = String(res.headers.get("content-type") || "");
    if (ct && !/audio|octet-stream|mpeg/i.test(ct)) {
      throw new Error(`TTS server returned ${ct} (expected audio/mpeg) — is ${base} an OpenAI-compatible /audio/speech endpoint?`);
    }
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

function needKey(opts: TtsEngine, engine: string): { key: string; env: string } {
  const env = opts.apiKeyEnv || VENDOR_ENV[engine] || "";
  const key = opts.apiKey || (env ? process.env[env] || "" : "");
  return { key, env };
}

function assertKey(engine: string, k: { key: string; env: string }): void {
  if (!k.key) throw new Error(`${engine} TTS needs ${k.env || "an API key"} in the environment (scene tts.apiKeyEnv can override the variable name)`);
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number, label: string): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`${label} ${res.status}: ${body.slice(0, 300)}`);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/** Build a WAV container around raw PCM (used for gemini / sarvam / kokoro payloads). */
export function wavFromPcm(pcm: Buffer, sampleRate = 24000, channels = 1, bits = 16): Buffer {
  const byteRate = sampleRate * channels * (bits / 8);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * (bits / 8), 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Convert an arbitrary audio container to mp3 (libmp3lame) via ffmpeg. */
async function toMp3(input: Buffer, ext: string, outPath: string, timeoutMs = 120_000): Promise<void> {
  const ffmpeg = await resolveBin("ffmpeg");
  if (!ffmpeg) throw new Error("ffmpeg not found — required to convert TTS audio to mp3");
  const tmpIn = `${outPath}.src.${ext}`;
  writeFileSync(tmpIn, input);
  const r = await spawnP(ffmpeg, ["-y", "-v", "error", "-i", tmpIn, "-c:a", "libmp3lame", "-b:a", "128k", "-f", "mp3", outPath], { timeoutMs });
  try { unlinkSync(tmpIn); } catch { /* cleanup */ }
  if (r.code !== 0 || !existsSync(outPath) || statSync(outPath).size === 0) {
    throw new Error(`ffmpeg conversion to mp3 failed: ${r.stderr.slice(-400)}`);
  }
}

async function synthElevenLabs(text: string, opts: TtsOpts, timeoutMs: number): Promise<Buffer> {
  const k = needKey(opts, "elevenlabs");
  assertKey("elevenlabs", k);
  const base = (opts.baseUrl || VENDOR_BASE.elevenlabs).replace(/\/+$/, "");
  const voice = opts.voice || "Rachel";
  const model = opts.model || "eleven_multilingual_v2";
  const res = await fetchJson(`${base}/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "content-type": "application/json", "xi-api-key": k.key },
    body: JSON.stringify({ text, model_id: model }),
  }, timeoutMs, "ElevenLabs TTS");
  return Buffer.from(await res.arrayBuffer());
}

async function synthSarvam(text: string, opts: TtsOpts, timeoutMs: number): Promise<Buffer> {
  const k = needKey(opts, "sarvam");
  assertKey("sarvam", k);
  const base = (opts.baseUrl || VENDOR_BASE.sarvam).replace(/\/+$/, "");
  const res = await fetchJson(`${base}/text-to-speech`, {
    method: "POST",
    headers: { "content-type": "application/json", "api-subscription-key": k.key },
    body: JSON.stringify({
      text,
      target_language_code: opts.lang || "hi-IN",
      speaker: opts.voice || "anushka",
      model: opts.model || "bulbul:v2",
    }),
  }, timeoutMs, "Sarvam TTS");
  const j = await res.json() as { audios?: string[] };
  const b64 = j.audios?.[0];
  if (!b64) throw new Error("Sarvam TTS returned no audio payload");
  return Buffer.from(b64, "base64"); // base64 WAV
}

async function synthGemini(text: string, opts: TtsOpts, timeoutMs: number): Promise<Buffer> {
  const k = needKey(opts, "gemini");
  assertKey("gemini", k);
  const base = (opts.baseUrl || VENDOR_BASE.gemini).replace(/\/+$/, "");
  const model = opts.model || "gemini-2.5-flash-preview-tts";
  const voice = opts.voice || "Kore";
  const res = await fetchJson(`${base}/models/${model}:generateContent?key=${encodeURIComponent(k.key)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    }),
  }, timeoutMs, "Gemini TTS");
  const j = await res.json() as { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> } }> };
  const part = j.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part?.inlineData?.data) throw new Error("Gemini TTS returned no inline audio (check model / responseModalities)");
  const pcm = Buffer.from(part.inlineData.data, "base64");
  const mime = String(part.inlineData.mimeType || "");
  const rate = Number(/rate=(\d+)/.exec(mime)?.[1]) || 24000;
  return wavFromPcm(pcm, rate, 1, 16);
}

async function synthKokoro(text: string, opts: TtsOpts, timeoutMs: number): Promise<Buffer> {
  void timeoutMs;
  let mod: { KokoroTTS?: { from_pretrained: (model: string, opts: Record<string, unknown>) => Promise<{ generate: (t: string, o: Record<string, unknown>) => Promise<{ toWav: () => ArrayBuffer }> }> } };
  try {
    // @ts-ignore -- optional runtime dependency, installed on demand
    mod = await import("kokoro-js") as typeof mod;
  } catch {
    throw new Error("kokoro-js is not installed — `npm i kokoro-js@1 @huggingface/transformers@3` in the shared webRoot node_modules (or use tts.engine=openai with a local server)");
  }
  if (!mod.KokoroTTS) throw new Error("kokoro-js loaded but KokoroTTS is missing (unexpected version)");
  const tts = await mod.KokoroTTS.from_pretrained(opts.model || "onnx-community/Kokoro-82M-v1.0-ONNX", { dtype: "q8", device: "cpu" });
  const audio = await tts.generate(text, { voice: opts.voice || "af_heart" });
  return Buffer.from(audio.toWav());
}

/** Use the speek backend service for local audio (ensure + synthesize + cache read). */
async function synthViaSpeek(text: string, opts: TtsOpts): Promise<{ buf: Buffer; ext: string; key: string } | null> {
  const svc = getSpeekTts();
  if (!svc?.synthesize) return null;
  try {
    // Ensure is idempotent: a running service returns immediately; a cold start returns
    // `starting` and synthesize will surface a retryable not-ready error.
    await svc.ensure?.({});
    const batch = await svc.synthesize({ texts: [text], voice: opts.voice, model: opts.model });
    const item = batch?.items?.find((x) => x && x.speakable !== false && x.key);
    if (!batch?.ok || !item?.key) throw new Error(batch?.error || "speek returned no cache key");
    if (!item.cached) throw new Error(item.error || "speek did not cache the audio");
    const cached = await svc.readCached?.(item.key);
    if (!cached?.buffer?.length) throw new Error("speek cache read failed");
    return { buf: cached.buffer, ext: String(cached.ext || item.ext || ".wav"), key: item.key };
  } catch (e) {
    opts.onLog?.(`tts[speek] ${String((e as Error)?.message || e)} — falling back to local HTTP`);
    return null;
  }
}

/** Use speek's edge backend when available; fall back to the CLI below. */
async function synthEdgeViaSpeek(text: string, opts: TtsOpts, rateMult?: number): Promise<{ buf: Buffer; key: string } | null> {
  const svc = getSpeekTts() as any;
  if (!svc?.synthesizeEdge) return null;
  try {
    const r = await svc.synthesizeEdge({ text, voice: opts.voice, rate: rateMult ?? opts.rate });
    if (!r?.ok || !r.key) throw new Error(r?.error || "speek edge returned no key");
    const cached = await svc.readCached?.(r.key);
    if (!cached?.buffer?.length) throw new Error("speek edge cache read failed");
    return { buf: cached.buffer, key: r.key };
  } catch (e) {
    opts.onLog?.(`tts[speek-edge] ${String((e as Error)?.message || e)} — falling back to edge CLI`);
    return null;
  }
}

/** Synthesize one narration segment into outPath (via the shared cache). */
export async function synthNarration(text: string, opts: TtsOpts): Promise<TtsResult> {
  const voice = opts.voice || (engineNameOf(opts) === "edge" ? "zh-CN-XiaoxiaoNeural" : (VENDOR_DEFAULT_VOICES[engineNameOf(opts)] || [""])[0]);
  const rate = opts.rate || "+0%";
  const pitch = opts.pitch || "+0Hz";
  const engine = engineNameOf(opts);
  if (!text.trim()) throw new Error("tts: empty narration text");
  if (opts.apiKeyVault) {
    const { resolveVaultSecret } = await import("./vault.ts");
    opts = { ...opts, apiKey: await resolveVaultSecret(opts.apiKeyVault, { cwd: opts.projectDir }) };
  }

  // ── shared speek cache path (edge/local/kokoro with default pitch) ──
  // One audio file serves both extensions: speek owns the dir (30d TTL + 1GB LRU GC),
  // keys use the POST-REWRITE text, so rule changes re-synthesize only affected sentences.
  // Non-default pitch is not representable in the speek edge key → private cache below.
  const useShared = !!opts.speekCacheDir && pitch === "+0Hz" && (engine === "edge" || engine === "local" || engine === "kokoro");
  if (useShared) {
    const sharedDir = opts.speekCacheDir!;
    mkdirSync(sharedDir, { recursive: true });
    if (engine === "edge") {
      const mult = rateToMult(rate);
      const sharedKey = speekEdgeKey(text, voice, mult);
      const sharedFile = sharedCacheFilePath(sharedDir, sharedKey, '.mp3');
      if (existsSync(sharedFile) && statSync(sharedFile).size > 0) {
        copyFileSync(sharedFile, opts.outPath);
        return { file: opts.outPath, durMs: await probeMs(opts.outPath, opts.ffprobeBin), cached: true, bytes: statSync(sharedFile).size, engine };
      }
      // speek service synthesizes into its own cache (same key formula); the CLI fallback
      // below writes the identical key file directly (same voice/rate/text, no pitch).
      const viaService = await synthEdgeViaSpeek(text, opts, mult);
      if (viaService && existsSync(sharedFile) && statSync(sharedFile).size > 0) {
        copyFileSync(sharedFile, opts.outPath);
        return { file: opts.outPath, durMs: await probeMs(opts.outPath, opts.ffprobeBin), cached: true, bytes: statSync(sharedFile).size, engine };
      }
      const tmp = `${sharedFile}.part`;
      // sharedCacheFilePath fans out into hash subdirs (e.g. tts-cache/<2hex>/<key>.mp3) —
      // the subdir may not exist on a cold cache (CLI fallback bypasses speek's own mkdir).
      mkdirSync(dirname(sharedFile), { recursive: true });
      let lastSpawn: { code: number; stdout: string; stderr: string } | null = null;
      const edgeBin = opts.edgeBin || (await resolveBin("edge-tts", opts.edgeBin));
      if (!edgeBin) throw new Error("edge-tts not found (install via pip, or set feature tts.bin / env AITI_EDGE_TTS_BIN; or switch tts.engine to openai / a vendor engine)");
      // edge-tts occasionally returns no audio (transient upstream hiccup); retry with backoff,
      // clearing any zero-byte .part residue so the next attempt can write a fresh file.
      for (let attempt = 0; attempt < 5; attempt++) {
        try { unlinkSync(tmp); } catch { /* no stale part */ }
        lastSpawn = await spawnP(edgeBin, [`--voice=${voice}`, `--rate=${rate}`, `--text=${text.trim()}`, "--write-media", tmp], { timeoutMs: opts.timeoutMs ?? 90_000 });
        if (existsSync(tmp) && statSync(tmp).size > 0) break;
        if (attempt < 4) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
      if (!existsSync(tmp) || statSync(tmp).size === 0) {
        const diag = lastSpawn ?? { code: -1, stderr: "", stdout: "" };
        throw new Error(`tts produced no audio (exit=${diag.code} stderr=${diag.stderr.slice(-6000) || "(empty)"})`);
      }
      try { unlinkSync(sharedFile); } catch { /* fresh key */ }
      try { renameSync(tmp, sharedFile); } catch { copyFileSync(tmp, sharedFile); try { unlinkSync(tmp); } catch { /* tmp residue, speek GC sweeps */ } }
      copyFileSync(sharedFile, opts.outPath);
      opts.onLog?.(`tts[edge,shared] "${text.slice(0, 24)}…" → ${sharedKey.slice(0, 8)} (${statSync(sharedFile).size}B)`);
      return { file: opts.outPath, durMs: await probeMs(opts.outPath, opts.ffprobeBin), cached: false, bytes: statSync(sharedFile).size, engine };
    }
    // local / kokoro: the speek service is the only synthesizer; its own cache IS the shared
    // cache — read the cached file directly instead of copying a private duplicate.
    const viaService = await synthViaSpeek(text, { ...opts, model: engine === "kokoro" ? opts.model || "kokoro" : opts.model } as TtsOpts);
    if (viaService) {
      const sharedFile = sharedCacheFilePath(opts.speekCacheDir!, viaService.key, viaService.ext || ".wav");
      if (existsSync(sharedFile) && statSync(sharedFile).size > 0) {
        copyFileSync(sharedFile, opts.outPath);
        return { file: opts.outPath, durMs: await probeMs(opts.outPath, opts.ffprobeBin), cached: true, bytes: statSync(sharedFile).size, engine };
      }
      // shared file unexpectedly missing while the service reported a cache hit: convert
      // the returned buffer into the private cache via the legacy path below.
    } else if (engine === "local") {
      const buf = await synthOpenAI(text, opts);
      writeFileSync(opts.outPath, buf);
      return { file: opts.outPath, durMs: await probeMs(opts.outPath, opts.ffprobeBin), cached: false, bytes: statSync(opts.outPath).size, engine };
    }
  }

  mkdirSync(opts.cacheDir, { recursive: true });
  const key = cacheKeyFor(text, voice, rate, pitch, engineTagFor(opts));
  const cacheFile = join(opts.cacheDir, `${key}.mp3`);
  const hit = existsSync(cacheFile) && statSync(cacheFile).size > 0;
  let cached = hit;
  if (!cached) {
    const tmp = `${cacheFile}.part`;
    const timeout = opts.timeoutMs ?? 120_000;
    if (engine === "edge") {
      const viaService = await synthEdgeViaSpeek(text, opts);
      if (viaService) writeFileSync(tmp, viaService.buf);
      else {
        const edgeBin = opts.edgeBin || (await resolveBin("edge-tts", opts.edgeBin));
        if (!edgeBin) throw new Error("edge-tts not found (install via pip, or set feature tts.bin / env AITI_EDGE_TTS_BIN; or switch tts.engine to openai / a vendor engine)");
        // argparse treats a leading-dash rate/pitch as another option when passed as a
        // separate argv; use --opt=value so negative rates (e.g. "-2%") work.
        let edgeLast: { code: number; stdout: string; stderr: string } | null = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          try { unlinkSync(tmp); } catch { /* no stale part */ }
          edgeLast = await spawnP(edgeBin, [`--voice=${voice}`, `--rate=${rate}`, `--pitch=${pitch}`, `--text=${text}`, "--write-media", tmp], { timeoutMs: opts.timeoutMs ?? 90_000 });
          if (existsSync(tmp) && statSync(tmp).size > 0) break;
          if (attempt < 4) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
        if (!existsSync(tmp) || statSync(tmp).size === 0) {
          const diag = edgeLast ?? { code: -1, stderr: "", stdout: "" };
          throw new Error(`tts produced no audio (engine=edge, exit=${diag.code} stderr=${diag.stderr.slice(-6000) || "(empty)"})`);
        }
      }
    } else {
      let buf: Buffer;
      let directWrite = false;
      if (engine === "local") {
        const viaService = await synthViaSpeek(text, opts);
        if (viaService) {
          buf = viaService.buf;
          if (viaService.ext === ".mp3") { writeFileSync(tmp, buf); directWrite = true; }
          else await toMp3(buf, viaService.ext.replace(/^\./, "") || "wav", tmp, timeout);
        } else {
          buf = await synthOpenAI(text, opts);
          directWrite = true;
          writeFileSync(tmp, buf);
        }
      } else if (engine === "openai") { buf = await synthOpenAI(text, opts); writeFileSync(tmp, buf); directWrite = true; }
      else if (engine === "elevenlabs") { buf = await synthElevenLabs(text, opts, timeout); writeFileSync(tmp, buf); directWrite = true; }
      else if (engine === "gemini") { buf = await synthGemini(text, opts, timeout); await toMp3(buf, "wav", tmp, timeout); }
      else if (engine === "sarvam") { buf = await synthSarvam(text, opts, timeout); await toMp3(buf, "wav", tmp, timeout); }
      else if (engine === "kokoro") {
        const viaService = await synthViaSpeek(text, { ...opts, model: opts.model || "kokoro" } as TtsOpts);
        if (viaService) {
          buf = viaService.buf;
          if (viaService.ext === ".mp3") writeFileSync(tmp, buf);
          else await toMp3(buf, viaService.ext.replace(/^\./, "") || "wav", tmp, timeout);
        } else {
          buf = await synthKokoro(text, opts, timeout);
          await toMp3(buf, "wav", tmp, timeout);
        }
      }
      else { buf = await synthKokoro(text, opts, timeout); await toMp3(buf, "wav", tmp, timeout); }
      if (!buf.length) throw new Error("TTS server returned empty audio");
      if (!directWrite) { /* converted by toMp3 */ }
    }
    if (!existsSync(tmp) || statSync(tmp).size === 0) {
      throw new Error(`tts produced no audio (engine=${engine}, tmp=${tmp.slice(-60)})`);
    }
    try { unlinkSync(cacheFile); } catch { /* fresh key */ }
    try { renameSync(tmp, cacheFile); } catch { copyFileSync(tmp, cacheFile); try { unlinkSync(tmp); } catch { /* tmp residue, next cleanup sweeps */ } }
    cached = true;
    opts.onLog?.(`tts[${engine}] "${text.slice(0, 24)}…" → ${key.slice(0, 8)} (${statSync(cacheFile).size}B)`);
  }

  copyFileSync(cacheFile, opts.outPath);
  const st = statSync(opts.outPath);
  const durMs = await probeMs(opts.outPath, opts.ffprobeBin);
  return { file: opts.outPath, durMs, cached: hit, bytes: st.size, engine };
}

/** Duration in ms via ffprobe (fallback: a rough bytes estimate when ffprobe is missing). */
async function probeMs(file: string, ffprobeBin?: string): Promise<number> {
  const bin = ffprobeBin || (await resolveBin("ffprobe", ffprobeBin));
  if (!bin) {
    // ~48 kbps mp3 from edge-tts: bytes * 8 / 48000 seconds
    return Math.round((statSync(file).size * 8) / 48);
  }
  const out = await execFileP(bin, ["-v", "error", "-show_entries", "format=duration", "-of", "json", file], 15000);
  const json = JSON.parse(out) as { format?: { duration?: string } };
  const d = Number(json?.format?.duration);
  if (!Number.isFinite(d) || d < 0) throw new Error(`ffprobe: no duration for ${file}`);
  return Math.round(d * 1000);
}

export interface VoiceRow { name: string; gender: string; contentCategories: string; voicePersonalities: string }

/** List available voices for the configured engine (edge: dynamic CLI table; openai: configured list). */
function localVoicesUrl(baseUrl: string): string[] {
  const base = (baseUrl || LOCAL_DEFAULT_BASE).replace(/\/+$/, "");
  const root = base.endsWith("/v1") ? base.slice(0, -3) : base;
  return [...new Set([`${root}/voices`, `${base}/voices`])];
}

/** Probe the shared local TTS service (health is at the service root). */
export async function probeLocalTts(baseUrl = LOCAL_DEFAULT_BASE): Promise<{ reachable: boolean; health?: unknown; voices?: VoiceRow[]; error?: string }> {
  const svc = getSpeekTts();
  if (svc?.status) {
    try {
      const status = await svc.status();
      const voices = svc.voices ? serviceVoicesToRows(await svc.voices()) : undefined;
      return { reachable: status?.running === true, health: status, ...(voices?.length ? { voices } : {}) };
    } catch { /* fall through to HTTP */ }
  }
  const base = (baseUrl || LOCAL_DEFAULT_BASE).replace(/\/+$/, "");
  const root = base.endsWith("/v1") ? base.slice(0, -3) : base;
  const healthUrl = `${root}/health`;
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(4000) });
    const health = await res.json().catch(() => null);
    if (!res.ok) return { reachable: false, error: `health HTTP ${res.status}`, health };
    let voices: VoiceRow[] | undefined;
    try { voices = await fetchLocalVoices(base); } catch { /* optional */ }
    return { reachable: true, health, voices };
  } catch (e) {
    return { reachable: false, error: String((e as Error).message || e) };
  }
}

async function fetchLocalVoices(baseUrl: string, model?: string): Promise<VoiceRow[]> {
  const urls = localVoicesUrl(baseUrl).map((u) => model ? `${u}${u.includes("?") ? "&" : "?"}model=${encodeURIComponent(model)}` : u);
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) continue;
      const data = await res.json() as unknown;
      const rows = Array.isArray(data) ? data : (Array.isArray((data as { voices?: unknown }).voices) ? (data as { voices: unknown[] }).voices : []);
      const out: VoiceRow[] = [];
      for (const v of rows) {
        if (typeof v === "string") out.push({ name: v, gender: "-", contentCategories: "local", voicePersonalities: "local voice" });
        else if (v && typeof v === "object") {
          const o = v as Record<string, unknown>;
          const name = String(o.id || o.name || "").trim();
          if (name) out.push({ name, gender: String(o.gender || "-"), contentCategories: String(o.provider || o.contentCategories || "local"), voicePersonalities: String(o.label || o.voicePersonalities || "local voice") });
        }
      }
      if (out.length) return out;
    } catch { /* try next URL */ }
  }
  throw new Error("local /voices unavailable");
}

function serviceVoicesToRows(data: { voices?: Array<{ id?: string; label?: string; name?: string }> } | null | undefined): VoiceRow[] {
  return (data?.voices || []).map((v) => {
    const name = String(v.id || v.name || "").trim();
    return { name, gender: "-", contentCategories: "local", voicePersonalities: String(v.label || "local voice") };
  }).filter((v) => v.name);
}

export async function listVoices(opts: { engine?: string; edgeBin?: string; voices?: string[]; baseUrl?: string; model?: string } = {}): Promise<VoiceRow[]> {
  if (opts.engine && opts.engine !== "edge") {
    const engine = String(opts.engine);
    if (engine === "local") {
      const svc = getSpeekTts();
      if (svc?.voices) {
        try {
          const rows = serviceVoicesToRows(await (svc.voices as any)?.(opts.model ? { model: opts.model } : undefined));
          if (rows.length) return rows;
        } catch { /* fall through to HTTP */ }
      }
      try { return await fetchLocalVoices(opts.baseUrl || LOCAL_DEFAULT_BASE, opts.model); }
      catch { /* fall back to configured/default list below */ }
    }
    const names = opts.voices && opts.voices.length ? opts.voices : (VENDOR_DEFAULT_VOICES[engine] || []);
    return names.map((name) => ({ name, gender: "-", contentCategories: opts.model || engine, voicePersonalities: `${engine} voice` }));
  }
  const bin = opts.edgeBin || (await resolveBin("edge-tts", opts.edgeBin));
  if (!bin) throw new Error("edge-tts not found");
  const out = await execFileP(bin, ["--list-voices"], 15000);
  // tab/space separated table: Name Gender ContentCategories VoicePersonalities
  const rows: VoiceRow[] = [];
  for (const line of String(out || "").split("\n").slice(1)) {
    const cols = line.split(/\s{2,}|\t+/).map((c) => c.trim()).filter(Boolean);
    // skip the dashed separator row(s) that edge-tts --list-voices prints
    if (cols.length >= 4 && !/^-+$/.test(cols[0])) {
      rows.push({ name: cols[0], gender: cols[1], contentCategories: cols[2], voicePersonalities: cols[3] });
    }
  }
  return rows;
}

/** Startup cache hygiene: drop expired (>30d) and evict LRU beyond the cap (speek same semantics). */
export function cleanupCache(cacheDir: string): { cleaned: number; bytes: number; evicted: number } {
  if (!existsSync(cacheDir)) return { cleaned: 0, bytes: 0, evicted: 0 };
  let cleaned = 0, bytes = 0, evicted = 0;
  const items: Array<{ p: string; mtime: number; size: number }> = [];
  const now = Date.now();
  for (const f of readdirSync(cacheDir)) {
    if (!f.endsWith(".mp3")) continue;
    const p = join(cacheDir, f);
    try {
      const st = statSync(p);
      if (now - st.mtimeMs > TTL_MS || st.size === 0) { unlinkSync(p); cleaned++; bytes += st.size; continue; }
      items.push({ p, mtime: st.mtimeMs, size: st.size });
    } catch { /* raced cleanup */ }
  }
  const total = items.reduce((a, b) => a + b.size, 0);
  if (total > MAX_BYTES) {
    items.sort((a, b) => a.mtime - b.mtime);
    let acc = total;
    const target = MAX_BYTES * 0.8;
    for (const it of items) {
      if (acc <= target) break;
      try { unlinkSync(it.p); evicted++; bytes += it.size; acc -= it.size; } catch { /* raced */ }
    }
  }
  return { cleaned, bytes, evicted };
}
