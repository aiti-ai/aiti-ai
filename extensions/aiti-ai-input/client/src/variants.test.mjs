/**
 * variants unit tests — primary-button variant config parsing (pure logic).
 *
 * Run: node --experimental-strip-types --test extensions/aiti-ai-input/client/src/variants.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_PRIMARY_VARIANTS,
  MAX_PRIMARY_VARIANTS,
  buildPrimaryVariants,
  parsePrimaryVariantTokens,
} from "./variants.ts";

const TABLE = {
  "variant.continue": "继续",
  "variant.continue.hint": "让 agent 继续",
  "variant.confirm": "确认",
  "variant.confirm.hint": "确认提问",
  "variant.reject": "拒绝",
  "variant.reject.hint": "拒绝提问",
};
const tr = (key) => TABLE[key] ?? key;

test("parse: default setting keeps order", () => {
  assert.deepEqual(parsePrimaryVariantTokens("continue,confirm,reject"), ["continue", "confirm", "reject"]);
});

test("parse: full-width comma, spaces and empty entries", () => {
  assert.deepEqual(parsePrimaryVariantTokens(" continue， confirm , , reject "), ["continue", "confirm", "reject"]);
});

test("parse: empty / non-string input yields no variants", () => {
  assert.deepEqual(parsePrimaryVariantTokens(""), []);
  assert.deepEqual(parsePrimaryVariantTokens(undefined), []);
  assert.deepEqual(parsePrimaryVariantTokens(null), []);
});

test("parse: de-duplicates case-insensitively, keeps the first spelling", () => {
  assert.deepEqual(parsePrimaryVariantTokens("Continue,continue,CONTINUE,ok"), ["Continue", "ok"]);
});

test("parse: caps the list", () => {
  const raw = Array.from({ length: MAX_PRIMARY_VARIANTS + 4 }, (_, i) => `v${i}`).join(",");
  assert.equal(parsePrimaryVariantTokens(raw).length, MAX_PRIMARY_VARIANTS);
});

test("build: built-in tokens are localized and send their label", () => {
  const out = buildPrimaryVariants("continue,confirm", tr);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], {
    id: "variant:continue", label: "继续", hint: "让 agent 继续", text: "继续", builtin: true,
  });
  assert.equal(out[1].label, "确认");
  assert.equal(out[1].text, "确认");
});

test("build: custom tokens stay verbatim (no translation)", () => {
  const out = buildPrimaryVariants("稍等,wait", tr);
  assert.deepEqual(out.map((v) => [v.label, v.text, v.builtin]), [["稍等", "稍等", false], ["wait", "wait", false]]);
});

test("build: missing translations fall back to the token and drop the hint", () => {
  const out = buildPrimaryVariants("continue", (key) => key);
  assert.equal(out[0].label, "continue");
  assert.equal(out[0].hint, undefined);
  assert.equal(out[0].text, "continue");
});

test("build: every built-in token has its i18n keys declared", () => {
  for (const v of Object.values(BUILTIN_PRIMARY_VARIANTS)) {
    assert.ok(v.labelKey.startsWith("variant."));
    assert.ok(v.hintKey.startsWith("variant."));
  }
});
