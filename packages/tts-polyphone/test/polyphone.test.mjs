// Engine + DEFAULT_RULES tests. Reading locks use pinyin-pro's public API (devDependency):
// every literal rule's stand-in must reproduce the source table's per-char reading exactly.
import assert from "node:assert/strict";
import test from "node:test";
import { applyRules, mergeRules, validateRules, applyPolyphone, DEFAULT_RULES } from "../index.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { pinyin } = require("pinyin-pro");

// normalize a pinyin reading array: tone-marked -> tone digits; drop neutral "5";
// strip tone from 一/不 (legal sandhi variants) so phrase segmentation cannot flake the lock. // cjk-ok
const TONE_DIGITS = { "ā": "a1", "á": "a2", "ǎ": "a3", "à": "a4", "ē": "e1", "é": "e2", "ě": "e3", "è": "e4", "ī": "i1", "í": "i2", "ǐ": "i3", "ì": "i4", "ō": "o1", "ó": "o2", "ǒ": "o3", "ò": "o4", "ū": "u1", "ú": "u2", "ǔ": "u3", "ù": "u4", "ǖ": "v1", "ǘ": "v2", "ǚ": "v3", "ǜ": "v4" };
function normSyl(s) {
  let out = "";
  for (const ch of String(s)) out += TONE_DIGITS[ch] ? TONE_DIGITS[ch] : ch;
  out = out.replace("ü", "v").toLowerCase().replace(/[05]$/, ""); // neutral tone: le5 / le0 -> le
  if (/^(yi|bu)[0-9]?$/.test(out)) out = out.replace(/[0-9]$/, "");
  return out;
}
function readings(text) {
  const arr = pinyin(text, { toneType: "num", type: "array", nonZh: "consecutive" });
  return arr.map(normSyl);
}

test("applyRules applies literal rules in order", () => {
  assert.equal(applyRules("中标的公告", [{ from: "中标", to: "众标" }]), "众标的公告");
  assert.equal(
    applyRules("地壳运动和湖泊水位", [
      { from: "地壳", to: "地峭" },
      { from: "湖泊", to: "湖坡" },
    ]),
    "地峭运动和湖坡水位",
  );
});

test("applyRules supports regex mode with back-references", () => {
  assert.equal(applyRules("第3行", [{ from: "(?<=第)([0-9]+)\\s*行", to: "$1航", regex: true }]), "第3航");
});

test("applyRules skips invalid rules instead of throwing", () => {
  assert.equal(applyRules("abc", [{ from: "a(", to: "x", regex: true }, { from: "", to: "y" }, { from: "a", to: "b" }]), "bbc");
});

test("mergeRules: later groups override by key, regex keyed by source", () => {
  const merged = mergeRules([{ from: "a", to: "1" }, { from: "x", to: "1", regex: true }], [{ from: "a", to: "2" }, { from: "y", to: "2", regex: true }]);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.find((r) => r.from === "a").to, "2");
  assert.deepEqual(merged.filter((r) => r.regex).map((r) => r.from), ["x", "y"]);
  assert.equal(mergeRules(undefined, null).length, 0);
});

test("validateRules: errors and warnings", () => {
  const ok = validateRules([{ from: "a", to: "b" }]);
  assert.deepEqual(ok, { errors: [], warnings: [] });
  const bad = validateRules([{ from: "", to: "x" }, { from: "a(", to: "b", regex: true }, "nope", { from: "a", to: 1 }]);
  assert.equal(bad.errors.length, 4);
  const warn = validateRules([{ from: "a", to: "a" }, { from: "b", to: "c，d" }]);
  assert.equal(warn.errors.length, 0);
  assert.equal(warn.warnings.length, 2);
});

test("applyPolyphone: defaults on by default, off with useDefaults:false", () => {
  assert.equal(applyPolyphone("一行代码"), "一航代码");
  assert.equal(applyPolyphone("一行代码", { useDefaults: false }), "一行代码");
  assert.equal(applyPolyphone("一行代码", { rules: [{ from: "代码", to: "文本" }] }).includes("一航文本"), true);
  // caller rules override same-key defaults
  assert.equal(applyPolyphone("重复", { rules: [{ from: "重复", to: "重复" }] }), "重复");
});

// ---- DEFAULT_RULES positives/negatives -------------------------------------

test("defaults: 行 hang2 context rules hit counts and line refs", () => {
  assert.equal(applyPolyphone("一行代码快速演示"), "一航代码快速演示");
  assert.equal(applyPolyphone("每行文本都检查"), "每航文本都检查");
  assert.equal(applyPolyphone("3行命令"), "3航命令");
  assert.equal(applyPolyphone("一行注释"), "一航注释");
  assert.equal(applyPolyphone("第3行，点击按钮"), "第3航，点击按钮");
  assert.equal(applyPolyphone("第一百行，重点看这里"), "第一百航，重点看这里");
  assert.equal(applyPolyphone("第十二行的函数"), "第十二航的函数");
  assert.equal(applyPolyphone("第12行的函数"), "第12航的函数");
  assert.equal(applyPolyphone("约3行，主要实现登录"), "约3航，主要实现登录");
  assert.equal(applyPolyphone("共十行。"), "共十航。");
  assert.equal(applyPolyphone("3 行 4 列的表格"), "3 航 4 列的表格");
  assert.equal(applyPolyphone("这是一个 5 行 3 列"), "这是一个 5 航 3 列");
});

