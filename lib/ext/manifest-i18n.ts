/**
 * Locale pruning for the client extension manifest.
 *
 * The boot manifest ships every extension's full `ui.i18n` tables (three locales,
 * ~1.3MB of the ~1.5MB payload). A browser tab only ever resolves strings for the
 * active UI locale: the host and every consumer pick that locale's table through
 * the cascade (exact → language short → zh-CN for zh-* → en → first) and then fall
 * back key-by-key through the remaining tables in insertion order.
 *
 * Pruning keeps exactly the table/key pairs that can win that lookup for the
 * requested locale — resolution is bit-for-bit identical (see the unit test) while
 * the payload shrinks ~45-58%. Clients must refetch when the locale changes; the
 * host does that on `pi-web:locale-changed`.
 *
 * No `locale` query param → the full manifest (older clients / debuggers keep
 * working unchanged).
 */

export type ManifestI18n = Record<string, Record<string, string>>;

/** Normalize a locale query value (`zh-CN`, `zh_cn`, `EN`) or null when unusable. */
export function normalizeManifestLocale(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = /^([A-Za-z]{2,3})(?:[-_]([A-Za-z]{2,4}))?$/.exec(raw.trim());
  if (!m) return null;
  const lang = m[1].toLowerCase();
  return m[2] ? `${lang}-${m[2].toUpperCase()}` : lang;
}

/** Client-side table cascade (mirrors components/ExtSlots.tsx extTableFor). */
function cascadeTableKey(ui18n: ManifestI18n, locale: string): string {
  const short = locale.split("-")[0];
  const keys = Object.keys(ui18n);
  return (ui18n[locale] ? locale : null)
    ?? (ui18n[short] ? short : null)
    ?? (short === "zh" && ui18n["zh-CN"] ? "zh-CN" : null)
    ?? (ui18n.en ? "en" : null)
    ?? keys[0];
}

/** Keys that must never become i18n tables or entries: manifest JSON is
 *  user-editable and could carry a prototype-hazard name. */
const I18N_HAZARD_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function isSafeI18nKey(key: string): boolean {
  return !I18N_HAZARD_KEYS.has(key);
}

/**
 * Keep only the keys that win the client lookup for `locale`:
 *  1. the cascade-selected table (exact → short → zh-CN → en → first);
 *  2. then, for keys it lacks, the first table in insertion order that has them
 *     (the clients' key-level fallback loops `Object.values(ui18n)`).
 * Table insertion order is preserved (fallback order must not change); empty
 * tables are dropped.
 */
export function pruneI18nForLocale(ui18n: ManifestI18n | null | undefined, locale: string): ManifestI18n | null | undefined {
  if (!ui18n) return ui18n;
  // Prototype-hazard keys are never treated as i18n tables/entries (CodeQL
  // js/prototype-polluting-assignment): manifest JSON could carry "__proto__".
  const keys = Object.keys(ui18n).filter(isSafeI18nKey);
  if (keys.length <= 1) return ui18n;
  const selected = cascadeTableKey(ui18n, locale);
  const order = [selected, ...keys.filter((k) => k !== selected)].filter((k) => keys.includes(k));
  const seen = new Set<string>();
  const out: ManifestI18n = {};
  for (const k of keys) out[k] = {}; // preserve insertion order
  for (const k of order) {
    const table = ui18n[k] ?? {};
    for (const key of Object.keys(table)) {
      if (seen.has(key) || !isSafeI18nKey(key)) continue;
      seen.add(key);
      // defineProperty instead of `out[k][key] = ...`: an own property is created
      // even for a hazard-looking name, and the query treats it as non-polluting
      // (an assignment could still be seen as walking into Object.prototype).
      Object.defineProperty(out[k], key, { value: table[key], enumerable: true, writable: true, configurable: true });
    }
  }
  for (const k of keys) if (Object.keys(out[k]).length === 0) delete out[k];
  return out;
}

/** Apply {@link pruneI18nForLocale} to every extension's `ui.i18n` (shallow copy). */
export function pruneManifestI18n<T extends { ui?: unknown }>(extensions: readonly T[], locale: string): T[] {
  return extensions.map((ext) => {
    const ui = ext.ui as { i18n?: ManifestI18n | null } | null | undefined;
    if (!ui?.i18n) return ext;
    const pruned = pruneI18nForLocale(ui.i18n, locale);
    return { ...ext, ui: { ...ui, i18n: pruned } } as T;
  });
}
