/**
 * aiti-app-center · app-registry —— 应用枚举与分类解析（纯逻辑层，零 JSX）。
 *
 * 数据源（全部现有注册表，新插件自动进列表）：
 *   - toolbar / commands（命令目录槽，dialogs 同型无渲染点）插槽条目（meta.onClick 可调，含懒扩展
 *     静态条目的物化转发）→ action/manage 卡
 *   - rightFileDock 插槽条目 + dialogs 白名单 → panel 卡（present 状态机打开）
 *   - manifest features（boolean 型）→ toggle 卡（extman ops API 切换 + 广播回灌）
 *
 * 分类（方案 §3，tag 式）：条目级（meta.category / 静态条目根 category）→ feature 级
 * （features[].category，toggle 卡）→ 扩展级（manifest 顶层 category）→ 覆盖表 → 默认 other。
 * 内部分类 id 出多语标签；其他值 = 自定义分类，原样展示。
 *
 * 定制（localStorage，客户端约定）：pi:app-center:pinned:v1（钉住序）/
 * pi:app-center:hidden:v1（隐藏）。形态自适应由数据推导：总数 ≤ FLAT_MODE_THRESHOLD 平铺；
 * 否则两段式，pinned 空 = 首次态（「更多」默认展开）。
 *
 * 视图分置（重构方案 docs/aiti-app-center-refactor-plan.md）：应用视图 = 可执行入口
 * （action/panel/manage），开关视图 = toggle 按扩展分组。钉住/隐藏只作用于应用视图，
 * 两个数组不再含 `toggle:*`；v1 残留由 pruneToggleIds() 一次性清洗。
 */

import { extNameFor, extDescriptionFor, featureLabelFor, featureDescriptionFor } from "@aiti-ai/ext-shared/ext-display-names";
import { typoMatch } from "@aiti-ai/ext-shared/typo-search";

export type AppKind = "action" | "panel" | "toggle" | "manage" | "widget";

export interface AppDescriptor {
  /** "action:<extId>:<itemId>" / "panel:…" / "toggle:<extId>:<featureId>" */
  id: string;
  kind: AppKind;
  /** 解析后的分类 id（内部分类 id 或自定义分类原文）。 */
  category: string;
  label: string;
  extId: string;
  extName?: string;
  /** 声明式图标（ExtUiItemIcon 三形态：{svg} / emoji 字符串 / "icons/*.svg" 相对路径）。 */
  icon?: string | { svg: string };
  keywords: string[];
  /** Cross-locale search spellings: every declared locale's label / feature label / extension display
   *  name (the Chinese spelling stays searchable while the UI runs in English). Display always uses
   *  `label`; these strings only widen the matchApp hay. */
  aliases?: string[];
  /** Pinyin index (from the extman server /status enrichment: "full-pinyin concatenated + initials"; used as search hay). */
  pinyin?: string;
  /** Toolbar-capable id (⋯→app-center plan, 2026-12-03): the host bar id this card can occupy —
   *  a declarative toolbar action card = its own composite id (`<extId>:<itemId>`); the same-label
   *  cross-kind dedupe winner inherits the dropped action card's composite id; builtin cards =
   *  the builtin id (assembled app-center side). Absent = not bar-capable (pure panel/manage/
   *  commands cards). The host's pinned segment consumes these via the api service's
   *  resolveBarItems(); AppCard pin semantics = common-first + bar-capable items jump to the
   *  front of the toolbar. */
  barId?: string;
  run: () => void;
  /** Skip the host notify (onItemRun) after run(): widget modal cards call the source
   *  extension's own dialog, which must stay usable while the sheet remains open below. */
  keepOpen?: boolean;
  /** toggle 卡当前态（boolean feature）。 */
  on?: boolean;
  /** toggle 卡的 feature 描述（开关视图行式副标题）。 */
  featureDescription?: string;
  /** 来源扩展版本（信息页）。 */
  extVersion?: string;
  /** 来源扩展描述（信息页；宿主 manifest 透传 = 入口声明优先、package.json 兜底）。 */
  extDescription?: string;
  /** 来源扩展级图标（开关视图分组头）。 */
  extIcon?: string | { svg: string };
  /** widget 卡活组件句柄（widget 融合方案 2026-12-03）：kind "widget" 的卡由 app-center cjk-ok
   *  组装时提供，AppCard 在 52px tile 内渲染它（renderSlot menu 形态的自绘按钮）—— cjk-ok
   *  icon 是活的（按钮/激活态/徽标都是真组件），不依赖静态声明。其它 kind 无此字段。 cjk-ok */
  render?: () => unknown;
}

  /** Internal categories (§3.1; declaration order = display order. i18n label = `cat.<id>`,
 *  provided by this extension's ui.i18n for zh-CN/en). host = host built-in button cards
 *  (pi-web.builtinApps service, assembled app-center side — buildApps' data sources do not
 *  include them, but the category order/label must resolve up front; 2026-12-03 plan). */
