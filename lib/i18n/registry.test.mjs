import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  getLocalePlugin,
  getSupportedLocales,
  resolveBrowserLocale,
} = await jiti.import("./registry.ts");

test("uses the first supported browser language and falls back to English", () => {
  assert.equal(resolveBrowserLocale(["zh-CN", "en-US"]), "zh-CN");
  assert.equal(resolveBrowserLocale(["zh", "en-US"]), "zh-CN");
  assert.equal(resolveBrowserLocale(["zh-Hans", "zh-TW"]), "zh-CN");
  assert.equal(resolveBrowserLocale(["zh-Hans-HK", "en-US"]), "zh-CN");
  assert.equal(resolveBrowserLocale(["zh-SG", "en-US"]), "zh-CN");
  assert.equal(resolveBrowserLocale(["zh-MY", "en-US"]), "zh-CN");
  assert.equal(resolveBrowserLocale(["zh-TW", "en-US"]), "zh-TW");
  assert.equal(resolveBrowserLocale(["ZH-tW", "en-US"]), "zh-TW");
  assert.equal(resolveBrowserLocale(["zh-Hant", "en-US"]), "zh-TW");
  assert.equal(resolveBrowserLocale(["zh-Hant-HK", "en-US"]), "zh-TW");
  assert.equal(resolveBrowserLocale(["zh-HK", "en-US"]), "zh-TW");
  assert.equal(resolveBrowserLocale(["zh-MO", "en-US"]), "zh-TW");
  assert.equal(resolveBrowserLocale(["ko", "en-US"]), "ko");
  assert.equal(resolveBrowserLocale(["ko-KR", "en-US"]), "ko");
  assert.equal(resolveBrowserLocale(["ru", "en-US"]), "ru");
  assert.equal(resolveBrowserLocale(["ru-RU", "en-US"]), "ru");
  assert.equal(resolveBrowserLocale(["ru", "zh-CN"]), "ru");
  assert.equal(resolveBrowserLocale(["be-BY", "ru"]), "ru");
  assert.equal(resolveBrowserLocale(["ar", "en-US"]), "ar");
  assert.equal(resolveBrowserLocale(["ar-SA", "en-US"]), "ar");
  assert.equal(resolveBrowserLocale(["ar-EG", "en-US"]), "ar");
  assert.equal(resolveBrowserLocale(["en-US", "zh-CN"]), "en");
  assert.equal(resolveBrowserLocale(["fr", "en-US"]), "fr");
  assert.equal(resolveBrowserLocale(["fr-FR", "en-US"]), "fr");
  assert.equal(resolveBrowserLocale(["fr-CA", "en-US"]), "fr");
  assert.equal(resolveBrowserLocale(["de-DE", "zh-CN"]), "zh-CN");
  assert.equal(resolveBrowserLocale(["de-DE"]), "en");
  assert.equal(resolveBrowserLocale([]), "en");
});

test("returns only registered locales", () => {
  assert.deepEqual(getSupportedLocales(), ["en", "zh-CN", "zh-TW", "ko", "ru", "ar", "fr"]);
  assert.equal(getLocalePlugin("en").id, "en");
  assert.equal(getLocalePlugin("zh-TW")?.label, "繁體中文");
  assert.equal(getLocalePlugin("zh-TW")?.messages["common.language"], "語言");
  assert.equal(getLocalePlugin("ko")?.label, "한국어");
  assert.equal(getLocalePlugin("ko")?.messages["common.language"], "언어");
  assert.equal(getLocalePlugin("ru")?.label, "Русский");
  assert.equal(getLocalePlugin("ru")?.messages["common.language"], "Язык");
  assert.equal(getLocalePlugin("ar")?.label, "العربية");
  assert.equal(getLocalePlugin("ar")?.messages["common.settings"], "الإعدادات");
  assert.equal(getLocalePlugin("fr")?.label, "Français");
  assert.equal(getLocalePlugin("fr")?.messages["common.language"], "Langue");
  assert.equal(getLocalePlugin("missing"), undefined);
});

test("built-in locale packages have the complete English key and required placeholder sets", () => {
  const englishMessages = getLocalePlugin("en").messages;
  const englishKeys = Object.keys(englishMessages).sort();
  const placeholders = (message) => [...message.matchAll(/\{([\w.-]+)\}/g)].map((match) => match[1]).sort();

  // Locales the fork maintains ship a complete set; a contributed locale (e.g. Russian,
  // carried in from upstream) may lag behind the fork-only keys — those fall back to
  // English at runtime. Either way a locale must never define a key English lacks.
  const COMPLETE_LOCALES = new Set(["zh-CN", "zh-TW", "ko"]);

  // No English-only placeholders: a plural takes a `...One` key, as `files.conflictSummaryOne` does.
  for (const locale of getSupportedLocales().filter((id) => id !== "en")) {
    const messages = getLocalePlugin(locale).messages;
    if (COMPLETE_LOCALES.has(locale)) {
      assert.deepEqual(Object.keys(messages).sort(), englishKeys, `${locale} keys must match English`);
    } else {
      const unknown = Object.keys(messages).filter((key) => !(key in englishMessages));
      assert.deepEqual(unknown, [], `${locale} must not define keys English lacks`);
    }
    for (const key of Object.keys(messages)) {
      assert.deepEqual(placeholders(messages[key]), placeholders(englishMessages[key]), `${locale}.${key} placeholders must match English`);
    }
  }
});
