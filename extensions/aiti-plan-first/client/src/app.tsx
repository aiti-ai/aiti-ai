/**
 * aiti-plan-first · client 主组件（JSX + host-shim 渲染）
 *
 * 结构（对齐 git-trace「哑按钮 + dialogs slot」模式）：
 *   - PlanToolbarButton：宿主顶栏标准按钮（36×36 + borderRight + hover 变色），
 *     图标 = 注册的 icon.svg 经 CSS mask（extIconSpan 同款，颜色跟随 currentColor）——不自绘 svg。
 *     职责纯触发：算锚点 → dispatch `aiti-plan-first-dropdown` 事件。
 *   - PlanDropdownSlot（dialogs slot，常驻）：监听事件打开锚定下拉（⋯ 菜单里点击也能弹出，
 *     不随菜单关闭卸载）；持有 status/SSE/视图/动作全部状态。
 */
import { useState, useEffect, useRef, apiUrl, t, getHostCtx, extSvc } from "./host-shim";
import { dedupeFetch } from "@aiti-ai/ext-shared/dedupe-fetch";
import { useSearchHistory } from "@aiti-ai/ext-shared/use-search-history";
import { SEARCH_HISTORY_CATEGORIES } from "@aiti-ai/ext-shared/search-history-categories";
import { SearchHistoryField, defaultSearchHistoryLabels } from "@aiti-ai/ext-shared/search-history-ui";
import { readPendingPlan, writePendingPlan, type PendingPlan } from "./pending-plan";

// ---------- 会话/工具 ----------

const EXT_API = "/api/extensions/aiti-plan-first";
const DROPDOWN_EVENT = "aiti-plan-first-dropdown";
const REFRESH_EVENT = "aiti-plan-first-refresh";
// 终态方案状态 tag（与服务端 plan-core PLAN_FINAL_PHASES 同源）：已实施/已过时不再跟催
const FINAL_PLAN_PHASES = ["方案/已实施", "方案/已过时"];
const isFinalPlanPhase = (phase?: string | null): boolean => !!phase && FINAL_PLAN_PHASES.includes(phase);

// 下拉面板宽度（加宽以容纳更长的方案文档路径；锚点计算统一依赖此常量）
const DD_WIDTH = 560;

// ── 统一会话状态服务（pi-web.session，方案 docs/pi-web-session-state-and-perf-plan.md §4）──
// 唯一「会话已确立」事实源：仅在 phase=active 时使用 canonical sessionId 发会话请求；
// **禁止 URL ?session= 未验证兜底**（会话已删除时打出幻影请求——实测 status?session=死id）。
// 消费范式：判空降级 + onExtServiceChange 等待（旧宿主/懒加载时序防御）。
let SVC_SESSION: { id: string; cwd: string } | null = null;
let sessionSvcInstalled = false;

function applySessionSnapshot(snap: any): void {
  const next = snap && snap.phase === "active" && snap.sessionId
    ? { id: String(snap.sessionId), cwd: String(snap.session?.cwd ?? "") }
    : null;
  const changed = (SVC_SESSION?.id ?? "") !== (next?.id ?? "");
  SVC_SESSION = next;
  // active 确立/切换/失效 → 让各消费面（工具条/下拉）重拉状态
  if (changed) {
    try { (window as any).dispatchEvent(new Event(REFRESH_EVENT)); } catch { /* ignore */ }
  }
}

/** 挂载统一会话服务订阅（entry.tsx 调用一次；服务缺席时静默降级到 props 通道）。 */
export function installSessionService(ctx: Record<string, any>): void {
  if (sessionSvcInstalled) return;
  sessionSvcInstalled = true;
  const attach = (): boolean => {
    const svc = ctx.getExtService?.("pi-web.session");
    if (!svc?.subscribe) return false;
    svc.subscribe(applySessionSnapshot);
    return true;
  };
  if (!attach()) {
    ctx.onExtServiceChange?.((key: string, phase: string) => {
      if (key === "pi-web.session" && phase === "up") attach();
    });
  }
}

let CURRENT_SESSION: { id?: string; cwd?: string; name?: string } | null = null;
function bindSession(props?: any): void {
  const cs = props?.currentSession;
  if (cs && (cs.id || cs.cwd || cs.name)) CURRENT_SESSION = { id: cs.id, cwd: cs.cwd, name: cs.name };
}

// ── 新建会话 cwd（宿主 toolbar/dialogs 插槽下发 newSessionCwd；旧宿主缺席 → 空串降级）──
// 用途：新会话（尚无 canonical sessionId）时提供「先选方案，创建后自动绑定」能力——
//   选择器列文件需要 cwd、pending 按 cwd 分桶存 localStorage（对齐 session-manager §3.4 pending tags）。
let NEW_SESSION_CWD = "";
// Anti ping-pong: two mounted instances (toolbar button + dropdown slot) mirror their
// own slot props into this module variable; when the host hands different values to the
// two slots (e.g. null-vs-cwd during session switches), symmetric writes used to
// flip-flop the value every render and self-sustain a broadcast/render storm (measured
// ~7.5k REFRESH_EVENT broadcasts per second). An empty value may not override a
// non-empty value written within this window; the next real change (either way) after
// the window settles still applies normally.
const NEW_SESSION_CWD_EMPTY_GUARD_MS = 500;
let newSessionCwdNonEmptyAt = 0;
function bindNewSessionCwd(props?: any): void {
  const c = typeof props?.newSessionCwd === "string" ? props.newSessionCwd : "";
  if (c === NEW_SESSION_CWD) return;
  if (!c && NEW_SESSION_CWD && Date.now() - newSessionCwdNonEmptyAt < NEW_SESSION_CWD_EMPTY_GUARD_MS) return;
  NEW_SESSION_CWD = c;
  if (c) newSessionCwdNonEmptyAt = Date.now();
  refreshView();
}
function getNewSessionCwd(): string { return NEW_SESSION_CWD; }
/** 新会话判定：无 canonical session 且有宿主下发的新会话 cwd（旧宿主拿不到 → 不启用待绑定视图，保持原未绑定视图）。 */
function isNewSessionNow(): boolean { return !getSessionId() && !!getNewSessionCwd(); }
function getSessionId(): string {
  // 1) 统一服务（active canonical，唯一权威）
  if (SVC_SESSION?.id) return SVC_SESSION.id;
  // 2) 插槽 props（宿主列表下发的已解析 id——行内标等场景）
  if (CURRENT_SESSION?.id) return String(CURRENT_SESSION.id);
  // 3) 不做 URL ?session= 兜底（未验证 id 不得发会话请求）
  return "";
}
function getCwd(): string {
  return String(SVC_SESSION?.cwd || CURRENT_SESSION?.cwd || "");
}
/** 会话展示名：优先 name，其次 firstMessage（首条用户输入），再次 id 前 12 位
 *  对齐宿主列表通用契约（AgentSessionPanel.tsx sessionTitle：name || firstMessage || id.slice(0,12)）——之前的 cwd 兜底会导致多个会话显示相同目录名而彼此难辨。
 *  不在 JS 里裁切：返回全量字符串，交给 CSS（flex 1 + overflow:hidden + ellipsis）随面板尺寸自动适应；
 *  aiti-float 让用户可缩放面板 → label 区域实际可用宽度可变，JS 预设上限会过早截断。换行/多空白归一便于阅读。 */
