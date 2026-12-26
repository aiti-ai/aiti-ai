import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { normalizeManifestLocale, pruneI18nForLocale, pruneManifestI18n } = await jiti.import("./manifest-i18n.ts");

/** Client-side cascade (host ExtSlots extTableFor / shared ext-display-names). */
function cascadeKey(ui18n, locale) {
  const short = locale.split("-")[0];
  const keys = Object.keys(ui18n);
  return ui18n[locale] ? locale : ui18n[short] ? short : short === "zh" && ui18n["zh-CN"] ? "zh-CN" : ui18n.en ? "en" : keys[0];
}

/** Client-side key resolution: cascade table first, then the remaining tables in insertion order. */
function resolve(ui18n, key, locale) {
  const table = ui18n[cascadeKey(ui18n, locale)] ?? {};
  if (table[key] !== undefined) return table[key];
  for (const t of Object.values(ui18n)) if (t[key] !== undefined) return t[key];
  return key;
}

const FIXTURE = {
  "zh-CN": { a: "甲", b: "乙", c: "丙", g: "庚" },
  en: { a: "A", b: "B", d: "D", g: "庚" },
  "zh-TW": { a: "甲", e: "戊", g: "庚" },
};

for (const locale of ["zh-CN", "zh-TW", "en", "zh", "fr", "zh-HK"]) {
  test(`pruning preserves every key resolution for ${locale}`, () => {
    const pruned = pruneI18nForLocale(FIXTURE, locale);
    const allKeys = new Set(Object.values(FIXTURE).flatMap((t) => Object.keys(t)));
    for (const key of allKeys) {
      assert.equal(resolve(pruned, key, locale), resolve(FIXTURE, key, locale), `key ${key}`);
    }
    // Table cascade resolves to the same table as before.
    const before = cascadeKey(FIXTURE, locale);
    const after = pruned[cascadeKey(pruned, locale)] ?? {};
    for (const key of Object.keys(pruned[cascadeKey(pruned, locale)] ?? {})) {
      assert.equal(after[key], FIXTURE[before][key], `cascade table entry ${key}`);
    }
    // Insertion order of the remaining tables is preserved (key fallback order).
    const orderBefore = Object.keys(FIXTURE).filter((k) => k in pruned);
    const orderAfter = Object.keys(pruned);
    assert.deepEqual(orderAfter, orderBefore);
  });
}

test("single-locale tables keep their shape and the input is not mutated", () => {
  const only = { en: { a: "A" } };
  assert.deepEqual(pruneI18nForLocale(only, "zh-CN"), only);
  const pruned = pruneI18nForLocale(FIXTURE, "en");
  assert.equal(FIXTURE["zh-CN"].c, "丙"); // untouched
  assert.notEqual(pruned, FIXTURE);
});

test("cascade selects the same table before/after pruning", () => {
  for (const locale of ["zh-CN", "zh-TW", "en"]) {
    const pruned = pruneI18nForLocale(FIXTURE, locale);
    assert.equal(cascadeKey(pruned, locale), cascadeKey(FIXTURE, locale));
  }
});

test("pruneManifestI18n only touches ui.i18n and keeps everything else", () => {
  const extensions = [
    { id: "x", name: "X", ui: { toolbar: [{ id: "t" }], i18n: FIXTURE } },
    { id: "y", name: "Y" },
    { id: "z", name: "Z", ui: { dialogs: [{ id: "d" }] } },
  ];
  const out = pruneManifestI18n(extensions, "en");
  assert.equal(out[0].id, "x");
  assert.deepEqual(out[0].ui.toolbar, [{ id: "t" }]);
  assert.deepEqual(out[1], extensions[1]);
  assert.deepEqual(out[2].ui, { dialogs: [{ id: "d" }] });
  assert.deepEqual(extensions[0].ui.i18n, FIXTURE);
  assert.ok(JSON.stringify(out[0].ui.i18n).length < JSON.stringify(FIXTURE).length);
});

test("locale normalization", () => {
  assert.equal(normalizeManifestLocale("zh-CN"), "zh-CN");
  assert.equal(normalizeManifestLocale("zh_cn"), "zh-CN");
  assert.equal(normalizeManifestLocale("EN"), "en");
  assert.equal(normalizeManifestLocale("zh-hant"), "zh-HANT");
  assert.equal(normalizeManifestLocale("en-us"), "en-US");
  assert.equal(normalizeManifestLocale("nope!"), null);
  assert.equal(normalizeManifestLocale(null), null);
});
