/**
 * session-manager · client 入口（JSX + TypeScript + vite 构建）。
 *
 * Slots:
 *  - sidebar:    entry button + running-count badge → opens the panel
 *  - toolbar:    same entry (top bar) + kanban + search（feature 门控，默认关）
 *  - dialogs:    SessionsPanel (flat all-sessions list) + TagManager (tree) + ArchivedViewer
 *  - sessionTopbar: current session tag chips + favorite + add-tag
 *  - sessionRowActions: per-session favorite star + tag edit + archive
 *
 * Data: sessions/running from core /api/sessions + /api/agent/running; tag
 * data from the extension's own /api/extensions/session-manager/ endpoints.
 * Mutations go through server-side actions (optimistic version lock; 409 →
 * re-fetch + retry once).
 */

// Keyframes for the panel open fade (T-2): injected once per document.
// A compositor-only opacity animation — opening the dialog never forces a
// synchronous layout of the (potentially large) session list tree.
(function ensurePanelKeyframes() {
  try {
    if (document.getElementById("sm-panel-fade-style")) return;
    const style = document.createElement("style");
    style.id = "sm-panel-fade-style";
    style.textContent = [
      "@keyframes sm-panel-fade { from { opacity: 0 } to { opacity: 1 } }",
      // Attention pulse (running-sessions trigger dot / pending rows).
      "@keyframes sm-breathe { 0%, 100% { opacity: 1 } 50% { opacity: 0.35 } }",
      "@media (prefers-reduced-motion: reduce) { .sm-breathe { animation: none !important } }",
      // Keyboard focus on a session row (dock tree and All Sessions rows alike).
      "[data-sm-session-row]:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: 6px; }",
      // Motion phase: the extension's surfaces carry data-sm-motion; reduced
      // motion drops their transitions and animations (the same rule the host
      // applies to its own views).
      "@media (prefers-reduced-motion: reduce) { [data-sm-motion], [data-sm-motion] * { animation: none !important; transition: none !important; } }",
    ].join("\n");
    (document.head || document.documentElement).appendChild(style);
  } catch { /* noop */ }
})();

// 查看器弹窗（ExtViewer 外部会话 / ArchivedViewer 归档）滚动条加宽：全局 4px 滚动条
// 在消息区几乎点不到，弹窗作用域内放宽到 12px 命中区（透明边框内缩视觉 ~6px）。
// 注意不要设 scrollbar-width——Chrome 121+ 设了会忽略 ::-webkit-scrollbar 定制。
(function ensureViewerScrollbarStyle() {
  try {
    if (document.getElementById("sm-viewer-scrollbar-style")) return;
    const style = document.createElement("style");
    style.id = "sm-viewer-scrollbar-style";
    style.textContent = [
      ".sm-viewer-float ::-webkit-scrollbar, .sm-viewer-float::-webkit-scrollbar { width: 12px; height: 12px; }",
      ".sm-viewer-float ::-webkit-scrollbar-track, .sm-viewer-float::-webkit-scrollbar-track { background: transparent; }",
      ".sm-viewer-float ::-webkit-scrollbar-thumb, .sm-viewer-float::-webkit-scrollbar-thumb { background: var(--text-dim); border-radius: 7px; border: 3px solid transparent; background-clip: padding-box; }",
      ".sm-viewer-float ::-webkit-scrollbar-thumb:hover, .sm-viewer-float::-webkit-scrollbar-thumb:hover { background-color: var(--text-muted); border-width: 2px; }",
      ".sm-viewer-float ::-webkit-scrollbar-corner, .sm-viewer-float::-webkit-scrollbar-corner { background: transparent; }",
    ].join("\n");
    (document.head || document.documentElement).appendChild(style);
  } catch { /* noop */ }
})();

import { __setCtx, t, apiUrl, useState, useEffect, useRef, getExtService, ensureMaterialized, onExtServiceChange } from "./host-shim";
import { buildAtText, openNewSession } from "@aiti-ai/ext-shared/new-session-cwd";
import { initDockCollapseSync } from "@aiti-ai/ext-shared/ext-float-dock";
import {
  refreshSessions, refreshWorkspaces, refreshProjectSessions, getProjectSessionsTarget,
  onTagsChangedFrame, onSessionCreatedFrame, onSessionActivityFrame, onRunActivityFrame, onHandleActivityFrame, onOmpRebindFrame, subscribeRunningFrames, panelOpen, kanbanOpen,
  managerOpen, SM_PANEL_KEY, ARCHIVED_VIEWER_KEY, EXT_VIEWER_KEY, useFlag, openViewer, openExtViewer,
  tagsAssignOpen,
} from "./store";
// Cross-extension reuse (inlined at build time): aiti-folder's workspace switcher and folder
// browser pull in aiti-folder's own host-shim copy — register() hands that copy the same ctx,
// so their apiUrl/i18n delegate to the host (see setAitiFolderCtx below).
import { __setCtx as setAitiFolderCtx } from "../../../aiti-folder/client/src/host-shim";
// Thin-shell split (2026-09-14, pi-web-eager-ext-split-plan.md §5.1): heavy UI
// (sessions-panel/tag-manager/kanban/menus trio/workspace-manage/aiti-folder directory picker)
// goes into lazy chunks; this file keeps only the eager shell (store/sidebar rows/topbar tags)
// + lazy slot wrappers (lazyExtView/LazyMount: import only while active, safe for the
// always-mounted dialogs/pages slots).
import { TopbarTags, RowActions } from "./topbar";
import { TagsAssignDialogHost } from "./tags-assign";
import { ConfirmDialogHost } from "./confirm-dialog";
import { RelatedDocsHost } from "./related-docs";
import { SessionExportHost } from "./export-dialog";
import { showToast } from "./toast";
import { TagPopoverHost, SidebarRowTags } from "./tag-ui";
import { SidebarEntry, ToolbarSearch } from "./entries";
import { SidebarDock } from "./sidebar-dock";
import { SidebarContentDock } from "./sidebar-content";
import { openProjectSettings } from "./project-settings";
import { NewSessionPicker, newSessionPrepare } from "./new-session-picker";
import { NewSessionWorkspacePicker, type NewSessionWorkspacePickerProps } from "./new-session-workspace-picker";
import { TopbarNewSession } from "./topbar-new-session";
import { TopbarRunningSessions } from "./topbar-running-sessions";
import { useGate, usePresent, seedDockDefault } from "@aiti-ai/ext-shared/ext-float-dock-lite";
import { lazyExtView, createLazyModule } from "@aiti-ai/ext-shared/ext-lazy";
import { MenuActionRow } from "@aiti-ai/ext-shared/menu-row";
import type { WorkspaceManageProps } from "./workspace-manage";
import { ComposerArchiveButton } from "./composer-archive";
import { PendingRowMeta } from "./pending-row-meta";
import { ensurePendingWatch } from "./pending-archive-state";