function sessionLabel(cs?: any): string {
  const name = cs?.name;
  if (name) return String(name);
  const fm = cs?.firstMessage;
  if (fm) {
    const s = String(fm).replace(/\s+/g, " ").trim();
    if (s && s !== "(no messages)") return s;
  }
  return "";
}
/** 会话完整 tooltip：名称 + 首条输入 + cwd + id（换行）；firstMessage 全量展示便于识别缩写来源 */
function sessionTooltip(cs?: any): string {
  const parts: string[] = [];
  if (cs?.name) parts.push(String(cs.name));
  if (cs?.firstMessage) {
    const fm = String(cs.firstMessage).replace(/\s+/g, " ").trim();
    if (fm && fm !== "(no messages)") parts.push(fm);
  }
  if (cs?.cwd) parts.push(String(cs.cwd));
  if (cs?.id) parts.push("session: " + String(cs.id));
  return parts.join("\n");
}
async function apiGet(path: string): Promise<any> {
  // cache no-store：status/bindings 是状态型查询，浏览器 HTTP 缓存会让面板拿到旧状态（
  // 实测：unbind 后 refresh 仍渲染已绑定 —— 2026-09 弹窗引导优化中顺手修复）
  // status 读法走 dedupeFetch（重复请求分析 §3.4）：工具条按钮/下拉 slot/行 meta 多消费面
  // 在秒级窗口内同参重拉合一（1.5s 微缓存 + in-flight 单飞）；其余 GET 保持直连。
  if (path.startsWith("/status")) {
    return dedupeFetch(apiUrl(EXT_API + path), { headers: { accept: "application/json" }, cache: "no-store", ttlMs: 1500 }).then((r) => r.json());
  }
  const r = await fetch(apiUrl(EXT_API + path), { headers: { accept: "application/json" }, cache: "no-store" });
  return r.json();
}
async function apiPost(path: string, body: any): Promise<any> {
  const r = await fetch(apiUrl(EXT_API + path), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json();
}

// ---------- bindings 缓存（绑定会话清单 + 各自方案 front-matter tags；GET bindings 一次拉全量，事件失效） ----------
type Bindings = Record<string, { planRel?: string; tags?: string[] }>;
let bindingsCache: Bindings | null = null;
const bindingsListeners = new Set<() => void>();
let bindingsLoading = false;
async function loadBindings(): Promise<void> {
  if (bindingsLoading) return;
  bindingsLoading = true;
  try {
    const r = await fetch(apiUrl(EXT_API + "/bindings"), { headers: { accept: "application/json" }, cache: "no-store" });
    const j = await r.json();
    if (j?.ok) { bindingsCache = j.bindings ?? {}; bindingsListeners.forEach((l) => l()); }
  } catch { /* 网络失败保留旧值 */ }
  bindingsLoading = false;
}
function useBindings(): Bindings {
  const [v, setV] = useState<Bindings | null>(bindingsCache);
  useEffect(() => {
    if (bindingsCache === null) loadBindings();
    const l = () => setV(bindingsCache);
    bindingsListeners.add(l);
    return () => { bindingsListeners.delete(l); };
  }, []);
  return v ?? {};
}

// ---------- 「方案先行」prompt（多语多条，存 aiti-prompts；名字即契约） ----------

const PLAN_PROMPT_DEFAULTS = [
  {
    locale: "zh", name: "方案先行",
    text: "请先设计方案再动手，并把方案落盘到 .md 方案文档（不要只输出消息、不落盘）：1) 先给出设计方案（目标、改动点、影响面、风险），经我确认后写入方案文档再开始实施；2) 执行过程中每完成一步，简短更新进度（可同步方案文档）；3) 全部完成后写一份总结（改动清单、验证结果、遗留事项与后续建议）。方案文档头部请用 front-matter 维护 tags（如 tags: [方案, 主题]，标签可自荐；方案文档必须带状态 tag：方案/评审中、方案/已实施、方案/已过时 之一）。",
  },
  {
    locale: "en", name: "Plan First",
    text: "Plan first, then code — and persist the plan to a .md plan doc (don't just output it as messages): 1) Present a design first (goal, changes, impact, risks), and after my confirmation write it into the plan doc before implementing; 2) Post a short progress update after each step (feel free to sync the plan doc); 3) When done, write a summary (change list, verification, leftovers, follow-ups). Maintain front-matter tags in the plan doc (e.g. tags: [plan, topic]; new tags welcome; plan docs also need exactly one status tag: in-review / implemented / outdated).",
  },
];
function currentLocale(): "zh" | "en" {
  try {
    const v = localStorage.getItem("pi-locale") || navigator.language || "en";
    return String(v).toLowerCase().startsWith("zh") ? "zh" : "en";
  } catch { return "en"; }
}
/** 确保 aiti-prompts 里有各语言的「方案先行」条目（同名不建）；返回条目清单（id=已入库）。
 *  aiti-prompts 缺席 → 返回内置默认文本（id 空）。 */
async function ensurePlanPrompts(): Promise<{ locale: string; name: string; text: string; id?: string }[]> {
  const PAPI = "/api/extensions/aiti-prompts";
  let list: any[] | null = null;
  try {
    const r = await fetch(apiUrl(PAPI + "/prompts"), { headers: { accept: "application/json" } });
    if (r.ok) list = (await r.json())?.prompts ?? [];
  } catch { /* 缺席/网络失败 */ }
  const out: { locale: string; name: string; text: string; id?: string }[] = [];
  for (const def of PLAN_PROMPT_DEFAULTS) {
    const hit = Array.isArray(list) ? list.find((p: any) => p?.name === def.name) : null;
    if (hit) { out.push({ locale: def.locale, name: def.name, text: String(hit.text || def.text), id: hit.id }); continue; }
    if (Array.isArray(list)) {
      try {
        const r = await fetch(apiUrl(PAPI + "/prompts"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: def.name, text: def.text, tags: ["plan-first"], source: "manual" }),
        });
        const j = await r.json();
        if (j?.ok && j.prompt) { out.push({ locale: def.locale, name: def.name, text: String(j.prompt.text || def.text), id: j.prompt.id }); continue; }
      } catch { /* 创建失败 → 内置兜底 */ }
    }
    out.push({ locale: def.locale, name: def.name, text: def.text });
  }
  return out;
}

// ---------- 样式 ----------

// 宿主顶栏按钮标准（git-review/ai-schedule/ai-usage 同款）：36×36 + 右分隔线 + hover 变色
const toolbarBtnStyle: any = {
  display: "flex", alignItems: "center", justifyContent: "center",
  width: 36, height: 36, padding: 0,
  background: "none", borderTop: "none", borderRight: "1px solid var(--border)",
  color: "var(--text-muted)", cursor: "pointer", flexShrink: 0, fontSize: 16, lineHeight: 1,
  transition: "color 0.12s",
};
const menuBtnStyle: any = { ...toolbarBtnStyle, borderRight: "none", width: 30 };

/** 扩展注册图标（icon.svg）CSS-mask 渲染（extIconSpan 同款：颜色跟随 currentColor）——不自绘 svg */
function ExtIcon({ size = 16 }: { size?: number }): any {
  return (
    <span
      aria-hidden
      style={{
        display: "inline-block", width: size, height: size, flexShrink: 0, verticalAlign: "middle",
        background: "currentColor",
        maskImage: `url(${apiUrl("/api/extensions/aiti-plan-first/assets/icon.svg")})`,
        WebkitMaskImage: `url(${apiUrl("/api/extensions/aiti-plan-first/assets/icon.svg")})`,
        maskRepeat: "no-repeat", maskPosition: "center", maskSize: "contain",
      }}
    />
  );
}

// ---------- Visual tokens ----------
// Semantic colors + fonts, all with host CSS-variable fallbacks; tint() builds soft backgrounds.
const TOK = {
  accent: "var(--accent, #4c7dd0)",
  ok: "var(--ok, #3fb950)",
  warn: "var(--warn, #d29922)",
  err: "var(--danger, #f85149)",
  dim: "var(--text-dim)",
  border: "var(--border)",
  panel: "var(--bg-panel)",
  bg: "var(--bg)",
  hover: "var(--bg-hover)",
  mono: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)",
};
const tint = (color: string, pct: number): string => `color-mix(in srgb, ${color} ${pct}%, transparent)`;

