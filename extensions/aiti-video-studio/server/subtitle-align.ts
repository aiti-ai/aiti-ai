/**
 * subtitle-align — AI correction pass for ASR subtitle segments.
 *
 * The AI may fix text, punctuation, homophones and split/merge cues, but it may
 * NEVER invent timestamps: every output cue must reference ASR segments via
 * `from` and its start/end must stay inside the referenced span union. Invalid
 * output falls back to the original ASR segments with a warning (fail-closed).
 */
import type { AsrSegment } from "./asr.ts";

export interface AlignRequest {
  prompt: string;
  expectedScript: string[];
  hotwords: string[];
  asrSegments: AsrSegment[];
}

export interface AlignResult {
  segments: AsrSegment[];
  warnings: string[];
  aligned: boolean;
}

export type InvokeAI = (params: {
  system?: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  maxTokens?: number;
  temperature?: number;
  caller?: string;
}) => Promise<{ text: string }>;

const ALIGN_SYSTEM = "You align automatic speech-recognition (ASR) segments to a video script. Fix text errors, punctuation and homophones using the prompt/hotwords/expected script as context. You may merge or split segments, but you must NOT invent timing: every output cue references ASR segments via \"from\" (array of ASR segment ids) and its startMs/endMs must stay inside the referenced span union. Respond with STRICT JSON only: {\"segments\":[{\"from\":[\"s1\"],\"text\":\"...\",\"startMs\":0,\"endMs\":1200}],\"warnings\":[]}";

interface RawAlignedSegment { from?: unknown; text?: unknown; startMs?: unknown; endMs?: unknown }

/** Validate AI output against the ASR span constraint. Never trusts invented times. */
export function validateAlignedSegments(out: unknown, asrSegs: AsrSegment[]): { ok: boolean; segments?: AsrSegment[]; why?: string } {
  if (!out || typeof out !== "object" || Array.isArray(out)) return { ok: false, why: "output is not an object" };
  const raw = Array.isArray((out as { segments?: unknown }).segments) ? (out as { segments: RawAlignedSegment[] }).segments : [];
  if (!raw.length) return { ok: false, why: "no segments" };
  const byId = new Map(asrSegs.map((s) => [s.id, s]));
  const result: AsrSegment[] = [];
  for (let i = 0; i < raw.length; i++) {
    const cue = raw[i];
    const text = String(cue?.text || "").trim();
    if (!text) return { ok: false, why: `segment ${i}: empty text` };
    const from = Array.isArray(cue.from) ? cue.from.map(String) : [];
    if (!from.length) return { ok: false, why: `segment ${i}: missing "from" (timing must anchor ASR spans)` };
    const anchors = from.map((id) => byId.get(id)).filter((s): s is AsrSegment => Boolean(s));
    if (anchors.length !== from.length) return { ok: false, why: `segment ${i}: unknown from id (${from.join(",")})` };
    const spanStart = Math.min(...anchors.map((s) => s.startMs));
    const spanEnd = Math.max(...anchors.map((s) => s.endMs));
    const startMs = Number(cue?.startMs);
    const endMs = Number(cue?.endMs);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return { ok: false, why: `segment ${i}: startMs/endMs must be numbers` };
    if (startMs < spanStart || endMs > spanEnd || endMs <= startMs) {
      return { ok: false, why: `segment ${i}: [${startMs},${endMs}] outside referenced span [${spanStart},${spanEnd}]` };
    }
    result.push({ id: `a${i + 1}`, startMs: Math.round(startMs), endMs: Math.round(endMs), text, source: "asr" });
  }
  return { ok: true, segments: result };
}

function extractJson(text: string): unknown {
  const t = String(text || "").trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  const candidate = (fence ? fence[1] : t).trim();
  try { return JSON.parse(candidate); } catch { /* prose around it */ }
  const m = /\{[\s\S]*\}/.exec(candidate);
  if (!m) return undefined;
  try { return JSON.parse(m[0]); } catch { return undefined; }
}

/** One AI correction pass. Invalid output → original segments + warning. */
export async function alignSubtitlesWithAi(req: AlignRequest, invokeAI: InvokeAI): Promise<AlignResult> {
  const asrSegs = req.asrSegments;
  if (!asrSegs.length) return { segments: asrSegs, warnings: [], aligned: false };
  const user = [
    `Video prompt: ${req.prompt || "(none)"}`,
    `Expected script: ${JSON.stringify(req.expectedScript)}`,
    `Hotwords: ${JSON.stringify(req.hotwords)}`,
    `ASR segments (id, startMs, endMs, text):`,
    ...asrSegs.map((s) => `  ${s.id} [${s.startMs},${s.endMs}] ${s.text}`),
    "",
    "Fix text and split/merge cues. Keep timing inside referenced spans. STRICT JSON only.",
  ].join("\n");
  let lastErr = "";
  try {
    const r = await invokeAI({ system: ALIGN_SYSTEM, messages: [{ role: "user", content: user }], maxTokens: 800, temperature: 0.1, caller: "aiti-video-studio/subtitle-align" });
    const parsed = extractJson(r.text);
    const v = validateAlignedSegments(parsed, asrSegs);
    if (v.ok) {
      const warnings = Array.isArray((parsed as { warnings?: unknown[] })?.warnings) ? ((parsed as { warnings: unknown[] }).warnings.map(String)) : [];
      return { segments: v.segments, warnings, aligned: true };
    }
    lastErr = v.why;
  } catch (e) {
    lastErr = String((e as Error)?.message || e);
  }
  return { segments: asrSegs, warnings: [`AI subtitle alignment rejected (${lastErr}) — kept original ASR segments`], aligned: false };
}

const TRANSLATE_SYSTEM = "You translate subtitle cues. Preserve meaning, tone and brevity suitable for on-screen captions. Never merge, split or renumber cues. Respond with STRICT JSON only: {\"texts\":[\"...\"]} with exactly one string per input cue, in order.";

/**
 * Translate cue texts for one language (authoring helper; timings are untouched).
 * Fail-closed: a malformed answer returns the original texts with a warning so the
 * panel can show the error instead of silently writing half-translated subtitles.
 */
export async function translateSegmentsWithAi(
  input: Array<{ text: string }>,
  language: string,
  invokeAI: InvokeAI,
): Promise<{ texts: string[]; warnings: string[]; translated: boolean }> {
  const texts = input.map((row) => String(row.text || ""));
  if (!texts.length) return { texts, warnings: [], translated: false };
  const user = [
    `Target language: ${language}`,
    `Cues (${texts.length}):`,
    ...texts.map((t, i) => `  ${i + 1}. ${t}`),
    "",
    "Translate every cue. STRICT JSON only: {\"texts\":[...]}",
  ].join("\n");
  try {
    const r = await invokeAI({ system: TRANSLATE_SYSTEM, messages: [{ role: "user", content: user }], maxTokens: Math.min(4000, 200 + texts.length * 120), temperature: 0.2, caller: "aiti-video-studio/subtitle-translate" });
    const parsed = extractJson(r.text) as { texts?: unknown } | null;
    const rows = Array.isArray(parsed?.texts) ? parsed!.texts as unknown[] : [];
    if (rows.length !== texts.length) throw new Error(`expected ${texts.length} translations, got ${rows.length}`);
    const out = rows.map((v, i) => (typeof v === "string" && v.trim() ? v.trim() : texts[i]));
    return { texts: out, warnings: [], translated: true };
  } catch (e) {
    return { texts, warnings: [`subtitle translation failed (${String((e as Error)?.message || e)}) — kept base text`], translated: false };
  }
}
