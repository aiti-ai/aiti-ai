// Engine + DEFAULT_RULES tests. Reading locks use pinyin-pro's public API (devDependency):
// every literal rule's stand-in must reproduce the source table's per-char reading exactly.
import assert from "node:assert/strict";
import test from "node:test";
import { applyRules, mergeRules, validateRules, applyPolyphone, DEFAULT_RULES, EXPERIMENTAL_RULES } from "../index.mjs";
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

test("defaults: brand name aiti reads 啊替 without touching English words", () => {
  assert.equal(applyPolyphone("aiti 是品牌名"), "啊替 是品牌名");
  assert.equal(applyPolyphone("aiti-ai 与 aiti.pw"), "啊替-ai 与 啊替.pw");
  assert.equal(applyPolyphone("waiting for aiti"), "waiting for 啊替");
  assert.equal(applyPolyphone("AITI"), "啊替");
});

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
  // 行了 narrowed to standalone-after-punctuation; 懂行(háng)了 now correctly -> 懂航了 // cjk-ok
  assert.equal(applyPolyphone("他很懂行了"), "他很懂航了");
  assert.equal(applyPolyphone("修好了几行了。"), "修好了几行了。");
  assert.equal(applyPolyphone("中标的公告"), "众标的公告");
  assert.equal(applyPolyphone("顶住压力抗住考验"), "顶住压力扛住考验");
  assert.equal(applyPolyphone("对称性很好"), "对衬性很好");
  assert.equal(applyPolyphone("刹车片磨损"), "杀车片磨损");
  assert.equal(applyPolyphone("曝光过度"), "爆光过度");
  assert.equal(applyPolyphone("地壳运动"), "地峭运动");
  assert.equal(applyPolyphone("湖泊水位"), "湖坡水位");
  assert.equal(applyPolyphone("弹力纤维"), "谈力纤维");
  assert.equal(applyPolyphone("重复三次"), "崇复三次");
  assert.equal(applyPolyphone("还口相骂"), "环口相骂");
  assert.equal(applyPolyphone("朝鲜民歌"), "朝显民歌");
});

test("defaults: háng-compound words (2026-12 voice-matrix batch)", () => {
  const cases = [
    ["状态行显示分支", "状态航显示分支"],
    ["命令行工具", "命令航工具"],
    ["记得自动换行", "记得自动换航"],
    ["高亮当前行", "高亮当前航"],
    ["光标移到末行", "光标移到末航"],
    ["标题行加粗", "标题航加粗"],
    ["表头行是列名", "表头航是列名"],
    ["提示行显示快捷键", "提示航显示快捷键"],
    ["删除整行", "删除整航"],
    ["标题占双行显示", "标题占双航显示"],
    ["行内代码用反引号", "航内代码用反引号"],
    ["银行分行", "银行分航"],
    ["该行被标红", "该航被标红"],
    ["支持多行输入", "支持多航输入"],
    ["前几行是导入语句", "前几航是导入语句"],
    ["头几行是配置", "头几航是配置"],
    ["行列式", "航列式"],
    ["行向量", "航向量"],
    ["股市行情", "股市航情"],
    ["他很懂行", "他很懂航"],
    ["改行做开发", "改航做开发"],
    ["转行到前端", "转航到前端"],
    ["行家一出手", "航家一出手"],
    ["这个行当", "这个航当"],
    ["做生意守行规", "做生意守航规"],
    // batch 2
    ["银行行长来视察", "银行航长来视察"],
    ["粮食行市看涨", "粮食航市看涨"],
    ["他是行伍出身", "他是航伍出身"],
    ["两行清泪流下", "两航清泪流下"],
    ["长句手动断行", "长句手动断航"],
    ["一家老字号商行", "一家老字号商航"],
    ["拍卖行里人头攒动", "拍卖航里人头攒动"],
    ["街角有家五金行", "街角有家五金航"],
    ["行行出状元", "航航出状元"],
    ["三百六十行，行行出状元。", "三百六十航，航航出状元。"],
    ["选中行会变色", "选中航会变色"],
    ["点击折叠行", "点击折叠航"],
    ["高亮行表示焦点", "高亮航表示焦点"],
    ["底部的汇总行", "底部的汇总航"],
    ["合计行用粗体", "合计航用粗体"],
    ["明细行展开", "明细航展开"],
    ["每条记录行", "每条记录航"],
    ["数据行可编辑", "数据航可编辑"],
    ["表格行可折叠", "表格航可折叠"],
    ["上面几行是配置", "上面几航是配置"],
    ["下面几行是日志", "下面几航是日志"],
    ["下几行是输出", "下几航是输出"],
    ["隔行如隔山", "隔航如隔山"],
    ["隔行扫描", "隔航扫描"],
    ["字里行间透着自信", "字里航间透着自信"],
    ["他写了三行诗", "他写了三航诗"],
    ["一首五行诗", "一首五航诗"],
    // regex: 单行 minus street/book senses // cjk-ok
    ["单行模式", "单航模式"],
    ["单行注释用井号", "单航注释用井号"],
    // regex: 这/那/哪 anchored by line-like nouns only // cjk-ok
    ["这行代码删掉吧", "这航代码删掉吧"],
    ["那行日志被截断", "那航日志被截断"],
    ["哪行配置错了", "哪航配置错了"],
    ["改完3行数据", "改完3航数据"],
    ["错误信息占了几行。", "错误信息占了几航。"],
  ];
  for (const [from, to] of cases) assert.equal(applyPolyphone(from), to, from);
});

