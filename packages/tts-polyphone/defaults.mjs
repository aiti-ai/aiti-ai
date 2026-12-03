// DEFAULT_RULES — curated defaults, hand-reviewed (see README "Data sources").
//
// Semantics: rules rewrite synthesis input ONLY; callers must keep displayed text separate.
// Stand-in characters are same-sound AND same-tone homophones, so a rule stays harmless even
// when the engine already pronounces the original correctly (audio is identical).
//
// Order matters: literal word rules first (most specific), then context-anchored regex rules
// for the pervasive 行 háng/xíng pair. Each rule sees the previous rule's output. // cjk-ok

/**
 * @type {PolyphoneRule[]}
 */
export const DEFAULT_RULES = [
  // ── literal word rules (curated from data/ sources; tests lock each stand-in reading) ──
  { from: "老本行", to: "老本航", note: "hang2 (azure lexicon)" },
  { from: "布行", to: "布航", note: "hang2 (azure lexicon)" },
  { from: "干一行爱一行", to: "干一航爱一航", note: "hang2 (azure lexicon)" },
  { from: "行了", to: "形了", note: "xing2 (azure lexicon)" },
  { from: "还口", to: "环口", note: "huan2 (azure lexicon)" },
  { from: "重复", to: "崇复", note: "chong2 (azure lexicon)" },
  { from: "湖泊", to: "湖坡", note: "po1 (paddle dict)" },
  { from: "地壳", to: "地峭", note: "qiao4 (paddle dict)" },
  { from: "曝光", to: "爆光", note: "bao4 (paddle dict)" },
  { from: "对称", to: "对衬", note: "chen4 (paddle dict)" },
  { from: "刹车", to: "杀车", note: "sha1 (paddle dict)" },
  { from: "朝鲜", to: "朝显", note: "xian3 (paddle dict)" },
  { from: "中标", to: "众标", note: "zhong4 (paddle dict)" },
  { from: "抗住", to: "扛住", note: "kang2 (paddle dict)" },
  { from: "弹力", to: "谈力", note: "tan2 (paddle dict)" },

  // ── 行 háng/xíng context rules (row/line readings need an anchor; generic xíng words // cjk-ok
  //    like 执行/银行/行李 must never match — the lookbehind/lookahead anchors below // cjk-ok
  //    exclude them; test/polyphone.test.mjs covers the negatives) ──
  {
    // "一行代码/每行文本/十行注释..." — counting word before 行 + noun of line-like content // cjk-ok
    from: "(?<=[0-9０-９零〇一二两三四五六七八九十百千万亿每单多首末该逐])行(?=(代码|命令|日志|配置|文本|注释|说明|脚本|样式|规则))",
    to: "航",
    regex: true,
    note: "hang2 — count/ordinal + line + line-like noun",
  },
  {
    // "一行人/一行人马/一行队伍" — a group of travelers reads xíng (the ONLY 一行 exception) // cjk-ok
    from: "一行(?=(人|人马|队伍))",
    to: "一形",
    regex: true,
    note: "xing2 — a group of people (the only exception)",
  },
  {
    // every other 一行 reads háng; 言-excluded for 一言一行 (xíng) // cjk-ok
    from: "(?<!言)一行",
    to: "一航",
    regex: true,
    note: "hang2 — 一行 default háng unless followed by people-words",
  },
  {
    // "第3行" — row/line number is always hang2 // cjk-ok
    from: "(?<=第)([0-9０-９零〇一二两三四五六七八九十百千万亿]+)\\s*行",
    to: "$1航",
    regex: true,
    note: "hang2 — 第N行 line reference (arabic + Chinese numerals)",
  },
  {
    // "约3行，/共十行。" — sentence-final line counts // cjk-ok
    from: "([0-9０-９零〇一二两三四五六七八九十百千万亿]+)\\s*行(?=[，。；、！？.!,;\\n]|$)",
    to: "$1航",
    regex: true,
    note: "hang2 — sentence-final N行 line count",
  },
  {
    // "3行4列/5 行 3 列" — table geometry // cjk-ok
    from: "行(?=\\s*[0-9０-９零〇一二两三四五六七八九十百千万亿]+\\s*列)",
    to: "航",
    regex: true,
    note: "hang2 — N行M列 table shape",
  },
  {
    // 行数/行号/行间距/行距/行首/行尾/行高/行宽 — all háng
    from: "行(?=(数|号|间距|距|首|尾|高|宽))",
    to: "航",
    regex: true,
    note: "hang2 — structural 行X words",
  },
];