// ---- 懒 chunk 引用（面板/看板/标签树/菜单三件套/工作区管理）----
const panelRef = createLazyModule(() => import("./sessions-panel"));
const tagManagerRef = createLazyModule(() => import("./tag-manager"));
const kanbanRef = createLazyModule(() => import("./kanban"));
const rowMenuRef = createLazyModule(() => import("./row-menu"));
const archiveMenuRef = createLazyModule(() => import("./archive-menu"));
const moveDialogRef = createLazyModule(() => import("./move-dialog"));
const workspaceManageRef = createLazyModule(() => import("./workspace-manage"));
const workspaceUploadRef = createLazyModule(() => import("./workspace-upload"));

// dock 双 face：同一内容组件两处注册，各自经 useGate 门控——状态机保证至多一个 face 渲染。
// 浮窗 face = SessionsPanel（全功能管理面板）；停靠 face = PanelDockFace（DockBody 包
// embedded 面板，组件在 sessions-panel 懒 chunk 内）。薄壳拆分后：gate 在本文件（lite 层），
// import 在门控开启后才发生（dialogs/rightFileDock 常挂插槽，绝不能挂 mount）。
// ⚠️ 全部 face 透传插槽 props（2026-09-17）：此前 lazyExtView 未传 props → SessionsPanel/
//    KanbanPage 等读 props.onSelectSession（dialogs/pages extra，宿主 AppShell 下发）恒
//    undefined → 浮窗/看板点 pi 会话行静默不打开。dialogs extra 有真实消费（newSessionCwd
//    → aiti-plan-first、currentSession → extman/git-trace），不可省略转发。
function PanelFloatFace(props: any) {
  const show = useGate(SM_PANEL_KEY, "float");
  return lazyExtView({ active: show, load: panelRef, pick: "SessionsPanel", props });
}
function PanelDockFaceLazy(props: any) {
  const show = useGate(SM_PANEL_KEY, { dock: "right-panel" });
  return lazyExtView({ active: show, load: panelRef, pick: "PanelDockFace", props });
}
function ArchivedViewerLazy(props: any) {
  const st = usePresent(ARCHIVED_VIEWER_KEY);
  return lazyExtView({ active: st === "floating", load: panelRef, pick: "ArchivedViewer", props });
}
function ArchivedViewerDockFaceLazy(props: any) {
  const st = usePresent(ARCHIVED_VIEWER_KEY);
  return lazyExtView({ active: st === "docked:right-panel", load: panelRef, pick: "ArchivedViewerDockFace", props });
}
function ExtViewerLazy(props: any) {
  const st = usePresent(EXT_VIEWER_KEY);
  return lazyExtView({ active: st === "floating", load: panelRef, pick: "ExtViewer", props });
}
function ExtViewerDockFaceLazy(props: any) {
  const st = usePresent(EXT_VIEWER_KEY);
  return lazyExtView({ active: st === "docked:right-panel", load: panelRef, pick: "ExtViewerDockFace", props });
}
function TagManagerLazy(props: any) {
  const open = useFlag(managerOpen);
  return lazyExtView({ active: open, load: tagManagerRef, pick: "TagManager", props });
}
function KanbanPageLazy(props: any) {
  const open = useFlag(kanbanOpen);
  return lazyExtView({ active: open, load: kanbanRef, pick: "KanbanPage", props });
}

