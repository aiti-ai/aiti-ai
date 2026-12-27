/**
 * aiti-helper · wrapper prompt i18n unit tests
 *
 * Covers: language normalization (zh* → zh, other well-formed BCP-47 → en, junk → null), request language
 * precedence (body.lang → pi-locale cookie → accept-language → the zh historical default), identical key
 * sets across the two tables, no CJK left in the English table, and SKILL.en.md path derivation.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-helper/prompt-i18n.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const modPath = new URL("./prompt-i18n.ts", import.meta.url).pathname;
const { normalizeHelperLang, resolveHelperLang, promptStrings, enSkillPath } = await import(modPath);

const req = (headers = {}) => new Request("http://localhost/api/x", { headers });

test("normalizeHelperLang: zh* → zh，其它合法 tag → en，垃圾 → null", () => {
  assert.equal(normalizeHelperLang("zh-CN"), "zh");
  assert.equal(normalizeHelperLang("zh-TW"), "zh");
  assert.equal(normalizeHelperLang("zh"), "zh");
  assert.equal(normalizeHelperLang("ZH-cn"), "zh");
  assert.equal(normalizeHelperLang("en"), "en");
  assert.equal(normalizeHelperLang("en-US"), "en");
  assert.equal(normalizeHelperLang("ja"), "en");
  assert.equal(normalizeHelperLang("pt-BR"), "en");
  assert.equal(normalizeHelperLang(""), null);
  assert.equal(normalizeHelperLang(null), null);
  assert.equal(normalizeHelperLang("not a locale"), null);
});

test("resolveHelperLang 优先级：body.lang → pi-locale cookie → accept-language → zh", () => {
  assert.equal(resolveHelperLang(req({ cookie: "pi-locale=en; a=1" }), { lang: "zh-CN" }), "zh");
  assert.equal(resolveHelperLang(req({ cookie: "pi-locale=zh-CN" }), { lang: "en" }), "en");
  assert.equal(resolveHelperLang(req({ cookie: "pi-locale=en" })), "en");
  assert.equal(resolveHelperLang(req({ "accept-language": "en-US,en;q=0.9" })), "en");
  assert.equal(resolveHelperLang(req({ "accept-language": "zh-CN,zh;q=0.9" })), "zh");
  assert.equal(resolveHelperLang(req()), "zh", "无信号 → 保留历史默认（中文）");
  assert.equal(resolveHelperLang(req({ cookie: "other=x", "accept-language": "fr" })), "en");
});

test("中英文案表键集一致且都有值", () => {
  const zh = promptStrings("zh");
  const en = promptStrings("en");
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  // Empty by design: the base manual is already Chinese, so no note is needed.
  const optional = new Set(["helperManualZhNote"]);
  for (const key of Object.keys(zh)) {
    for (const [lang, table] of [["zh", zh], ["en", en]]) {
      const v = table[key];
      if (typeof v === "function") continue;
      assert.equal(typeof v, "string", key + " (" + lang + ") should be a string");
      if (optional.has(key) && lang === "zh") continue;
      assert.ok(v.length > 0, key + " (" + lang + ") should not be empty");
    }
  }
  assert.equal(zh.fieldSeparator, "、");
  assert.equal(en.fieldSeparator, ", ");
});

test("英文表无中文残留（防漏译）", () => {
  const en = promptStrings("en");
  const CJK = /[\u3400-\u9fff\uff00-\uffef]/;
  for (const [key, v] of Object.entries(en)) {
    const text = typeof v === "function" ? v("name, contextWindow") : v;
    assert.ok(!CJK.test(text), key + " still contains CJK text: " + text.slice(0, 80));
  }
});

test("中文表保留既有文案（回归保护）", () => {
  const zh = promptStrings("zh");
  assert.ok(zh.intro.startsWith("你是 pi-web 扩展的 AI 助手"));
  assert.ok(zh.fillGuide("a、b").includes("[回填工作流——把 AI 结果直接操作到扩展弹窗表单]"));
  assert.ok(zh.fillGuide("a、b").includes("本弹窗字段：a、b"));
  assert.ok(zh.fillGuide("").includes("无论工具是否成功"));
  assert.equal(zh.helperRead.startsWith("请先用 read 工具完整阅读该手册文件"), true);
});

test("英文 fillGuide 带字段提示且要求英文 note", () => {
  const en = promptStrings("en");
  const guide = en.fillGuide("name, contextWindow");
  assert.ok(guide.includes("[Fill-back workflow"));
  assert.ok(guide.includes("fields in this dialog: name, contextWindow"));
  assert.ok(guide.includes("`filled`"));
});

test("enSkillPath: SKILL.md → 同目录 SKILL.en.md", () => {
  assert.equal(enSkillPath("/x/skills/a/SKILL.md"), "/x/skills/a/SKILL.en.md");
  assert.equal(enSkillPath("/x/SKILL.md"), "/x/SKILL.en.md");
});