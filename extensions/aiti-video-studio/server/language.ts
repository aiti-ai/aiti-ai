/**
 * language — resolve a scene's active narration language before replay.
 *
 * The base fields (`step.narration`, user-confirm prompt/detail, overlay text) stay in
 * `scene.baseLanguage`; `*I18n` maps hold translations. `applySceneLanguage()` returns
 * a run-ready clone with the selected language's strings, subtitle lang, language hint
 * for vendor TTS and a matching default edge voice (custom voices are preserved).
 */
import type { DemoScene, SceneOverlayCue, SceneStep } from "./scene.ts";
import {
  DEFAULT_BASE_LANGUAGE, defaultVoiceForLanguage, isKnownDefaultVoice, normalizeLanguage,
} from "../shared/languages.ts";

export function sceneBaseLanguage(scene: DemoScene): string {
  return normalizeLanguage(scene.baseLanguage, DEFAULT_BASE_LANGUAGE);
}

export function sceneActiveLanguage(scene: DemoScene): string {
  return normalizeLanguage(scene.language, sceneBaseLanguage(scene));
}

export function effectiveNarration(step: SceneStep, language: string, baseLanguage: string): string {
  const localized = step.narrationI18n?.[language];
  if (typeof localized === "string" && localized.trim()) return localized;
  return String(step.narration || "");
}

export function sceneLanguages(scene: DemoScene): string[] {
  const set = new Set<string>([sceneBaseLanguage(scene), sceneActiveLanguage(scene)]);
  for (const step of scene.steps) for (const lang of Object.keys(step.narrationI18n || {})) set.add(lang);
  return [...set];
}

export function missingTranslations(scene: DemoScene, language: string): number {
  if (language === sceneBaseLanguage(scene)) return 0;
  return scene.steps.filter((step) => String(step.narration || "").trim() && !String(step.narrationI18n?.[language] || "").trim()).length;
}

/** Subtitle segment translations still missing for a language (0 when none declared). */
export function missingSegmentTranslations(scene: DemoScene, language: string): number {
  const base = sceneBaseLanguage(scene);
  if (language === base) return 0;
  let missing = 0;
  for (const step of scene.steps) {
    const segs = (step.subtitle as { segments?: Array<{ textI18n?: Record<string, string> }> } | undefined)?.segments;
    if (!Array.isArray(segs)) continue;
    for (const sg of segs) {
      const declared = Object.keys(sg?.textI18n || {});
      if (declared.length && !String(sg.textI18n?.[language] || "").trim()) missing++;
    }
  }
  return missing;
}

function resolveOverlay(overlay: SceneOverlayCue | undefined, language: string): SceneOverlayCue | undefined {
  if (!overlay) return overlay;
  const text = overlay.i18n?.[language] || {};
  const props = overlay.propsI18n?.[language];
  if (!Object.keys(text).length && !props) return overlay;
  return {
    ...overlay,
    ...text,
    ...(props ? { props: { ...(overlay.props || {}), ...props } } : {}),
  };
}

/** Return a clone whose narration/subtitles/prompts are ready for one language. */
export function applySceneLanguage(scene: DemoScene, requested?: string): DemoScene {
  const baseLanguage = sceneBaseLanguage(scene);
  const language = normalizeLanguage(requested || scene.language, baseLanguage);
  const steps = scene.steps.map((step) => {
    const sub = step.subtitle as Record<string, unknown> | undefined;
    const segs = Array.isArray(sub?.segments) ? sub!.segments as Array<Record<string, unknown>> : null;
    const localizedSegs = segs?.map((sg) => {
      const map = sg?.textI18n as Record<string, string> | undefined;
      const localized = map?.[language];
      return typeof localized === "string" && localized.trim() ? { ...sg, text: localized } : sg;
    });
    const clone = {
      ...step,
      ...(localizedSegs ? { subtitle: { ...(sub || {}), segments: localizedSegs } } : {}),
      narration: effectiveNarration(step, language, baseLanguage),
      ...(step.textI18n?.[language] ? { text: step.textI18n[language] } : {}),
      ...(step.promptI18n?.[language] ? { prompt: step.promptI18n[language] } : {}),
      ...(step.detailI18n?.[language] ? { detail: step.detailI18n[language] } : {}),
      ...(step.overlay ? { overlay: resolveOverlay(step.overlay, language) } : {}),
    } as SceneStep;
    return clone;
  });
  const tts = { ...(scene.tts || {}) };
  if (!tts.voice || isKnownDefaultVoice(tts.voice)) tts.voice = defaultVoiceForLanguage(language);
  tts.lang = language;
  return {
    ...scene,
    baseLanguage,
    language,
    steps,
    tts,
    subtitle: { ...(scene.subtitle || {}), lang: language },
  };
}