// ---- 懒 chunk 宿主（菜单三件套）：打开动作（行 ⋮ / 📦 / 移动到…）负责 load，
// 本宿主只订阅「模块已就绪」再挂实现——mount 不 import（§3.3 常挂插槽红线）。
// ⚠ 2026-09-14 薄壳拆分回归修复：打开动作走的是独立 import（session-row menuChunk /
// topbar archiveChunk / sessions-panel 静态依赖），与 createLazyModule 的 ref 就绪互不
// 通知——模块加载了但本宿主一直渲染 null → 菜单（RowMenuHost/ArchiveMenuHost/MoveDialogHost）
// 永不挂载 → 点击 ⋮/📦/移动到… 无反应。这里挂载时主动 load() 兜底（幂等；三个 chunk
// 共约 35KB，常驻成本可忽略）保证宿主就绪、订阅模块态。 ----
function RowMenuHostLazy() {
  const mod = rowMenuRef.useModule();
  useEffect(() => { void rowMenuRef.load(); }, []);
  const Impl = mod?.RowMenuHost as React.ComponentType | undefined;
  return Impl ? <Impl /> : null;
}
function ArchiveMenuHostLazy() {
  const mod = archiveMenuRef.useModule();
  useEffect(() => { void archiveMenuRef.load(); }, []);
  const Impl = mod?.ArchiveMenuHost as React.ComponentType | undefined;
  return Impl ? <Impl /> : null;
}
function MoveDialogHostLazy() {
  const mod = moveDialogRef.useModule();
  useEffect(() => { void moveDialogRef.load(); }, []);
  const Impl = mod?.MoveDialogHost as React.ComponentType | undefined;
  return Impl ? <Impl /> : null;
}

// 工作区上传（方案 docs/session-manager-workspace-upload-plan.md）：同管理入口的懒 chunk 范式
// —— hooks 无条件调用（Rules of Hooks），active 门控收起态不 import，只渲染轻量触发按钮。

// 上传能力服务化（v2 Workspace Hub 复用）：跨扩展 open 通道。模块级 pending 回调 +
// window 事件（`sm:open-upload-dialog`）通知常驻宿主组件 UploadDialogServiceHost
// （dialogs 插槽注册）拉起既有 UploadDialog；成功/关闭回调解耦，上传零重实现。
let uploadSvcPending: { onSelect: (root: string) => void; onClose: () => void } | null = null;
export function openWorkspaceUploadDialog(cb: { onSelect: (root: string) => void; onClose: () => void }): void {
  uploadSvcPending = cb;
  try { window.dispatchEvent(new CustomEvent("sm:open-upload-dialog")); } catch { /* ignore */ }
}
function consumeUploadSvcPending(): { onSelect: (root: string) => void; onClose: () => void } | null {
  const cb = uploadSvcPending;
  uploadSvcPending = null;
  return cb;
}

/** dialogs 插槽常驻组件：上传服务宿主（空闲返回 null；`sm:open-upload-dialog` 事件
 *  拉起既有 UploadDialog lazy chunk——第三方 open() 的唯一渲染面）。 */
function UploadDialogServiceHost() {
  const [open, setOpen] = useState(false);
  /** Callback supplied by the cross-extension `uploadWorkspace.open()` service.
   *  It must receive the extracted root; only the legacy direct-use path falls
   *  back to switching the new-session cwd. */
  const pendingRef = useRef<{ onSelect: (root: string) => void; onClose: () => void } | null>(null);
  const finish = (root?: string) => {
    const cb = pendingRef.current;
    pendingRef.current = null;
    setOpen(false);
    if (root === undefined) { cb?.onClose(); return; }
    try {
      if (cb) cb.onSelect(root);
      else {
        const svc = getExtService<{ setCwd?: (path: string) => void }>("pi-web.newSession");
        if (svc?.setCwd) svc.setCwd(root);
        else showToast(t("sm.uploadSwitchHint"));
      }
      cb?.onClose();
    } catch { showToast(t("sm.uploadSwitchHint")); }
  };
  useEffect(() => {
    const onOpen = () => {
      const cb = consumeUploadSvcPending();
      if (!cb) return;
      pendingRef.current = cb;
      setOpen(true);
    };
    try { window.addEventListener("sm:open-upload-dialog", onOpen); } catch { /* ignore */ }
    return () => { try { window.removeEventListener("sm:open-upload-dialog", onOpen); } catch { /* ignore */ } };
  }, []);
  const dialog = lazyExtView({
    active: open,
    load: workspaceUploadRef,
    pick: "UploadDialog",
    props: {
      onCloseDialog: () => finish(),
      onSelect: (root: string) => finish(root),
    },
  });
  return open ? <>{dialog}</> : null;
}

function WorkspaceUploadEntryLazy(props: { onSelect: (root: string) => void; onClose: () => void }) {
  const [open, setOpen] = useState(false);
  const dialog = lazyExtView({ active: open, load: workspaceUploadRef, pick: "UploadDialog", props: { onSelect: props.onSelect, onCloseDialog: () => setOpen(false) } });
  if (!open) {
    return (
      <MenuActionRow
        icon={(
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" y1="3" x2="12" y2="15" />
          </svg>
        )}
        label={t("sm.uploadWorkspace")}
        title={t("sm.uploadWorkspaceTitle")}
        onClick={() => setOpen(true)}
      />
    );
  }
  return <>{dialog}</>;
}

// 新建会话条上传按钮（newSessionSelectors 插槽：渲染在 Workspace select 之后、Branch/Worktree 与
// Backend 之前——紧贴工作区下拉，方案 session-manager-workspace-upload-plan.md §12.1）。
// 样式对齐该行 Workspace/Backend select 盒子（bg-hover + border 圆角 + fontSize 12）。
// onSelect 走宿主 "pi-web.newSession" 服务 setCwd（把新会话 Workspace 切到解压目录）；服务缺席（旧宿主）降级 toast。
// v2 split button（2026-11-07）：主体=上传（点击开既有 UploadDialog），右侧 caret ▾ 下拉菜单——
// 「获取工作区…」直达 aiti-quickstart Workspace Hub（服务探测，aiti-quickstart 缺席则不渲染下拉，
// 按钮回退纯上传形态）。
const AcquireIcon = ({ size = 12 }: { size?: number }) => (
  // lucide folder-plus——与宿主「添加文件夹到侧栏」同款（系统图标语言：获取/添加一个工作区）
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--text-muted)" }} aria-hidden="true">
    <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
    <line x1="12" y1="10" x2="12" y2="16" />
    <line x1="9" y1="13" x2="15" y2="13" />
  </svg>
);

