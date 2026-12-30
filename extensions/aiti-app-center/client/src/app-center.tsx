/**
 * aiti-app-center · app-center —— 应用中心 UI（spacer 填充物；方案 docs/aiti-app-center-refactor-plan.md）。
 *
 * 渲染契约：本组件经 aiti-app-center.api 服务交付 session-manager 编排器，渲染进
 * DockStack 的 spacer（全部区块折叠时才存在——任一展开自动让位，零显隐状态）。
 * React 原语 = 宿主单实例（host-shim 委托 ctx；跨 bundle 组件工厂与 DockStack 服务同模式）。
 *
 * 布局（v2 视图分置，不占行；v3.1 单滚动体）：
 *   header 插槽 = 快速上手卡（session-manager 传入，随内容滚动）
 *   搜索行（sticky 顶吸）= 搜索框（flex:1）+ ✏️ 编辑 / ＋ 扩展管理 / ⇄ 视图切换（28px 方形图标按钮）
 *   · 应用视图（默认）：可执行入口（action/panel/manage）
 *       flat（可见应用 ≤ FLAT_MODE_THRESHOLD）按分类平铺；否则「常用（钉住序）+ 更多（分类 chips + 网格）」
 *     开关视图：toggle 按来源扩展分组的行式开关（不钉不隐藏）
 *   · builtin cards (pi-web.builtinApps host service): the 9 host toolbar buttons become cards
 *     (host category sorts first; pinnable, searchable; ⋯ plan 2026-12-03)
 *   · widget cards (toolbar/sessionTopbar self-drawn items; merge plan 2026-12-03): the 52px tile
 *     renders the live component itself (renderSlot menu form) — a live icon with the same card
 *     rights as everything else (search / pin / hide / info page)
 *   Card ops: idle hover (always shown on touch) = ☆ quick pin/unpin (bar-capable items jump to
 *   the front of the toolbar) + ? info page; edit mode adds ✕ hide and ▲▼ in the pinned area
 *   信息页：来源扩展（名/id/版本/描述）+ 功能说明 + 钉住/隐藏 + 该扩展开关直切 + 一键禁用（状态机）+ 打开扩展管理
 */
import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, apiUrl, t, extSvc } from "./host-shim";
import {
  buildApps, matchApp, viewMode, categoryLabel, categorySortKey,
  splitByKind, extensionToggleGroups, hardDependents, disableExtension, isToggleId,
  readPinned, writePinned, readHidden, togglePinned, toggleHidden, hideApp, movePinned, movePinnedTo, pruneToggleIds,
  setBooleanFeature, APP_STORE_EVENT, currentUiLocale, resolveCategory, translateExtItemText,
  isWidgetEligible, filterShadowedByWidgets, normLabelKey,
  MORE_COLLAPSE_PINNED_ROWS, PINNED_CARD_MIN, PINNED_COL_GAP, pinnedRowsNeeded,
  type AppDescriptor, type ToggleGroup,
} from "./app-registry";
import { extNameFor, extDescriptionFor } from "@aiti-ai/ext-shared/ext-display-names";
import { openPanel } from "./commands";
import { fetchExtManifest } from "@aiti-ai/ext-shared/ext-manifest-client";
import { useSearchHistory } from "@aiti-ai/ext-shared/use-search-history";
import { SEARCH_HISTORY_CATEGORIES } from "@aiti-ai/ext-shared/search-history-categories";
import { SearchHistoryClock, SearchHistoryList, defaultSearchHistoryLabels } from "@aiti-ai/ext-shared/search-history-ui";
import { stepSearchHistory, type HistoryWalk } from "@aiti-ai/ext-shared/search-history";
import { isAppCenterNavKey, isEditableTarget, isInteractiveTarget, isSearchRedirectKey, nextActiveId, nextEscapeLayer, type NavItemBox } from "./app-center-keyboard";

/** 触屏（无 hover）：卡片右上角 ☆/? 常显（方案 §5.2）。 */
const IS_TOUCH = typeof matchMedia === "function" && matchMedia("(hover: none)").matches;

/** Extensions whose info page offers no "disable": itself (manage it in the manager) and the
 *  manager; pi-web = host builtin button cards (assembled by the builtinApps service — no
 *  manifest extension identity, disabling is meaningless). */
const DISABLE_PROTECT: Record<string, string> = {
  "aiti-app-center": "info.disableSelf",
  "aiti-extman": "info.disableManager",
  "pi-web": "info.disableHost",
};

/** Host pi-web.builtinApps service shape (registered by AppShell; a ref bridges the host's
 *  latest handlers/translations — ⋯→app-center plan 2026-12-03: the 9 host toolbar built-ins
 *  become cards through this service). */
interface BuiltinAppsService {
  getItems(): Array<{ id: string; label: string; icon?: string | { svg: string }; kind?: "action" | "panel"; run: () => void }>;
}
const BUILTIN_APPS_SERVICE = "pi-web.builtinApps";

/** 面板打开原语 openPanel 上提至 ./commands（应用命令提示服务同源消费；本组件改 import）。 */

/** Manifest fetched once (304 cache like the host); refresh = refetch after a
 *  disable (nonce change triggers the effect, no polling). Goes through the
 *  shared _shared/ext-manifest-client layer: the host already pulled the full
 *  manifest on boot, so this only needs the 304/reuse path instead of another
 *  full transfer (load-perf plan A2). */
function useManifestExts(): { exts: Array<Record<string, any>>; refresh: () => void } {
  const [exts, setExts] = useState<Array<Record<string, any>>>([]);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    fetchExtManifest({ apiUrl, force: nonce > 0 })
      .then((d) => { if (alive && d && Array.isArray(d.extensions)) setExts(d.extensions); })
      .catch(() => { /* ignore */ });
    return () => { alive = false; };
  }, [nonce]);
  return { exts, refresh: () => setNonce((n) => n + 1) };
}

/** Pinyin index (extman server /status enrichment: "full-pinyin concatenated + initials") — used as
 *  search hay; silent degradation on fetch failure (no pinyin search).
 *  Cross-extension dependency: same precedent as extman's ops API (the toggle switch uses it too);
 *  without extman only pinyin capability is lost. */
function usePinyinMap(): Record<string, string> {
  const [map, setMap] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    fetch(apiUrl("/api/extensions/aiti-extman/status"))
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        const next: Record<string, string> = {};
        const exts = d?.extensions ?? {};
        for (const id of Object.keys(exts)) {
          const p = exts[id]?.pinyin;
          if (typeof p === "string" && p) next[id] = p;
        }
        setMap(next);
      })
      .catch(() => { /* extman absent/failed → no pinyin, silent */ });
    return () => { alive = false; };
  }, []);
  return map;
}

/** feature 态本地覆盖层：extman 广播（含本扩展自己 set-feature 后补发的同款事件）→ 原地 patch，不重拉 manifest。 */
function useFeatureOverlay(): { overlay: Record<string, boolean>; dropExt: (extId: string) => void } {
  const [overlay, setOverlay] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ extId?: string; featureId?: string; enabled?: boolean; value?: string }>).detail;
      if (!d?.extId || !d?.featureId) return;
      setOverlay((m) => ({ ...m, [`${d.extId}:${d.featureId}`]: d.value !== undefined ? d.value !== "" : d.enabled !== false }));
    };
    window.addEventListener("pi-web:ext-features-changed", on);
    return () => window.removeEventListener("pi-web:ext-features-changed", on);
  }, []);
  // 禁用后须丢该扩展的覆盖键：残留值会在 extman 重新启用时把旧状态错误地盖回声明默认值上。
  const dropExt = (extId: string) => setOverlay((m) => {
    let changed = false;
    const next: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(m)) {
      if (k.startsWith(`${extId}:`)) { changed = true; continue; }
      next[k] = v;
    }
    return changed ? next : m;
  });
  return { overlay, dropExt };
}

/* ── 图标（声明式三形态 + 字母兜底；语义同宿主 renderExtItemIcon）── */

function IconGlyph(props: { icon?: string | { svg: string } | null; extId: string; label: string; size?: number }) {
  const { icon, extId, label, size = 20 } = props;
  if (icon && typeof icon === "object" && "svg" in icon) {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon.svg }} />
    );
  }
  if (typeof icon === "string" && icon.endsWith(".svg")) {
    const url = apiUrl(`/api/extensions/${extId}/assets/${icon}`);
    return (
      <span aria-hidden style={{
        display: "inline-block", width: size, height: size, flexShrink: 0, background: "currentColor",
        WebkitMaskImage: `url("${url}")`, maskImage: `url("${url}")`,
        WebkitMaskRepeat: "no-repeat", maskRepeat: "no-repeat",
        WebkitMaskPosition: "center", maskPosition: "center",
        WebkitMaskSize: "contain", maskSize: "contain",
      }} />
    );
  }
  if (typeof icon === "string" && icon) {
    return <span aria-hidden style={{ fontSize: size - 4, lineHeight: 1 }}>{icon}</span>;
  }
  return <span aria-hidden style={{ fontSize: size - 6, fontWeight: 600, lineHeight: 1 }}>{label.slice(0, 1)}</span>;
}

const iconProps = {
  width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
  strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
} as const;

const EditIcon = () => (
  <svg {...iconProps}>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
);
const PlusIcon = () => (
  <svg {...iconProps}>
    <path d="M5 12h14" />
    <path d="M12 5v14" />
  </svg>
);
/** 切换按钮图标恒指向另一侧：应用视图给开关（sliders），开关视图给应用（grid）。 */
const SlidersIcon = () => (
  <svg {...iconProps}>
    <path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3" />
    <path d="M14 2v4M8 10v4M16 18v4" />
  </svg>
);
const GridIcon = () => (
  <svg {...iconProps}>
    <rect width="7" height="7" x="3" y="3" rx="1" />
    <rect width="7" height="7" x="14" y="3" rx="1" />
    <rect width="7" height="7" x="14" y="14" rx="1" />
    <rect width="7" height="7" x="3" y="14" rx="1" />
  </svg>
);

