/**
 * Shared pacing presets for scene authoring and the panel.
 *
 * The defaults are deliberately unhurried: an action-only step must stay on screen
 * long enough to register (pre-step + settle + post-step), and narration holds are
 * scaled slightly so the UI does not jump to the next action immediately.
 */
export interface ScenePacing {
  /** Extra pause before every action (lets the viewer register the target). */
  preStepMs?: number;
  /** Extra pause after every action, before the narration hold (UI settle). */
  settleMs?: number;
  /** Minimum on-screen time per step (helps action-only steps). */
  minStepMs?: number;
  /** Multiply narration duration (1.12 = 12% slower visual hold). */
  holdScale?: number;
  /** Extra time after the narration hold, before the next step. */
  postStepMs?: number;
  /** Default per-character delay for `type` steps without delayMs. */
  typingDelayMs?: number;
}

export type PacingPreset = "natural" | "relaxed" | "compact";
export type PacingPresetOrCustom = PacingPreset | "custom";

/** Presets are authoritative: the server writes these values into generated scenes. */
export const PACING_PRESETS: Record<PacingPreset, Required<ScenePacing>> = {
  natural: { preStepMs: 250, settleMs: 300, minStepMs: 1600, holdScale: 1.12, postStepMs: 400, typingDelayMs: 40 },
  relaxed: { preStepMs: 400, settleMs: 450, minStepMs: 2200, holdScale: 1.25, postStepMs: 700, typingDelayMs: 60 },
  compact: { preStepMs: 0, settleMs: 80, minStepMs: 900, holdScale: 0.95, postStepMs: 100, typingDelayMs: 0 },
};

export const DEFAULT_PACING: Required<ScenePacing> = PACING_PRESETS.natural;

export const PACING_PRESET_LABELS: Record<PacingPreset, string> = {
  natural: "自然（推荐）",
  relaxed: "舒缓",
  compact: "紧凑",
};

export const PACING_PRESET_HINTS: Record<PacingPreset, string> = {
  natural: "每步约 1.6s 起，动作前后有 250/400ms 停留；适合大多数产品演示",
  relaxed: "每步约 2.2s 起，旁白后停留更长；适合教学/复杂页面",
  compact: "每步约 0.9s 起，适合熟悉流程的快速演示",
};

export function isPacingPreset(raw: unknown): raw is PacingPreset {
  return raw === "natural" || raw === "relaxed" || raw === "compact";
}

/** Accept old UI values (`normal`/`tight`) as aliases for persisted/API compatibility. */
export function normalizePacingPreset(raw: unknown, fallback: PacingPreset = "natural"): PacingPreset {
  if (raw === "normal") return "natural";
  if (raw === "tight") return "compact";
  return isPacingPreset(raw) ? raw : fallback;
}

/** Effective pacing: explicit values override the natural defaults. */
export function pacingValues(pacing?: ScenePacing): Required<ScenePacing> {
  return { ...DEFAULT_PACING, ...(pacing || {}) };
}

export function pacingForPreset(preset: PacingPreset): Required<ScenePacing> {
  return { ...PACING_PRESETS[preset] };
}

/** Detect a preset by exact values; any manual tweak becomes `custom`. */
export function pacingPresetOf(pacing?: ScenePacing): PacingPresetOrCustom {
  const v = pacingValues(pacing);
  for (const key of Object.keys(PACING_PRESETS) as PacingPreset[]) {
    const p = PACING_PRESETS[key];
    if (v.preStepMs === p.preStepMs && v.settleMs === p.settleMs && v.minStepMs === p.minStepMs
      && v.holdScale === p.holdScale && v.postStepMs === p.postStepMs && v.typingDelayMs === p.typingDelayMs) {
      return key;
    }
  }
  return "custom";
}