export const INTERNAL_CATEGORIES = ["host", "session", "code", "ai", "auto", "debug", "ui", "system", "other"] as const;
export type InternalCategoryId = (typeof INTERNAL_CATEGORIES)[number];
export const DEFAULT_CATEGORY: InternalCategoryId = "other";

/** 形态自适应阈值（§1.5，v3）：应用总数 ≤ 阈值 → 平铺全部；否则两段式。 */
export const FLAT_MODE_THRESHOLD = 12;

/** localStorage 键（客户端约定，与 dock 折叠/排序同级）。 */
export const PINNED_KEY = "pi:app-center:pinned:v1";
export const HIDDEN_KEY = "pi:app-center:hidden:v1";
/** 同 tab 定制变更广播（跨组件同步；跨 tab 走 storage 事件）。 */
export const APP_STORE_EVENT = "pi:app-center:store";

/* ── Override table (APP_OVERRIDES, plan §3.1): fallback category + keywords for extensions that
 *    have not declared their own yet. Precedence (each level overrides the one below): this table
 *    → extension-level `category` / `keywords` (manifest pass-through) → item-level
 *    `meta.category` / `meta.keywords`.
 *    ⚠ New extensions must self-declare (top-level `category` + `keywords` in index.ts, item-level
 *    `meta.keywords`). Never add keywords to this table again: it only covers extensions that have
 *    not been migrated yet, and entries retire as each one declares its own vocabulary. ── */
export const APP_OVERRIDES: Record<string, { category?: string; keywords?: string[] }> = {
  // session 会话与项目
  "session-manager": { category: "session", keywords: ["sessions", "会话"] },
  "aiti-folder": { category: "session", keywords: ["folder", "文件夹", "文件", "终端", "terminal"] },
  "aiti-draft-keeper": { category: "session", keywords: ["draft", "草稿"] },
  "aiti-recovery": { category: "session", keywords: ["recovery", "恢复"] },
  "aiti-session-cards": { category: "session", keywords: ["request", "请求卡"] },
  "aiti-quickstart": { category: "session", keywords: ["quickstart", "上手", "指南", "guide", "welcome"] },
  // code 代码与 Git
  "aiti-editor": { category: "code", keywords: ["editor", "编辑"] },
  "aiti-git-ops": { category: "code", keywords: ["git", "分支"] },
  "aiti-git-review": { category: "code", keywords: ["review", "审核", "diff"] },
  "aiti-git-history": { category: "code", keywords: ["git", "历史", "blame", "commit", "log", "history"] },
  "aiti-git-trace": { category: "code", keywords: ["trace", "改动"] },
  "aiti-ctx-meter": { category: "code", keywords: ["context", "上下文"] },
  // ai 模型与 AI
  "aiti-model-check": { category: "ai", keywords: ["model", "模型", "429"] },
  "aiti-model-wizard": { category: "ai", keywords: ["model", "聚合", "多 key"] },
  "aiti-provider-usage": { category: "ai", keywords: ["quota", "余额", "额度"] },
  "aiti-ai-usage": { category: "ai", keywords: ["usage", "用量"] },
  "aiti-ai-input": { category: "ai", keywords: ["usage", "用量"] },
  "aiti-prompts": { category: "ai", keywords: ["prompt", "提示词"] },
  "aiti-plan-first": { category: "ai", keywords: ["plan", "方案"] },
  "aiti-plan-review": { category: "ai", keywords: ["plan", "评审"] },
  "aiti-models-import": { category: "ai", keywords: ["models", "导入"] },
  // auto — automation & agents (aiti-ai-schedule now self-declares category+keywords; row retired)
  "aiti-subagents": { category: "auto", keywords: ["subagent", "子代理", "舰队"] },
  "aiti-agent-manager": { category: "auto", keywords: ["agent", "登录"] },
  "aiti-custom-agent": { category: "auto", keywords: ["agent", "自定义"] },
  "aiti-cmd": { category: "auto", keywords: ["terminal", "终端", "命令"] },
  "aiti-queue-keeper": { category: "auto", keywords: ["queue", "队列"] },
  "aiti-attach-agent": { category: "auto", keywords: ["bridge", "桥"] },
  // debug 调试与观测
  "aiti-devtools": { category: "debug", keywords: ["devtools", "调试", "注入"] },
  "aiti-debug-inject": { category: "debug", keywords: ["inject", "注入"] },
  "aiti-ui-env": { category: "debug", keywords: ["ui", "虚拟屏", "vnc"] },
  "aiti-testagent-native": { category: "debug", keywords: ["testagent-native", "tan", "native"] },
  "aiti-testagent": { category: "debug", keywords: ["java", "testagent"] },
  "aiti-cpu-meter": { category: "debug", keywords: ["cpu", "监控"] },
  "aiti-bridge-probe": { category: "debug", keywords: ["bridge", "探针"] },
  // ui 界面与阅读
  "aiti-float": { category: "ui", keywords: ["float", "浮窗"] },
  "aiti-msg-smart": { category: "ui", keywords: ["message", "消息"] },
  "aiti-msg-nav": { category: "ui", keywords: ["message", "导航"] },
  "aiti-msg-anchor": { category: "ui", keywords: ["message", "锚点"] },
  "aiti-word-docx-preview": { category: "ui", keywords: ["docx", "word"] },
  "aiti-word-superdoc": { category: "ui", keywords: ["docx", "word"] },
  "aiti-sheet-univer": { category: "ui", keywords: ["sheet", "表格"] },
  "aiti-onlyoffice": { category: "ui", keywords: ["office", "文档"] },
  "aiti-doc-center": { category: "ui", keywords: ["docs", "文档"] },
  "aiti-mail": { category: "ui", keywords: ["mail", "邮件"] },
  // system 系统与管理
  "aiti-extman": { category: "system", keywords: ["extensions", "扩展", "插件"] },
  "aiti-configs": { category: "system", keywords: ["backup", "配置", "备份"] },
  "aiti-backup": { category: "system", keywords: ["backup", "备份"] },
  "service-tunnels": { category: "system", keywords: ["ports", "端口", "隧道"] },
  "aiti-event-bus": { category: "system", keywords: ["event", "事件", "sse"] },
  "aiti-append-system": { category: "system", keywords: ["append", "系统提示词"] },
  "aiti-model-recent": { category: "system", keywords: ["recent", "最近"] },
  "aiti-crash-fatal": { category: "system", keywords: ["crash", "崩溃"] },
  "aiti-app-center": { category: "system", keywords: ["apps", "应用"] },
};