test("defaults: xíng senses of the new háng words stay untouched (regression)", () => {
  const untouched = [
    "单行道不许掉头", "这条单行线", "诗集出了单行本",
    "这行不通，换个思路", "这行不行吗", "这行有用吗",
    "下行带宽受限", "上行列车准点", "五行学说", "通行证",
    "帮我记录行程", "出差汇总行程", "车行缓慢"
  ];
  for (const t of untouched) assert.equal(applyPolyphone(t), t, t);
  // "就这行了吗" no longer matches the (now narrowed) standalone 行了 rule — stays untouched // cjk-ok
  assert.equal(applyPolyphone("就这行了吗"), "就这行了吗");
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
  // 拍卖行 was here as a negative until the 2026-12-06 matrix proved engines misread it; // cjk-ok
  // it is now an explicit literal rule
  const untouched = ["执行计划", "银行账单", "行李箱", "旅行安排", "行走江湖", "行为规范", "招标流程", "中文文本", "自行车"];
  for (const t of untouched) assert.equal(applyPolyphone(t), t, t);
});

test("defaults: rules themselves validate cleanly", () => {
  const v = validateRules(DEFAULT_RULES);
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.warnings, []);
});

// ---- stand-in reading locks -------------------------------------------------
//
// Independent source of truth: every literal rule declares the intended reading of the replaced
// position(s) in the leading token(s) of its `note` (e.g. "kuang4 — stand-in ..."). The lock
// asserts pinyin-pro's reading of the STAND-IN matches that declaration, so a bad stand-in or a
// typo in the note fails the build. The reading of the ORIGINAL word is never asked of pinyin-pro
// (it gets 圈养/粘贴/踏实/和面/磅礴/便秘/半身不遂/中签/乳臭 wrong — that is why these rules exist). // cjk-ok

/** leading reading tokens of a note: "e1 pang2 — ..." -> ["e1", "pang2"] */
function declaredReadings(note) {
  const m = String(note || "").match(/^[a-z]+[1-5]?(\s+[a-z]+[1-5]?)*/);
  return m ? m[0].trim().split(/\s+/) : [];
}

test("every literal default rule: stand-in reproduces the reading declared in its note", () => {
  let checked = 0;
  for (const rule of DEFAULT_RULES) {
    if (rule.regex) continue;
    const fromChars = [...rule.from];
    const toChars = [...rule.to];
    assert.equal(fromChars.length, toChars.length, `${rule.from} -> ${rule.to}: length changed`);
    const replaced = fromChars.map((c, i) => (c !== toChars[i] ? i : -1)).filter((i) => i >= 0);
    assert.ok(replaced.length > 0, `${rule.from} -> ${rule.to}: no-op rule`);
    const declared = declaredReadings(rule.note);
    assert.ok(declared.length > 0, `${rule.from} -> ${rule.to}: note must start with the target reading`);
    // one declared reading covers every replaced position (e.g. 干一行爱一行 -> 行,行 both hang2); // cjk-ok
    // several declared readings map to replaced positions in order
    const expected = declared.length === replaced.length ? declared : replaced.map(() => declared[0]);
    const got = readings(rule.to);
    replaced.forEach((pos, k) => {
      // normSyl() on the declaration too: 一/不 legal sandhi loses its tone by convention // cjk-ok
      assert.equal(got[pos], normSyl(expected[k]), `${rule.from} -> ${rule.to} @${pos} (${toChars[pos]})`);
      checked++;
    });
  }
  assert.ok(checked >= 145, `expected a broad lock table, checked only ${checked}`);
});

test("contrast sanity: pinyin-pro misreads the words the 2026-12 batch repairs", () => {
  // the dictionary is why these rules exist: it resolves the polyphone to the wrong reading
  assert.deepEqual(readings("圈养"), ["quan1", "yang3"]); // rule wants juan4
  assert.deepEqual(readings("粘贴"), ["nian2", "tie1"]); // rule wants zhan1
  assert.deepEqual(readings("踏实"), ["ta4", "shi2"]); // rule wants ta1
  assert.deepEqual(readings("便秘"), ["bian4", "mi4"]); // rule wants bi4
});

test("experimental rules stay out of the default table", () => {
  for (const rule of EXPERIMENTAL_RULES) {
    assert.equal(DEFAULT_RULES.some((r) => r.from === rule.from), false, `${rule.from} leaked into DEFAULT_RULES`);
  }
  // rare-character stand-ins are opt-in: the default pipeline must not touch these words
  for (const w of ["关卡", "蛮横", "卡壳"]) assert.equal(applyPolyphone(w), w, w);
  // ...but they work when explicitly enabled
  assert.equal(applyPolyphone("关卡", { rules: EXPERIMENTAL_RULES }), "关拤");
});

// ---- regression: words that must never be rewritten ------------------------

test("defaults: zhòng / zài / chǎng / lù words are untouched (regression)", () => {
  const untouched = [
    "重要通知", "重量单位", "严重问题", "尊重他人", "重点突出",
    "下载文件", "载重汽车", "载体设计",
    "市场分析", "广场舞", "场景切换", "一场对话",
    "露水", "露天", "露营", "暴露问题",
    "知道行踪",
    " antibacterial",
  ];
  for (const t of untouched) assert.equal(applyPolyphone(t), t, t);
});

test("defaults: new context rules fire on the intended words", () => {
  const cases = [
    ["请重启服务", "请崇启服务"],
    ["重新部署", "崇新部署"],
    ["重置密码", "崇置密码"],
    ["重构代码", "崇构代码"],
    ["转载请注明", "转宰请注明"],
    ["连载小说", "连宰小说"],
    ["露出马脚", "漏出马脚"],
    ["露面", "漏面"],
    ["一场大雨", "一常大雨"],
    ["一幢楼", "一撞楼"],
  ];
  for (const [from, to] of cases) assert.equal(applyPolyphone(from), to, from);
});