// Dropdown shell: header (title + session context) / body / slogan footer, rounded and clipped.
const dropdownStyle = (a: { left: number; top: number }, tall?: boolean): any => ({
  position: "fixed", left: a.left, top: a.top, zIndex: 10060,
  width: DD_WIDTH, maxWidth: "94vw",
  // tall (picker view): fill the remaining viewport height (cap 700); the list scrolls internally.
  maxHeight: tall ? Math.max(340, Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - a.top - 12, 700)) : 380,
  display: "flex", flexDirection: "column",
  background: TOK.panel, color: "var(--text)", border: "1px solid " + TOK.border,
  borderRadius: 14, boxShadow: "0 18px 48px rgba(0,0,0,.38), 0 2px 8px rgba(0,0,0,.16)",
  overflow: "hidden", fontSize: 12.5, lineHeight: 1.5,
});
const ddHeader: any = {
  display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px 9px 14px",
  borderBottom: "1px solid " + TOK.border, background: TOK.bg,
};
const headerTitleRow: any = { display: "flex", alignItems: "center", gap: 8, minWidth: 0 };
const headerIconStyle: any = {
  width: 22, height: 22, borderRadius: 6, flexShrink: 0, color: TOK.accent,
  display: "inline-flex", alignItems: "center", justifyContent: "center",
  background: tint(TOK.accent, 12),
};
const headerTitleStyle: any = { fontWeight: 650, fontSize: 13, letterSpacing: 0.2 };
// Session context bar: name/ID on one line, cwd on the next (long paths ellipsize, click to copy).
const sessionBarStyle: any = { display: "flex", flexDirection: "column", gap: 3, minWidth: 0 };
const sessionTopStyle: any = { display: "flex", alignItems: "center", gap: 6, minWidth: 0 };
const sessionNameStyle: any = {
  fontWeight: 600, fontSize: 12, lineHeight: 1.45, minWidth: 0,
  whiteSpace: "normal", overflowWrap: "anywhere",
};
const sessionMetaStyle: any = { color: TOK.dim, fontSize: 10.5, fontFamily: TOK.mono, flexShrink: 0 };
const sessionCwdRowStyle: any = { display: "flex", alignItems: "center", gap: 5, minWidth: 0, color: TOK.dim, fontSize: 11, fontFamily: TOK.mono };
const sessionCwdTextStyle: any = { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", direction: "rtl", textAlign: "left" };
// Small-screen notice: the sidebar drawer can stay open behind the fullscreen panel.
const dockHintStyle: any = {
  display: "flex", alignItems: "center", gap: 6, minWidth: 0,
  padding: "3px 6px 3px 8px", borderRadius: 6,
  background: tint(TOK.warn, 8), border: "1px solid " + tint(TOK.warn, 25),
  color: TOK.warn, fontSize: 10.5,
};
const dockHintBtnStyle: any = {
  marginLeft: "auto", flexShrink: 0, background: "transparent",
  border: "1px solid " + tint(TOK.warn, 45), borderRadius: 5,
  color: TOK.warn, fontSize: 10, lineHeight: 1.5, padding: "0 6px",
  cursor: "pointer", fontFamily: "inherit",
};
const ddBody: any = { padding: "12px 14px 14px", display: "flex", flexDirection: "column", gap: 10, overflowY: "auto", minHeight: 0, flex: 1 };
const ddFooter: any = {
  padding: "8px 14px", borderTop: "1px solid " + TOK.border, display: "flex",
  alignItems: "center", gap: 6, background: TOK.bg,
};
const actionRowStyle: any = { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginTop: 2 };
const mdRowStyle: any = { display: "flex", alignItems: "center", gap: 6, padding: "4px 6px", borderRadius: 7, border: "1px solid transparent" };
const mdPathStyle: any = { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", direction: "rtl", textAlign: "left" };
const sectionLabelStyle: any = { color: TOK.dim, fontSize: 10.5, fontWeight: 600, letterSpacing: 0.2 };
const tagChipStyle: any = {
  display: "inline-flex", alignItems: "center", gap: 4, background: tint(TOK.accent, 7),
  border: "1px solid " + tint(TOK.accent, 22), borderRadius: 999, padding: "1px 8px", fontSize: 10.5, lineHeight: 1.7,
};
const tagXStyle: any = {
  background: "none", border: "none", padding: 0, cursor: "pointer",
  color: TOK.dim, fontSize: 10, lineHeight: 1, display: "inline-flex",
};
const tagInputStyle: any = {
  width: 84, background: TOK.bg, border: "1px dashed " + TOK.border, borderRadius: 999,
  padding: "1px 9px", fontSize: 10.5, color: "inherit", outline: "none", fontFamily: "inherit",
};
const searchInputStyle: any = {
  width: "100%", boxSizing: "border-box", background: TOK.bg, border: "1px solid " + TOK.border,
  borderRadius: 8, padding: "6px 10px", fontSize: 12, color: "inherit", outline: "none", fontFamily: "inherit",
};
const docLinkStyle: any = {
  background: "none", border: "none", padding: 0,
  color: TOK.accent, font: "inherit", fontSize: 12.5, cursor: "pointer",
  textDecoration: "underline", textUnderlineOffset: 3,
  overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
  textAlign: "left", minWidth: 0,
};
const atBtnStyle: any = {
  background: TOK.bg, border: "1px solid " + TOK.border, borderRadius: 6,
  padding: "1px 7px", fontSize: 11.5, cursor: "pointer", color: "inherit", fontWeight: 600,
  lineHeight: 1.6, display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0,
};
const iconBtnStyle: any = {
  background: "none", border: "none", padding: 3, borderRadius: 5, cursor: "pointer",
  color: TOK.dim, display: "inline-flex", alignItems: "center", justifyContent: "center",
};
const warnStyle: any = { color: TOK.warn, fontSize: 11.5 };
const dimStyle: any = { color: TOK.dim, fontSize: 11.5 };
const bannerChildStyle: any = { fontSize: 11.5, color: TOK.dim, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const cardStyle: any = {
  border: "1px solid " + TOK.border, borderRadius: 9, background: TOK.bg,
  padding: "8px 10px", display: "flex", flexDirection: "column", gap: 6,
};
const noteStyle: any = {
  display: "flex", gap: 6, alignItems: "flex-start", color: TOK.dim, fontSize: 11, lineHeight: 1.55,
  background: tint(TOK.accent, 5), border: "1px solid " + tint(TOK.accent, 10), borderRadius: 7, padding: "6px 8px",
};

// ---------- injected stylesheet ----------
// Small-screen reflow (<=640px) is owned here (fullscreen takeover itself is aiti-float's,
// via data-ext-float-full); the rest adds focus-visible + scrollbar polish that inline
// styles cannot express. Injected once, idempotent by id.
const PF_STYLE_ID = "aiti-plan-first-client-style";
const PF_SMALL_CSS = `
@media (max-width: 640px) {
  /* float full mode overrides left/top/width/height/max-height but not inline max-width */
  .pf-panel { max-width: none !important; }
  .pf-header { padding: 8px 10px !important; }
  .pf-pick-tags { max-height: 72px; overflow-y: auto; }
  /* Long file names used to push the row buttons out of view: stack them instead. */
  .pf-file-row { flex-wrap: wrap !important; }
  .pf-file-row > .pf-file-path { min-width: calc(100% - 26px) !important; }
  .pf-file-row > .pf-file-path + * { margin-left: auto; }
}
.pf-panel button:focus-visible { outline: 2px solid var(--accent, #4c7dd0); outline-offset: 1px; }
.pf-panel ::-webkit-scrollbar { width: 8px; height: 8px; }
.pf-panel ::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--text-dim, #888) 30%, transparent); border-radius: 999px; }
.pf-panel ::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, var(--text-dim, #888) 50%, transparent); }
.pf-panel ::-webkit-scrollbar-track { background: transparent; }
.pf-file-row .pf-file-path:hover { color: var(--text) !important; }
`;
function ensureStyles(): void {
  if (typeof document === "undefined" || document.getElementById(PF_STYLE_ID)) return;
  const el = document.createElement("style");
  el.id = PF_STYLE_ID;
  el.textContent = PF_SMALL_CSS;
  document.head.appendChild(el);
}

let refreshViewScheduled = false;
function refreshView(): void {
  // Frame-coalesced broadcast (rAF): render-adjacent callers used to fan out into
  // thousands of microtask dispatches per second during prop flapping. One broadcast
  // per frame is enough — subscribers only re-read module-level state (no fetch).
  if (refreshViewScheduled) return;
  refreshViewScheduled = true;
  const fire = () => {
    refreshViewScheduled = false;
    try { (window as any).dispatchEvent(new Event(REFRESH_EVENT)); } catch { /* ignore */ }
  };
  try {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(fire);
    else setTimeout(fire, 16);
  } catch { refreshViewScheduled = false; }
}

/** 下拉内统一按钮：pri=主操作（accent 实底）/ sec=次操作（描边）/ ghost=弱操作（无框变暗）；small=紧凑档（文件列表行内） */
function Btn(props: { kind?: "pri" | "sec" | "ghost"; small?: boolean; title?: string; onClick: () => void; children: any }): any {
  const [hov, setHov] = useState(false);
  const kind = props.kind ?? "sec";
  const small = !!props.small;
  const base: any = {
    display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5,
    cursor: "pointer", borderRadius: small ? 6 : 7, padding: small ? "3px 9px" : "5px 11px",
    fontSize: small ? 11 : 12, fontWeight: 500, lineHeight: 1.4, whiteSpace: "nowrap",
    fontFamily: "inherit", transition: "background .12s, border-color .12s, color .12s, opacity .12s",
  };
  let st: any;
  if (kind === "pri") {
    st = { ...base, background: TOK.accent, color: "#fff", border: "1px solid transparent", boxShadow: "0 1px 2px rgba(0,0,0,.16)", opacity: hov ? 0.9 : 1 };
  } else if (kind === "ghost") {
    st = { ...base, background: hov ? TOK.hover : "transparent", color: hov ? "var(--text)" : TOK.dim, border: "1px solid transparent" };
  } else {
    st = { ...base, background: hov ? TOK.hover : TOK.bg, color: "inherit", border: "1px solid " + (hov ? tint(TOK.accent, 45) : TOK.border) };
  }
  return (
    <button title={props.title} onClick={props.onClick}
      onMouseEnter={() => setHov(true)} onMouseLeave={() => setHov(false)} style={st}>
      {props.children}
    </button>
  );
}

// ---------- Inline icons (SVG, colored by currentColor) ----------
function Svg(props: { size?: number; children?: any }): any {
  const s = props.size ?? 12;
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden>{props.children}</svg>
  );
}
const FolderIcon = (p: { size?: number }) => <Svg size={p.size}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></Svg>;
const FileIcon = (p: { size?: number }) => <Svg size={p.size}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6" /></Svg>;
const TagIcon = (p: { size?: number }) => <Svg size={p.size}><path d="M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4Z" /><circle cx="7.5" cy="7.5" r=".5" fill="currentColor" /></Svg>;
const CopyIcon = (p: { size?: number }) => <Svg size={p.size}><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></Svg>;
const CheckIcon = (p: { size?: number }) => <Svg size={p.size}><path d="M20 6 9 17l-5-5" /></Svg>;
const CloseIcon = (p: { size?: number }) => <Svg size={p.size}><path d="M18 6 6 18" /><path d="m6 6 12 12" /></Svg>;
const PencilIcon = (p: { size?: number }) => <Svg size={p.size}><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /></Svg>;
const ArrowLeftIcon = (p: { size?: number }) => <Svg size={p.size}><path d="m12 19-7-7 7-7" /><path d="M19 12H5" /></Svg>;

/** Read-only info such as cwd / session id: click to copy with brief feedback. */
function CopyText(props: { text: string }): any {
  const [done, setDone] = useState(false);
  const copy = () => {
    try { void navigator.clipboard?.writeText(props.text); } catch { /* clipboard unavailable */ }
    setDone(true);
    setTimeout(() => setDone(false), 1200);
  };
  return (
    <button type="button" onClick={copy} title={done ? t("pf.copied") : t("pf.copy")}
      aria-label={done ? t("pf.copied") : t("pf.copy")}
      style={{ ...iconBtnStyle, flexShrink: 0, color: done ? TOK.ok : TOK.dim }}>
      {done ? <CheckIcon size={10} /> : <CopyIcon size={10} />}
    </button>
  );
}

// ---------- 提醒强调带（左色条 + 淡底 + 加粗标题；children 为副行） ----------
// 色调语义：info 蓝=进行中确认（suggest-md/未绑定）/ warn 琥珀=需要注意（lead/stale）/ err 红=异常（方案文件消失）
const BANNER_TONES: Record<string, { color: string; bg: string }> = {
  info: { color: TOK.accent, bg: tint(TOK.accent, 10) },
  warn: { color: TOK.warn, bg: tint(TOK.warn, 10) },
  err: { color: TOK.err, bg: tint(TOK.err, 10) },
};
function RemindBanner(props: { tone?: "info" | "warn" | "err"; icon: string; title: string; children?: any }): any {
  const tone = BANNER_TONES[props.tone ?? "warn"] ?? BANNER_TONES.warn;
  return (
    <div style={{
      display: "flex", gap: 8, alignItems: "flex-start",
      borderLeft: `3px solid ${tone.color}`, background: tone.bg, borderRadius: 8, padding: "8px 10px",
    }}>
      <span aria-hidden style={{ fontSize: 13, lineHeight: 1.35, flexShrink: 0 }}>{props.icon}</span>
      <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
        <div style={{ fontWeight: 650, fontSize: 12.5, color: tone.color, lineHeight: 1.4 }}>{props.title}</div>
        {props.children}
      </div>
    </div>
  );
}

/** footer slogan 行动条：⚡ + slogan 主文案 + 「点击填入提示词 →」行动说明（描边按钮，hover 高亮）；
 *  旁侧铅笔 = Prompt 收藏编辑（语义不变，仅样式从 dim 点线小字升级为可辨识的按钮）。 */
function SloganBar(props: { onSlogan: () => void; onEditPrompt: () => void }): any {
  const [hov, setHov] = useState(false);
  const [editHov, setEditHov] = useState(false);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, flex: 1 }}>
      <button
        onClick={props.onSlogan}
        title={t("pf.sloganTip")}
        aria-label={t("pf.sloganTip")}
        onMouseEnter={() => setHov(true)} onMouseLeave={() => setHov(false)}
        style={{
          flex: 1, minWidth: 0, display: "inline-flex", alignItems: "center", gap: 7,
          background: hov ? TOK.hover : TOK.panel,
          border: `1px solid ${hov ? TOK.accent : TOK.border}`,
          borderRadius: 8, padding: "5px 9px", fontSize: 11.5, cursor: "pointer", color: "inherit",
          fontFamily: "inherit", transition: "background .12s, border-color .12s",
        }}
      >
        <span aria-hidden style={{ display: "flex", color: TOK.accent, flexShrink: 0 }}><svg width={11} height={11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" /></svg></span>
        <span style={{ fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t("pf.slogan")}</span>
        <span style={{ marginLeft: "auto", color: hov ? TOK.accent : TOK.dim, whiteSpace: "nowrap", flexShrink: 0 }}>{t("pf.sloganAction")}</span>
      </button>
      <button
        onClick={props.onEditPrompt}
        title={t("pf.editPrompt")}
        aria-label={t("pf.editPrompt")}
        onMouseEnter={() => setEditHov(true)} onMouseLeave={() => setEditHov(false)}
        style={{ ...iconBtnStyle, background: editHov ? TOK.hover : "none", color: editHov ? "var(--text)" : TOK.dim }}
      >
        <PencilIcon size={11} />
      </button>
    </div>
  );
}

// ---------- 顶栏按钮（哑触发：状态色 + 算锚点 + dispatch 事件） ----------

export function PlanToolbarButton(props?: any): any {
  const [status, setStatus] = useState<any>(null);
  const [, tick] = useState(0); // REFRESH_EVENT 驱动（模块级 pending/cwd 变化无 props 通道）
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const refresh = () => { apiGet("/status?session=" + encodeURIComponent(getSessionId())).then(setStatus).catch(() => { }); };
  // Slot props mirror into module variables in an effect, never in the render body:
  // symmetric render-body writes across mounted instances flip-flopped the module
  // value every render and self-sustained a broadcast/render storm.
  useEffect(() => {
    bindSession(props);
    bindNewSessionCwd(props);
  });
  useEffect(() => {
    refresh();
    // Broadcasts only re-read module-level state (tick). /status is owned by mount,
    // session switches, user actions and pf:remind — not by broadcast echoes; a
    // re-fetch here re-entered the storm loop via setStatus(newObject) → re-render.
    const onRefresh = () => tick((n) => n + 1);
    (window as any).addEventListener(REFRESH_EVENT, onRefresh);
    return () => (window as any).removeEventListener(REFRESH_EVENT, onRefresh);
  }, []);

  const bound = !!status?.bound;
  // 新会话已选方案（待绑定）——按 cwd 读 pending；按钮蓝点提示（★ 不把它当已绑定绿）
  const pendingPlan = getNewSessionCwd() ? readPendingPlan(getNewSessionCwd()) : null;
  // 状态用图标颜色表达（mask 图标 background:currentColor 天然跟随）：琥珀=提醒中/静音，绿=已绑定，蓝=已选待绑定，默认灰
  const stateColor = status?.muted ? "#d29922" : bound ? "#3fb950" : pendingPlan ? "#4c7dd0" : "var(--text-muted)";
  const title = pendingPlan
    ? t("pf.pendingTitle", { plan: pendingPlan.rel || pendingPlan.path })
    : !status?.traceOk
    ? t("pf.traceOff")
    : status?.muted
      ? t("pf.muted")
      : bound
        ? t("pf.bound", { plan: status?.planRel || "" })
        : t("pf.unbound");

  const open = (e: any) => {
    if (status?.muted) apiPost("/mute", { session: getSessionId(), muted: false }).then(refresh).catch(() => { });
    openPlanDropdownFromEvent(e, btnRef.current);
  };
  return (
    <button
      ref={btnRef}
      data-pf-trigger="1"
      style={{ ...toolbarBtnStyle, color: stateColor }}
      title={title}
      aria-label={t("pf.title")}
      onMouseEnter={(e: any) => { e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e: any) => { e.currentTarget.style.color = stateColor; }}
      onClick={open}
    >
      <ExtIcon size={16} />
    </button>
  );
}

/** ⋯ 菜单声明式触发（register meta.onClick → 宿主菜单图标槽，2026-08 契约）：
 *  锚位优先取事件行元素，否则 fallback 右上角；状态 unmute 等只在工具条本体按钮 open 里做。 */
export function openPlanDropdownFromEvent(e?: any, preferEl?: HTMLElement | null, opts?: { forceOpen?: boolean }): void {
  const r = ((preferEl || e?.currentTarget) as HTMLElement | undefined)?.getBoundingClientRect?.();
  const anchor = r
    ? { left: Math.max(8, Math.min(r.right - DD_WIDTH, window.innerWidth - DD_WIDTH - 8)), top: r.bottom + 6 }
    : { left: Math.max(8, window.innerWidth - DD_WIDTH - 8), top: 48 };
  try { (window as any).dispatchEvent(new CustomEvent(DROPDOWN_EVENT, { detail: { anchor, ...(opts || {}) } })); } catch { }
  refreshView();
}

// ---------- 行内 meta 标（sessionRowMeta slot；绑定方案的会话在「xxx 条消息」后显示 📋 + front-matter tags） ----------

/** 行内展示：最多取 2 个 tag（方案状态 tag 优先）；空 tag 只显 📋。
 *  点击 📋/方案 tag → 打开该会话的方案先行下拉（openPlanDropdownFromEvent 同 bundle 直调；
 *  不 stopPropagation：冒泡到行 onClick 选中该会话 → PlanDropdownSlot 因 curSid 变化
 *  refresh，下拉最终展示点击行的方案状态）。 */
export function PlanRowMeta(props?: any): any {
  const sid = String(props?.currentSession?.id || "");
  const bindings = useBindings();
  const hit = bindings[sid];
  if (!hit) return null;
  const raw = hit.tags || [];
  const tags = raw.slice(0, 2);
  const title = t("pf.bound", { plan: hit.planRel || "" }) + (raw.length ? "\n🏷 " + raw.join(", ") : "");
  return (
    <span
      title={title}
      aria-label={t("pf.title")}
      onClick={(e: any) => openPlanDropdownFromEvent(e, null, { forceOpen: true })}
      // flexShrink 1：窄侧栏空间不足时 tags 区先收缩截断，保时间/消息数完整
      style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 1, minWidth: 0, overflow: "hidden", cursor: "pointer" }}
    >
      <span
        style={{
          display: "inline-flex", alignItems: "center", justifyContent: "center",
          flexShrink: 0, width: 13, height: 13, color: "var(--ok, #3fb950)",
          border: "1px solid color-mix(in srgb, var(--ok, #3fb950) 33%, transparent)", borderRadius: 4,
        }}
      ><svg width={9} height={9} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/></svg></span>
      {tags.map((tg: string) => (
        <span
          key={tg}
          title={t("pf.title")}
          style={{
            flexShrink: 0, fontSize: 9.5, lineHeight: 1.6, whiteSpace: "nowrap",
            color: "#3fb950", background: "rgba(63,185,80,0.08)",
            border: "1px solid #3fb95033", borderRadius: 999, padding: "0 5px",
          }}
        >{tg}</span>
      ))}
    </span>
  );
}

