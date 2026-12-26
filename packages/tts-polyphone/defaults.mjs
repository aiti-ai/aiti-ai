// DEFAULT_RULES — curated defaults, hand-reviewed (see README "Data sources").
//
// Semantics: rules rewrite synthesis input ONLY; callers must keep displayed text separate.
// Stand-in characters are same-sound AND same-tone homophones, so a rule stays harmless even
// when the engine already pronounces the original correctly (audio is identical).
//
// Order matters: literal word rules first (most specific), then context-anchored regex rules.
// Each rule sees the previous rule's output.
//
// Verification status for the batch marked "engine-verified": every stand-in was round-tripped
// through Edge TTS -> xfyun ASR and transcribed back to the intended word. Dictionaries disagree
// on a few rare characters (see EXPERIMENTAL_RULES); those stay out of the default table.

/**
 * @type {PolyphoneRule[]}
 */
export const DEFAULT_RULES = [
  // ── literal word rules (curated from data/ sources; tests lock each stand-in reading) ──
  { from: "老本行", to: "老本航", note: "hang2 (azure lexicon)" },
  { from: "布行", to: "布航", note: "hang2 (azure lexicon)" },
  { from: "干一行爱一行", to: "干一航爱一航", note: "hang2 (azure lexicon)" },
  // standalone "行了" (that's enough) reads xíng — only after punctuation/line start; // cjk-ok
  // bare 行了 would misread 懂行了/几行了 (háng) — regression-locked in tests; // cjk-ok
  // "\\n" stays a regex-level escape (a real LF breaks Java character classes)
  { from: "(?<![^\\n，。；！？,.!?;:])行了", to: "形了", regex: true, note: "xing2 (azure lexicon; punctuated standalone only)" },
  { from: "还口", to: "环口", note: "huan2 (azure lexicon)" },
  { from: "重复", to: "崇复", note: "chong2 (azure lexicon)" },
  { from: "湖泊", to: "湖坡", note: "po1 (paddle dict)" },
  { from: "地壳", to: "地峭", note: "qiao4 (paddle dict)" },
  { from: "曝光", to: "爆光", note: "bao4 (paddle dict)" },
  { from: "对称", to: "对衬", note: "chen4 (paddle dict)" },
  { from: "刹车", to: "杀车", note: "sha1 (paddle dict)" },
  { from: "朝鲜", to: "朝显", note: "xian3 (paddle dict)" },
  { from: "中标", to: "众标", note: "zhong4 (paddle dict)" },
  { from: "抗住", to: "扛住", note: "kang2 — stand-in 扛 (paddle dict)" },
  { from: "弹力", to: "谈力", note: "tan2 (paddle dict)" },

  // ── literal batch: engine-verified (Edge TTS -> xfyun ASR round trip) ────────────
  // Each entry: original -> stand-in, same syllable AND same tone at the replaced position.
  // Longest/most specific keys come first so shorter keys cannot pre-empt them.
  { from: "口供", to: "口贡", note: "gong4 — stand-in 贡; verified" },
  { from: "柏树", to: "百树", note: "bai3 — stand-in 百; verified" },
  { from: "圈养", to: "眷养", note: "juan4 — stand-in 眷; verified" },
  { from: "三更半夜", to: "三耕半夜", note: "geng1 — stand-in 耕; verified" },
  { from: "半夜三更", to: "半夜三耕", note: "geng1 — stand-in 耕; verified" },
  { from: "三更", to: "三耕", note: "geng1 — night watch; verified" },
  { from: "打更", to: "打耕", note: "geng1 — night watchman; verified" },
  { from: "似的", to: "是的", note: "shi4 — the only 似 shi4 word; verified" },
  { from: "削弱", to: "薛弱", note: "xue1 — stand-in 薛; verified" },
  { from: "削减", to: "薛减", note: "xue1 — stand-in 薛; verified" },
  { from: "游说", to: "游税", note: "shui4 — stand-in 税; verified" },
  { from: "提防", to: "低防", note: "di1 — stand-in 低; verified" },
  { from: "埋怨", to: "蛮怨", note: "man2 — stand-in 蛮; verified" },
  { from: "记载", to: "记宰", note: "zai3 — stand-in 宰; verified" },
  { from: "露馅", to: "漏馅", note: "lou4 — stand-in 漏; verified" },
  { from: "称心", to: "趁心", note: "chen4 — stand-in 趁; verified" },
  { from: "称职", to: "趁职", note: "chen4 — stand-in 趁; verified" },
  { from: "扇动", to: "煽动", note: "shan1 — stand-in 煽; verified" },
  { from: "自传", to: "自撰", note: "zhuan4 — stand-in 撰; verified" },
  { from: "传记", to: "撰记", note: "zhuan4 — stand-in 撰; verified" },
  { from: "混水摸鱼", to: "浑水摸鱼", note: "hun2 — existing variant spelling; verified" },
  { from: "反省", to: "反醒", note: "xing3 — stand-in 醒; verified" },
  { from: "执着", to: "执卓", note: "zhuo2 — stand-in 卓; verified" },
  { from: "着手", to: "卓手", note: "zhuo2 — stand-in 卓; verified" },
  { from: "着想", to: "卓想", note: "zhuo2 — stand-in 卓; verified" },
  { from: "落枕", to: "涝枕", note: "lao4 — stand-in 涝; verified" },
  { from: "星宿", to: "星秀", note: "xiu4 — stand-in 秀; verified" },
  { from: "乳臭", to: "乳秀", note: "xiu4 — stand-in 秀; verified" },
  { from: "心宽体胖", to: "心宽体盘", note: "pan2 — stand-in 盘; verified" },
  { from: "图穷匕见", to: "图穷匕现", note: "xian4 — existing variant spelling; verified" },
  { from: "鲜为人知", to: "显为人知", note: "xian3 — stand-in 显; verified" },
  { from: "鲜有", to: "显有", note: "xian3 — stand-in 显; verified" },
  { from: "中奖", to: "众奖", note: "zhong4 — stand-in 众; verified" },
  { from: "中签", to: "众签", note: "zhong4 — stand-in 众; verified" },
  { from: "中暑", to: "众暑", note: "zhong4 — stand-in 众; verified" },
  { from: "倔强", to: "倔酱", note: "jiang4 — stand-in 酱 (匠 has the same sound; 将 is polyphonic so it is avoided); verified" },
  { from: "供给", to: "供挤", note: "ji3 — stand-in 挤; verified" },
  { from: "给予", to: "挤雨", note: "ji3 yu3 — stand-ins 挤/雨; verified" },
  { from: "授予", to: "授雨", note: "yu3 — stand-in 雨; verified" },
  { from: "赋予", to: "赋雨", note: "yu3 — stand-in 雨; verified" },
  { from: "予以", to: "雨以", note: "yu3 — stand-in 雨; verified" },
  { from: "粘贴", to: "沾贴", note: "zhan1 — stand-in 沾; verified" },
  { from: "粘连", to: "沾连", note: "zhan1 — stand-in 沾; verified" },
  { from: "粘膜", to: "黏膜", note: "nian2 — standard variant 黏; verified" },
  { from: "粘稠", to: "黏稠", note: "nian2 — standard variant 黏; verified" },
  { from: "踏实", to: "塌实", note: "ta1 — stand-in 塌; verified" },
  { from: "囤货", to: "屯货", note: "tun2 — stand-in 屯; verified" },
  { from: "煞风景", to: "杀风景", note: "sha1 — stand-in 杀; verified" },
  { from: "和面", to: "活面", note: "huo2 — stand-in 活; verified" },
  { from: "舌苔", to: "舌胎", note: "tai1 — stand-in 胎; verified" },
  { from: "彷徨", to: "旁徨", note: "pang2 — stand-in 旁; verified" },
  { from: "磅礴", to: "旁礴", note: "pang2 — stand-in 旁; verified" },
  { from: "半身不遂", to: "半身不随", note: "sui2 — stand-in 随; verified" },
  { from: "便秘", to: "便闭", note: "bi4 — stand-in 闭; verified" },
  { from: "秘鲁", to: "闭鲁", note: "bi4 — country name; stand-in 闭; verified" },
  { from: "症结", to: "征结", note: "zheng1 — stand-in 征; verified" },
  { from: "引吭高歌", to: "引航高歌", note: "hang2 — stand-in 航; verified" },
  { from: "一叶扁舟", to: "一叶翩舟", note: "pian1 — stand-in 翩; verified" },
  { from: "压轴", to: "压骤", note: "zhou4 — stand-in 骤; verified" },
  { from: "拘泥", to: "拘腻", note: "ni4 — stand-in 腻; verified" },

  // ── literal batch: common polyphones, no stand-in aesthetic constraint ──────────
  { from: "挣扎", to: "挣闸", note: "zha2 — stand-in 闸; verified" },
  { from: "油炸", to: "油闸", note: "zha2 — stand-in 闸; verified" },
  { from: "炸酱", to: "闸酱", note: "zha2 — stand-in 闸; verified" },
  { from: "应用", to: "映用", note: "ying4 — stand-in 映; verified" },
  { from: "应聘", to: "映聘", note: "ying4 — stand-in 映; verified" },
  { from: "琢磨", to: "昨磨", note: "zuo2 — ponder sense (carve sense reads zhuo2; rare in prose); verified" },
  { from: "蒙古", to: "猛古", note: "meng3 — stand-in 猛; verified" },
  { from: "宝藏", to: "宝葬", note: "zang4 — stand-in 葬; verified" },
  { from: "西藏", to: "西葬", note: "zang4 — stand-in 葬; verified" },
  { from: "会计", to: "快计", note: "kuai4 — stand-in 快; verified" },
  { from: "恐吓", to: "恐贺", note: "he4 — stand-in 贺; verified" },
  { from: "恫吓", to: "恫贺", note: "he4 — stand-in 贺; verified" },
  { from: "蚂蚱", to: "骂蚱", note: "ma4 — stand-in 骂; verified" },
  { from: "占卜", to: "沾卜", note: "zhan1 — stand-in 沾; verified" },
  { from: "占星", to: "沾星", note: "zhan1 — stand-in 沾; verified" },
  { from: "作料", to: "昨料", note: "zuo2 — stand-in 昨; verified" },
  { from: "膀胱", to: "旁胱", note: "pang2 — stand-in 旁; verified" },
  { from: "畜牧", to: "蓄牧", note: "xu4 — stand-in 蓄; verified" },
  { from: "畜产", to: "蓄产", note: "xu4 — stand-in 蓄; verified" },
  { from: "负荷", to: "负贺", note: "he4 — stand-in 贺; verified" },
  { from: "载荷", to: "载贺", note: "he4 — stand-in 贺; verified" },
  { from: "长吁短叹", to: "长虚短叹", note: "xu1 — stand-in 虚; verified" },
  { from: "气喘吁吁", to: "气喘虚虚", note: "xu1 — stand-in 虚; verified" },
  { from: "翘尾巴", to: "俏尾巴", note: "qiao4 — stand-in 俏; verified" },
  { from: "撒谎", to: "洒谎", note: "sa3 — stand-in 洒; verified" },
  { from: "撒野", to: "洒野", note: "sa3 — stand-in 洒; verified" },
  { from: "撒娇", to: "洒娇", note: "sa3 — stand-in 洒; verified" },
  { from: "咀嚼", to: "咀决", note: "jue2 — stand-in 决; verified" },
  { from: "坦率", to: "坦帅", note: "shuai4 — stand-in 帅; verified" },
  { from: "直率", to: "直帅", note: "shuai4 — stand-in 帅; verified" },
  { from: "轻率", to: "轻帅", note: "shuai4 — stand-in 帅; verified" },
  { from: "草率", to: "草帅", note: "shuai4 — stand-in 帅; verified" },
  { from: "隽永", to: "倦永", note: "juan4 — stand-in 倦; verified" },
  { from: "骨碌", to: "姑碌", note: "gu1 — stand-in 姑; verified" },
  { from: "拓片", to: "踏片", note: "ta4 — stand-in 踏; verified" },
  { from: "拓本", to: "踏本", note: "ta4 — stand-in 踏; verified" },
  { from: "袅娜", to: "袅挪", note: "nuo2 — stand-in 挪; verified" },
  { from: "虚与委蛇", to: "虚与委仪", note: "yi2 — stand-in 仪; verified" },
  { from: "巷道", to: "沆道", note: "hang4 — mining tunnel; stand-in 沆; verified" },
  { from: "字帖", to: "字餮", note: "tie4 — stand-in 餮; verified" },
  { from: "碑帖", to: "碑餮", note: "tie4 — stand-in 餮; verified" },
  { from: "作坊", to: "嘬坊", note: "zuo1 — stand-in 嘬; verified" },
  { from: "阿胶", to: "婀胶", note: "e1 — stand-in 婀; verified" },
  { from: "阿谀", to: "婀谀", note: "e1 — stand-in 婀; verified" },
  { from: "刚正不阿", to: "刚正不婀", note: "e1 — stand-in 婀; verified" },
  { from: "怀揣", to: "怀搋", note: "chuai1 — stand-in 搋; verified" },
  { from: "温情脉脉", to: "温情莫莫", note: "mo4 — stand-in 莫; verified" },
  { from: "脉脉", to: "莫莫", note: "mo4 — the only 脉 mo4 word; verified" },
  { from: "一曝十寒", to: "一瀑十寒", note: "pu4 — stand-in 瀑; verified" },
  { from: "剥皮", to: "胞皮", note: "bao1 — stand-in 胞 (包 avoided: collides with a vulgar homograph); verified" },
  { from: "薄片", to: "雹片", note: "bao2 — stand-in 雹; verified" },
  { from: "薄脆", to: "雹脆", note: "bao2 — stand-in 雹; verified" },
  { from: "挑拨", to: "窕拨", note: "tiao3 — stand-in 窕; verified" },
  { from: "挑衅", to: "窕衅", note: "tiao3 — stand-in 窕; verified" },
  { from: "钻空子", to: "躜空子", note: "zuan1 — stand-in 躜; verified" },
  { from: "钻研", to: "躜研", note: "zuan1 — stand-in 躜; verified" },
  { from: "钻营", to: "躜营", note: "zuan1 — stand-in 躜; verified" },

  // ── literal batch: háng compounds, Edge voice-matrix verified (2026-12-06) ──────
  // Every word below was proven misread (xíng) by waveform RMSE between the original and
  // its stand-in rewrite (航 is unambiguously háng: RMSE ~0 = engine already said háng, // cjk-ok
  // >0.01 = engine said something else). Words the engines already read right (下一行/ // cjk-ok
  // 上一行/空行/首行/本行/每行/逐行/跨行/几行/内行/外行/在行/行话/各行业/各行各业) stay out // cjk-ok
  // per the observed-misreads-only policy; 状态行 tested correct on the five Edge voices but // cjk-ok
  // was reported misread in the field (local engines / other contexts) — kept for safety. // cjk-ok
  { from: "状态行", to: "状态航", note: "hang2 — status line; user-observed misread; verified" },
  { from: "命令行", to: "命令航", note: "hang2 — command line; verified" },
  { from: "换行", to: "换航", note: "hang2 — line break; verified" },
  { from: "当前行", to: "当前航", note: "hang2 — current line; verified" },
  { from: "末行", to: "末航", note: "hang2 — last line; verified" },
  { from: "标题行", to: "标题航", note: "hang2 — title row; verified" },
  { from: "表头行", to: "表头航", note: "hang2 — header row; verified" },
  { from: "提示行", to: "提示航", note: "hang2 — hint/prompt line; verified" },
  { from: "整行", to: "整航", note: "hang2 — whole line; verified" },
  { from: "双行", to: "双航", note: "hang2 — two lines; verified" },
  { from: "行内", to: "航内", note: "hang2 — inline/in-trade; verified" },
  { from: "分行", to: "分航", note: "hang2 — wrap to new line / bank branch; verified" },
  { from: "该行", to: "该航", note: "hang2 — said line; verified" },
  { from: "多行", to: "多航", note: "hang2 — multi-line; verified" },
  { from: "前几行", to: "前几航", note: "hang2 — first few lines; verified" },
  { from: "头几行", to: "头几航", note: "hang2 — first few lines; verified" },
  { from: "行列式", to: "航列式", note: "hang2 — math determinant; verified" },
  { from: "行向量", to: "航向量", note: "hang2 — math row vector; verified" },
  { from: "行情", to: "航情", note: "hang2 — market quotes; verified" },
  { from: "懂行", to: "懂航", note: "hang2 — know the trade; verified" },
  { from: "改行", to: "改航", note: "hang2 — change trades; verified" },
  { from: "转行", to: "转航", note: "hang2 — change trades; verified" },
  { from: "行家", to: "航家", note: "hang2 — expert of a trade; verified" },
  { from: "行当", to: "航当", note: "hang2 — trade/profession; verified" },
  { from: "行规", to: "航规", note: "hang2 — trade rules; verified" },
  // batch 2 (2026-12-06, same voice-matrix verification)
  { from: "行长", to: "航长", note: "hang2 — bank president; verified" },
  { from: "行市", to: "航市", note: "hang2 — market price; verified" },
  { from: "行伍", to: "航伍", note: "hang2 — army ranks; verified" },
  { from: "两行清泪", to: "两航清泪", note: "hang2 — two streaks of tears (poetry); verified" },
  { from: "断行", to: "断航", note: "hang2 — line break; verified" },
  { from: "商行", to: "商航", note: "hang2 — commercial firm; verified" },
  { from: "拍卖行", to: "拍卖航", note: "hang2 — auction house; verified" },
  { from: "五金行", to: "五金航", note: "hang2 — hardware store; verified" },
  { from: "行行出状元", to: "航航出状元", note: "hang2 hang2 — every trade has its master; verified" },

  // ── literal batch: proper nouns / names / archaic (opt-in domain layer) ────────
  { from: "鸭绿江", to: "鸭路江", note: "lu4 — river name; stand-in 路; verified" },
  { from: "蚌埠", to: "泵埠", note: "beng4 — city name; stand-in 泵; verified" },
  { from: "秦桧", to: "秦慧", note: "hui4 — person name; stand-in 慧; verified" },
  { from: "阿房宫", to: "婀旁宫", note: "e1 pang2 — palace name; stand-ins 婀/旁; verified" },
  { from: "干将", to: "干匠", note: "jiang4 — sword/person name; stand-in 匠; verified" },
  { from: "论语", to: "轮语", note: "lun2 — the only 论 lun2 word; verified" },
  { from: "可汗", to: "克汗", note: "ke4 — title; stand-in 克; verified" },
  { from: "燕京", to: "烟京", note: "yan1 — place name; stand-in 烟; verified" },
  { from: "道长", to: "道掌", note: "zhang3 — title; stand-in 掌; verified" },
  { from: "长老", to: "掌老", note: "zhang3 — title; stand-in 掌; verified" },
  { from: "朱重八", to: "朱崇八", note: "chong2 — person name; stand-in 崇; verified" },
  { from: "李善长", to: "李善尝", note: "chang2 — person name; stand-in 尝; verified" },

  // ── 行 háng/xíng context rules: row/line readings need an anchor; generic xíng words // cjk-ok
  //    like 执行/银行/行李 must never match (the anchors below exclude them and // cjk-ok
  //    test/polyphone.test.mjs covers the negatives) ── // cjk-ok
  {
    // "一行代码/每行文本/这行日志..." — count/demonstrative before 行 + line-like noun // cjk-ok
    // 这/那/哪 anchors are safe here because the noun lookahead guarantees the line sense // cjk-ok
    // ("这行不通" has no noun after 行 and must stay xíng) // cjk-ok
    from: "(?<=[0-9０-９零〇一二两三四五六七八九十百千万亿每单多首末该逐这那哪])行(?=(代码|命令|日志|配置|文本|注释|说明|脚本|样式|规则|数据|程序|数字|函数|内容|诗))",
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
    // "约3行，/共十行。/占了几行。" — sentence-final line counts // cjk-ok
    from: "([0-9０-９零〇一二两三四五六七八九十百千万亿几]+)\\s*行(?=[，。；、！？.!,;\\n]|$)",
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
    from: "行(?=(数|号|间距|距|首|尾|高|宽|间))",
    to: "航",
    regex: true,
    note: "hang2 — structural 行X words",
  },
  {
    // table/UI rows: 选中行/折叠行/高亮行/汇总行/合计行/明细行/记录行/数据行/表格行 — all háng; // cjk-ok
    // 行程 (itinerary, xíng) is excluded via (?!程) so 记录行程/汇总行程 stay untouched // cjk-ok
    from: "(?<=(选中|折叠|高亮|汇总|合计|明细|记录|数据|表格))行(?!程)",
    to: "航",
    regex: true,
    note: "hang2 — table/UI row compounds; itinerary 行程 excluded",
  },
  {
    // 上面几行/下面几行/上几行/下几行 — a few lines above/below, always háng // cjk-ok
    from: "(?<=[上下面])几行",
    to: "几航",
    regex: true,
    note: "hang2 — a few lines above/below",
  },
  {
    // 隔行如隔山/隔行扫描 — cross-trade / interlaced, always háng // cjk-ok
    from: "(?<=隔)行",
    to: "航",
    regex: true,
    note: "hang2 — 隔行 cross-trade / interlaced",
  },
  {
    // 单行 (single-line UI sense) reads háng; 单行道/单行线 (one-way street) and 单行本 // cjk-ok
    // (separate edition) are the xíng exceptions and must stay untouched
    from: "单行(?!道|线|本)",
    to: "单航",
    regex: true,
    note: "hang2 — single-line sense; street/book senses stay xíng",
  },

  // ── context rules for the other pervasive pairs ────────────────────────────────
  {
    // 重启/重试/重置/重新/重写/重载/重构... — chóng (again), never zhòng (heavy) // cjk-ok
    from: "重(?=(启|试|置|新|命名|装|连|跑|发|播|编|写|载|组|建|申|阳|合|叠|来|温|演|开|构|整|传|定向|排|算|读|录|制|述))",
    to: "崇",
    regex: true,
    note: "chong2 — re- prefix words; zhòng words (重要/重量/严重) never match",
  },
  {
    // 转载/连载/刊载/登载 — zǎi (recorded/published); 下载 stays zài // cjk-ok
    from: "(?<=转|连|刊|登)载",
    to: "宰",
    regex: true,
    note: "zai3 — published-in-serial words; 下载 zài excluded",
  },
  {
    // 露面/露脸/露一手/露怯 — lòu (colloquial reveal) // cjk-ok
    from: "露(?=(出马脚|马脚|面|脸|一手|怯|风|富|相|底))",    to: "漏",
    regex: true,
    note: "lou4 — colloquial reveal words; 露水/露天 lù untouched",
  },
  {
    // 一场雨/一场大战/一场虚惊 — 场 cháng as event measure word // cjk-ok
    from: "(?<=[0-9０-９零〇一二两三四五六七八九十百千几每这那])场(?=(大雨|大雪|暴雨|雨|雪|梦|空|大风|大战|虚惊|热闹|风波|官司|病|哭|闹|戏|硬仗|好戏))",    to: "常",
    regex: true,
    note: "chang2 — event measure word; 市场/广场 chǎng untouched",
  },
  {
    // 一幢楼/两幢房子 — 幢 zhuàng as building measure word // cjk-ok
    from: "(?<=[0-9０-９零〇一二两三四五六七八九十百千几每这那])幢",
    to: "撞",
    regex: true,
    note: "zhuang4 — building measure word",
  },

  // ── brand names ───────────────────────────────────────────────────────────────
  {
    // aiti reads a-ti (啊替). The leading ASCII letter is captured and put back, and // cjk-ok
    // the trailing side is a lookahead, so English words ("waiting") never match.
    from: "(^|[^A-Za-z])aiti(?=[^A-Za-z]|$)",
    to: "$1啊替",
    regex: true,
    note: "brand name; reads a-ti",
  },
  {
    from: "(^|[^A-Za-z])AITI(?=[^A-Za-z]|$)",
    to: "$1啊替",
    regex: true,
    note: "brand name (uppercase); reads a-ti",
  },
];

