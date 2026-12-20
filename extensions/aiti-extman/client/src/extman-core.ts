/**
 * aiti-extman · 模块级状态 + 数据操作 + 宿主定位逻辑（自手写版迁移，逻辑一比一）。
 *
 * 渲染层在 extman-ui.tsx；本模块只管状态机/网络操作/DOM 定位辅助。
 * 宿主能力（t/apiUrl）经 host-shim 委托；reloadExtensions/extLoaderState 由 entry.tsx 注入。
 */
import { t, apiUrl } from "./host-shim";
import { typoMatch } from "@aiti-ai/ext-shared/typo-search";
import { openFloat, closePanel } from "@aiti-ai/ext-shared/ext-float-dock";
import { extDescriptionFor, extSoulFor, onExtRegistryReady, extDisplayName as sharedDisplayName, extItemText as sharedExtItemText, manifestEntry, ui18nExact } from "@aiti-ai/ext-shared/ext-display-names";

/* ── Cross-extension item-text resolution ("i18n:<key>" prefix → the declaring
 * extension's manifest ui.i18n table) ──
 * Slot labels/titles may carry i18n keys; extman's direct-open matches DOM text/title,
 * so keys must resolve to the current-locale copy first. Tables come from the shared
 * _shared/ext-display-names manifest registry (primed once at register via
 * primeExtRegistry(apiUrl); bare-key fallback before it lands, same as before).
 * The cascade matches the host translateExtItemText; once the registry lands,
 * subscribeAll → onExtRegistryReady repaints consumers. */
/** 解析 "i18n:" 前缀文案；无前缀/缺表/缺键原样（裸 key）。 */
export function resolveExtItemText(extId: string | undefined, text: string | undefined): string {
  return sharedExtItemText(extId, text, currentLocaleKey());
}
/** Current-locale-only table for one extension (NO cascade — manifest text is the
 *  zh-CN source; only the current locale's own table overrides it). Self-declared
 *  "ext.description" / "feat.<id>" overrides per the 2026-11-15 i18n convention. */
export function extUi18nExact(extId: string | undefined): Record<string, string> {
  return ui18nExact(manifestEntry(extId)?.ui?.i18n, currentLocaleKey());
}

/** Current UI locale key (same source as the host i18n: localStorage pi-locale, default en). */
export function currentLocaleKey(): string {
  try {
    const v = localStorage.getItem("pi-locale");
    if (v === "zh-CN" || v === "zh-TW" || v === "en") return v;
  } catch { /* ignore */ }
  return "en";
}

/** Tagline for the current locale: ui.i18n["ext.soul"] → package.json soulI18n[locale] → bare soul.
 *  Delegates to the shared resolver so every consumer (extension manager, app center…) agrees. */
export function extSoulText(
  extId: string | undefined,
  pkg: { soul?: string; soulI18n?: Record<string, string>; soulEn?: string } | undefined,
): string {
  // Online registry rows carry a flat soulEn instead of a locale map.
  const map = pkg?.soulI18n ?? (pkg?.soulEn ? { en: pkg.soulEn } : undefined);
  return extSoulFor({ soul: pkg?.soul, soulI18n: map, ui: { i18n: manifestEntry(extId)?.ui?.i18n } }, currentLocaleKey());
}

/** One-line description for the current locale: ui.i18n["ext.description"] → descriptionI18n[locale] → raw.
 *  Works for both local entries (packageInfo) and remote registry rows (plain description). */
export function extDescriptionText(
  extId: string | undefined,
  pkg: { description?: string; descriptionI18n?: Record<string, string>; descriptionEn?: string } | undefined,
  fallback?: string,
): string {
  // Online registry rows (aiti.pw/extensions.json) carry a flat descriptionEn instead of a locale map.
  const map = pkg?.descriptionI18n ?? (pkg?.descriptionEn ? { en: pkg.descriptionEn } : undefined);
  const text = extDescriptionFor({
    description: pkg?.description ?? fallback,
    descriptionI18n: map,
    ui: { i18n: manifestEntry(extId)?.ui?.i18n },
  }, currentLocaleKey());
  return text || fallback || "";
}
/** Feature group heading: manifests may declare `group: "i18n:<key>"` (same convention as slot
 *  labels); the key resolves through the declaring extension's ui.i18n table. Plain text passes through. */
export function featureGroupText(extId: string | undefined, group: unknown): string {
  return resolveExtItemText(extId, group == null ? "" : String(group));
}

/** Display name for an online registry row: nameEn for English, the manifest name otherwise. */
export function onlineName(ext: { id: string; name?: string; nameEn?: string } | undefined | null): string {
  if (!ext) return "";
  const locale = currentLocaleKey();
  if (locale.startsWith("zh")) return ext.name || extDisplayName(ext.id, ext.name);
  return ext.nameEn || extDisplayName(ext.id, ext.name);
}

/** 条目展示名（label 优先 title 兑底，i18n key 已解析）——direct-open 匹配与提示文案共用。 */
function resolveItemLabel(extId: string | undefined, item: any): string {
  return resolveExtItemText(extId, item && item.label) || resolveExtItemText(extId, item && item.title) || (item && item.id) || "";
}
// extman-ui.tsx 从本模块取展示名（保持旧 import 面不变）
/**
 * Display name for the current locale.
 *
 * Order: shared resolver (manifest ui.i18n override, then manifest name / id rule) → package.json
 * displayNameI18n. The package.json map is the only source for entries the manifest never lists
 * (disabled or failed extensions), which would otherwise show "@scope/aiti-xxx" or the bare id.
 */
