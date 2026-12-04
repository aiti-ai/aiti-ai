// tts-polyphone — Chinese TTS polyphone disambiguation via same-pronunciation rewriting.
//
// Neural TTS engines expose no reliable pronunciation-markup channel (SSML <phoneme> is
// escaped/unsupported by the free Edge endpoint; local models take plain text only), so the
// one universally working trick is "rewrite": replace a word with a same-sound, same-tone
// stand-in for synthesis input while the visible text stays untouched (callers keep display
// and audio text separate).
//
// Zero dependencies, pure functions, safe in browser bundles and on node.
// Types: see index.d.ts.

import { DEFAULT_RULES, EXPERIMENTAL_RULES } from "./defaults.mjs";

/**
 * Apply rules in order; each rule sees the result of the previous one.
 * Invalid rules are skipped (validateRules reports them).
 * @param {string} text
 * @param {PolyphoneRule[]} rules
 * @returns {string}
 */
export function applyRules(text, rules) {
  let out = String(text ?? "");
  if (!out) return out;
  for (const r of rules || []) {
    if (!r || typeof r.from !== "string" || r.from === "" || typeof r.to !== "string") continue;
    if (r.regex) {
      try {
        out = out.replace(new RegExp(r.from, "g"), r.to);
      } catch {
        // invalid regex source: skip silently, validateRules() reports it
      }
    } else if (out.includes(r.from)) {
      out = out.split(r.from).join(r.to);
    }
  }
  return out;
}

/**
 * Merge rule groups left-to-right; later entries override earlier ones with the same key
 * (literal rules by `from`, regex rules by source). `undefined`/null groups are ignored.
 * @param {...(PolyphoneRule[]|undefined)[]} groups
 * @returns {PolyphoneRule[]}
 */
export function mergeRules(...groups) {
  const byKey = new Map();
  for (const group of groups) {
    for (const r of group || []) {
      if (!r || typeof r.from !== "string" || !r.from) continue;
      byKey.set(r.regex ? `\u0000re:${r.from}` : r.from, r);
    }
  }
  return [...byKey.values()];
}

/**
 * Validate rules. `errors` = unusable entries (bad shape, invalid regex); `warnings` = suspicious
 * but usable ones (no-op from===to, sentence punctuation inside `to` which can disturb
 * sentence-split subtitle pipelines).
 * @param {PolyphoneRule[]} rules
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function validateRules(rules) {
  const errors = [];
  const warnings = [];
  (rules || []).forEach((r, i) => {
    const tag = `rules[${i}]`;
    if (!r || typeof r !== "object") {
      errors.push(`${tag}: not an object`);
      return;
    }
    if (typeof r.from !== "string" || r.from === "") {
      errors.push(`${tag}.from must be a non-empty string`);
      return;
    }
    if (typeof r.to !== "string") {
      errors.push(`${tag}.to must be a string`);
      return;
    }
    if (r.from === r.to) warnings.push(`${tag}: from === to (${JSON.stringify(r.from)}) — no-op rule`);
    if (/[。！？；，、|]/.test(r.to)) warnings.push(`${tag}.to contains sentence punctuation — may disturb sentence-split subtitle segmentation`);
    if (r.regex) {
      try {
        new RegExp(r.from, "g");
      } catch (e) {
        errors.push(`${tag}.from invalid regex: ${(e && e.message) || e}`);
      }
    }
  });
  return { errors, warnings };
}

/**
 * Convenience wrapper: built-in defaults (unless `useDefaults === false`) overridden/extended by
 * caller rules. Audio-only rewriting — never apply this to text you display.
 * @param {string} text
 * @param {{ rules?: PolyphoneRule[], useDefaults?: boolean }} [opts]
 * @returns {string}
 */
export function applyPolyphone(text, opts) {
  if (!text) return text;
  const useDefaults = !(opts && opts.useDefaults === false);
  const rules = mergeRules(useDefaults ? DEFAULT_RULES : [], opts && opts.rules);
  return applyRules(text, rules);
}

export { DEFAULT_RULES, EXPERIMENTAL_RULES };
