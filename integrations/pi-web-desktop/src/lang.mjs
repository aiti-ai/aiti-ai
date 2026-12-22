// Shared language decision for the launcher pages (home, status window).
//
// The pages already carry zh/en dictionaries and accept `?lang=zh|en`; the
// shell owns the actual decision (`--lang` or the system locale) and passes it
// down as AITI_DESKTOP_LANG. This module only normalizes that value and
// applies it to a URL - no dictionary lives here.

export const DESKTOP_LANGS = ["zh", "en"];

/** "zh-CN" → "zh", "en_US" → "en", "auto"/""/unknown → "" (let the page decide). */
export function normalizeLang(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text || text === "auto") return "";
  if (text.startsWith("zh")) return "zh";
  if (text.startsWith("en")) return "en";
  return "";
}

/** Add `lang=` to a loopback page URL, keeping any existing query. */
export function withLang(url, lang) {
  const normalized = normalizeLang(lang);
  if (!normalized) return url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("lang", normalized);
    return parsed.toString();
  } catch {
    return url;
  }
}