/** 分类解析链：条目级 → （toggle 卡的 feature 级在组装处先并成 itemLevel）→ 扩展级 → 覆盖表 → 默认。 */
export function resolveCategory(itemLevel: string | undefined, extLevel: string | undefined, extId: string): string {
  const v = (itemLevel && String(itemLevel).trim()) || (extLevel && String(extLevel).trim()) || APP_OVERRIDES[extId]?.category || DEFAULT_CATEGORY;
  return String(v).trim() || DEFAULT_CATEGORY;
}

/** Keyword list sanitizer: declared keywords are author-supplied data (a malformed string would be
 *  spread into single characters by `...`); only non-empty strings survive. */
function keywordList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string" && k.trim().length > 0) : [];
}

export function isInternalCategory(id: string): boolean {
  return (INTERNAL_CATEGORIES as readonly string[]).includes(id);
}

/** 分类展示名：内部分类走 i18n（`cat.<id>`），自定义分类原样。 */
export function categoryLabel(id: string, t: (key: string) => string): string {
  return isInternalCategory(id) ? t(`cat.${id}`) : id;
}

/** 分类排序键：内部分类按声明序（other 垫底语义由序保证），自定义按名称排其后。 */
export function categorySortKey(id: string): string {
  const idx = (INTERNAL_CATEGORIES as readonly string[]).indexOf(id);
  return idx >= 0 ? String(idx).padStart(2, "0") : `99${id}`;
}

/** 形态自适应（v3）：flat = 平铺全部；two-segment = 常用 + 更多。 */
export function viewMode(totalApps: number): "flat" | "two-segment" {
  return totalApps <= FLAT_MODE_THRESHOLD ? "flat" : "two-segment";
}

/** 「更多」默认收起的行数阈值（v3.2）：钉住区所需行数 ≥ 阈值才默认收起，不足则展开全部。
 *  宽度自适应——列数由容器内容宽按 auto-fill 网格推导（pinnedGridColumns），替代固定钉住数阈值。 */
export const MORE_COLLAPSE_PINNED_ROWS = 2;

/** 钉住卡片网格单列最小宽（px；app-center gridStyle 同源，勿单边改）。 */
export const PINNED_CARD_MIN = 64;
/** 钉住卡片网格列距（px；app-center gridStyle 同源，勿单边改）。 */
export const PINNED_COL_GAP = 6;

/** 钉住网格列数：与 gridStyle 的 auto-fill minmax(PINNED_CARD_MIN,1fr) + PINNED_COL_GAP 列距同源推导
 *  （CSS auto-fill 列数公式 floor((W+gap)/(min+gap))）；宽度未测得（≤0）按 1 列保守估计。 */
export function pinnedGridColumns(contentWidth: number): number {
  if (!(contentWidth > 0)) return 1;
  return Math.max(1, Math.floor((contentWidth + PINNED_COL_GAP) / (PINNED_CARD_MIN + PINNED_COL_GAP)));
}