export function extDisplayName(id: string, fallbackName?: string | null): string {
  const shared = sharedDisplayName(id, fallbackName);
  // The manifest's ui.i18n entry is the author's declaration and wins; the package.json map is a
  // fallback for entries the manifest never lists (disabled/failed extensions).
  const resolved = Boolean(shared && shared !== id && !/^@[^/]+\//.test(shared));
  if (resolved) return shared;
  const locale = currentLocaleKey();
  const local = state.status?.extensions?.[id]?.packageInfo?.displayNameI18n as Record<string, string> | undefined;
  if (!local) return shared;
  const exact = local[locale];
  if (exact) return exact;
  const family = Object.entries(local).find(([k]) => k.split("-")[0] === locale.split("-")[0]);
  return family ? family[1] : shared;
}

// ---------- 模块级状态（跨组件共享；listener 模式） ----------

/** One extension's dual-source update verdict (mirrors the server UpdateEntry). */
export interface UpdateInfo {
  id: string;
  pkg: string | null;
  installed: string | null;
  npm: { latest: string; hasUpdate: boolean } | null;
  registry: { version: string; hasUpdate: boolean; docsUrl: string | null } | null;
  git: { head: string; remote: string | null; hasUpdate: boolean } | null;
  latest: string;
  source: "npm" | "registry" | "both" | "git" | "none";
  state: "update-available" | "up-to-date" | "local-ahead" | "unpublished" | "unsupported" | "error" | "unknown";
  hasUpdate: boolean;
  localAhead: boolean;
  /** `npm:<pkg>` / `git:<url>`; null = hint only (no installable newer source). */
  installable: string | null;
  message?: string;
}
export const state = {
  open: false,
  status: null as any,        // /status 载荷 { extensions: {id: entry}, extensionsRoot, ... }
  loader: { materialized: [] as string[], prefetched: [] as string[] },
  selected: null as any,      // { kind: "local"|"online"|"source"|"add", id }
  hoverLocal: null as string | null, // 本地列表悬停行 id（悬停显示启停开关）
  q: "",                      // 搜索词（空 = 只显示本地）
  busyKey: null as string | null, // `${action}:${id}` | "*"
  applying: null as string | null, // 操作进行中的全局反馈文案（如「正在应用变更…」，完成/失败后清除）
  error: null as string | null,
  message: null as string | null,
  registryData: null as any,  // aiti.pw /extensions.json
  registryError: null as string | null,
  registryLoaded: false,
  // Dual-source update check (npm × aiti.pw registry × git); keyed by extension id.
  updates: null as Record<string, UpdateInfo> | null,
  // Registry-only phase rendered first; npm/git verdict not in yet (never show a ✓ yet).
  updatesPartial: false,
  // The last persisted verdict is being shown while a fresh check runs in the background
  // (process restart / stale cache): show ↑ badges immediately, never a ✓ until refreshed.
  updatesStale: false,
  updatesChecking: false,
  isMobile: false,
  // VSCode 式 trust：待确认的发行者（{kind:"source"|"zip", source, docsUrl?, id?, publisher, file?, zipName?}）
  pendingTrust: null as any,
  // Host-version requirement dialog payload ({kind:"source"|"zip", source?, docsUrl?, id, file?, hostCompat})
  pendingHostCompat: null as any,
  // 已信任发行者列表 [{name,url,source,trustedAt}]（管理 UI + 信任状态展示）
  trustedPublishers: [] as any[],
  trustedLoaded: false,
  // 功能打开提示（打开/定位结果；自动消失）
  openHint: null as any,
  // 小屏面板行为：listCollapsed=扩展列表折叠（给详情区让空间）；maximized=全屏展开（小屏打开默认开）。
  // mobileView：小屏导航视图——list=列表，detail=详情（点击扩展时切换，带返回按钮）
  listCollapsed: false,
  maximized: false,
  mobileView: "list" as "list" | "detail",
  // 层级管理：打开其他弹窗后把自己降到后面（新弹窗置前），zBack=true 时面板 z-index 降到 300；可手动置顶恢复
  zBack: false,
  // 虚空创建：插槽条目已注册但未渲染到宿主（如被 feature 隐藏）时，「打开」离屏挂载其组件并触发 click。
  // { render, key }；由 UI 层的 VirtualClick 消费，触发完成后置回 null。
  virtualClick: null as any,
  // 依赖影响确认：禁用/卸载仍被已启用扩展声明依赖（clientDependsOn / 硬依赖边）时，
  // 待确认数据 { action: "disable"|"remove", id, clientDeps: string[], hardDeps: Array<{id, via?}> }
  // 由 UI 层的 DependentsDialog 消费。
  pendingDependents: null as any,
  // 依赖与能力模型视图：exts=扩展列表（现状）|caps=能力视图|conflicts=冲突/版本管理
  view: "exts" as "exts" | "caps" | "conflicts",
  // Update-list filter (toggled by the header "Update (N)" button): left list shows only updatable rows.
  updateFilter: false,
  // 能力视图选中项（能力名）；冲突视图选中项（"multi:<id>" | "takeover:<cap>"）
  selCap: null as string | null,
  selConflict: null as string | null,
};

/**
 * 依赖边表（依赖与能力模型）：扫全量 status 构建 { from, to, kind, cap? } 边集。
 * kind：client=clientDependsOn 预取边；hard-ext/optional-ext=功能级依赖 id 命中；
 * hard-cap/optional-cap=能力名解析后的边（to=生效提供者；cap=能力名；missing 边 to=null）。
 * status 未就绪或旧宿主（无 depsResolved 字段）自动降级为仅 client 边。
 */
export type DepEdge = { from: string; to: string | null; kind: "client" | "hard-ext" | "hard-cap" | "optional-ext" | "optional-cap"; cap?: string };

export function depEdges(): DepEdge[] {
  const exts = state.status && state.status.extensions || {};
  const edges: DepEdge[] = [];
  for (const id of Object.keys(exts)) {
    const e = exts[id];
    for (const dep of (Array.isArray(e.clientDependsOn) ? e.clientDependsOn : []) as string[]) {
      edges.push({ from: id, to: dep, kind: "client" });
    }
    for (const d of (Array.isArray(e.depsResolved) ? e.depsResolved : []) as any[]) {
      if (d.kind === "ext") {
        edges.push({ from: id, to: d.target, kind: d.hard ? "hard-ext" : "optional-ext" });
      } else {
        edges.push({ from: id, to: d.target ?? null, kind: d.hard ? "hard-cap" : "optional-cap", cap: d.name });
      }
    }
  }
  return edges;
}

/** 硬依赖者（警告口径）：id 直连 + 能力解析（含生效提供者链）两类 hard 边，启用中的依赖者。 */
export function hardDependents(id: string): Array<{ id: string; via?: string }> {
  const out = new Map<string, { id: string; via?: string }>();
  for (const e of depEdges()) {
    if (e.to !== id || (e.kind !== "hard-ext" && e.kind !== "hard-cap")) continue;
    const prev = out.get(e.from);
    out.set(e.from, { id: e.from, via: e.kind === "hard-cap" ? e.cap : prev && prev.via });
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** client 注入依赖者（现状警告口径，启用中）。 */
export function clientDependents(id: string): string[] {
  return depEdges().filter((e) => e.to === id && e.kind === "client").map((e) => e.from).sort();
}

/**
 * 反向依赖：「谁依赖我」——默认警告口径（client + 硬依赖边，不含 optional；启用中）。
 * opts.includeDisabled=true 含禁用者；opts.allKinds=true 全边类型（详情「被依赖」视图，
 * optional/client 都含，禁用者灰显）。status 未就绪时兜底返回 []。
 */
export function dependentsOf(id: string, opts?: { includeDisabled?: boolean; allKinds?: boolean }): string[] {
  const exts = state.status && state.status.extensions || {};
  return depEdges().filter((e) => {
    if (e.to !== id || e.from === id) return false;
    if (!opts?.allKinds && e.kind.startsWith("optional")) return false; // 可选边永不警告
    if (!opts?.includeDisabled && exts[e.from] && exts[e.from].enabled === false) return false;
    return true;
  }).map((e) => e.from).filter((v, i, arr) => arr.indexOf(v) === i).sort();
}
const listeners = new Set<() => void>();
function notify() { for (const l of listeners) l(); }
// aiti-float dock v3（P1 批）：面板显隐收口展示状态机——patch.open 路由到 openFloat/closePanel，
// state.open 不再是渲染开关（extman-ui 渲染门控走 useGate）；其余字段照旧合并。
export const EXTMAN_KEY = "aiti-extman:panel";
export function setState(patch: Partial<typeof state>) {
  if ("open" in patch) {
    const { open, ...rest } = patch;
    if (open) openFloat(EXTMAN_KEY); else closePanel(EXTMAN_KEY);
    patch = rest as Partial<typeof state>;
    if (Object.keys(patch).length === 0) return;
  }
  Object.assign(state, patch);
  notify();
}
/** 组件订阅模块状态变化（force update）。返回退订函数。 */
export function subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; }

// register 时注入的宿主能力（entry.tsx 调 setHostCaps）。
let ctxReload: ((opts?: { resyncOnly?: boolean }) => unknown) | null = null;
let ctxLoaderState: (() => typeof state.loader) | null = null;
let ctxFull: any = null; // DI 方案 P2：完整 ctx（getExtService 用）
export function setHostCaps(caps: { reloadExtensions?: unknown; extLoaderState?: unknown; ctx?: any }) {
  ctxReload = typeof caps.reloadExtensions === "function" ? (caps.reloadExtensions as (opts?: { resyncOnly?: boolean }) => unknown) : null;
  ctxLoaderState = typeof caps.extLoaderState === "function" ? (caps.extLoaderState as () => typeof state.loader) : null;
  ctxFull = caps?.ctx ?? ctxFull;
}

// 当前会话（dialogs 插槽经 ExtRenderProps.currentSession 传入，渲染时顺手记下；context 插槽打开时的上下文）
export let currentSessionVal: any = null;
export function setCurrentSession(s: any) { currentSessionVal = s; }

// 自我保护：管理器不允许禁用/卸载自己（服务端 ops 同样拒绝）。
export const SELF_ID = "aiti-extman";

export const AITI_DOCS_BASE = "https://aiti.pw";
export const AITI_REGISTRY_PAGE = AITI_DOCS_BASE + "/extensions/";
/** Changelog page (docs site: Chinese at the root, English under /en). */
export function aitiChangelogPage(): string {
  return AITI_DOCS_BASE + (currentLocaleKey().startsWith("zh") ? "/changelogs/" : "/en/changelogs/");
}

export const SOURCE_LABELS: Record<string, string> = { user: "user", extra: "extra", dev: "dev", "pi-plugin": "pi plugin", bundled: "bundled" };
export const SOURCE_COLORS: Record<string, string> = {
  user: "rgba(99,102,241,0.85)",
  extra: "rgba(14,165,233,0.85)",
  dev: "rgba(217,119,6,0.85)",
  "pi-plugin": "rgba(16,185,129,0.85)",
  bundled: "rgba(120,120,120,0.9)",
};

export const btnStyle: Record<string, unknown> = {
  padding: "5px 12px", background: "var(--bg-hover)", border: "1px solid var(--border)",
  borderRadius: 6, color: "var(--text-muted)", cursor: "pointer", fontSize: 12, whiteSpace: "nowrap",
};
export const chipStyle = (color: string, bg: string) => ({
  fontSize: 10, padding: "1px 6px", borderRadius: 8, background: bg, color, whiteSpace: "nowrap", flexShrink: 0,
});

export function shortenPath(p: unknown) { return String(p ?? "").replace(/^\/(?:Users|home)\/[^/]+/, "~"); }

export function statusDotColor(e: any) {
  if (e.error) return "var(--danger, #ef4444)";
  if (e.enabled === false) return "var(--text-dim)";
  if (!e.loaded) return "var(--warn, #f59e0b)";
  return "var(--accent)";
}

/** 状态点悬浮提示（与 statusDotColor 对应）。 */
export function statusDotTitle(e: any) {
  if (e.error) return t("ext.statusError");
  if (e.enabled === false) return t("ext.statusDisabled");
  if (!e.loaded) return t("ext.statusNotLoaded");
  return t("ext.statusRunning");
}

/** 搜索词是否像一个安装来源（git: / npm: / https git / git@ / 本地路径 / @scope/pkg）。 */
export function looksLikeSource(q: string) {
  const s = q.trim();
  if (!s) return false;
  if (/^(git:|npm:|https?:\/\/|git@)/i.test(s)) return true;
  if (s.startsWith("/") || s.startsWith("./") || s.startsWith("../") || /^[A-Za-z]:[\\/]/.test(s)) return true;
  if (/^@[A-Za-z0-9-][\w.-]*\//.test(s)) return true; // @scope/pkg
  return false;
}

/** 发行者是否已信任（有名按 name，未知按 fingerprint）。 */
export function publisherTrusted(pub: any) {
  if (!pub) return false;
  const k = (pub.name && pub.name.trim()) || pub.fingerprint;
  return (state.trustedPublishers || []).some((x) => ((x.name && x.name.trim()) || x.fingerprint) === k);
}

export async function refreshTrusted() {
  try {
    const r = await fetch(apiUrl("/api/extensions/aiti-extman/publishers"), { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    setState({ trustedPublishers: d.trusted || [], trustedLoaded: true });
  } catch {
    setState({ trustedPublishers: state.trustedPublishers || [], trustedLoaded: true });
  }
}

/** 发行者来源中文标签。 */
export function publisherSourceLabel(src?: string) {
  const map: Record<string, string> = { npm: "npm", github: "GitHub", gitlab: "GitLab", git: "git", "package.json": "package.json", registry: "registry", manual: "manual", unknown: "?" };
  return map[src || ""] || src || "package.json";
}

/** 显示一条自动消失的提示（功能打开结果 / 上下文提示）。 */
export function showOpenHint(text: string, ms?: number) {
  setState({ openHint: { text, at: Date.now() } });
  setTimeout(() => {
    // 只清掉自己那条（并发提示不互相误删）
    if (state.openHint && state.openHint.text === text) setState({ openHint: null });
  }, ms || 2600);
}

/** 按 label/title/文本找页面上可点击元素（通用 fallback 触发；contains 宽松匹配）。 */
export function findButtonByLabel(label: string, { contains = false } = {}): HTMLElement | null {
  if (!label) return null;
  const norm = String(label).trim();
  const normL = norm.toLowerCase();
  const nodes = [...document.querySelectorAll<HTMLElement>("button, [role=button], [data-topbar-id]")];
  const exact = nodes.find((b) =>
    (b.getAttribute("title") || "") === norm ||
    (b.getAttribute("aria-label") || "") === norm ||
    (b.textContent || "").trim() === norm ||
    (b.getAttribute("data-topbar-id") || "").split(":").pop() === norm,
  );
  if (exact) return exact;
  if (!contains) return null;
  return nodes.find((b) =>
    ((b.getAttribute("title") || "") + " " + (b.getAttribute("aria-label") || "") + " " +
      (b.textContent || "") + " " + (b.getAttribute("data-topbar-id") || ""))
      .toLowerCase().includes(normL),
  ) || null;
}

/** 点击宿主顶栏条目（data-topbar-id 容器或其内 button）。 */
function clickTopbarEntry(el: HTMLElement) {
  const btn = el.matches("button") ? el : (el.querySelector("button") as HTMLElement || el);
  btn.click();
}

/** data-topbar-id 容器里是否有真实可点的控件（组件渲染 null 时容器仍在但为空）。 */
function entryClickable(el: HTMLElement): boolean {
  return !!(el.matches("button") || el.querySelector("button, [role='button']"));
}

/** 读宿主客户端注册表（window.__piWebExtUI）某扩展在某插槽的注册条目（含 meta.label/title，比 manifest 声明准确）。 */
export function regItemsOf(slot: string, extId: string): any[] {
  const store = typeof window !== "undefined" ? (window as any).__piWebExtUI : undefined;
  const items = (store && store.items && store.items[slot]) || [];
  return items.filter((it: any) => it.extId === extId || (typeof it.id === "string" && it.id.indexOf(extId + ":") === 0));
}

export function topbarRegs(extId: string) {
  return [...regItemsOf("toolbar", extId), ...regItemsOf("sessionTopbar", extId)];
}

/** 在元素上打短暂高亮并滚动到可见（定位"打开"结果的视觉反馈）。 */
export function flashElement(el: Element | null) {
  if (!el || typeof el.getBoundingClientRect !== "function") return;
  const h = el as HTMLElement;
  const prev = {
    outline: h.style.outline, outlineOffset: h.style.outlineOffset,
    boxShadow: h.style.boxShadow, transition: h.style.transition,
  };
  h.style.transition = "outline 0.15s, box-shadow 0.15s";
  h.style.outline = "2px solid rgba(217,119,6,0.9)";
  h.style.outlineOffset = "2px";
  h.style.boxShadow = "0 0 0 4px rgba(217,119,6,0.25)";
  try { h.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" }); } catch {}
  setTimeout(() => {
    h.style.outline = prev.outline;
    h.style.outlineOffset = prev.outlineOffset;
    h.style.boxShadow = prev.boxShadow;
    h.style.transition = prev.transition;
  }, 2200);
}

/** 会话级插槽的常驻 UI 定位元素（chatInputTop→输入区；sessionRowActions→当前会话行）。 */
export function locateContextElement(slot: string, currentSession: any): HTMLElement | null {
  if (slot === "chatInputTop") {
    const input = document.querySelector("[data-chat-input]");
    if (input) return (input.closest("div") as HTMLElement) || (input as HTMLElement);
    return null;
  }
  if (slot === "sessionRowActions") {
    if (!currentSession || !currentSession.cwd) return null;
    const cwd = currentSession.cwd;
    const short = cwd.replace(/^\/home\/[^/]+/, "~");
    const base = cwd.split("/").pop();
    const cands = [...document.querySelectorAll("div")].filter((d) => {
      const x = (d.textContent || "").replace(/\s+/g, " ");
      if (x.indexOf(cwd) === -1 && x.indexOf(short) === -1 && !(base && x.indexOf(base) !== -1)) return false;
      if (d.querySelectorAll("button").length === 0) return false;
      const r = d.getBoundingClientRect();
      return r.width > 30 && r.width < 420 && r.height > 10 && r.height < 200;
    });
    if (!cands.length) return null;
    cands.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height);
    });
    return cands[0];
  }
  return null;
}

/** 常驻插槽（pages/banners）的宿主渲染容器定位。 */
export function locateSlotHost(slot: string): Element | null {
  if (slot === "banners") {
    const b = document.querySelector("[class*='banner'], [class*='Banner']");
    return b || null;
  }
  if (slot === "pages") {
    const main = document.querySelector("main, [class*='main'], [class*='Main']");
    return main || document.body;
  }
  return null;
}

/** 打开 ⋯ 溢出菜单并点扩展注册条目；命中调 onHit、失败调 onMiss（异步 120ms 后执行）。 */
function openTopbarOverflow(regs: any[], label: string, where: string, onHit: () => void, onMiss: () => void) {
  // Host topbar ⋯ button label follows host locale (zh "更多" / en "More") — match both.
  const more = [...document.querySelectorAll("button")].find(
    (b) => {
      const s = b.getAttribute("aria-label") || b.getAttribute("title") || "";
      return s === "更多" || s === "More";
    },
  );
  if (!more) { onMiss(); return; }
  const wasOpen = !!document.querySelector("[data-topbar-dropdown]");
  if (!wasOpen) more.click();
  setTimeout(() => {
    const menu = document.querySelector("[data-topbar-dropdown]");
    if (!menu) { if (!wasOpen) more.click(); onMiss(); return; }
    const keys = [label];
    for (const r of regs) {
      if (r && r.meta) {
        // label/title 可能是 "i18n:<key>" 原始 key——菜单 DOM 里是宿主解析后的文案，须解析后再匹配
        const rl = resolveExtItemText(r.extId, r.meta.label);
        const rt = resolveExtItemText(r.extId, r.meta.title);
        if (rt) keys.push(String(rt));
        if (rl) keys.push(String(rl));
      }
      if (r && r.id) keys.push(String(r.id).split(":").pop()!);
    }
    const hit = [...menu.querySelectorAll("[role=menuitem]")].find((mi) => {
      const btn = mi.querySelector("button");
      const hay = ((btn && (btn.getAttribute("title") || btn.getAttribute("aria-label") || "")) || "") +
        " " + (mi.textContent || "").replace(/\s+/g, " ");
      return keys.some((k) => k && hay.indexOf(k) !== -1);
    });
    const btn = hit && (hit.querySelector("button") || hit);
    if (btn) { (btn as HTMLElement).click(); onHit(); return; }
    if (!wasOpen) more.click();
    onMiss();
  }, 120);
}

/** 打开其他弹窗后把自己降到后面（新弹窗置前；面板头部「置于顶层」可恢复）。 */
export function dropToBack() {
  if (!state.zBack) setState({ zBack: true });
}

/** 触发扩展顶栏入口：精确 data-topbar-id → 注册项同后缀优先 → 目标在 ⋯ 溢出则异步开菜单点它。
 *  所有路径自带反馈提示；返回是否已触发（溢出异步发起也视为触发）。 */
function openTopbarEntry(extId: string, item: any, label: string, where: string) {
  let el = document.querySelector<HTMLElement>('[data-topbar-id="' + (extId + ":" + item.id) + '"]');
  if (el && entryClickable(el)) { clickTopbarEntry(el); showOpenHint(t("ext.slotOpened", { label })); dropToBack(); return true; }
  const regs = topbarRegs(extId);
  const want = item && item.id;
  // 优先注册 id 与声明 id 同后缀的项（声明↔注册可能不一致，同后缀才最可能是目标）
  const preferred = want ? regs.find((r) => String(r.id).split(":").pop() === want) : null;
  const target = preferred || regs[0];
  if (target) {
    el = document.querySelector<HTMLElement>('[data-topbar-id="' + target.id + '"]');
    // 注意：容器 div 可能存在但内部组件渲染了 null（如被 feature 隐藏）——entryClickable
    // 检出无真实可点控件时不能当成功，应落到虚空创建
    if (el && entryClickable(el)) { clickTopbarEntry(el); showOpenHint(t("ext.slotOpened", { label })); dropToBack(); return true; }
    // 虚空创建：条目已注册但未渲染到顶栏（如被 feature 门控）→ 离屏挂载其组件并自动触发
    // 原点击行为；严格优于溢出菜单猜测（组件不在 DOM 时菜单里必然也没有）。另传
    // virtual:true 约定：组件若有自身显隐逻辑可据此放行渲染真实控件
    if (target.render && typeof target.render === "function") {
      setState({ virtualClick: { render: target.render, key: Date.now() } });
      showOpenHint(t("ext.slotOpened", { label }));
      dropToBack();
      return true;
    }
    // 目标在 ⋯ 溢出：异步开菜单点它
    openTopbarOverflow([target], label, where,
      () => { showOpenHint(t("ext.slotOpened", { label })); dropToBack(); },
      () => showOpenHint(t("ext.slotNoDirect", { where })),
    );
    return true;
  }
  return false;
}

/** 直接打开扩展插槽条目（不依赖按钮可见性）：
 *  1) 注册条目自带的 meta.open（扩展显式自注册，最可靠）
 *  2) services 约定 <extId>.open（DI 方案 P2：getExtService("<extId>.open")，model-check / model-wizard / ai-schedule / git-review 等已注册）
 *  3) 全局约定 window.__<extIdCamel>Open（旧通道兜底，生产旧 core 过渡期）
 *  命中并调用成功返回 true。 */
function tryDirectOpen(extId: string, slot: string, item: any) {
  if (!extId || !item) return false;
  const want = item.id;
  // 1) 该插槽注册条目自带的 meta.open
  const regs = regItemsOf(slot, extId);
  const hit = want ? regs.find((r) => String(r.id).split(":").pop() === want) : regs[0];
  if (hit && hit.meta && typeof hit.meta.open === "function") {
    try { hit.meta.open(); return true; } catch {}
  }
  // 2) services 约定 <extId>.open（DI 方案 P2）
  const svcOpen = ctxFull?.getExtService?.(extId + ".open");
  if (typeof svcOpen === "function") {
    try { svcOpen(); return true; } catch {}
  }
  // 3) 全局约定 __<extIdCamel>Open（旧通道兜底）
  const camel = String(extId).replace(/-([a-z0-9])/g, (_, c: string) => String(c).toUpperCase());
  const g = typeof window !== "undefined" ? (window as any)["__" + camel + "Open"] : undefined;
  if (typeof g === "function") {
    try { g(); return true; } catch {}
  }
  return false;
}

/** 打开扩展的某个插槽功能：global 直接触发；context 以当前会话为上下文定位（滚动+高亮）。
 *  [懒加载 v2 §4.8] 目标扩展未物化（懒加载）→ 先经 ensureMaterialized 按需物化再走打开链路：
 *  物化前其注册条目 / services / 全局通道全部缺席，直接走旧链路只会落「定位不到」死胡同。
 *  旧宿主（无 ensureMaterialized）原样降级。 */
export function openSlotItem(extId: string, slot: string, item: any, currentSession: any) {
  const loader = ctxFull?.extLoaderState?.();
  if (extId && loader && !loader.materialized.includes(extId)) {
    void Promise.resolve(ctxFull?.ensureMaterialized?.(extId))
      .catch(() => {})
      .then(() => { openSlotItemNow(extId, slot, item, currentSession); });
    return;
  }
  openSlotItemNow(extId, slot, item, currentSession);
}

function openSlotItemNow(extId: string, slot: string, item: any, currentSession: any) {
  const label = resolveItemLabel(extId, item);
  // where keys ("i18n:ext.slotWhere.*") belong to extman's own table; bare slot-name fallback stays as-is
  const where = resolveExtItemText(SELF_ID, item && item.where) || slot;

  // 会话级插槽（chatInputTop / sessionRowActions 等）：无开关，是当前会话内的常驻 UI。
  // 打开 = 以当前会话为上下文，定位到功能实际位置（滚动 + 高亮），不再是死胡同提示。
  if (item && item.context === "context") {
    if (!currentSession) {
      showOpenHint(t("ext.slotNeedSession", { where }) + "：" + label);
      return;
    }
    const el = locateContextElement(slot, currentSession);
    if (el) {
      flashElement(el);
      showOpenHint(t("ext.slotLocated", { where }) + "：" + label);
    } else {
      showOpenHint(t("ext.slotNeedSession", { where }) + "：" + label);
    }
    return;
  }

  // 直接打开优先：扩展在注册条目上自带的 meta.open / 全局约定 window.__<extId>Open
  if (tryDirectOpen(extId, slot, item)) {
    showOpenHint(t("ext.slotOpened", { label }));
    dropToBack();
    return;
  }

  // toolbar / sessionTopbar：顶栏入口（行内 data-topbar-id → 注册项 → ⋯ 溢出）。
  if (slot === "toolbar" || slot === "sessionTopbar") {
    if (openTopbarEntry(extId, item, label, where)) return;
    const btn = findButtonByLabel(label, { contains: true });
    if (btn) { btn.click(); showOpenHint(t("ext.slotOpened", { label })); dropToBack(); return; }
    // 虚空创建：条目已注册但不在 DOM（如被 feature 隐藏）→ 离屏挂载组件并自动触发其 click
    const regs2 = regItemsOf(slot, extId);
    const wantId2 = item && item.id;
    const hit = (wantId2 ? regs2.find((r: any) => String(r.id).split(":").pop() === wantId2) : null) || regs2[0];
    if (hit && typeof hit.render === "function") {
      setState({ virtualClick: { render: hit.render, key: Date.now() } });
      showOpenHint(t("ext.slotOpened", { label }));
      dropToBack();
      return;
    }
    showOpenHint(t("ext.slotNoDirect", { where }));
    return;
  }

  // dialogs：弹窗由扩展入口按钮（通常是顶栏）开关——触发该入口打开面板。
  if (slot === "dialogs") {
    if (openTopbarEntry(extId, item, label, where)) return;
    const btn = findButtonByLabel(label, { contains: true });
    if (btn) { btn.click(); showOpenHint(t("ext.slotOpened", { label })); dropToBack(); return; }
    showOpenHint(t("ext.slotNoDirect", { where }));
    return;
  }

  // sidebar / sidebarFooter / 其他 global：按 label/title 找按钮点击。
  const btn = findButtonByLabel(label, { contains: true });
  if (btn) { btn.click(); showOpenHint(t("ext.slotOpened", { label })); return; }
  if (openTopbarEntry(extId, item, label, where)) return;

  // 常驻渲染（pages/banners）或无独立入口：定位到渲染位置（滚动 + 高亮）。
  const host = locateSlotHost(slot);
  if (host) {
    flashElement(host);
    showOpenHint(t("ext.slotLocated", { where }) + "：" + label);
    return;
  }
  showOpenHint(t("ext.slotNoDirect", { where }));
}

// ---------- 数据操作 ----------
export async function refreshStatus() {
  try {
    // locale drives the server-side DESC.<locale>.md / DESC.<lang>.md markdown-description fallback.
    const r = await fetch(apiUrl("/api/extensions/aiti-extman/status?locale=" + encodeURIComponent(currentLocaleKey())), { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    let sel = state.selected;
    if (!sel || sel.kind !== "local" || !d.extensions[sel.id]) {
      if (!sel || sel.kind !== "online") {
        const ids = Object.keys(d.extensions || {})
          .filter((id) => d.extensions[id].enabled !== false)
          .sort();
        sel = ids[0] || { kind: "local", id: Object.keys(d.extensions || {}).sort()[0] };
        if (sel) sel = { kind: "local", id: sel };
        else sel = null;
      }
    }
    setState({ status: d, selected: sel });
  } catch (e) {
    const errMsg = String((e as any) && (e as any).message || e);
    console.error("[aiti-extman] ❌ " + errMsg);
    setState({ error: errMsg });
  }
}

/**
 * Left-list order: updatable (enabled) extensions first, then enabled alphabetically,
 * then disabled ones. Disabled stays a trailing group regardless of updates — a disabled
 * extension that happens to be outdated must not jump above the active ones.
 * `isUpdatable` comes from the caller so ordering and the list badge share one verdict.
 */
export function sortedLocalIds(status: any, isUpdatable?: ((id: string) => boolean) | null) {
  const exts = (status && status.extensions) || {};
  const updRank = (id: string) => (isUpdatable && isUpdatable(id) && exts[id].enabled !== false ? 0 : 1);
  return Object.keys(exts).sort((a, b) => {
    const da = exts[a].enabled === false ? 1 : 0;
    const db = exts[b].enabled === false ? 1 : 0;
    return updRank(a) - updRank(b) || da - db || a.localeCompare(b);
  });
}

let registryInFlight: Promise<void> | null = null;
/** Load the online catalog once. A failed attempt stays retryable (registryLoaded only flips on
 *  success) and concurrent callers share the in-flight request. */
export function loadRegistry(): Promise<void> {
  if (state.registryLoaded) return Promise.resolve();
  if (registryInFlight) return registryInFlight;
  registryInFlight = (async () => {
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-extman/registry"), { cache: "no-store" });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || "HTTP " + r.status);
      setState({ registryData: d, registryError: null, registryLoaded: true });
    } catch (e) {
      setState({ registryError: String((e as any) && (e as any).message || e), registryLoaded: false });
    } finally {
      registryInFlight = null;
    }
  })();
  return registryInFlight;
}

let updatesInFlight: Promise<void> | null = null;
/**
 * Dual-source update check. Phase 1 asks for the registry-only verdict (one HTTP
 * round-trip) so the list updates immediately; phase 2 asks for the authoritative
 * npm + git verdict and overrides it. Failures keep the previous/partial result — a
 * failed check must never look like "up to date". No polling: panel open / refresh.
 */
export async function loadUpdates(force = false) {
  if (updatesInFlight) return updatesInFlight;
  const p = (async () => {
    setState({ updatesChecking: true });
    try {
      const pr = await fetch(apiUrl("/api/extensions/aiti-extman/updates?phase=registry" + (force ? "&force=1" : "")), { cache: "no-store" });
      const pd = await pr.json();
      if (pr.ok && !pd.error && pd.updates) {
        setState({ updates: pd.updates, updatesPartial: !!pd.partial, updatesStale: !!pd.stale });
      }
    } catch { /* partial phase is an optimization only */ }
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-extman/updates" + (force ? "?force=1" : "")), { cache: "no-store" });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || "HTTP " + r.status);
      setState({ updates: d.updates || {}, updatesPartial: !!d.partial, updatesStale: !!d.stale });
      if (!force && d.stale) {
        // The server replayed its persisted verdict: keep it on screen while the fresh
        // check runs, then swap in the new one (badge stays visible either way).
        const fr = await fetch(apiUrl("/api/extensions/aiti-extman/updates?force=1"), { cache: "no-store" });
        const fd = await fr.json();
        if (fr.ok && !fd.error) setState({ updates: fd.updates || {}, updatesPartial: !!fd.partial, updatesStale: false });
      }
    } catch {
      // Keep whatever the partial phase produced (updatesPartial stays true).
    } finally {
      setState({ updatesChecking: false });
    }
  })();
  updatesInFlight = p;
  try {
    await p;
  } finally {
    updatesInFlight = null;
  }
}

/** 轻量 semver gt（与服务端 semverGt 同逻辑：numeric x.y.z[-pre]，prerelease 逐段）。 */
export function semverGt(a: string, b: string): boolean {
  const parse = (v: string) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(String(v).trim());
    return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null } : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i];
  if (pa.pre && pb.pre) {
    const xa = pa.pre.split(".");
    const xb = pb.pre.split(".");
    for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
      const x = xa[i];
      const y = xb[i];
      if (x === undefined) return false;
      if (y === undefined) return true;
      if (/^\d+$/.test(x) && /^\d+$/.test(y)) { const d = Number(x) - Number(y); if (d) return d > 0; }
      else if (x !== y) return x > y;
    }
    return false;
  }
  if (pa.pre) return false;
  if (pb.pre) return true;
  return false;
}

