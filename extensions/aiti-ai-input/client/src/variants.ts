/**
 * Composer primary-button variants (pure logic).
 *
 * The host owns the long-press/hover menu on the send/continue button and reads
 * entries from the `composerPrimaryVariants` slot. This module maps the extman
 * string setting to those entries:
 *   - comma-separated tokens (ASCII or full-width comma), trimmed, de-duplicated
 *     case-insensitively, capped at MAX_PRIMARY_VARIANTS;
 *   - built-in tokens are localized (label = hint source = sent text);
 *   - unknown tokens stay verbatim: label = sent text = the raw token.
 *
 * Plan: aiti-dev docs/aiti-input-primary-variant-menu-plan.md
 */

export const MAX_PRIMARY_VARIANTS = 8;

interface BuiltinVariant {
  labelKey: string;
  hintKey: string;
}

/** Built-in tokens; values are i18n keys resolved by the host's locale cascade. */
export const BUILTIN_PRIMARY_VARIANTS: Record<string, BuiltinVariant> = {
  continue: { labelKey: "variant.continue", hintKey: "variant.continue.hint" },
  confirm: { labelKey: "variant.confirm", hintKey: "variant.confirm.hint" },
  reject: { labelKey: "variant.reject", hintKey: "variant.reject.hint" },
};

export interface PrimaryVariantDescriptor {
  /** Stable slot item id ("variant:<token>"). */
  id: string;
  label: string;
  hint?: string;
  /** Preset text sent through the host's extension-send path. */
  text: string;
  builtin: boolean;
}

/** Split the setting into ordered, de-duplicated tokens. */
export function parsePrimaryVariantTokens(raw: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(raw ?? "").split(/[,，]/)) {
    const token = part.trim();
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(token);
    if (out.length >= MAX_PRIMARY_VARIANTS) break;
  }
  return out;
}

/** Build the menu entries. `translate` returns the key itself when a message is missing. */
export function buildPrimaryVariants(
  raw: unknown,
  translate: (key: string) => string,
): PrimaryVariantDescriptor[] {
  return parsePrimaryVariantTokens(raw).map((token) => {
    const builtin = BUILTIN_PRIMARY_VARIANTS[token.toLowerCase()];
    if (!builtin) {
      return { id: `variant:${token}`, label: token, text: token, builtin: false };
    }
    const translatedLabel = translate(builtin.labelKey);
    const translatedHint = translate(builtin.hintKey);
    const label = translatedLabel === builtin.labelKey ? token : translatedLabel;
    return {
      id: `variant:${token.toLowerCase()}`,
      label,
      hint: translatedHint === builtin.hintKey ? undefined : translatedHint,
      text: label,
      builtin: true,
    };
  });
}
