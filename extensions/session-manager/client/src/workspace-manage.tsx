/**
 * session-manager · 管理工作区列表（CWD picker 下拉底部 workspacePickerActions 插槽）。
 *
 * 侧边栏项目下拉本身只读（列表由 getRecentProjects 从会话派生，无法直接删）。
 * 本组件接管该插槽：
 *  - 「⚙ 管理」按钮 → 管理弹窗
 *  - 每项操作：选择（切到该项目）/ 隐藏显示（localStorage 持久化，核心消费过滤）/
 *    「删除」→ 确认后二选一：把全部会话移动 cwd 到新位置（move-batch）或归档全部（archive/run）。
 *
 * 隐藏列表契约与核心 lib/workspace-hide.ts 一致（localStorage key + 变更事件），
 * 两端硬编码同字符串——核心 SessionSidebar 监听事件即时重过滤。
 */

import { useState, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { t, apiUrl } from "./host-shim";
import { store, useStore, displayCwd, moveBatchSession, archiveBatchSession, hideExtSession, beginOptimisticRemoval, ensureTags, refreshWorkspaces, togglePinProject, movePinnedProject, unpinProject } from "./store";
import { orderProjects, pinnedProjectKeys } from "./sidebar/pure";
import { ghostBtn, miniBtn, inputStyle, ensureReadability, SIc } from "./helpers";
import { MoveCwdPicker } from "./move-cwd-picker";
import { MenuActionRow } from "@aiti-ai/ext-shared/menu-row";
import { showToast } from "./toast";
import { useSearchHistory } from "@aiti-ai/ext-shared/use-search-history";
import { SEARCH_HISTORY_CATEGORIES } from "@aiti-ai/ext-shared/search-history-categories";
import { SearchHistoryField } from "@aiti-ai/ext-shared/search-history-ui";

/** 与核心 lib/workspace-hide.ts 共享的隐藏列表契约（两端硬编码同一字符串）。 */
const HIDDEN_KEY = "pi-web:hidden-workspaces";
const WS_CHANGED_EVENT = "pi-web:workspaces-changed";

function loadHidden(): Set<string> {
  try {
    const raw = window.localStorage.getItem(HIDDEN_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
  } catch { return new Set(); }
}

/** 写隐藏列表并通知核心（侧栏下拉即时重过滤；跨 tab 靠 storage 事件）。 */
function saveHidden(roots: readonly string[]): void {
  try {
    window.localStorage.setItem(HIDDEN_KEY, JSON.stringify([...new Set(roots)]));
  } catch { /* best effort */ }
  try { window.dispatchEvent(new Event(WS_CHANGED_EVENT)); } catch { /* non-DOM */ }
}

/** 该项目下的 live pi 会话（归档记录/外部 agent 会话不算——move/archive 只作用于 live）。 */
function sessionsInProject(root: string): any[] {
  // agent==="pi" = aiti-pi-agent rpc sessions — real pi session files, treated as native here.
  return (store.sessions as any[]).filter((s) => !s.archived && (!s.agent || s.agent === "pi") && (s.projectRoot ?? s.cwd) === root);
}

/** Live external-agent rows under a root (qoder/iflow/zcode/…; pi rows are sessionsInProject's). */
function extSessionsInProject(root: string): any[] {
  return (store.sessions as any[]).filter((s) => !s.archived && !!s.agent && s.agent !== "pi" && (s.projectRoot ?? s.cwd) === root);
}

const overlayStyle: Record<string, string | number> = {
  position: "fixed", inset: 0, zIndex: 293, background: "rgba(0,0,0,0.45)",
  display: "flex", alignItems: "center", justifyContent: "center",
};

export interface WorkspaceManageProps {
  projects: { key: string; root: string }[];
  allProjects: { key: string; root: string }[];
  selectedCwd: string | null;
  hiddenWorkspaces: ReadonlySet<string>;
  onSelect: (root: string) => void;
  onClose: () => void;
  /** Decoupled hosts: the entry button only signals; the dialog mounts at the picker
   *  level and outlives the dropdown (which may close on an outside press anytime). */
  onOpenManage?: () => void;
}

/** CWD picker 下拉底部的「⚙ 管理」入口。 */
export function WorkspaceManageEntry(props: WorkspaceManageProps) {
  const [open, setOpen] = useState(false);
  const s = useStore(); // 订阅会话列表（删除/移动/归档后计数即时刷新）
  void s;
  if (!open) {
    return (
      <MenuActionRow
        icon={(
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        )}
        label={t("sm.manageWorkspaces")}
        title={t("sm.manageWorkspacesTitle")}
        onClick={() => (props.onOpenManage ? props.onOpenManage() : setOpen(true))}
      />
    );
  }
  return <ManageDialog {...props} onCloseDialog={() => setOpen(false)} />;
}

/** 弹窗本体（薄壳拆分后由 entry 触发按钮经懒 chunk 挂载）。 */
export function ManageDialog(props: WorkspaceManageProps & { onCloseDialog: () => void }) {
  const [hidden, setHidden] = useState<Set<string>>(() => loadHidden());
  const [deleting, setDeleting] = useState<{ keys: string[]; roots: string[]; sessions: any[]; ext: any[] } | null>(null);
  const [moving, setMoving] = useState<{ target: string } | null>(null);
  const [extRemoving, setExtRemoving] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pinning, setPinning] = useState(false);
  const [query, setQuery] = useState("");
  const { history: wsSearchHistory, remember: rememberWsSearch, remove: removeWsSearch, clear: clearWsSearch } = useSearchHistory({
    apiUrl,
    storageKey: "session-manager:workspaces-search-history",
    category: SEARCH_HISTORY_CATEGORIES.sessionWorkspaces,
    active: true,
  });
  // Hidden rows drop out of the working view unless revealed (the Hide action's visible
  // effect); the toolbar chip brings them back for un-hiding.
  const [showHidden, setShowHidden] = useState(false);
  // Batch mode: selection is a set of project keys; kept across filter changes, acted on as a whole.
  const [sel, setSel] = useState<Set<string>>(new Set());
  const s = useStore(); // 钉住态在 tagData 里（服务端共享）：act/actPut 后 emit → 列表即时重排
  void s;

  // 钉住判断依赖 tagData（面板直开、侧栏未挂载时也要能显示 📌 态）
  useEffect(() => { void ensureTags(); }, []);

  // Freshen the workspaces aggregate on open: other windows/instances may have archived
  // or hidden rows meanwhile — the list must reflect the server's current aggregation,
  // not the last landed snapshot.
  useEffect(() => { void refreshWorkspaces(undefined, true); }, []);

  // 外部（核心或其他 tab）改了隐藏列表 → 同步
  useEffect(() => {
    const onChg = () => setHidden(loadHidden());
    window.addEventListener(WS_CHANGED_EVENT, onChg);
    window.addEventListener("storage", onChg);
    return () => {
      window.removeEventListener(WS_CHANGED_EVENT, onChg);
      window.removeEventListener("storage", onChg);
    };
  }, []);

  // 钉住段在前（与侧栏下拉同序）；↑↓ 边界按「呈现出来的钉段」算，幽灵键自动排除
  const pinnedKeys = pinnedProjectKeys(store.tagData);
  const listed = orderProjects(props.allProjects, pinnedKeys);
  const listedPinned = listed.filter((p) => pinnedKeys.includes(p.key));

  // Filter row by path substring (raw root or ~-shortened display form, case-insensitive).
  const q = query.trim().toLowerCase();
  const filtered = q
    ? listed.filter((p) => p.root.toLowerCase().includes(q) || displayCwd(p.root).toLowerCase().includes(q))
    : listed;
  // Working view: hidden rows stay out unless revealed; All/Invert act on this view.
  const visibleRows = showHidden ? filtered : filtered.filter((p) => !hidden.has(p.root));
  const hiddenCount = props.allProjects.filter((p) => hidden.has(p.root)).length;
  // Selected rows resolved against the full list (not just the filtered view).
  const selProjects = props.allProjects.filter((p) => sel.has(p.key));
  const selSessions = selProjects.flatMap((p) => sessionsInProject(p.root));
  const selExtSessions = selProjects.flatMap((p) => extSessionsInProject(p.root));

  const toggleSel = (key: string) => {
    setSel((prev) => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  };
  const selectAllFiltered = () => {
    setSel((prev) => { const n = new Set(prev); for (const p of visibleRows) n.add(p.key); return n; });
  };
  // Invert within the working view only; selections outside it are untouched.
  const invertSelFiltered = () => {
    setSel((prev) => {
      const n = new Set(prev);
      for (const p of visibleRows) { if (n.has(p.key)) n.delete(p.key); else n.add(p.key); }
      return n;
    });
  };
  const batchSetHidden = (hide: boolean) => {
    const next = new Set(hidden);
    for (const p of selProjects) { if (hide) next.add(p.root); else next.delete(p.root); }
    setHidden(next);
    saveHidden([...next]);
  };

  const withPinBusy = (fn: () => Promise<unknown>) => async () => {
    if (pinning) return;
    setPinning(true);
    try { await fn(); } finally { setPinning(false); }
  };

  const toggleHidden = (root: string) => {
    const next = new Set(hidden);
    if (next.has(root)) next.delete(root); else next.add(root);
    setHidden(next);
    saveHidden([...next]);
  };

  const confirmDelete = (root: string, key: string) => {
    setDeleting({ keys: [key], roots: [root], sessions: sessionsInProject(root), ext: extSessionsInProject(root) });
  };
  // Batch delete = the single-workspace flow (move all / archive all / remove external
  // rows) applied to every selected workspace at once.
  const confirmBatchDelete = () => {
    if (!selSessions.length && !selExtSessions.length) return;
    setDeleting({ keys: selProjects.map((p) => p.key), roots: selProjects.map((p) => p.root), sessions: selSessions, ext: selExtSessions });
  };

  // External-agent rows have no pi session files: move/archive do not apply. Removal from
  // every list is the server-side ext registry (view-layer, recoverable; the agents' own
  // data stays untouched).
  const doExtRemove = async () => {
    if (!deleting || busy) return;
    setBusy(true); setExtRemoving(true);
    // Optimistic removal (same as the sessions-panel ext-hide): rows vanish on click;
    // restore per failed id + notice.
    const rowOf = (id: string) => (store.sessions as any[]).find((r) => String(r.id) === String(id)) as Record<string, unknown> | undefined;
    const rollbacks = new Map<string, () => void>();
    for (const s of deleting.ext) {
      const row = rowOf(s.id);
      rollbacks.set(s.id, beginOptimisticRemoval(row ? [{ id: s.id, bucket: "live", row, to: "archived" }] : [{ id: s.id, bucket: "live" }]));
    }
    let removed = 0;
    let failed = 0;
    for (const s of deleting.ext) {
      const r = await hideExtSession(s.id, true);
      if (r.ok) removed++; else { failed++; rollbacks.get(s.id)?.(); rollbacks.delete(s.id); }
    }
    rollbacks.clear();
    setBusy(false); setExtRemoving(false);
    if (removed) setSel(new Set()); // rows drop out of the list once the refresh lands
    showToast(
      t("sm.manageExtRemoved", { removed }) + (failed ? ` ${t("sm.manageExtRemoveFailedNote", { count: failed })}` : ""),
      failed ? 6000 : 3000,
    );
    setDeleting(null);
  };

  const doMove = async () => {
    if (!deleting || !moving || busy) return;
    setBusy(true);
    const res = await moveBatchSession(deleting.sessions.map((x) => x.id), moving.target);
    setBusy(false);
    if (res.ok) {
      for (const key of deleting.keys) await unpinProject(key); // emptied projects drop their pins too
      setSel(new Set()); // moved projects drop out of the list once the refresh lands
    }
    showToast(
      res.ok
        ? t("sm.manageMoved", { moved: res.movedCount, skipped: res.skippedCount })
        : `${t("sm.manageMoveFailed") ?? "移动失败"}：${res.error ?? ""}`,
      res.ok ? 3000 : 6000,
    );
    setDeleting(null); setMoving(null);
  };

  const doArchive = async () => {
    if (!deleting || busy) return;
    const ids = deleting.sessions.map((x) => x.id);
    // Optimistic removal (2026-11-29): involved rows vanish from the panel/dock on click; on failure restore per-row + toast
    const rowOf = (id: string) => (store.sessions as any[]).find((r) => String(r.id) === String(id)) as Record<string, unknown> | undefined;
    const rollbacks = new Map<string, () => void>();
    for (const id of ids) {
      const row = rowOf(id);
      rollbacks.set(id, beginOptimisticRemoval(row ? [{ id, bucket: "live", row, to: "archived" }] : [{ id, bucket: "live" }]));
    }
    setBusy(true); setArchiving(true);
    const res = await archiveBatchSession(ids);
    if (!res.ok) {
      // all skipped / failed: restore everything + a notice (with all skipped, archiveSessions returns ok:false)
      for (const rb of rollbacks.values()) rb();
      rollbacks.clear();
    } else {
      // partially skipped: restore only the skipped rows (not archived); archived rows stay hidden until the refresh lands and prune clears them
      for (const sid of res.skippedIds) { rollbacks.get(sid)?.(); rollbacks.delete(sid); }
      rollbacks.clear();
      for (const key of deleting.keys) await unpinProject(key); // emptied projects drop their pins too
      setSel(new Set()); // emptied projects drop out of the list once the refresh lands
    }
    setBusy(false); setArchiving(false);
    showToast(
      res.ok
        ? t("sm.manageArchived", { archived: res.archived }) + (res.skipped ? ` ${t("sm.manageSkippedNote", { count: res.skipped })}` : "")
        : t("sm.manageArchiveFailed"),
      res.ok ? 3000 : 6000,
    );
    setDeleting(null);
  };

  const close = () => { if (!busy) props.onCloseDialog(); };

  // overlay 一律 portal 到 body：管理弹窗渲染在 CWD picker 下拉（AnimatedDropdown）
  // 内部，其 slide 动画的 transform 祖先会创建 containing block 困住 position:fixed
  // 子元素（下拉关闭后 transform 已移除，但动画期间~200ms 内仍被困）——portal 彻底
  // 脱离该祖先链，fixed 恒相对视口。aiti-float（data-ext-float）按面板自身 DOM 接管，
  // 不受 portal 影响；真模态框保留 data-ext-float-keepmask（点外关闭随之失效）。
  return createPortal(
    <div style={overlayStyle}>
      <div
        onClick={(e) => e.stopPropagation()}
        data-ext-float="1" data-ext-float-w={560} data-ext-float-h={560} data-ext-float-full="1"
        style={{
          width: "min(560px, 94vw)", maxHeight: "min(620px, 84vh)",
          display: "flex", flexDirection: "column",
          background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 14,
          overflow: "hidden", boxShadow: "0 18px 60px rgba(0,0,0,0.4)",
        }}
      >
        {/* 标题栏（首子元素 = aiti-float 拖拽把手） */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "14px 16px 8px" }}>
          <strong style={{ fontSize: 13, flex: 1 }}>{t("sm.manageWorkspaces")}</strong>
          <button onClick={close} disabled={busy} aria-label={t("sm.close") ?? "关闭"} title={t("sm.close") ?? "关闭"}
            style={{ background: "none", border: "none", color: "var(--text-muted)", cursor: busy ? "default" : "pointer", fontSize: 15, lineHeight: 1, padding: "2px 6px" }}>✕</button>
        </div>
        <div style={{ fontSize: 10, color: "var(--text-muted)", padding: "0 16px 8px", lineHeight: 1.5 }}>
          {t("sm.manageWorkspacesHint")}
        </div>

        {/* filter + batch-select toolbar (All / Invert act on the filtered rows) */}
        <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "0 16px 8px" }}>
          <SearchHistoryField
            value={query}
            onChange={setQuery}
            history={wsSearchHistory}
            onRemember={rememberWsSearch}
            onRemove={removeWsSearch}
            onClear={clearWsSearch}
            labels={{ title: t("sidebar.sessionSearchHistory"), empty: t("sidebar.sessionSearchHistoryEmpty"), clear: t("sidebar.sessionSearchHistoryClear"), remove: t("sidebar.sessionSearchHistoryRemove") }}
            placeholder={t("sm.manageSearch")}
            ariaLabel={t("sm.manageSearch")}
            wrapperStyle={{ flex: "1 1 auto", minWidth: 0 }}
            inputStyle={{ ...(inputStyle as React.CSSProperties), minWidth: 0, fontSize: 11, padding: "4px 26px 4px 9px" }}
            listMode="popup"
            dataAttr="data-sm-search-history"
          />
          <button type="button" onClick={selectAllFiltered} disabled={!visibleRows.length} style={miniBtn as React.CSSProperties} title={t("sm.manageSelAll")}>{t("sm.manageSelAll")}</button>
          <button type="button" onClick={invertSelFiltered} disabled={!visibleRows.length} style={miniBtn as React.CSSProperties} title={t("sm.manageSelInv")}>{t("sm.manageSelInv")}</button>
          <button type="button" onClick={() => setSel(new Set())} disabled={!sel.size} style={miniBtn as React.CSSProperties} title={t("sm.manageSelNone")}>{t("sm.manageSelNone")}</button>
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setShowHidden((v) => !v)}
              style={{ ...(miniBtn as React.CSSProperties), color: showHidden ? "var(--accent)" : "var(--text-dim)" }}
              title={showHidden ? t("sm.manageHideHidden") : t("sm.manageShowHidden", { count: hiddenCount })}
            >{showHidden ? t("sm.manageHideHidden") : t("sm.manageShowHidden", { count: hiddenCount })}</button>
          )}
        </div>

        {/* 项目列表 */}
        <div style={{ flex: 1, overflowY: "auto", padding: "4px 8px 8px" }}>
          {props.allProjects.length === 0 && (
            <div style={{ padding: "16px 10px", fontSize: 11, color: "var(--text-dim)", textAlign: "center" }}>
              {t("sm.manageNoWorkspaces")}
            </div>
          )}
          {props.allProjects.length > 0 && filtered.length === 0 && (
            <div style={{ padding: "16px 10px", fontSize: 11, color: "var(--text-dim)", textAlign: "center" }}>
              {t("sm.manageNoMatch")}
            </div>
          )}
          {props.allProjects.length > 0 && filtered.length > 0 && visibleRows.length === 0 && (
            <div style={{ padding: "16px 10px", fontSize: 11, color: "var(--text-dim)", textAlign: "center" }}>
              {t("sm.manageAllHidden")}
            </div>
          )}
          {visibleRows.map((p) => {
            const isHidden = hidden.has(p.root);
            const isSelected = p.root === props.selectedCwd;
            const sessionCount = sessionsInProject(p.root).length + extSessionsInProject(p.root).length;
            const isPinned = pinnedKeys.includes(p.key);
            const pinAt = listedPinned.findIndex((x) => x.key === p.key);
            return (
              <div
                key={p.key}
                style={{
                  display: "flex", alignItems: "center", gap: 8,
                  padding: "7px 8px", borderRadius: 8,
                  background: isSelected ? "rgba(37,99,235,0.08)" : "var(--bg-hover)",
                  border: isSelected ? "1px solid rgba(37,99,235,0.35)" : "1px solid transparent",
                  marginBottom: 4,
                }}
              >
                <input
                  type="checkbox"
                  checked={sel.has(p.key)}
                  onChange={() => toggleSel(p.key)}
                  aria-label={displayCwd(p.root)}
                  style={{ margin: 0, width: 13, height: 13, flexShrink: 0, cursor: "pointer", accentColor: "var(--accent, #2563eb)" }}
                />
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--text-dim)" }}>
                  <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                </svg>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11, fontFamily: "var(--font-mono)", color: isHidden ? "var(--text-dim)" : "var(--text)", textDecoration: isHidden ? "line-through" : "none" }}>
                  {displayCwd(p.root)}
                </span>
                <span style={{ fontSize: 10, color: "var(--text-dim)", flexShrink: 0 }}>{sessionCount} ↵</span>
                {isHidden && (
                  <span style={{ fontSize: 10, color: "var(--text-dim)", flexShrink: 0, background: "var(--bg)", padding: "1px 5px", borderRadius: 5 }}>{t("sm.manageHidden")}</span>
                )}
                <span style={{ display: "inline-flex", gap: 4, flexShrink: 0 }}>
                  <button type="button" disabled={pinning}
                    onClick={withPinBusy(() => togglePinProject(p.key))}
                    style={{ ...(miniBtn as React.CSSProperties), color: isPinned ? "var(--accent)" : "var(--text-dim)" }}
                    title={isPinned ? t("sm.unpinProject") : t("sm.pinProject")}><SIc name="pin" size={12} /></button>
                  {isPinned && (
                    <>
                      <button type="button" disabled={pinning || pinAt <= 0}
                        onClick={withPinBusy(() => movePinnedProject(p.key, -1))}
                        style={miniBtn as React.CSSProperties} title={t("sm.projectPinUp")}>↑</button>
                      <button type="button" disabled={pinning || pinAt >= listedPinned.length - 1}
                        onClick={withPinBusy(() => movePinnedProject(p.key, 1))}
                        style={miniBtn as React.CSSProperties} title={t("sm.projectPinDown")}>↓</button>
                    </>
                  )}
                  {!isSelected && (
                    <button type="button" onClick={() => { props.onSelect(p.root); props.onCloseDialog(); }}
                      style={miniBtn as React.CSSProperties} title={t("sm.manageSelect")}>{t("sm.manageSelect")}</button>
                  )}
                  <button type="button" onClick={() => toggleHidden(p.root)}
                    style={{ ...(miniBtn as React.CSSProperties), color: isHidden ? "var(--accent)" : "var(--text-dim)" }} title={t("sm.manageHide")}>
                    {isHidden ? (t("sm.manageShow") ?? "显示") : (t("sm.manageHide") ?? "隐藏")}
                  </button>
                  <button type="button" onClick={() => confirmDelete(p.root, p.key)}
                    style={{ ...(miniBtn as React.CSSProperties), color: "var(--danger, #f87171)" }} title={t("sm.manageDelete")}>
                    🗑
                  </button>
                </span>
              </div>
            );
          })}
        </div>

        {/* batch action bar (visible while selection is non-empty) */}
        {sel.size > 0 && (
          <div style={{ padding: "6px 16px", borderTop: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ fontSize: 11, color: "var(--text-muted)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {t("sm.manageSelCount", { count: sel.size })}
            </span>
            <button type="button" onClick={() => batchSetHidden(true)} style={miniBtn as React.CSSProperties} title={t("sm.manageHide")}>{t("sm.manageBatchHide", { count: sel.size })}</button>
            <button type="button" onClick={() => batchSetHidden(false)} style={miniBtn as React.CSSProperties} title={t("sm.manageShow")}>{t("sm.manageBatchShow", { count: sel.size })}</button>
            <button
              type="button"
              onClick={confirmBatchDelete}
              disabled={busy || (!selSessions.length && !selExtSessions.length)}
              style={{ ...(miniBtn as React.CSSProperties), color: "var(--danger, #f87171)" }}
              title={t("sm.manageDelete")}
            >{t("sm.manageBatchDelete", { count: selProjects.length })}</button>
          </div>
        )}

        <div style={{ padding: "8px 16px 12px", borderTop: "1px solid var(--border)", display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button onClick={close} disabled={busy} style={ghostBtn as React.CSSProperties}>{t("sm.close") ?? "关闭"}</button>
        </div>
      </div>

      {/* 删除确认：归档全部 或 移动全部到新位置 */}
      {deleting && createPortal(
        <div style={overlayStyle}>
          <div
            onClick={(e) => e.stopPropagation()}
            data-ext-float="1" data-ext-float-w={460} data-ext-float-h={280} data-ext-float-keepmask="1"
            style={{
              width: "min(460px, 92vw)", display: "flex", flexDirection: "column",
              background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 14,
              overflow: "hidden", boxShadow: "0 18px 60px rgba(0,0,0,0.4)", padding: 16,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
              🗑 {deleting.roots.length === 1 ? t("sm.manageDeleteTitle") : t("sm.manageBatchDeleteTitle", { count: deleting.roots.length })}
            </div>
            <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 12, lineHeight: 1.6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {deleting.roots.length === 1
                ? `${displayCwd(deleting.roots[0])} · ${deleting.sessions.length > 0
                  ? t("sm.manageDeleteCount", { count: deleting.sessions.length })
                  : t("sm.manageExtCount", { count: deleting.ext.length })}`
                : t("sm.manageBatchScope", { workspaces: deleting.roots.length, count: deleting.sessions.length + deleting.ext.length })}
            </div>
            {deleting.ext.length > 0 && (
              <button
                type="button"
                onClick={() => void doExtRemove()}
                disabled={busy}
                style={{ ...(ghostBtn as React.CSSProperties), textAlign: "left", color: "var(--text)", lineHeight: 1.5, marginBottom: 8 }}
              >
                {extRemoving ? "…" : "📋"}{t("sm.manageRemoveExt")}
                <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 2 }}>{t("sm.manageRemoveExtHint")}</div>
              </button>
            )}
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <button
                type="button"
                onClick={() => setMoving({ target: "" })}
                disabled={busy || deleting.sessions.length === 0}
                style={{ ...(ghostBtn as React.CSSProperties), textAlign: "left", color: "var(--text)", lineHeight: 1.5 }}
              >
                📁 {t("sm.manageMoveAll")}
                <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 2 }}>{t("sm.manageMoveAllHint")}</div>
              </button>
              <button
                type="button"
                onClick={() => void doArchive()}
                disabled={busy || deleting.sessions.length === 0}
                style={{ ...(ghostBtn as React.CSSProperties), textAlign: "left", color: "var(--text)", lineHeight: 1.5 }}
              >
                {archiving ? "…" : "🗜 "}{t("sm.manageArchiveAll")}
                <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 2 }}>{t("sm.manageArchiveAllHint")}</div>
              </button>
            </div>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
              <button onClick={() => { if (!busy) { setDeleting(null); setMoving(null); } }} disabled={busy} style={ghostBtn as React.CSSProperties}>{t("sm.close") ?? "关闭"}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* 移动目标输入 */}
      {moving && createPortal(
        <div style={overlayStyle}>
          <div
            onClick={(e) => e.stopPropagation()}
            data-ext-float="1" data-ext-float-w={460} data-ext-float-h={300} data-ext-float-keepmask="1"
            style={{
              width: "min(460px, 92vw)", display: "flex", flexDirection: "column",
              background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 14,
              overflow: "hidden", boxShadow: "0 18px 60px rgba(0,0,0,0.4)", padding: 16,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
              📁 {t("sm.moveTitle") ?? "移动会话"}
            </div>
            <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 10 }}>
              {deleting && (deleting.roots.length === 1
                ? `${displayCwd(deleting.roots[0])} · ${deleting.sessions.length > 0
                  ? t("sm.manageDeleteCount", { count: deleting.sessions.length })
                  : t("sm.manageExtCount", { count: deleting.ext.length })}`
                : t("sm.manageBatchScope", { workspaces: deleting.roots.length, count: deleting.sessions.length + deleting.ext.length }))}
            </div>
            <label style={{ fontSize: 10, color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: 4 }}>
              {t("sm.moveTarget") ?? "目标目录（cwd）"}
            </label>
            <MoveCwdPicker
              value={moving.target}
              onChange={(root) => setMoving({ target: root })}
            />
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12 }}>
              <button onClick={() => setMoving(null)} disabled={busy} style={ghostBtn as React.CSSProperties}>{t("sm.close") ?? "关闭"}</button>
              <button
                onClick={() => void doMove()}
                disabled={busy || !moving.target.trim()}
                style={{ ...(ghostBtn as React.CSSProperties), color: ensureReadability("var(--ok, #22c55e)"), borderColor: "#22c55e66" } as React.CSSProperties}
              >{busy ? "…" : `${t("sm.moveConfirm") ?? "移动"}`}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>,
    document.body,
  );
}

export const WorkspaceManageEntryMemo = WorkspaceManageEntry;
