/**
 * session-manager handoff - retention and prompt budget.
 *
 * Values come from the extension's declared features (extman's feature
 * management), not from settings.json: they are editable in the UI and
 * persisted by the host in <dataRoot>/features.json.
 */
export const HANDOFF_FEATURE_IDS = {
  maxMb: "handoff.max-mb",
  tailChars: "handoff.tail-chars",
} as const;

export interface HandoffSettings {
  /** Byte cap for <stateDir>/handoff; the oldest packages are removed first. */
  maxBytes: number;
  /** Inline tail excerpt of the conversation in the handoff prompt. */
  tailChars: number;
}

export const HANDOFF_DEFAULTS: HandoffSettings = {
  maxBytes: 100 * 1024 * 1024,
  tailChars: 36_000,
};

const MAX_MB = 10_000;
const MAX_TAIL_CHARS = 200_000;

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const raw =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(Math.floor(raw), min), max);
}

/** Effective settings; a missing or unparsable feature keeps its default. */
export function readHandoffSettings(readFeature?: (id: string) => unknown): HandoffSettings {
  const maxMb = boundedInt(
    readFeature?.(HANDOFF_FEATURE_IDS.maxMb),
    HANDOFF_DEFAULTS.maxBytes / 1024 / 1024,
    1,
    MAX_MB
  );
  const tailChars = boundedInt(
    readFeature?.(HANDOFF_FEATURE_IDS.tailChars),
    HANDOFF_DEFAULTS.tailChars,
    0,
    MAX_TAIL_CHARS
  );
  return { maxBytes: maxMb * 1024 * 1024, tailChars };
}