/**
 * 操作入口（UI 层统一走这里）：disable/remove 前做依赖影响检查——
 * 存在已启用依赖者（clientDependsOn 指向它）时改弹自绘确认（pendingDependents），
 * 确认后由 DependentsDialog 直接调 execOp 绕过本检查（避免死循环）。
 */
export function runOp(action: string, extra: Record<string, unknown>) {
  if ((action === "disable" || action === "remove") && extra && typeof extra.id === "string") {
    // 警告口径（依赖与能力模型 §5.3）：client 预取边 + 硬依赖边（含能力解析链）；optional 永不警告
    const clientDeps = clientDependents(extra.id);
    const hardDeps = hardDependents(extra.id);
    if (clientDeps.length > 0 || hardDeps.length > 0) {
      setState({ pendingDependents: { action, id: extra.id, clientDeps, hardDeps } });
      return Promise.resolve();
    }
  }
  return execOp(action, extra);
}

export async function execOp(action: string, extra: Record<string, unknown>) {
  const key = action + ":" + ((extra as any) && ((extra as any).busyId || (extra as any).id || (extra as any).source) || "");
  // 立即给用户「处理中」反馈：ops（尤其 enable/disable/install）服务端要全量重载扩展，
  // 秒级耗时；banner + 开关 spinner 让用户知道点击已生效、正在后台应用。
  setState({ busyKey: key, applying: t("ext.applying"), error: null, message: null });
  try {
    const r = await fetch(apiUrl("/api/extensions/aiti-extman/ops"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...extra }),
    });
    const d = await r.json();
    // Host-version requirement: the server refused an install that needs a newer pi-web.
    // Not an error — show the actionable dialog and let the user override explicitly.
    if (d && d.code === "host_incompatible") {
      setState({
        pendingHostCompat: {
          kind: "source",
          source: (extra as any)?.source,
          docsUrl: (extra as any)?.docsUrl,
          id: d.id,
          hostCompat: d.hostCompat,
        },
        busyKey: null, applying: null, error: null, message: null,
      });
      return;
    }
    if (!r.ok && !d.needsTrust) throw new Error(d.error || "HTTP " + r.status);
    // VSCode 式 trust：发行者未信任 → 弹信任确认（不视为错误），确认后带 trust:true 重发。
    if (d.needsTrust) {
      setState({
        pendingTrust: {
          kind: "source",
          source: d.source || extra.source,
          docsUrl: d.docsUrl || extra.docsUrl,
          id: d.id,
          publisher: d.publisher,
          publisherHint: (extra as any).publisherHint,
          zipName: d.zipName,
        },
        busyKey: null, applying: null, error: null, message: null,
      });
      return;
    }
    if (d.error) throw new Error(d.error);
    // 响应带全量状态则直接采用（enable/disable 旧响应不带时退回主动拉取）。
    if (d.extensions) {
      let sel = state.selected;
      if (action === "install" && d.id) sel = { kind: "local", id: d.id };
      else if ((action === "remove" || action === "enable" || action === "disable") && d.id) sel = { kind: "local", id: d.id };
      if (!sel || (sel.kind === "local" && !d.extensions[sel.id])) {
        const ids = Object.keys(d.extensions || {}).filter((id) => d.extensions[id].enabled !== false).sort();
        sel = ids[0] ? { kind: "local", id: ids[0] } : null;
      }
      setState({ status: d, selected: sel });
    } else {
      await refreshStatus();
    }
    // 功能管理变更 → 经统一通知管道（window CustomEvent 总线）广播，扩展客户端监听后按 detail 更新（不轮询）
    if (action === "set-feature" && d && d.id && d.featureId) {
      const detail = (d.value !== undefined && typeof d.value === "string")
        ? { extId: d.id, featureId: d.featureId, value: d.value }
        : { extId: d.id, featureId: d.featureId, enabled: d.enabled !== false };
      try { window.dispatchEvent(new CustomEvent("pi-web:ext-features-changed", { detail })); } catch {}
    }
    await syncClient();
    const msgs: Record<string, string> = {
      install: "ext.msgInstalled", remove: "ext.msgRemoved",
      enable: "ext.msgEnabled", disable: "ext.msgDisabled", reload: "ext.msgReloaded",
      "set-feature": "ext.msgFeatureSet",
      "set-pin": "ext.msgPinned", "set-dev-priority": "ext.msgPinned",
      trust: "ext.msgTrusted", untrust: "ext.msgUntrusted",
    };
    setState({ message: installResultHint(t(msgs[action] || "ext.msgReloaded"), action === "install" ? (d as any)?.protocolCheck : null, action === "install" ? (d as any)?.hostCompat : null), busyKey: null, applying: null });
    if (action === "trust" || action === "untrust" || action === "install") void refreshTrusted();
    // 安装/卸载改变了本地版本 → 强制重查 npm 更新（服务端缓存已随 install/remove 作废，这里 force 拉新）
    if (action === "install" || action === "remove") void loadUpdates(true);
  } catch (e) {
    setState({ error: String((e as any) && (e as any).message || e), busyKey: null, applying: null });
    console.error('[aiti-extman] ❌ ' + String((e as any) && (e as any).message || e))
  }
}

