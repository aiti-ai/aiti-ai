/**
 * Language presets for narration/subtitles.
 *
 * `scene.baseLanguage` is the language of the base `step.narration` text;
 * `step.narrationI18n[language]` holds translations. The active `scene.language`
 * selects which narration/subtitles a run uses. Edge TTS voices are mapped per
 * language, but an explicitly configured non-default voice always wins.
 */
export interface LanguagePreset {
  id: string;
  label: string;
  /** Default edge-tts voice for this language. */
  voice: string;
  /** Preferred subtitle font (compose falls back to Noto Sans CJK SC). */
  fontName?: string;
}

export const LANGUAGE_PRESETS: LanguagePreset[] = [
  { id: "zh-CN", label: "中文（简体）", voice: "zh-CN-XiaoxiaoNeural", fontName: "Noto Sans CJK SC" },
  { id: "en-US", label: "English", voice: "en-US-AriaNeural", fontName: "Noto Sans" },
  { id: "ja-JP", label: "日本語", voice: "ja-JP-NanamiNeural", fontName: "Noto Sans CJK JP" },
  { id: "ko-KR", label: "한국어", voice: "ko-KR-SunHiNeural", fontName: "Noto Sans CJK KR" },
  { id: "es-ES", label: "Español", voice: "es-ES-ElviraNeural", fontName: "Noto Sans" },
  { id: "fr-FR", label: "Français", voice: "fr-FR-DeniseNeural", fontName: "Noto Sans" },
  { id: "de-DE", label: "Deutsch", voice: "de-DE-KatjaNeural", fontName: "Noto Sans" },
  { id: "pt-BR", label: "Português (BR)", voice: "pt-BR-FranciscaNeural", fontName: "Noto Sans" },
];

export const DEFAULT_BASE_LANGUAGE = "zh-CN";

export function isLanguageId(raw: unknown): boolean {
  return typeof raw === "string" && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(raw.trim());
}

export function normalizeLanguage(raw: unknown, fallback = DEFAULT_BASE_LANGUAGE): string {
  const s = String(raw ?? "").trim();
  return isLanguageId(s) ? s : fallback;
}

export function languagePreset(id: string): LanguagePreset | undefined {
  const lower = String(id || "").toLowerCase();
  return LANGUAGE_PRESETS.find((l) => l.id.toLowerCase() === lower)
    || LANGUAGE_PRESETS.find((l) => l.id.split("-")[0].toLowerCase() === lower.split("-")[0]);
}

export function languageLabel(id: string): string {
  return languagePreset(id)?.label || String(id || "?");
}

export function defaultVoiceForLanguage(id: string): string {
  const preset = languagePreset(id);
  if (preset) return preset.voice;
  const prefix = String(id || "").toLowerCase().split("-")[0];
  const byPrefix: Record<string, string> = {
    zh: "zh-CN-XiaoxiaoNeural", en: "en-US-AriaNeural", ja: "ja-JP-NanamiNeural", ko: "ko-KR-SunHiNeural",
    es: "es-ES-ElviraNeural", fr: "fr-FR-DeniseNeural", de: "de-DE-KatjaNeural", pt: "pt-BR-FranciscaNeural",
    ru: "ru-RU-SvetlanaNeural", it: "it-IT-ElsaNeural", ar: "ar-EG-SalmaNeural",
  };
  return byPrefix[prefix] || "en-US-AriaNeural";
}

export function defaultFontForLanguage(id: string): string {
  return languagePreset(id)?.fontName || "Noto Sans";
}

/** True when the voice is one of the built-in language defaults (safe to remap). */
export function isKnownDefaultVoice(voice: string | undefined): boolean {
  if (!voice) return true;
  return LANGUAGE_PRESETS.some((l) => l.voice === voice);
}

/** BCP-47 primary subtag → ISO 639-2/B tag for MP4 stream language metadata. */
const ISO6392: Record<string, string> = {
  zh: "chi", en: "eng", ja: "jpn", ko: "kor", es: "spa", fr: "fre", de: "ger", pt: "por",
  ru: "rus", it: "ita", ar: "ara", yue: "yue", hi: "hin", th: "tha", vi: "vie", pl: "pol",
  nl: "nld", tr: "tur", id: "ind", uk: "ukr",
};

/** ISO 639-2/B three-letter tag for MP4 subtitle-stream language metadata (undefined = omit). */
export function iso6392Tag(id: string | undefined): string | undefined {
  if (!id) return undefined;
  return ISO6392[String(id).trim().toLowerCase().split("-")[0]];
}

/** Merge built-in options with extra ids found in a scene (custom BCP-47 tags). */
export function languageChoices(extra: Iterable<string> = []): Array<{ id: string; label: string }> {
  const out = LANGUAGE_PRESETS.map((l) => ({ id: l.id, label: l.label }));
  const known = new Set(out.map((l) => l.id.toLowerCase()));
  for (const id of extra) {
    const s = String(id || "").trim();
    if (!s || known.has(s.toLowerCase())) continue;
    known.add(s.toLowerCase());
    out.push({ id: s, label: s });
  }
  return out;
}
