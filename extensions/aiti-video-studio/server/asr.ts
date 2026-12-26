/**
 * ASR layer for media/ai-gen-video subtitles.
 *
 * Three engines:
 *   - "mock" (default): ffprobe duration + ffmpeg silencedetect segments; each
 *     segment gets text derived from the prompt/expected script (or "mock seg N").
 *     Deterministic, offline, zero cost. Results carry mock: true.
 *   - "local": fsmn-vad segmentation + SenseVoiceSmall via the aiti-ai-input
 *     asr-venv (server/asr-local.py). Timestamps come from fsmn-vad, text from
 *     SenseVoice. Offline, zero cost, CPU-fast (RTF ~0.085).
 *   - "cloud": POST each segment to the Zhipu `glm-asr-2512` transcriptions
 *     endpoint (multipart). Kept as an optional fallback; paid, tiny cost.
 *
 * Time anchors always come from local ffmpeg segmentation — the cloud engine
 * only transcribes text, it never invents timestamps.
 */
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveBin } from "./tools.ts";
import { resolveVaultSecret } from "./vault.ts";

export interface AsrSegment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  source: "asr" | "mock";
}

export interface AsrResult {
  segments: AsrSegment[];
  mock: boolean;
  engine: string;
  durationMs: number;
  segmentsCount: number;
  /** Non-fatal notes (e.g. "service unavailable → local venv fallback"). */
  warnings?: string[];
}

/** Minimal shape of `aiti-ai-input.asr` (cross-extension service). */
export interface AsrServiceLike {
  provider?: () => { id: string; label: string; capabilities?: Record<string, boolean>; ready?: boolean };
  transcribe?: (input: { audio: Uint8Array; filename?: string; mime?: string; language?: string; hotwords?: string[]; mode?: "quick" | "final"; timeoutMs?: number }) => Promise<{ ok: boolean; text?: string; error?: string; provider?: string; label?: string }>;
}

export interface AsrOptions {
  audioFile: string;
  /** Prompt / expected script used to seed mock text and cloud hotwords. */
  prompt?: string;
  language?: string;
  /** cloud | mock (default mock). */
  mode?: "cloud" | "mock" | "local";
  model?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  apiKeyVault?: string;
  projectDir?: string;
  /** Preferred cross-extension ASR facade (`aiti-ai-input.asr`); falls back to the local venv. */
  service?: AsrServiceLike | null;
  /** Per-segment service timeout (ms); slow cloud engines fall back to the venv. */
  serviceTimeoutMs?: number;
  /** silence threshold params (mock + cloud share the segmenter). */
  noiseDb?: number;
  minSilenceMs?: number;
}

const GLM_ASR_DEFAULT = "glm-asr-2512";
const GLM_ASR_BASE = "https://open.bigmodel.cn/api/paas/v4";

function runP(bin: string, args: string[], timeoutMs = 120_000): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || ""), code: err ? ((err as { code?: number }).code ?? 1) : 0 });
    });
  });
}