let updateAllInFlight: Promise<void> | null = null;
/**
 * Install every installable update (npm / git source) in one server-side pass.
 * The server installs each target, reconciles shared deps and reloads once.
 */
export async function updateAll() {
  if (updateAllInFlight) return updateAllInFlight;
  const p = (async () => {
    setState({ busyKey: "*", applying: t("ext.updatingAll"), error: null, message: null });
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-extman/update-all"), { method: "POST", cache: "no-store" });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || "HTTP " + r.status);
      if (d.extensions) {
        const ids = Object.keys(d.extensions).filter((id) => d.extensions[id].enabled !== false).sort();
        const sel = state.selected;
        setState({
          status: d,
          selected: sel && sel.kind === "local" && d.extensions[sel.id] ? sel : (ids[0] ? { kind: "local", id: ids[0] } : null),
        });
      } else {
        await refreshStatus();
      }
      await syncClient();
      const list = Array.isArray(d.updated) ? d.updated : [];
      const skipped = list.filter((u: any) => u.ok === false && u.skipped && u.code === "host_incompatible");
      const failed = list.filter((u: any) => !u.ok && !(u.skipped && u.code === "host_incompatible"));
      const okCount = list.filter((u: any) => u.ok).length;
      const skippedNote = skipped.length ? t("ext.msgUpdatedSkippedHost", { count: String(skipped.length) }) : "";
      setState({
        message: failed.length
          ? t("ext.msgUpdatedSome", { ok: String(okCount), failed: String(failed.length) })
          : skipped.length
            ? skippedNote
            : t("ext.msgUpdatedAll", { count: String(okCount) }),
        busyKey: null,
        applying: null,
      });
      void loadUpdates(true);
    } catch (e) {
      setState({ error: String((e as any) && (e as any).message || e), busyKey: null, applying: null });
    }
  })();
  updateAllInFlight = p;
  try {
    await p;
  } finally {
    updateAllInFlight = null;
  }
}

