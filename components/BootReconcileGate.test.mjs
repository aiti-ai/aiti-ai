/**
 * The first-run install gate must speak the reader's language: it renders above the
 * page's I18nProvider (the root layout mounts it), so it resolves the locale itself
 * — the server-stamped __PI_LOCALE__, then <html lang>, then the browser list — and
 * every locale it can pick has real strings, never a raw key.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./BootReconcileGate.tsx", import.meta.url), "utf8");
const root = new URL("../lib/i18n/messages/", import.meta.url).pathname;
const { enLocale } = await import(`${root}en.ts`);
const { zhCNLocale } = await import(`${root}zh-CN.ts`);
const { zhTWLocale } = await import(`${root}zh-TW.ts`);
const { koLocale } = await import(`${root}ko.ts`);
const { resolveBrowserLocale } = await import(new URL("../lib/i18n/registry.ts", import.meta.url).pathname);
const { translateMessage } = await import(new URL("../lib/i18n/format.ts", import.meta.url).pathname);

const MESSAGES = {
  en: enLocale.messages,
  "zh-CN": zhCNLocale.messages,
  "zh-TW": zhTWLocale.messages,
  ko: koLocale.messages,
};
const KEYS = [
  "boot.reconcileTitle",
  "boot.reconcileBody",
  "boot.reconcileTarget",
  "boot.reconcileCopyList",
  "boot.reconcileCopyCmd",
  "boot.reconcileCopied",
  "boot.reconcileMeta",
  "boot.reconcileContinue",
  "boot.reconcileFailed",
  "boot.reconcileRetry",
  "boot.dismiss",
];

test("every locale the gate can resolve carries all of its strings", () => {
  for (const [locale, messages] of Object.entries(MESSAGES)) {
    for (const key of KEYS) {
      assert.ok(messages[key], `${locale} is missing ${key}`);
      assert.notEqual(translateMessage(locale, key, MESSAGES, { count: 3, time: "10:00", version: "1.0.0", path: "~/.pi/web", target: "t" }), key,
        `${locale} renders the raw key for ${key}`);
    }
  }
  // Chinese and Korean must actually differ from English (a copied English table
  // would still pass the check above).
  assert.notEqual(MESSAGES["zh-CN"]["boot.reconcileTitle"], MESSAGES.en["boot.reconcileTitle"]);
  assert.notEqual(MESSAGES["zh-TW"]["boot.reconcileTitle"], MESSAGES["zh-CN"]["boot.reconcileTitle"]);
  assert.notEqual(MESSAGES.ko["boot.reconcileTitle"], MESSAGES.en["boot.reconcileTitle"]);
});

test("the browser-list fallback maps to a supported locale", () => {
  assert.equal(resolveBrowserLocale(["zh-CN", "zh", "en"]), "zh-CN");
  assert.equal(resolveBrowserLocale(["zh-TW"]), "zh-TW");
  assert.equal(resolveBrowserLocale(["ko-KR"]), "ko");
  assert.equal(resolveBrowserLocale(["de-DE", "en-US"]), "en");
});

test("the gate resolves the locale outside React and never depends on the provider", () => {
  // Rendering above I18nProvider: useI18n() there would throw, so the gate must not use it.
  assert.doesNotMatch(source, /useI18n/);
  assert.match(source, /__PI_LOCALE__/);
  assert.match(source, /document\.documentElement\.lang/);
  assert.match(source, /resolveBrowserLocale/);
});

test("the dependency list is shown in full, never sampled", () => {
  // First-run debug value: the operator wants the whole resolved set, not a
  // first-screen sample with a "+N more" tail.
  assert.doesNotMatch(source, /packages\.slice\(/);
  assert.doesNotMatch(source, /reconcileMore/);
  assert.match(source, /packages\.map\(/);
});

test("the copy actions replay the exact npm line the server ran", () => {
  // The command is rebuilt in the gate, so its flag set is pinned to the reconcile's
  // single npm line: a flag added on either side has to land on both.
  const reconcile = readFileSync(new URL("../bin/bundled-extensions-reconcile.js", import.meta.url), "utf8");
  // The reconcile now picks bun or npm at run time, so collect every installer
  // template and pin the npm one (the gate only rebuilds the npm command).
  const cmdLines = [...reconcile.matchAll(/`((?:npm|bun) install[^`]*)`/g)].map((match) => match[1]);
  const cmdLine = cmdLines.filter((line) => line.startsWith("npm install")).sort((a, b) => b.length - a.length)[0];
  assert.ok(cmdLine, "the reconcile still builds its npm line as one string");
  const flags = [...new Set([...cmdLine.matchAll(/--[a-z][a-z-]*(?:=[a-z-]+)?/g)].map((m) => m[0]))];
  assert.ok(flags.length >= 6, `expected the reconcile's flags, got: ${flags.join(" ")}`);
  for (const flag of flags) {
    assert.ok(source.includes(flag), `the copied command is missing ${flag}`);
  }
  // Copy list: one package name per line. Copy command: quoted specs, so semver
  // ranges survive both sh and cmd.
  assert.ok(source.includes('packages.join("\\n")'));
  assert.ok(source.includes('`"${spec}"`'));
  // Clipboard works on plain-http LAN hosts too (not a secure context there).
  assert.match(source, /navigator\.clipboard/);
  assert.match(source, /execCommand\("copy"\)/);
});