const miniBtn = (active?: boolean, danger?: boolean) => ({
  width: 26, height: 26, display: "inline-flex", alignItems: "center", justifyContent: "center",
  border: "none", borderRadius: 6, padding: 0, cursor: "pointer", fontFamily: "inherit", fontSize: 12, lineHeight: 1,
  background: active ? "var(--bg-selected, #2a2a2a)" : "none",
  color: danger ? "var(--text-dim, #888)" : active ? "var(--accent, #2563eb)" : "var(--text-muted, #888)",
} as const);

/** Bare corner badge (no chip background) — small glyph buttons on one line. */
const cardOpsBtn = (active?: boolean, danger?: boolean) => ({
  width: 16, height: 16, display: "inline-flex", alignItems: "center", justifyContent: "center",
  border: "none", borderRadius: 4, padding: 0, cursor: "pointer",
  fontFamily: "inherit", fontSize: 10, lineHeight: 1, background: "transparent",
  color: danger ? "var(--text-dim, #888)" : active ? "var(--accent, #2563eb)" : "var(--text-muted, #999)",
} as const);
const badgeHover = {
  onMouseEnter: (e: any) => { e.currentTarget.style.color = "var(--accent, #2563eb)"; },
  onMouseLeave: (e: any) => { e.currentTarget.style.color = ""; },
};
/* Offset from cell edge to the centered 52px icon tile corner (+2px inset). */
const iconCornerInset = "calc((100% - 52px) / 2 + 2px)";

/** 搜索行右侧紧凑图标按钮（28px 方形，不占额外行）。 */
function HeaderButton(props: { title: string; onClick: () => void; active?: boolean; children: any }) {
  const { title, onClick, active, children } = props;
  return (
    <button type="button" title={title} aria-label={title} aria-pressed={active} onClick={onClick}
      style={{
        width: 28, height: 28, flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center",
        border: "1px solid var(--border, #3a3a3a)", borderRadius: 8, padding: 0, cursor: "pointer",
        background: active ? "var(--bg-selected, #2a2a2a)" : "none",
        color: active ? "var(--accent, #2563eb)" : "var(--text-muted, #999)",
      }}>
      {children}
    </button>
  );
}