async function syncClient() {
  // resyncOnly：extman 所有 ops（install/remove/enable/disable/reload）服务端都已在
  // 同一请求内完成全量重载并在响应里带了最新状态——这里只需补拉 manifest + 反卷
  // client 缓存；再 POST /reload 会重复一轮全量 shutdown→loadAll→startAll（白等数秒）。
  // 旧宿主不认参数（忽略 → 全量 reload），兼容降级只是变慢不变错。
  try { if (ctxReload) await ctxReload({ resyncOnly: true }); } catch {}
  if (ctxLoaderState) setState({ loader: ctxLoaderState() as typeof state.loader });
}

/** 打开面板时同步一次 client 加载状态（旧 register 内联逻辑）。 */
export function syncLoader() {
  if (ctxLoaderState) setState({ loader: ctxLoaderState() as typeof state.loader });
}

/** zip 上传安装：multipart POST install-zip（与 runOp 同响应处理）。trust=true 表示已确认信任发行者。 */
export async function runInstallZip(file: File, trust?: boolean, allowIncompatibleHost?: boolean) {
  setState({ busyKey: "install:zip:" + file.name, applying: t("ext.applying"), error: null, message: null });
  try {
    const fd = new FormData();
    fd.append("file", file, file.name);
    if (trust) fd.append("trust", "1");
    if (allowIncompatibleHost) fd.append("allowIncompatibleHost", "1");
    const r = await fetch(apiUrl("/api/extensions/aiti-extman/install-zip"), { method: "POST", body: fd });
    const d = await r.json();
    if (d && d.code === "host_incompatible") {
      setState({
        pendingHostCompat: { kind: "zip", file, id: d.id, docsUrl: d.docsUrl, hostCompat: d.hostCompat },
        busyKey: null, applying: null, error: null, message: null,
      });
      return;
    }
    if (!r.ok && !d.needsTrust) throw new Error(d.error || "HTTP " + r.status);
    // 发行者未信任 → 弹信任确认（保留 File 以便确认后重发）。
    if (d.needsTrust) {
      setState({
        pendingTrust: { kind: "zip", file, id: d.id, publisher: d.publisher, zipName: d.zipName },
        busyKey: null, applying: null, error: null, message: null,
      });
      return;
    }
    if (d.error) throw new Error(d.error);
    if (d.extensions) {
      let sel = state.selected;
      if (d.id) sel = { kind: "local", id: d.id };
      if (!sel || (sel.kind === "local" && !d.extensions[sel.id])) {
        const ids = Object.keys(d.extensions).filter((id) => d.extensions[id].enabled !== false).sort();
        sel = ids[0] ? { kind: "local", id: ids[0] } : null;
      }
      setState({ status: d, selected: sel });
    } else {
      await refreshStatus();
    }
    await syncClient();
    setState({ message: installResultHint(t("ext.msgInstalled"), (d as any)?.protocolCheck, (d as any)?.hostCompat), busyKey: null, applying: null });
    void refreshTrusted();
    void loadUpdates(true); // zip 覆盖安装后版本可能已变
  } catch (e) {
    setState({ error: String((e as any) && (e as any).message || e), busyKey: null, applying: null });
    console.error('[aiti-extman] ❌ ' + String((e as any) && (e as any).message || e))
  }
}