/** 钉住区已占满的整行数（给定容器内容宽与钉住数；严格口径：末行未占满不计——floor，
 *  即钉住数 ≥ 2×列数才满两行）。 */
export function pinnedRowsNeeded(pinnedCount: number, contentWidth: number): number {
  return Math.floor(pinnedCount / pinnedGridColumns(contentWidth));
}

/** Search matching (same looseness as extman, aligned 2026-11-15): query tokenized by whitespace, per-token substring hit (AND)
 *  + concatenated looseness (qNorm strips spaces, fuwu suidao→fuwusuidao) + typo tolerance (typo-search OSA adaptive threshold).
 *  hay: label + extId + bilingual display names (central table en+zh, so Chinese words work in en mode too) + extName + keywords + pinyin
 *  (pinyin from the extman server /status enrichment, full-pinyin concatenated + initials). */
export function matchApp(app: { label: string; extId: string; extName?: string; keywords?: string[]; pinyin?: string; aliases?: string[] }, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [app.label, app.extId, app.extName ?? "", ...(app.keywords ?? []), ...(app.aliases ?? []), app.pinyin ?? ""].join("\n").toLowerCase();
  const qNorm = q.replace(/\s+/g, "");
  return q.split(/\s+/).every((tok) => hay.includes(tok))
    || (!!qNorm && hay.includes(qNorm))
    || typoMatch(q, hay)
    || (!!qNorm && typoMatch(qNorm, hay));
}

/* ── 钉住/隐藏存储（localStorage 单一事实源 + 变更事件/跨 tab 订阅；折叠键同范式）── */

function readIdList(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string");
  } catch { return []; }
}
function writeIdList(key: string, ids: string[]): void {
  try {
    if (ids.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(ids));
  } catch { /* ignore */ }
  try { window.dispatchEvent(new CustomEvent(APP_STORE_EVENT, { detail: { key } })); } catch { /* ignore */ }
}

export function readPinned(): string[] { return readIdList(PINNED_KEY); }
export function writePinned(ids: string[]): void { writeIdList(PINNED_KEY, [...new Set(ids)]); }
export function readHidden(): string[] { return readIdList(HIDDEN_KEY); }
export function writeHidden(ids: string[]): void { writeIdList(HIDDEN_KEY, [...new Set(ids)]); }

/** 钉/拔（幂等）；钉住追加到尾部（常用序 = 钉住序）。 */
export function togglePinned(appId: string): void {
  const cur = readPinned();
  writePinned(cur.includes(appId) ? cur.filter((x) => x !== appId) : [...cur, appId]);
}
export function toggleHidden(appId: string): void {
  const cur = readHidden();
  writeHidden(cur.includes(appId) ? cur.filter((x) => x !== appId) : [...cur, appId]);
}
/** 编辑模式拖拽落位：把 appId 移到 targetId 当前所在位置（钉住序内重排；两者都须已钉）。
 *  幂等安全：任一未钉/相同位置 → 无操作。 */
export function movePinnedTo(appId: string, targetId: string): void {
  const cur = readPinned();
  const from = cur.indexOf(appId);
  const to = cur.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return;
  cur.splice(to, 0, cur.splice(from, 1)[0]);
  writePinned(cur);
}

/** 编辑模式上/下移（仅钉住区内有效序）。 */
export function movePinned(appId: string, delta: number): void {
  const cur = readPinned();
  const i = cur.indexOf(appId);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= cur.length) return;
  [cur[i], cur[j]] = [cur[j], cur[i]];
  writePinned(cur);
}

export const TOGGLE_PREFIX = "toggle:";
export function isToggleId(id: string): boolean { return id.startsWith(TOGGLE_PREFIX); }

/** Case/space-insensitive label key for dedupe: the same entry often surfaces from two
 *  slots with slightly different label casing (observed: session-manager's toolbar card
 *  "All sessions" vs rightFileDock panel card "All Sessions" — case-sensitive keys let
 *  both through). Same extId is always part of the comparison, so cross-extension
 *  same-name cards (host Debug vs aiti-devtools) never merge. */
