/**
 * toSpeechText —— 朗读内容预处理（aiti-ai-speek 的灵魂，PLAN §6）
 *
 * 把 agent 的 markdown 回复转成「好读的」朗读段序列。每段带类型：
 *   summary  总结/结论/要点（必读）
 *   question 提问（必读）
 *   heading  标题（导航）
 *   note     代码块/表格 → 口语化概要（不逐行读）
 *   body     其余正文
 *
 * 三层策略（PLAN §6）：总结信息必读 / 问题信息必读 / 其余概要化。
 * 纯函数无副作用，可在 node 下直接跑单测（tools/toSpeechText.test.mjs）。
 */

export const SEG = { SUMMARY: "summary", QUESTION: "question", HEADING: "heading", NOTE: "note", BODY: "body" };

import { applyPolyphone } from "@aiti-ai/tts-polyphone";

const SUMMARY_KEYWORDS = ["总结", "结论", "要点", "综上", "小结", "回顾", "总之", "关键", "核心", "一句话", "简单说", "概括", "最后"];
const QUESTION_KEYWORDS = ["您觉得", "你怎么看", "请告诉", "请问", "能否", "是否", "可不可以", "需要我", "要我", "帮我", "请回答", "你说呢", "你觉得呢", "你觉得", "可以吗", "行吗"];

/** 数字 → 中文序数（列表口播用） */
const CN_NUM = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

/** 清理 markdown 语法（保留符号原样，供 DOM 匹配；不做公式口播） */
export function leanText(text) {
  return String(text || "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")           // 链接 → 只读文字
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")          // 图片 → alt
    .replace(/`([^`]+)`/g, "$1")                       // 行内代码 → 文字
    .replace(/^>\s+/gm, "")
    .replace(/^[-*_]{3,}\s*$/gm, "")
    .replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
    .replace(/…/g, "…")
    .replace(/([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])[ \t\u00a0\u3000]+/g, "$1")
    .replace(/[ \t\u00a0\u3000]+([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Spoken-form conversion (math symbols verbalized; the DOM keeps raw symbols) + polyphone
 *  disambiguation via @aiti-ai/tts-polyphone defaults. disambiguate=false (settings pronounce
 *  off) skips the rewrite and keeps symbol verbalization only. rules: extra user mappings from
 *  the shared config file, applied after the built-in defaults. */
export function verbalize(text, disambiguate = true, rules = []) {
  const symbols = String(text || "")
    .replace(/√/g, "根号").replace(/≥/g, "大于等于").replace(/≤/g, "小于等于")
    .replace(/≠/g, "不等于").replace(/≈/g, "约等于").replace(/×/g, "乘").replace(/÷/g, "除以");
  return applyPolyphone(symbols, { useDefaults: disambiguate !== false, rules });
}

/** 可朗读判定：去符号后必须有中英文/数字——纯符号文本（如 ")、"---"、"***"、"```"）
 *  edge-tts 无法合成会失败（NoAudioReceived/超时），也必须过滤掉（不可读不朗读、不请求 TTS）。 */
export function speakable(t) {
  return /[\u4e00-\u9fffA-Za-z0-9]/.test(String(t || ""));
}

/** markdown -> spoken plain text = leanText + symbol verbalization (+ polyphone rewrite) */
export function cleanMarkdown(text, disambiguate = true, rules = []) {
  return verbalize(leanText(text), disambiguate, rules);
}

/** 按中文句末标点 + 换行拆句（保留标点） */
export function splitSentences(text) {
  const out = [];
  let cur = "";
  for (const ch of String(text || "")) {
    cur += ch;
    if (/[。！？!?…；;]/.test(ch) || ch === "\n") {
      const t = cur.replace(/\n+/g, " ").trim();
      if (t) out.push(t);
      cur = "";
    }
  }
  const tail = cur.replace(/\n+/g, " ").trim();
  if (tail) out.push(tail);
  return out;
}

/** 单句分类：question / summary / body / note */
export function classifySentence(s) {
  const t = String(s || "").trim();
  if (!t) return SEG.BODY;
  if (QUESTION_KEYWORDS.some((k) => t.includes(k)) || /[？?]$/.test(t)) return SEG.QUESTION;
  if (SUMMARY_KEYWORDS.some((k) => t.includes(k))) return SEG.SUMMARY;
  return SEG.BODY;
}

/** table -> spoken summary (disambiguate flows into verbalize: the "N hang2" summary must read háng) */
function tableNote(blockLines, disambiguate = true, rules = []) {
  const rows = [];
  for (const raw of blockLines) {
    let line = raw.trim();
    if (line.startsWith("|")) line = line.slice(1);
    if (line.endsWith("|")) line = line.slice(0, -1);
    const cells = line.split("|").map((c) => cleanMarkdown(c, disambiguate, rules).trim());
    // 分隔行 |---|---| 跳过
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
    rows.push(cells);
  }
  if (!rows.length) return "（空表格）";
  const n = rows.length, m = Math.max(...rows.map((r) => r.length));
  const header = rows[0] || [];
  const body = rows.slice(1);
  const first = body[0] || [];
  const last = body[body.length - 1] || [];
  const parts = [`这是一张 ${n} 行 ${m} 列的表格`];
  if (header.length) parts.push(`表头：${header.filter(Boolean).join("、")}`);
  if (first.length) parts.push(`例如：${first.filter(Boolean).slice(0, 4).join("、")}`);
  if (last.length) parts.push(`结论：${last.filter(Boolean).slice(0, 4).join("、")}`);
  parts.push("细节请看屏幕");
  return verbalize(parts.join("；") + "。", disambiguate, rules);
}