test("defaults: wide digit range for 行 counts (1-10, 百千万亿, 0-9, fullwidth)", () => {
  assert.equal(applyPolyphone("一百行。"), "一百航。");
  assert.equal(applyPolyphone("三千行代码"), "三千航代码");
  assert.equal(applyPolyphone("两万行，"), "两万航，");
  assert.equal(applyPolyphone("一百二十三行。"), "一百二十三航。");
  assert.equal(applyPolyphone("0行"), "0航");
  assert.equal(applyPolyphone("１２行，"), "１２航，");
  assert.equal(applyPolyphone("亿行日志"), "亿航日志");
});

test("defaults: 一行人 group rule", () => {
  assert.equal(applyPolyphone("我们一行人出发"), "我们一形人出发");
  assert.equal(applyPolyphone("一行人马向山上走"), "一形人马向山上走");
});

test("defaults: literal word rules", () => {
  assert.equal(applyPolyphone("回到我的老本行"), "回到我的老本航");
  assert.equal(applyPolyphone("开了一家布行"), "开了一家布航");
  assert.equal(applyPolyphone("干一行爱一行"), "干一航爱一航");
  assert.equal(applyPolyphone("行了，就这样"), "形了，就这样");
  assert.equal(applyPolyphone("中标的公告"), "众标的公告");
  assert.equal(applyPolyphone("对称性很好"), "对衬性很好");
  assert.equal(applyPolyphone("刹车片磨损"), "杀车片磨损");
  assert.equal(applyPolyphone("曝光过度"), "爆光过度");
  assert.equal(applyPolyphone("抗住了高并发"), "扛住了高并发");
  assert.equal(applyPolyphone("地壳运动"), "地峭运动");
  assert.equal(applyPolyphone("湖泊水位"), "湖坡水位");
  assert.equal(applyPolyphone("弹力纤维"), "谈力纤维");
  assert.equal(applyPolyphone("重复三次"), "崇复三次");
  assert.equal(applyPolyphone("还口相骂"), "环口相骂");
  assert.equal(applyPolyphone("朝鲜民歌"), "朝显民歌");
});

test("defaults: 一行 default háng, people-words the only xíng exception", () => {
  assert.equal(applyPolyphone("一行输入，一行口播输出。"), "一航输入，一航口播输出。");
  assert.equal(applyPolyphone("一行白鹭上青天"), "一航白鹭上青天");
  assert.equal(applyPolyphone("一言一行都要规范"), "一言一行都要规范");
});

test("defaults: structural 行X words read háng", () => {
  assert.equal(applyPolyphone("行数统计"), "航数统计");
  assert.equal(applyPolyphone("行间距调大"), "航间距调大");
  assert.equal(applyPolyphone("行号显示"), "航号显示");
  assert.equal(applyPolyphone("行首对齐"), "航首对齐");
  assert.equal(applyPolyphone("行高设为"), "航高设为");
  assert.equal(applyPolyphone("执行计划"), "执行计划");
  assert.equal(applyPolyphone("银行"), "银行");
});

test("defaults: generic xíng/háng words are never rewritten (regression)", () => {
  const untouched = ["执行计划", "银行账单", "行李箱", "旅行安排", "行走江湖", "行为规范", "招标流程", "中文文本", "自行车", "拍卖行"];
  for (const t of untouched) assert.equal(applyPolyphone(t), t, t);
});

test("defaults: rules themselves validate cleanly", () => {
  const v = validateRules(DEFAULT_RULES);
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.warnings, []);
});

// ---- stand-in reading locks (source readings from data/ snapshots) ----------

const SOURCE_READINGS = [
  ["老本行", "老本航", ["lao3", "ben3", "hang2"]],
  ["布行", "布航", ["bu4", "hang2"]],
  ["干一行爱一行", "干一航爱一航", ["gan4", "yi4", "hang2", "ai4", "yi4", "hang2"]],
  ["行了", "形了", ["xing2", "le"]],
  ["还口", "环口", ["huan2", "kou3"]],
  ["重复", "崇复", ["chong2", "fu4"]],
  ["湖泊", "湖坡", ["hu2", "po1"]],
  ["地壳", "地峭", ["di4", "qiao4"]],
  ["曝光", "爆光", ["bao4", "guang1"]],
  ["对称", "对衬", ["dui4", "chen4"]],
  ["刹车", "杀车", ["sha1", "che1"]],
  ["朝鲜", "朝显", ["chao2", "xian3"]],
  ["中标", "众标", ["zhong4", "biao1"]],
  ["抗住", "扛住", ["kang2", "zhu4"]],
  ["弹力", "谈力", ["tan2", "li4"]],
];

test("every literal default rule: stand-in chars reproduce the source-table reading", () => {
  for (const [from, to, expected] of SOURCE_READINGS) {
    const fromChars = [...from];
    const toChars = [...to];
    const toReadings = readings(to);
    assert.equal(toChars.length, expected.length, `${from} -> ${to}: length`);
    // lock only the REPLACED positions (stand-in chars must sound exactly like the source
    // table expects); untouched chars stay engine-contextual (e.g. sandhi on 干一行爱一行's 干). // cjk-ok
    for (let i = 0; i < fromChars.length; i++) {
      if (fromChars[i] !== toChars[i]) {
        assert.equal(toReadings[i], normSyl(expected[i]), `${from} -> ${to} @${i} (${toChars[i]})`);
      }
    }
    // sanity: at least one char must actually differ (otherwise the rule is a no-op)
    assert.equal(fromChars.some((c, i) => c !== toChars[i]), true, `${from} -> ${to}: no-op`);
  }
});

test("contrast sanity: 抗住 is genuinely misread (kang4 vs kang2) by isolated default", () => {
  assert.deepEqual(readings("抗住"), ["kang4", "zhu4"]);
});

test("every DEFAULT_RULES literal from exists in rules", () => {
  for (const [from] of SOURCE_READINGS) {
    assert.equal(DEFAULT_RULES.some((r) => r.from === from), true, from);
  }
});