export function normLabelKey(label: string): string {
  return label.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Widget cards shadow same-extension cards that describe the same feature: identical
 *  composite id (the exact same host entry) OR the same normalized label within one
 *  extension (two slots declaring the same feature under slightly different ids/labels —
 *  observed: git-trace watch/timeline, containers open/command, pair). The widget card
 *  wins (live icon). */
export function filterShadowedByWidgets(base: AppDescriptor[], widgetApps: AppDescriptor[]): AppDescriptor[] {
  if (widgetApps.length === 0) return base;
  const composite = new Set<string>();
  const labels = new Set<string>();
  for (const w of widgetApps) {
    composite.add(w.id.slice("widget:".length));
    labels.add(`${w.extId}\n${normLabelKey(w.label)}`);
  }
  return base.filter((a) => {
    if (a.kind === "toggle") return true;
    if (composite.has(a.id.slice(a.id.indexOf(":") + 1))) return false;
    return !labels.has(`${a.extId}\n${normLabelKey(a.label)}`);
  });
}

/** Widget-card eligibility (widget-merge plan 2026-12-03, rev 2): any self-drawn entry
 *  (has render) becomes a widget card — the live icon wins over a static one (state
 *  colors/badges are real, e.g. plan-first's status color, speek's active state). The
 *  same-compositeId static action card yields at merge time (app-center widgetApps). */
export function isWidgetEligible(it: { render?: unknown; meta?: { onClick?: unknown } } | null | undefined): boolean {
  return typeof it?.render === "function";
}

/**
 * 一次性本地迁移（方案 P0-2）：v1 允许钉/隐藏 toggle 卡，视图分置后应用视图不再含
 * toggle 卡——残留记录会致首屏形态错乱（可见钉住数为 0 但数组非空）+ 钉住能力静默丢失。
 * 幂等：无残留时零写入。返回清除条数。
 */
export function pruneToggleIds(): number {
  const pinned = readPinned();
  const hidden = readHidden();
  const keepPinned = pinned.filter((x) => !isToggleId(x));
  const keepHidden = hidden.filter((x) => !isToggleId(x));
  const removed = pinned.length - keepPinned.length + (hidden.length - keepHidden.length);
  if (removed === 0) return 0;
  writePinned(keepPinned);
  writeHidden(keepHidden);
  return removed;
}

/** 隐藏（追加写语义，幂等）：信息页入口用——恢复区的 toggleHidden 翻转语义在此会造成「再隐藏已隐藏项」。 */
export function hideApp(appId: string): void {
  const cur = readHidden();
  if (!cur.includes(appId)) writeHidden([...cur, appId]);
}

/* ── 声明式条目文案 i18n（`i18n:` 前缀，与宿主 translateExtItemText 同级联）──
 *    宿主渲染静态（零 bundle）条目时会自行翻译 label/title，但 useSlotItems 返回的是
 *    原始 meta——静态条目未物化期间（如 extman 的 "i18n:ext.shortLabel"）app center
 *    必须自行解析，否则卡片露出原始 key。 ── */

/** UI locale（localStorage pi-locale，与宿主 useI18n 同源；缺省 en）。 */
export function currentUiLocale(): string {
  try {
    const v = localStorage.getItem("pi-locale");
    if (v === "zh-CN" || v === "zh-TW" || v === "en") return v;
  } catch { /* ignore */ }
  return "en";
}

/** 表级联：当前 locale → 同语短码（zh）→ en → 任一可用表。 */
export function i18nTableFor(ui18n: Record<string, Record<string, string>> | undefined | null, locale: string): Record<string, string> {
  if (!ui18n) return {};
  const short = locale.split("-")[0];
  return ui18n[locale] ?? ui18n[short] ?? (short === "zh" ? ui18n["zh-CN"] : undefined) ?? ui18n.en ?? Object.values(ui18n)[0] ?? {};
}

/**
 * `i18n:` 前缀文案解析：按声明扩展的 manifest ui.i18n 表出成品文案；无前缀原样
 * 透传；缺表/缺键回退裸 key。返回值恒非空（text 非空时）。
 */
export function translateExtItemText(extId: string | undefined, text: string | undefined, ui18n: Record<string, Record<string, string>> | undefined | null, locale: string): string {
  if (!text) return "";
  if (!extId || !text.startsWith("i18n:")) return text;
  const key = text.slice("i18n:".length);
  return i18nTableFor(ui18n, locale)[key] ?? key;
}

/* ── Cross-locale search aliases ──
 * The UI renders one locale, but a user may type the other language (en UI, Chinese query — and the
 * reverse). Collect every declared spelling of the pieces that name a card, so matchApp covers all of
 * them. Display never uses these; they only widen the search hay. */

/** All `i18n:`-keyed spellings across the extension's tables (current-locale text included first). */
function i18nTextVariants(
  extId: string | undefined,
  text: string | undefined,
  ui18n: Record<string, Record<string, string>> | undefined | null,
  locale: string,
): string[] {
  if (!text) return [];
  const out = new Set<string>();
  const primary = translateExtItemText(extId, text, ui18n, locale);
  if (primary) out.add(primary);
  if (extId && ui18n && text.startsWith("i18n:")) {
    const key = text.slice("i18n:".length);
    for (const tbl of Object.values(ui18n)) {
      const v = tbl?.[key];
      if (typeof v === "string" && v) out.add(v);
    }
  }
  return [...out];
}

/** Feature label spellings: `feat.<id>` / `i18n:<key>` across every table, plus the raw manifest text. */
function featureLabelVariants(
  ext: { ui?: { i18n?: Record<string, Record<string, string>> } | null } | undefined | null,
  f: { id: string; label?: unknown },
  locale: string,
): string[] {
  const out = new Set<string>();
  const primary = featureLabelFor(ext, f, locale);
  if (primary) out.add(primary);
  const raw = f.label != null ? String(f.label) : "";
  const rawKey = raw.startsWith("i18n:") ? raw.slice("i18n:".length) : "";
  for (const tbl of Object.values(ext?.ui?.i18n ?? {})) {
    const v = tbl?.["feat." + f.id] ?? (rawKey ? tbl?.[rawKey] : undefined);
    if (typeof v === "string" && v) out.add(v);
  }
  if (raw && !rawKey) out.add(raw);
  return [...out];
}

/** Extension display-name spellings: current locale + raw manifest name + every `ext.displayName` entry. */
function extNameVariants(
  ext: { id: string; name?: string | null; ui?: { i18n?: Record<string, Record<string, string>> } | null } | undefined | null,
  locale: string,
): string[] {
  if (!ext) return [];
  const out = new Set<string>();
  const primary = extNameFor(ext, locale);
  if (primary) out.add(primary);
  if (ext.name) out.add(ext.name);
  for (const tbl of Object.values(ext.ui?.i18n ?? {})) {
    const v = tbl?.["ext.displayName"];
    if (typeof v === "string" && v) out.add(v);
  }
  return [...out];
}

/* ── 卡片组装（依赖注入形态，便于单测）── */

/** 组装输入：消费方（app-center.tsx hooks）从插槽/manifest 取数后传入；runs 是闭包。 */
export function buildApps(input: {
  exts: Array<{ id: string; name?: string; version?: string; description?: string; icon?: string | null; category?: string; keywords?: string[]; ui?: { i18n?: Record<string, Record<string, string>> } | null; features?: Array<{ id: string; type?: string; label?: string; description?: string; category?: string; enabled: boolean }> | null }>;
  slotItems: Array<{ slot: "toolbar" | "commands" | "sidebarFooter" | "rightFileDock" | "dialogs"; id: string; extId?: string; meta?: { label?: string; title?: string; icon?: unknown; onClick?: (e?: unknown) => void; keywords?: string[] }; category?: string }>;
  featureState: Record<string, boolean>;
  /** 面板打开原语（present 状态机语义糖；UI 层注入，rightFileDock 卡专用）。 */
  openPanel: (key: string) => void;
  /** UI locale（缺省现读 pi-locale）；locale 切换后由组件层重算触发刷新。 */
  locale?: string;
  /** Pinyin index map (extId → "full-pinyin concatenated + initials"; extman server /status enrichment, absent = no pinyin search). */
  pinyinMap?: Record<string, string>;
}): AppDescriptor[] {
  const locale = input.locale ?? currentUiLocale();
  const out: AppDescriptor[] = [];
  const seen = new Set<string>();
  const extById = new Map(input.exts.map((e) => [e.id, e]));
  for (const it of input.slotItems) {
    const colon = it.id.indexOf(":");
    const extId = it.extId ?? (colon > 0 ? it.id.slice(0, colon) : "");
    if (!extId) continue;
    const ext = extById.get(extId);
    const isPanel = it.slot === "rightFileDock";
    // 动作卡只收声明式条目（meta.onClick 可调——静态条目自带物化转发；带 render 的自绘
    // 条目无法异位重放）；面板卡走 openPanel（present），不依赖 onClick。
    if (!isPanel && typeof it.meta?.onClick !== "function") continue;
    if (it.slot === "dialogs") continue; // v1：dialogs 不进（非 float 自绘弹窗 present 无响应 = 死卡；float 面板主场景已被 rightFileDock 覆盖）
    // feature 门控关闭的条目不进卡（宿主工具条等消费方都会隐藏它——抽屉里留着 = 永远
    // 点不出东西的死卡，如 ACP 的 behavior.showAcpManager 默认关）
    const feat = (it as { feature?: string }).feature;
    if (feat && input.featureState[`${extId}:${feat}`] === false) continue;
    // 静态条目（懒加载清单声明）不进面板卡：其 id 是声明标记（如 aiti-editor 的 "file"，
    // 真实 dock key 是按实例的 "file:<path>"），对它 present 永远打不中 = 死卡；动态注册
    // 的同名条目出现后静态条目本就退休，能留下来的静态面板条目都是打不中的。
    if (isPanel && (it as { static?: boolean }).static) continue;
    const kind: AppKind = isPanel ? "panel" : (it.slot === "sidebarFooter" ? "manage" : "action");
    // 面板卡 key 与卡 id 必须用宿主全序 id（`<extId>:<注册 id>`——dock present 状态机按这个 key
    // 寻址；注册侧的裸 id（如 session-manager 的 "panel"）不带前缀时 present 打到不存在的 key = 死卡）
    const fullId = it.id.startsWith(`${extId}:`) ? it.id : `${extId}:${it.id}`;
    const id = `${kind}:${fullId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // label/title 支持 "i18n:<key>" 前缀（宿主 translateExtItemText 同款：label 优先，
    // 空则 title，再空回退 id 尾段）；无前缀文案原样透传。
    const ui18n = ext?.ui?.i18n;
    const label = translateExtItemText(extId, it.meta?.label, ui18n, locale)
      || translateExtItemText(extId, it.meta?.title, ui18n, locale)
      || String(colon > 0 ? it.id.slice(colon + 1) : it.id);
    out.push({
      id,
      kind,
      category: resolveCategory((it as { category?: string }).category ?? (it.meta as { category?: string } | undefined)?.category, ext?.category, extId),
      label,
      extId,
      extName: extNameFor(ext, locale),
      extVersion: ext?.version,
      extDescription: extDescriptionFor(ext, locale) || undefined,
      pinyin: input.pinyinMap?.[extId],
      extIcon: ext?.icon ?? undefined,
      // Icon stays item-declared here; the extension-level manifest icon is applied as a late fallback
      // after the same-label dedupe below (so a panel card can still inherit a more specific icon from
      // the toolbar card it displaced, instead of being pre-filled with the generic ext icon).
      icon: it.meta?.icon as AppDescriptor["icon"],
      // Search vocabulary, most specific first: item-declared keywords → extension-declared keywords
      // (manifest pass-through) → the legacy override table (existing extensions only; new ones must
      // self-declare — see the APP_OVERRIDES header). An extension that declares an (even empty) keywords
      // array owns the vocabulary; the legacy table only fills in for extensions that declare nothing.
      keywords: [
        ...keywordList(it.meta?.keywords),
        ...(Array.isArray(ext?.keywords) ? keywordList(ext.keywords) : keywordList(APP_OVERRIDES[extId]?.keywords)),
      ],
      // Cross-locale hay: label/title spellings from every declared table + all ext display names.
      aliases: [...new Set([
        ...i18nTextVariants(extId, it.meta?.label, ui18n, locale),
        ...i18nTextVariants(extId, it.meta?.title, ui18n, locale),
        ...extNameVariants(ext, locale),
      ])],
      run: isPanel
        ? () => input.openPanel(fullId)
        : () => { try { it.meta!.onClick!(undefined); } catch { /* ignore */ } },
      // Toolbar capability: declarative toolbar action cards can sit on the bar (the host
      // renders a button for that composite id); commands/sidebarFooter have no bar button
      // (barId absent).
      barId: it.slot === "toolbar" ? fullId : undefined,
    });
  }
  // toggle 卡：boolean features（string/textlist 是配置项不进开关；extman 面板承接）
  for (const ext of input.exts) {
    for (const f of ext.features ?? []) {
      if (f.type && f.type !== "boolean") continue;
      const id = `toggle:${ext.id}:${f.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const rawLabel = f.label != null ? String(f.label) : String(f.id);
      out.push({
        id,
        kind: "toggle",
        category: resolveCategory(f.category, ext.category, ext.id),
        label: featureLabelFor(ext, f, locale) || rawLabel,
        featureDescription: featureDescriptionFor(ext, f, locale) || undefined,
        extId: ext.id,
        extName: extNameFor(ext, locale),
        extVersion: ext.version,
        extDescription: extDescriptionFor(ext, locale) || undefined,
        pinyin: input.pinyinMap?.[ext.id],
        extIcon: ext.icon ?? undefined,
        // Same precedence as item cards: extension keywords (self-declared) first, legacy table as fallback;
        // the feature id itself stays searchable (it is the toggle's stable identifier).
        keywords: [...(Array.isArray(ext.keywords) ? keywordList(ext.keywords) : keywordList(APP_OVERRIDES[ext.id]?.keywords)), f.id],
        // Cross-locale hay: feature label spellings from every table + all ext display names.
        aliases: [...new Set([...featureLabelVariants(ext, f, locale), ...extNameVariants(ext, locale)])],
        on: input.featureState[`${ext.id}:${f.id}`] ?? f.enabled !== false,
        run: () => { /* toggle run 在 UI 层接线（异步 + 事件回灌） */ },
      });
    }
  }
  // 同扩展同名去重（跨 kind）：toolbar/sidebarFooter 动作卡与 rightFileDock 面板卡描述同一
  // 功能时（如 调度/显示环境/文档/邮件/扩展/服务端口 双卡），保留面板卡（present 状态机语义
  // 最全：浮动/停靠/关闭 + 位置持久化），面板缺席时保留原动作卡。首个出现位次保留。
  // The dropped card's declared icon is inherited by the winning card (panel items often declare none,
  // while the deduped toolbar item carries a specific icon).
  const rank = (k: AppKind) => (k === "panel" ? 0 : k === "toggle" ? 1 : 2);
  const best = new Map<string, AppDescriptor>();
  const order: string[] = [];
  for (const a of out) {
    const key = `${a.kind === "toggle" ? "t" : "e"}\n${a.extId}\n${normLabelKey(a.label)}`;
    const prev = best.get(key);
    if (!prev) { best.set(key, a); order.push(key); continue; }
    const keep = rank(a.kind) < rank(prev.kind) ? a : prev;
    const drop = keep === a ? prev : a;
    best.set(key, {
      ...keep,
      icon: keep.icon ?? drop.icon,
      // Both cards describe the same entry: keep the union so search covers every spelling either declared.
      aliases: [...new Set([...(keep.aliases ?? []), ...(drop.aliases ?? [])])],
      // Toolbar-capability inheritance (⋯→app-center plan A1): the winner (panel card) replaced
      // the dropped action card, but the feature still has a toolbar button — pinning the winner
      // must put it on the bar, so barId inherits the dropped card's composite id.
      barId: keep.barId ?? drop.barId,
    });
  }
  // Late icon fallback (after dedupe, so inherited item icons win): extension-level manifest icon,
  // then nothing (consumers render their own letter/blank fallback).
  return order.map((k) => {
    const a = best.get(k)!;
    return a.icon ? a : { ...a, icon: a.extIcon };
  });
}

/** extman ops set-feature（boolean）；成功后按 extman 同款 detail 广播 → 宿主 feature store 原地 patch（插槽条目即时显隐）。 */
export async function setBooleanFeature(apiUrlFn: (p: string) => string, extId: string, featureId: string, enabled: boolean): Promise<boolean> {
  try {
    const res = await fetch(apiUrlFn("/api/extensions/aiti-extman/ops"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set-feature", id: extId, featureId, enabled }),
    });
    if (!res.ok) return false;
    try { window.dispatchEvent(new CustomEvent("pi-web:ext-features-changed", { detail: { extId, featureId, enabled } })); } catch { /* ignore */ }
    return true;
  } catch { return false; }
}

/* ── 视图分置（重构方案 §1/§2）：应用视图 = 可执行入口，开关视图 = toggle 按扩展分组 ── */

export function splitByKind(apps: AppDescriptor[]): { entries: AppDescriptor[]; toggles: AppDescriptor[] } {
  const entries: AppDescriptor[] = [];
  const toggles: AppDescriptor[] = [];
  for (const a of apps) (a.kind === "toggle" ? toggles : entries).push(a);
  return { entries, toggles };
}

export interface ToggleGroup {
  extId: string;
  extName?: string;
  extIcon?: string | { svg: string };
  apps: AppDescriptor[];
}

/** 开关按来源扩展分组（组头 = 扩展图标 + 名 + 计数）；组序按扩展名，组内保持 manifest 声明序。 */
export function extensionToggleGroups(apps: AppDescriptor[]): ToggleGroup[] {
  const byExt = new Map<string, ToggleGroup>();
  for (const a of apps) {
    if (a.kind !== "toggle") continue;
    let g = byExt.get(a.extId);
    if (!g) { g = { extId: a.extId, extName: a.extName, extIcon: a.extIcon, apps: [] }; byExt.set(a.extId, g); }
    g.apps.push(a);
  }
  return [...byExt.values()].sort((x, y) => (x.extName ?? x.extId).localeCompare(y.extName ?? y.extId));
}

/** manifest 条目的依赖相关字段（宿主 ManifestExtension 子集）。 */
export interface ManifestDepEntry { id: string; name?: string; dependsOn?: string[]; provides?: string[] }

/**
 * 硬依赖者（信息页「一键禁用」置灰用）。口径 = manifest 声明近似（extman 前端用 status
 * 的 depsResolved 精确解析，差异接受）：`dependsOn` 元素命中 extId 本身、`<extId>.<cap>` /
 * `<extId>:<cap>` 能力前缀、或 extId 声明的 provides 能力名。manifest 只含启用的扩展。
 */
export function hardDependents(exts: ManifestDepEntry[], extId: string): string[] {
  const provides = new Set(exts.find((e) => e.id === extId)?.provides ?? []);
  const names = new Set<string>();
  for (const e of exts) {
    if (e.id === extId) continue;
    const hit = (e.dependsOn ?? []).some(
      (d) => d === extId || d.startsWith(`${extId}.`) || d.startsWith(`${extId}:`) || provides.has(d),
    );
    if (hit) names.add(e.name ?? e.id);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** extman ops disable（一键禁用扩展）。成功判定含 body.error —— ops 在 HTTP 200 里回业务错误。 */
export async function disableExtension(apiUrlFn: (p: string) => string, extId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(apiUrlFn("/api/extensions/aiti-extman/ops"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "disable", id: extId }),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: unknown };
    if (!res.ok || body?.error) return { ok: false, error: String(body?.error ?? `HTTP ${res.status}`) };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