/** code block -> spoken summary (never read line-by-line; the summary goes through
 *  verbalize so the "N-line" summary reads háng, plus symbol verbalization) */
function codeNote(lang, codeLines, disambiguate = true, rules = []) {
  const langName = (lang || "代码").trim() || "代码";
  // 从首行注释/函数名提取「做什么」
  let hint = "";
  for (const l of codeLines) {
    const t = l.trim();
    if (!t) continue;
    const comment = /^(?:\/\/|#|--|\/\*|\*)\s*(.+)$/.exec(t);
    if (comment) { hint = comment[1].slice(0, 24); break; }
    const fn = /(?:function|def|const|let|var|export)\s+([A-Za-z0-9_$]+)\s*(?:\(|\s*=)/.exec(t);
    if (fn) { hint = "函数 " + fn[1]; break; }
    if (!hint) hint = t.slice(0, 16);
  }
  const lineDesc = codeLines.length > 1 ? `${codeLines.length} 行` : "1 行";
  return verbalize(`接下来是一段${langName}代码，约${lineDesc}${hint ? `，主要实现${hint}` : ""}；细节请看屏幕。`, disambiguate, rules);
}

/** List → independent spoken segments per item (ordered items read with ordinals "first…"; unordered
 *  read content; match = the item's raw text for highlighting)
 *  itemLines = source line per item (with trackLines, each seg gets line attached, for file-read follow) */
function listSegments(items, ordered, startNum, itemLines, track, disambiguate = true, rules = []) {
  const segs = [];
  let n = startNum || 1;
  for (let idx = 0; idx < items.length; idx++) {
    const raw = items[idx];
    const content = leanText(raw).trim();
    if (!content) { n++; continue; }
    const spoken = verbalize(content, disambiguate, rules);
    // 有序：读编号（第一/二/三…，超过十用「第N项」）；无序：直接读内容
    let text;
    if (ordered) {
      text = n <= 10 && CN_NUM[n - 1] ? `${CN_NUM[n - 1]}，${spoken}` : `第${n}项，${spoken}`;
    } else {
      text = spoken;
    }
    const seg = { kind: SEG.BODY, text, match: content };
    if (track && itemLines && itemLines[idx]) seg.line = itemLines[idx];
    segs.push(seg);
    n++;
  }
  return segs;
}

/**
 * 主入口：markdown → 朗读段序列（带类型，供「全文概要化」与「仅要点」两模式消费）
 * @param {string} md agent 回复的 markdown
 * @param {{trackLines?: boolean, disambiguate?: boolean}} [opts] with trackLines=true each seg gets line attached (1-based
 *   start line within the input text; exact for headings/code blocks/tables/list items, approximate
 *   for paragraph sentences which fall to the paragraph start line) —
 *   used by file-read follow; omitted by default, zero impact (AI-message path unchanged).
 * @returns {Array<{kind: string, text: string, line?: number}>}
 */
export function toSpeechSegments(md, opts) {
  const track = !!(opts && opts.trackLines);
  const dis = !(opts && opts.disambiguate === false);
  const rules = (opts && Array.isArray(opts.rules)) ? opts.rules : [];
  const lines = String(md || "").split(/\r?\n/);
  const segs = [];
  let i = 0;
  let headingCount = 0;
  while (i < lines.length) {
    const line = lines[i];
    // 代码围栏
    if (/^\s*```/.test(line)) {
      const lang = line.replace(/^\s*```\s*/, "").trim();
      const fenceLine = i + 1;
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { codeLines.push(lines[i]); i++; }
      i++; // 跳过收尾 ```
      const note = codeNote(lang, codeLines, dis, rules);
      if (note) {
        const seg = { kind: SEG.NOTE, text: note };
        if (track) seg.line = fenceLine;
        segs.push(seg);
      }
      continue;
    }
    // 标题
    const hm = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) {
      headingCount++;
      const title = leanText(hm[2]).trim();
      if (title) {
        const isSum = SUMMARY_KEYWORDS.some((k) => title.includes(k));
        // text=朗读（带序号前缀 + 口播）；match=DOM 原文（不加前缀、不口播）用于高亮定位
        const seg = { kind: isSum ? SEG.SUMMARY : SEG.HEADING, text: `第${headingCount}部分：${verbalize(title, dis, rules)}`, match: title };
        if (track) seg.line = i + 1;
        segs.push(seg);
      }
      i++;
      continue;
    }
    // 表格块
    if (line.trim().startsWith("|")) {
      const tblLine = i + 1;
      const block = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) { block.push(lines[i].trim()); i++; }
      const seg = { kind: SEG.NOTE, text: tableNote(block, dis, rules) };
      if (track) seg.line = tblLine;
      segs.push(seg);
      continue;
    }
    // 列表（有序 = 数字开头，读编号；无序 = - * + 开头）
    const LIST_RE = /^\s*(?:(-|\*|\+)\s+|(\d+)[.、)]\s*)/;
    const ITEM_STRIP_RE = /^\s*(?:(-|\*|\+)\s+|(\d+)[.、)]\s*)/;
    if (LIST_RE.test(line)) {
      const ordered = /^\s*\d+[.、)]\s*\S/.test(line);
      const items = [];
      const itemLines = [];
      let startNum = 1, first = true;
      while (i < lines.length && LIST_RE.test(lines[i])) {
        const m = ITEM_STRIP_RE.exec(lines[i]);
        if (first && ordered && m && m[2]) startNum = parseInt(m[2], 10) || 1;
        first = false;
        items.push(lines[i].replace(ITEM_STRIP_RE, ""));
        itemLines.push(i + 1);
        i++;
      }
      const segs2 = listSegments(items, ordered, startNum, itemLines, track, dis, rules);
      for (const s of segs2) { if (s.text) segs.push(s); }
      continue;
    }
    // 分隔线
    if (/^\s*[-*_]{3,}\s*$/.test(line)) { i++; continue; }
    // 空行
    if (!line.trim()) { i++; continue; }
    // paragraph: collect until a blank/special line (paragraph sentences follow to the paragraph start line, approximate)
    const paraStart = i + 1;
    const para = [];
    while (
      i < lines.length && lines[i].trim() && !/^\s*```/.test(lines[i])
      && !/^\s*#{1,6}\s/.test(lines[i]) && !lines[i].trim().startsWith("|")
      && !/^\s*(?:[-*+]\s+|\d+[.、)]\s+)/.test(lines[i]) && !/^\s*[-*_]{3,}\s*$/.test(lines[i])
    ) { para.push(lines[i]); i++; }
    const text = leanText(para.join("\n"));
    if (text) {
      for (const s of splitSentences(text)) {
        // 纯符号句（如 ")、"""、"---" 残留）不可读：不产出 seg（edge-tts 会合成失败）
        if (!speakable(s)) continue;
        // match=lean 原文（DOM 渲染后与此一致）；text=口播化
        const seg = { kind: classifySentence(s), text: verbalize(s, dis, rules), match: s };
        if (track) seg.line = paraStart;
        segs.push(seg);
      }
    }
  }
  return segs;
}

// ── File-read chunking (aiti-editor 🔊 read entry; docs/aiti-ai-speek-file-read-plan.md §3.1) ──
/** Oversize fallback for md h1 chunking: force-split when a block exceeds this many consecutive lines (prevents one giant chapter block getting too deep) */
const CHUNK_MD_MAX_LINES = 400;
/** Lines per block for non-md text */
const CHUNK_TEXT_LINES = 60;

/**
 * File text → speech block sequence (with source line numbers; pure function).
 *   md/markdown: chunk at `^# ` h1 boundaries; force-split blocks exceeding CHUNK_MD_MAX_LINES
 *     (md without an h1 naturally takes the force-split path, CHUNK_MD_MAX_LINES per block);
 *   other text (txt/log/code etc.): CHUNK_TEXT_LINES lines per block.
 * Returns [{ id: "fc-N", text, startLine }] (startLine = the block's first line, 1-based); null for empty text.
 */
export function chunkFileForSpeech(text, name) {
  const raw = String(text || "");
  if (!raw.trim()) return null;
  const lines = raw.split(/\r?\n/);
  const ext = ((String(name || "").match(/\.([^.]+)$/) || [])[1] || "").toLowerCase();
  const isMd = ext === "md" || ext === "markdown";
  const spans = []; // { start(0-based), end(exclusive) }
  if (isMd) {
    let start = 0;
    for (let li = 0; li < lines.length; li++) {
      // new h1 (not the first line) → boundary; over-limit inside a block → force-split
      if (li > start && (/^#\s+/.test(lines[li]) || li - start >= CHUNK_MD_MAX_LINES)) {
        spans.push({ start, end: li });
        start = li;
      }
    }
    if (start < lines.length) spans.push({ start, end: lines.length });
  } else {
    for (let li = 0; li < lines.length; li += CHUNK_TEXT_LINES) {
      spans.push({ start: li, end: Math.min(li + CHUNK_TEXT_LINES, lines.length) });
    }
  }
  const out = [];
  for (const sp of spans) {
    const blockText = lines.slice(sp.start, sp.end).join("\n");
    if (!blockText.trim()) continue; // skip blank-only blocks
    out.push({ id: "fc-" + (out.length + 1), text: blockText, startLine: sp.start + 1 });
  }
  return out.length ? out : null;
}

/** 按朗读内容模式过滤：full=全文概要化（全读）；essentials=仅要点（A+B+标题导航） */
export function filterSegments(segs, mode) {
  if (mode !== "essentials") return segs;
  return segs.filter((s) => s.kind === SEG.SUMMARY || s.kind === SEG.QUESTION || s.kind === SEG.HEADING);
}
