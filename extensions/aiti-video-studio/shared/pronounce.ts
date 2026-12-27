/**
 * pronounce — polyphone disambiguation for narration synthesis (shared, dependency-free).
 *
 * Wraps @aiti-ai/tts-polyphone with the scene merge semantics: built-in defaults (unless
 * `pronounce.useDefaults === false`) + scene-level `pronounce.rules` + step-level
 * `pronounce.rules`, applied in that order (later rules rewrite earlier results).
 *
 * The output feeds TTS synthesis input ONLY — displayed subtitles/SRT/timeline keep the
 * original text. Never apply this to text you render on screen.
 */
import { applyRules, mergeRules, validateRules, DEFAULT_RULES, type PolyphoneRule } from "@aiti-ai/tts-polyphone";

export type { PolyphoneRule };
export { validateRules };

/**
 * Brand-name readings. Same keys as the shared tts-polyphone table (mergeRules
 * dedupes by `from`), kept here so installs that still resolve an older package
 * get the reading. ASCII-letter boundaries keep English words ("waiting") intact,
 * and the rules run after scene/step rules so an explicit override that consumes
 * "aiti" (e.g. the Chinese transliteration) still wins.
 */
export const BRAND_RULES: PolyphoneRule[] = [
  { from: "(^|[^A-Za-z])aiti(?=[^A-Za-z]|$)", to: "$1啊替", regex: true, note: "brand name; reads a-ti" },
  { from: "(^|[^A-Za-z])AITI(?=[^A-Za-z]|$)", to: "$1啊替", regex: true, note: "brand name (uppercase); reads a-ti" },
];

export interface ScenePronounce {
  /** Rewrite table; literal from→to pairs by default, `regex:true` for context anchors. */
  rules?: PolyphoneRule[];
  /** Set false to disable the built-in default table for this scene/step (default: on). */
  useDefaults?: boolean;
}

interface PronounceCarrier {
  pronounce?: ScenePronounce;
}

/**
 * defaults (unless useDefaults===false) + shared user-rules file + scene rules + step rules,
 * merged in that order. `sharedRules` is the cross-extension user mapping layer (e.g. the
 * aiti-ai-speek polyphone mappings file) — global user habits that apply to every project.
 */
/**
 * defaults (unless useDefaults===false) + shared user-rules file + scene rules + step rules,
 * merged in that order. `sharedRules` is the cross-extension user mapping layer (e.g. the
 * aiti-ai-speek polyphone mappings file) — global user habits that apply to every project.
 *
 * Override contract: an explicit (shared/scene/step) rule wins over a default reading of
 * the same word. applyRules runs the array in order, so a baseline regex rule that matches
 * an explicit literal rule's `from` would rewrite the word first and the explicit override
 * could never fire (e.g. defaults shipping a boundary-regex for the brand name while a
 * scene pins its own reading via the literal `aiti`). Drop such baseline rules at merge
 * time — the explicit rule then provides the only rewrite for that word. Regex-vs-regex
 * overlaps cannot be decided reliably and keep the baseline-first order; equal-source
 * regexes dedupe through mergeRules with the explicit copy winning the slot.
 */
export function pronounceRulesFor(
  scene: PronounceCarrier,
  step?: { pronounce?: ScenePronounce },
  sharedRules?: PolyphoneRule[],
): PolyphoneRule[] {
  const cfg = scene && scene.pronounce;
  const useDefaults = !(cfg && cfg.useDefaults === false);
  const baseline = [...(useDefaults ? DEFAULT_RULES : []), ...(useDefaults ? BRAND_RULES : [])];
  const explicit = [...(sharedRules ?? []), ...(cfg?.rules ?? []), ...(step?.pronounce?.rules ?? [])];
  const literals = explicit.filter((r) => r && !r.regex && typeof r.from === "string").map((r) => r.from as string);
  const effectiveBaseline = literals.length === 0 ? baseline : baseline.filter((rule) => {
    if (!rule.regex || typeof rule.from !== "string") return true;
    try {
      const re = new RegExp(rule.from);
      return !literals.some((word) => { try { return re.test(word); } catch { return false; } });
    } catch {
      return true; // malformed baseline regex: keep it, applyRules tolerates it too
    }
  });
  return mergeRules(effectiveBaseline, explicit);
}

/** Rewrite narration text for synthesis input only. No-op on empty text. `sharedRules` is the
 *  cross-extension user mapping layer (aiti-ai-speek polyphone mappings file). */
export function applyScenePronounce(
  scene: PronounceCarrier,
  step: { pronounce?: ScenePronounce } | undefined,
  text: string,
  sharedRules?: PolyphoneRule[],
): string {
  if (!text) return text;
  return applyRules(String(text), pronounceRulesFor(scene, step, sharedRules));
}