/**
 * "Install anyway" in the host-version dialog: re-send the same install with allowIncompatibleHost.
 * The server screens BEFORE removing the old directory, so the refusal left the installed version
 * untouched; an override is recorded in the install meta.
 */
export function installAnywayHostCompat() {
  const p = state.pendingHostCompat;
  if (!p) return;
  setState({ pendingHostCompat: null });
  if (p.kind === "zip") void runInstallZip(p.file, true, true);
  else void runOp("install", { source: p.source, docsUrl: p.docsUrl, trust: true, allowIncompatibleHost: true });
}

/** Install-result hint: protocol state (pi-web-ext-protocol.md) and an invalid host-version declaration. */
function installResultHint(base: string, protocolCheck: any, hostCompat: any): string {
  const withProtocol = installProtocolHint(base, protocolCheck);
  if (!hostCompat || hostCompat.state !== "invalid") return withProtocol;
  return withProtocol + " · " + t("ext.hostCompatInstallInvalid", { declared: String(hostCompat.declared ?? "?") });
}

/** 安装结果附协议检查提示（docs/pi-web-ext-protocol.md；仅非 ok 时追加，纯增项不 bump 无提示）。 */
function installProtocolHint(base: string, protocolCheck: any): string {
  const pc = protocolCheck;
  if (!pc || !pc.state || pc.state === "ok") return base;
  const stateKey: Record<string, string> = {
    stale: "ext.protocolStale", incompatible: "ext.protocolIncompatible",
    missing: "ext.protocolMissing", invalid: "ext.protocolInvalid", too_new: "ext.protocolTooNew",
  };
  return pc.state === "too_new"
    ? base + " · " + t("ext.protocolInstallTooNew", { declared: pc.declared ?? "?", current: pc.current })
    : base + " · " + t("ext.protocolInstallWarn", { declared: pc.declared ?? "(legacy)", current: pc.current, state: t(stateKey[pc.state] || "ext.protocol") });
}

