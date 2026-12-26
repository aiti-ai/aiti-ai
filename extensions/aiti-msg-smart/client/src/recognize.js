/**
 * aiti-msg-smart · 消息识别器（纯函数，无 DOM/网络依赖——可单测）。
 *
 * 输入是「渲染后段落纯文本」（DOM textContent）：markdown 语法已被渲染器消费，
 * 文本原样使用，不做字符剥离（PI_WEB_BASE_DOMAIN 的下划线、代码内 `*` 等必须原样保留）。
 *
 * 行为对齐剥离前的 core QuoteReplyPopover（de8c80f^ 原版）：
 *   - question：每段 → 选项按钮（是/否/A/B/好，X）或引用回复兜底（摘要）；整段兜底引用
 *   - file：提取路径（相对路径由 client 拼 cwd），存在性校验后显示打开/定位按钮
 *   - summarizeSegment：引用兜底按钮的“头部…尾部”摘要（多段弹层可区分）
 */

// ── 通用：截断 ─────────────────────────────────────────────
// Bracket pairs whose content must never be torn apart by question splitting
// (notes containing ";" or "?", code like a?b:c) or by label truncation.
// Straight double quotes join the set; single quotes stay out (apostrophes in
// "don't"/"it's" would mispair and mask ordinary text).
const BRACKET_PAIRS = { "（": "）", "(": ")", "【": "】", "[": "]", "「": "」", "『": "』", "《": "》", "“": "”", "‘": "’", "\"": "\"", "`": "`" };

/** Mask of the chars inside *matched* bracket/quote pairs. Unclosed openers stay plain
 *  text on purpose: streaming tails still reach sentence boundaries. */
function protectedMask(text) {
  const mask = new Uint8Array(text.length);
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const top = stack[stack.length - 1];
    if (top !== undefined && ch === BRACKET_PAIRS[text[top]]) {
      for (let k = top; k <= i; k++) mask[k] = 1;
      stack.pop();
      continue;
    }
    if (BRACKET_PAIRS[ch]) stack.push(i);
  }
  return mask;
}

/** Truncation that keeps brackets/quotes balanced: a cut inside a pair closes it
 *  first, so labels never end with a dangling opener.
 */
function truncate(s, n) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n).trimEnd();
  const open = [];
  for (const ch of cut) {
    if (open.length && ch === BRACKET_PAIRS[open[open.length - 1]]) open.pop();
    else if (BRACKET_PAIRS[ch]) open.push(ch);
  }
  if (!open.length) return cut + "…";
  return cut + "…" + open.reverse().map((o) => BRACKET_PAIRS[o]).join("");
}