async function ffprobeDuration(ffprobe: string, file: string): Promise<number> {
  const r = await runP(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  const sec = Number(String(r.stdout || "").trim());
  if (!Number.isFinite(sec) || sec <= 0) throw new Error(`cannot read audio duration: ${file}${r.stderr ? ` (${r.stderr.slice(0, 200)})` : ""}`);
  return sec;
}

/** Parse ffmpeg silencedetect output into speech segment boundaries. */
export function parseSilenceSegments(log: string, durationSec: number, opts: { minSegMs?: number; maxGapMs?: number } = {}): Array<{ startMs: number; endMs: number }> {
  const minSeg = Math.max(150, Number(opts.minSegMs) || 300);
  const maxGap = Math.max(0, Number(opts.maxGapMs) || 400);
  const silences: Array<{ start: number; end: number }> = [];
  const startRe = /silence_start:\s*([\d.]+)/g;
  const endRe = /silence_end:\s*([\d.]+)/g;
  let m;
  while ((m = startRe.exec(String(log || "")))) silences.push({ start: Number(m[1]), end: Infinity });
  const ends = [...String(log || "").matchAll(endRe)].map((x) => Number(x[1]));
  silences.forEach((s, i) => { s.end = Number.isFinite(ends[i]) ? ends[i] : s.start; });
  const segs: Array<{ startMs: number; endMs: number }> = [];
  let cursor = 0;
  for (const s of silences) {
    if (!Number.isFinite(s.start)) continue;
    const start = Math.max(cursor, s.start);
    if (start - cursor >= minSeg / 1000) segs.push({ startMs: Math.round(cursor * 1000), endMs: Math.round(start * 1000) });
    cursor = s.end;
  }
  if (durationSec - cursor >= minSeg / 1000) segs.push({ startMs: Math.round(cursor * 1000), endMs: Math.round(durationSec * 1000) });
  // Merge segments separated by very short silences (glue back sentence pauses).
  const merged: Array<{ startMs: number; endMs: number }> = [];
  for (const seg of segs) {
    const last = merged[merged.length - 1];
    if (last && seg.startMs - last.endMs <= maxGap) last.endMs = seg.endMs;
    else merged.push({ ...seg });
  }
  return merged;
}

/** Split an expected script into sentence-sized chunks for mock text seeding. */
export function splitScript(prompt: string | undefined): string[] {
  const raw = String(prompt || "").trim();
  if (!raw) return [];
  return raw.split(/\||[。！？!?;；\n]/).map((s) => s.trim()).filter(Boolean);
}

async function cloudTranscribeSegment(opts: AsrOptions, key: string, file: string, context: string): Promise<string> {
  const base = String(opts.baseUrl || GLM_ASR_BASE).replace(/\/+$/, "");
  const endpoint = /\/audio\/transcriptions$/.test(base) ? base : `${base}/audio/transcriptions`;
  const boundary = `----vs${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  // Re-encode to a temp file (execFile stdout mangles binary pipe output).
  const { tmpdir } = await import("node:os");
  const { mkdtempSync, rmSync, readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "vs-asr-"));
  const wavFile = join(dir, "seg.wav");
  const conv = await runP("ffmpeg", ["-y", "-v", "error", "-i", file, "-ac", "1", "-ar", "16000", wavFile]);
  if (conv.code !== 0 || !existsSync(wavFile)) { rmSync(dir, { recursive: true, force: true }); throw new Error(`ffmpeg wav conversion failed: ${conv.stderr.slice(-300)}`); }
  try {
    const bytes = readFileSync(wavFile);
    const parts: Buffer[] = [];
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${opts.model || GLM_ASR_DEFAULT}\r\n`));
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="stream"\r\n\r\nfalse\r\n`));
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="seg.wav"\r\nContent-Type: audio/wav\r\n\r\n`));
    parts.push(bytes);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    const body = Buffer.concat(parts);
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GLM-ASR HTTP ${res.status}: ${text.slice(0, 300)}`);
    const data = JSON.parse(text) as { text?: string };
    if (!data?.text) throw new Error("GLM-ASR response missing text");
    return String(data.text).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function localPythonCandidates(): string[] {
  const out: string[] = [];
  if (process.env.AITI_ASR_PYTHON) out.push(process.env.AITI_ASR_PYTHON);
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (home) {
    out.push(
      join(home, ".pi", "web", "data", "aiti-ai-input", "asr-venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python"),
    );
  }
  out.push(process.platform === "win32" ? "python" : "python3");
  return out;
}

async function localTranscribeFile(file: string, context: string): Promise<{ segments: Array<{ startMs: number; endMs: number; text: string }>; durationMs: number }> {
  const script = join(import.meta.dirname, "asr-local.py");
  if (!existsSync(script)) throw new Error(`local ASR script missing: ${script}`);
  let lastErr = "";
  for (const py of localPythonCandidates()) {
    const r = await runP(py, [script, "--audio", file, "--context", context], 300_000);
    if (r.code === 0 && r.stdout.trim()) {
      try {
        const data = JSON.parse(r.stdout.trim().split("\n").pop() || "{}") as { segments?: Array<{ startMs?: number; endMs?: number; text?: string }>; durationMs?: number };
        const segs = (data?.segments || []).map((x, i) => ({
          startMs: Math.round(Number(x.startMs) || 0),
          endMs: Math.round(Number(x.endMs) || 0),
          text: String(x.text || "").trim(),
        })).filter((x) => x.text && x.endMs > x.startMs);
        return { segments: segs, durationMs: Math.round(Number(data?.durationMs) || 0) };
      } catch { lastErr = "bad JSON output"; }
    } else {
      lastErr = r.stderr.slice(-300) || `exit ${r.code}`;
    }
  }
  throw new Error(`local ASR unavailable (venv not ready?): ${lastErr}`);
}

/** Transcribe one audio file into timestamped segments (mock by default). */
export async function transcribeAudio(opts: AsrOptions): Promise<AsrResult> {
  const file = String(opts.audioFile || "");
  if (!file || !existsSync(file)) throw new Error(`audio file not found: ${file}`);
  if (statSync(file).size === 0) throw new Error(`audio file is empty: ${file}`);
  const ffmpeg = (await resolveBin("ffmpeg")) || "ffmpeg";
  const ffprobe = (await resolveBin("ffprobe")) || "ffprobe";
  const durationSec = await ffprobeDuration(ffprobe, file);
  const mode = opts.mode === "cloud" || opts.mode === "local" ? opts.mode : "mock";
  const script = splitScript(opts.prompt);
  let serviceNote = "";
  if (mode === "local" && opts.service?.transcribe) {
    // Prefer the host ASR facade (aiti-ai-input.asr): its configured engine decides the
    // model/credentials; we only own segmentation, which is video-timeline specific.
    try {
      const det = await runP(ffmpeg, ["-i", file, "-af", `silencedetect=noise=${opts.noiseDb ?? -35}dB:d=${(opts.minSilenceMs ?? 400) / 1000}`, "-f", "null", "-"]);
      const segsIn = parseSilenceSegments(det.stderr, durationSec);
      const { tmpdir } = await import("node:os");
      const { rmSync, readFileSync } = await import("node:fs");
      const out: AsrSegment[] = [];
      for (const seg of segsIn) {
        const segFile = join(tmpdir(), `vs-asr-svc-${Date.now()}-${out.length}.wav`);
        const cut = await runP(ffmpeg, ["-y", "-v", "error", "-i", file, "-ss", String(seg.startMs / 1000), "-to", String(seg.endMs / 1000), "-ac", "1", "-ar", "16000", segFile]);
        if (cut.code !== 0) { rmSync(segFile, { force: true }); continue; }
        try {
          // Bound each segment call: some cloud engines (e.g. xfyun one-shot) are slow
          // and must not stall the whole pipeline — a timeout falls back to the venv.
          const r = await Promise.race([
            opts.service.transcribe({
              audio: readFileSync(segFile),
              filename: "seg.wav",
              mime: "audio/wav",
              language: opts.language,
              hotwords: script.length ? script : undefined,
              mode: "final",
            }),
            new Promise<{ ok: false; error: string }>((resolve) => setTimeout(() => resolve({ ok: false, error: "service timeout" }), Math.max(5000, Number(opts.serviceTimeoutMs) || 20000))),
          ]);
          if (r?.ok && r.text?.trim()) out.push({ id: `v${out.length + 1}`, startMs: seg.startMs, endMs: seg.endMs, text: r.text.trim(), source: "asr" });
        } finally {
          rmSync(segFile, { force: true });
        }
      }
      if (out.length) {
        const pv = opts.service.provider?.();
        return {
          segments: out,
          mock: false,
          engine: `service:${pv?.id || "asr"}`,
          durationMs: Math.round(durationSec * 1000),
          segmentsCount: out.length,
        };
      }
      serviceNote = "host asr service returned no text for any segment";
    } catch (e) {
      serviceNote = `host asr service failed (${String((e as Error)?.message || e).slice(0, 120)})`;
    }
  }
  if (mode === "local") {
    const res = await localTranscribeFile(file, script.join(" "));
    return {
      segments: res.segments.map((x, i) => ({ id: `s${i + 1}`, startMs: x.startMs, endMs: x.endMs, text: x.text, source: "asr" })),
      mock: false,
      engine: "sensevoice+fsmn-vad",
      durationMs: res.durationMs || Math.round(durationSec * 1000),
      segmentsCount: res.segments.length,
      ...(serviceNote ? { warnings: [`${serviceNote} — fell back to the local asr-venv`] } : {}),
    };
  }
  const det = await runP(ffmpeg, ["-i", file, "-af", `silencedetect=noise=${opts.noiseDb ?? -35}dB:d=${(opts.minSilenceMs ?? 400) / 1000}`, "-f", "null", "-"]);
  const rawSegs = parseSilenceSegments(det.stderr, durationSec);

  const segments: AsrSegment[] = [];
  for (let i = 0; i < rawSegs.length; i++) {
    const seg = rawSegs[i];
    const id = `s${i + 1}`;
    let text = "";
    let source: "asr" | "mock" = mode === "cloud" ? "asr" : "mock";
    if (mode === "cloud") {
      const key = opts.apiKeyVault
        ? await resolveVaultSecret(opts.apiKeyVault, { cwd: opts.projectDir })
        : process.env[String(opts.apiKeyEnv || "ZHIPU_API_KEY")] || "";
      if (!key) throw new Error(opts.apiKeyVault ? `could not read vault alias "${opts.apiKeyVault}"` : "cloud ASR needs ZHIPU_API_KEY or apiKeyVault");
      const { tmpdir } = await import("node:os");
      const segFile = join(tmpdir(), `vs-asr-seg-${Date.now()}-${i}.wav`);
      await runP(ffmpeg, ["-y", "-v", "error", "-i", file, "-ss", String(seg.startMs / 1000), "-to", String(seg.endMs / 1000), "-ac", "1", "-ar", "16000", segFile]);
      try {
        text = await cloudTranscribeSegment(opts, key, segFile, script.join(" "));
      } finally {
        const { rmSync } = await import("node:fs");
        rmSync(segFile, { force: true });
      }
    } else {
      text = script[i] || `mock seg ${i + 1}`;
    }
    if (text) segments.push({ id, startMs: seg.startMs, endMs: seg.endMs, text, source });
  }
  if (!segments.length) {
    const only: AsrSegment = { id: "s1", startMs: 0, endMs: Math.round(durationSec * 1000), text: script[0] || "mock seg 1", source: mode === "cloud" ? "asr" : "mock" };
    segments.push(only);
  }
  return { segments, mock: mode === "mock", engine: mode === "cloud" ? String(opts.model || GLM_ASR_DEFAULT) : "mock", durationMs: Math.round(durationSec * 1000), segmentsCount: segments.length };
}