function NewSessionUploadButton(props: { cwd: string | null; isMobile: boolean }) {
  const [open, setOpen] = useState(false);
  // Quickstart is lazy now: ensure it on the welcome composer row and re-render when its
  // `open` service lands, so the split dropdown (Get a workspace…) appears without a remount.
  const [, forceAcquire] = useState(0);
  useEffect(() => {
    void ensureMaterialized("aiti-quickstart");
    const off = onExtServiceChange((key) => { if (key === "aiti-quickstart.open") forceAcquire((v) => v + 1); });
    return off;
  }, []);
  // split 下拉：aiti-quickstart.open 服务在位才提供「获取工作区…」；菜单开态 + 外点关
  const acquireSvc = getExtService<{ open?: unknown }>("aiti-quickstart.open") as { open?: unknown } | null;
  const hasAcquire = Boolean(acquireSvc && typeof acquireSvc.open === "function");
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    return () => document.removeEventListener("mousedown", close);
  }, [menuOpen]);
  const dialog = lazyExtView({
    active: open,
    load: workspaceUploadRef,
    pick: "UploadDialog",
    props: {
      onCloseDialog: () => setOpen(false),
      onSelect: (root: string) => {
        try {
          const svc = getExtService<{ setCwd?: (path: string) => void }>("pi-web.newSession");
          if (svc?.setCwd) svc.setCwd(root);
          else showToast(t("sm.uploadSwitchHint"));
        } catch { showToast(t("sm.uploadSwitchHint")); }
      },
    },
  });
  const mainBtnStyle: Record<string, string | number> = {
    display: "inline-flex", alignItems: "center", gap: 5,
    padding: "4px 8px",
    background: "var(--bg-hover)", border: "1px solid var(--border)",
    color: "var(--text)", font: "inherit", fontSize: 12,
    cursor: "pointer",
  };
  return (
    <>
      <div ref={menuRef} style={{ position: "relative", display: "inline-flex", flexShrink: 0 }}>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); setOpen(true); }}
          title={t("sm.uploadWorkspaceTitle")}
          aria-label={t("sm.uploadWorkspace")}
          style={{ ...mainBtnStyle, borderRadius: hasAcquire ? "8px 0 0 8px" : 8, borderRight: hasAcquire ? "none" : undefined }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--text-muted)" }}>
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" y1="3" x2="12" y2="15" />
          </svg>
          {!props.isMobile && <span>{t("sm.uploadWorkspace")}</span>}
        </button>
        {hasAcquire ? (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); setMenuOpen((v) => !v); }}
            title={t("sm.acquireWorkspaceTitle")}
            aria-label={t("sm.acquireWorkspace")}
            aria-expanded={menuOpen}
            style={{ ...mainBtnStyle, borderRadius: "0 8px 8px 0", borderLeft: "1px solid var(--border)", padding: "4px 6px" }}
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--text-muted)", transition: "transform 0.15s", transform: menuOpen ? "rotate(180deg)" : "none" }} aria-hidden="true">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
        ) : null}
        {hasAcquire && menuOpen ? (
          <div
            role="menu"
            onKeyDown={(e) => {
              if (e.ctrlKey || e.metaKey || e.altKey) return;
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
              const item = e.currentTarget.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])');
              if (!item) return;
              e.preventDefault();
              e.stopPropagation();
              item.focus();
            }}
            style={{
              position: "absolute", top: "calc(100% + 4px)", right: 0, zIndex: 50,
              minWidth: 168, padding: 4, boxSizing: "border-box",
              background: "var(--bg, #1a1a1a)", border: "1px solid var(--border)", borderRadius: 10,
              boxShadow: "0 8px 28px rgba(0,0,0,0.45)", display: "flex", flexDirection: "column", gap: 2,
            }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                setMenuOpen(false);
                try { (acquireSvc as { open: () => void }).open(); } catch { /* ignore */ }
              }}
              style={{
                display: "flex", alignItems: "center", gap: 7, width: "100%",
                padding: "6px 9px", background: "none", border: "none", borderRadius: 7,
                color: "var(--text)", font: "inherit", fontSize: 12, cursor: "pointer", textAlign: "left",
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-selected, #2a2a2a)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
            >
              <AcquireIcon />
              <span>{t("sm.acquireWorkspace")}</span>
            </button>
          </div>
        ) : null}
      </div>
      {dialog}
    </>
  );
}

// 工作区管理：触发按钮轻量常驻（workspacePickerActions 渲染型条目），弹窗体懒 chunk
function WorkspaceManageEntryLazy(props: WorkspaceManageProps) {
  const [open, setOpen] = useState(false);
  // lazyExtView 内含 hooks（useState/useEffect），必须**无条件**调用——旧写法把它放在
  // `if (!open) return <button/>` 之后，open 翻转时 hook 数变化（previous 1 / next 2）
  // 直接触发 Rules of Hooks 崩溃，被 ExtItemBoundary 静默收起（点「管理」按钮无反应、
  // 入口消失）。active 门控在 lazyExtView 内部：收起态不 import，只渲染轻量触发按钮。
  const dialog = lazyExtView({ active: open, load: workspaceManageRef, pick: "ManageDialog", props: { ...props, onCloseDialog: () => setOpen(false) } });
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
  return dialog;
}

