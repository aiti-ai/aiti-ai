import assert from "node:assert/strict";
import test from "node:test";
import { normalizeLang, withLang } from "../src/lang.mjs";

test("normalizeLang: zh* → zh, en* → en, everything else means 'let the page decide'", () => {
  assert.equal(normalizeLang("zh"), "zh");
  assert.equal(normalizeLang("zh-CN"), "zh");
  assert.equal(normalizeLang("zh_TW.UTF-8"), "zh");
  assert.equal(normalizeLang("en_US"), "en");
  assert.equal(normalizeLang("auto"), "");
  assert.equal(normalizeLang(""), "");
  assert.equal(normalizeLang("ko"), "");
  assert.equal(normalizeLang(null), "");
});

test("withLang adds the override and keeps the existing query", () => {
  assert.match(withLang("http://127.0.0.1:1234/t/tok/", "zh"), /lang=zh/);
  const kept = withLang("http://127.0.0.1:1234/t/tok/?x=1", "en");
  assert.match(kept, /x=1/);
  assert.match(kept, /lang=en/);
  assert.equal(withLang("http://127.0.0.1:1234/t/tok/", "ko"), "http://127.0.0.1:1234/t/tok/");
  assert.equal(withLang("not a url", "zh"), "not a url");
});