/** 订阅核心状态 + 界面语言变化：语言切换时也强刷（展示名/t() 文案跟随）。 */
export function subscribeAll(fn: () => void): () => void {
  const unsubState = subscribe(fn);
  // Locale switch must also re-fetch: DESC.<locale>.md markdown descriptions are resolved server-side.
  const onLocale = () => { fn(); void refreshStatus().catch(() => { /* keep the last payload */ }); };
  window.addEventListener("pi-web:locale-changed", onLocale);
  // The shared display-name registry loads asynchronously (one manifest fetch); repaint when it lands,
  // otherwise English mode keeps showing ids for Chinese-named extensions until something else changes.
  const unsubRegistry = onExtRegistryReady(fn);
  return () => { unsubState(); unsubRegistry(); window.removeEventListener("pi-web:locale-changed", onLocale); };
}

/** 本地条目是否命中搜索（id / name / 描述字段；双语名都参与匹配；错字容忍与拼音搜索见各 helper）。 */
export function localMatches(id: string, e: any, q: string) {
  if (!q) return true;
  const s = q.toLowerCase();
  const display = extUi18nExact(id)["ext.displayName"] || e.name || ""; // self-description entry (current locale) + raw manifest text (zh source) both go into hay
  const hay = (id + " " + (e.name || "") + " " + display + " " + ((e.packageInfo && e.packageInfo.name) || "") + " " + (e.pinyin || "")).toLowerCase();
  const qNorm = s.replace(/\s+/g, ""); // fuwu suidao → fuwusuidao（拼音连写匹配；额外宽松形态）
  return hay.includes(s) || (!!qNorm && hay.includes(qNorm)) || typoMatch(q, hay) || (!!qNorm && typoMatch(qNorm, hay));
}