export default function register(ctx: Record<string, any>) { // host ctx is an untyped method bag (registerItems/onFeatureChange/…)
  // 重要：必须在任何 JSX 组件渲染前调用（host-shim 模块级持 ctx）。
  // 第二行给跨扩展导入进来的 aiti-folder host-shim 副本注入同一 ctx。
  __setCtx(ctx);
  setAitiFolderCtx(ctx);

  // Sidebar dock blocks' collapse states ride the server-side UI state file
  // (pi-web-session-state.json, /api/sessions/ui-state): this tab's first
  // initDockCollapseSync becomes the sync leader — it pulls the server map once
  // (server wins at load) and mirrors user toggles (any bundle's, via the collapse
  // event) back in one debounced POST.
  try { initDockCollapseSync(apiUrl); } catch { /* non-DOM or storage-less environment */ }

  // Cross-extension mention/new-session capability (@ to new session: buildAtText + openNewSession;
  // the new session always uses the current CWD — no auto directory resolution). Consumers:
  // doc-center/editor/folder (openNewSessionWithExtSvc prefers this service, falls back to the
  // same-source _shared implementation).
  try {
    const registerExtService = (ctx as { registerExtService?: (k: string, impl: unknown) => void }).registerExtService;
    registerExtService?.("session-manager.mention", {
      buildAtText,
      openNewSession: (text: string, o: { targetDir: string; targetPath?: string | null; currentCwd?: string | null }) =>
        openNewSession({ text, targetDir: o.targetDir, targetPath: o.targetPath, currentCwd: o.currentCwd, apiUrl }),
    });
  } catch { /* 宿主无 registerExtService（旧版）→ 消费方降级 _shared，行为不变 */ }

  // 统一大调用闭环（payload 方案）：接管态宿主侧栏已停全量拉，外部触发
  //（宿主 Header 刷新按钮 / 其他扩展 notifySessionsChanged）→ 本扩展 store 刷新
  // （ETag/304 + 并发合流节流；notify 本身不在此监听器路径上，无循环）。
  try {
    window.addEventListener("sm:sessions-changed", () => {
      void refreshSessions();
      // Dock rows come from the scoped channel — an external refresh trigger must
      // converge it too, or the left list stays stale until a project switch.
      const key = getProjectSessionsTarget();
      if (key) void refreshProjectSessions(key);
    });
  } catch { /* non-DOM */ }

  // The host's main-chat route dispatches this event when an "external history source"
  // 404s (useAgentSession): such sessions (e.g. qodercnide, a read-only IDE-local store)
  // have no session file and may have no driving backend, so the chat page would just
  // be an empty table — open the read-only viewer (session-ext payload) instead.
  // Window-level dedup flag: register can re-mount on hydration, and repeated
  // addEventListener would stack listeners (module-level variables are unreliable
  // across hot reloads too).
  try {
    const w = window as { __smSessionUnopenableHook?: boolean };
    if (!w.__smSessionUnopenableHook) {
      w.__smSessionUnopenableHook = true;
      window.addEventListener("pi-web:session-unopenable", (e) => {
        const d = (e as CustomEvent<{ id?: unknown; reason?: unknown }>).detail;
        const id = d?.id;
        if (typeof id === "string" && id) {
          openExtViewer(id, typeof d?.reason === "string" && d.reason ? d.reason : undefined);
        }
      });
    }
  } catch { /* non-DOM */ }

  // 跨 tab 会话列表帧分发：新会话创建（rpc-manager publish，草稿行+补拉转正）+
  // 会话活动（本扩展 agent message_end 后 publish，运行中行数据实时刷新）。
  // 两个 handler 各自按 type 自过滤，同一分发函数挂 broker/总线两条通道安全。
  const onSessionListFrame = (frame: Record<string, unknown>) => {
    onSessionCreatedFrame(frame);
    onSessionActivityFrame(frame);
    onRunActivityFrame(frame);
    onHandleActivityFrame(frame);
    onOmpRebindFrame(frame);
  };

  // 跨 tab「新会话创建」帧（服务端 rpc-manager 全新会话启动成功后 publish）：
  // 记草稿行 + 有界补拉兑底落盘转正（store.onSessionCreatedFrame）。常驻订阅挂
  // register（页面级，不随组件卸载）；subscribeRunningFrames 优先宿主共享 broker、
  // 旧宿主回退原生 EventSource——两形态都投递全部 message 帧（含本帧），handler
  // 内按 type 自过滤，其余帧（pf:remind/mc:avail/ed-watch…）不受影响。
  try {
    subscribeRunningFrames(onSessionListFrame);
  } catch { /* non-DOM */ }

  // ⚠ 总线模式下上面那条订阅收不到本帧（2026-09-12 dev 实测）：running broker 经
  // getEventBus 单 topic 订阅（白名单只有 "running"），总线按 type 白名单过滤——
  // sm:session-created 帧在总线 SSE 上有、页面 __piPageEventsClient 只见心跳，
  // 侧栏草稿行不出现（fallback 模式 core route SSE 帧全量携带，掩盖了该缺口）。
  // 补总线主题订阅（同一 handler；store 按 sessionId 幂等，重复帧无害）。
  // 走 window.__piEventBus 槽 + piwe-event-bus-ready 等待（core event-bus-client
  // 「排队不回退」同款）——实测经 ext service（aiti-event-bus.subscribe-topics）在
  // register 时取不到：materialize 并行，aiti-event-bus 的服务注册晚于本扩展
  // register，getExtService 返回 undefined 即永久漏订（探针后挂同时订同 topic 能收）。
  // 总线真缺席（manifest 定案未部署）时 ready 永不来 → 不订阅，fallback 模式
  // running 通道（core route SSE 帧全量）本就携带本帧，无缺口。
  try {
    const busSlot = () => (window as {
      __piEventBus?: { subscribeTopics?: (h: (f: Record<string, unknown>) => void, types: string[]) => unknown };
    }).__piEventBus;
    const trySubBus = () => {
      const sub = busSlot()?.subscribeTopics;
      if (typeof sub === "function") {
        sub(onSessionListFrame, ["sm:session-created", "sm:session-activity", "sm:run-activity", "sm:handle-activity", "aiti-omp-agent:rebind"]);
        return true;
      }
      return false;
    };
    if (!trySubBus()) {
      window.addEventListener("piwe-event-bus-ready", trySubBus, { once: true });
    }
  } catch { /* 非 DOM 环境 → fallback 通道已覆盖 */ }

  // tag 数据变更 → event-bus 帧驱动刷新（页面级常驻订阅，不随组件卸载）：
  // 服务端在每次 tag 写成功（act/PUT/懒 GC）后广播 sm:tags-changed { version }，
  // 本 tab 保存后本地已落地（版本守卫跳过），跨 tab/跨实例/其他入口的变更帧才触发
  // refreshTags(true)。首次拉取不再由这里负责——各调用点 ensureTags 懒加载（真用到才首拉）。
  // 防御式：优先 aiti-event-bus 客户端服务（aiti-event-bus.subscribe），缺席回退
  // core 旧 route（__piPageEventsClient），再缺席静默（退化为首次懒加载 + 本 tab 本地落地）。
  try {
    const busSub = (ctx as { getExtService?: <T>(k: string) => T | undefined })?.getExtService?.(
      "aiti-event-bus.subscribe",
    );
    // 常驻订阅：不随 register 生命周期退订（与上方 sm:sessions-changed 监听同策略）；
    // 重复 register（hydration 重挂）时 aiti-event-bus 的 frameListeners 是 Set，
    // onTagsChangedFrame 同一函数引用天然去重，不会叠 listener。
    if (typeof busSub === "function") {
      (busSub as (h: (f: Record<string, unknown>) => void) => () => void)(onTagsChangedFrame);
    } else {
      (window as unknown as { __piPageEventsClient?: { subscribePageFrames?: (h: (f: Record<string, unknown>) => void) => () => void } })
        .__piPageEventsClient?.subscribePageFrames?.(onTagsChangedFrame);
    }
  } catch { /* non-DOM */ }
  // 负总责首拉：register 即拉（早于 dock 首帧渲染，减少空列表窗口；合流节流去重）
  // [通道拆分] 快通道不等 dock 挂载：项目列表原先只在 SidebarList 的 mount effect 里拉，
  // 项目区块折叠 / 首帧慢（手机端 bundle 数秒）时下拉点开就是空的，且要等切会话或手动刷新
  // 才有机会重试（2026-09-22 用户报「workspace 下拉有时不显示」）。
  void refreshWorkspaces();
  // 全量通道延后启动（快通道 workspaces/scoped 先落地、不抢占事件循环）：
  // 宿主 catalog（家族树）/All Sessions 面板数据由延后全量继续供数，行为不变。
  setTimeout(() => { void refreshSessions(); }, 1200);

  ctx.registerItems?.("pages", [{ id: "kanban", render: KanbanPageLazy }]);

  ctx.registerItems?.("sidebar", [{ id: "sessions", render: SidebarEntry }]);
  ctx.registerItems?.("toolbar", [
    // sessions/kanban：声明式条目（meta.icon + meta.onClick，无 render）——行内 ExtToolbarIconButton、
    // ⋯ 菜单 metaIcon 形态、定制预览/离屏测量全归宿主统一渲染（与 configs/git-review 等同契约）。
    // 旧自绘 ToolbarEntry/KanbanEntry 与宿主标准按钮逐像素同款，属声明式契约前的遗留，已删；
    // 自绘时代的渲染型 onClick 也一并消除（panelOpen/kanbanOpen 转发进 meta.onClick）。
    { id: "sessions", meta: { label: "i18n:sm.allSessions", icon: "icons/message-square.svg", onClick: () => panelOpen.onOpen() } },
    // feature 门控（index.ts features 声明，default:false）：宿主 getExtUiItems 按此过滤——
    // 关闭时条目不渲染（含 ⋯ 菜单/自定义顶栏），extman「功能管理」打开后即时恢复，无需扩展自写判断。
    // 全插槽唯一保留 render 的条目：真交互组件（输入框），⋯ 菜单内由宿主挂载（menu=true 窄版）。
    { id: "search", render: ToolbarSearch, meta: { label: "i18n:it.search.label", icon: "icons/search.svg", noMenuLabel: true }, feature: "toolbar.search" },
    { id: "kanban", meta: { label: t("sm.kanban"), icon: "icons/square-kanban.svg", onClick: () => kanbanOpen.onOpen() } },
  ]);
  // Small-screen leading top-bar actions (host slot topbarMobileLeading, mobile-only, first
  // slot after the sidebar toggle; render order = array order). Two entries a phone needs
  // even while the sidebar drawer is closed (commonly used actions must not hide behind it):
  // - new-session: the drawer header's "+" at the top bar. The host feeds data only (cwd,
  //   see lib/ext/types.ts TopbarMobileLeadingProps); the click goes through the host
  //   "pi-web.newSession" client service (setCwd, the same handleNewSession as the sidebar
  //   "+" and the workspace upload: draft parking, URL cleanup and closing the drawer stay
  //   in the host). Without a cwd (first run, no project yet) it renders null.
  // - running-sessions: the running-sessions quick-switch trigger (topbar-running-sessions),
  //   sharing the drawer trigger's dropdown and the page-level store (no second feed).
  ctx.registerItems?.("topbarMobileLeading", [
    { id: "new-session", render: TopbarNewSession, meta: { label: "i18n:sm.newSession" } },
    { id: "running-sessions", render: TopbarRunningSessions, meta: { label: "i18n:sm.runningSessions" } },
  ]);
  // aiti-float dock v3（P3 批）：三个面板接右栏停靠 face（主面板无 default；两个查看器默认右栏）
  seedDockDefault("session-manager:ext-viewer", "right-panel");
  seedDockDefault("session-manager:archived-viewer", "right-panel");
  ctx.registerItems?.("rightFileDock", [
    { id: "panel", render: PanelDockFaceLazy, meta: { title: "All Sessions" } },
    { id: "archived-viewer", render: ArchivedViewerDockFaceLazy, meta: { title: "i18n:it.archived-viewer.title" } },
    { id: "ext-viewer", render: ExtViewerDockFaceLazy, meta: { title: "i18n:it.ext-viewer.title" } },
  ]);
  ctx.registerItems?.("dialogs", [
    { id: "panel", render: PanelFloatFace },
    { id: "archived-viewer", render: ArchivedViewerLazy },
    { id: "ext-viewer", render: ExtViewerLazy },
    { id: "tags-manager", render: TagManagerLazy },
    // 标签弹层常驻宿主：侧栏行 hover 卸载不影响弹层（模块级状态，见 tag-ui.tsx）
    { id: "tag-popover", render: TagPopoverHost },
    // Tag-assign dialog host (app-center "Session tags" card → session-manager.tags.open):
    // always mounted here so it works when the top-bar tags widget is clipped away (phones).
    { id: "tags-assign", render: TagsAssignDialogHost },
    // 归档 4 选项常驻宿主：同 tag-popover 模式，行 hover 卸载不影响弹层
    { id: "archive-popover", render: ArchiveMenuHostLazy },
    // 自绘确认弹窗宿主（替换浏览器原生 confirm/alert 的彻底删除确认等）
    { id: "confirm-dialog", render: ConfirmDialogHost },
    // 相关文档弹层宿主（会话触达文档，aiti-doc-center services 进程内消费）
    { id: "related-docs", render: RelatedDocsHost },
    // Session → JSON export dialog host (viewer buttons + row menus; module-level target, renders null until opened)
    { id: "export-dialog", render: SessionExportHost },
    // 行「⋮」菜单常驻宿主（row-menu.tsx）：All Sessions 行 + SidebarDock 左栏行两面共用；
    // z 2147483500 高于 aiti-float 抬升上限，不依赖面板 overlay 抬升
    { id: "row-menu", render: RowMenuHostLazy },
    // 移动会话弹窗宿主（move-dialog.tsx）：面板/dock 行菜单「移动到…」同一弹窗（showMoveDialog 触发）
    { id: "move-dialog", render: MoveDialogHostLazy },
  ]);
  ctx.registerItems?.("sessionTopbar", [{ id: "tags", render: TopbarTags, meta: { label: "i18n:it.tags.label", icon: "icons/tag.svg" } }]);
  // 「项目 / Projects」左栏接管（宿主 SessionSidebar 项目区替换渲染；无 cwd 时显示全部，
  // 数据 = 本扩展 /sessions API）。宿主渲染折叠头，扩展只出列表本体。
  ctx.registerItems?.("sidebarProjects", [{ id: "dock", render: SidebarDock }]);
  // 左栏整块接管（sidebar 统一 dock 方案 §3.2）：AppShell 层 SidebarContentDock 自编排
  // （Header + DockStack 区块栈 + 底部行）。新宿主消费本插槽（接管优先）；
  // 旧宿主无 sidebarContent 消费方 → 恒回退 sidebarProjects 形态——双声明两形态兼容。
  ctx.registerItems?.("sidebarContent", [{ id: "master", render: SidebarContentDock }]);
  // SessionSidebar 行内 meta：会话 tag 小胶囊（部分展开，点击弹该会话 tag 管理菜单）。
  // 渲染序在 aiti-plan-first 方案标之后——两扩展均启动即加载，注册序 = 扩展发现序
  // （字典序 aiti-plan-first < session-manager）→ ExtSlot 按注册序渲染；
  // 改扩展 id / 加载时机时留意这层隐式依赖。
  ctx.registerItems?.("sessionRowMeta", [{ id: "session-tags", render: SidebarRowTags }]);
  ctx.registerItems?.("sessionRowActions", [{ id: "actions", render: RowActions }]);
  // 管理工作区列表（CWD picker 下拉底部）：选择/隐藏/删除（移动全部或归档）
  // 上传工作区（同插槽，放管理之上——高频动作优先，方案 session-manager-workspace-upload-plan.md）
  ctx.registerItems?.("workspacePickerActions", [
    { id: "upload", render: WorkspaceUploadEntryLazy },
    { id: "manage", render: WorkspaceManageEntryLazy },
  ]);
  // 新建会话条（ChatWindow Workspace×Backend flex 行，方案 session-manager-workspace-upload-plan.md §12.1）：
  // 上传按钮注册为 newSessionSelectors 首条目——渲染序 = Workspace select 之后紧贴下拉（用户指定位置），
  // Branch/Worktree 选择器与 Backend 之前；上传完成后经宿主 "pi-web.newSession" 服务 setCwd 切换 Workspace
  // (hosts without the service fall back to a toast).
  ctx.registerItems?.("newSessionSelectors", [
    { id: "upload", render: NewSessionUploadButton },
    { id: "picker", render: NewSessionPicker },
  ]);
  // Welcome page Workspace selector takeover (host slot newSessionWorkspacePicker): the same
  // project list and footer actions as the sidebar's project menu, while picks stay staged
  // (pi-web.newSession.setTarget) exactly like the native <select> it replaces.
  ctx.registerItems?.("newSessionWorkspacePicker", [{ id: "projects", render: NewSessionWorkspacePicker }]);
  ctx.registerItems?.("newSessionPreparers", [{ id: "picker", meta: { prepare: newSessionPrepare } }]);
  // Cross-extension renderer (the session draft pad): hands back the same
  // NewSessionWorkspacePicker element so another composer surface can reuse this
  // workspace menu instead of duplicating it. The caller supplies onPick (and may
  // hide the footer actions / raise the portal z-index when hosted in a float panel).
  const disposeWorkspacePickerSvc = typeof ctx.registerExtService === "function"
    ? ctx.registerExtService("session-manager.workspacePicker", {
        render: (props: NewSessionWorkspacePickerProps) => <NewSessionWorkspacePicker {...props} />,
      })
    : null;

  // 上传能力服务化（v2 Workspace Hub 复用，aiti-quickstart soft-depend）：UploadDialog
  // 开关提为模块级 store（window 事件 + 常驻宿主组件）——第三方 open({onSelect,onClose})
  // 直接驱动既有弹窗，上传零重实现。服务缺席（本扩展禁用）时消费方降级提示。
  // Composer toolbar archive button (composerTools slot: desktop control row + mobile "+"
  // panel bottom row). Feature gated so extman can hide it; placement follows the manifest
  // order, which puts session-manager after aiti-queue-keeper (i.e. right after the queue
  // import/export button the user pointed at).
  const applyComposerArchive = () => {
    const features = typeof ctx.getFeatures === "function" ? ctx.getFeatures() : {};
    const enabled = features["behavior.composer-archive"] !== false;
    ctx.disposeItems?.("composerTools", ["archive"]);
    if (enabled) ctx.registerItems?.("composerTools", [{ id: "archive", render: ComposerArchiveButton, meta: { label: "i18n:sm.composerArchiveShort" } }]);
  };
  applyComposerArchive();
  ctx.onFeatureChange?.(applyComposerArchive);
  // Row chip: the armed session stays visible in the sidebar while another session is open
  // (the countdown is server-side and session-keyed, not tied to the current view).
  ctx.registerItems?.("sessionRowMeta", [{ id: "pending-archive", render: PendingRowMeta }]);
  // Page-level pending watcher: state + notification replay even when no session is open
  // (feature toggle only hides the button, the archive itself keeps running server-side).
  ensurePendingWatch();

  ctx.registerItems?.("dialogs", [{ id: "upload-dialog-service", render: UploadDialogServiceHost }]);
  const disposeUploadSvc = typeof ctx.registerExtService === "function"
    ? ctx.registerExtService("session-manager.uploadWorkspace", { open: openWorkspaceUploadDialog })
    : null;
  // Cross-extension opener for the tag-assign dialog (app-center "Session tags" card).
  // The dialog itself lives in the always-mounted dialogs-slot host (tags-assign.tsx): a
  // top-bar-owned modal never opened on phones, where the tags widget is clipped into
  // the app-center overflow and unmounted. Older hosts without registerExtService
  // degrade to the old in-tile behavior.
  const disposeTagsSvc = typeof ctx.registerExtService === "function"
    ? ctx.registerExtService("session-manager.tags.open", { open: () => tagsAssignOpen.onOpen() })
    : null;
  // Cross-extension opener for the project-settings shell (aiti-codehub's session row
  // menu and work-item picker footer expose a "Project rules" entry for commit rules).
  const disposeProjectSettingsSvc = typeof ctx.registerExtService === "function"
    ? ctx.registerExtService("session-manager.projectSettings", { open: (cwd?: string) => openProjectSettings(cwd) })
    : null;

  // 跨扩展唤起归档查看器通道：sm:open-archived { detail: { id: <sid> } }。
  // 生产方：aiti-doc-center（归档会话在消息区不可打开——jsonl 已进 .pwarc 容器，
  // 宿主 pi-web:open-session 找不到静默失败；服务端 services.sessions.archivedIds()
  // 是同一扩展的另一面，扩展缺席时生产方根本不发事件，降级天然一致）。
  // 幂等：viewerState 置同 id 重复唤起无害；archived-viewer 是宿主 dialogs slot
  // 独立 dialog，不依赖主面板打开。
  if (!(window as any).__smOpenArchivedBound) {
    (window as any).__smOpenArchivedBound = true;
    window.addEventListener("sm:open-archived", (e: Event) => {
      const id = (e as CustomEvent).detail?.id;
      if (typeof id === "string" && id) openViewer(id);
    });
  }

  // Client-bundle unwind contract (P2): the disposer register unregisters the
  // cross-extension client services on HMR invalidation (project settings opener
  // consumed by aiti-codehub's row-menu / picker entries).
  return () => {
    disposeUploadSvc?.();
    disposeTagsSvc?.();
    disposeProjectSettingsSvc?.();
    disposeWorkspacePickerSvc?.();
  };
}