/**
 * EXPERIMENTAL_RULES — not part of the defaults; enable explicitly.
 *
 * These stand-ins were verified acoustically on Edge (F0 contour matches the target tone) but a
 * mainstream dictionary lists a different reading for the stand-in character, so engines with a
 * weaker G2P lexicon may mispronounce them. Enable per project after testing your own engine:
 *   applyPolyphone(text, { rules: EXPERIMENTAL_RULES })
 *
 * @type {PolyphoneRule[]}
 */
export const EXPERIMENTAL_RULES = [
  // 拤: dictionaries give qiá (2nd tone) while 卡 needs qiǎ (3rd). Edge renders the low-dipping // cjk-ok
  // contour of 卡 in context and ASR hears 关卡, but the tone differs on paper. // cjk-ok
  { from: "关卡", to: "关拤", note: "qia3 — stand-in 拤 (dict: qiá); Edge-verified only" },
  { from: "卡壳", to: "拤壳", note: "qia3 — stand-in 拤 (dict: qiá); Edge-verified only" },
  // 啈: dictionaries give hēng while 横 reads hèng. Edge renders a falling 4th tone that matches // cjk-ok
  // 蛮横 exactly. Rare character — risky on engines without a full G2P lexicon. // cjk-ok
  { from: "蛮横", to: "蛮啈", note: "heng4 — stand-in 啈 (dict: hēng); Edge-verified only" },
  { from: "横祸", to: "啈祸", note: "heng4 — stand-in 啈 (dict: hēng); Edge-verified only" },
  { from: "横财", to: "啈财", note: "heng4 — stand-in 啈 (dict: hēng); Edge-verified only" },
];