/** 按 / 分段编码并保留分隔符（/api/files 路由按段解析，整体 encodeURIComponent 会把 / 变 %2F）。 */
export function encodeFilePathForApi(filePath) {
  return String(filePath).split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

/** 引用兜底按钮的摘要：全角≈1 单位、半角≈0.55，预算 budget（默认 32）单位；超长取 头N…尾N 逐步扩展。
 *  budget 可由调用方按视口宽度动态传入（宽屏多显示，窄屏保守）。 */
function unitWidth(s) {
  let w = 0;
  for (const ch of s) w += /[\u3000-\u9FFF\uFF00-\uFFEF\u2014\u2018\u2019\u201C\u201D\u2026]/u.test(ch) ? 1 : 0.55;
  return w;
}
export function summarizeSegment(text, budget = 32) {
  const t = text.trim();
  const BUDGET = Number.isFinite(budget) && budget >= 8 ? budget : 32;
  if (unitWidth(t) <= BUDGET) return t;
  let head = 3;
  let tail = 3;
  while (head + tail < t.length) {
    const wHead = unitWidth(t.slice(0, head + 1)) + 1 + unitWidth(t.slice(-tail));
    const wTail = unitWidth(t.slice(0, head)) + 1 + unitWidth(t.slice(-(tail + 1)));
    if (wHead <= BUDGET && wTail <= BUDGET) {
      if (unitWidth(t[head] ?? "") <= unitWidth(t[t.length - tail - 1] ?? "")) head++;
      else tail++;
    } else if (wHead <= BUDGET) head++;
    else if (wTail <= BUDGET) tail++;
    else break;
  }
  return `${t.slice(0, head)}…${t.slice(-tail)}`;
}

// ── url 识别（段落内 http/https 链接 → 新窗口打开）──┐
export function extractUrls(text) {
  // 排除集含全角括号/书名号/引号等 CJK 标点：消息尾注「[发自: xxx · http://host/path（aiti-*：…）]」
  // 的全角（此前不在排除集会被吞进 url → window.open 打开脏地址 404，“无法打开选中的 url”）
  // Markdown emphasis/code marks are not URL characters either: a bolded link
  // ("**https://host/path**，不是直连") used to swallow the trailing "**" and the
  // following prose into the address the popover opens.
  const re = /https?:\/\/[^\s"'<>\[\]{}()（）【】《》「」『』`*]+/gu;
  const seen = new Set();
  const out = [];
  for (const m of text.matchAll(re)) {
    // A doubled underscore is Markdown bold, not a URL run: strip it, keep single
    // trailing underscores that a path can legitimately end with.
    let url = m[0].replace(/[），。、；：!！?？)>"'`*]+$/u, "").replace(/_{2,}$/u, "");
    if (!seen.has(url)) { seen.add(url); out.push(url); }
  }
  return out;
}
// ──────────────────────────────────────────────────────────────

// ── question 识别（从剥离的 quote-reply 原样搬入）──┐
// Yes/no question signals shared by the splitter (does this sentence deserve its own
// row?) and detectOptions (does this segment get option buttons?).
const EN_INVERSION = /^[\s"'“”‘’「『]*\s*(?:should|shall|can|could|may|would|will|do|does|did|is|are|was|were|have|has)\s+(?:i|we|you|he|she|it|they|this|that|these|those|there)\b/iu;
const EN_OFFER_SIGNAL = /\blet\s+me\s+know\s+(?:if|whether)\s+you(?:'d|\s+would)?\s+(?:like|want|need)\s+me\s+to\b/iu;
const EN_OFFER_ACTION = /\blet\s+me\s+know\s+(?:if|whether)\s+you(?:'d|\s+would)?\s+(?:like|want|need)\s+me\s+to\s+(.+)$/iu;
// Sentence punctuation may be followed by closing quotes/brackets ("…?" / 「…？」).
const TAIL_CLOSERS = "[”\"’」』）)\\]]*";
const Q_END = new RegExp(`[？?]${TAIL_CLOSERS}\\s*$`, "u");
const ZH_YESNO_END = new RegExp(`(?:吗|吧|呢)[？?。！]?${TAIL_CLOSERS}\\s*$`, "u");
// What may follow a soft boundary (ellipsis/dash/...): blank, CJK/fullwidth, closing
// punct, EOF — so "v1...3" or "A——B" codes stay intact.
const AFTER_GUARD = /[\s\u3000-\u9fff\uff00-\uffef"”’)\]】」』]/u;

// Abbreviations that never end an English sentence; single-letter words (initials,
// "e.g.", "U.S.") are handled separately. Checked lowercase on the word before the dot.
const EN_ABBREV = new Set(["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "vs", "etc", "fig", "no", "inc", "ltd", "co", "st", "ave", "approx", "dept", "est", "al", "vol", "pp", "cf"]);

/** Is this "." an English sentence end? Guards paths/versions/abbreviations so
 *  "docs/a.md", "v1.2.3", "Mr. Smith", "A.PNG" stay intact while "Done. Then" splits.
 *  Sentence starts must look like "Then"/"A " (capital + lowercase, or lone capital). */
function englishSentenceDot(t, i) {
  if (t[i - 1] === "." || t[i + 1] === ".") return false; // part of an ellipsis run
  let j = i - 1;
  while (j >= 0 && /[A-Za-z]/.test(t[j])) j--;
  const word = t.slice(j + 1, i);
  if (word.length === 1) return false; // initials / e.g. / U.S.
  if (word && EN_ABBREV.has(word.toLowerCase())) return false;
  const m = /^(\s*)([A-Za-z][A-Za-z0-9_'’-]*)/.exec(t.slice(i + 1, i + 48));
  if (!m) return false; // digit after the dot → version/decimal, not a sentence
  const spaced = m[1].length > 0;
  const w = m[2];
  const sentenceStart = /^[A-Z][a-z]/.test(w) || /^[A-Z](?![A-Za-z0-9])/.test(w);
  if (!sentenceStart) return false; // "PNG"/"MD"/"md" are not sentence starts
  if (!spaced && !/[a-z]/.test(t[i - 1] ?? "")) return false; // "A.PNG"/"README.MD"
  return true;
}

/** Strip one pair of *matched* wrapper quotes/brackets surrounding the whole text
 *  ("Should I proceed?" / a quoted CJK question) so signals see the bare sentence. */
function stripWrapperQuotes(t) {
  const PAIRS = [["\"", "\""], ["“", "”"], ["‘", "’"], ["「", "」"]];
  for (const [o, c] of PAIRS) {
    if (t.length < 3 || !t.startsWith(o) || !t.endsWith(c)) continue;
    const mask = protectedMask(t);
    if (mask[0] && mask[t.length - 1]) return t.slice(1, t.length - 1).trim();
  }
  return t;
}

/** Drop quoted/bracketed spans so signals never fire from quoted prose
 *  (a statement quoting a question is still a statement). */
function stripProtected(t) {
  const mask = protectedMask(t);
  let out = "";
  for (let i = 0; i < t.length; i++) if (!mask[i]) out += t[i];
  return out;
}

/** Would this sentence produce question actions? Gates soft boundaries (。！…—)
 *  so plain multi-sentence statements stay one compact row. */
function looksLikeQuestion(s) {
  const t = stripWrapperQuotes(String(s || "").trim());
  if (!t) return false;
  const bare = stripProtected(t); // quoted/bracketed content must not vote
  return (
    Q_END.test(bare) ||
    ZH_YESNO_END.test(bare) ||
    /是否|要不要|能不能|可不可以|要不要我|需要我/u.test(bare) ||
    EN_INVERSION.test(bare) ||
    EN_OFFER_SIGNAL.test(bare)
  );
}

export function splitQuestions(text) {
  const t = String(text == null ? "" : text).trim();
  if (!t) return [];
  // Candidate boundaries, bracket/quote-aware: nothing inside ()（）【】「」""… splits.
  // ？? needs a blank/CJK/punct/EOF after it (protects URL queries, a?b:c); ；; only
  // inside CJK text (English uses it mid-sentence). 。！…— and "..." are *soft*:
  // they only cut when a question sits on either side.
  const mask = protectedMask(t);
  const cand = [];
  let chunkStart = 0;
  for (let i = 0; i < t.length; i++) {
    if (mask[i]) continue;
    const ch = t[i];
    const next = t[i + 1] ?? "";
    let cut = -1;
    let soft = false;
    // A block boundary from the renderer (list item / paragraph / <br>): always its own row.
    // DOM text used to arrive glued together, which turned a whole list into one "sentence".
    if (ch === "\n") cut = i;
    else if (ch === "。" || ch === "！") { cut = i; soft = true; }
    else if (ch === "？" || ch === "?") {
      const prev = t[i - 1] ?? "";
      if (!next || /[\s\u3000-\u9fff\uff00-\uffef"'”’)\]]/u.test(next)) cut = i;
      // "Really?OK" / "proceed?Yes": a word starts right after the mark. A token that
      // touches "/" (URL or path) is exempt so "/api?Q=1" survives.
      else if (/[A-Za-z]/.test(next) && !/[^\s]*\/[^\s]*$/.test(t.slice(Math.max(0, i - 24), i)) &&
               (/[\u3000-\u9fff\uff00-\uffef]/u.test(prev) || (/[a-z]/.test(prev) && /[A-Z]/.test(next)))) cut = i;
    }
    else if ((ch === "；" || ch === ";") && /\p{Script=Han}/u.test(t.slice(chunkStart, i))) cut = i;
    else if ((ch === "…" || ch === "—") && next !== ch && (!next || AFTER_GUARD.test(next))) { cut = i; soft = true; }
    else if (ch === "." && t.startsWith("...", i) && t[i + 3] !== "." && (!t[i + 3] || AFTER_GUARD.test(t[i + 3]))) { cut = i + 2; soft = true; }
    else if (ch === "." && englishSentenceDot(t, i)) { cut = i; soft = true; }
    if (cut < 0) continue;
    cand.push({ cut, soft, start: chunkStart });
    chunkStart = cut + 1;
    if (cut > i) i = cut; // consume the rest of an ellipsis/dash run
  }
  // Soft boundaries only split when a question sits on either side — otherwise a long
  // statement paragraph would explode into one row per sentence in the popover.
  const keep = [];
  for (let k = 0; k < cand.length; k++) {
    const c = cand[k];
    if (c.soft) {
      const nextEnd = cand[k + 1] ? cand[k + 1].cut : t.length - 1;
      const prev = t.slice(c.start, c.cut);
      const nextSentence = t.slice(c.cut + 1, nextEnd + 1);
      if (!looksLikeQuestion(prev) && !looksLikeQuestion(nextSentence)) continue;
    }
    keep.push(c.cut);
  }
  const out = [];
  let start = 0;
  for (const cut of keep) {
    out.push(t.slice(start, cut + 1).trim());
    start = cut + 1;
  }
  out.push(t.slice(start).trim());
  return out.filter(Boolean);
}

// English lead-in frames stripped from an option ("Would you prefer tabs" → "tabs"),
// mirroring the Chinese prefixes below. Longest alternatives first; frames can stack
// ("Do you want to use A" → "use A" → "A"), hence the repeated passes in cleanOption.
const EN_OPTION_PREFIX =
  /^(?:(?:do|would|will|should)\s+(?:i|we|you)\s+(?:want|like|need|prefer)\s+me\s+to\s+|(?:do|would|will)\s+you\s+(?:want|like|need|prefer)\s+to\s+|(?:do|would|will)\s+you\s+(?:want|like|need|prefer)\s+|(?:should|shall|do|does|can|could|would|will|may)\s+(?:i|we)\s+|(?:can|could|would|will|should|do)\s+you\s+|(?:are|is)\s+(?:we|you|i)\s+(?:using|going\s+with)\s+|i(?:'d|'ll|\s+would|\s+will)?\s+(?:want|need|like|prefer)\s+to\s+|me\s+to\s+|please\s+|use\s+|using\s+|choose\s+|pick\s+|go\s+with\s+|either\s+)/iu;

/** Question frames that may sit behind a topic lead-in ("② prod (20341) 是否要我构建…"). */ // cjk-ok
const ZH_ASK_FRAME = /是否|要不要我?|需不需要我?|需要我|能不能|可不可以/u;

/** Bare action behind a CJK yes/no question frame ("要我 A 吗？" → "A"). cjk-ok
 *  Also drops a leftover leading "我" ("要我现在按…" → "现在按…") and a cjk-ok
 *  question particle glued to a bracketed note ("commit 吗（说明）？" → "commit（说明）"). cjk-ok
 *
 *  A sibling ask in the same paragraph carries a short lead-in before its frame
 *  ("① 是否推送…；② prod 是否要我构建…"): start the action after the frame, or both cjk-ok
 *  buttons read as the paragraph's topic and the reader cannot tell them apart. */ // cjk-ok
function zhQuestionAction(probe) {
  let s = String(probe);
  const frame = ZH_ASK_FRAME.exec(s);
  if (frame && frame.index > 0 && frame.index <= 40) s = s.slice(frame.index + frame[0].length);
  return s
    .replace(/^(要我|需要我|要不要我?|是否|能不能|可不可以|要不要|或者|还是|你能|你可以|请|麻烦)\s*/u, "")
    .replace(/^我\s*/u, "")
    .replace(/\s*[吗吧呢啊呀]\s*(?=[（(【「《])/gu, "")
    .replace(/[吗吧呢啊呀]?[？?。！；;]+$/u, "")
    .replace(/[吗吧呢啊呀]$/u, "")
    .trim();
}

function cleanOption(s) {
  let out = String(s);
  // Repeat so stacked frames peel off one per pass; stop as soon as nothing changes.
  for (let i = 0; i < 3; i++) {
    const before = out;
    out = out
      .replace(/^(我要|我想我?|你想要?|你想我?|你想要?|想要?|需要|要不要|要|你来|你来?|用|使用|选|选择|我|你)\s*/u, "")
      .replace(EN_OPTION_PREFIX, "");
    if (out === before) break;
  }
  return out
    .replace(/[吗吧呢]?$/u, "")
    .replace(/[？?，,。.!！、;；：:]$/gu, "")
    .trim();
}

const ENUM_LEADIN = /^(?:请?选择?|选|用|采用|方案|option|choose|pick)\s*/iu;
// One enumerated option: short name + a note in any of the bracket styles we protect.
const BRACKETED_ITEM = /^[\w.\-\u4e00-\u9fff]+\s*(?:[（(][^（()）]*[）)]|【[^【】]*】|「[^「」]*」|《[^《》]*》)$/u;

// "改写、移出仓库还是删除？": the enumerator joins alternatives, not a compound side // cjk-ok
// of a binary choice — each item gets its own button. Pure-Han items only, so a clause
// ("把 A" / "B 都改") stays one side and mixed/punctuated lists keep the two-way split. // cjk-ok
const CJK_CHOICE_ITEM = /^[\u3400-\u4dbf\u4e00-\u9fff]+$/u;
const CHOICE_ITEM_LEAD = /^(?:把|将|对|给|让|使|然后|随后|同时|一并|并且)/u;

/** "历史文档：改写" → "改写": a short pure-Han topic label before the first option is // cjk-ok
 *  not one of the alternatives. Mixed content (spaces/Latin/digits) is left alone. */
function stripChoiceTopic(item) {
  const m = /^([\u3400-\u4dbf\u4e00-\u9fff]{1,8})[：:]\s*([\u3400-\u4dbf\u4e00-\u9fff]+)$/u.exec(item);
  return m ? m[2] : item;
}

/** Top-level 、 alternatives of the side before the choice word; null when the side
 *  does not read as a bare enumeration (then the caller keeps the two-way split). */
function enumerateChoice(left) {
  const mask = protectedMask(left);
  const items = [];
  let start = 0;
  for (let i = 0; i < left.length; i++) {
    if (mask[i]) continue;
    if (left[i] === "、") { items.push(left.slice(start, i).trim()); start = i + 1; }
  }
  items.push(left.slice(start).trim());
  if (items.length < 2) return null;
  items[0] = stripChoiceTopic(items[0]);
  return items.every((s) => s && s.length <= 12 && CJK_CHOICE_ITEM.test(s) && !CHOICE_ITEM_LEAD.test(s))
    ? items
    : null;
}

/** First top-level choice separator ("A or B" / Chinese choice words). Separators
 *  inside brackets/quotes are skipped, so a nested "or" cannot split a choice.
 *  A "、" enumeration on the left side expands to one alternative per item. */
function splitAtChoice(text) {
  const mask = protectedMask(text);
  for (let i = 0; i < text.length; i++) {
    if (mask[i]) continue;
    const m = /^(?:或者还是|还是|或者|or\b)/iu.exec(text.slice(i));
    if (!m) continue;
    if (/^or$/iu.test(m[0]) && /[\w\u4e00-\u9fff]/.test(text[i - 1] ?? "")) continue; // store/word
    const a = text.slice(0, i).trim();
    const b = text.slice(i + m[0].length).trim();
    if (!a || !b) continue;
    const items = enumerateChoice(a);
    return items ? [...items, b] : [a, b];
  }
  return null;
}

/** "Pick A (note), B (note)" enumerations → one option per top-level comma item.
 *  Requires a choice lead-in and every item to be `name(...)`, so prose stays prose. */
function enumeratedOptions(text, maxL) {
  const body = text.replace(/[？?]\s*$/u, "");
  if (!ENUM_LEADIN.test(body)) return null;
  const mask = protectedMask(body);
  const parts = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (mask[i]) continue;
    const ch = body[i];
    if (ch === "，" || ch === "," || ch === "、") {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  const items = parts.map((p, idx) => (idx === 0 ? p.replace(ENUM_LEADIN, "") : p).trim()).filter(Boolean);
  if (items.length < 2 || !items.every((s) => BRACKETED_ITEM.test(s))) return null;
  return items.map((s) => ({ label: truncate(s, maxL), value: s }));
}

/** 识别段内选项；无清晰选项返回 null（调用方退回纯引用回复）。 */
export function detectOptions(seg, labelMax = 12) {
  const t = seg.trim();
  if (!t) return null;
  const maxL = Number.isFinite(labelMax) && labelMax >= 4 ? labelMax : 12;

  // 1) Explicit choice: "A or B" / Chinese choice words. The separator is only
  //    recognized at top level — a nested "or" inside parentheses must not split.
  //    "A、B 还是 C" expands to one button per enumerated alternative. // cjk-ok
  const choice = splitAtChoice(t);
  if (choice) {
    const values = choice.map(cleanOption);
    if (values.length >= 2 && values.every(Boolean) && new Set(values).size === values.length) {
      return values.map((v) => ({ label: truncate(v, maxL), value: v }));
    }
  }

  // 1b) Option enumerations with notes ("pick A (fast), B (stable)") → one button
  //     each, parenthetical notes kept verbatim.
  const enumerated = enumeratedOptions(t, maxL);
  if (enumerated) return enumerated;

  // 2) 是非问（中文信号 + 尾 ？）。开放问（怎么做/哪个/什么/…）不在此列 → 退回纯引用。
  //    Signals run on `probe` (wrapper quotes stripped) so a quoted question
  //    ("Should I proceed?" / a quoted CJK question) still gets actions and a clean label.
  const probe = stripWrapperQuotes(t);
  const bare = stripProtected(probe); // signals ignore quoted/bracketed prose
  //    English open-ended set adds when/whose/whom plus request verbs ("Can you explain …")
  //    so imperative/wh-questions do not degrade into Yes/No buttons.
  const openEnded = /怎么|如何|怎样|哪个|哪些|什么|为什么|为何|谁|多少|几(个|点|时)?|\b(?:what|how|why|who|whose|whom|when|where|which)\b|\b(?:explain|describe|list|summari[sz]e|outline|show\s+me|tell\s+me|help\s+me|walk\s+me\s+through)\b/iu.test(bare);
  // English subject-auxiliary inversion ("Should I proceed", "Do you want me to add tests")
  // is a yes/no question even without a trailing "?" — streaming text often drops it.
  // "Let me know if you'd like me to <action>" is an explicit offer — treat it as a
  // yes/no question (wins over openEnded: the wh-word sits in the offered action itself).
  const enOffer = probe.match(EN_OFFER_ACTION);
  const yesNo = !!enOffer || (!openEnded && (Q_END.test(bare) || ZH_YESNO_END.test(bare) || /是否|要不要|能不能|可不可以|要不要我|需要我/u.test(bare) || EN_INVERSION.test(bare)));
  if (yesNo) {
    const hasHan = /\p{Script=Han}/u.test(probe);
    if (hasHan) {
      // "要我X吗" → "好，X": a concrete action label beats a bare yes/no pair. cjk-ok
      const action = zhQuestionAction(probe);
      if (action && action.length > 0) {
        // Action label is CJK-only (English questions take the branch below);
        // label is truncated for display, value is the full prefill.
        return [
          { label: `好，${truncate(action, maxL)}`, value: "是的" },
          { label: "不用", value: "不用了" },
        ];
      }
      return [
        { label: "是", value: "是的" },
        { label: "否", value: "不用了" },
      ];
    }
    // English: known action frame → "Yes, <action>" (the counterpart of the CJK
    // "好，X" label); generic inversions such as "Is it done?" keep plain Yes/No. cjk-ok
    const frame = probe.match(/(?:^|[.!?。！？…—]\s*)(?:(?:should|shall)\s+(?:i|we)\s+|(?:do|would|will)\s+you\s+(?:want|like|need|prefer)\s+me\s+to\s+|(?:do|would|will)\s+you\s+(?:want|like|need|prefer)\s+to\s+|(?:do|would|will)\s+you\s+(?:want|like|need|prefer)\s+|(?:can|may|could)\s+i\s+)/iu);
    const rawAction = enOffer ? enOffer[1] : frame ? probe.slice(frame.index + frame[0].length) : "";
    const enAction = rawAction.replace(/[?？!.]+\s*$/u, "").trim();
    if (enAction) {
      return [
        { label: `Yes, ${truncate(enAction, maxL)}`, value: "Yes" },
        { label: "No", value: "No" },
      ];
    }
    return [
      { label: "Yes", value: "Yes" },
      { label: "No", value: "No" },
    ];
  }

  // 3) Declarative pending-confirmation asks ("Then push: origin → main, 2 commits,
  //    no force / no tags.") are statements, not questions, but the user must answer
  //    them before the assistant can continue — give them the same two buttons.
  const confirm = detectConfirmOptions(t, maxL);
  if (confirm) return confirm;

  // 4) open-ended question → no options
  return null;
}

// ── pending-confirmation asks (declarative proposals) ─┐
// The assistant often states an action it is about to take and waits for a go-ahead
// instead of asking a question, e.g. the push gate: "Then push: origin → main,
// 2 commits, no force / no tags." Grammatically that is a statement, so the question
// branch above ignores it; semantically it is the only thing between the user and
// progress, so it deserves the answer buttons too.
//
// Precision over recall (a wrong pair of buttons invites a wrong prefill):
//   - an explicit wait phrase ("等你确认", "awaiting your approval"), or // cjk-ok
//   - a proposal marker ("然后", "接下来", "我来", "I'll") in the same clause within a // cjk-ok
//     short distance of a high-consequence action, or
//   - that action plus the approval checklist always printed before a push
//     ("origin → main", "2 commits", "no force / no tags").
// Past/completed frames are rejected so "Pushed to origin/main (no force)." and
// "push 失败了" stay plain statements. Low-consequence actions (tests, builds) are not // cjk-ok
// listed — plan narration must not grow buttons.
const CONFIRM_ACTION_ZH = /push|推送(?!记录|通知|功能|服务)|推上去|推(?!送|荐|开|销|广|动|理|迟|翻|演|测|断|进|出|向|倒|给|卸|算|举|敲|论|脱|陈)|发布(?!会)|部署|重启|删除|回滚|合并(?!冲突|请求)|rebase/giu;
const CONFIRM_ACTION_EN = /\b(?:push|publish|deploy|release|restart|delete|remove|merge|rebase|rollback|commit)\b/giu;
const CONFIRM_PROPOSAL_ZH = /然后|接下来|下一步|随后|稍后|待会|现在|这就|我来|我会|我将|我准备|打算|那就|那要/u;
const CONFIRM_PROPOSAL_EN = /\b(?:then|next|after\s+that|i['’]?ll|i\s+will|i['’]?m\s+going\s+to|i\s+plan\s+to|let\s+me|ready\s+to|about\s+to)\b/iu;
const CONFIRM_WAIT_ZH = /等你(?:确认|点头|拍板|决定|回复)|(?:确认|点头|拍板|决定)(?:后|之后)(?:我)?再|需要你(?:确认|点头|拍板|决定)|说一声|说句话?|言语一声|招呼一声|吩咐一声|回我(?:一句|一声)|发话/u;
const CONFIRM_WAIT_EN = /\b(?:awaiting|waiting\s+for)\s+your\s+(?:go|approval|confirmation|ok|okay|decision)\b|\bon\s+your\s+(?:go|approval|confirmation|ok|okay)\b|\bsay\s+the\s+word\b|\byour\s+call\b/iu;
// Approval checklist printed before every push (remote/branch, commit count, flags).
const CONFIRM_CHECKLIST = /→|->|=>|无\s*force|no\s+force|无\s*tag|no\s+tags?|共\s*\d+\s*个提交|\b\d+\s+commits?\b/iu;
const CONFIRM_PAST_BEFORE = /已|刚刚|刚才|昨天/u;
const CONFIRM_PAST_AFTER = /了|完|成功|失败|报错|搞定/u;
const CONFIRM_BOUNDARY = /[。！？；;!?\n]/u;

/** Button label for a matched action token; "push" keeps its ASCII spelling. */
function confirmActionLabel(token) {
  const s = String(token || "");
  if (/^push$/i.test(s)) return "push";
  return s;
}

/** First pending high-consequence action in a declarative sentence, or null.
 *  allowBare: the sentence already carries an explicit wait phrase, so no proposal
 *  marker / checklist is required (only the past/completed guards still apply). */
function pendingConfirmAction(text, allowBare = false) {
  const hasHan = /\p{Script=Han}/u.test(text);
  const re = hasHan ? CONFIRM_ACTION_ZH : CONFIRM_ACTION_EN;
  for (const m of text.matchAll(re)) {
    const a = m.index ?? 0;
    const b = a + m[0].length;
    // Clause prefix since the previous sentence boundary: a marker in an earlier
    // sentence must not vote for this action.
    let from = 0;
    for (let i = a - 1; i >= 0; i--) if (CONFIRM_BOUNDARY.test(text[i])) { from = i + 1; break; }
    const head = text.slice(from, a);
    const proposal = (hasHan ? CONFIRM_PROPOSAL_ZH : CONFIRM_PROPOSAL_EN).test(head);
    if (!allowBare && !proposal && !CONFIRM_CHECKLIST.test(text)) continue;
    // Past/completed frames: "已 push …", "push 到 main 了。" stay statements. // cjk-ok
    if (CONFIRM_PAST_BEFORE.test(text.slice(Math.max(from, a - 6), a))) continue;
    let end = text.length;
    for (let i = b; i < text.length; i++) if (CONFIRM_BOUNDARY.test(text[i])) { end = i; break; }
    if (CONFIRM_PAST_AFTER.test(text.slice(b, end))) continue;
    return confirmActionLabel(m[0]);
  }
  return null;
}

/** Yes/no options for a declarative pending-confirmation ask; null when not one.
 *  Labels follow the conversation language: CJK → 是的/不用, English → Yes/No. */ // cjk-ok
export function detectConfirmOptions(seg, labelMax = 12) {
  const t = String(seg == null ? "" : seg).trim();
  if (!t) return null;
  const maxL = Number.isFinite(labelMax) && labelMax >= 4 ? labelMax : 12;
  const probe = stripWrapperQuotes(t);
  const bare = stripProtected(probe); // quoted prose must not vote
  const hasHan = /\p{Script=Han}/u.test(probe);

  // A wait phrase may sit inside a parenthetical note ("…未推送（要推时说一声）"); cjk-ok
  // quoted/bracketed prose is masked from action voting but the note still asks.
  const waiting = CONFIRM_WAIT_ZH.test(bare) || CONFIRM_WAIT_EN.test(bare) ||
    CONFIRM_WAIT_ZH.test(probe) || CONFIRM_WAIT_EN.test(probe);
  const action = pendingConfirmAction(bare, waiting);
  if (!waiting && !action) return null;

  if (!hasHan) {
    return [
      { label: action ? `Yes, ${truncate(action, maxL)}` : "Yes", value: "Yes" },
      { label: "No", value: "No" },
    ];
  }
  if (action) {
    return [
      { label: `好，${truncate(action, maxL)}`, value: "是的" },
      { label: "不用", value: "不用了" },
    ];
  }
  return [
    { label: "是的", value: "是的" },
    { label: "不用", value: "不用了" },
  ];
}

/** 引用回复格式：每行 "> " 前缀；可选预填 answer 行（无则空行）→ 用户引用下输入。 */
export function formatQuote(seg, value) {
  const quote = seg
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
  return value ? `${quote}\n${value}` : `${quote}\n`;
}

/** "要我 A 吗？还是先 B？" — splitQuestions cuts right after the first "？", so the cjk-ok
 *  either/or pair arrives as two segments. Merge them into one row with one button per
 *  branch: otherwise both rows grow a 好，X / 不用 pair and answering "是的" cannot say cjk-ok
 *  which branch it agrees to. CJK only — English "…? Or …?" keeps its own rows. */
const EITHER_LEAD = /^[，,]?\s*(?:还是|或者)\s*/u;

function eitherOrOptions(a, b, labelMax) {
  if (!EITHER_LEAD.test(b) || !/\p{Script=Han}/u.test(a) || !looksLikeQuestion(a)) return null;
  const maxL = Number.isFinite(labelMax) && labelMax >= 4 ? labelMax : 12;
  const left = zhQuestionAction(stripWrapperQuotes(a.trim()));
  const right = zhQuestionAction(stripWrapperQuotes(b.trim().replace(EITHER_LEAD, "")));
  if (!left || !right || left === right) return null;
  return [
    { label: truncate(left, maxL), value: left },
    { label: truncate(right, maxL), value: right },
  ];
}

/** Paragraph-level parse: one entry per row → { text, options, quote }.
 *  opts.labelMax: option button label truncation budget (default 12; wide viewports pass more).
 *
 *  Either/or questions split across two sentences ("要我 A 吗？还是先 B？") are merged into cjk-ok
 *  one row with a button per branch. quote = what the row's plain quote button inserts:
 *  option rows keep the full paragraph for the quote-line fallback; answer buttons insert
 *  their value alone (the question sits right above, so echoing it back is noise).
 *
 *  A single ask keeps the whole paragraph in its quote, so a premise-bearing sentence
 *  ("已提交？还没有——改动都在工作区。要我 commit 吗？") travels with the answer. Several cjk-ok
 *  asks in one paragraph each quote only their own sentence: quoting the paragraph would
 *  put both questions into every answer, and "是的" could not say which one it agrees to. cjk-ok
 */
export function parseParagraph(text, opts = {}) {
  const labelMax = opts && typeof opts === "object" ? opts.labelMax : undefined;
  const full = text == null ? "" : String(text).trim();
  const segs = splitQuestions(full);
  const rows = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const pair = i + 1 < segs.length ? eitherOrOptions(seg, segs[i + 1], labelMax) : null;
    if (pair) {
      const merged = `${seg}${segs[i + 1]}`.trim();
      rows.push({ text: merged, options: pair, quote: full });
      i += 1;
      continue;
    }
    const options = detectOptions(seg, labelMax);
    rows.push({ text: seg, options, quote: options ? full : seg });
  }
  // Two independent questions in one paragraph: each answer carries its own sentence
  // only, otherwise every answer echoes both questions and reads as an answer to both. // cjk-ok
  const asks = rows.filter((r) => r.options);
  if (asks.length > 1) for (const r of asks) r.quote = r.text;
  return rows;
}

// ── 跨仓分辨根（aiti-git-trace 协作）──┐
// 场景：AI 把文件写到会话 cwd 之外的 git 仓（如 ~/workspace/pi-web），消息里却只说
// 相对路径（docs/x.md）——主 cwd 拼接 404，弹层不出文件按钮。aiti-git-trace 追踪了
// 这些外部仓（会话识别仓 state/<sid>.stores + workspace 关注路径 config.paths），
// 把它们作为补充分辨基，逐根拼接重试存在性校验即可命中。

/**
 * 合并外部分辨根：会话识别仓（stores[].root，主仓+副仓）+ workspace 关注路径（paths[].path）。
 * 去重、剥尾斜杠、剔除与 cwd 相同者、保序（会话识别仓优先——与本条消息的写入行为最相关）。
 * 主仓根可能是 cwd 的父级 repo root——cwd 在仓内子目录时，仓相对路径也能借此命中。
 */
export function mergeExternalRoots(cwd, sessionStores, watchPaths) {
  const roots = [];
  const push = (p) => {
    if (typeof p !== "string" || !p) return;
    let r = p.replace(/[\/\\]+$/, ""); // 尾分隔符（/ 与 \，Windows 根路径可能以 \ 结尾）
    r = r.replace(/\\/g, "/"); // 反斜杠归一化为 /（去重/与 cwd 比较/拼接统一形式；Windows fs 两种都认）
    // MSYS 盘符根（git-bash 环境的 watchPaths/stores 可能报 /d/foo 形式）归一化为 D:/foo
    const msys = r.match(/^\/([A-Za-z])\/(.+)$/);
    if (msys) r = msys[1].toUpperCase() + ":/" + msys[2];
    if (!r || r === cwd || roots.includes(r)) return;
    roots.push(r);
  };
  for (const st of Array.isArray(sessionStores) ? sessionStores : []) push(st && st.root);
  for (const wp of Array.isArray(watchPaths) ? watchPaths : []) push(wp && wp.path);
  return roots;
}

/**
 * 相对路径 → 外部根候选绝对路径（保序）。绝对路径（/ 开头、Windows 盘符、~/ 开头）
 * 不走外部根分辨（自身已定位，主流程 absOf 已处理）→ 返回 []。
 */
export function candidatesFromRoots(relPath, roots) {
  if (!Array.isArray(roots) || !roots.length) return [];
  let rel = String(relPath || "");
  if (!rel || rel.startsWith("/") || rel.startsWith("~/") || /^[a-zA-Z]:[\\/]/.test(rel)) return [];
  if (rel.startsWith("./")) rel = rel.slice(2);
  if (!rel) return [];
  return roots.map((r) => r + "/" + rel);
}

/**
 * 「自带名字」路径候选（自引用消歧）：
 * When an AI session cwd is inside X but the message writes a path starting with X's own name
 * (for example cwd=~/workspace/demo-repo, message says demo-repo/docs/x.md): a self-reference from
 * the parent view, which matters once a session touches directories outside its cwd. For each base
 * 单独调用：rel 首段 === 基的末段名 → 候选 = 基的父目录 + rel。
 * e.g. base=/home/pi/workspace/demo-repo, rel=demo-repo/docs/x.md -> /home/pi/workspace/demo-repo/docs/x.md;
 *     base=/home/pi/workspace/pi-web, rel=pi-web/docs/x.md → /home/pi/workspace/pi-web/docs/x.md。
 * 绝对/~ /盘符路径不走自引用（candidatesFromRoots 同款过滤）；基无父目录（根/盘符根）返回 []。
 * 反斜杠分隔（Windows 消息/基）统一归一化为 /（与 mergeExternalRoots 同策略）。
 */
export function selfNameCandidates(relPath, base) {
  let rel = String(relPath || "").replace(/\\/g, "/");
  if (!rel || rel.startsWith("/") || rel.startsWith("~/") || /^[a-zA-Z]:[\\/]/.test(rel)) return [];
  if (rel.startsWith("./")) rel = rel.slice(2);
  if (!rel) return [];
  let b = String(base || "");
  if (!b) return [];
  b = b.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  const isAbs = b.startsWith("/");
  const parts = b.split("/").filter(Boolean);
  if (parts.length < 2) return []; // 根/盘符根无父目录——没有可剥的「名字段」
  const name = parts[parts.length - 1];
  if (rel !== name && !rel.startsWith(name + "/")) return [];
  return [(isAbs ? "/" : "") + parts.slice(0, -1).join("/") + "/" + rel];
}
// ──────────────────────────────────────────────────────────────

// ── file/folder 提取（从剥离的 quote-reply 原样搬入）──┐
// 裸文件名（无路径前缀）只认这些后缀：源码/文档 + 常见图片/附件/媒体。
// 图片类（png/jpg/svg/…）此前缺失——消息里如「viewer-new-layout.png 是已跟踪文件」
// 这类 git 操作/截图叙述含裸图片名，不补会被漏识别。
//
// Windows 路径（2026-09-09）：Windows 开发机（如 155）上 AI 消息高频出现
// 「Successfully wrote to D:\workspace\…\SKILL.md」——反斜杠分隔此前完全匹配不上
// （只捞到裸文件名 SKILL.md，拼 cwd 探测必 404）；D:/ 正斜杠形式也因盘符「D:」
// 进不了段迭代而丢前缀。段迭代因此扩充：分隔符同时认 / 与 \，新增盘符段
// （[A-Za-z]:[\/]）与 UNC 双段锚（\\host\share\）；提取后统一归一化为 /
// （下游 absOf/encodeFilePathForApi/openFile 标签全按 / 处理，Windows fs 两种分隔都认）。
// 注意：反斜杠相对路径（a\b\c.md）也顺带被认（与 Unix 相对路径同权）；
// 同理存在 and/or 类噪声候选（如正则示例 \d\w），由存在性探测自然过滤。
// MSYS 挂载形式（git-bash 输出 /d/foo）同样识别：单字母盘锚 /d/，归一化为盘符 D:/foo；
// /usr/ 等多字母首段不命中锚（避免吞 Linux 真实根路径），行为与旧版一致（丢首斜杠作相对候选）。
// 文件/目录名段字符补充：CJK（中日韩统一表意文字 + 平假名 + 片假名 + 韩文音节）+ 全角字母数字。
// Windows 中文开发机高频出现「安装记录.md」「操作手册.pdf」之类中文文件名，此前 \w 只含 ASCII，
// 含中文文件名的路径会在最后一个 ASCII 段的分隔符处被截断（D:\vms\win11arm\安装记录.md 只剩
// D:/vms/win11arm）。注入到路径段/末段文件名字符类后可完整命中；末段扩展名后的 \w+ 仍只认
// ASCII（扩展名一般是 ASCII）。注意：全角范围只取字母数字（\uFF10-19/\uFF21-3A/\uFF41-5A），
// 不含全角标点——全角冒号「：」（\uFF1A）等标点不是文件名合法字符，纳入会被分支2 当目录吞掉
// 「：D:\vms\win11arm\」这类前缀，反而把中文文件名挤出末段。
const CJK = "\\u4e00-\\u9fff\\u3040-\\u309f\\u30a0-\\u30ff\\uac00-\\ud7af\\uff10-\\uff19\\uff21-\\uff3a\\uff41-\\uff5a";

const BARE_FILE_EXTS =
  "ts|tsx|js|jsx|mjs|cjs|md|mdx|json|py|go|rs|css|scss|html|sh|yml|yaml|toml|lock|txt|sql|env" +
  "|png|jpg|jpeg|gif|webp|svg|ico|bmp|avif" +
  "|pdf|zip|tar|gz|tgz|7z|rar" +
  "|woff2|woff|ttf|otf" +
  "|mp4|webm|mov|avi|mkv|mp3|wav|flac|ogg";

// 路径段迭代：~/ .\ / 盘符（D:/ D:\）/ MSYS 盘锚（/d/）/ Unix 绝对根（/home/ 多字母段）/ UNC 双段锚（\\host\share\）/ 普通段，分隔符 / 与 \\ 均可
// Unix 绝对根锚（2026-09-16）：此前 /home/pi/… 这类多字母首段绝对路径匹配从 home 开始、
// 丢前导 / → 被当相对路径拼 cwd 探测必 404（write 工具行 "file_path": "/home/…" 实证不识别）。
// 锚放在 MSYS 盘锚之后——单字母首段（/d/）仍先命中盘锚归一化为 D:/；放最后兜底，
// 前面有普通段时（and/or/x.md）左端先在 'a' 命中普通段，行为不变。
// 方括号段（2026-12-09）：Next.js 动态路由目录 app/api/sessions/[id]/、[...path]/、 // cjk-ok
// [[...slug]]/ 此前在 '[' 处截断，只识别出 sessions 目录（消息/卡片里的 route.ts 打不开）。 // cjk-ok
// 单独一条「整段被方括号包住」的分支（而非把 [] 塞进普通段字符类），Markdown 链接 // cjk-ok
// 「[docs/plan.md](url)」才不会从 '[' 起吞成一个不存在的前缀候选、挤掉正确的 docs/plan.md。 // cjk-ok
const PATH_SEG =
  "(?:~[\\\\/]|\\.[\\\\/]|[A-Za-z]:[\\\\/]|/[A-Za-z][\\\\/]|\\\\\\\\[\\w." + CJK + "-]+[\\\\/][\\w.@" + CJK + "-]+[\\\\/]|\\[[\\w.@" + CJK + "\\[\\]-]*\\][\\\\/]|[\\w." + CJK + "-]+[\\\\/]|/[\\w." + CJK + "-]+[\\\\/])";

/** Shared candidate normalization for strict/lenient matches: trailing CJK/ASCII
 *  punctuation peel → backslashes to / (char-by-char, UNC \\\\ must survive) → MSYS
 *  drive mount (/d/foo) to D:/foo → trailing separator marks a directory. */
function normalizeExtractedPath(raw) {
  let p = raw.replace(/[），。、；：!！?？)>"'`]$/u, "");
  p = p.replace(/\\/g, "/");
  p = p.replace(/^\/+([A-Za-z])\//, (_, L) => L.toUpperCase() + ":/");
  const isDir = p.endsWith("/");
  if (isDir) p = p.slice(0, -1);
  return { path: p, isDir };
}

export function extractFilePaths(text) {
  // Strict pass (unchanged behavior, candidates come first):
  // 1) dir/name.ext、./dir/name.ext、~/dir/name.ext、D:\dir\name.ext（文件带路径，末段必须带扩展名）
  // 2) 带常见源码/文档/图片等后缀的裸文件名（后缀见 BARE_FILE_EXTS）
  // 3) 目录：至少一段路径（~/ ./ 盘符 UNC 隐藏段如 .pi/ 普通段均支持），末段可有可无扩展名、尾分隔符可选
  //    ——无尾分隔符的路径无法仅从文本判断文件/目录，isDir 由调用方（probe）修正
  const re = new RegExp(
    "(?:" + PATH_SEG + "+[\\w.@" + CJK + "-]+\\.\\w+" +
    "|" + PATH_SEG + "{1,}(?:\\[[\\w.@" + CJK + "\\[\\]-]*\\]|[\\w.@" + CJK + "-]*)[\\\\/]?" +
    "|(?<![A-Za-z0-9_." + CJK + "-])[A-Za-z0-9_." + CJK + "-]+\\.(?:" + BARE_FILE_EXTS + ")\\b)",
    "gu"
  );
  const t = text == null ? "" : String(text);
  const seen = new Set();
  const out = [];
  const push = (cand) => {
    if (cand.path.length >= 3 && !seen.has(cand.path)) {
      seen.add(cand.path);
      out.push(cand);
    }
  };
  for (const m of t.matchAll(re)) push(normalizeExtractedPath(m[0]));
  // Lenient extras appended after strict — the caller probes existence (/api/files),
  // so false positives cost one 404 probe and never surface a wrong button.
  for (const cand of extractLenient(t)) push(cand);
  return out;
}

// ── lenient second pass: spaces / fullwidth punctuation inside file names ──┐
// Strict char classes ([\w.@CJK-]) hold no spaces and no fullwidth punctuation, yet
// CJK-workflow file names frequently contain both ("电池二维码（对齐版）-对齐说明.md",  // cjk-ok
// "安装记录 v2.md", "notes (1).pdf"). Strict extraction therefore truncates at the  // cjk-ok
// first such char ("docs/…/电池二维码" + "-对齐说明.md") and every fragment probe 404s —  // cjk-ok
// the file row silently disappears. The lenient pass runs AFTER strict (strict output
// stays first → zero regression) and appends whole-name candidates. Space-allowing
// tails greedily swallow prose, so three guards keep the candidate pool lean:
//   - trim + resume: the greedy window ends at the LAST dot, so prose between two real
//     names ("a.md 和 b.md") lands in one match. Cut at the first interior whitelisted  // cjk-ok
//     extension and keep scanning the remainder — multiple names peel off one by one.
//   - bare names only match whitelisted extensions: version strings ("version v1.2")
//     stay unrecognized, same rule as the strict bare branch.
//   - noise shapes rejected wholesale: "." + separator past the leading anchor and
//     whitespace glued to a separator ("extensions/ 和 ./client", "docs / x.md") are  // cjk-ok
//     prose the window swept in, never real file names.
// Known gaps, kept out on purpose:
//   - directory segments with spaces ("D:/Program Files/…", "我的 文档/x.md") — spacey  // cjk-ok
//     segment iteration needs leading-junk stripping and opens a much wider false-positive
//     window; strict directory behavior is unchanged. Prefixed CJK spacey names
//     ("docs/安装记录 v2.md") ARE covered by branch 1, which is the common AI format.  // cjk-ok
//   - bare CJK spacey names ("安装记录 v2.md", no directory prefix) — a CJK tail start  // cjk-ok
//     makes "和 a.md" prose glue indistinguishable from a real name; branch 2 therefore  // cjk-ok
//     requires an ASCII first char.
const LENIENT_TAIL_EXTRA =
  " \\u3000.,;:!?'\"()[\\]{}~^$\u00b7\u30fb\u3001\u3002\u300a-\u300f\u2013\u2014\u2018\u2019\u201c\u201d\u2026\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f\uff3b\uff3d\uff5b\uff5d";
const LENIENT_REST = "[\\w.@" + CJK + LENIENT_TAIL_EXTRA + "-]*";
// Branch 1: strict directory segments + one spacey final name, any extension (strict
// branch 1 semantics). The tail's first char stays in the strict class — "docs/ 下的  // cjk-ok
// x.md" prose shapes cannot match. No "/" in the tail — spacey directory segments are
// out of scope. Branch 2: spacey bare file name, ASCII first char, whitelisted
// extension only (version strings and CJK-glue excluded).
const LENIENT_RE = new RegExp(
  "(?:" + PATH_SEG + "+[\\w.@" + CJK + "-]" + LENIENT_REST + "\\.\\w+" +
  "|(?<![A-Za-z0-9_." + CJK + "-])[A-Za-z0-9_.]" + LENIENT_REST + "\\.(?:" + BARE_FILE_EXTS + ")\\b)",
  "gu"
);
const COMMON_EXT_SET = new Set(BARE_FILE_EXTS.split("|"));

/** First interior cut point of a greedy lenient match (slice end, or -1): a dot-token
 *  that does NOT sit at the match end and whose extension is whitelisted; pure-digit
 *  tokens ("v1.2" version parts) only cut when a later dot-token follows
 *  ("docs/v1.2 和 docs/x.md" → "docs/v1.2" + rescan). The final ext is the anchor of  // cjk-ok
 *  the greedy match, never a cut point. */
function lenientTrimCut(m) {
  const marks = [...m.matchAll(/[.][A-Za-z0-9][A-Za-z0-9]{0,11}/g)];
  for (let k = 0; k < marks.length; k++) {
    const end = marks[k].index + marks[k][0].length;
    if (end >= m.length) continue;
    const ext = marks[k][0].slice(1).toLowerCase();
    if (COMMON_EXT_SET.has(ext) || (/^\d+$/.test(ext) && k < marks.length - 1)) return end;
  }
  return -1;
}

/** Wholesale noise rejection: "." glued to a separator beyond the leading anchor, or
 *  whitespace glued to a separator — prose shapes a space-allowing tail sweeps in. */
function lenientNoise(m) {
  const body = m.replace(/^(?:~[\\/]|[A-Za-z]:[\\/]|[\\/]{2}|\.[\\/]|\/[A-Za-z][\\/])/, "");
  return /\.[\\/]/.test(body) || /\s[\\/]/.test(m);
}

/** Iterative lenient scan: match → (noise? drop whole match) → (interior whitelist ext?
 *  cut there) → push candidate → resume from the cut/next char. The resume-from-cut is
 *  what peels "docs/my file.md 和 docs/other sp.md" into both names. Bounded iterations.  // cjk-ok
 *  Lenient matches always end at an extension → never directories (isDir false). */
function extractLenient(text) {
  const out = [];
  let rest = text;
  for (let guard = 0; guard < 12 && rest.length; guard++) {
    LENIENT_RE.lastIndex = 0;
    const m = LENIENT_RE.exec(rest);
    if (!m) break;
    if (lenientNoise(m[0])) {
      rest = rest.slice(m.index + m[0].length);
      continue;
    }
    let cand = m[0];
    let used = cand.length;
    const cut = lenientTrimCut(cand);
    if (cut > 0) {
      cand = cand.slice(0, cut);
      used = cut;
    }
    const norm = normalizeExtractedPath(cand);
    if (norm.path.length >= 3 && !norm.isDir) out.push({ path: norm.path, isDir: false });
    rest = rest.slice(m.index + used);
  }
  return out;
}

// ── message-level directory context (dir hints) ──
// A message often names a directory once (screenshot folder, code-block path) and then
// refers to its files by bare name in a table or list. cwd-based resolution 404s for
// those names; the directory mentioned in the same message is the strongest available
// search base. Both helpers are pure: extraction reuses extractFilePaths, existence
// probing stays in the client (only real directories become hints).

/**
 * Directory hints from extracted path candidates, in appearance order:
 *  - trailing-separator dirs (isDir) count as themselves (highest confidence);
 *  - file paths contribute their dirname (a sibling file may be named bare later);
 *  - extensionless paths may be dirs and count as themselves (the probe decides).
 * Bare file names (no separator) and root-ish paths are dropped; duplicates keep
 * their first position. Backslashes are normalized to / (Windows messages).
 */
export function dirHintsFromPaths(cands) {
  const out = [];
  const seen = new Set();
  const push = (p) => {
    const q = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!q || q === "." || q === "~" || /^[A-Za-z]:$/.test(q)) return;
    if (seen.has(q)) return;
    seen.add(q);
    out.push(q);
  };
  for (const c of Array.isArray(cands) ? cands : []) {
    if (!c || typeof c.path !== "string" || !c.path) continue;
    const p = c.path.replace(/\\/g, "/"); // Windows messages: one separator form for dirname/dedup
    if (c.isDir) { push(p); continue; }
    const base = p.split("/").pop() || "";
    if (/\.[A-Za-z0-9]+$/.test(base)) {
      const cut = p.lastIndexOf("/");
      if (cut > 0) push(p.slice(0, cut)); // "D:/a/b.md" -> "D:/a"; "/x.md" has no base
    } else {
      push(p); // extensionless: maybe a directory
    }
  }
  return out;
}

/**
 * Candidate paths for one relative file reference against probed directory hints
 * (order preserved, deduped, trailing slashes stripped). Absolute, home-anchored,
 * drive-letter and UNC references are already located on their own -> [].
 */
export function candidatesFromDirHints(relPath, dirs) {
  if (!Array.isArray(dirs) || !dirs.length) return [];
  let rel = String(relPath || "").replace(/\\/g, "/");
  if (!rel || rel.startsWith("/") || rel.startsWith("~/") || /^[a-zA-Z]:[\\/]/.test(rel)) return [];
  if (rel.startsWith("./")) rel = rel.slice(2);
  if (!rel) return [];
  const out = [];
  const seen = new Set();
  for (const d of dirs) {
    const base = String(d || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!base) continue;
    const cand = base + "/" + rel;
    if (seen.has(cand)) continue;
    seen.add(cand);
    out.push(cand);
  }
  return out;
}
