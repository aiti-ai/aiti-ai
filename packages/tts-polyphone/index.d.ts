/** One rewriting rule. */
export interface PolyphoneRule {
  /** Literal substring to match, or a regex source string when `regex` is true. */
  from: string;
  /** Replacement text; in regex mode `$1..$n` back-references work. */
  to: string;
  /** When true, `from` is treated as a regex source (global match). Default: literal. */
  regex?: boolean;
  /** Free-form provenance/why note; never read by the engine. */
  note?: string;
}

/** Built-in default rules (curated from community TTS lexicons; see README). */
export declare const DEFAULT_RULES: PolyphoneRule[];

/** Rare-character stand-ins verified acoustically but contradicted by dictionaries.
 * Not part of `DEFAULT_RULES`; enable explicitly via `applyPolyphone(text, { rules: EXPERIMENTAL_RULES })`. */
export declare const EXPERIMENTAL_RULES: PolyphoneRule[];

/** Apply rules in order; each rule sees the result of the previous one. Invalid rules are skipped. */
export declare function applyRules(text: string, rules: PolyphoneRule[]): string;

/** Merge rule groups left-to-right; later entries override earlier ones with the same key
 * (literal rules by `from`, regex rules by source). */
export declare function mergeRules(
  ...groups: Array<PolyphoneRule[] | undefined | null>
): PolyphoneRule[];

/** Validate rules: `errors` = unusable entries; `warnings` = suspicious but usable ones. */
export declare function validateRules(
  rules: PolyphoneRule[],
): { errors: string[]; warnings: string[] };

/** Built-in defaults (unless `useDefaults === false`) overridden/extended by caller rules. */
export declare function applyPolyphone(
  text: string,
  opts?: { rules?: PolyphoneRule[]; useDefaults?: boolean },
): string;
