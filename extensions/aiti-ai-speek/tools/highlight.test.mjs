/**
 * aiti-ai-speek · highlight 定位逻辑单测（node --test）
 * 覆盖：断句偏移 / 行匹配打分（宽松空白、正则特殊字符安全、编号同口径、概要段不误匹配、阈值）/
 *       碎矩形合并。findSegmentRects/ drawLayer / locateInMessages 依赖 DOM（jsdom），只测纯函数。
 * 注：本文件 02585c8c 初版 import 了不存在的 findMatchIndexes/locateInText（出生即挂）；
 *     2026-09-06 重写对准真实导出，打分核心已从 locateInMessages 抽出为 scoreRowMatch 纯函数。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { splitSentencesWithOffset, mergeRowRects, normKey, scoreRowMatch, pickStartSegIndex, noteUserScroll, isScrollPaused, smartScrollToRow, isUserDrifted, SCROLL_PAUSE_MS } from "../client/src/highlight.js";

test("splitSentencesWithOffset: 带偏移断句", () => {
  const full = "先给结论。这是说明；还有吗？尾巴";
  const s = splitSentencesWithOffset(full);
  assert.deepEqual(s.map((x) => x.s), ["先给结论。", "这是说明；", "还有吗？", "尾巴"]);
  assert.equal(s[0].start, 0);
  assert.equal(s[0].end, 5);
  assert.equal(s[1].start, 5);
});

test("splitSentencesWithOffset: 换行即断句点，断句内 \n 折算空格", () => {
  const s = splitSentencesWithOffset("总结一下，\n\n就是改用缓存。");
  assert.deepEqual(s.map((x) => x.s), ["总结一下，", "就是改用缓存。"]);
  assert.equal(s[1].start, 7); // 连续换行后第二句起点落在「就」
});

test("normKey: 去全部空白（朗读句带空格 vs DOM 换行 → 同口径）", () => {
  assert.equal(normKey("总结一下， 就是改用缓存。"), normKey("总结一下，\n\n就是改用缓存。"));
  assert.equal(normKey("a b\tc"), "abc");
});

test("scoreRowMatch: 朗读句与 DOM 行精确同文（含空白差异）= 1", () => {
  assert.equal(scoreRowMatch("总结一下， 就是改用缓存。", "总结一下，\n\n就是改用缓存。"), 1);
});

test("scoreRowMatch: 行包含朗读句（朗读句是行片段）= 0.9", () => {
  assert.equal(scoreRowMatch("(a, b)", "函数 (a, b) 返回 a + b * c。"), 0.9);
  assert.equal(scoreRowMatch("a + b * c。", "函数 (a, b) 返回 a + b * c。"), 0.9);
});

test("scoreRowMatch: 正则特殊字符安全（括号/星号不炸）", () => {
  assert.ok(scoreRowMatch("(a, b)", "函数 (a, b)") > 0);
  assert.ok(scoreRowMatch("a + b * c。", "a + b * c。") === 1);
});

test("scoreRowMatch: 行首编号两侧同剥（markdown \"2.\" vs 朗读「二，」同口径）", () => {
  // 朗读侧读编号「二，」，DOM 行无 marker → 剥编号后精确命中
  assert.equal(scoreRowMatch("二，增加 overflowUp 检查", "2. 增加 overflowUp 检查"), 1);
  assert.equal(scoreRowMatch("一、修正 mh 估值", "修正 mh 估值"), 1);
});

test("scoreRowMatch: 概要段不误匹配（表格概要 vs 代码行，LCS 比例低于阈值）", () => {
  const s = scoreRowMatch("这是一张 3 行 2 列的表格", "接下来是一段js代码，约2 行");
  assert.ok(s < 0.6, "LCS 比例应 <0.6（实际 " + s + "）");
});

test("scoreRowMatch: 中文标点变体（。vs .）不硬命中满分", () => {
  const s = scoreRowMatch("v1。2", "版本 v1.2.3 可用。");
  assert.ok(s < 1, "标点不同不应精确命中（实际 " + s + "）");
  assert.notEqual(s, 0.9, "非包含关系不应拿包含分");
});

test("scoreRowMatch: 空输入返回 0", () => {
  assert.equal(scoreRowMatch("", "任意"), 0);
  assert.equal(scoreRowMatch("任意", ""), 0);
});

test("mergeRowRects: 同行的 行内代码+文本 碎矩形合并成整行", () => {
  const codeRect = { left: 600, top: 390, width: 70, height: 17 };
  const textRect = { left: 674, top: 390, width: 120, height: 17 };
  const merged = mergeRowRects([codeRect, textRect]);
  // 同行 → 应合并为一个覆盖完整行的矩形
  assert.equal(merged.length, 1);
  assert.ok(merged[0].width >= 70 + 120 - 4, "宽度覆盖 code+文本（含间隙）");
  assert.equal(merged[0].top, 390);
});

test("mergeRowRects: 不同行的 rect 不合并", () => {
  const a = { left: 600, top: 390, width: 100, height: 17 };
  const b = { left: 600, top: 450, width: 100, height: 17 };
  assert.equal(mergeRowRects([a, b]).length, 2);
});

test("pickStartSegIndex: 精确命中（match 优先于 text）", () => {
  const segs = [
    { text: "第一段朗读", match: "第一段原文" },
    { text: "第二段朗读文本", match: "第二段 DOM 原文，包含缓存策略的说明" },
  ];
  // selection/visible-row text comes from the DOM → should hit the second seg (match is DOM-side)
  assert.equal(pickStartSegIndex(segs, "第二段 DOM 原文，包含缓存策略的说明"), 1);
});

test("pickStartSegIndex: 行片段命中（选区是行中段）", () => {
  const segs = [
    { text: "朗读 A", match: "我们决定改用缓存策略来加速查询。" },
    { text: "朗读 B", match: "第二行内容。" },
  ];
  // selection is a mid-row fragment → containment (0.9 ≥ 0.6) hits seg 0
  assert.equal(pickStartSegIndex(segs, "缓存策略来加速"), 0);
});

test("pickStartSegIndex: miss 返回 -1（不硬拉起点）", () => {
  const segs = [{ text: " completely unrelated body sentence", match: "完全无关的句子" }];
  assert.equal(pickStartSegIndex(segs, "代码块概要段：接下来是一段 js 代码，约 42 行"), -1);
  assert.equal(pickStartSegIndex([], "任意"), -1);
  assert.equal(pickStartSegIndex(segs, ""), -1);
});

test("pickStartSegIndex: 概要化口播容忍（表格行 vs 结论口播，标点/前缀差异不丢锚点）", () => {
  const segs = [
    { text: "开头句。", match: "开头句" },
    { text: "这是一张5行2列的表格；", match: "这是一张5行2列的表格；" },
    { text: "结论：aiti-agent-manager缺少浏览器端文件、dist/缺失（构建没跑到或失败；", match: "结论：aiti-agent-manager缺少浏览器端文件、dist/缺失（构建没跑到或失败；" },
    { text: "源仓里dist是齐全的，构建脚本只是复制）；", match: "源仓里dist是齐全的，构建脚本只是复制）；" },
  ];
  // DOM visible block = raw table-row text (no "结论：" prefix, no 、) → should hit verbalized seg 2 cjk-ok
  const domRow = "aiti-agent-manager 缺少浏览器端文件dist/ 缺失（构建没跑到或失败；源仓里 dist 是齐全的，构建脚本只是复制）";
  assert.equal(pickStartSegIndex(segs, domRow), 2);
});

test("isScrollPaused: 滚动后窗内让位、窗外恢复跟随", () => {
  const realNow = Date.now;
  try {
    Date.now = () => 1_000_000;
    noteUserScroll(); // lastUserScrollAt = 1_000_000
    assert.ok(isScrollPaused(1_000_000 + 100), "窗内（刚滚过）应判定暂停跟随");
    assert.equal(isScrollPaused(1_000_000 + SCROLL_PAUSE_MS + 1), false, "窗外应恢复跟随（不再永久禁用）");
    assert.equal(isScrollPaused(999_000), false, "负偏移（时钟回拨）按未暂停处理");
  } finally {
    Date.now = realNow;
  }
});

test("smartScrollToRow: 用户滚过 → 8s 窗内不抢屏，窗外恢复拉回（含 DOM mock）", () => {
  const realWindow = globalThis.window, realDoc = globalThis.document;
  const calls = [];
  const fakeWindow = {
    innerHeight: 800, scrollY: 5000,
    scrollTo: (_x, y) => calls.push(y),
    getComputedStyle: () => ({ overflowY: "visible" }),
    addEventListener: () => {}, removeEventListener: () => {},
  };
  globalThis.window = fakeWindow;
  globalThis.document = { activeElement: null };
  const rowEl = { getBoundingClientRect: () => ({ left: 0, top: 2000, bottom: 2100, width: 500, height: 100 }), parentElement: null };
  const realNow = Date.now;
  try {
    Date.now = () => 1_000_000;
    noteUserScroll();
    calls.length = 0;
    assert.equal(smartScrollToRow(rowEl, "smart"), false, "窗内（用户刚滚过）不应滚动");
    assert.equal(calls.length, 0);
    Date.now = () => 1_000_000 + SCROLL_PAUSE_MS + 100;
    calls.length = 0;
    assert.equal(smartScrollToRow(rowEl, "smart"), true, "窗外应恢复自动拉回");
    assert.equal(calls.length, 1, "应触发一次 scrollTo");
    calls.length = 0;
    assert.equal(smartScrollToRow(rowEl, "off"), false, "off 模式永不滚动");
    assert.equal(calls.length, 0);
    calls.length = 0;
    assert.equal(smartScrollToRow(rowEl, "always"), true, "always 模式无视暂停窗立即跟随");
    assert.equal(calls.length, 1);
  } finally {
    Date.now = realNow;
    globalThis.window = realWindow;
    globalThis.document = realDoc;
  }
});

test("isUserDrifted: 窗口语义（窗内+行离开视口=漂移，窗外=跟随已恢复）", () => {
  const realWindow = globalThis.window, realDoc = globalThis.document;
  globalThis.window = { innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { activeElement: null };
  const farRow = { getBoundingClientRect: () => ({ left: 0, top: -2000, bottom: -1900, width: 500, height: 100 }), parentElement: null };
  const nearRow = { getBoundingClientRect: () => ({ left: 0, top: 100, bottom: 200, width: 500, height: 100 }), parentElement: null };
  const realNow = Date.now;
  try {
    Date.now = () => 1_000_000;
    noteUserScroll();
    assert.equal(isUserDrifted(farRow), true, "窗内 + 行离开视口 = 漂移");
    assert.equal(isUserDrifted(null), true, "行不在 DOM + 窗内 = 漂移");
    assert.equal(isUserDrifted(nearRow), false, "行可见 = 不漂移");
    Date.now = () => 1_000_000 + SCROLL_PAUSE_MS + 100;
    assert.equal(isUserDrifted(farRow), false, "窗外 = 跟随已恢复，不再显示 a/b");
  } finally {
    Date.now = realNow;
    globalThis.window = realWindow;
    globalThis.document = realDoc;
  }
});