// ---------- 下拉 slot（dialogs 常驻；持有全部状态；⋯ 菜单触发也不随菜单卸载） ----------

export function PlanDropdownSlot(props?: any): any {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<any>(null);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"main" | "pick">("main");
  const [remind, setRemind] = useState<any>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const [hovering, setHovering] = useState(false);
  const [tick, setTick] = useState(0); // REFRESH_EVENT 驱动：模块级会话/pending/cwd 变化无 props 通道，靠它重渲染
  const [pending, setPending] = useState<PendingPlan | null>(() => readPendingPlan(getNewSessionCwd()));
  // Small screen only: user dismissed the "sidebar is open behind" notice for this opening.
  const [dockHintHidden, setDockHintHidden] = useState(false);
  // A dismissal applies to one opening only: reset when the panel opens again.
  useEffect(() => { if (open) setDockHintHidden(false); }, [open]);

  const refresh = () => { apiGet("/status?session=" + encodeURIComponent(getSessionId())).then(setStatus).catch(() => { }); };

  // See PlanToolbarButton: slot props mirror into module variables in effects only.
  // bindSession in the render body also re-created CURRENT_SESSION every render,
  // forcing downstream effects to see a fresh snapshot object each pass.
  useEffect(() => {
    bindSession(props);
    bindNewSessionCwd(props);
  });

  // ── 新会话「先选方案，创建后自动绑定」pending（对齐 session-manager §3.4 pending tags）──
  // 切换新建会话 cwd（未重挂载）→ 从存储重载该 cwd 的 pending。
  const pendingKeyRef = useRef<string>(getNewSessionCwd());
  useEffect(() => {
    const key = getNewSessionCwd();
    if (key === pendingKeyRef.current) return;
    pendingKeyRef.current = key;
    setPending(key ? readPendingPlan(key) : null);
  }, [tick]);

  // 合并：会话真正创建（canonical session 出现）且该 cwd 有 pending → 自动 POST /bind 并清存储。
  // mergedSidRef 保证同一会话只尝试一次；失败保留 pending（不轮询；下次会话出现可再试）。
  const mergedSidRef = useRef<string>("");
  useEffect(() => {
    const sid = getSessionId();
    const cwd = getCwd();
    if (!sid || !cwd || mergedSidRef.current === sid) return;
    mergedSidRef.current = sid;
    const p = readPendingPlan(cwd);
    if (!p) return;
    apiPost("/bind", { session: sid, path: p.path, cwd })
      .then((r: any) => {
        if (r && r.ok) {
          writePendingPlan(cwd, null);
          setPending((cur) => (cur && cur.path === p.path ? null : cur));
          setRemind(null);
          refresh(); loadBindings(); refreshView();
        }
      })
      .catch(() => { });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, props?.currentSession?.id, props?.currentSession?.cwd]);

  // 会话切换/进入（含带 ?session= 加载后的首次下发）：清旧会话提醒 + 重拉状态 + 进入会话检查。
  // prevSid 防「宿主 currentSession 抖动」（短暂 undefined 后恢复同值）被误判为切换——那会误清
  // 刚弹出的提醒（实证：stale 弹出后被抖动重跑清 remind，面板残留打开渲染成绑定态，用户看不出为何弹）。
  // 真切换时：提醒态（remind 非空）面板随之收起（提醒不跨会话残留）；手动浏览态保持打开，内容 refresh 更新。
  // （深审 2026-09：修复后用页面探针 window.__pfFrames 可取证帧与弹出瞬间面板快照）
  const curSid = props?.currentSession?.id || "";
  const prevSidRef = useRef<string>("");
  const remindRef = useRef<any>(remind);
  remindRef.current = remind;
  const applyRemind = (ev: any) => {
    setRemind(ev);
    refresh();
    setAnchor({ left: Math.max(8, window.innerWidth - DD_WIDTH - 8), top: 48 });
    setView("main");
    setOpen(true);
  };
  useEffect(() => {
    if (!curSid) return; // 宿主尚未下发 currentSession（挂载早期/抖动空值）——不动任何状态，等真值重跑
    if (prevSidRef.current === curSid) return; // 同值恢复（抖动回归）：非真切换，保留刚弹出的提醒
    const hadRemind = remindRef.current != null;
    prevSidRef.current = curSid;
    setRemind(null);
    setView("main");
    if (hadRemind) setOpen(false); // 提醒态跨会话不残留；手动浏览态保持开（下方 refresh 更新内容）
    refresh();
    apiPost("/check", { session: curSid, cwd: getCwd() })
      .then((r: any) => { if (r?.ok && r.event && getSessionId() === curSid) applyRemind(r.event); }) // 响应回来时若已切走则不弹
      .catch(() => { });
    refreshView(); // 让工具条按钮的状态色也跟随当前会话刷新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curSid]);

  useEffect(() => {
    refresh();
    // remind 推送：pi-web 页面事件流（agent/running/events 统一帧，type=pf:remind；
    // 无独立连接——与侧栏运行状态共享同一条 SSE）。客户端缺席（core 过旧）→ 仅跳过订阅，
    // 手动入口（工具条按钮/侧栏行内标/点外部关闭）照常注册。
    // 事件总线 topics 唯一（2026-09-09 拍板）：白名单 pf:remind；禁止任何兑底（全帧/core route 均已删）。
    // topics 服务缺席（event-bus 未启用）→ 不订阅，提醒功能降级不可用（不崩）。
    const topicsSvc = extSvc<((h: (f: any) => void, types: string[]) => { off: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
    let unsub: any = null;
    if (topicsSvc) {
      const onFrame = (frame: any) => {
        if (!frame || frame.type !== "pf:remind") return;
        const ev = frame;
        if (ev.sessionId !== getSessionId()) return;
        if (ev.kind === "followed") { refresh(); return; }
        applyRemind(ev);
      };
      unsub = topicsSvc(onFrame, ["pf:remind"]).off;
    }
    const onDropdown = (e: Event) => {
      const d = (e as CustomEvent).detail || {};
      if (d.anchor) setAnchor(d.anchor);
      setView("main");
      setRemind(null); // 手动打开：清掉旧提醒，默认加载当前 chat session 的方案状态
      refresh(); // 手动打开：拉取当前 chat session（bindSession 已更新 CURRENT_SESSION）的方案信息
      // forceOpen（侧栏行内标）：已开也保持开（点另一行标 = 切到该行会话而非关闭）；
      // 工具条按钮保持 toggle 语义：二次点击 = 切换关闭（点外部关闭已由 mousedown 处理）
      if (d.forceOpen) setOpen(true);
      else setOpen((o: boolean) => !o);
    };
    // 点外部关闭（ModelSelector 同款：目标不在面板也不在触发按钮内 → 收起）
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if ((target as Element)?.closest?.("[data-pf-trigger]")) return;
      setOpen(false);
    };
    const onRefresh = () => setTick((n: number) => n + 1);
    (window as any).addEventListener(DROPDOWN_EVENT, onDropdown);
    (window as any).addEventListener(REFRESH_EVENT, onRefresh);
    document.addEventListener("mousedown", onOutside);
    return () => {
      if (unsub) unsub();

      (window as any).removeEventListener(DROPDOWN_EVENT, onDropdown);
      (window as any).removeEventListener(REFRESH_EVENT, onRefresh);
      document.removeEventListener("mousedown", onOutside);
    };
  }, [curSid]);

  // 自动收起策略（按类型区分；时长服务端 feature 下发 status.autoClose，0 = 常驻）：
  //   手动打开（无 remind）/ md 选择器视图 → 常驻，用户操作后才收起；
  //   suggest-md（疑似方案询问）→ 缺省 0=常驻，经 plan.autoCloseSuggestSec 可配；
  //   stale（大改未跟）→ 缺省 30s；lead（领先提醒）→ 缺省 10s；hover 暂停计时（正在读不被收走）。
  useEffect(() => {
    if (!open || hovering) return;
    let ms = 0;
    if (view === "main" && remind) {
      if (remind.kind === "suggest-md") ms = status?.autoClose?.suggestMs ?? 0;
      else if (remind.kind === "stale") ms = status?.autoClose?.staleMs ?? 30000;
      else if (remind.kind === "lead") ms = status?.autoClose?.leadMs ?? 10000;
    }
    if (!ms) return; // 0 = 常驻
    const timer = setTimeout(() => setOpen(false), ms);
    return () => clearTimeout(timer);
  }, [open, hovering, view, remind, status]);

  // User actively closed the reminder = seen: report ack (server resets backoff and today's
  // budget for that kind; failures are silent and never block the UI).
  // Auto-collapse does not call close, so it never acks; manual browsing (remind empty) neither.
  const ackCurrent = () => {
    const k = remindRef.current?.kind;
    const sid = getSessionId();
    if (!k || !sid) return;
    apiPost("/ack", { session: sid, kind: k }).catch(() => { });
  };
  const close = () => { ackCurrent(); setOpen(false); };
  const doBind = (abs: string, rel?: string) => {
    if (!abs) return;
    const sid = getSessionId();
    // 新会话（无 canonical sessionId）：不提示绑定失败——先暂存 pending，会话创建后自动绑定
    if (!sid) {
      const key = getNewSessionCwd();
      if (!key) return; // 旧宿主拿不到新会话 cwd（UI 也不会进入待绑定视图）
      const p: PendingPlan = { path: abs, rel: rel || abs, at: Date.now() };
      writePendingPlan(key, p);
      setPending(p);
      setView("main"); // 选完回主视图展示「⌛ 待绑定」
      return;
    }
    apiPost("/bind", { session: sid, path: abs, cwd: getCwd() || getNewSessionCwd() })
      .then(() => { setRemind(null); refresh(); loadBindings(); setTimeout(() => setOpen(false), 2000); })
      .catch(() => { });
  };
  // 取消待选（清当前 cwd 的 pending + 本地态）
  const doPendingClear = () => {
    const key = getNewSessionCwd();
    if (key) writePendingPlan(key, null);
    setPending(null);
  };
  const doMute = () => { apiPost("/mute", { session: getSessionId(), muted: true }).then(refresh).catch(() => { }); close(); };
  const doUnbind = () => { apiPost("/unbind", { session: getSessionId() }).then(() => { setRemind(null); refresh(); loadBindings(); close(); }).catch(() => { }); };
  const doUpdate = () => {
    const rel = remind?.planRel || status?.planRel || "";
    const c = getHostCtx();
    if (rel && typeof c?.appendText === "function") c.appendText("更新方案文档：@" + rel + " （若已实施/已过时，请同步更新 front-matter 里的 方案/* 状态 tag） ");
    close();
  };
  // [P1-4 接线] chips 增删真实写回方案文档 front-matter（POST /doctags → applyFmTags），
  // 返回全量 tags 即时刷新本地 status（不等下一轮 /status 拉取）。未绑定/失败静默。
  const doTagAdd = (t2: string) => {
    const tag = String(t2 || "").trim();
    if (!tag) return;
    apiPost("/doctags", { session: getSessionId(), add: [tag], remove: [] })
      .then((r) => {
        if (r && r.ok) setStatus((s: any) => ({ ...(s || {}), planTags: r.tags }));
        refresh();
      })
      .catch(() => { });
  };
  const doTagRemove = (t2: string) => {
    const tag = String(t2 || "").trim();
    if (!tag) return;
    apiPost("/doctags", { session: getSessionId(), remove: [tag], add: [] })
      .then((r) => {
        if (r && r.ok) setStatus((s: any) => ({ ...(s || {}), planTags: r.tags }));
        refresh();
      })
      .catch(() => { });
  };
  const doAddTags = () => {
    const rel = remind?.planRel || status?.planRel || "";
    const c = getHostCtx();
    if (!rel || typeof c?.appendText !== "function") { close(); return; }
    apiGet("/tag-vocab").then((v) => {
      const vocab = String(v?.tags || "");
      c.appendText("为 @" + rel + " 写 tags 到 front-matter（无 front-matter 则文首新增 --- 块）：内容 tag 2-5 个、从现有词表选：" + vocab + "；若 @" + rel + " 是方案文档，必须带且仅带一个状态 tag：方案/评审中、方案/已实施、方案/已过时 ");
    }).catch(() => {
      c.appendText("为 @" + rel + " 写 tags 到 front-matter；若是方案文档必须带且仅带一个状态 tag：方案/评审中、方案/已实施、方案/已过时 ");
    });
    close();
  };
  const openPicker = () => {
    setView("pick"); // 文件清单由 PickView 自拉（含搜索/tag 过滤）
  };
  const doOpenPlan = () => {
    const abs = status?.plan;
    if (!abs) return;
    const c = getHostCtx();
    if (typeof c?.openFile === "function") c.openFile(abs, (status?.planRel || "").split("/").pop() || abs);
  };
  const doAt = () => {
    const rel = status?.planRel || "";
    const c = getHostCtx();
    if (rel && typeof c?.appendText === "function") c.appendText("@" + rel + " ");
    close();
  };
  // 选择器行动作（PickView）：点击文件名 = 打开文件标签页（不关下拉，便于继续选择）；@ = 插入 @rel 后收起（同 doAt 语义）
  const doOpenFile = (f: any) => {
    if (!f?.abs) return;
    const c = getHostCtx();
    if (typeof c?.openFile === "function") c.openFile(f.abs, String(f.rel || f.abs).split("/").pop() || f.abs);
  };
  const doAtFile = (f: any) => {
    const rel = f?.rel || "";
    const c = getHostCtx();
    if (rel && typeof c?.appendText === "function") c.appendText("@" + rel + " ");
    close();
  };
  const onEditPrompt = async () => {
    const ps = await ensurePlanPrompts();
    const hit = ps.find((p) => p.locale === currentLocale()) ?? ps[0];
    if (!hit?.id) return; // aiti-prompts 缺席（无 id）
    try {
      (window as any).dispatchEvent(new CustomEvent("aiti-prompts-open", { detail: { edit: true, prompt: { id: hit.id, name: hit.name, text: hit.text, groupId: null, tags: ["plan-first"] } } }));
    } catch { }
    close();
  };
  const onSlogan = async () => {
    const ps = await ensurePlanPrompts();
    const hit = ps.find((p) => p.locale === currentLocale()) ?? ps[0];
    const c = getHostCtx();
    if (hit && typeof c?.appendText === "function") c.appendText(hit.text);
    if (hit?.id) { try { fetch(apiUrl("/api/extensions/aiti-prompts/prompts/" + hit.id + "/touch"), { method: "POST" }); } catch { } }
    close();
  };
  // Close the sidebar drawer that can stay open behind the fullscreen panel on small screens
  // (host callback via the pi-web.ui service; absent on old hosts -> notice just hides).
  const closeSidebarBehind = () => {
    setDockHintHidden(true);
    try {
      const ui = extSvc<{ get?: (n: string) => unknown }>("pi-web.ui");
      const fn = ui?.get?.("onCloseSidebar");
      if (typeof fn === "function") (fn as () => void)();
    } catch { /* service absent */ }
  };

  if (!open || !anchor) return null;
  ensureStyles(); // idempotent: injected stylesheet (small-screen reflow + focus/scrollbar polish)
  // Small-screen fullscreen panel may cover an already-open sidebar drawer: say so instead of
  // silently hiding it (the drawer class is the host's only observable signal; gated to <=640px,
  // same breakpoint as data-ext-float-full).
  const smallScreen = typeof window !== "undefined" && window.innerWidth <= 640;
  const showDockHint = smallScreen && !dockHintHidden
    && typeof document !== "undefined" && !!document.querySelector(".sidebar-container.sidebar-open");
  // Session context (always inside the popup): slot props first, then the unified session service.
  // Deliberately skip the module mirror CURRENT_SESSION -- it can be stale across session switches;
  // prefer nothing over wrong info. New sessions use the host-provided newSessionCwd.
  const sess = props?.currentSession
    || (SVC_SESSION ? { id: SVC_SESSION.id, cwd: SVC_SESSION.cwd } : null);
  const isNewNow = isNewSessionNow();
  const sessId = String(sess?.id || "");
  const shortId = sessId ? sessId.slice(0, 8) : "";
  const sessCwd = String(sess ? (sess.cwd || "") : (getNewSessionCwd() || ""));
  const nameText = sessionLabel(sess);
  // A new session has no name yet: the header chip already says "New session", so do not repeat it.
  const sessLabel = sessId
    ? (nameText || "#" + shortId)
    : isNewNow ? "" : t("pf.sessionNone");
  return (
    // aiti-float 契约（docs/aiti-web-ext-float-dialogs.md）：
    //   -pos="asis"：初始位置保持锚定位（工具条按钮下方/右上角）——float 缺省会拽去屏幕居中；
    //   -autoh="1"：高度随内容自适应（status 异步/remind 类型/视图切换高度全程动态，
    //    固定高度会被锁死出滚动条或留大块空白；React 的 maxHeight 继续生效）；
    //   -persist="0"：不记忆位置——下拉每次打开回锚定位（拖动/缩放仅本次有效，关掉即忘），
    //    根治「宽屏存的位置在窄屏恢复 → clamp 只留 80px → 弹窗大半出屏」的盖半屏问题；
    //   -max="0": no auto maximize button (anchored dropdown; width follows React maxWidth 94vw).
    //   -full="1": <=640px viewport skips floating and fills the screen (autoh max-height
    //    released too), see docs/aiti-plan-first-small-screen-plan.md; no effect on desktop.
    <div ref={panelRef} className="pf-panel" style={dropdownStyle(anchor, view === "pick")} data-ext-float="1"
      data-ext-float-pos="asis" data-ext-float-autoh="1" data-ext-float-persist="0" data-ext-float-max="0"
      data-ext-float-full="1"
      onMouseEnter={() => setHovering(true)} onMouseLeave={() => setHovering(false)}>
      <div className="pf-header" style={ddHeader}>
        <div style={headerTitleRow}>
          <span style={headerIconStyle}><ExtIcon size={12} /></span>
          <span style={headerTitleStyle}>{t("pf.title")}</span>
          <span style={{ flex: 1 }} />
          {status && !status.traceOk ? (
            <span title={t("pf.traceOff")} style={{ color: TOK.warn, fontSize: 10.5, whiteSpace: "nowrap" }}>· {t("pf.traceShort")}</span>
          ) : null}
          <button onClick={close} aria-label={t("pf.close")} title={t("pf.close")}
            style={iconBtnStyle}
            onMouseEnter={(e: any) => { e.currentTarget.style.color = "var(--text)"; e.currentTarget.style.background = TOK.hover; }}
            onMouseLeave={(e: any) => { e.currentTarget.style.color = TOK.dim; e.currentTarget.style.background = "none"; }}>
            <CloseIcon size={12} />
          </button>
        </div>
        {/* Session context: state chip + name + short ID + cwd (long paths ellipsize, click to copy) */}
        <div style={sessionBarStyle}>
          <div style={sessionTopStyle}>
            <StateChip status={status} pending={pending} isNew={isNewNow} />
            {shortId ? <span style={sessionMetaStyle}>#{shortId}</span> : null}
          </div>
          {sessLabel ? <div title={sessionTooltip(sess)} style={sessionNameStyle}>{sessLabel}</div> : null}
          {sessCwd ? (
            <div style={sessionCwdRowStyle} title={sessCwd}>
              <FolderIcon size={10} />
              <span style={sessionCwdTextStyle}>{sessCwd}</span>
              <CopyText text={sessCwd} />
            </div>
          ) : null}
          {showDockHint ? (
            <div style={dockHintStyle}>
              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t("pf.dockBehind")}</span>
              <button type="button" onClick={closeSidebarBehind} style={dockHintBtnStyle}>{t("pf.closeSidebar")}</button>
            </div>
          ) : null}
        </div>
      </div>
      {/* main 自含 ddBody/ddFooter（去旧外层包壳的双层 padding）；pick 自含弹性布局占满面板剩余高度 */}
      {view === "main" ? (
        <MainView status={status} remind={remind} onBind={doBind} onPick={openPicker} onUnbind={doUnbind}
          isNew={isNewSessionNow()} pending={pending} onPendingClear={doPendingClear}
          onMute={doMute} onUpdate={doUpdate} onDismiss={() => { setRemind(null); close(); }}
          onSlogan={onSlogan} onEditPrompt={onEditPrompt} onOpenPlan={doOpenPlan} onOpenMd={doOpenFile} onAt={doAt} onAddTags={doAddTags}
          onTagAdd={doTagAdd} onTagRemove={doTagRemove} onClose={close} />
      ) : (
        <PickView onBind={doBind} onBack={() => setView("main")} onOpen={doOpenFile} onAt={doAtFile} />
      )}
    </div>
  );
}

// ---------- 主视图（分区：头部状态徽标 / 提醒正文 / 文档行 / tags 行 / slogan 脚注） ----------

// 候选文档列表（suggest-md 事件与未绑定默认视图共用）：每行 = 文件名（点击 openFile 核实）+ 一键绑定；
// 首行为方案命名优先项（服务端已排序）文字亮一档。items ≤5（服务端已截断）。
function CandidateList(props: { items: any[]; onBind: (abs: string, rel?: string) => void; onOpen: (f: any) => void }): any {
  const { items, onBind, onOpen } = props;
  if (!items?.length) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      {items.slice(0, 5).map((f: any, i: number) => (
        <div key={f?.abs || i} className="pf-file-row" style={mdRowStyle}
          onMouseEnter={(e: any) => { e.currentTarget.style.background = TOK.hover; e.currentTarget.style.borderColor = TOK.border; }}
          onMouseLeave={(e: any) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.borderColor = "transparent"; }}>
          <span style={{ color: i === 0 ? TOK.accent : TOK.dim, display: "flex", flexShrink: 0 }}><FileIcon size={11} /></span>
          <button
            className="pf-file-path"
            onClick={() => onOpen(f)}
            title={(f?.rel || f?.abs || "") + (f?.abs ? "\n" + f.abs : "") + "\n" + t("pf.openFileTip")}
            style={{ ...mdPathStyle, background: "none", border: "none", padding: 0, font: "inherit", fontSize: 12, cursor: "pointer", color: i === 0 ? "var(--text)" : TOK.dim }}
          >{f?.rel || f?.abs || ""}</button>
          <Btn small kind="ghost" onClick={() => onOpen(f)} title={t("pf.openFileTip")}>{t("pf.open")}</Btn>
          <Btn small onClick={() => onBind(f?.abs, f?.rel)}>{t("pf.bind")}</Btn>
        </div>
      ))}
    </div>
  );
}

function StateChip(props: { status: any; pending?: PendingPlan | null; isNew?: boolean }): any {
  const st = props.status;
  let label = t("pf.unboundChip");
  let color = TOK.dim;
  // Priority: pending plan (new session) > new session > muted > bound > unbound.
  if (props.pending) { label = t("pf.pendingChip"); color = TOK.accent; }
  else if (props.isNew) { label = t("pf.newSessionChip"); color = TOK.dim; }
  else if (st?.muted) { label = t("pf.mutedChip"); color = TOK.warn; }
  else if (st?.bound) { label = t("pf.boundChip"); color = TOK.ok; }
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0,
      fontSize: 10.5, fontWeight: 600, lineHeight: 1.6, padding: "1px 7px", borderRadius: 999,
      border: "1px solid " + tint(color, 35), color, background: tint(color, 10),
    }}>
      <span style={{ width: 5, height: 5, borderRadius: "50%", background: "currentColor", flexShrink: 0 }} />
      {label}
    </span>
  );
}