/** 应用卡（应用视图专用）。edit = 常显完整操作组；非编辑态 hover/触屏出 ☆ 与 ?。 */
function AppCard(props: {
  app: AppDescriptor; edit: boolean; pinned: boolean; infoActive: boolean; active?: boolean;
  onRun: (app: AppDescriptor) => void;
  onInfo: (app: AppDescriptor) => void;
  onMove?: (appId: string, delta: number) => void;
}) {
  const { app, edit, pinned, infoActive, active, onRun, onInfo, onMove } = props;
  const [hover, setHover] = useState(false);
  const showOps = edit || hover || IS_TOUCH;
  // Widget card (widget-merge plan 2026-12-03): the 52px tile renders the live component
  // itself (renderSlot menu form — its own button/active state/badge are real). The tile is
  // a div, not a button: a button inside a button is invalid HTML; clicks on the tile's
  // blank area delegate to the inner button (the same delegateClick rule the top-bar ⋯
  // menu used for self-drawn items).
  const isWidget = app.kind === "widget" && typeof app.render === "function";
  return (
    <div
      data-app-card={app.id}
      data-app-active={active ? "1" : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      // Per-card no-select/no-callout (belt over the container's): some WebViews don't
      // inherit user-select into nested spans, and a long-press turning the label into a
      // text selection kills the drag/long-press gesture.
      style={{ position: "relative", display: "flex", flexDirection: "column", alignItems: "center", gap: 5, minWidth: 0, userSelect: "none", WebkitUserSelect: "none", WebkitTouchCallout: "none" }}
    >
      {isWidget ? (
        <div
          title={`${app.label}${app.extName ? ` · ${app.extName}` : ""}`}
          aria-current={active ? "true" : undefined}
          onClick={(e: any) => {
            // Widget actions open floating surfaces (the playback bar, watch/ops panels…)
            // Edit mode owns the tile (drag-to-reorder gesture); clicks do nothing there.
            if (edit) return;
            const onInner = !!e.target.closest("button, [role='button'], input, textarea");
            if (!onInner) {
              const inner = (e.currentTarget as Element).querySelector<HTMLElement>("button, [role='button']");
              inner?.click();
            }
            // Widget actions run on the card's OWN instance — do NOT close the sheet:
            // closing it unmounts the card and kills the inline editor/picker that just
            // opened (the "flash and gone" report). The user closes the sheet when done.
          }}
          style={{
            width: 52, height: 52, display: "flex", alignItems: "center", justifyContent: "center",
            gap: 0, background: hover ? "var(--bg-selected, #2a2a2a)" : "var(--bg-hover, #232323)", border: `1px solid ${active ? "var(--accent, #2563eb)" : "var(--border, #3a3a3a)"}`,
            borderRadius: 13, color: "var(--text-muted, #999)", cursor: "pointer", padding: 0,
            position: "relative", overflow: "hidden",
            ...(active ? { boxShadow: "0 0 0 2px var(--accent, #2563eb)" } : null),
          }}
        >
          {app.render!() as React.ReactNode}
        </div>
      ) : (
      <button
        type="button"
        title={`${app.label}${app.extName ? ` · ${app.extName}` : ""}`}
        aria-label={app.label}
        aria-current={active ? "true" : undefined}
        onClick={() => onRun(app)}
        style={{
          width: 52, height: 52, display: "flex", alignItems: "center", justifyContent: "center",
          gap: 0, background: "var(--bg-hover, #232323)", border: "1px solid var(--border, #3a3a3a)",
          borderRadius: 13, color: "var(--text-muted, #999)", cursor: "pointer", padding: 0,
          position: "relative", transition: "background 0.12s, color 0.12s, border-color 0.12s",
          ...(active ? { border: "1px solid var(--accent, #2563eb)", boxShadow: "0 0 0 2px var(--accent, #2563eb)" } : null),
        }}
        onMouseEnter={(e: any) => { e.currentTarget.style.background = "var(--bg-selected, #2a2a2a)"; e.currentTarget.style.color = "var(--accent, #2563eb)"; }}
        onMouseLeave={(e: any) => { e.currentTarget.style.background = "var(--bg-hover, #232323)"; e.currentTarget.style.color = "var(--text-muted, #999)"; }}
      >
        <IconGlyph icon={app.icon} extId={app.extId} label={app.label} />
      </button>
      )}
      <span style={{ fontSize: 10, lineHeight: 1.3, color: "var(--text-muted, #999)", textAlign: "center", width: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", userSelect: "none", pointerEvents: "none" }}>
        {app.label}
      </span>
      {showOps ? (
        <span data-card-ops="1" style={{ position: "absolute", top: 2, left: iconCornerInset, display: "flex", alignItems: "center", gap: 2, zIndex: 2 }}>
          <button type="button" title={pinned ? t("app.unpin") : t("app.pin")} aria-label={pinned ? t("app.unpin") : t("app.pin")}
            style={cardOpsBtn(pinned)} {...badgeHover}
            onClick={() => togglePinned(app.id)}>
            <svg width={10} height={10} viewBox="0 0 24 24" fill={pinned ? "currentColor" : "none"} stroke="currentColor"
              strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
            </svg>
          </button>
          {edit ? (
            <button type="button" title={t("app.hide")} aria-label={t("app.hide")} style={cardOpsBtn(false, true)} {...badgeHover}
              onClick={() => hideApp(app.id)}>✕</button>
          ) : null}
        </span>
      ) : null}
      {showOps ? (
        <span data-card-ops="1" style={{ position: "absolute", top: 2, right: iconCornerInset, display: "flex", alignItems: "center", zIndex: 2 }}>
          <button type="button" title={t("info.title")} aria-label={t("info.title")} style={cardOpsBtn(infoActive)} {...badgeHover}
            onClick={() => onInfo(app)}>?</button>
        </span>
      ) : null}
      {edit && pinned && onMove ? (
        <span style={{ position: "absolute", top: 32, right: iconCornerInset, display: "flex", gap: 2, zIndex: 2 }}>
          <button type="button" title={t("app.up")} aria-label={t("app.up")} style={cardOpsBtn()} {...badgeHover} onClick={() => onMove(app.id, -1)}>▲</button>
          <button type="button" title={t("app.down")} aria-label={t("app.down")} style={cardOpsBtn()} {...badgeHover} onClick={() => onMove(app.id, 1)}>▼</button>
        </span>
      ) : null}
    </div>
  );
}

const sectionHead = { fontSize: 10, fontWeight: 600, color: "var(--text-dim, #888)", letterSpacing: "0.05em", textTransform: "uppercase" as const, padding: "2px 2px 0", userSelect: "none" as const };
/* 卡片网格：列数推导（pinnedGridColumns/pinnedRowsNeeded）与本表 minmax/列距同源（PINNED_CARD_MIN/PINNED_COL_GAP），勿单边改 */
const gridStyle = { display: "grid", gridTemplateColumns: `repeat(auto-fill, minmax(${PINNED_CARD_MIN}px, 1fr))`, gap: `10px ${PINNED_COL_GAP}px`, width: "100%" } as const;
const chipBtn = {
  display: "inline-flex", alignItems: "center", gap: 4, alignSelf: "flex-start",
  background: "none", border: "1px solid var(--border, #3a3a3a)", borderRadius: 7,
  padding: "3px 9px", fontSize: 11, fontFamily: "inherit", cursor: "pointer",
} as const;

/** 分类分区（分类头 + 卡片网格）。 */
function CategorySection(props: {
  id: string; apps: AppDescriptor[]; edit: boolean; pinnedSet: Set<string>; infoId: string; activeId?: string | null;
  onRun: (app: AppDescriptor) => void; onInfo: (app: AppDescriptor) => void; onMove?: (appId: string, delta: number) => void;
}) {
  const { id, apps, edit, pinnedSet, infoId, activeId, onRun, onInfo, onMove } = props;
  return (
    <div data-app-category={id} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <span style={sectionHead}>{categoryLabel(id, t)}（{apps.length}）</span>
      <div style={gridStyle}>
        {apps.map((a) => (
          <AppCard key={a.id} app={a} edit={edit} pinned={pinnedSet.has(a.id)} infoActive={infoId === a.id} active={activeId === a.id}
            onRun={onRun} onInfo={onInfo} onMove={onMove} />
        ))}
      </div>
    </div>
  );
}

/** 行式开关（开关视图与信息页共用；点击即切，不涉钉住/隐藏）。 */
function ToggleRow(props: { app: AppDescriptor; onToggle: (app: AppDescriptor) => void; active?: boolean }) {
  const { app, onToggle, active } = props;
  const on = app.on === true;
  const flip = () => onToggle(app);
  return (
    <div
      role="switch" aria-checked={on} aria-current={active ? "true" : undefined} tabIndex={0} data-app-toggle-row={app.id}
      data-app-active={active ? "1" : undefined}
      title={app.featureDescription ? `${app.label} · ${app.featureDescription}` : app.label}
      onClick={flip}
      onKeyDown={(e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flip(); } }}
      style={{
        display: "flex", alignItems: "center", gap: 8, padding: "6px 2px", cursor: "pointer",
        borderTop: "1px solid var(--border, #2f2f2f)",
        ...(active ? { background: "var(--bg-selected, #2a2a2a)", boxShadow: "inset 0 0 0 2px var(--accent, #2563eb)", borderRadius: 6 } : null),
      }}
    >
      <span aria-hidden style={{
        width: 7, height: 7, flexShrink: 0, borderRadius: "50%",
        background: on ? "var(--ok, #4ade80)" : "var(--text-dim, #666)", boxShadow: on ? "0 0 0 2px color-mix(in srgb, var(--ok, #4ade80) 18%, transparent)" : "none",
      }} />
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
        <span style={{ fontSize: 12, color: "var(--text, #ddd)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{app.label}</span>
        {app.featureDescription ? (
          <span style={{ fontSize: 10, color: "var(--text-dim, #888)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{app.featureDescription}</span>
        ) : null}
      </span>
      <span aria-hidden style={{
        width: 30, height: 17, flexShrink: 0, borderRadius: 999, position: "relative",
        background: on ? "var(--accent, #2563eb)" : "var(--bg-selected, #2a2a2a)",
        border: "1px solid var(--border, #3a3a3a)", transition: "background 0.12s",
      }}>
        <span style={{
          position: "absolute", top: 2, left: on ? 15 : 2, width: 11, height: 11, borderRadius: "50%",
          background: on ? "#fff" : "var(--text-dim, #888)", transition: "left 0.12s",
        }} />
      </span>
    </div>
  );
}

/** 开关视图分组块（组头 = 扩展图标 + 名 + 计数）。 */
function ToggleGroupBlock(props: { group: ToggleGroup; onToggle: (app: AppDescriptor) => void; activeId?: string | null }) {
  const { group, onToggle, activeId } = props;
  return (
    <div data-toggle-group={group.extId} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ ...sectionHead, display: "flex", alignItems: "center", gap: 5, textTransform: "none", fontSize: 11 }}>
        <IconGlyph icon={group.extIcon} extId={group.extId} label={group.extName ?? group.extId} size={13} />
        {group.extName ?? group.extId}
        <span style={{ opacity: 0.65, fontWeight: 400 }}>（{group.apps.length}）</span>
      </span>
      {group.apps.map((a) => <ToggleRow key={a.id} app={a} active={activeId === a.id} onToggle={onToggle} />)}
    </div>
  );
}

/** 信息页浮层（absolute 贴根节点，不随内容滚动；内容区内部滚动）。 */
function InfoSheet(props: {
  app: AppDescriptor;
  toggles: AppDescriptor[];
  dependents: string[];
  pinned: boolean;
  canDisable: boolean;
  protectKey?: string;
  confirm: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onPin: (app: AppDescriptor) => void;
  onHide: (app: AppDescriptor) => void;
  onToggleFeature: (app: AppDescriptor) => void;
  onAskDisable: () => void;
  onConfirmDisable: () => void;
  onOpenExtman: () => void;
}) {
  const { app, toggles, dependents, pinned, canDisable, protectKey, confirm, busy, error } = props;
  const bodyRow = { fontSize: 11, color: "var(--text-dim, #888)", lineHeight: 1.5, wordBreak: "break-all" as const };
  const sheetRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    sheetRef.current?.focus({ preventScroll: true });
  }, [app.id]);
  return (
    <div
      ref={sheetRef}
      tabIndex={-1}
      data-app-info-sheet={app.id}
      style={{
        position: "absolute", left: 8, right: 8, top: 48, bottom: 8, zIndex: 5,
        display: "flex", flexDirection: "column", gap: 8,
        background: "var(--bg-panel, #1b1b1b)", border: "1px solid var(--border, #3a3a3a)",
        borderRadius: 10, boxShadow: "0 8px 28px rgba(0,0,0,0.45)", padding: "10px 12px",
        outline: "none",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        <IconGlyph icon={app.icon} extId={app.extId} label={app.label} size={16} />
        <span style={{ flex: 1, minWidth: 0, fontSize: 13, color: "var(--text, #ddd)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {app.label}
        </span>
        <button type="button" title={t("info.close")} aria-label={t("info.close")} style={miniBtn()} onClick={props.onClose}>✕</button>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={sectionHead}>{t("info.source")}</span>
          <span style={bodyRow}>{app.extName ?? app.extId} · {app.extId}{app.extVersion ? ` · ${app.extVersion}` : ""}</span>
          <span style={{ ...bodyRow, color: "var(--text-muted, #999)" }}>{app.extDescription || t("info.noDesc")}</span>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={sectionHead}>{t("info.function")}</span>
          <span style={bodyRow}>{t(`kind.${app.kind}`)} · {app.label}</span>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="button" style={{ ...chipBtn, color: pinned ? "var(--accent, #2563eb)" : "var(--text-muted, #999)" }}
            onClick={() => props.onPin(app)}>{pinned ? `${t("app.unpin")}` : `${t("app.pin")}`}</button>
          <button type="button" style={{ ...chipBtn, color: "var(--text-dim, #888)" }}
            onClick={() => props.onHide(app)}>{t("info.hide")}</button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={sectionHead}>{t("info.switches")}</span>
          {toggles.length === 0 ? (
            <span style={bodyRow}>{t("info.noSwitches")}</span>
          ) : (
            <div style={{ display: "flex", flexDirection: "column" }}>
              {toggles.map((a) => <ToggleRow key={a.id} app={a} onToggle={props.onToggleFeature} />)}
            </div>
          )}
        </div>

        {canDisable && !protectKey ? (
          <div style={{ borderTop: "1px solid var(--border, #2f2f2f)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            {dependents.length > 0 ? (
              /* 硬依赖者非空 = 置灰不开洞（与 extman 硬阻止同口径），引导去扩展管理 */
              <>
                <button type="button" disabled style={{ ...chipBtn, color: "var(--danger, #ef4444)", opacity: 0.5, cursor: "not-allowed" }}>{t("info.disable")}</button>
                <span style={bodyRow}>{t("info.disableBlocked", { deps: dependents.join("、") })}</span>
              </>
            ) : busy ? (
              <button type="button" disabled style={{ ...chipBtn, color: "var(--danger, #ef4444)", opacity: 0.6 }}>{t("info.disableBusy")}</button>
            ) : confirm ? (
              <>
                <span style={bodyRow}>{t("info.disableConfirm", { ext: app.extName ?? app.extId })}</span>
                <span style={{ ...bodyRow, color: "var(--text-dim, #888)" }}>{t("info.disableHint")}</span>
                <span style={{ display: "flex", gap: 6 }}>
                  <button type="button" style={{ ...chipBtn, color: "var(--danger, #ef4444)", borderColor: "color-mix(in srgb, var(--danger, #ef4444) 50%, transparent)" }} onClick={props.onConfirmDisable}>{t("info.disableYes")}</button>
                  <button type="button" style={chipBtn} onClick={props.onAskDisable}>{t("info.disableNo")}</button>
                </span>
              </>
            ) : (
              <button type="button" style={{ ...chipBtn, color: "var(--danger, #ef4444)", borderColor: "color-mix(in srgb, var(--danger, #ef4444) 35%, transparent)" }} onClick={props.onAskDisable}>{t("info.disable")}</button>
            )}
            {error ? <span style={{ ...bodyRow, color: "var(--danger, #ef4444)" }}>{error}</span> : null}
            <button type="button" style={chipBtn} onClick={props.onOpenExtman}>{t("info.openExtman")}</button>
          </div>
        ) : (
          <div style={{ borderTop: "1px solid var(--border, #2f2f2f)", paddingTop: 8 }}>
            {protectKey ? <span style={bodyRow}>{t(protectKey)}</span> : null}
            {!canDisable ? <span style={bodyRow}>{t("info.disableNoManager")}</span> : null}
          </div>
        )}
      </div>
    </div>
  );
}

/** 应用中心主组件（ctx = 宿主扩展 ctx；useSlotItems 为宿主真 hook，须在渲染体内调用）。
 *  header（v3.1）：可选顶部插槽（session-manager filler 传入快速上手卡）——随内容滚动，
 *  搜索行 sticky 顶吸：快速上手滚出视口后搜索行钉在滚动体顶部。 */
export function AppCenter(props: {
  ctx: Record<string, any>; header?: any; emptyFallback?: any; onItemRun?: () => void;
  autoFocus?: boolean; focusNonce?: number; onRequestClose?: () => void;
}) {
  const { ctx, header, emptyFallback, onItemRun, autoFocus, focusNonce, onRequestClose } = props;
  // Slot enumeration (none of these slots is interactive — the host AppShell reads them at boot,
  // lazy extensions show up as static entries + forwarders, zero extra fetches); sessionTopbar =
  // toolbar self-drawn widgets (collected as widget rows, 2026-12-03)
  const toolbarItems = (ctx.useSlotItems as (s: string) => any[])?.("toolbar") ?? [];
  const commandItems = (ctx.useSlotItems as (s: string) => any[])?.("commands") ?? []; // 命令目录槽（无渲染点纯命令，方案 §9）
  const footerItems = (ctx.useSlotItems as (s: string) => any[])?.("sidebarFooter") ?? [];
  const rightDockItems = (ctx.useSlotItems as (s: string) => any[])?.("rightFileDock") ?? [];
  const sessionTopItems = (ctx.useSlotItems as (s: string) => any[])?.("sessionTopbar") ?? [];
  // UI locale：静态条目的 "i18n:" 标签解析在 buildApps 内按 locale 出成品文案；宿主
  // useSlotItems 在 locale 切换时数组身份不变（store version 不 bump），须自行订阅
  // locale 变更事件重算（宿主 ExtSlots.LOCALE_CHANGED_EVENT，跨边界字符串约定）。
  const [locale, setLocale] = useState(currentUiLocale);
  useEffect(() => {
    const on = () => setLocale(currentUiLocale());
    window.addEventListener("pi-web:locale-changed", on);
    return () => window.removeEventListener("pi-web:locale-changed", on);
  }, []);
  const { exts, refresh: refreshManifest } = useManifestExts();
  // Host builtin button cards (pi-web.builtinApps client service; up/down events drive
  // re-render, older hosts silently render no cards). Labels are read live from the service
  // (host translate resolves the current locale) — a locale change recomputes the memo.
  const builtinSvc = (ctx.getExtService as ((k: string) => unknown) | undefined)?.(BUILTIN_APPS_SERVICE) as BuiltinAppsService | undefined;
  const [, bumpBuiltin] = useState(0);
  useEffect(() => {
    const off = (ctx.onExtServiceChange as ((cb: (key: string, phase: string) => void) => () => void) | undefined)?.((key) => {
      if (key === BUILTIN_APPS_SERVICE) bumpBuiltin((v) => v + 1);
    });
    return () => { off?.(); };
  }, []);
  const builtinApps = useMemo<AppDescriptor[]>(() => (builtinSvc?.getItems() ?? []).map((b) => ({
    id: `builtin:${b.id}`,
    kind: b.kind === "panel" ? "panel" : "action",
    category: "host",
    label: b.label,
    extId: "pi-web",
    extName: "Pi Web",
    icon: b.icon,
    keywords: [],
    run: b.run,
    barId: b.id,
  })), [builtinSvc, locale]);
  const { overlay: featureOverlay, dropExt: dropFeatureOverlay } = useFeatureOverlay();
  // 一次性本地迁移（P0-2）：prune 必须先于两个数组的读取——useState 初始化器按声明序在首帧执行。
  const [pinned, setPinned] = useState<string[]>(() => { pruneToggleIds(); return readPinned(); });
  const [hidden, setHidden] = useState<string[]>(() => readHidden());
  useEffect(() => {
    const sync = () => { setPinned(readPinned()); setHidden(readHidden()); };
    window.addEventListener(APP_STORE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => { window.removeEventListener(APP_STORE_EVENT, sync); window.removeEventListener("storage", sync); };
  }, []);
  const [query, setQuery] = useState("");
  const { history: searchHistory, remember: rememberSearch, remove: removeSearchHistory, clear: clearSearchHistory } = useSearchHistory({
    apiUrl,
    storageKey: "aiti-app-center:search-history",
    category: SEARCH_HISTORY_CATEGORIES.appCenter,
    active: true,
  });
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyWalkRef = useRef<HistoryWalk | null>(null);
  const historyLabels = defaultSearchHistoryLabels();
  const [edit, setEdit] = useState(false);
  const [view, setView] = useState<"apps" | "toggles">("apps");
  const [moreOpen, setMoreOpen] = useState(true); // 首帧先展开；收起由下方 layout effect 按实测宽度在 paint 前决定
  const [selectedCat, setSelectedCat] = useState<string>("__all");
  const [infoId, setInfoId] = useState<string | null>(null);
  const [disable, setDisable] = useState<{ confirm: boolean; busy: boolean; error: string | null }>({ confirm: false, busy: false, error: null });
  const [removedExts, setRemovedExts] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const pinyinMap = usePinyinMap();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const onRequestCloseRef = useRef(onRequestClose);
  onRequestCloseRef.current = onRequestClose;
  const escStateRef = useRef({ historyOpen: false, infoId: null as string | null, query: "", edit: false, canClose: false });
  escStateRef.current = { historyOpen, infoId, query, edit, canClose: Boolean(onRequestClose) };
  // 滚动体内容宽（v3.2）：ResizeObserver 事件驱动测量（非轮询），供「更多」行数自适应。
  // clientWidth 含 padding——扣除实测左右 padding 得内容盒宽（= 卡片网格实际可用宽度）。
  const [contentWidth, setContentWidth] = useState(0);
  const bodyRoRef = useRef<ResizeObserver | null>(null);
  const attachBody = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;
    bodyRoRef.current?.disconnect();
    bodyRoRef.current = null;
    if (el && typeof ResizeObserver !== "undefined") {
      const measure = () => {
        const cs = getComputedStyle(el);
        setContentWidth(el.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0"));
      };
      const ro = new ResizeObserver(measure);
      ro.observe(el); // observe 即触发首次回调（异步）；下方同步先测一次供首帧 layout effect 用
      bodyRoRef.current = ro;
      measure();
    }
  }, []);

  const collectNavItems = useCallback((): NavItemBox[] => {
    const root = rootRef.current;
    if (!root) return [];
    const items: NavItemBox[] = [];
    const seen = new Set<string>();
    const nodes = root.querySelectorAll<HTMLElement>("[data-app-card], [data-app-toggle-row]");
    for (const node of Array.from(nodes)) {
      if (node.closest("[data-app-info-sheet]")) continue;
      const id = node.getAttribute("data-app-card") ?? node.getAttribute("data-app-toggle-row");
      if (!id || seen.has(id)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      seen.add(id);
      items.push({ id, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
    }
    return items;
  }, []);

  const visiblePageSize = useCallback((): number => {
    const root = rootRef.current;
    const scroller = scrollRef.current;
    if (!root || !scroller) return 8;
    const box = scroller.getBoundingClientRect();
    let count = 0;
    const nodes = root.querySelectorAll<HTMLElement>("[data-app-card], [data-app-toggle-row]");
    for (const node of Array.from(nodes)) {
      if (node.closest("[data-app-info-sheet]")) continue;
      const rect = node.getBoundingClientRect();
      if (rect.height <= 0) continue;
      if (rect.bottom > box.top && rect.top < box.bottom) count += 1;
    }
    return Math.max(1, count);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const root = rootRef.current;
      if (!root) return;
      const target = event.target as Node | null;
      const inside = Boolean(target && root.contains(target)) || Boolean(document.activeElement && root.contains(document.activeElement));
      if (!inside) return;
      const modals = document.querySelectorAll("dialog[open], [aria-modal='true']");
      for (const modal of Array.from(modals)) {
        if (root.contains(modal)) continue;
        return;
      }
      const state = escStateRef.current;
      const layer = nextEscapeLayer({
        historyOpen: state.historyOpen,
        infoOpen: state.infoId !== null,
        query: state.query,
        edit: state.edit,
        canClose: state.canClose,
      });
      event.preventDefault();
      event.stopPropagation();
      if (layer === "history") {
        setHistoryOpen(false);
        historyWalkRef.current = null;
        inputRef.current?.focus({ preventScroll: true });
        return;
      }
      if (layer === "info") {
        setInfoId(null);
        setDisable({ confirm: false, busy: false, error: null });
        requestAnimationFrame(() => { inputRef.current?.focus({ preventScroll: true }); });
        return;
      }
      if (layer === "query") {
        setQuery("");
        setHistoryOpen(false);
        historyWalkRef.current = null;
        inputRef.current?.focus({ preventScroll: true });
        return;
      }
      if (layer === "edit") {
        setEdit(false);
        inputRef.current?.focus({ preventScroll: true });
        return;
      }
      if (layer === "close") {
        onRequestCloseRef.current?.();
        return;
      }
      (document.activeElement as HTMLElement | null)?.blur?.();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const featureState = useMemo(() => {
    const m: Record<string, boolean> = {};
    for (const e of exts) for (const f of e.features ?? []) m[`${e.id}:${f.id}`] = featureOverlay[`${e.id}:${f.id}`] ?? f.enabled !== false;
    return m;
  }, [exts, featureOverlay]);

  const builtApps = useMemo(() => buildApps({
    exts: exts as any,
    slotItems: [
      ...toolbarItems.map((it: any) => ({ ...it, slot: "toolbar" as const })),
      ...commandItems.map((it: any) => ({ ...it, slot: "commands" as const })),
      ...footerItems.map((it: any) => ({ ...it, slot: "sidebarFooter" as const })),
      ...rightDockItems.map((it: any) => ({ ...it, slot: "rightFileDock" as const })),
    ],
    featureState,
    openPanel,
    locale,
    pinyinMap,
  }), [toolbarItems, commandItems, footerItems, rightDockItems, exts, featureState, locale, pinyinMap]);

  // Toolbar self-drawn widgets → widget cards (widget-merge plan 2026-12-03): live
  // components become standard cards whose 52px tile renders the component itself (a live
  // icon — button/active state/badge are real), instead of a separate widget-row section.
  // Eligibility (isWidgetEligible): self-drawn (has render) and WITHOUT meta.onClick —
  // entries with onClick already have action cards from buildApps; taking them here too
  // duplicated them (observed: speek:follow / pair / plan-first).
  const widgetApps = useMemo<AppDescriptor[]>(() => {
    // Label resolution: the host's translateItemText is authoritative (it owns the
    // manifest ui.i18n cascade + the live locale); the local table lookup stays as a
    // fallback for older hosts without that ctx method.
    const translateItem = ctx.translateItemText as ((extId: string, text: string) => string) | undefined;
    const renderSlot = ctx.renderSlot as ((slot: string, props?: { only?: string; extra?: Record<string, unknown> }) => unknown) | undefined;
    const toWidgetCard = (it: any, slot: string): AppDescriptor | null => {
      if (!isWidgetEligible(it) || typeof it?.id !== "string" || !it.id) return null;
      const colon = it.id.indexOf(":");
      const extId = typeof it.extId === "string" && it.extId ? it.extId : (colon > 0 ? it.id.slice(0, colon) : "");
      if (!extId) return null;
      const ext = exts.find((e: any) => e.id === extId);
      const ui18n = (ext as any)?.ui?.i18n;
      const resolve = (text: string | undefined): string => {
        if (!text) return "";
        const viaHost = typeof translateItem === "function" ? translateItem(extId, text) : "";
        return viaHost || translateExtItemText(extId, text, ui18n, locale);
      };
      const label = resolve(it.meta?.label) || resolve(it.meta?.title) || String(colon > 0 ? it.id.slice(colon + 1) : it.id);
      const compositeId = it.id;
      const base = {
        id: `widget:${compositeId}`,
        kind: "widget" as const,
        category: resolveCategory((it as any).category ?? (it.meta as any)?.category, (ext as any)?.category, extId),
        label,
        extId,
        extName: extNameFor(ext as { id: string; name?: string | null; ui?: unknown } | undefined, locale),
        extVersion: ext?.version,
        extDescription: extDescriptionFor(ext, locale) || undefined,
        extIcon: ext?.icon ?? undefined,
        icon: it.meta?.icon as AppDescriptor["icon"],
        keywords: [] as string[],
      };
      // Modal route (widget-card plan rev): an item whose extension exposes a
      // `<extId>.<itemId>.open` client service renders as a static-icon card whose click
      // calls that service — the source extension renders its own dialog (checking the
      // current session itself), instead of the fragile renderSlot-in-tile chain. Re-resolved
      // at click time: service registration can lag the card list at boot.
      const openSvcName = `${extId}.${colon > 0 ? it.id.slice(colon + 1) : it.id}.open`;
      if (typeof extSvc === "function") {
        const modalSvc = extSvc<{ open?: () => void }>(openSvcName);
        if (modalSvc && typeof modalSvc.open === "function") {
          return {
            ...base,
            run: () => { extSvc<{ open?: () => void }>(openSvcName)?.open?.(); },
            keepOpen: true,
            // no render → AppCard renders the static-icon tile; click → run()
          };
        }
      }
      return {
        ...base,
        // Clicks land on the live component inside the tile (plus a tile-level
        // delegateClick); run() itself is never invoked for widget cards.
        run: () => { /* live tile handles clicks */ },
        // extra 不带 menu（2026-12-04 修正）：menu=true 是 ⋯ 菜单紧凑形态（右分隔线/直角/
        // 无圆角）——在卡 tile 里就是「居中大小都不对」的错版渲染；卡内要工具条原样形态。
        render: typeof renderSlot === "function"
          ? () => renderSlot(slot, { only: compositeId })
          : undefined,
      };
    };
    return [
      ...toolbarItems.map((it: any) => toWidgetCard(it, "toolbar")),
      ...sessionTopItems.map((it: any) => toWidgetCard(it, "sessionTopbar")),
    ].filter((w): w is AppDescriptor => w !== null);
  }, [toolbarItems, sessionTopItems, exts, locale]);

  // Optimistic removal after a successful disable (no dependency on the host store's
  // update timing; slot cards disappear naturally after a reload).
  const apps = useMemo(() => {
    // Host builtin cards lead (host category sorts first), widget cards next, then the
    // extension catalog — all three go through the same search/pin/hide/info pipeline.
    // Cards shadowed by a widget card drop out (rev 2): the live icon replaces the static
    // one — same composite id or same normalized label within one extension (plan-first's
    // status color, git-trace watch/timeline, containers, pair).
    const base = filterShadowedByWidgets(
      removedExts.length === 0 ? builtApps : builtApps.filter((a) => !removedExts.includes(a.extId)),
      widgetApps,
    );
    return [...builtinApps, ...widgetApps, ...base];
  }, [builtApps, removedExts, builtinApps, widgetApps]);

  useEffect(() => {
    if (!autoFocus || IS_TOUCH) return undefined;
    let raf = 0;
    let timer = 0;
    const focus = () => {
      const input = inputRef.current;
      if (!input) return;
      if (document.querySelector("dialog[open], [aria-modal='true']")) return;
      input.focus({ preventScroll: true });
    };
    timer = window.setTimeout(focus, 0);
    raf = requestAnimationFrame(focus);
    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(raf);
    };
  }, [autoFocus, focusNonce, apps.length]);

  // One-shot pinned migration (rev 2): pins recorded under retired static card ids move to
  // the widget card id when a widget card covers the same extension + normalized label, so
  // a pre-rev-2 pin keeps working. Idempotent: migrated ids no longer match action:/panel:.
  useEffect(() => {
    if (widgetApps.length === 0) return;
    const cur = readPinned();
    let changed = false;
    const byComposite = new Map(widgetApps.map((w) => [w.id.slice("widget:".length), w.id]));
    const byLabel = new Map(widgetApps.map((w) => [`${w.extId}\n${normLabelKey(w.label)}`, w.id]));
    const next = cur.map((id) => {
      const colon = id.indexOf(":");
      if (colon <= 0) return id;
      const kindPrefix = id.slice(0, colon);
      if (kindPrefix !== "action" && kindPrefix !== "panel" && kindPrefix !== "manage") return id;
      const rest = id.slice(colon + 1);
      if (byComposite.has(rest)) { changed = true; return byComposite.get(rest)!; }
      const extColon = rest.indexOf(":");
      const extId = extColon > 0 ? rest.slice(0, extColon) : "";
      if (!extId) return id;
      const byLabelId = byLabel.get(`${extId}\n${normLabelKey(rest.slice(extColon + 1))}`);
      if (byLabelId) { changed = true; return byLabelId; }
      return id;
    });
    if (changed) writePinned(next);
  }, [widgetApps]);
  const { entries, toggles } = useMemo(() => splitByKind(apps), [apps]);
  const hiddenSet = useMemo(() => new Set(hidden), [hidden]);
  const visibleEntries = useMemo(() => entries.filter((a) => !hiddenSet.has(a.id)), [entries, hiddenSet]);
  const pinnedSet = useMemo(() => new Set(pinned), [pinned]);
  const pinnedApps = useMemo(() => pinned
    .map((id) => (isToggleId(id) ? undefined : visibleEntries.find((a) => a.id === id)))
    .filter((a): a is AppDescriptor => Boolean(a)), [pinned, visibleEntries]);
  // The "+" button's target: ANY aiti-extman card works (manage card, or the panel card
  // that materialization registers — after activation the same-label dedupe lets the
  // panel card win and the manage card disappears, which used to take the + button with
  // it, "click once and it's gone"). All extman cards open the extension manager.
  const extmanApp = useMemo(() =>
    apps.find((a) => a.extId === "aiti-extman") ?? null, [apps]);
  const infoApp = useMemo(() => (infoId ? apps.find((a) => a.id === infoId) ?? null : null), [apps, infoId]);
  const infoToggles = useMemo(() => (infoApp ? toggles.filter((a) => a.extId === infoApp.extId) : []), [infoApp, toggles]);
  const infoDependents = useMemo(() => (infoApp ? hardDependents(exts as any, infoApp.extId) : []), [infoApp, exts]);

  // 「更多」默认形态（v3.2 宽度自适应）：钉住区已占满的整行数（按容器内容宽推导列数，末行未占满不计）不足
  // MORE_COLLAPSE_PINNED_ROWS → 自动展开全部；占满 ≥ 阈值整行才默认收起。
  // 收起只发生在挂载首帧（layout effect，paint 前生效无跳动）与下次打开（重挂载重算）；
  // 打开态变窄不打断浏览，仅在变宽腾出空间（行数降到阈值下）时即时展开。
  const autoMoreRef = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    if (apps.length === 0 && !header) return; // 数据未到不判定（钉住可能指向未建出的应用）
    const auto = pinnedRowsNeeded(pinnedApps.length, contentWidth) < MORE_COLLAPSE_PINNED_ROWS;
    const prev = autoMoreRef.current;
    autoMoreRef.current = auto;
    if (prev === null || (auto && prev === false)) setMoreOpen(auto);
  }, [contentWidth, pinnedApps.length, apps.length, header]);

  const searching = query.trim().length > 0;
  const entryResults = useMemo(() => (searching ? visibleEntries.filter((a) => matchApp(a, query)) : []), [searching, visibleEntries, query]);
  const toggleGroups = useMemo(() => extensionToggleGroups(searching ? toggles.filter((a) => matchApp(a, query)) : toggles), [searching, toggles, query]);
  const firstSearchResultId = useMemo(() => {
    if (!searching) return null;
    if (view === "toggles") return toggleGroups[0]?.apps[0]?.id ?? null;
    return entryResults[0]?.id ?? null;
  }, [searching, view, toggleGroups, entryResults]);
  useEffect(() => {
    if (searching) setActiveId(firstSearchResultId);
    else setActiveId(null);
  }, [searching, firstSearchResultId, view, query]);
  useEffect(() => {
    if (!activeId) return;
    const root = rootRef.current;
    if (!root) return;
    let exists = false;
    const nodes = root.querySelectorAll<HTMLElement>("[data-app-card], [data-app-toggle-row]");
    for (const node of Array.from(nodes)) {
      if (node.closest("[data-app-info-sheet]")) continue;
      if (node.getAttribute("data-app-card") === activeId || node.getAttribute("data-app-toggle-row") === activeId) { exists = true; break; }
    }
    if (!exists) setActiveId(null);
  });
  useEffect(() => {
    if (!activeId) return;
    const active = rootRef.current?.querySelector<HTMLElement>('[data-app-active="1"]');
    active?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  // 分类分组（内部分类声明序在前、自定义按名排后；空分类不出现；常用区已显示的去重）
  const byCategory = useMemo(() => {
    const groups = new Map<string, AppDescriptor[]>();
    const pinnedVisible = new Set(pinnedApps.map((a) => a.id));
    for (const a of visibleEntries) {
      if (pinnedVisible.has(a.id) && !searching) continue;
      (groups.get(a.category) ?? groups.set(a.category, []).get(a.category)!).push(a);
    }
    return [...groups.entries()].sort((x, y) => categorySortKey(x[0]).localeCompare(categorySortKey(y[0])));
  }, [visibleEntries, pinnedApps, searching]);

  const mode = viewMode(visibleEntries.length);

  const onToggleFeature = (app: AppDescriptor) => {
    const featureId = app.id.slice(`toggle:${app.extId}:`.length);
    void setBooleanFeature(apiUrl, app.extId, featureId, app.on !== true);
  };
  const onRun = (app: AppDescriptor) => {
    if (app.kind === "toggle") { onToggleFeature(app); return; }
    app.run();
    // Executing cards (action/panel/manage/builtin) notify the host after run() (the ⋯ panel
    // form closes its panel; the sidebar filler form has no callback → zero impact). Toggle
    // cards, edit operations and search input never take this path (no accidental close; plan A2).
    // keepOpen cards (widget modal route) skip it too — the source extension's dialog stays
    // usable while the sheet remains open underneath.
    if (!app.keepOpen) onItemRun?.();
  };
  const findCardElement = (id: string): HTMLElement | null => {
    const root = rootRef.current;
    if (!root) return null;
    const nodes = root.querySelectorAll<HTMLElement>("[data-app-card]");
    for (const node of Array.from(nodes)) {
      if (node.getAttribute("data-app-card") === id) return node;
    }
    return null;
  };
  const runActiveItem = (): boolean => {
    if (!activeId) return false;
    const app = apps.find((a) => a.id === activeId);
    if (!app) return false;
    if (app.kind === "toggle") {
      rememberSearch(query);
      onToggleFeature(app);
      return true;
    }
    if (app.kind === "widget" && typeof app.render === "function") {
      const card = findCardElement(app.id);
      const inner = card?.querySelector<HTMLElement>("button, [role='button']");
      if (inner) {
        rememberSearch(query);
        inner.click();
        return true;
      }
    }
    rememberSearch(query);
    onRun(app);
    return true;
  };
  const applyHistoryStep = (input: HTMLInputElement | null, direction: "up" | "down"): boolean => {
    const step = stepSearchHistory(searchHistory, query, historyWalkRef.current, direction);
    if (!step) return false;
    historyWalkRef.current = step.walk.index < 0 ? null : step.walk;
    setQuery(step.value);
    requestAnimationFrame(() => {
      if (!input) return;
      try { input.selectionStart = input.selectionEnd = input.value.length; } catch { /* ignore */ }
    });
    return true;
  };
  const handleSearchKeyDown = (e: any) => {
    const native = e.nativeEvent ?? e;
    if (native?.isComposing || native?.keyCode === 229 || e.keyCode === 229) return;
    const key = e.key as string;
    if (e.ctrlKey || e.metaKey) return;
    if ((key === "ArrowUp" || key === "ArrowDown") && e.altKey) {
      e.preventDefault();
      if (!historyOpen) setHistoryOpen(true);
      applyHistoryStep(e.currentTarget as HTMLInputElement, key === "ArrowUp" ? "up" : "down");
      return;
    }
    if (e.altKey) return;
    if ((key === "ArrowUp" || key === "ArrowDown") && historyOpen) {
      if (applyHistoryStep(e.currentTarget as HTMLInputElement, key === "ArrowUp" ? "up" : "down")) e.preventDefault();
      return;
    }
    if (isAppCenterNavKey(key)) {
      if (key === "ArrowLeft" || key === "ArrowRight") {
        const input = e.currentTarget as HTMLInputElement;
        const length = input.value.length;
        const start = input.selectionStart ?? length;
        const end = input.selectionEnd ?? length;
        if (length > 0) {
          if (start !== end) return; // collapse the selection natively first
          if (key === "ArrowLeft" && start > 0) return;
          if (key === "ArrowRight" && end < length) return;
        }
      }
      const items = collectNavItems();
      if (items.length === 0) return;
      e.preventDefault();
      setActiveId(nextActiveId(items, activeId, key, visiblePageSize()));
      return;
    }
    if (key === "Enter") {
      e.preventDefault();
      if (!runActiveItem() && query.trim()) rememberSearch(query);
      return;
    }
  };
  const handleRootKeyDown = (e: any) => {
    const target = e.target as HTMLElement | null;
    const native = e.nativeEvent ?? e;
    if (target && inputRef.current && target === inputRef.current) return;
    if (isEditableTarget(target)) return;
    if (native?.isComposing || native?.keyCode === 229 || e.keyCode === 229 || e.key === "Process") {
      if (!infoId) inputRef.current?.focus({ preventScroll: true });
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Escape" || e.key === "Tab") return;
    if (infoId) return;
    if (isAppCenterNavKey(e.key)) {
      e.preventDefault();
      const items = collectNavItems();
      if (items.length > 0) setActiveId(nextActiveId(items, activeId, e.key, visiblePageSize()));
      inputRef.current?.focus({ preventScroll: true });
      return;
    }
    if (e.key === "Enter") {
      if (isInteractiveTarget(target)) return;
      if (activeId) { e.preventDefault(); runActiveItem(); }
      return;
    }
    if (isSearchRedirectKey({
      key: e.key, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey,
      isComposing: native?.isComposing, keyCode: native?.keyCode,
    })) {
      e.preventDefault();
      const char = e.key as string;
      setHistoryOpen(false);
      historyWalkRef.current = null;
      setQuery((prev) => prev + char);
      requestAnimationFrame(() => { inputRef.current?.focus({ preventScroll: true }); });
      return;
    }
  };
  const handleRootClick = (e: any) => {
    if (infoId) return;
    if (isInteractiveTarget(e.target)) return;
    inputRef.current?.focus({ preventScroll: true });
  };
  const closeInfo = () => {
    setInfoId(null);
    setDisable({ confirm: false, busy: false, error: null });
    requestAnimationFrame(() => {
      const active = document.activeElement as HTMLElement | null;
      const root = rootRef.current;
      if (active && active !== document.body && root && !root.contains(active)) return;
      if (document.querySelector("dialog[open], [aria-modal='true']")) return;
      inputRef.current?.focus({ preventScroll: true });
    });
  };
  const openInfo = (app: AppDescriptor) => {
    if (infoId === app.id) { closeInfo(); return; }
    setInfoId(app.id);
    setDisable({ confirm: false, busy: false, error: null });
    scrollRef.current?.scrollTo?.(0, 0);
  };
  const switchView = () => {
    setView((v) => (v === "apps" ? "toggles" : "apps"));
    setEdit(false); // 编辑模式仅作用于应用视图（§1.2）
    setQuery("");
    setActiveId(null);
    setHistoryOpen(false);
    historyWalkRef.current = null;
    closeInfo();
  };
  const openExtman = () => { if (extmanApp) { closeInfo(); extmanApp.run(); } };
  const askDisable = () => setDisable((d) => ({ confirm: !d.confirm, busy: false, error: d.error }));
  const confirmDisable = () => {
    if (!infoApp || disable.busy) return;
    const target = infoApp;
    setDisable({ confirm: true, busy: true, error: null });
    void disableExtension(apiUrl, target.extId).then((r) => {
      if (!r.ok) {
        setDisable({ confirm: true, busy: false, error: r.error ?? t("info.disableFailed", { ext: target.extId }) });
        return;
      }
      setRemovedExts((cur) => (cur.includes(target.extId) ? cur : [...cur, target.extId]));
      dropFeatureOverlay(target.extId);
      refreshManifest();
      closeInfo();
      setNotice(t("info.disabled", { ext: target.extName ?? target.extId }));
    });
  };

  // Edit-mode drag reorder for the pinned grid (long-press free): pointer down on a card
  // (not on its corner buttons / the live component) arms the gesture; moving >8px picks
  // a drop target via elementFromPoint (accent outline); pointer-up commits movePinnedTo.
  // The pinned container sets touch-action:none in edit mode so the touch drag isn't
  // hijacked by page scrolling (the rest of the sheet keeps scrolling normally).
  const pinnedDragRef = useRef<{ id: string; x: number; y: number; active: boolean; over: string | null } | null>(null);
  const pinnedDragClear = () => {
    const st = pinnedDragRef.current;
    if (st?.over) {
      const c = document.querySelector(`[data-app-card="${CSS.escape(st.over)}"]`) as HTMLElement | null;
      if (c) c.style.outline = "";
    }
    pinnedDragRef.current = null;
  };
  // Non-edit long-press on a pinned card enters edit mode (the standard mobile
  // rearrange pattern: press-and-hold to start reordering). The hold arms a 450ms
  // timer; any movement cancels it (that's scrolling) and so does an early release
  // (that was a tap). No touch-action games needed — the timer doesn't fight the
  // scroller; once edit mode is on, the drag handlers above take over.
  const longPressRef = useRef<{ x: number; y: number; timer: number | null } | null>(null);
  const longPressCancel = () => {
    const st = longPressRef.current;
    if (st?.timer) window.clearTimeout(st.timer);
    longPressRef.current = null;
  };
  // The ICON itself is the handle (standard mobile pattern): the pointerdown target may
  // be the live component button / builtin tile — only text inputs and the corner-op
  // cluster (☆ ? ✕ ▲▼) keep their own semantics. When the hold fires, the release's
  // click is swallowed once (so the icon's action doesn't also run) and the Android
  // long-press context menu is blocked.
  const suppressClickRef = useRef(false);
  const pinnedLongPressHandlers = !edit && pinnedApps.length > 0 ? {
    onPointerDown: (e: any) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, [data-card-ops]")) return;
      const card = t.closest("[data-app-card]") as HTMLElement | null;
      const id = card?.getAttribute("data-app-card") ?? null;
      if (!card || !id || !pinnedSet.has(id)) return;
      longPressCancel();
      longPressRef.current = { x: e.clientX, y: e.clientY, timer: window.setTimeout(() => {
        longPressRef.current = null;
        suppressClickRef.current = true;
        setEdit(true);
      }, 450) };
    },
    onPointerMove: (e: any) => {
      const st = longPressRef.current;
      if (!st?.timer) return;
      if (Math.abs(e.clientX - st.x) > 10 || Math.abs(e.clientY - st.y) > 10) longPressCancel();
    },
    onPointerUp: longPressCancel,
    onPointerCancel: longPressCancel,
    onClickCapture: (e: any) => {
      if (!suppressClickRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      suppressClickRef.current = false;
    },
    onContextMenu: (e: any) => {
      if (longPressRef.current?.timer) e.preventDefault();
    },
  } : undefined;
  const pinnedDragHandlers = edit && pinnedApps.length > 1 ? {
    onPointerDown: (e: any) => {
      const t = e.target as HTMLElement;
      // Corner ops (☆/?/✕/▲▼) and text inputs keep their own semantics; EVERYTHING else
      // on the card is a drag handle — including the widget's live component button and
      // builtin tiles (rev 3: users drag the icon, not the label). A drag (<8px counts
      // as a tap) that never moves simply doesn't commit.
      if (t.closest("input, textarea, [data-card-ops]")) return;
      const card = t.closest("[data-app-card]") as HTMLElement | null;
      const id = card?.getAttribute("data-app-card") ?? null;
      if (!card || !id) return;
      try { (e.target as Element).setPointerCapture?.(e.pointerId); } catch { /* older hosts */ }
      pinnedDragRef.current = { id, x: e.clientX, y: e.clientY, active: false, over: null };
    },
    onPointerMove: (e: any) => {
      const st = pinnedDragRef.current;
      if (!st || !st.id) return;
      if (!st.active) {
        if (Math.abs(e.clientX - st.x) > 8 || Math.abs(e.clientY - st.y) > 8) st.active = true;
        else return;
      }
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      const card = el ? (el.closest("[data-app-card]") as HTMLElement | null) : null;
      const over = card?.getAttribute("data-app-card") ?? null;
      const effective = over && over !== st.id ? over : null;
      if (effective !== st.over) {
        if (st.over) {
          const prev = document.querySelector(`[data-app-card="${CSS.escape(st.over)}"]`) as HTMLElement | null;
          if (prev) prev.style.outline = "";
        }
        if (effective) {
          const next = document.querySelector(`[data-app-card="${CSS.escape(effective)}"]`) as HTMLElement | null;
          if (next) next.style.outline = "2px solid var(--accent, #2563eb)";
        }
        st.over = effective;
      }
    },
    onPointerUp: () => {
      const st = pinnedDragRef.current;
      if (st?.active && st.over) movePinnedTo(st.id, st.over);
      pinnedDragClear();
    },
    onPointerCancel: () => pinnedDragClear(),
  } : undefined;

  const renderCards = (list: AppDescriptor[], withMove: boolean) => (
    <div style={gridStyle}>
      {list.map((a) => (
        <AppCard key={a.id} app={a} edit={edit} pinned={pinnedSet.has(a.id)} infoActive={infoId === a.id} active={activeId === a.id}
          onRun={onRun} onInfo={openInfo} onMove={withMove ? (id, d) => { movePinned(id, d); } : undefined} />
      ))}
    </div>
  );
  const renderSection = (cat: string, list: AppDescriptor[]) => (
    <CategorySection key={cat} id={cat} apps={list} edit={edit} pinnedSet={pinnedSet} infoId={infoId ?? ""} activeId={activeId}
      onRun={onRun} onInfo={openInfo} onMove={(id, d) => { movePinned(id, d); }} />
  );

  // No collectable entries and no header: the host ⋯ panel passes emptyFallback (the panel never
  // shows an empty shell); the sidebar spacer stays blank (same behavior as not installed)
  if (apps.length === 0 && !header) return emptyFallback ?? null;

  return (
    <div ref={rootRef} data-aiti-app-center="1" onKeyDown={handleRootKeyDown} onClick={handleRootClick} style={{ flex: 1, minHeight: 0, position: "relative", display: "flex", flexDirection: "column" }}>
      {/* 单滚动体（v3.1）：快速上手（header 插槽，session-manager filler 传入）随内容滚出视口，
          搜索行 sticky 顶吸——负 margin 全幅 + bg-panel 不透明背景盖住滚过内容；
          InfoSheet top:48 与吸顶搜索行下沿对齐。
          Render header directly: a dismissed guide returns null, so no empty flex item (and no
          flex gap) is left above the sticky search row. */}
      <div ref={attachBody} data-app-center-body="1" style={{ flex: 1, minHeight: 0, overflowY: "auto", overflowX: "hidden", padding: "0 12px 12px", display: "flex", flexDirection: "column", gap: 12 }}>
        {header}
        {/* 搜索行：搜索框吸收挤压 + 三枚方形图标按钮（不额外占行） */}
        <div data-app-center-search="1" style={{ position: "sticky", top: 0, zIndex: 3, flexShrink: 0, display: "flex", alignItems: "center", gap: 5, margin: "0 -12px", padding: "10px 12px 8px", background: "var(--bg-panel, #1b1b1b)" }}>
          <div style={{ position: "relative", flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 6, background: "var(--bg-hover, #232323)", border: `1px solid ${searchFocused ? "var(--accent, #2563eb)" : "var(--border, #3a3a3a)"}`, borderRadius: 8, padding: "5px 9px" }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true" style={{ color: "var(--text-dim, #888)", flexShrink: 0 }}>
              <circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" />
            </svg>
            <input
              ref={inputRef}
              type="text"
              value={query}
              title={t("app.searchKeys")}
              onChange={(e: any) => { historyWalkRef.current = null; setHistoryOpen(false); setQuery(e.target.value); }}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => { setSearchFocused(false); setHistoryOpen(false); if (query.trim()) rememberSearch(query); }}
              onKeyDown={handleSearchKeyDown}
              placeholder={t(view === "apps" ? "app.search" : "app.searchToggles")}
              aria-label={t(view === "apps" ? "app.search" : "app.searchToggles")}
              aria-haspopup="listbox"
              aria-expanded={historyOpen}
              style={{ flex: 1, minWidth: 0, background: "none", border: "none", outline: "none", color: "var(--text, #ddd)", fontSize: 12, fontFamily: "inherit", paddingRight: query ? 22 : 18 }}
            />
            {query ? (
              <button
                type="button"
                title={t("app.searchClear")}
                aria-label={t("app.searchClear")}
                onClick={() => { setQuery(""); inputRef.current?.focus({ preventScroll: true }); }}
                style={{ flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, padding: 0, border: "none", borderRadius: "50%", background: "var(--bg-selected, #2e2e2e)", color: "var(--text-muted, #999)", fontSize: 10, lineHeight: 1, cursor: "pointer" }}
                onMouseOver={(e: any) => { e.currentTarget.style.color = "var(--text, #ddd)"; }}
                onMouseOut={(e: any) => { e.currentTarget.style.color = "var(--text-muted, #999)"; }}
              >✕</button>
            ) : null}
            <SearchHistoryClock
              open={historyOpen}
              onClick={() => setHistoryOpen((open) => !open)}
              labels={historyLabels}
              style={{ flexShrink: 0, width: 16, height: 16 }}
            />
            {historyOpen ? (
              <SearchHistoryList
                items={searchHistory}
                current={query}
                labels={historyLabels}
                onPick={(value) => { historyWalkRef.current = null; setHistoryOpen(false); setQuery(value); inputRef.current?.focus({ preventScroll: true }); }}
                onRemove={removeSearchHistory}
                onClear={() => { clearSearchHistory(); setHistoryOpen(false); }}
                dataAttr="data-search-history"
                style={{ position: "absolute", zIndex: 80, top: "calc(100% + 4px)", left: 0, right: 0 }}
              />
            ) : null}
          </div>
          {view === "apps" ? (
            <HeaderButton title={edit ? t("app.done") : t("app.edit")} active={edit} onClick={() => { setEdit((v) => !v); setActiveId(null); }}>
              <EditIcon />
            </HeaderButton>
          ) : null}
          {extmanApp ? (
            <HeaderButton title={t("view.extman")} onClick={openExtman}><PlusIcon /></HeaderButton>
          ) : null}
          <HeaderButton title={t(view === "apps" ? "view.toToggles" : "view.toApps")} onClick={switchView}>
            {view === "apps" ? <SlidersIcon /> : <GridIcon />}
          </HeaderButton>
        </div>

        {notice ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 8px", border: "1px solid var(--border, #3a3a3a)", borderRadius: 8, fontSize: 11, color: "var(--text-muted, #999)" }}>
            <span style={{ flex: 1, minWidth: 0 }}>{notice}</span>
            <button type="button" style={miniBtn()} title={t("info.close")} aria-label={t("info.close")} onClick={() => setNotice(null)}>✕</button>
          </div>
        ) : null}
        {view === "toggles" ? (
          toggleGroups.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--text-dim, #888)", textAlign: "center", padding: "12px 0" }}>{t("app.noResults")}</div>
          ) : (
            toggleGroups.map((g) => <ToggleGroupBlock key={g.extId} group={g} activeId={activeId} onToggle={onToggleFeature} />)
          )
        ) : searching ? (
          entryResults.length > 0 ? renderCards(entryResults, true) : (
            <div style={{ fontSize: 12, color: "var(--text-dim, #888)", textAlign: "center", padding: "12px 0" }}>{t("app.noResults")}</div>
          )
        ) : mode === "flat" ? (
          /* flat: everything tiled by category (widget cards are regular entries) */
          byCategory.map(([cat, list]) => renderSection(cat, list))
        ) : (
          /* two-segment：常用 + 更多 */
          <>
            {pinnedApps.length > 0 ? (
              <div
                {...((edit ? pinnedDragHandlers : pinnedLongPressHandlers) ?? {})}
                onContextMenu={(e: any) => e.preventDefault()}
                style={{ display: "flex", flexDirection: "column", gap: 8, userSelect: "none", WebkitUserSelect: "none", WebkitTouchCallout: "none", ...(edit && pinnedApps.length > 1 ? { touchAction: "none" as const } : {}) }}
              >
                <span style={sectionHead}>{t("app.pinned")}（{pinnedApps.length}）</span>
                {renderCards(pinnedApps, true)}
              </div>
            ) : (
              <div style={{ fontSize: 11, color: "var(--text-dim, #888)", padding: "2px 2px" }}>{t("app.pinHint")}</div>
            )}
            {/* 更多（钉住区占满 ≥ 2 行才默认收起——列数随宽度自适应；不足两行展开全部；编辑态强制展开——hover 快捷钉不打断展开） */}
            {moreOpen || edit ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div role="tablist" aria-label={t("app.more")} onKeyDown={(e: any) => {
                  const key = e.key as string;
                  if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
                  const tabs = Array.from((e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]'));
                  if (tabs.length === 0) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const currentIndex = tabs.indexOf(document.activeElement as HTMLElement);
                  const selectedIndex = tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true");
                  const base = currentIndex >= 0 ? currentIndex : Math.max(0, selectedIndex);
                  let nextIndex = base;
                  if (key === "ArrowLeft") nextIndex = (base - 1 + tabs.length) % tabs.length;
                  else if (key === "ArrowRight") nextIndex = (base + 1) % tabs.length;
                  else if (key === "Home") nextIndex = 0;
                  else nextIndex = tabs.length - 1;
                  const next = tabs[nextIndex];
                  next?.focus();
                  next?.click();
                }} style={{ display: "flex", flexWrap: "wrap", gap: "5px 6px", flexShrink: 0 }}>
                  {[["__all", t("app.all"), visibleEntries.length - pinnedApps.length] as const,
                    ...byCategory.map(([cat, list]) => [cat, categoryLabel(cat, t), list.length] as const)].map(([key, label, count]) => {
                    const active = selectedCat === key;
                    return (
                      <button key={key} type="button" role="tab" aria-selected={active} tabIndex={active ? 0 : -1} data-app-cat={key}
                        onClick={() => { setSelectedCat(key); setActiveId(null); }}
                        style={{
                          display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, border: "1px solid var(--border, #3a3a3a)",
                          borderRadius: 999, padding: "3px 10px", fontSize: 11, fontFamily: "inherit", cursor: "pointer",
                          background: active ? "var(--bg-selected, #2a2a2a)" : "none",
                          color: active ? "var(--accent, #2563eb)" : "var(--text-muted, #999)",
                        }}>
                        {label}
                        <span style={{ opacity: 0.65 }}>{count}</span>
                      </button>
                    );
                  })}
                </div>
                {(selectedCat === "__all" ? byCategory : byCategory.filter(([cat]) => cat === selectedCat)).map(([cat, list]) => renderSection(cat, list))}
              </div>
            ) : (
              <button type="button" onClick={() => { setMoreOpen(true); setSelectedCat("__all"); setActiveId(null); }}
                style={{
                  display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5, alignSelf: "center",
                  background: "none", border: "1px solid var(--border, #3a3a3a)", borderRadius: 8, padding: "5px 14px",
                  color: "var(--text-muted, #999)", cursor: "pointer", fontSize: 12, fontFamily: "inherit",
                }}>
                ⌄ {t("app.more")}（{visibleEntries.length - pinnedApps.length}）
              </button>
            )}
          </>
        )}

        {/* 编辑态：已隐藏项恢复区（应用视图专属） */}
        {edit && view === "apps" && hidden.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, borderTop: "1px solid var(--border, #3a3a3a)", paddingTop: 10 }}>
            <span style={sectionHead}>{t("app.hidden")}（{hidden.length}）</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {hidden.map((id) => {
                const app = entries.find((a) => a.id === id);
                return (
                  <button key={id} type="button" onClick={() => toggleHidden(id)}
                    title={t("app.restore")} aria-label={`${t("app.restore")} ${app?.label ?? id}`}
                    style={{ display: "inline-flex", alignItems: "center", gap: 5, background: "none", border: "1px dashed var(--border, #3a3a3a)", borderRadius: 7, padding: "3px 8px", color: "var(--text-dim, #888)", cursor: "pointer", fontSize: 11, fontFamily: "inherit" }}>
                    {app ? <IconGlyph icon={app.icon} extId={app.extId} label={app.label} size={12} /> : null}
                    {app?.label ?? id} ⟳
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>

      {infoApp ? (
        <InfoSheet
          app={infoApp}
          toggles={infoToggles}
          dependents={infoDependents}
          pinned={pinnedSet.has(infoApp.id)}
          canDisable={Boolean(extmanApp)}
          protectKey={DISABLE_PROTECT[infoApp.extId]}
          confirm={disable.confirm}
          busy={disable.busy}
          error={disable.error}
          onClose={closeInfo}
          onPin={(a) => { togglePinned(a.id); }}
          onHide={(a) => { hideApp(a.id); closeInfo(); }}
          onToggleFeature={onToggleFeature}
          onAskDisable={askDisable}
          onConfirmDisable={confirmDisable}
          onOpenExtman={openExtman}
        />
      ) : null}
    </div>
  );
}

/** 服务 API（aiti-app-center.api）：跨 bundle 组件工厂，session-manager 编排器作 DockStack filler 消费。
 *  opts.header (v3.1): optional top slot element (e.g. the quickstart card) — scrolls with the
 *  content while the search row sticks to the top.
 *  opts.emptyFallback / onItemRun (⋯→app-center plan 2026-12-03): host ⋯ panel form only —
 *  render emptyFallback when there is nothing to collect (the panel never shows an empty shell);
 *  call onItemRun after an executing card's run() (the panel closes).
 *  resolveBarItems: pinned id → toolbar barId (consumed by the host's pinned segment; sync pure
 *  resolution). */
export function createAppCenterApi(ctx: Record<string, any>) {
  // The toolbar/app catalog as pure structure (no extension manifests): the same
  // source for pinned-id → barId and barId → card-id resolution.
  const toolbarCatalog = (): AppDescriptor[] | null => {
    const getSlotItems = ctx.getSlotItems as ((s: string) => any[]) | undefined;
    if (typeof getSlotItems !== "function") return null;
    const pick = (slot: string) => (getSlotItems(slot) ?? []).map((it: any) => ({ ...it, slot }));
    return buildApps({
      exts: [],
      slotItems: [...pick("toolbar"), ...pick("commands"), ...pick("sidebarFooter"), ...pick("rightFileDock")],
      featureState: {},
      openPanel: () => {},
      locale: currentUiLocale(),
    });
  };
  return {
    renderAppCenter: (opts?: {
      header?: any; emptyFallback?: any; onItemRun?: () => void;
      autoFocus?: boolean; focusNonce?: number; onRequestClose?: () => void;
    }) => (
      <AppCenter ctx={ctx} header={opts?.header} emptyFallback={opts?.emptyFallback} onItemRun={opts?.onItemRun}
        autoFocus={opts?.autoFocus} focusNonce={opts?.focusNonce} onRequestClose={opts?.onRequestClose} />
    ),
    /** Pinned id → toolbar barId (builtin id / toolbar composite id "<extId>:<itemId>"); null =
     *  dangling or not bar-capable (pure panel/manage/commands cards). Sync resolution:
     *  getSlotItems read-through + buildApps(exts = []) as pure structure (feature gating is
     *  covered by the host's toolbarExtItems presence check); same-label cross-kind dedupe
     *  (panel card wins) is handled by the barId inheritance (plan A1); the builtin prefix is a
     *  plain string strip (no catalog needed). */
    resolveBarItems: (pinnedIds: string[]): Array<string | null> => {
      if (!Array.isArray(pinnedIds)) return [];
      const apps = toolbarCatalog();
      if (!apps) return pinnedIds.map(() => null);
      const byId = new Map(apps.map((a) => [a.id, a]));
      return pinnedIds.map((id) => {
        if (typeof id !== "string" || !id) return null;
        if (id.startsWith("builtin:")) return id.slice("builtin:".length);
        // Widget cards ARE toolbar entries: their composite id ("widget:<extId>:<itemId>")
        // is the id the host's top bar renders (renderTopbarItem), so a pinned widget card
        // pins that button — pinned widgets jump to the front of the bar and survive the
        // width cutoff that would otherwise clip them (observed: speek's Read aloud on a
        // narrow phone bar). sessionTopbar widgets live on the same top bar, same rule.
        if (id.startsWith("widget:")) return id.slice("widget:".length);
        return byId.get(id)?.barId ?? null;
      });
    },
    /** Reverse of resolveBarItems: the card id a host bar id comes from (null = unknown).
     *  Used by the host-toolbar right-click request handler, which only knows the bar id. */
    resolveCardId: (barId: string): string | null => {
      if (typeof barId !== "string" || !barId) return null;
      if (!barId.includes(":")) return `builtin:${barId}`;
      const apps = toolbarCatalog();
      if (!apps) return null;
      return apps.find((app) => app.barId === barId)?.id ?? null;
    },
  };
}