/** 在线条目是否命中搜索（双语名都参与匹配；错字容忍同上；拼音复用本地同 id 条目的富化字段）。 */
export function onlineMatches(ext: any, q: string) {
  if (!q) return false; // 空搜索只显示本地
  const s = q.toLowerCase();
  const display = extUi18nExact(ext.id)["ext.displayName"] || ext.name || "";
  const pinyin = (state.status && state.status.extensions && state.status.extensions[ext.id] && state.status.extensions[ext.id].pinyin) || "";
  const hay = [ext.id, ext.name, display, ext.description, ext.category, (ext.tags || []).join(" "), pinyin]
    .filter(Boolean).join(" ").toLowerCase();
  const qNorm = s.replace(/\s+/g, "");
  return hay.includes(s) || (!!qNorm && hay.includes(qNorm)) || typoMatch(q, hay) || (!!qNorm && typoMatch(qNorm, hay));
}

// ---------- 在线注册表辅助 ----------
export function registryDocUrl(ext: any) {
  return ext.docs ? AITI_DOCS_BASE + ext.docs : AITI_REGISTRY_PAGE + ext.id + ".html";
}

export function registryInstallSource(ext: any): string | null {
  if (ext.npm && ext.npm.trim()) return "npm:" + ext.npm.trim();
  if (ext.repo && ext.repo.trim()) {
    const repo = ext.repo.trim();
    return /^https?:\/\//.test(repo) ? repo : "git:https://github.com/" + repo;
  }
  return null;
}

/** 在线条目 → 发行者（优先注册表 publisher/website 元数据，回退 author + repo/npm 推导）。 */
export function onlinePublisher(ext: any) {
  // 注册表显式 publisher/website（aiti-docs frontmatter 元数据）优先。
  if (ext.publisher && ext.publisher.trim()) {
    return {
      name: ext.publisher.trim(),
      url: (ext.website && ext.website.trim()) || null,
      source: "registry",
      fingerprint: ext.publisher.trim(),
    };
  }
  const name = (ext.author && ext.author.trim()) || null;
  let url = null as string | null;
  let source = "registry";
  if (ext.repo && ext.repo.trim()) {
    url = /^https?:\/\//.test(ext.repo) ? ext.repo.trim() : "https://github.com/" + ext.repo.trim();
    source = "github";
  } else if (ext.npm && ext.npm.trim()) {
    url = "https://www.npmjs.com/package/" + ext.npm.trim();
    source = "npm";
  }
  return { name, url, source, fingerprint: name || url || ext.id };
}

// ---------- ai-helper 唤起（协议升级等 AI 入口） ----------

/**
 * 唤起 aiti-helper 弹窗（懒加载安全：aiti-helper 未物化先 ensureMaterialized 再重试；
 * 未装/旧宿主无 ensureMaterialized → 提示并返回 false）。返回是否已受理。
 */
export function invokeHelper(opts: Record<string, unknown>): boolean {
  const inv = typeof window !== "undefined" ? (window as any).__aitiHelperInvoke : null;
  if (typeof inv === "function") {
    try { inv(opts); return true; } catch { return false; }
  }
  const p = ctxFull?.ensureMaterialized?.("aiti-helper");
  if (p && typeof p.then === "function") {
    void Promise.resolve(p)
      .catch(() => {})
      .then(() => {
        const inv2 = typeof window !== "undefined" ? (window as any).__aitiHelperInvoke : null;
        if (typeof inv2 === "function") inv2(opts);
        else { try { (window as any).alert?.(t("ext.helperMissing")); } catch {} }
      });
    return true;
  }
  try { (window as any).alert?.(t("ext.helperMissing")); } catch {}
  return false;
}