function MainView(props: { status: any; remind: any; onBind: (abs: string, rel?: string) => void; onPick: () => void; onUnbind: () => void; onMute: () => void; onUpdate: () => void; onDismiss: () => void; onSlogan: () => void; onEditPrompt: () => void; onOpenPlan: () => void; onOpenMd: (f: any) => void; onAt: () => void; onAddTags: () => void; onTagAdd: (t: string) => void; onTagRemove: (t: string) => void; onClose: () => void; isNew?: boolean; pending?: PendingPlan | null; onPendingClear: () => void }): any {
  const { status, remind, onBind, onPick, onUnbind, onMute, onUpdate, onDismiss, onSlogan, onEditPrompt, onOpenPlan, onOpenMd, onAt, onAddTags, onTagAdd, onTagRemove, isNew, pending, onPendingClear } = props;
  const ev = remind;
  return (
    <>
      <div style={ddBody}>
        {ev?.kind === "lead" ? (
          <>
            <RemindBanner tone="warn" icon="⚠" title={t("pf.leadTitle")} />
            <div style={dimStyle}>{t("pf.leadHow")}</div>
            {ev.mdPaths?.length ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                <div style={sectionLabelStyle}>{t("pf.candidatesCap")}</div>
                <CandidateList items={ev.mdPaths} onBind={onBind} onOpen={onOpenMd} />
              </div>
            ) : null}
            <div style={actionRowStyle}>
              <Btn kind="pri" onClick={onSlogan} title={t("pf.sloganTip")}>{t("pf.leadPrompt")}</Btn>
              <Btn onClick={onPick}>{t("pf.choose")}</Btn>
              <span style={{ flex: 1 }} />
              <Btn kind="ghost" onClick={onDismiss}>{t("pf.got")}</Btn>
              <Btn kind="ghost" onClick={onMute}>{t("pf.mute")}</Btn>
            </div>
          </>
        ) : ev?.kind === "suggest-md" ? (
          <>
            <RemindBanner tone="info" icon="💡" title={t("pf.suggestTitle")} />
            <div style={dimStyle}>{t("pf.bindHint")}</div>
            {ev.mdPaths?.length ? <CandidateList items={ev.mdPaths} onBind={onBind} onOpen={onOpenMd} /> : null}
            <div style={actionRowStyle}>
              <Btn onClick={onPick}>{t("pf.moreDocs")}</Btn>
              <span style={{ flex: 1 }} />
              <Btn kind="ghost" onClick={onDismiss}>{t("pf.later")}</Btn>
            </div>
            <div style={noteStyle}><span aria-hidden>💡</span><span>{t("pf.tagHint")}</span></div>
          </>
        ) : ev?.kind === "stale" ? (
          <>
            <RemindBanner tone={ev.planMissing ? "err" : "warn"} icon={ev.planMissing ? "❌" : "📋"} title={ev.planMissing ? t("pf.missingTitle") : t("pf.staleTitle")}>
              {!ev.planMissing ? (
                <span style={bannerChildStyle} title={ev.sample?.join(", ") || ""}>
                  {t("pf.stale", { n: ev.files ?? 0 })}{ev.sample?.length ? " · " + ev.sample.join(", ") + "…" : ""}
                </span>
              ) : null}
            </RemindBanner>
            <div style={ev.planMissing ? warnStyle : dimStyle}>
              {ev.planMissing ? t("pf.rebind") : t("pf.staleHow", { plan: ev.planRel || "" })}
            </div>
            <div style={actionRowStyle}>
              {ev.planMissing ? (
                <Btn kind="pri" onClick={onPick}>{t("pf.rebindBtn")}</Btn>
              ) : (
                <>
                  <Btn kind="pri" onClick={onUpdate} title={t("pf.updateTip")}>{t("pf.update")}</Btn>
                  <Btn onClick={onAddTags} title={t("pf.addTagsTip")}>{t("pf.addTags")}</Btn>
                </>
              )}
              <span style={{ flex: 1 }} />
              <Btn kind="ghost" onClick={onDismiss}>{t("pf.got")}</Btn>
              <Btn kind="ghost" onClick={onMute}>{t("pf.mute")}</Btn>
            </div>
          </>
        ) : isNew ? (
          <>
            <RemindBanner tone="info" icon="🧭" title={t("pf.newTitle")} />
            <div style={dimStyle}>{t("pf.newHint")}</div>
            {pending ? (
              <>
                <div style={cardStyle}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <span style={{ color: TOK.accent, display: "flex", flexShrink: 0 }}><FileIcon size={11} /></span>
                    <span title={pending.path} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: TOK.mono, fontSize: 11.5 }}>{pending.rel || pending.path}</span>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <Btn small onClick={onPick}>{t("pf.pendingChange")}</Btn>
                    <Btn small kind="ghost" onClick={onPendingClear}>{t("pf.pendingClear")}</Btn>
                  </div>
                </div>
                <div style={dimStyle}>{t("pf.pendingAuto")}</div>
              </>
            ) : (
              <div style={actionRowStyle}>
                <Btn kind="pri" onClick={onPick}>{t("pf.newPick")}</Btn>
              </div>
            )}
          </>
        ) : status?.bound ? (
          <>
            <div style={cardStyle}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span style={{ color: TOK.accent, display: "flex", flexShrink: 0 }}><FileIcon size={11} /></span>
                <button
                  onClick={onOpenPlan}
                  title={(status?.plan || status?.planRel || "") + "\n" + t("pf.openFileTip")}
                  style={{ ...docLinkStyle, flex: 1 }}
                >{status?.planRel || ""}</button>
                <button onClick={onAt} title={t("pf.atTip")} aria-label={t("pf.atTip")} style={atBtnStyle}>@</button>
                <button onClick={onAddTags} title={t("pf.addTagsTip")} aria-label={t("pf.addTags")} style={atBtnStyle}><TagIcon size={10} /></button>
                <Btn small onClick={onPick}>{t("pf.choose")}</Btn>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap", maxHeight: 84, overflowY: "auto" }}>
                <span style={{ color: TOK.dim, fontSize: 10.5, display: "flex" }}><TagIcon size={10} /></span>
                {(status?.planTags || []).map((tg: string) => (
                  <span key={tg} style={tagChipStyle}>
                    {tg}
                    <button onClick={() => onTagRemove(tg)} title={t("pf.tagRemove")} style={tagXStyle}><CloseIcon size={8} /></button>
                  </span>
                ))}
                <input
                  placeholder="+ tag"
                  title={t("pf.tagAdd")}
                  style={tagInputStyle}
                  onKeyDown={(e: any) => { if (e.key === "Enter" && e.currentTarget.value.trim()) { onTagAdd(e.currentTarget.value); e.currentTarget.value = ""; } }}
                />
              </div>
            </div>
            {/* [P1-5 客户端联动] 状态 tag 违约警示：方案/* 有且仅有一个的机器可读校验
                （server /status statusCheck 字段）。>1 时提示并附一键"保留最后一个"修复——
                直接走 POST /doctags remove 其余，与 doc-center 详情修复按钮同源语义。 */}
            {(() => {
              const sc = status?.statusCheck;
              if (!sc || sc.ok || !sc.all || sc.all.length <= 1) return null;
              const st = sc.all;
              return (
                <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 8px", border: "1px solid " + tint(TOK.warn, 40), background: tint(TOK.warn, 8), borderRadius: 7, fontSize: 11 }}>
                  <span style={{ color: TOK.warn, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>⚠ {st.length} 个 方案/* 状态 tag（{st.join("、")}）</span>
                  <button
                    title={"保留「" + st[st.length - 1] + "」，移除 " + st.slice(0, -1).join("、") + "（POST /doctags 写回 front-matter）"}
                    onClick={() => {
                      apiPost("/doctags", { session: getSessionId(), remove: st.slice(0, -1), add: [] })
                        .then((r) => { if (r && r.ok) refreshView(); })
                        .catch(() => { });
                    }}
                    style={{ marginLeft: "auto", flexShrink: 0, padding: "2px 8px", borderRadius: 6, fontSize: 10.5, fontWeight: 700, cursor: "pointer", border: "1px solid " + tint(TOK.warn, 50), background: "transparent", color: TOK.warn }}
                  >修复</button>
                </div>
              );
            })()}
            <div style={{ display: "flex", alignItems: "center", gap: 5, color: isFinalPlanPhase(status?.statusCheck?.phase) ? TOK.ok : TOK.dim, fontSize: 11 }}>
              <span style={{ width: 5, height: 5, borderRadius: "50%", background: isFinalPlanPhase(status?.statusCheck?.phase) ? TOK.ok : TOK.dim, flexShrink: 0 }} />
              {isFinalPlanPhase(status?.statusCheck?.phase)
                ? t("pf.boundDoneHint", { phase: status?.statusCheck?.phase })
                : t("pf.boundHint")}
            </div>
            {status?.muted ? <div style={warnStyle}>{t("pf.muted")}</div> : null}
            <div style={actionRowStyle}>
              <span style={{ flex: 1 }} />
              <Btn kind="ghost" onClick={onUnbind}>{t("pf.unbind")}</Btn>
            </div>
          </>
        ) : (
          <>
            <RemindBanner tone="info" icon="◇" title={t("pf.unboundTitle")} />
            <div style={dimStyle}>{t("pf.unboundHint")}</div>
            {/* 体验优化：未绑定异步展示识别到的候选文档（/status candidates，来自最近向导识别），
                每行一键绑定；无候选时主按钮即「绑定文档…」→ 更多文档选择器 */}
            {status?.candidates?.length ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                <div style={sectionLabelStyle}>{t("pf.candidatesCap")}</div>
                <CandidateList items={status.candidates} onBind={onBind} onOpen={onOpenMd} />
              </div>
            ) : null}
            <div style={actionRowStyle}>
              <Btn kind="pri" onClick={onPick}>{status?.candidates?.length ? t("pf.moreDocs") : t("pf.bindAction")}</Btn>
              {status?.muted ? <span style={warnStyle}>{t("pf.muted")}</span> : null}
            </div>
          </>
        )}
      </div>
      <div style={ddFooter}>
        <SloganBar onSlogan={onSlogan} onEditPrompt={onEditPrompt} />
      </div>
    </>
  );
}

// ---------- md 选择器视图（自拉取：搜索 + tag 过滤；结合 aiti-doc-center tags/全文检索） ----------
// 行动作：文件名可点（openFile 打开标签页）、@ 可点（appendText 插入 @rel）、「设为方案」绑定。

function PickView(props: { onBind: (abs: string, rel?: string) => void; onBack: () => void; onOpen: (f: any) => void; onAt: (f: any) => void }): any {
  const { onBind, onBack, onOpen, onAt } = props;
  const [files, setFiles] = useState<any[]>([]);
  const [tagList, setTagList] = useState<any[]>([]);
  const [q, setQ] = useState("");
  const { history: searchHistory, remember: rememberSearch, remove: removeSearchHistory, clear: clearSearchHistory } = useSearchHistory({
    apiUrl,
    storageKey: "aiti-plan-first:search-history",
    category: SEARCH_HISTORY_CATEGORIES.planFirst,
    active: true,
  });
  const [tag, setTag] = useState("");
  const [loading, setLoading] = useState(false);
  const timerRef = useRef<any>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const load = (qq: string, tt: string) => {
    setLoading(true);
    // cwd：新会话（尚无 canonical sessionId）用宿主下发的新会话 cwd —— 否则列不出项目 md
    apiPost("/md-files", { session: getSessionId(), cwd: getCwd() || getNewSessionCwd(), q: qq, tag: tt })
      .then((r) => setFiles(r?.files ?? []))
      .catch(() => setFiles([]))
      .then(() => setLoading(false));
  };

  useEffect(() => {
    // 打开即拉全量 + 可用 tag 词表（doc-center）+ 聚焦搜索框（选文档即搜）
    load("", "");
    apiGet("/md-tags").then((r) => setTagList(r?.tags ?? [])).catch(() => setTagList([]));
    try { inputRef.current?.focus(); } catch { }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onInput = (value: string) => {
    setQ(value);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => load(value, tag), 250);
  };
  const onTag = (k: string) => {
    const next = k === tag ? "" : k;
    setTag(next);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => load(q, next), 120);
  };

  return (
    // Flex layout: title row + search row + tag row are fixed; the list fills the rest (tall maxHeight in dropdownStyle).
    <div style={{ padding: "10px 14px 12px", flex: "1 1 auto", minHeight: 0, display: "flex", flexDirection: "column", gap: 8, boxSizing: "border-box" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        <button
          onClick={onBack}
          title={t("pf.back")}
          aria-label={t("pf.back")}
          onMouseEnter={(e: any) => { e.currentTarget.style.background = TOK.hover; e.currentTarget.style.color = "var(--text)"; }}
          onMouseLeave={(e: any) => { e.currentTarget.style.background = TOK.bg; e.currentTarget.style.color = TOK.dim; }}
          style={{ display: "inline-flex", alignItems: "center", gap: 4, background: TOK.bg, border: "1px solid " + TOK.border, borderRadius: 7, padding: "4px 9px", fontSize: 11.5, cursor: "pointer", color: TOK.dim, flexShrink: 0, whiteSpace: "nowrap", fontFamily: "inherit" }}
        ><ArrowLeftIcon size={11} /> {t("pf.back")}</button>
        <span style={{ fontWeight: 650, fontSize: 12.5 }}>{t("pf.pick")}</span>
        <span style={{ flex: 1 }} />
        <span style={{ ...dimStyle, flexShrink: 0 }}>{loading ? t("pf.searching") : t("pf.resultCount", { n: files.length })}</span>
      </div>
      <SearchHistoryField
        inputRef={inputRef}
        inputClassName="pf-pick-search"
        value={q}
        onChange={onInput}
        history={searchHistory}
        onRemember={rememberSearch}
        onRemove={removeSearchHistory}
        onClear={clearSearchHistory}
        labels={defaultSearchHistoryLabels()}
        placeholder={t("pf.searchPh")}
        ariaLabel={t("pf.searchPh")}
        wrapperStyle={{ flexShrink: 0 }}
        inputStyle={{ ...searchInputStyle, paddingRight: 24 }}
        listMode="popup"
        dataAttr="data-search-history"
      />
      {tagList.length ? (
        <div className="pf-pick-tags" style={{ display: "flex", flexWrap: "wrap", gap: 4, flexShrink: 0, maxHeight: 64, overflowY: "auto" }}>
          {tagList.slice(0, 30).map((tg: any) => {
            const on = tag === tg.key;
            return (
              <button
                key={tg.key}
                onClick={() => onTag(tg.key)}
                title={(tg.display || tg.key) + (tg.count ? `（${tg.count}）` : "")}
                style={{
                  ...tagChipStyle, cursor: "pointer",
                  borderColor: on ? TOK.accent : TOK.border,
                  background: on ? tint(TOK.accent, 12) : TOK.bg,
                  color: on ? TOK.accent : "inherit", fontWeight: on ? 600 : 400,
                }}
              >{tg.display || tg.key}</button>
            );
          })}
        </div>
      ) : null}
      <div style={{ flex: "1 1 auto", minHeight: 140, overflowY: "auto", display: "flex", flexDirection: "column", gap: 1 }}>
        {loading ? (
          <EmptyState icon="⋯" text={t("pf.searching")} />
        ) : files.length === 0 ? (
          <EmptyState icon="◇" text={t("pf.noMatch")} />
        ) : files.map((f: any, i: number) => (
          <div
            key={f.abs || i}
            className="pf-file-row"
            style={{ ...mdRowStyle, flexWrap: "wrap" }}
            onMouseEnter={(e: any) => { e.currentTarget.style.background = TOK.hover; e.currentTarget.style.borderColor = TOK.border; }}
            onMouseLeave={(e: any) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.borderColor = "transparent"; }}
          >
            <span style={{ color: f.session ? TOK.ok : TOK.dim, display: "flex", flexShrink: 0 }} title={f.session ? t("pf.sessionTouched") : undefined}>
              {f.session ? <PencilIcon size={10} /> : <FileIcon size={11} />}
            </span>
            <button
              className="pf-file-path"
              onClick={() => onOpen(f)}
              title={(f.session ? t("pf.sessionTouched") + " · " : "") + f.rel + (f.abs ? "\n" + f.abs : "") + "\n" + t("pf.openFileTip")}
              style={{ ...mdPathStyle, background: "none", border: "none", padding: 0, font: "inherit", fontSize: 12, cursor: "pointer", color: f.session ? "var(--text)" : TOK.dim, textAlign: "left" }}
            >{f.rel}</button>
            {(f.tags || []).map((tg2: string) => (
              <span key={tg2} style={{ ...tagChipStyle, fontSize: 9.5, padding: "0 6px", background: TOK.bg, borderColor: TOK.border, color: TOK.dim }}>#{tg2}</span>
            ))}
            <button
              onClick={() => onAt(f)}
              title={t("pf.atTip")}
              aria-label={t("pf.atTip")}
              style={{ ...atBtnStyle, fontSize: 10.5, padding: "0 6px" }}
            >@</button>
            <Btn small onClick={() => onBind(f.abs, f.rel)}>{t("pf.bind")}</Btn>
          </div>
        ))}
      </div>
    </div>
  );
}

function EmptyState(props: { icon?: string; text: string }): any {
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, padding: "20px 8px", color: TOK.dim, fontSize: 11.5 }}>
      <span style={{ fontSize: 18, opacity: 0.55 }} aria-hidden>{props.icon || "◇"}</span>
      <span>{props.text}</span>
    </div>
  );
}
