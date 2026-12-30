/**
 * aiti-folder · 目录浏览器（fileViewer folder 接管）——自手写版迁移，一比一
 *
 * 完整对等原核心 FolderViewer：树行内展开、文件行→开文件、子文件夹行「打开」→开新 tab、
 * @mention、git 状态徽标 + 目录「含变更」点。工具栏：+ 菜单（新建/上传）、变更面板、刷新。
 * 开放点：window.__aitiFolder.registerAction（其他扩展注册目录级工具条按钮）。
 */
import { useState, useEffect, useRef, useCallback, useMemo, useLayoutEffect } from "react";
import { apiUrl, t, getFileTabs, closeFileTabs, extSvc, extEnsureMaterialized, extOnSvcChange, openFileDiff, openFile, getLocale, createPortal, showToast } from "./host-shim";
import { useDockCommands, useDockHeaderState, useDockHeaderMenuItems, writeBlockCollapsed, usePresent, closePanel } from "@aiti-ai/ext-shared/ext-float-dock";
import type { DockMenuItem } from "@aiti-ai/ext-shared/ext-float-dock";
import { lastSeg, normSlash, dirOf, relTo, relFromBase, joinPath, buildGitByPath, buildChangedDirs, fetchEntries, peekEntries, fetchList, peekList, recentProjects, displayCwd, buildSearchTree, invalidateEntries, invalidateEntriesUnder, groupContentMatches, type SearchTreeNode } from "./lib";
import { backspaceTypeAhead, nextRowIndex, nextSearchSelection, stepTypeAhead, typeAheadAlive, type RowNavKey, type TypeAheadState } from "./tree-keyboard";
import { watchDir } from "./folder-watch";
import { stepSearchHistory, type HistoryWalk } from "@aiti-ai/ext-shared/search-history";
import { useSearchHistory } from "@aiti-ai/ext-shared/use-search-history";
import { pathIsWithin } from "@aiti-ai/ext-shared/paths-browser";
import { SearchHistoryClock, SearchHistoryList } from "@aiti-ai/ext-shared/search-history-ui";

/** Search history: one local list group per project root + a global list, mirrored to the host KV. */
const SEARCH_HISTORY_KEY = "aiti-folder:search-history";
const SEARCH_HISTORY_CATEGORY = "folder.search-history";
import { GitBadge, FolderIcon, CaretIcon, CheckIcon, MiRefresh, MiExternal, MiPencil, MiMove, MiAt, MiInfo, MiDownload, MiUpload, MiTrash, MiFilePlus, MiFolderPlus, MiFolderUp, MiCopy, MiCopyTo, MiArrowUp, MiSearch, MiPin, MiPinOff, MiEye, MiEyeOff, MiPlus, MiMinus, MiGitCompare, MiUndo, MiX, MiCloseLeft, MiCloseRight, MiCloseAll, MiFolderOpen, PlusIcon, TerminalIcon, ChangesIcon, SelIcon } from "./icons";
import { middleEllipsisName, middleEllipsisNameToFit, middleEllipsisPathToFit } from "@aiti-ai/ext-shared/file-name";
import { FileTypeIcon } from "@aiti-ai/ext-shared/file-type-icons";
// the installed ext-shared dist types the icon component's return as unknown; JSX is the real contract
const FileTypeIconEl = FileTypeIcon as (p: { name: string; size?: number }) => any;
import { FolderSwitcher } from "./folder-switcher";
import { isFolderPinned, toggleFolderPin, folderItemKey, readItemRoot, recordDockRoot, removeFolderInstance, isShowIgnored, useShowIgnored, toggleShowIgnored, isTildeFolderPath, ensureAbsoluteFolderPath } from "./folder-dock";
import { DirectoryPicker } from "./directory-picker";
import { openViewerWindow } from "@aiti-ai/ext-shared/open-viewer-window";
import { clampToViewport, fixedOrigin, zoomFactorOf } from "@aiti-ai/ext-shared/popup-anchor";
import { buildAtText, openNewSessionWithExtSvc } from "@aiti-ai/ext-shared/new-session-cwd";
import { useFolderGit, GitBar, CommitDialog, OperationBanner } from "./git-toolbar";
import { ConflictDialog } from "./conflict-dialog";
import { ConflictAiDialog } from "./conflict-ai-dialog";
import { conflictItemsFromRefs } from "./conflict-ai";
import type { FolderGit } from "./git-toolbar";
import { CommitPlanDialog } from "./git-plan";
import { SyncDialog, type SyncPlan } from "./git-sync-dialog";
import { BranchChipBadge, BranchPanel } from "@aiti-ai/ext-shared/git-ops-client/branch-panel";
import { useWorktree } from "@aiti-ai/ext-shared/git-ops-client/use-worktree";
import { startAiSession } from "@aiti-ai/ext-shared/git-ops-client/start-ai-session";
import { GitMenu } from "@aiti-ai/ext-shared/git-ops-client/git-menu";
import { RemoteDialog } from "@aiti-ai/ext-shared/git-ops-client/remote-dialog";
import { GraphView } from "@aiti-ai/ext-shared/git-ops-client/graph-view";
import { createGitOpsApi } from "@aiti-ai/ext-shared/git-ops-client/api";
import { fetchNestedRepos, invalidateNestedRepos, isNestedRepo, nestedStatusRows, peekNestedRepos, changeBucketOf, isConflictXy } from "./nested-git";
import { ct } from "./comp-i18n";
import { copyText } from "@aiti-ai/ext-shared/clipboard";
import { uiAlert, uiConfirm } from "@aiti-ai/ext-shared/ui-dialogs";
import { buildGitOpsFailureText, escalateLang, handoffToComposer } from "./ai-escalate";

// DI 方案 P2：git-review 打开/聚焦（services 通道优先，旧全局兜底）
const grOpen = () => extSvc<(o?: any) => void>("aiti-git-review.open") || (window as any).__aitiGitReviewOpen;
const grWork = () => extSvc<() => void>("aiti-git-review.work") || (window as any).__aitiGitReviewWork;
/** Unified Git Review opener. aiti-git-review is a lazy extension (ui.clientImmediately:false):
 *  its services register only after the client loads — materialize deterministically via the
 *  host first (idempotent), otherwise grOpen() is undefined and the try/catch swallows it
 *  = "click does nothing" (user-reported fix 2026-11-24).
 *  Presentation fallback: materialize can resolve a frame before the review UI's first-mount
 *  effect re-registers the applyOpen-based service — when the work service is absent,
 *  subscribe once for its "up" (event-driven, no polling; aligned with the trace fix
 *  of 2026-11-28). */
async function openGitReview(scope?: { kind: string; path: string }): Promise<void> {
  try { await extEnsureMaterialized("aiti-git-review"); } catch { /* old host without the channel — keep legacy-global fallback */ }
  const open = grOpen();
  if (open) open(scope ? { scope } : undefined);
  const work = grWork();
  if (typeof work === "function") { try { work(); } catch { /* noop */ } return; }
  const off = extOnSvcChange((key, phase) => {
    if (key !== "aiti-git-review.work" || phase !== "up") return;
    try { off && off(); } catch { /* noop */ }
    try { grWork() && grWork(); } catch { /* noop */ }
  });
  if (!off) return; // old host without the subscription channel — open already recorded state, best effort
  // Re-check after subscribing (race: "up" fired between the read and the subscribe)
  const wNow = grWork();
  if (typeof wNow === "function") { try { off(); } catch { /* noop */ } try { wNow(); } catch { /* noop */ } }
}

/** Unified Git History opener (menu-unify plan §5.2): same lazy-materialize pattern as
 *  openGitReview. aiti-git-history is a lazy extension — its ".open" service registers at
 *  materialize; the menu item only renders while the service is already up, so the guard
 *  below is a race shield, not the primary gate. */
async function openGitHistory(dir: string): Promise<void> {
  try { await extEnsureMaterialized("aiti-git-history"); } catch { /* old host without the channel — keep probe result */ }
  const open = extSvc<(o: { cwd: string }) => void>("aiti-git-history.open");
  if (!open) return;
  try { open({ cwd: dir }); } catch { /* noop */ }
}

// ── 存活缓存：切走再切回不丢状态（宿主切 tab 会卸载 viewer，这里快照 + TTL 恢复）──
// 展开状态按根目录存快照；存活期内切回秒开（目录列表另有 ENTRIES_TTL 缓存），过期自动失效。
export const FOLDER_STATE_TTL = 10 * 60 * 1000; // 10 分钟存活期
const expandedCache = new Map<string, { expanded: string[]; ts: number }>();
function saveExpandedSnapshot(rootPath: string, expanded: Set<string>) {
  const now = Date.now();
  for (const [k, v] of expandedCache) if (now - v.ts > FOLDER_STATE_TTL) expandedCache.delete(k);
  if (expanded.size === 0) return; // 空快照不覆盖旧记录（切根目录重置时误伤）
  expandedCache.set(normSlash(rootPath)!, { expanded: [...expanded], ts: now });
}
function loadExpandedSnapshot(rootPath?: string): Set<string> | null {
  if (!rootPath) return null;
  const hit = expandedCache.get(normSlash(rootPath)!);
  if (!hit || Date.now() - hit.ts > FOLDER_STATE_TTL) return null;
  return new Set(hit.expanded);
}

// ── tab 窗口管理（钉住/关闭族，对齐 aiti-editor ⋯ 菜单 5 条；作用域=folder tab，文件 tab 归 aiti-editor 管）──
// Pin definition is unified = manifest pin flag (localStorage pi:sidebar-dock:folders[@basePath] entry pin) —
// 左栏区块 / 右栏 dock tab / 浮窗三面同状态同展示（一个定义一个展示，用户拍板）；
// 旧式独立 fileViewer folder tab（不进清单）不再有独立内存钉住。
const folderTabId = (p: string) => "folder:" + p;

type TFn = (key: string, params?: Record<string, unknown>) => string;

// ── 工具栏图标按钮（同款 sidebar：变更/上传/刷新）──
function TBtn(o: { key?: string; onClick?: (e: any) => void; disabled?: boolean; title?: string; pressed?: boolean; bg?: string; color?: string; children: any }) {
  return (
    <button key={o.key} type="button" onClick={o.onClick} disabled={o.disabled} title={o.title} aria-pressed={o.pressed?"true":undefined}
      style={{ width:28, height:24, padding:0, display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0, border:"none", background:o.bg||"transparent", color:o.color||"var(--text-dim)", cursor:o.disabled?"default":"pointer", borderRadius:4, transition:"color 0.12s, background 0.12s" }}>
      {o.children}
    </button>
  );
}

// + 菜单项（下拉通用）
function menuItem(icon: any, label: any, onClick: () => void, key?: string) {
  return <button key={key} type="button" onClick={onClick} style={{ display:"flex", alignItems:"center", gap:7, width:"100%", padding:"5px 10px", border:"none", background:"transparent", color:"var(--text,#222)", cursor:"pointer", textAlign:"left", fontSize:12, borderRadius:6, whiteSpace:"nowrap" }}>{icon ? <span style={{ display:"inline-flex", flexShrink:0, width:13, justifyContent:"center" }}>{icon}</span> : null}{label}</button>;
}

// 菜单分区：分隔线 + 小节标题（10px 淡色，置于每组首项上方；行菜单/根菜单通用）
function menuSep(key: string) {
  return <div key={key} style={{ height:1, background:"var(--border,#eee)", margin:"2px 4px" }} />;
}
// ── 关闭图标排（2026-09-16 关闭族收编：左/自己/右/全部一排图标，markup 对齐 aiti-editor
//    FileToolbar ⋯ 菜单的 closeIconRow——名称左 + 图标右对齐，hover tooltip 兜底）──
function FolderCloseIconRow(props: { left?: () => void; self?: () => void; right?: () => void; all?: () => void; closeTab: () => void; batch: (scope: "left"|"right"|"all") => void; t: TFn }) {
  const { t } = props;
  const btn = (title: string, icon: any, fn: () => void, key: string) => (
    <button key={key} type="button" title={title} aria-label={title}
      onClick={fn}
      onMouseEnter={(e:any)=>{ e.currentTarget.style.background="var(--bg-hover,#f3f4f6)"; }}
      onMouseLeave={(e:any)=>{ e.currentTarget.style.background="transparent"; }}
      style={{ display:"inline-flex", alignItems:"center", justifyContent:"center", width:28, height:28, padding:0, border:"none", borderRadius:6, background:"transparent", color:"var(--text-muted,#777)", cursor:"pointer", flexShrink:0 }}>{icon}</button>
  );
  return (
    <div data-ext-folder-close-row="1" style={{ display:"flex", alignItems:"center", justifyContent:"space-between", gap:16, padding:"5px 10px" }}>
      <span style={{ fontSize:12, color:"var(--text-dim,#888)", flexShrink:0, userSelect:"none" }}>{t("i18n.close")}</span>
      <div style={{ display:"flex", gap:6, marginLeft:"auto", flexShrink:0 }}>
        {btn(t("files.closeLeft"), <MiCloseLeft size={16} />, () => props.batch("left"), "cl")}
        {btn(t("i18n.close"), <MiX size={16} />, props.closeTab, "ct")}
        {btn(t("files.closeRight"), <MiCloseRight size={16} />, () => props.batch("right"), "cr")}
        {btn(t("files.closeAll"), <MiCloseAll size={16} />, () => props.batch("all"), "ca")}
      </div>
    </div>
  );
}
// ── 图标排行（2026-11-24 菜单单行化，方案 docs/aiti-menu-single-row-plan.md）：
//    label 居左 + 28×28 线稿图标排居右，markup 对齐 FolderCloseIconRow / aiti-editor closeIconRow。
//    仅收录公众周知动作；hover 背景+字色双变（对齐 dock icons 行），tooltip+aria-label 兜底。
//    actions 构建侧负责条件过滤，行恒非空；onClick 是否关菜单由各动作保真契约决定（见方案 §5）。──
type MenuRowAction = { key: string; title: string; icon: any; onClick: () => void };
function menuActionRow(rowKey: string, label: string, actions: MenuRowAction[]) {
  const btn = (a: MenuRowAction) => (
    <button key={a.key} type="button" title={a.title} aria-label={a.title}
      onClick={(e) => { e.stopPropagation(); a.onClick(); }}
      onMouseEnter={(e:any)=>{ e.currentTarget.style.background="var(--bg-hover,#f3f4f6)"; e.currentTarget.style.color="var(--text,#222)"; }}
      onMouseLeave={(e:any)=>{ e.currentTarget.style.background="transparent"; e.currentTarget.style.color="var(--text-muted,#777)"; }}
      style={{ display:"inline-flex", alignItems:"center", justifyContent:"center", width:22, height:22, padding:0, border:"none", borderRadius:5, background:"transparent", color:"var(--text-muted,#777)", cursor:"pointer", flexShrink:0 }}>{a.icon}</button>
  );
  return (
    <div key={rowKey} data-ext-folder-action-row="1" style={{ display:"flex", alignItems:"center", justifyContent:"space-between", gap:12, padding:"3px 10px" }}>
      <span style={{ fontSize:12, color:"var(--text-dim,#888)", flexShrink:0, userSelect:"none" }}>{label}</span>
      <div style={{ display:"flex", gap:4, flexShrink:0 }}>{actions.map(btn)}</div>
    </div>
  );
}

// Menus render inside row containers whose right-click handler reopens the row menu.
// Keep the native menu on text fields (Paste / spelling) and stop every other click.
function stopMenuContextMenu(e: any) {
  e.stopPropagation();
  const el = e.target as HTMLElement | null;
  const field = !!el && (el.tagName === "TEXTAREA" || el.isContentEditable
    || (el.tagName === "INPUT" && (el as HTMLInputElement).type !== "checkbox"));
  if (!field) e.preventDefault();
}

// ── 正文模式 snippet 高亮：doc-center 返回的 <mark>…</mark> 切分渲染为高亮 span，其余走 React 文本转义（零 innerHTML）──
function MarkedText({ text }: { text: string }) {
  const parts: any[] = [];
  const re = /<mark>([\s\S]*?)<\/mark>/g;
  let last = 0, m: RegExpExecArray | null, k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(<span key={k++} style={{ background:"rgba(79,142,247,0.22)", borderRadius:2 }}>{m[1]}</span>);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

// ── Content-search line highlight: wraps query hits in highlight spans (case-insensitive split, zero innerHTML, MarkedText-style) ──
function HighlightedLine({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: any[] = [];
  let last = 0, k = 0, idx = lower.indexOf(needle);
  while (idx >= 0) {
    if (idx > last) parts.push(text.slice(last, idx));
    parts.push(<span key={k++} style={{ background:"rgba(79,142,247,0.22)", borderRadius:2 }}>{text.slice(idx, idx + needle.length)}</span>);
    last = idx + needle.length;
    idx = lower.indexOf(needle, last);
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

// ── 文件/文件夹信息弹层（行菜单「文件信息」）：现拉 entry-info，展示名称/类型/大小/修改时间/条目数 ──
// 所在目录可点击：onOpenFolder 存在时点击打开对应目录（新开 folder tab）
function EntryInfoModal(props: { path: string; onClose: () => void; t: TFn; onOpenFolder?: (p: string, name?: string) => void }) {
  const { path, onClose, t: tt, onOpenFolder } = props;
  const [info, setInfo] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { let c = false;
    fetch(apiUrl("/api/extensions/aiti-folder/entry-info"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ path }) })
      .then((r) => r.json()).then((d) => { if (!c) { if (d && d.ok) setInfo(d); else setErr((d && d.error) || "HTTP error"); } })
      .catch((e) => { if (!c) setErr(String(e)); });
    return () => { c = true; };
  }, [path]);
  const parentDir = path.slice(0, path.lastIndexOf("/")) || "/";
  const row = (k: string, v: any, mono?: boolean) => (
    <div key={k} style={{ display:"flex", gap:10, alignItems:"baseline" }}>
      <span style={{ width:64, flexShrink:0, color:"var(--text-dim,#888)" }}>{k}</span>
      <span style={{ flex:1, minWidth:0, wordBreak:"break-all", fontFamily: mono ? "var(--font-mono,ui-monospace,monospace)" : undefined }}>{v}</span>
    </div>
  );
  const rowDir = () => (
    <div key="dir" style={{ display:"flex", gap:10, alignItems:"baseline" }}>
      <span style={{ width:64, flexShrink:0, color:"var(--text-dim,#888)" }}>{tt("files.infoParent")}</span>
      {onOpenFolder ? (
        <button type="button" title={tt("files.infoOpenParent")} onClick={()=>{ onClose(); onOpenFolder(parentDir, lastSeg(parentDir) || undefined); }}
          style={{ flex:1, minWidth:0, wordBreak:"break-all", textAlign:"left", padding:0, border:"none", background:"transparent", cursor:"pointer",
            color:"var(--accent,#4f8ef7)", fontFamily:"var(--font-mono,ui-monospace,monospace)", textDecoration:"underline", textDecorationStyle:"dotted", textUnderlineOffset:3 }}>{parentDir}</button>
      ) : (
        <span style={{ flex:1, minWidth:0, wordBreak:"break-all", fontFamily:"var(--font-mono,ui-monospace,monospace)" }}>{parentDir}</span>
      )}
    </div>
  );
  return (
    <div onClick={(e) => { if (e.target === e.currentTarget) onClose(); }} style={{ position:"fixed", inset:0, zIndex:500, background:"rgba(0,0,0,0.35)", display:"flex", alignItems:"center", justifyContent:"center" }}>
      <div style={{ width:400, maxWidth:"92vw", padding:"16px 18px", borderRadius:12, background:"var(--bg,#fff)", border:"1px solid var(--border,#ddd)", boxShadow:"0 12px 40px rgba(0,0,0,0.25)", fontSize:13 }}>
        <div style={{ fontWeight:600, fontSize:14, marginBottom:10 }}>{tt("files.entryInfo")}</div>
        {err ? <div style={{ color:"var(--danger, #f87171)", fontSize:12 }}>{err}</div>
        : !info ? <div style={{ color:"var(--text-dim,#888)", fontSize:12 }}>…</div>
        : (
          <div style={{ display:"flex", flexDirection:"column", gap:7, fontSize:12 }}>
            {row(tt("files.infoName"), info.name, true)}
            {row(tt("files.infoType"), info.isDir ? tt("files.infoTypeDir") : tt("files.infoTypeFile"))}
            {row(tt("files.infoSize"), formatFileSize(info.size))}
            {row(tt("files.infoMtime"), info.mtimeMs ? new Date(info.mtimeMs).toLocaleString() : "—")}
            {rowDir()}
            {info.isDir && info.items != null ? row(tt("files.infoItems"), String(info.items)) : null}
          </div>
        )}
        <div style={{ display:"flex", justifyContent:"flex-end", marginTop:12 }}>
          <button type="button" onClick={onClose} style={{ ...createBtnStyle, background:"transparent", border:"1px solid var(--border,#d0d0d0)", color:"var(--text,#222)" }}>{tt("files.cancel")}</button>
        </div>
      </div>
    </div>
  );
}
const createBtnStyle: Record<string, any> = { height:24, padding:"0 10px", borderRadius:5, cursor:"pointer", fontSize:12, fontWeight:600 };

// ── 移动/复制弹窗（两级选择：先 workspace，再目录）──
// mode="move"：POST /move（renameSync，源消失）；mode="copy"：POST /copy（cpSync，源保留）。
// 默认 workspace = 当前打开的 root（不切 cwd），直接选目录即可确认。目录浏览复用 /api/cwd/browse。
function TransferDialog(props: { path: string; cwd: string; root: string; mode?: "move" | "copy"; t: TFn; onClose: () => void; onMoved: (newPath?: string) => void }) {
  const { path, cwd, root, mode = "move", t: tt, onClose, onMoved } = props;
  const isCopy = mode === "copy";
  const srcName = lastSeg(path) || "";
  const [ws, setWs] = useState<string>(root);        // 当前 workspace（默认=当前打开的 root）
  const [wsList, setWsList] = useState<string[]>([]); // 已知 workspace（sessions 聚合）
  const [home, setHome] = useState("");
  const [wsOpen, setWsOpen] = useState(false);
  const [browsePath, setBrowsePath] = useState(root);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<any>(null);
  const [pickCustom, setPickCustom] = useState(false);
  const loadBrowse = useCallback((target: string) => {
    setLoading(true); setError(null);
    fetch(apiUrl("/api/cwd/browse"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ path: target }) })
      .then(async r => { const d = await r.json(); if(!r.ok || d.error) throw new Error(d.error||("HTTP "+r.status)); setData(d); setBrowsePath(d.path); })
      .catch(e => setError(e&&e.message?e.message:String(e)))
      .finally(()=>setLoading(false));
  }, []);
  useEffect(()=>{
    fetch(apiUrl("/api/home")).then(r=>r.json()).then(d=>{ if(d.home) setHome(d.home); }).catch(()=>{});
    fetch(apiUrl("/api/sessions"),{cache:"no-store"}).then(r=>r.json()).then(d=>{
      const ps = recentProjects(d.sessions||[]).map((p:any)=>p.root).filter(Boolean);
      const seen = new Set<string>(); const list: string[] = [];
      for (const p of [root, ...ps]) { if (!seen.has(p)) { seen.add(p); list.push(p); } }
      setWsList(list);
    }).catch(()=>{});
    loadBrowse(root);
  }, []);
  const switchWs = (p: string) => { setWs(p); setWsOpen(false); loadBrowse(p); };
  const dirs = (data && data.directories) || []; const drives = data && data.drives;
  const doMove = async ()=>{
    if (busy || !browsePath) return;
    setBusy(true); setMsg(null);
    try {
      const r = await fetch(apiUrl(isCopy ? "/api/extensions/aiti-folder/copy" : "/api/extensions/aiti-folder/move"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ path, targetDir: browsePath }) });
      const d = await r.json().catch(()=>({}));
      if (!r.ok || !d.ok) setMsg({ err: d.error || ("HTTP "+r.status) });
      else { onMoved(d.path); onClose(); }
    } catch(e:any){ setMsg({ err: e&&e.message?e.message:String(e) }); }
    finally { setBusy(false); }
  };
  const rowStyle: Record<string, any> = { display:"flex", alignItems:"center", gap:8, width:"100%", padding:"0 12px", height:26, border:"none", background:"transparent", color:"var(--text)", cursor:"pointer", textAlign:"left", fontSize:12 };
  return (
    <div onClick={(e)=>{ if(e.target===e.currentTarget && !busy) onClose(); }} style={{ position:"fixed", inset:0, zIndex:520, background:"rgba(0,0,0,0.35)", display:"flex", alignItems:"center", justifyContent:"center" }}>
      <div style={{ width:"min(540px,92vw)", maxHeight:"82vh", display:"flex", flexDirection:"column", background:"var(--bg-panel)", border:"1px solid var(--border)", borderRadius:10, boxShadow:"0 12px 40px rgba(0,0,0,0.3)", overflow:"hidden" }}>
        {/* 标题 */}
        <div style={{ display:"flex", alignItems:"center", gap:8, padding:"8px 12px", borderBottom:"1px solid var(--border)", background:"var(--bg)", flexShrink:0 }}>
          <span style={{ fontSize:13, fontWeight:600, color:"var(--text)" }}>{tt(isCopy ? "files.copyToTitle" : "files.moveTitle")}</span>
          <span style={{ flex:1, minWidth:0, fontFamily:"var(--font-mono,ui-monospace,monospace)", fontSize:12, color:"var(--text-dim)", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }} title={path}>{srcName}</span>
          <button onClick={()=>{ if(!busy) onClose(); }} title={tt("i18n.close")} style={{ height:26, padding:"0 10px", border:"1px solid var(--border)", borderRadius:5, background:"var(--bg-panel)", color:"var(--text)", cursor:"pointer", fontSize:12, flexShrink:0 }}>✕</button>
        </div>
        {/* 一级：workspace 选择（默认当前打开的 workspace；点下拉换其它 workspace） */}
        <div style={{ position:"relative", display:"flex", alignItems:"center", gap:6, padding:"6px 12px", borderBottom:"1px solid var(--border)", background:"var(--bg)", flexShrink:0 }}>
          <span style={{ fontSize:11, color:"var(--text-dim,#888)", fontWeight:600, flexShrink:0 }}>{tt("files.moveWorkspace")}</span>
          <button type="button" onClick={()=>setWsOpen(v=>!v)} title={ws} style={{ flex:1, minWidth:0, display:"flex", alignItems:"center", gap:6, padding:"5px 8px", background:"var(--bg-hover)", border:"1px solid var(--border)", borderRadius:5, cursor:"pointer", fontSize:12, fontFamily:"var(--font-mono,ui-monospace,monospace)", color:"var(--text)", overflow:"hidden" }}>
            <span style={{ flex:1, minWidth:0, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{displayCwd(ws, home)}</span>
            <CaretIcon />
          </button>
          {wsOpen ? (
            <div style={{ position:"absolute", top:"calc(100% + 4px)", left:12, right:12, zIndex:120, maxHeight:"min(44vh,300px)", overflowY:"auto", background:"var(--bg,#fff)", border:"1px solid var(--border,#d0d0d0)", borderRadius:8, boxShadow:"0 6px 20px rgba(0,0,0,0.15)", padding:4 }}>
              {wsList.map((p)=>{ const cur=p===ws; return (
                <button key={p} type="button" onClick={()=>switchWs(p)} title={p}
                  style={{ ...rowStyle, fontFamily:"var(--font-mono,ui-monospace,monospace)", color:cur?"var(--accent)":"var(--text)", fontWeight:cur?600:400 }}>
                  <FolderIcon open={false} />
                  <span style={{ flex:1, minWidth:0, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{displayCwd(p, home)}</span>
                  {cur ? <CheckIcon /> : null}
                </button>
              ); })}
              <button type="button" onClick={()=>{ setWsOpen(false); setPickCustom(true); }} style={rowStyle}>
                <svg width={10} height={10} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth={1.1} strokeLinecap="round" style={{flexShrink:0}}><line x1="5" y1="1" x2="5" y2="9"/><line x1="1" y1="5" x2="9" y2="5"/></svg>
                <span style={{ fontSize:12, color:"var(--text-dim)" }}>{tt("sidebar.customPath")}</span>
              </button>
            </div>
          ) : null}
        </div>
        {/* 二级：目录浏览（在所选 workspace 内导航，当前目录=目标） */}
        <div style={{ display:"flex", alignItems:"center", gap:6, padding:"6px 12px", borderBottom:"1px solid var(--border)", flexShrink:0, fontSize:12, color:"var(--text-muted)", fontFamily:"var(--font-mono)", overflowX:"auto", whiteSpace:"nowrap" }}>
          {(data && data.parentPath!=null) ? <button onClick={()=>loadBrowse(data.parentPath)} title={tt("files.parentDir")} style={{ height:22, padding:"0 6px", border:"1px solid var(--border)", borderRadius:4, background:"var(--bg-panel)", color:"var(--text-muted)", cursor:"pointer", fontSize:12, flexShrink:0, display:"inline-flex", alignItems:"center" }}><MiArrowUp size={12} /></button> : null}
          <span title={browsePath} style={{ overflow:"hidden", textOverflow:"ellipsis" }}>{browsePath||"/"}</span>
        </div>
        <div style={{ flex:1, overflowY:"auto", padding:"4px 0" }}>
          {loading ? <div style={{ padding:"12px", fontSize:12, color:"var(--text-dim)" }}>{tt("files.loading")}</div> : null}
          {error ? <div style={{ padding:"12px", fontSize:12, color:"var(--danger, #f87171)" }}>{error}</div> : null}
          {(!loading && !error && drives && drives.length>0) ? drives.map((d:any)=> <button key={d.path} onClick={()=>loadBrowse(d.path)} style={rowStyle}><FolderIcon open={false} /><span style={{fontSize:12}}>{d.name}</span></button>) : null}
          {(!loading && !error && dirs.length===0 && (!drives||drives.length===0)) ? <div style={{ padding:"12px", fontSize:12, color:"var(--text-dim)" }}>{tt("files.noSubdirs")}</div> : null}
          {(!loading && !error) ? dirs.map((d:any)=> (
            <button key={d.path} onClick={()=>loadBrowse(d.path)} title={d.path} style={rowStyle}>
              <FolderIcon open={false} />
              <span style={{ flex:1, fontSize:12, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{middleEllipsisName(d.name, 24)}</span>
              <span style={{fontSize:10,color:"var(--text-dim)"}}>→</span>
            </button>
          )) : null}
        </div>
        {/* 底部：目标路径 + 操作 */}
        <div style={{ display:"flex", flexDirection:"column", gap:6, padding:"8px 12px", borderTop:"1px solid var(--border)", background:"var(--bg)", flexShrink:0 }}>
          {msg ? <div style={{ fontSize:11, color: msg.err?"var(--danger, #f87171)":"var(--ok, #4ade80)" }}>{msg.err||msg.ok}</div> : null}
          <div style={{ display:"flex", alignItems:"center", gap:8 }}>
            <span style={{ flex:1, minWidth:0, fontFamily:"var(--font-mono,ui-monospace,monospace)", fontSize:11, color:"var(--text-dim,#888)", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }} title={browsePath}>→ {tt("files.moveTarget")}: {browsePath||"/"}</span>
            <button onClick={()=>{ if(!busy) onClose(); }} style={{ height:28, padding:"0 12px", border:"1px solid var(--border)", borderRadius:5, background:"var(--bg-panel)", color:"var(--text)", cursor:"pointer", fontSize:12 }}>{tt("files.cancel")}</button>
            <button onClick={()=>void doMove()} disabled={busy||!browsePath} style={{ height:28, padding:"0 12px", border:"none", borderRadius:5, background:"var(--accent,#4f8ef7)", color:"#fff", cursor:busy?"default":"pointer", fontSize:12, fontWeight:600, opacity:(busy||!browsePath)?0.6:1 }}>{busy?"…":tt(isCopy ? "files.copyHere" : "files.moveHere")}</button>
          </div>
        </div>
      </div>
      {pickCustom ? <DirectoryPicker initialPath={ws} onSelect={(p)=>{ setPickCustom(false); switchWs(p); }} onCancel={()=>setPickCustom(false)} /> : null}
    </div>
  );
}

// ── 独立窗口打开（pi-web /viewer 路由：只含文件查看器的浏览器窗口）──
// 换票+握手+窗口尺寸收敛在 _shared/open-viewer-window（aiti-editor 与 aiti-folder 同用）。
// 注意不能带 noopener——子窗需要 window.opener 发握手（同源可信）。
function openNewWindow(kind: "file" | "folder", p: string, winCwd?: string) {
  openViewerWindow(apiUrl, { path: p, kind, cwd: winCwd });
}

// ── 打开终端：独立查看窗（有 opener）→ postMessage 请主窗口的 aiti-cmd 代开，等回执；
// 主窗口优先宿主 pi-web.ui.onOpenTerminal（右侧工作区终端 tab，同 cwd 复用已开 tab；AppShell 单一入口）；
// 服务缺席再查 __aitiCmd（遗留兜底）；都没有回退服务端 open-terminal（桌面环境弹系统终端窗）。
// CWD=文件夹自身；选中文件=父目录（服务端判定）。返回错误文案，null=成功。
export async function openTerminal(p: string, name?: string): Promise<string | null> {
  // 独立查看窗判定在前（有 opener = 非主窗口）：请主窗口（opener）的 aiti-cmd 代开，等回执。
  const openerWin: any = (window as any).opener;
  if (openerWin && !openerWin.closed) {
    return new Promise((resolve) => {
      const reqId = "ot-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
      const shellName = name || lastSeg(p) || "bash";
      const onMsg = (ev: MessageEvent) => {
        if (ev.origin !== location.origin || ev.source !== openerWin) return;
        const m: any = ev.data;
        if (!m || m.source !== "aiti-cmd" || m.type !== "open-shell-result" || m.reqId !== reqId) return;
        window.removeEventListener("message", onMsg);
        resolve(m.ok ? null : (m.error || ct("files.openTerminalFailed")));
      };
      window.addEventListener("message", onMsg);
      try {
        openerWin.postMessage({ source: "aiti-ext", type: "open-shell", reqId, cwd: p, name: shellName }, location.origin);
      } catch (e:any) {
        window.removeEventListener("message", onMsg);
        resolve(e && e.message ? e.message : String(e));
        return;
      }
      setTimeout(() => { window.removeEventListener("message", onMsg); resolve(ct("files.mainWindowNoResponse")); }, 4000);
    });
  }
  // 主窗口：宿主统一入口（右侧工作区终端 tab；同 cwd 复用已开 tab，AppShell 单一入口防双开）。
  // onOpenTerminal(cwd, forceNew?) 为 void 无回执，调用即成功。
  // ⚠ __aitiCmd 全局已被宿主废弃（aiti-cmd 懒加载 v2 不再注入，实测恒 undefined）；
  // 掉到服务端回退会在「服务器」桌面弹终端窗，远程访问时用户不可见（曾表现为「点开终端失效」）。
  try {
    const hostUi = extSvc<{ get?: (name: string) => unknown }>("pi-web.ui");
    const open = hostUi?.get?.("onOpenTerminal") as ((cwd: string, forceNew?: boolean) => void) | undefined;
    if (typeof open === "function") { open(p); return null; }
  } catch { /* 服务缺席——走后续回退 */ }
  const bridge = (window as any).__aitiCmd;
  if (bridge && typeof bridge.openShell === "function") {
    const r = await bridge.openShell(p, name || lastSeg(p) || "bash");
    return r && r.ok ? null : (r && r.error) || ct("files.openTerminalFailed");
  }
  try {
    const r = await fetch(apiUrl("/api/extensions/aiti-folder/open-terminal"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ path: p }) });
    const d: any = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) return (d && d.error) || "HTTP " + r.status;
    return null;
  } catch (e:any) {
    return e && e.message ? e.message : String(e);
  }
}
// ── Open in the OS file manager: a directory opens itself; an entry opens its folder with the
// entry selected (Windows /select, · macOS -R; Linux has no select verb) ──
// Only the server can raise that window (the browser has no such API), so this calls the
// extension's own endpoint. The host's /api/open-in-explorer is not used on purpose: it decides
// availability by a loopback Host, so behind a reverse proxy (Host stays the public origin) it answers
// 403 "remote" — i.e. nothing happens on the usual access path.
// Returns the error text, or null on success.
export async function openInFileManager(p: string): Promise<string | null> {
  try {
    const r = await fetch(apiUrl("/api/extensions/aiti-folder/open-in-file-manager"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ path: p }) });
    const d: any = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) return (d && d.error) || "HTTP " + r.status;
    return null;
  } catch (e:any) {
    return e && e.message ? e.message : String(e);
  }
}
function NewWindowIcon() {
  return <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>;
}
// ── 审核之眼（Git Review 统一图标）──
// 线稿 = aiti-git-review extman 注册的 icon.svg（feather eye），与聊天窗工具条/编辑器菜单
// 的 GrEyeIcon 同一形状（aiti-git-review/client/src/git-review-app.tsx 导出同款）。勿单改此处形状。
function GrEyeIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

// 开放点数据/注册已抽到 ./folder-actions（拆包共享模块——与薄入口同实例，见该文件头）
import { folderActions } from "./folder-actions";
import { buildRowMeta, formatFileSize } from "./file-meta";

// ── 目录行「+」菜单：对该目录新建文件/文件夹、上传文件/文件夹（目标=该目录，非根）。──
// 菜单用 fixed 视口定位（树容器 overflow 滚动会裁剪 absolute 弹层）；hovered 传入以在
// 菜单打开后鼠标移出时保持渲染（否则 onMouseLeave 卸载弹层）。
function DirOpsMenu(props: { dir: string; hovered: boolean; onChanged: (dir: string) => void; onRefresh?: () => void; onOpenFile?: (p: string) => void; onOpenFolder?: (p: string, name?: string) => void; onAtMention?: (rel: string, b: boolean) => void; onTrash?: (o: { path: string; name: string; isDir: boolean }) => void; t: TFn; root: string; cwd: string; /** Git Review scope: nested-repo rows pass their own dir (plan §3.5); default = open root */ gitScope?: string; anchor?: { x: number; y: number } | null; onAnchorConsumed?: () => void; onOpenChange?: (open: boolean) => void }) {
  const { dir, hovered, onChanged, onRefresh, onOpenFile, onAtMention, onTrash, t: tt, root, cwd, gitScope } = props;
  const [open, setOpen] = useState(false);
  const onOpenChange = props.onOpenChange;
  useEffect(() => { onOpenChange?.(open); }, [open, onOpenChange]);
  const [kind, setKind] = useState<string | null>(null); // "file" | "folder" | null
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<any>(null);
  const [renameMode, setRenameMode] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const opsRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null), dirRef = useRef<HTMLInputElement | null>(null);
  // Right-click on the row: the same menu, anchored at the pointer.
  useEffect(() => {
    const a = props.anchor;
    if (!a) return;
    const menuWidth = 230, mh = 400;
    const left = Math.max(8, Math.min(a.x, window.innerWidth - menuWidth - 8));
    const overflowDown = a.y + 4 + mh > window.innerHeight;
    const overflowUp = a.y - mh - 4 < 0;
    const top = overflowDown && !overflowUp ? Math.max(8, a.y - mh - 4) : overflowDown && overflowUp ? 8 : a.y + 4;
    const zf = opsRef.current ? zoomFactorOf(opsRef.current) : 1;
    setPos({ left: left / zf, top: top / zf });
    setOpen(true);
    props.onAnchorConsumed?.();
  }, [props.anchor]);
  useEffect(()=>{ if(!open) return; const h=(e:any)=>{ if(!(e.target as Element).closest?.("[data-dirops]")) setOpen(false); }; const w=()=>setOpen(false); document.addEventListener("mousedown",h); document.addEventListener("wheel", w, {passive:true} as any); return ()=>{ document.removeEventListener("mousedown",h); document.removeEventListener("wheel", w); }; }, [open]);
  const doCreate = async ()=>{
    const n = name.trim(); if(!n||!kind||busy) return;
    const endpoint = kind==="file" ? "/api/extensions/aiti-folder/create-file" : "/api/extensions/aiti-folder/create-folder";
    setBusy(true);
    try{
      const r = await fetch(apiUrl(endpoint), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ dir, name:n }) });
      const d = await r.json().catch(()=>({}));
      if(!r.ok || !d.ok) setMsg({err: d.error || ("HTTP "+r.status)});
      else {
        setMsg({ok: (kind==="file"?tt("files.newFile"):tt("files.newFolder"))+" ✓"});
        setOpen(false); setKind(null); setName(""); setPos(null);
        onChanged?.(dir);
        if(kind==="file" && d.path && onOpenFile) onOpenFile(d.path);
      }
    }catch(e:any){ setMsg({err: e&&e.message?e.message:String(e)}); }
    finally{ setBusy(false); }
  };
  const doUpload = async (ev: any, isDirUpload: boolean)=>{
    const files = Array.from(ev.target.files||[]); ev.target.value="";
    if(files.length===0||busy) return;
    setBusy(true); setMsg(null);
    try{
      if(isDirUpload){
        const fd = new FormData(); fd.append("dir", dir);
        for(const f of files as any[]){ const rel=(f.webkitRelativePath||f.name||"").replace(/\\/g,"/"); fd.append("files", f, rel||f.name); }
        const r = await fetch(apiUrl("/api/extensions/aiti-folder/upload-tree"), { method:"POST", body:fd });
        const d = await r.json().catch(()=>({}));
        if(!r.ok || !d.ok) setMsg({err: d.error||("HTTP "+r.status)});
        else { setMsg({ok: ct("files.uploadSummary", { up: (d.uploaded||[]).length, skip: (d.skipped||[]).length })}); setOpen(false); onChanged?.(dir); }
      } else {
        const fd = new FormData(); fd.append("directory", dir); (files as any[]).forEach(f=>fd.append("files", f, f.name));
        const r = await fetch(apiUrl("/api/files/upload?conflict=skip"), { method:"POST", body:fd });
        const d = await r.json().catch(()=>({}));
        if(!r.ok && !d.conflicts) setMsg({err: d.error||("HTTP "+r.status)});
        else { setMsg({ok: ct("files.uploadSummary", { up: (d.uploaded||[]).length, skip: (d.skipped||[]).length })}); setOpen(false); onChanged?.(dir); }
      }
    }catch(e:any){ setMsg({err: e&&e.message?e.message:String(e)}); }
    finally{ setBusy(false); }
  };
  const doAt = ()=>{ if(!onAtMention) return; onAtMention(relTo(dir,cwd),false); setOpen(false); };
  // 复制路径（绝对路径）：菜单保持开，反馈写菜单底部 msg 行
  const doCopyPath = ()=>{ void copyText(dir).then((ok)=>{ if (ok) setMsg({ok: tt("files.copyDone")}); else setMsg({err: tt("files.copyFailed")}); }); };
  const doTrash = ()=>{ if(!onTrash) return; onTrash({path:dir, name:lastSeg(dir)!, isDir:true}); setOpen(false); };
  const doDownload = async ()=>{ try{
    // 两步下载：POST 换票据（路径不进 URL，避免落入隧道/代理 access log）→ 带 ticket 的 GET 流式下载
    const r = await fetch(apiUrl("/api/extensions/aiti-folder/archive-ticket"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ path: dir }) });
    const d = await r.json().catch(()=>({} as any));
    if (!r.ok || !d.ok || !d.ticket) { setMsg({err:d.error||("HTTP "+r.status)}); setOpen(false); return; }
    const a=document.createElement("a"); a.href=apiUrl("/api/extensions/aiti-folder/archive?ticket="+encodeURIComponent(d.ticket)); a.download=lastSeg(dir)+".tar.gz"; a.click(); }catch(_){/* noop */} setOpen(false); };
  const doRename = ()=>{ setRenameMode(true); setRenameName(lastSeg(dir)||""); };
  const doRenameDir = async ()=>{ const n=renameName.trim(); if(!n||!renameMode||busy) return; setBusy(true); try{ const r=await fetch(apiUrl("/api/extensions/aiti-folder/rename"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({path:dir,newName:n})}); const d=await r.json().catch(()=>({})); if(!r.ok||!d.ok) setMsg({err:d.error||("HTTP "+r.status)}); else{ setMsg({ok:(tt("files.renameSuccess") as string)||"✓"}); setRenameMode(false); setRenameName(""); setOpen(false); onChanged?.(dir); } }catch(e:any){ setMsg({err:e&&e.message?e.message:String(e)}); }finally{ setBusy(false); } };
  // "@ to new session": absolute-path mention (relative mentions are unreliable across workspaces;
  // empty relTo(root,cwd) used to drop the path) writes the pending composer prefill, then switches
  // to the new-session page (host ChatInput consumes it after mount; no auto-send).
  // Always keeps the current CWD (the user can switch the workspace on the new-session page).
  const doAtNew = async ()=>{ try{
    const p = dir + "/";
    const text = buildAtText(p);
    await openNewSessionWithExtSvc({ text, targetDir: dir, targetPath: dir, currentCwd: cwd, apiUrl, extSvc });
  }catch{/* noop */} setOpen(false); };
  const [infoOpen, setInfoOpen] = useState(false);
  // 移动/复制弹窗：null=关，"move"/"copy"=弹窗模式（共用 TransferDialog）
  const [transfer, setTransfer] = useState<null | "move" | "copy">(null);
  const toggle = (e: any)=>{
    e.stopPropagation();
    if(open){ setOpen(false); return; }
    const r = e.currentTarget.getBoundingClientRect();
    // 菜单固定视口定位：left 夹在视口内；底部空间不足时向上翻转，避免被屏幕裁掉。
    // 估算菜单高度：4 图标排 + 6 文字行 + Git + 5 分隔线 + padding + msg 行 + 输入框态更高。
    // 写得稍大一些（400）确保翻转判断不会被低估值误导；翻转后顶部也不够就贴顶。
    const mh = 400;
    const menuWidth = 230;
    const left = Math.max(8, Math.min(r.right - menuWidth, window.innerWidth - menuWidth - 8));
    const overflowDown = r.bottom + 4 + mh > window.innerHeight;
    const overflowUp = r.top - mh - 4 < 0;
    let top: number;
    if (overflowDown && !overflowUp) {
      // 翻转向上
      top = Math.max(8, r.top - mh - 4);
    } else if (overflowDown && overflowUp) {
      // 上下都不够：贴顶，给用户滚动的余地（菜单高度超出视口本身就极少见）
      top = 8;
    } else {
      top = r.bottom + 4;
    }
    // Panel UI scale (zoomed panel containers): viewport-space estimates must be
    // divided back before being written as insets (see popup-anchor.zoomFactorOf).
    const zoomFactor = zoomFactorOf(e.currentTarget);
    setPos({ left: left / zoomFactor, top: top / zoomFactor });
    setOpen(true);
  };
  const visible = hovered || open || !!transfer;
  return (
    <div ref={opsRef} data-dirops={1} onClick={e=>e.stopPropagation()} style={{ position:"absolute", right:4, top:1, zIndex:40, display: visible?undefined:"none" }}>
      <button type="button" onClick={toggle} title={tt("files.rename")+" / "+tt("files.insertPath")+" / "+tt("files.download")+" / "+tt("files.trash")+" / "+tt("files.newFile")}
        style={{ width:24, height:22, padding:0, display:"flex", alignItems:"center", justifyContent:"center", border:"1px solid var(--border)", borderRadius:4, background: open?"var(--bg-selected)":"var(--bg-panel)", color: open?"var(--accent)":"var(--text-dim)", cursor:"pointer", fontSize:14, fontWeight:700, lineHeight:1, transition:"color 0.12s, background 0.12s" }}>⋮</button>
      {open ? (
        <div onContextMenu={stopMenuContextMenu} style={{ position:"fixed", left:pos!.left, top:pos!.top, zIndex:400, minWidth:220, padding:6, background:"var(--bg,#fff)", border:"1px solid var(--border,#d0d0d0)", borderRadius:10, boxShadow:"0 4px 12px rgba(0,0,0,0.15)", fontSize:12, display:"flex", flexDirection:"column", gap:2 }}>
          {kind ? (
            <div style={{display:"flex",flexDirection:"column",gap:6,padding:"2px 2px 4px"}}>
              <div style={{fontSize:11,color:"var(--text-dim,#888)",fontWeight:600}}>{kind==="file"?tt("files.newFile"):tt("files.newFolder")}</div>
              <input autoFocus value={name} onChange={e=>setName(e.target.value)} onKeyDown={e=>{ if(e.key==="Enter") void doCreate(); if(e.key==="Escape") setKind(null); }} placeholder={tt("files.namePlaceholderFile")}
                style={{width:"100%",boxSizing:"border-box",fontSize:12,fontFamily:"var(--font-mono,ui-monospace,monospace)",padding:"5px 8px",border:"1px solid var(--border,#d0d0d0)",borderRadius:5,outline:"none",background:"var(--bg,#fff)",color:"var(--text,#222)"}} />
              <div style={{display:"flex",gap:6,justifyContent:"flex-end"}}>
                <button type="button" onClick={()=>setKind(null)} style={{...createBtnStyle,background:"transparent",border:"1px solid var(--border,#d0d0d0)",color:"var(--text,#222)"}}>{tt("files.cancel")}</button>
                <button type="button" onClick={()=>void doCreate()} disabled={!name.trim()||busy} style={{...createBtnStyle,background:"var(--accent,#4f8ef7)",color:"#fff",border:"none",opacity:!name.trim()||busy?0.5:1}}>{busy?"…":tt("files.create")}</button>
              </div>
            </div>
          ) : (renameMode ? (
            <div style={{display:"flex",flexDirection:"column",gap:6,padding:"2px 2px 4px"}}>
              <div style={{fontSize:11,color:"var(--text-dim,#888)",fontWeight:600}}>{tt("files.rename")}</div>
              <input autoFocus value={renameName} onChange={e=>setRenameName(e.target.value)} onKeyDown={e=>{ if(e.key==="Enter") void doRenameDir(); if(e.key==="Escape") setRenameMode(false); }} placeholder={(tt("files.renamePlaceholder") as string)||"New name"}
                style={{width:"100%",boxSizing:"border-box",fontSize:12,fontFamily:"var(--font-mono,ui-monospace,monospace)",padding:"5px 8px",border:"1px solid var(--border,#d0d0d0)",borderRadius:5,outline:"none",background:"var(--bg,#fff)",color:"var(--text,#222)"}} />
              <div style={{display:"flex",gap:6,justifyContent:"flex-end"}}>
                <button type="button" onClick={()=>setRenameMode(false)} style={{...createBtnStyle,background:"transparent",border:"1px solid var(--border,#d0d0d0)",color:"var(--text,#222)"}}>{tt("files.cancel")}</button>
                <button type="button" onClick={()=>void doRenameDir()} disabled={!renameName.trim()||busy} style={{...createBtnStyle,background:"var(--accent,#4f8ef7)",color:"#fff",border:"none",opacity:!renameName.trim()||busy?0.5:1}}>{busy?"…":tt("files.confirm")}</button>
              </div>
            </div>
          ) : [
            // ── 浏览/窗口排（2026-11-24 菜单单行化，方案 docs/aiti-menu-single-row-plan.md §3.1/§5.1）──
            menuActionRow("row-browse", tt("files.menuBrowse"), [
              { key:"rf", title: tt("files.refresh"), icon:<MiRefresh/>, onClick: ()=>{ setOpen(false); onRefresh && onRefresh(); } },
              // 不关菜单：EntryInfoModal 挂本组件内，受 visible=hovered||open 控制（保真契约 §5.1#4）
              { key:"info", title: tt("files.entryInfo"), icon:<MiInfo/>, onClick: ()=>setInfoOpen(true) },
            ]),
            menuActionRow("row-window", tt("files.menuWindow"), [
              { key:"nw", title: tt("files.openNewWindow"), icon:<NewWindowIcon/>, onClick: ()=>{ setOpen(false); openNewWindow("folder", dir); } },
              { key:"ot", title: tt("files.openTerminal"), icon:<TerminalIcon/>, onClick: ()=>{ setOpen(false); void openTerminal(dir).then(err=>{ if (err) setMsg({ err }); }); } },
              { key:"fm", title: tt("files.openInFileManager"), icon:<MiFolderOpen/>, onClick: ()=>{ setOpen(false); void openInFileManager(dir).then(err=>{ if (err) setMsg({ err }); }); } },
            ]),
            // ── 路径引用（特色区置顶）──
            menuSep("s-ref"),
            onAtMention ? menuItem(<MiAt/>, tt("files.insertPath"), doAt, "at") : null,
            menuItem(<MiCopy/>, tt("files.copyPath"), doCopyPath, "cp"),
            menuItem(<MiAt/>, tt("files.atNewSession"), doAtNew, "atn"),
            // ── Git（特色第二段）──
            root ? menuSep("s-git") : null,
            root ? (
              <button type="button" key="gr" onClick={(e)=>{e.stopPropagation();setOpen(false);void openGitReview({ kind: "directory", path: gitScope || root });}} style={{display:"flex",alignItems:"center",gap:6,width:"100%",padding:"5px 10px",border:"none",background:"transparent",color:"var(--accent)",cursor:"pointer",textAlign:"left",fontSize:12,borderRadius:6,whiteSpace:"nowrap"}}>
                <GrEyeIcon size={13} />
                Git Review
              </button>
            ) : null,
            // ── 新建 / 上传（图标排，惯例位）──
            menuSep("s-new"),
            menuActionRow("row-new", tt("files.menuCreate"), [
              { key:"nf", title: tt("files.newFile"), icon:<MiFilePlus/>, onClick: ()=>{ setKind("file"); setName(""); } },
              { key:"nd", title: tt("files.newFolder"), icon:<MiFolderPlus/>, onClick: ()=>{ setKind("folder"); setName(""); } },
              { key:"uf", title: tt("files.uploadFile"), icon:<MiUpload/>, onClick: ()=>{ setOpen(false); if(fileRef.current) fileRef.current.click(); } },
              { key:"ud", title: tt("files.uploadFolder"), icon:<MiFolderUp/>, onClick: ()=>{ setOpen(false); if(dirRef.current) dirRef.current.click(); } },
            ]),
            // ── 整理（图标排 + 文字行；回收站条件 onTrash）──
            menuSep("s-org"),
            menuActionRow("row-org", tt("files.menuOrganize"), [
              { key:"rn", title: tt("files.rename"), icon:<MiPencil/>, onClick: doRename },
              ...(onTrash ? [{ key:"tr", title: tt("files.trash"), icon:<MiTrash/>, onClick: doTrash }] : []),
            ]),
            menuItem(<MiMove/>, tt("files.move"), ()=>{ setTransfer("move"); }, "mv"),
            menuItem(<MiCopyTo/>, tt("files.copyTo"), ()=>{ setTransfer("copy"); }, "cpto"),
            // ── 导出 ──
            menuSep("s-exp"),
            menuItem(<MiDownload/>, tt("files.download"), doDownload, "dl"),
          ])}
          {msg ? <div style={{fontSize:10,color:msg.err?"var(--danger, #f87171)":"var(--ok, #4ade80)",padding:"2px 4px"}}>{msg.err?msg.err:(msg.ok||"")}</div> : null}
        </div>
      ) : null}
      <input ref={fileRef} type="file" multiple hidden onChange={e=>void doUpload(e,false)} />
      <input ref={dirRef} type="file" multiple hidden {...({ webkitdirectory: "" } as any)} onChange={e=>void doUpload(e,true)} />
      {infoOpen ? <EntryInfoModal path={dir} onClose={()=>{ setInfoOpen(false); setOpen(false); }} t={tt} onOpenFolder={props.onOpenFolder} /> : null}
      {transfer ? <TransferDialog path={dir} cwd={cwd} root={root} mode={transfer} t={tt} onClose={()=>{ setTransfer(null); }} onMoved={(newPath)=>{ setTransfer(null); setOpen(false); onChanged?.(dir); }} /> : null}
    </div>
  );
}

// ── 文件行操作区（与文件夹 DirOpsMenu 同款：大屏悬停显示操作按钮；小屏无悬停→点击后部等效悬停，
// 再点「+」展开菜单。点击文件名仍开文件；点击操作区不冒泡到行）。
function FileOpsMenu(props: { filePath: string; cwd: string; root: string; onOpenFile?: (p: string) => void; onOpenFolder?: (p: string, name?: string) => void; onAtMention?: (rel: string, b: boolean) => void; onTrash?: (o: { path: string; name: string; isDir: boolean }) => void; hovered: boolean; t: TFn; onRefresh?: (p?: string) => void; gitIgnore?: (() => void) | null; /** true = render the ⋮ entry only (quick @/trash/download buttons hidden — change rows and git buttons are mutually exclusive to avoid squeeze) */ quickOnly?: boolean; /** change-row: omit Rename/Download; when missing (D badge) only path + git actions stay */ changed?: boolean; /** change-row git context: when provided the ⋮ menu renders the Git group (stage/diff/discard/gitignore) */ staged?: boolean; gitOp?: (kind: "stage" | "unstage" | "discard", rel: string) => void; /** discard confirm goes through the in-page dialog (host FolderBrowser requestDiscard) */ onRequestDiscard?: (o: { title: string; message: string; run: () => void }) => void; /** Git Review scope（嵌套仓库内文件=嵌套目录；默认=打开的根） */ gitScope?: string; /** the entry is a directory (a git status row for a nested repo): file-only actions hide, trash/terminal act on the folder */ isDir?: boolean; /** the entry is already gone per git status (D badge): hide the trash action */ missing?: boolean; anchor?: { x: number; y: number } | null; onAnchorConsumed?: () => void; onOpenChange?: (open: boolean) => void }) {
  const { filePath, cwd, root, onOpenFile, onAtMention, onTrash, hovered, t: tt, onRefresh, gitIgnore, quickOnly, changed, staged, gitOp, onRequestDiscard, gitScope, isDir, missing } = props;
  const gone = !!changed && !!missing;
  const showOrganize = !gone && (!changed || (!!onTrash && !missing));
  const showDownload = !changed && !isDir && !missing;
  const [open, setOpen] = useState(false); const [pos, setPos] = useState<{left:number;top:number}|null>(null);
  const opsRef = useRef<HTMLDivElement | null>(null);
  const onOpenChange = props.onOpenChange;
  useEffect(() => { onOpenChange?.(open); }, [open, onOpenChange]);
  // Right-click on the row: the same menu, anchored at the pointer.
  useEffect(() => {
    const a = props.anchor;
    if (!a) return;
    const menuWidth = 230, mh = 360;
    const left = Math.max(8, Math.min(a.x, window.innerWidth - menuWidth - 8));
    const overflowDown = a.y + 4 + mh > window.innerHeight;
    const overflowUp = a.y - mh - 4 < 0;
    const top = overflowDown && !overflowUp ? Math.max(8, a.y - mh - 4) : overflowDown && overflowUp ? 8 : a.y + 4;
    const zf = opsRef.current ? zoomFactorOf(opsRef.current) : 1;
    setPos({ left: left / zf, top: top / zf });
    setOpen(true);
    props.onAnchorConsumed?.();
  }, [props.anchor]);
  const [renameMode, setRenameMode] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [msg, setMsg] = useState<any>(null);
  useEffect(()=>{ if(!open) return; const h=(e:any)=>{ if(!(e.target as Element).closest?.("[data-fileops]")) setOpen(false); }; const w=()=>setOpen(false); document.addEventListener("mousedown",h); document.addEventListener("wheel",w,{passive:true} as any); return ()=>{ document.removeEventListener("mousedown",h); document.removeEventListener("wheel",w); }; }, [open]);
  const toggle = (e:any)=>{ e.stopPropagation(); if(open){ setOpen(false); return; }
    const r=e.currentTarget.getBoundingClientRect();
    // 菜单固定视口定位：left 夹在视口内；底部空间不足时向上翻转，避免被屏幕裁掉。
    // 估算菜单高度：3 图标排 + 6 文字行 + Git + 4 分隔线 + padding + gap + msg 行 ≈ 330，用 360 留 buffer。
    const mh=360; const menuWidth=230; const left=Math.max(8,Math.min(r.right-menuWidth,window.innerWidth-menuWidth-8)); const overflowDown=r.bottom+4+mh>window.innerHeight; const overflowUp=r.top-mh-4<0; let top: number;
    if(overflowDown&&!overflowUp) top=Math.max(8,r.top-mh-4);
    else if(overflowDown&&overflowUp) top=8;
    else top=r.bottom+4;
    const zf=zoomFactorOf(e.currentTarget); // panel UI scale: divide viewport-space back (popup-anchor.zoomFactorOf)
    setPos({left:left/zf,top:top/zf}); setOpen(true); };
  const handleAt = ()=>{ if(!onAtMention) return; onAtMention(relTo(filePath,cwd),false); setOpen(false); };
  // 复制路径（绝对路径）：菜单保持开，反馈写菜单底部 msg 行
  const doCopyPath = ()=>{ void copyText(filePath).then((ok)=>{ if (ok) setMsg({ok: tt("files.copyDone")}); else setMsg({err: tt("files.copyFailed")}); }); };
  const handleTrash = ()=>{ if(!onTrash) return; onTrash({path:filePath, name:lastSeg(filePath)!, isDir:!!isDir}); setOpen(false); };
  const doDownload = ()=>{ try{
    // 两步下载：POST 换票据（路径不进 URL，避免落入隧道/代理 access log）→ 带 ticket 的 GET 流式下载
    fetch(apiUrl("/api/files/ticket"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({path:filePath})})
      .then(r=>r.json()).then(d=>{ if(!d.ticket) throw new Error(d.error||"no ticket");
        const a=document.createElement("a"); a.href=apiUrl("/api/files/_t/"+encodeURIComponent(d.ticket)); a.download=lastSeg(filePath)!; document.body.appendChild(a); a.click(); a.remove(); })
      .catch(()=>{});
  }catch(_){/* noop */} onRefresh && onRefresh(); setOpen(false); };
  const doRename = ()=>{ setRenameMode(true); setRenameName(lastSeg(filePath)||""); };
  // "@ to new session": absolute-path mention (same as DirOpsMenu); always keeps the current CWD
  // (targetDir = the file's directory only as fallback when no current CWD is known).
  const doAtNew = async ()=>{ try{
    const rel = filePath;
    const text = buildAtText(rel);
    const targetDir = isDir ? filePath : (filePath.slice(0, filePath.lastIndexOf("/")) || root);
    await openNewSessionWithExtSvc({ text, targetDir, targetPath: filePath, currentCwd: cwd, apiUrl, extSvc });
  }catch{/* noop */} setOpen(false); };
  const [infoOpen, setInfoOpen] = useState(false);
  // 移动/复制弹窗：null=关，"move"/"copy"=弹窗模式（共用 TransferDialog）
  const [transfer, setTransfer] = useState<null | "move" | "copy">(null);
  const doRenameFile = async ()=>{ const n=renameName.trim(); if(!n||!renameMode) return; try{ const r=await fetch(apiUrl("/api/extensions/aiti-folder/rename"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({path:filePath,newName:n})}); const d=await r.json().catch(()=>({})); if(!r.ok||!d.ok){ const em=String(d.error||("HTTP " + r.status)); if(/不存在/.test(em)){ setRenameMode(false); setRenameName(""); setOpen(false); onRefresh && onRefresh(); void uiAlert({ message: tt("files.goneRefreshed"), kind: "info" }); return; } void uiAlert({ message: em, kind: "error" }); return; } setRenameMode(false); setRenameName(""); setOpen(false); onRefresh && onRefresh(); }catch(e:any){ void uiAlert({ message: e && e.message ? e.message : String(e), kind: "error" }); } };
  const visible = hovered || open || !!transfer;
  return (
    <div ref={opsRef} data-fileops={1} onClick={e=>e.stopPropagation()} style={{ position:"absolute", right:4, top:1, display:"flex", alignItems:"center", gap:3, zIndex:40, visibility:visible?"visible":"hidden" }}>
      {!quickOnly && onAtMention ? <button onClick={e=>{e.stopPropagation(); handleAt();}} title={tt("files.insertPathTitle")} style={{ width:22, height:22, padding:0, display:"flex", alignItems:"center", justifyContent:"center", border:"1px solid var(--border)", borderRadius:4, background:"var(--bg-panel)", color:"var(--accent)", cursor:"pointer", fontSize:12, fontWeight:700, lineHeight:1, flexShrink:0 }}>@</button> : null}
      {!quickOnly && onTrash && !missing ? <button onClick={e=>{e.stopPropagation(); handleTrash();}} title={tt("files.trash")} style={{ width:22, height:22, padding:0, display:"flex", alignItems:"center", justifyContent:"center", border:"1px solid var(--border)", borderRadius:4, background:"var(--bg-panel)", color:"var(--danger, #ef4444)", cursor:"pointer", lineHeight:1, flexShrink:0 }}><MiTrash/></button> : null}
      {!quickOnly && !isDir ? <button onClick={()=>doDownload()} title={tt("files.download")} style={{ width:22, height:22, padding:0, display:"flex", alignItems:"center", justifyContent:"center", border:"1px solid var(--border)", borderRadius:4, background:"var(--bg-panel)", color:"var(--accent)", cursor:"pointer", fontSize:12, fontWeight:700, lineHeight:1, flexShrink:0 }}><MiDownload/></button> : null}
      <button onClick={toggle} title={tt("files.rename")+" / "+tt("files.download")+" / "+tt("files.insertPath")+" / "+tt("files.trash")} style={{ width:24, height:22, padding:0, display:"flex", alignItems:"center", justifyContent:"center", border:"1px solid var(--border)", borderRadius:4, background:open?"var(--bg-selected)":"var(--bg-panel)", color:open?"var(--accent)":"var(--text-dim)", cursor:"pointer", fontSize:14, fontWeight:700, lineHeight:1, flexShrink:0, transition:"color 0.12s, background 0.12s" }}>⋮</button>
      {open ? (
        <div onContextMenu={stopMenuContextMenu} style={{ position:"fixed", left:pos!.left, top:pos!.top, zIndex:400, minWidth:220, padding:6, background:"var(--bg,#fff)", border:"1px solid var(--border,#d0d0d0)", borderRadius:10, boxShadow:"0 4px 12px rgba(0,0,0,0.15)", fontSize:12, display:"flex", flexDirection:"column", gap:2 }}>
          {renameMode ? (
            <div key="ri" style={{display:"flex",flexDirection:"column",gap:6,padding:"2px 2px 4px"}}>
              <div style={{fontSize:11,color:"var(--text-dim,#888)",fontWeight:600}}>{tt("files.rename")}</div>
              <input autoFocus value={renameName} onChange={e=>setRenameName(e.target.value)} onKeyDown={e=>{ if(e.key==="Enter") void doRenameFile(); if(e.key==="Escape") setRenameMode(false); }} placeholder={(tt("files.renamePlaceholder") as string)||"New name"}
                style={{width:"100%",boxSizing:"border-box",fontSize:12,fontFamily:"var(--font-mono,ui-monospace,monospace)",padding:"5px 8px",border:"1px solid var(--border,#d0d0d0)",borderRadius:5,outline:"none",background:"var(--bg,#fff)",color:"var(--text,#222)"}} />
              <div style={{display:"flex",gap:6,justifyContent:"flex-end"}}>
                <button type="button" onClick={()=>setRenameMode(false)} style={{...createBtnStyle,background:"transparent",border:"1px solid var(--border,#d0d0d0)",color:"var(--text,#222)"}}>{tt("files.cancel")}</button>
                <button type="button" onClick={()=>void doRenameFile()} disabled={!renameName.trim()} style={{...createBtnStyle,background:"var(--accent,#4f8ef7)",color:"#fff",border:"none",opacity:!renameName.trim()?0.5:1}}>{tt("files.confirm")}</button>
              </div>
            </div>
          ) : [
            // ── 浏览/窗口排（2026-11-24 菜单单行化，方案 docs/aiti-menu-single-row-plan.md §3.2/§5.2）──
            gone ? null : menuActionRow("row-browse", tt("files.menuBrowse"), [
              // 不关菜单：EntryInfoModal 挂本组件内，受 visibility=hovered||open 控制（保真契约 §5.2#3）
              { key:"info", title: tt("files.entryInfo"), icon:<MiInfo/>, onClick: ()=>setInfoOpen(true) },
            ]),
            gone ? null : menuActionRow("row-window", tt("files.menuWindow"), [
              { key:"nw", title: tt("files.openNewWindow"), icon:<NewWindowIcon/>, onClick: ()=>{ setOpen(false); openNewWindow(isDir ? "folder" : "file", filePath); } },
              { key:"ot", title: tt("files.openTerminal"), icon:<TerminalIcon/>, onClick: ()=>{ setOpen(false); void openTerminal(isDir ? filePath : dirOf(filePath), lastSeg(filePath)).then(err=>{ if (err) void uiAlert({ message: err, kind: "error" }); }); } },
              { key:"fm", title: tt("files.openInFileManager"), icon:<MiFolderOpen/>, onClick: ()=>{ setOpen(false); void openInFileManager(filePath).then(err=>{ if (err) void uiAlert({ message: err, kind: "error" }); }); } },
            ]),
            // ── 路径引用（特色区置顶）──
            menuSep("s-ref"),
            onAtMention ? menuItem(<MiAt/>, tt("files.insertPath"), handleAt, "at") : null,
            menuItem(<MiCopy/>, tt("files.copyPath"), doCopyPath, "cp"),
            menuItem(<MiAt/>, tt("files.atNewSession"), doAtNew, "atn"),
            // ── Git（特色第二段）──
            root ? menuSep("s-git") : null,
            root ? (
              <button type="button" key="gr" onClick={(e)=>{ e.stopPropagation(); setOpen(false); void openGitReview({ kind: "directory", path: gitScope || root }); }}
                style={{ display:"flex", alignItems:"center", gap:6, width:"100%", padding:"5px 10px", border:"none", background:"transparent", color:"var(--accent)", cursor:"pointer", textAlign:"left", fontSize:12, borderRadius:6, whiteSpace:"nowrap" }}>
                <GrEyeIcon size={13} />
                Git Review
              </button>
            ) : null,
            // Git 组（变更行：引擎在位时）：暂存/取消暂存（随状态切换）、diff、丢弃（带确认）、加入 .gitignore（untracked）
            // 原行内快捷钮已收编进此组（2026-11-24 用户拍板：行内与菜单统一）
            gitOp ? [
              menuItem(staged ? <MiMinus/> : <MiPlus/>, staged ? tt("files.unstage") : tt("files.stage"), () => gitOp(staged ? "unstage" : "stage", relFromBase(filePath, root) || filePath), "gst"),
              isDir ? null : menuItem(<MiGitCompare/>, ct("git.viewFileDiff"), () => { try { openFileDiff(filePath, filePath.split("/").pop() || filePath); } catch (_) { /* noop */ } }, "gdf"),
              menuItem(<MiUndo/>, ct("git.discardTitle"), () => { const un = !!gitIgnore; const msg = un ? ct("git.discardUntrackedConfirm") : ct("git.discardConfirm", { path: relFromBase(filePath, root) || filePath }); const run = () => { if (un) { onTrash({ path: filePath, name: lastSeg(filePath) || filePath, isDir: !!isDir }); } else { gitOp("discard", relFromBase(filePath, root) || filePath); } }; if (onRequestDiscard) { onRequestDiscard({ title: ct("git.discardTitle"), message: msg, run }); } else { void uiConfirm({ title: ct("git.discardTitle"), message: msg, confirmText: ct("git.discardTitle"), cancelText: ct("files.cancel"), danger: true }).then((ok) => { if (ok) run(); }); } }, "gds"),
              gitIgnore ? menuItem(<MiEyeOff/>, tt("files.gitIgnoreAdd"), gitIgnore, "gi") : null,
            ] : null,
            // ── 整理（图标排 + 文字行；回收站条件 onTrash，handleTrash 行为不变）──
            showOrganize ? menuSep("s-org") : null,
            showOrganize ? menuActionRow("row-org", tt("files.menuOrganize"), [
              ...(!changed ? [{ key:"rn", title: tt("files.rename"), icon:<MiPencil/>, onClick: doRename }] : []),
              ...(onTrash && !missing ? [{ key:"tr", title: tt("files.trash"), icon:<MiTrash/>, onClick: handleTrash }] : []),
            ]) : null,
            !gone ? menuItem(<MiMove/>, tt("files.move"), ()=>{ setTransfer("move"); }, "mv") : null,
            !gone ? menuItem(<MiCopyTo/>, tt("files.copyTo"), ()=>{ setTransfer("copy"); }, "cpto") : null,
            // ── 导出 ──
            showDownload ? menuSep("s-exp") : null,
            showDownload ? menuItem(<MiDownload/>, tt("files.download"), doDownload, "dl") : null,
          ]}
          {msg ? <div style={{fontSize:10,color:msg.err?"var(--danger, #f87171)":"var(--ok, #4ade80)",padding:"2px 4px"}}>{msg.err?msg.err:(msg.ok||"")}</div> : null}
        </div>
      ) : null}
      {infoOpen ? <EntryInfoModal path={filePath} onClose={()=>{ setInfoOpen(false); setOpen(false); }} t={tt} onOpenFolder={props.onOpenFolder} /> : null}
      {transfer ? <TransferDialog path={filePath} cwd={cwd} root={root} mode={transfer} t={tt} onClose={()=>{ setTransfer(null); }} onMoved={(newPath)=>{ setTransfer(null); setOpen(false); onRefresh && onRefresh(); }} /> : null}
    </div>
  );
}

/** untracked 文件「丢弃」= 移入系统回收站（复用 folder 已有 /trash 端点——不重新发明删除，2026-11-24 用户拍板） */
async function discardUntrackedToTrash(absPath: string): Promise<void> {
  const r = await fetch(apiUrl("/api/extensions/aiti-folder/trash"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paths: [absPath] }) });
  const d = await r.json().catch(() => ({ ok: false, error: "HTTP " + r.status }));
  if (!r.ok || !d.ok) throw new Error(d.error || "HTTP " + r.status);
}

// ── 桶头（已暂存/工作区折叠项）：label (count) + hover 显示批量按钮；
// 点击进 busy 态（spinner 常显直到完成——批量操作慢时给用户明确反馈），完成后恢复 hover 显隐。──
function BucketHead(p: { label: string; count: number; tone?: "danger"; hint?: string; batches?: Array<{ id: string; title: string; label: string; color?: string; confirm?: string; run: () => Promise<void> | void }>; requestDiscard?: (o: { title: string; message: string; run: () => void }) => void }) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const busy = busyId !== null;
  const show = busy || hovered;
  const danger = p.tone === "danger";
  return (
    <div onMouseEnter={(e) => setHovered(true)} onMouseLeave={(e) => setHovered(false)}
      style={{ display:"flex", alignItems:"center", gap:6, padding:"4px 10px 1px", fontSize:10, fontWeight:600, letterSpacing:"0.05em", textTransform:"uppercase" as const, color: danger ? "var(--git-conflict, #ad0707)" : "var(--text-dim)" }}>
      <span style={{ fontWeight:600 }}>{p.label} ({p.count})</span>
      {p.hint ? <span style={{ fontWeight:400, letterSpacing:0, textTransform:"none" as const, color:"var(--text-dim)" }}>{p.hint}</span> : null}
      <span style={{ flex:1 }} />
      {(p.batches || []).map((b) => (
        <button key={b.id} data-batch-btn type="button" title={b.title} aria-label={b.title} disabled={busy}
          onClick={(e) => { e.stopPropagation(); if (busy) return; if (b.confirm && p.requestDiscard) { p.requestDiscard({ title: b.title, message: b.confirm, run: () => { setBusyId(b.id); const t0 = Date.now(); Promise.resolve(b.run()).catch(() => {}).then(async () => { const el = Date.now() - t0; if (el < 450) await new Promise(r2 => setTimeout(r2, 450 - el)); setBusyId(null); }); } }); return; } setBusyId(b.id); const t0 = Date.now(); Promise.resolve(b.run()).catch(() => {}).then(async () => { const el = Date.now() - t0; if (el < 450) await new Promise(r2 => setTimeout(r2, 450 - el)); setBusyId(null); }); }}
          style={{ opacity: (show || busyId === b.id) ? 1 : 0, transition:"opacity 0.12s", border:"none", background:"none", color: busyId === b.id ? "var(--accent)" : (b.color || "var(--text-dim)"), cursor: busy ? "default" : "pointer", fontSize:10, padding:"1px 4px", borderRadius:4, fontFamily:"var(--font-mono)", display:"inline-flex", alignItems:"center", gap:4 }}
        >
          {busyId === b.id ? (
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" style={{ animation:"spin 0.8s linear infinite" }}><path d="M21 12a9 9 0 1 1-5.7-8.4" /></svg>
          ) : b.label}
        </button>
      ))}
    </div>
  );
}

// ── 变更区段文件行：与树内文件行同款 hover 操作区（FileOpsMenu：@/🗑/⬇️/⋮ 菜单）──
// 相对路径显示走 relFromBase（分隔符/大小写兼容 Windows——git status 的 filePath 是
// 服务端 path.resolve 产物反斜杠形式，直接 startsWith(root+"/") 必失败→显示完整绝对路径）。
function ChangedFileRow(o: { st: any; root: string; cwd: string; onOpenFile: (p: string) => void; onOpenFolder?: (p: string, name?: string) => void; onAtMention?: (rel: string, b: boolean) => void; onTrash?: (x: { path: string; name: string; isDir: boolean }) => void; t: TFn; onRefresh: () => void; staged?: boolean; untracked?: boolean; conflict?: boolean; onResolve?: () => void; onAi?: () => void; onGitIgnore?: (rel: string) => void; gitOp?: (kind: "stage" | "unstage" | "discard", rel: string) => void; onRequestDiscard?: (o: { title: string; message: string; run: () => void }) => void; /** Git Review scope (nested repo files = nested dir; default = open root) */ gitScope?: string }) {
  const { st, root, cwd, onOpenFile, onAtMention, onTrash, t: tt, onRefresh, staged, untracked, conflict, onResolve, onAi, onGitIgnore, gitOp, onRequestDiscard } = o;
  const [hovered, setHovered] = useState(false);
  const [ctxAnchor, setCtxAnchor] = useState<{ x: number; y: number } | null>(null);
  const normalizedPath = normSlash(st.filePath) || st.filePath;
  const rel = relFromBase(normalizedPath, root) || normalizedPath;
  // A status row can be a directory (nested repo: even -uall cannot recurse; older rows keep
  // the trailing slash). Viewing one as a file fails in the editor, so route it to the folder
  // opener and drop file-only actions. Git's Windows answers use backslashes; tabs and drafts
  // key files by slash paths, so normalize before opening/deleting.
  const isDir = st.isDirectory === true || /[\\/]$/.test(st.filePath);
  const targetPath = normSlash(isDir ? st.filePath.replace(/[\\/]+$/, "") : normalizedPath) || normalizedPath;
  const missing = st.status === "deleted";
  const openRow = () => { if (conflict && onResolve) { onResolve(); return; } if (isDir && o.onOpenFolder) o.onOpenFolder(targetPath, lastSeg(targetPath) || undefined); else onOpenFile(targetPath); };
  // Width-aware relative path label (same fit-to-width scheme as the tree rows).
  const [relLabel, relLabelRef] = useFitLabel(rel, "path");
  const gitBtn = (title: string, label: string, fn: () => void, key: string, color = "var(--text-dim)") => (
    <button key={key} type="button" title={title} aria-label={title}
      onClick={(e) => { e.stopPropagation(); fn(); }}
      style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 18, height: 18, padding: 0, border: "none", background: "none", color, cursor: "pointer", borderRadius: 4, fontSize: 11, lineHeight: 1, flexShrink: 0 }}>{label}</button>
  );
  return (
    <div onClick={openRow} title={targetPath}
      onMouseEnter={()=>setHovered(true)} onMouseLeave={()=>setHovered(false)}
      onContextMenu={(e:any)=>{ e.preventDefault(); e.stopPropagation(); setHovered(true); setCtxAnchor({ x: e.clientX, y: e.clientY }); }}
      style={{ position:"relative", display:"flex", alignItems:"center", gap:6, paddingLeft:10, paddingRight:8, height:24, cursor:"pointer", borderRadius:4, userSelect:"none", background:hovered?"var(--bg-hover)":(conflict?"color-mix(in srgb, var(--git-conflict, #ad0707) 8%, transparent)":"transparent") }}>
      <GitBadge status={st} t={tt} />
      {isDir ? <span style={{ flexShrink:0, display:"flex", alignItems:"center", color:"var(--text-dim)" }}><FolderIcon open={false} size={13} /></span> : null}
      <span ref={relLabelRef} style={{fontSize:12,color:"var(--text)",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",flex:1}}>{relLabel}</span>
      {/* hover = git 快捷钮（＋/diff/✕，2026-11-24 用户拍板恢复）+ ⋮（文件动作全量菜单，快捷钮 @/🗑/⬇ 隐藏防叠压） */}
      {gitOp ? (
        <span data-fileops style={{ display:"flex", alignItems:"center", gap:2, opacity:hovered?1:0, transition:"opacity 0.12s", flexShrink:0 }}>
          {conflict ? (
            <>
              {onResolve ? (
                <button type="button" title={ct("git.resolveButton")} aria-label={ct("git.resolveButton")}
                  onClick={(e) => { e.stopPropagation(); onResolve(); }}
                  style={{ display:"flex", alignItems:"center", justifyContent:"center", height:18, padding:"0 5px", border:"1px solid color-mix(in srgb, var(--git-conflict, #ad0707) 45%, transparent)", background:"transparent", color:"var(--git-conflict, #ad0707)", cursor:"pointer", borderRadius:4, fontSize:10, fontWeight:600, lineHeight:1, flexShrink:0 }}>
                  {ct("git.resolveButton")}
                </button>
              ) : null}
              {onAi ? (
                <button type="button" title={ct("git.aiLaunch")} aria-label={ct("git.aiLaunch")}
                  onClick={(e) => { e.stopPropagation(); onAi(); }}
                  style={{ display:"flex", alignItems:"center", justifyContent:"center", height:18, padding:"0 5px", border:"1px solid color-mix(in srgb, var(--accent) 45%, transparent)", background:"transparent", color:"var(--accent)", cursor:"pointer", borderRadius:4, fontSize:10, fontWeight:600, lineHeight:1, flexShrink:0 }}>
                  AI
                </button>
              ) : null}
              {gitBtn(ct("git.resolveTitle"), "＋", () => gitOp("stage", rel), "rs", "var(--git-conflict, #ad0707)")}
            </>
          ) : (
            <>
              {gitBtn(staged ? ct("git.unstageTitle") : ct("git.stageTitle"), staged ? "−" : "＋", () => gitOp(staged ? "unstage" : "stage", rel), "st")}
              {!isDir ? gitBtn(ct("git.diffTitle"), "diff", () => { void openGitReview({ kind: "file", path: st.filePath }); }, "df") : null}
            </>
          )}
          {gitBtn(ct("git.discardTitle"), "✕", () => { const un = untracked && onTrash; const msg = un ? tt("files.discardUntrackedConfirm") : conflict ? ct("git.discardConflictConfirm", { path: rel }) : ct("git.discardConfirm", { path: rel }); const run = () => { if (un) { onTrash({ path: targetPath, name: lastSeg(targetPath) || targetPath, isDir }); } else { gitOp("discard", rel); } }; if (onRequestDiscard) { onRequestDiscard({ title: tt("files.discardTitle"), message: msg, run }); } else { void uiConfirm({ title: tt("files.discardTitle"), message: msg, confirmText: ct("git.discardTitle"), cancelText: ct("files.cancel"), danger: true }).then((ok) => { if (!ok) return; run(); }); } }, "ds", "#d6a84b")}
        </span>
      ) : null}
      <FileOpsMenu filePath={targetPath} cwd={cwd} root={root} onOpenFile={onOpenFile} onOpenFolder={o.onOpenFolder} onAtMention={onAtMention} onTrash={onTrash} hovered={hovered} t={tt} onRefresh={onRefresh} changed missing={missing} staged={staged} gitOp={gitOp} isDir={isDir} gitIgnore={(untracked && onGitIgnore) ? () => onGitIgnore(rel) : null} quickOnly={!!gitOp} onRequestDiscard={onRequestDiscard} gitScope={root} anchor={ctxAnchor} onAnchorConsumed={()=>setCtxAnchor(null)} />
    </div>
  );
}

// ── Changes list (extracted from the root changes section, plan §3.4): shared by the root
// section and nested-repo inline sections. Bucket split by xy (index col non-blank & not '?'
// → staged), batch headers with stage/discard-all, per-row actions via ChangedFileRow —
// behavior identical to the pre-extraction root section. Root mode (nested=false) keeps the
// header line (count + additions/deletions) and the borderBottom; nested mode indents with a
// left rule instead. Engine absent (git.avail !== true) → flat read-only rows (no buckets),
// exactly like before. ──
export function ChangesList(p: {
  root: string; cwd: string; git: FolderGit; files: any[];
  stats?: { additions: number; deletions: number } | null;
  nested?: boolean;
  indent?: number;
  onOpenFile: (p: string) => void;
  onOpenFolder?: (p: string, name?: string) => void;
  onAtMention?: (rel: string, b: boolean) => void;
  onTrash?: (x: { path: string; name: string; isDir: boolean }) => void;
  t: TFn;
  onRefresh: () => void;
  onGitIgnore?: (rel: string) => void;
  onRequestDiscard?: (o: { title: string; message: string; run: () => void }) => void;
  /** batch-op feedback (root: header msg slot; nested: local line) */
  onFeedback?: (m: any) => void;
}) {
  const { git, root } = p;
  const t = p.t;
  const setMsg = p.onFeedback;
  const [conflictFile, setConflictFile] = useState<{ st: any; rel: string } | null>(null);
  const [conflictAiFile, setConflictAiFile] = useState<{ st: any; rel: string } | null>(null);
  const repoRoot = git.refs?.repo || root;
  const repoRel = (filePath: string) => (relFromBase(filePath, repoRoot || undefined) || filePath).replace(/\\/g, "/");
  const xyMap = new Map((git.refs?.dirtyFiles ?? []).map((f) => [f.path.replace(/\\/g, "/"), f.xy]));
  const relOf = (filePath: string) => (relFromBase(filePath, root) || filePath).replace(/\\/g, "/");
  const relRows = p.files.map((st: any) => ({ st, rel: relOf(st.filePath) }));
  // The status payload carries indexStatus/worktreeStatus on every row, so bucket classification
  // stays complete even when the engine's dirtyFiles list is capped. Conflicts are their own group.
  const bucketOf = (r: { st: any; rel: string }) => changeBucketOf(r.st, xyMap.get(r.rel) ?? xyMap.get(r.rel + "/"));
  const conflictRows = relRows.filter((r) => bucketOf(r) === "conflict");
  const otherRows = relRows.filter((r) => bucketOf(r) !== "conflict");
  const stagedRows = git.avail === true ? otherRows.filter((r) => bucketOf(r) === "staged") : [];
  const unstagedRows = otherRows.filter((r) => !stagedRows.includes(r));

  const rowEl = (r: { st: any; rel: string }) => {
    const conflict = bucketOf(r) === "conflict";
    return (
      <ChangedFileRow key={r.st.filePath} st={r.st} root={root} cwd={p.cwd} onOpenFile={p.onOpenFile} onOpenFolder={p.onOpenFolder} onAtMention={p.onAtMention} onTrash={p.onTrash} t={t} onRefresh={p.onRefresh} untracked={r.st.status === "untracked"} conflict={conflict} onResolve={conflict ? () => setConflictFile(r) : undefined} onAi={conflict ? () => setConflictAiFile(r) : undefined} onGitIgnore={p.onGitIgnore} onRequestDiscard={p.onRequestDiscard} gitScope={root}
        staged={conflict ? false : git.avail === true ? bucketOf(r) === "staged" : undefined}
        gitOp={git.avail === true ? (kind, rel) => { if (conflict && kind !== "unstage") { void git.opPaths(kind, [r.st.filePath]); return; } void git.op(kind, rel); } : undefined} />
    );
  };
  const stats = p.stats;
  return (
    <div style={p.nested
      ? { margin: "1px 0 3px", marginLeft: p.indent || 0, padding: "2px 6px 4px 8px", borderLeft: "2px solid var(--border)" }
      : { padding: "0 4px 2px", borderBottom: "1px solid var(--border)" }}>
      {!p.nested ? (
        <div style={{ display: "flex", alignItems: "center", gap: 6, height: 24, padding: "0 10px", fontSize: 12 }}>
          <span style={{ color: "var(--text-dim)" }}>{t("files.changedCount", { count: p.files.length })}</span>
          {conflictRows.length > 0 ? (
            <span style={{ color: "var(--git-conflict, #ad0707)", fontWeight: 600 }}>{ct("git.conflictCount", { count: conflictRows.length })}</span>
          ) : null}
          {stats ? (
            <>
              <span style={{ color: "var(--git-added, #587c0c)", fontFamily: "var(--font-mono)" }}>+{stats.additions}</span>
              <span style={{ color: "var(--git-deleted, #ad0707)", fontFamily: "var(--font-mono)" }}>-{stats.deletions}</span>
            </>
          ) : null}
        </div>
      ) : null}
      {conflictRows.length > 0 ? (
        <>
          <BucketHead label={ct("git.conflictBucket")} count={conflictRows.length} tone="danger" hint={ct("git.conflictHint")} />
          {conflictRows.map(rowEl)}
        </>
      ) : null}
      {conflictFile ? (
        <ConflictDialog filePath={conflictFile.st.filePath} rel={conflictFile.rel} git={git}
          onOpenFile={p.onOpenFile} onClose={() => setConflictFile(null)}
          onDone={() => { p.onRefresh(); }} />
      ) : null}
      {conflictAiFile ? (() => {
        const refItems = conflictItemsFromRefs(git.refs);
        const aiConflicts = refItems.length > 0 ? refItems : conflictRows.map((r) => ({ path: repoRel(r.st.filePath), xy: (r.st.indexStatus && r.st.worktreeStatus) ? r.st.indexStatus + r.st.worktreeStatus : undefined }));
        return (
          <ConflictAiDialog repo={repoRoot} operation={(git.refs?.operation ?? null) as any} branch={git.refs?.current ?? null}
            conflicts={aiConflicts} file={repoRel(conflictAiFile.st.filePath)} initialScope="file"
            onClose={() => setConflictAiFile(null)} />
        );
      })() : null}
      {git.avail === true && stagedRows.length > 0 ? (
        <BucketHead label={ct("git.stagedBucket")} count={stagedRows.length} requestDiscard={p.onRequestDiscard} batches={[
          // Unstage is lossless (files go back to the worktree): no confirm.
          { id: "unstage-all", title: ct("git.unstageTitle") + " ×" + stagedRows.length, label: "−", run: async () => { const st = await git.opPaths("unstage", stagedRows.map((r) => r.rel)); if (st !== 200) setMsg?.({ err: "HTTP " + st }); else setMsg?.({ ok: ct("git.unstageTitle") + " ✓ ×" + stagedRows.length }); } },
          // Discard-all is destructive: in-page confirm (tracked files restore to the last commit).
          { id: "discard-all", title: ct("git.discardTitle") + " ×" + stagedRows.length, label: "✕", color: "#d6a84b", confirm: ct("git.discardConfirm", { path: ct("git.countFiles", { count: stagedRows.length }) }), run: async () => { const st = await git.opPaths("discard", stagedRows.map((r) => r.rel)); if (st !== 200) setMsg?.({ err: "HTTP " + st }); } },
        ]} />
      ) : null}
      {(git.avail === true ? stagedRows : []).map(rowEl)}
      {git.avail === true ? (
        <BucketHead label={ct("git.unstagedBucket")} count={unstagedRows.length} requestDiscard={p.onRequestDiscard} batches={[
          // Stage is lossless: no confirm.
          { id: "stage-all", title: ct("git.stageTitle") + " ×" + unstagedRows.length, label: "＋", run: async () => { const st = await git.opPaths("stage", unstagedRows.map((r) => r.rel)); if (st !== 200) setMsg?.({ err: "HTTP " + st }); else setMsg?.({ ok: ct("git.stageTitle") + " ✓ ×" + unstagedRows.length }); } },
          // Discard-all is destructive: in-page confirm (tracked restore to last commit;
          // untracked go to the trash, restorable).
          { id: "discard-all", title: ct("git.discardTitle") + " ×" + unstagedRows.length, label: "✕", color: "#d6a84b", confirm: ct("git.discardManyConfirm", { count: unstagedRows.length }), run: async () => { const st = await git.opPaths("discard", unstagedRows.map((r) => r.rel)); if (st !== 200) setMsg?.({ err: "HTTP " + st }); } },
        ]} />
      ) : null}
      {unstagedRows.map(rowEl)}
    </div>
  );
}

// ── NestedGit · nested-repo chip + inline changes section (plan §2/§3.3) ──
// Mounted by the parent tree row for children detected as carrying their own .git. Owns a
// useFolderGit(dir) instance: every engine call (stage/commit/push/pull/branch panel) runs with
// cwd = the nested repo, and the engine resolves the repo toplevel from that cwd — so commit
// management is fully scoped to the nested repo with zero new server surface. Engine absent →
// /api/git/status fallback: chip still shows with a read-only file list (no op buttons).
// Rows are reported up via onStatus for the tree badge merge; unmount prunes them.
function NestedGit(p: {
  dir: string;
  /** left margin px (aligns the section under the owning row's children) */
  indent: number;
  /** parent-driven re-probe (refreshKey / subtree refresh / live change) */
  bump: number;
  onStatus: (dir: string, files: any[] | null) => void;
  /** a nested write may move the outer repo's submodule pointer → refresh outer git status */
  onGitChanged: () => void;
  onOpenFile: (p: string) => void;
  onOpenFolder?: (p: string, name?: string) => void;
  onAtMention?: (rel: string, b: boolean) => void;
  onTrash?: (x: { path: string; name: string; isDir: boolean }) => void;
  onRequestDiscard: (o: { title: string; message: string; run: () => void }) => void;
  t: TFn;
  cwd: string;
}) {
  const { dir, t: tt } = p;
  const git = useFolderGit(dir);
  const gitRef = useRef(git); gitRef.current = git;
  const [open, setOpen] = useState(false);
  // Engine-absent fallback: /api/git/status answers repo-ness and provides read-only rows.
  const [fb, setFb] = useState<{ files: any[]; isRepo: boolean } | null>(null);
  const [fbStats, setFbStats] = useState<{ additions: number; deletions: number } | null>(null);
  const [localMsg, setLocalMsg] = useState<any>(null);
  // Parent-driven re-probe (bump > previous keeps the initial mount from double-probing).
  const bumpRef = useRef(p.bump);
  useEffect(() => { if (p.bump > bumpRef.current) { bumpRef.current = p.bump; gitRef.current.refresh(); } }, [p.bump]);
  useEffect(() => {
    if (git.avail !== false) return;
    let c = false;
    fetch(apiUrl("/api/git/status"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: dir }) })
      .then((r) => r.json()).then((st: any) => {
        if (c) return;
        if (st && st.isGitRepository) { setFb({ files: st.files || [], isRepo: true }); setFbStats({ additions: st.additions || 0, deletions: st.deletions || 0 }); }
        else setFb({ files: [], isRepo: false });
      })
      .catch(() => { if (!c) setFb({ files: [], isRepo: false }); });
    return () => { c = true; };
  }, [git.avail, dir]);
  // Rows reported up for the badge merge; engine rows are synthesized from dirtyFiles, fallback
  // rows come from /api/git/status (absolute already).
  const rows = useMemo(
    () => (git.avail === true ? nestedStatusRows(dir, git.refs?.dirtyFiles) : (fb?.isRepo ? fb.files : [])),
    [git.avail, git.refs?.dirtyFiles, dir, fb],
  );
  const onStatusRef = useRef(p.onStatus); onStatusRef.current = p.onStatus;
  useEffect(() => { onStatusRef.current(dir, rows); }, [dir, rows]);
  useEffect(() => () => onStatusRef.current(dir, null), [dir]);
  const branch = git.avail === true ? (git.refs?.current || null) : (fb ? (fb.isRepo ? "Git" : null) : null);
  if (!branch) return null;
  const count = rows.length;
  const stats = git.avail === true ? null : fbStats;
  return (
    <div data-nested-git={dir} style={{ paddingLeft: p.indent }}>
      {/* Fused header bar (plan §2): chip + (expanded) sync + hover action strip + "…" menu — one line
          in both states; ChangesList follows only when open. */}
      <NestedGitBar dir={dir} open={open} onToggleOpen={() => setOpen((v) => !v)} git={git} count={count} cwd={p.cwd}
        onChanged={p.onGitChanged} onRequestDiscard={p.onRequestDiscard} onOpenFile={p.onOpenFile}
        onOpenFolder={p.onOpenFolder} t={tt} />
      {open ? (
        <div>
          {git.avail !== true ? (
            <div title={ct("git.nestedFallbackHint")}
              style={{ padding: "1px 0 2px", fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>
              · {ct("git.nestedFallbackHint")}
            </div>
          ) : null}
          <ChangesList nested indent={p.indent} root={dir} cwd={p.cwd || dir} git={git} files={rows} stats={stats}
            onOpenFile={p.onOpenFile} onOpenFolder={p.onOpenFolder} onAtMention={p.onAtMention} onTrash={p.onTrash}
            t={tt} onRefresh={() => { gitRef.current.refresh(); p.onGitChanged(); }}
            onGitIgnore={git.avail === true ? (rel) => { void gitRef.current.ignoreAdd(rel).then(() => gitRef.current.refresh()); } : undefined}
            onRequestDiscard={p.onRequestDiscard} onFeedback={setLocalMsg} />
          {localMsg ? (
            <div style={{ margin: "0 0 3px", marginLeft: p.indent, fontSize: 10, color: localMsg.err ? "var(--danger, #f87171)" : "var(--ok, #4ade80)" }}>
              {localMsg.err || localMsg.ok || ""}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ── NestedGitBar · fused one-line header for a nested repo (merge plan §2/§3) ──
// Chip (click = toggle the inline changes section) + sync counters (expanded, engine only) +
// hover-revealed action strip (grouped plan / ☰ / commit) + "…" menu (7 entries, merge plan §3)
// + BranchPanel / CommitDialog / CommitPlanDialog mounts. Hover matrix follows the tree's own
// design: info always visible, actions appear on hover (opacity transition, BucketHead-style);
// menu-open / busy keep the strip visible. Sync confirm flow mirrors git-toolbar.GitBar (kept
// local on purpose: the root GitBar stays untouched).
function NestedGitBar(p: {
  dir: string;
  open: boolean;
  onToggleOpen: () => void;
  git: FolderGit;
  count: number;
  onChanged: () => void;
  onRequestDiscard: (o: { title: string; message: string; run: () => void }) => void;
  onOpenFile: (p: string) => void;
  onOpenFolder?: (p: string, name?: string) => void;
  /** Workspace cwd (session cwd or folder root): its direct-child repos join the commit dialog's repo switcher. */
  cwd?: string;
  t: TFn;
}) {
  const { dir, git, open, t: tt } = p;
  const engine = git.avail === true && !!git.refs?.current;
  const conflictCount = git.refs?.conflicts?.length ?? (git.refs?.dirtyFiles ?? []).filter((f) => isConflictXy(f.xy)).length;
  const [hovered, setHovered] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncTarget, setSyncTarget] = useState<{ remote?: string; branch?: string } | null>(null);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  /** Tab for the next panel opening (the wt quick button forces Worktrees; the menu keeps the persisted tab). */
  const [panelTab, setPanelTab] = useState<string | undefined>(undefined);
  const [panelAnchor, setPanelAnchor] = useState<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  // Standalone graph view (menu-unify plan M2)
  const [graphOpen, setGraphOpen] = useState(false);
  const [graphAnchor, setGraphAnchor] = useState<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const api = useMemo(() => createGitOpsApi({ apiUrl }), []);
  const branch = git.refs?.current || "";
  const count = p.count;
  const ab = git.refs?.aheadBehind ?? null;
  // Worktree surface for this nested repo's branch panel (host /api/worktrees*; a nested repo
  // resolves to its own root server-side). Picking/creating a worktree opens that folder.
  const worktree = useWorktree({ cwd: dir, apiUrl, onCwdChange: (path) => p.onOpenFolder?.(path, lastSeg(path) || path) });
  const ensureWorktree = worktree.ensure;
  useEffect(() => { if (panelOpen) ensureWorktree(); }, [panelOpen, dir, ensureWorktree]);
  const chipTitle = ct("git.nestedRepoTip") + " · " + branch + (count ? " · " + count : "");
  const busy = syncBusy;
  const visible = hovered || menuOpen || busy || panelOpen;

  /** Sync from the confirm dialog: pull first (rebase + autostash when diverged), then push; a
   *  pull failure aborts before any push. Returns the error so the dialog shows it inline. */
  const runSyncPlan = useCallback(async (plan: SyncPlan): Promise<string | null> => {
    if (syncBusy) return null;
    setSyncBusy(true);
    const scope = syncTarget?.remote ? { remote: syncTarget.remote, branch: syncTarget.branch } : {};
    try {
      if (plan.pull) {
        const r = await api.pull(dir, plan.pull, { autoStash: true, ...scope });
        if (r.status !== 200) {
          const raw = r.data?.error ?? "HTTP " + r.status;
          return plan.pull === "rebase" ? raw + " " + ct("git.syncConflictHint") : raw;
        }
      }
      if (plan.push) {
        const r = await api.push(dir, syncTarget?.remote ? { remote: syncTarget.remote, branch: syncTarget.branch, fromHead: true } : {});
        if (r.status !== 200) return r.data?.error ?? "HTTP " + r.status;
      }
      showToast(plan.pull && plan.push ? "pull ✓ · push ✓" : plan.push ? "push ✓" : "pull ✓", { tone: "success" });
      git.refresh();
      p.onChanged();
      return null;
    } finally { setSyncBusy(false); }
  }, [syncBusy, api, dir, p.onChanged, syncTarget]);

  /** Force push (history rewrite): fetch → backup/<date> at the upstream tip → push it → force. */
  const runForcePush = useCallback(async (backupName: string): Promise<string | null> => {
    if (syncBusy) return null;
    setSyncBusy(true);
    const remote = syncTarget?.remote || "origin";
    const branch = syncTarget?.branch;
    try {
      const f = await api.fetch(dir, remote);
      if (f.status !== 200) return f.data?.error ?? "HTTP " + f.status;
      const r0 = await api.refs(dir);
      const up = branch ? `${remote}/${branch}` : String(r0.data?.branchMeta?.[String(r0.data?.current || "")]?.up || "");
      if (!up) return ct("git.forcePushNoUpstream");
      const mk = await api.branchCreate(dir, backupName, up, false);
      if (mk.status !== 200) return mk.data?.error ?? "HTTP " + mk.status;
      const bp = await api.push(dir, { remote, branch: backupName });
      if (bp.status !== 200) return bp.data?.error ?? "HTTP " + bp.status;
      const fp = await api.push(dir, branch ? { remote, branch, force: true, fromHead: true } : { remote, force: true });
      if (fp.status !== 200) return fp.data?.error ?? "HTTP " + fp.status;
      showToast(ct("git.forcePushDone", { backup: backupName }), { tone: "success" });
      git.refresh();
      p.onChanged();
      return null;
    } finally { setSyncBusy(false); }
  }, [syncBusy, api, dir, p.onChanged, syncTarget]);

  const askAiRemote = useCallback((info: { error: string; action?: string; remote?: string; branch?: string }): boolean => {
    const text = buildGitOpsFailureText({
      repo: dir, action: info.action || "git remote", remote: info.remote, branch: info.branch, error: info.error,
    }, escalateLang(getLocale()));
    const ok = handoffToComposer(text, extSvc);
    if (!ok) showToast(ct("git.aiHandoffFail"), { tone: "error" });
    return ok;
  }, [dir]);

  const toggleMenu = (e: any) => {
    e.stopPropagation();
    if (menuOpen) { setMenuOpen(false); return; }
    const r = e.currentTarget.getBoundingClientRect();
    setMenuAnchor({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    setMenuOpen(true);
  };

  const barBtn = (o: { key: string; title: string; onClick: (e: any) => void; children: any; hover?: boolean; color?: string }) => (
    <button key={o.key} type="button" title={o.title} aria-label={o.title} onClick={o.onClick}
      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 2, height: 18, padding: "0 4px",
        border: "none", background: "none", color: o.color || "var(--text-dim)", cursor: "pointer", borderRadius: 4,
        fontSize: 10.5, fontFamily: "var(--font-mono)", flexShrink: 0,
        opacity: o.hover ? (visible ? 1 : 0) : 1, transition: "opacity 0.12s, color 0.12s" }}>{o.children}</button>
  );

  return (
    <>
    <div data-nested-git-bar={dir} onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onClick={(e) => e.stopPropagation()}
      style={{ display: "flex", alignItems: "center", gap: 3, paddingTop: 1, minWidth: 0 }}>
      <span onClick={p.onToggleOpen} role="button" aria-expanded={open} title={chipTitle} aria-label={chipTitle}
        style={{ display: "inline-flex", alignItems: "center", maxWidth: "100%", minWidth: 0, cursor: "pointer", flexShrink: 1 }}>
        <BranchChipBadge branch={branch} dirtyCount={count} open={open} title={chipTitle} />
      </span>
      {conflictCount > 0 ? (
        <button type="button" title={ct("git.conflictChipTitle")} onClick={p.onToggleOpen}
          style={{ display: "inline-flex", alignItems: "center", gap: 3, padding: "1px 5px", borderRadius: 5, cursor: "pointer", fontFamily: "var(--font-mono)", fontSize: 10, fontWeight: 700, flexShrink: 0,
            color: "var(--git-conflict, #ad0707)", border: "1px solid color-mix(in srgb, var(--git-conflict, #ad0707) 45%, transparent)", background: "color-mix(in srgb, var(--git-conflict, #ad0707) 10%, transparent)" }}>
          ⚠ {ct("git.conflictChip", { count: conflictCount })}
        </button>
      ) : null}
      {/* Sync counters: always visible when expanded (engine only) — same semantics as the root GitBar */}
      {open && engine && ab && ab[0] > 0 ? barBtn({ key: "push", title: ct("git.pushTitle"), onClick: () => setSyncTarget({}), children: <>{ab[0]}<MiArrowUpSmall /></> }) : null}
      {open && engine && ab && ab[1] > 0 ? barBtn({ key: "pull", title: ct("git.pullTitle"), onClick: () => setSyncTarget({}), children: <><MiArrowDownSmall />{ab[1]}</> }) : null}
      {open && engine && ab && ab[0] === 0 && ab[1] === 0 ? <span style={{ color: "var(--text-dim)", fontSize: 10, fontFamily: "var(--font-mono)", flexShrink: 0 }}>✓</span> : null}
      <span style={{ flex: 1, minWidth: 0 }} />
      {/* Worktree quick entry: opens the shared panel straight on its Worktrees tab */}
      <button type="button" title={ct("git.worktreePanelTitle")}
        onClick={(e) => {
          e.stopPropagation();
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setPanelAnchor({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
          setPanelTab("worktree");
          setPanelOpen(true);
        }}
        style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", height: 18, padding: "0 4px",
          border: "1px solid var(--border)", background: panelOpen && panelTab === "worktree" ? "color-mix(in srgb, var(--accent) 12%, transparent)" : "none",
          color: panelOpen && panelTab === "worktree" ? "var(--accent)" : "var(--text-dim)",
          cursor: "pointer", borderRadius: 4, fontSize: 9.5, fontWeight: 700, lineHeight: 1, fontFamily: "var(--font-mono)", flexShrink: 0 }}>wt</button>
      {/* ⋯ unified git menu (menu-unify plan M1): the hover strip (Group/☰/Commit) moved into the
          vertical menu; the trigger is always visible (no hover-reveal) and identical to the root GitBar */}
      <button type="button" title={ct("git.moreActions")} aria-label={ct("git.moreActions")} aria-haspopup="menu" aria-expanded={menuOpen} onClick={toggleMenu}
        style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", height: 18, width: 20, padding: 0,
          border: "none", background: menuOpen ? "var(--bg-selected)" : "none", color: menuOpen ? "var(--accent)" : "var(--text-dim)",
          cursor: "pointer", borderRadius: 4, fontSize: 12, fontWeight: 700, lineHeight: 1, flexShrink: 0 }}>…</button>
      {/* Unified git menu (menu-unify plan M1): core engine items + host-injected extras.
          Anchored popovers (BranchPanel/GraphView) resolve the menu rect while it is still in
          the DOM — GitMenu calls onClose() then the handler synchronously (same-tick). */}
      {(() => {
        const histSvc = extSvc<(o: { cwd: string }) => void>("aiti-git-history.open");
        const menuRect = () => {
          const el = document.querySelector('[data-git-menu="1"]');
          const r = (el ? el.getBoundingClientRect() : null) ?? menuAnchor;
          return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
        };
        return (
          <GitMenu open={menuOpen} onClose={() => setMenuOpen(false)} anchor={menuAnchor} engine={engine}
            changesOpen={open} locale={getLocale()}
            onGraph={() => { setGraphAnchor(menuRect()); setGraphOpen(true); }}
            onBranchPanel={() => { setPanelAnchor(menuRect()); setPanelTab(undefined); setPanelOpen(true); }}
            onPlan={() => { git.refresh(); setPlanOpen(true); }}
            onChanges={() => p.onToggleOpen()}
            onCommit={() => { git.refresh(); setCommitOpen(true); }}
            onRemotes={() => setRemoteOpen(true)}
            onRefresh={() => { git.refresh(); p.onChanged(); }}
            extraItems={[
              { key: "gr", label: "Git Review", accent: true, onSelect: () => { void openGitReview({ kind: "directory", path: dir }); } },
              ...(histSvc ? [{ key: "gh", label: "Git History", accent: true, onSelect: () => { void openGitHistory(dir); } }] : []),
              ...(p.onOpenFolder ? [{ key: "tab", label: ct("git.openAsFolderTab"), onSelect: () => { const n = lastSeg(dir) || dir; if (p.onOpenFolder) p.onOpenFolder(dir, n); } }] : []),
              { key: "ot", label: tt("files.openTerminal"), onSelect: () => { void openTerminal(dir).then((err) => { if (err) showToast(err, { tone: "error" }); }); } },
              { key: "nw", label: tt("files.openNewWindow"), onSelect: () => { openNewWindow("folder", dir); } },
              ...(open ? [{ key: "cl", label: ct("git.collapseChanges"), onSelect: () => p.onToggleOpen() }] : []),
            ]} />
        );
      })()}
      {/* Standalone graph view (menu-unify plan M2) — opened from the menu's Graph item */}
      <GraphView apiUrl={apiUrl} cwd={dir} locale={getLocale()}
        open={graphOpen} onClose={() => setGraphOpen(false)} anchor={graphAnchor} floatKey="folder-nested-branch-graph"
        onChanged={() => { git.refresh(); p.onChanged(); }}
        extSvc={extSvc} ensureMaterialized={extEnsureMaterialized} onExtServiceChange={extOnSvcChange}
        openFile={(fp) => p.onOpenFile(fp)} />
      {panelOpen ? (
        <BranchPanel apiUrl={apiUrl} cwd={dir} floatKey="folder-nested-branch-panel" locale={getLocale()} createPortal={createPortal}
          open={panelOpen} onClose={() => setPanelOpen(false)} anchor={panelAnchor} extSvc={extSvc}
          initialTab={panelTab}
          ensureMaterialized={extEnsureMaterialized} onExtServiceChange={extOnSvcChange}
          projectRoot={worktree.state?.projectRoot ?? null}
          worktrees={worktree.state?.worktrees ?? []}
          currentWorktreePath={worktree.currentWorktreePath}
          onSelectWorktree={(path) => worktree.select(path)}
          onCreateWorktree={(b) => worktree.create(b)}
          onRemoveWorktree={(path, force) => worktree.remove(path, force)}
          onWorktreeChanged={() => worktree.refresh()}
          onPreviewMerge={(path, target) => worktree.previewMerge(path, target)}
          onMergeWorktree={(path, options) => worktree.merge(path, options)}
          onAbortMerge={(path, head, target) => worktree.abortMerge(path, head, target)}
          onAiMerge={({ cwd, prompt }) => startAiSession(apiUrl, { cwd, prompt })}
          worktreesLoading={worktree.loading}
          worktreesError={worktree.error}
          openFile={(fp) => openFile(fp, fp.split("/").pop())}
          onChanged={() => { git.refresh(); p.onChanged(); }} />
      ) : null}
      {commitOpen ? (
        <CommitDialog root={dir} dirtyFiles={git.refs?.dirtyFiles ?? []} branch={git.refs?.current} cwd={p.cwd} onClose={() => setCommitOpen(false)}
          onDone={() => { setCommitOpen(false); git.refresh(); p.onChanged(); }} />
      ) : null}
      {planOpen ? (
        <CommitPlanDialog root={dir} git={git} cwd={p.cwd} onClose={() => setPlanOpen(false)} />
      ) : null}
      {syncTarget ? (
        <SyncDialog root={dir} remote={syncTarget.remote} branch={syncTarget.branch}
          onRun={runSyncPlan} onForce={runForcePush}
          // Adopt the dialog's fresh refs on close (same reason as the root GitBar).
          onClose={() => { setSyncTarget(null); git.refresh(); }} />
      ) : null}
      <RemoteDialog apiUrl={apiUrl} cwd={dir} open={remoteOpen} locale={getLocale()}
        onClose={() => setRemoteOpen(false)}
        onChanged={() => { git.refresh(); p.onChanged(); }}
        onSync={(target) => { setRemoteOpen(false); setSyncTarget(target); }}
        onAskAi={askAiRemote} />
    </div>
    <OperationBanner git={git} />
    </>
  );
}

// Small sync arrows (local copies of git-toolbar's private MiArrowUp/DownSmall, same shapes).
function MiArrowUpSmall() {
  return <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="17 11 12 6 7 11" /><line x1="12" y1="6" x2="12" y2="20" /></svg>;
}
function MiArrowDownSmall() {
  return <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="7 13 12 18 17 13" /><line x1="12" y1="18" x2="12" y2="4" /></svg>;
}


// ── Width-aware label abbreviation (head+…+tail fitted to the real span width) ──
// Fixed character budgets abbreviate names even in wide sidebars; instead, measure
// the actual span and only step in when the text really overflows. Re-measured
// after every render, so sidebar resizes and badge show/hide re-fit without any
// observers (setState bails out when the fitted label is unchanged). Canvas loss
// (test stubs) makes everything "fit" — the CSS overflow guard stays as backstop.
let fitMeasureCtx: CanvasRenderingContext2D | null | undefined;
function labelMeasurer(el: any): (s: string) => number {
  const doc: Document | null | undefined = el?.ownerDocument;
  if (!doc) return () => 0;
  if (fitMeasureCtx === undefined) {
    try { fitMeasureCtx = doc.createElement("canvas").getContext("2d"); } catch { fitMeasureCtx = null; }
  }
  const ctx = fitMeasureCtx;
  if (!ctx) return () => 0;
  const cs = doc.defaultView?.getComputedStyle(el);
  if (cs) ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  return (s: string) => ctx.measureText(s).width;
}

function useFitLabel(text: string, kind: "name" | "path"): [string, any] {
  const ref = useRef<any>(null);
  const [label, setLabel] = useState(text);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const avail = el.clientWidth;
    if (!(avail > 0)) return;
    const m = labelMeasurer(el);
    if (m(text) <= avail) { setLabel((prev) => (prev === text ? prev : text)); return; }
    const fit = kind === "path" ? middleEllipsisPathToFit(text, avail, m) : middleEllipsisNameToFit(text, avail, m);
    setLabel((prev) => (prev === fit ? prev : fit));
  });
  return [label, ref];
}

// A directory listing can hold thousands of entries (temp/output dirs). Rendering every row at once
// freezes the tree: each row carries icons, hover menus and a width measurement. Show a window of
// rows and append the next page when the sentinel near the bottom scrolls into view (or on click).
const TREE_PAGE_ROWS = 200;
const TOUCH_LONG_PRESS_MS = 500;
const TOUCH_LONG_PRESS_TOLERANCE = 8;
let touchOnlyPointerCache: boolean | null = null;
/** Whether the primary pointer is touch-only (phones/tablets): native drag is unavailable there. */
function isTouchOnlyPointer(): boolean {
  if (touchOnlyPointerCache !== null) return touchOnlyPointerCache;
  try {
    touchOnlyPointerCache = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(hover: none), (pointer: coarse)").matches;
  } catch { touchOnlyPointerCache = false; }
  return touchOnlyPointerCache;
}
function useTreeWindow<T>(items: T[], resetKey?: unknown) {
  const [limit, setLimit] = useState(TREE_PAGE_ROWS);
  useEffect(() => { setLimit(TREE_PAGE_ROWS); }, [resetKey]);
  // A reload may return fewer rows than already revealed (files deleted): never render past the list.
  useEffect(() => { setLimit((n) => Math.min(n, Math.max(items.length, TREE_PAGE_ROWS))); }, [items.length]);
  const shown = items.length > limit ? items.slice(0, limit) : items;
  const remaining = items.length - shown.length;
  const showMore = useCallback(() => { setLimit((n) => Math.min(items.length, n + TREE_PAGE_ROWS)); }, [items.length]);
  const moreRef = useRef<HTMLDivElement | null>(null);
  // Re-observe after each append: a tall viewport keeps the sentinel visible and must keep filling,
  // while scrolling to the bottom re-enters the rootMargin on the next page.
  useEffect(() => {
    const el = moreRef.current;
    if (!el || remaining <= 0 || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) showMore(); }, { rootMargin: "400px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [limit, items.length, remaining, showMore]);
  return { shown, remaining, showMore, moreRef };
}
function MoreRow(p: { indent: number; remaining: number; showMore: () => void; moreRef: any; t: TFn }) {
  return (
    <div ref={p.moreRef} data-folder-more={p.remaining} style={{ paddingLeft: p.indent, height: 24, display: "flex", alignItems: "center" }}>
      <button type="button" onClick={p.showMore}
        style={{ border: "none", background: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: 11, padding: "0 4px", height: 20, borderRadius: 4 }}>
        {p.t("files.showMore", { count: p.remaining })}
      </button>
    </div>
  );
}

/** Metadata read from a rendered tree row (keyboard navigation works on the visible DOM order). */
type FolderRowMeta = { el: HTMLElement; path: string; name: string; isDir: boolean; open: boolean };
function folderRowMetaOf(el: HTMLElement): FolderRowMeta {
  const path = el.getAttribute("data-file-node") || "";
  const name = el.getAttribute("data-file-name") || lastSeg(path) || path;
  return {
    el,
    path,
    name,
    isDir: el.getAttribute("data-file-dir") === "1",
    open: el.getAttribute("data-file-open") === "1",
  };
}
function isRenderedElement(el: HTMLElement): boolean {
  try { return el.getClientRects().length > 0; } catch { return true; }
}
function visibleFolderRows(rootEl: HTMLElement | null): FolderRowMeta[] {
  if (!rootEl) return [];
  return Array.from(rootEl.querySelectorAll<HTMLElement>("[data-file-node]"))
    .filter(isRenderedElement)
    .map(folderRowMetaOf);
}
function findFolderRow(rootEl: HTMLElement | null, path: string): HTMLElement | null {
  if (!rootEl || !path) return null;
  const rows = rootEl.querySelectorAll<HTMLElement>("[data-file-node]");
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].getAttribute("data-file-node") === path) return rows[i];
  }
  return null;
}
function searchResultRowsOf(rootEl: HTMLElement | null): HTMLElement[] {
  if (!rootEl) return [];
  return Array.from(rootEl.querySelectorAll<HTMLElement>("[data-search-row], [data-file-node]"))
    .filter(isRenderedElement);
}

function TreeNode(o: any) {
  const node=o.node, depth=o.depth, cwd=o.cwd, expanded=o.expanded, onToggle=o.onToggle, onOpenFile=o.onOpenFile, onOpenFolder=o.onOpenFolder, onAtMention=o.onAtMention, onTrash=o.onTrash, onChanged=o.onChanged, gitByPath=o.gitByPath, changedDirs=o.changedDirs, hlPath=o.highlightPath, tt=o.t, root=o.root;
  const isGitRepo: boolean = o.isGitRepo === true; // parent scan says this dir carries its own .git
  const parentGitScope: string = o.gitScope || root; // nearest repo dir at or above self
  const onNestedStatus: (dir: string, files: any[] | null) => void = o.onNestedStatus || (() => {});
  const onGitChanged: () => void = o.onGitChanged || (() => {});
  const onRequestDiscard: undefined | ((o: { title: string; message: string; run: () => void }) => void) = o.onRequestDiscard;
  const selMode: boolean = o.selMode === true;
  const selSelected: boolean = o.selSelected === true;
  const onSelectRow: undefined | ((fp: string, on: boolean) => void) = o.onSelectRow;
  const showIgnored: boolean = o.showIgnored === true;
  const showIgnoredRef = useRef(showIgnored); showIgnoredRef.current = showIgnored;
  const refreshKey: number = o.refreshKey ?? 0;
  const [children, setChildren] = useState<any[]>(node.children||[]);
  const [loaded, setLoaded] = useState<boolean>(node.loaded||false);
  const [loading, setLoading] = useState(false);
  const childWindow = useTreeWindow(children, node.fullPath);
  const [hovered, setHovered] = useState(false);
  // A row menu is open (hover buttons or the context menu): keep the metadata out of its way.
  const [menuOpen, setMenuOpen] = useState(false);
  // Right-click point: the row's own ⋮ menu opens there (same items as the hover menu).
  const [ctxAnchor, setCtxAnchor] = useState<{ x: number; y: number } | null>(null);
  const longPressRef = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number; cleanup: () => void } | null>(null);
  const touchPointerRef = useRef(false);
  const suppressClickAtRef = useRef(0);
  const cancelLongPress = useCallback(() => {
    const p = longPressRef.current;
    if (!p) return;
    clearTimeout(p.timer);
    p.cleanup();
    longPressRef.current = null;
  }, []);
  const openRowMenuAt = useCallback((x: number, y: number, fromTouch: boolean) => {
    if (fromTouch) suppressClickAtRef.current = Date.now();
    setHovered(true);
    setCtxAnchor({ x, y });
  }, []);
  // Touch long-press opens the row menu; a mouse pointerdown keeps native drag-and-drop.
  const beginLongPress = useCallback((e: any) => {
    if (e.pointerType === "mouse" || e.button !== 0) { touchPointerRef.current = false; return; }
    touchPointerRef.current = true;
    cancelLongPress();
    const doc = e.currentTarget?.ownerDocument || document;
    const onScroll = () => cancelLongPress();
    doc.addEventListener("scroll", onScroll, true);
    const x = e.clientX, y = e.clientY;
    const timer = setTimeout(() => {
      const p = longPressRef.current;
      if (!p) return;
      p.cleanup();
      longPressRef.current = null;
      openRowMenuAt(p.x, p.y, true);
    }, TOUCH_LONG_PRESS_MS);
    longPressRef.current = { timer, x, y, cleanup: () => doc.removeEventListener("scroll", onScroll, true) };
  }, [cancelLongPress, openRowMenuAt]);
  const moveLongPress = useCallback((e: any) => {
    const p = longPressRef.current;
    if (!p) return;
    if (Math.abs(e.clientX - p.x) > TOUCH_LONG_PRESS_TOLERANCE || Math.abs(e.clientY - p.y) > TOUCH_LONG_PRESS_TOLERANCE) cancelLongPress();
  }, [cancelLongPress]);
  useEffect(() => cancelLongPress, [cancelLongPress]);
  const consumeSuppressedClick = useCallback(() => {
    if (Date.now() - suppressClickAtRef.current < 1000) { suppressClickAtRef.current = 0; return true; }
    return false;
  }, []);
  // Width-aware name label: full name while it fits the actual span width; the
  // head+…+tail fit search only kicks in when the text really overflows.
  const [nameLabel, nameLabelRef] = useFitLabel(node.name, "name");
  // 子树刷新序号：本节点被强拉时递增，向下传给已挂载的子孙节点，实现只刷本子树不动其他分支
  const [downSeq, setDownSeq] = useState(0);
  const parentSeq: number = o.refreshSeq ?? 0;
  const open = expanded.has(node.fullPath);
  // Only the newest concurrent fetch may land (a late response must not overwrite the list or clear loading).
  const loadGenRef = useRef(0);
  const loadChildren = useCallback(async (force?: boolean)=>{ if(loaded&&!force) return; const gen=++loadGenRef.current; setLoading(true); try{ const e=await fetchEntries(apiUrl, node.fullPath, { force, showIgnored: showIgnoredRef.current }); if(gen!==loadGenRef.current) return; setChildren(e); setLoaded(true);}catch{/* noop */}finally{ if(gen===loadGenRef.current) setLoading(false); } }, [loaded, node.fullPath]);
  useEffect(()=>{ if(open&&!loaded) loadChildren(); }, [open, loaded, loadChildren]);
  // Nested-repo detection among children (plan §3.5): scan once children are listed; forced
  // paths (refresh / live change / parent subtree refresh) invalidate the scan cache first so
  // the rescan is real. scanSeq doubles as the NestedGit re-probe bump.
  const [childRepos, setChildRepos] = useState<string[]>(() => peekNestedRepos(node.fullPath) ?? []);
  const [scanSeq, setScanSeq] = useState(0);
  // Subtree reload with nested-scan invalidation: every forced path goes through here.
  const reloadSubtree = useCallback(()=>{ invalidateNestedRepos(node.fullPath); setScanSeq((s)=>s+1); loadChildren(true); }, [loadChildren, node.fullPath]);
  useEffect(() => {
    if (!loaded) return;
    let c = false;
    fetchNestedRepos(apiUrl, node.fullPath).then((rs) => { if (!c) setChildRepos((prev) => (prev.length === rs.length && prev.every((p, i) => p === rs[i])) ? prev : rs); }).catch(() => { /* keep the previous list */ });
    return () => { c = true; };
  }, [loaded, children, node.fullPath]);
  // 根工具栏「刷新」：refreshKey 变化时已加载过的子树强制重拉（含折叠态，再展开即新内容）
  const rkRef = useRef(refreshKey);
  useEffect(()=>{ if(rkRef.current===refreshKey) return; rkRef.current=refreshKey; if(loaded) reloadSubtree(); }, [refreshKey, loaded, reloadSubtree]);
  // 父节点发起的子树刷新：强拉自己并继续向自己的子树传播
  const seqRef = useRef(parentSeq);
  const downSeqRef = useRef(0);
  useEffect(()=>{ if(seqRef.current===parentSeq) return; seqRef.current=parentSeq; if(loaded){ reloadSubtree(); downSeqRef.current+=1; setDownSeq(downSeqRef.current); } }, [parentSeq, loaded, reloadSubtree]);
  // 目录内发生变更（新建/上传/删除）：已展开时 force 刷新本子树，再冒泡到根刷新。
  const handleChanged = useCallback((changedDir?: string)=>{
    if(changedDir && pathIsWithin(node.fullPath, changedDir)) reloadSubtree();
    onChanged?.(changedDir);
  }, [node.fullPath, reloadSubtree, onChanged]);
  // 目录菜单「刷新」：只递归刷新本目录子树（自拉 + 向下传播），不冒泡到根、不闪全树
  const handleRefreshTree = useCallback(()=>{
    reloadSubtree();
    if(loaded){ downSeqRef.current+=1; setDownSeq(downSeqRef.current); }
  }, [loaded, reloadSubtree]);
  // Nested-repo git writes (pull/checkout/merge/commit…) add/remove files at any depth of the
  // subtree. The dir watch is non-recursive, so deep changes never produce a frame: reload the
  // subtree ourselves (nested scan + downward propagation), drop its cached listings (a
  // collapsed/unmounted dir must not come back stale on the next expand), then keep notifying
  // the outer repo so its badges / submodule pointer refresh as before.
  const handleNestedGitChanged = useCallback(()=>{
    invalidateEntriesUnder(node.fullPath);
    handleRefreshTree();
    onGitChanged();
  }, [node.fullPath, handleRefreshTree, onGitChanged]);
  // Directory live watch (borrow plan §2.4): watch expanded dirs only (DSH perf discipline); frame →
  // invalidate cache + force-reload this subtree; trailing throttle merges bursts. Ignored dirs are
  // not watched at all: their churn never changes a listing or a git badge. `onLiveChange` lets the
  // root refresh git badges (throttled) without re-fetching the whole tree.
  const watchThrottleRef = useRef(0);
  useEffect(()=>{
    if(!open || !loaded || node.ignored) return;
    return watchDir(node.fullPath, ()=>{
      const now = Date.now();
      if(now - watchThrottleRef.current < 600) return;
      watchThrottleRef.current = now;
      invalidateEntries(node.fullPath);
      reloadSubtree();
      o.onLiveChange?.();
    });
  }, [open, loaded, node.fullPath, node.ignored, reloadSubtree, o.onLiveChange]);
  // 点击处理：点前半段（文件名附近）开文件/展开；点后部触发操作区（小屏无悬停等效）。
  // 搜索结果里的命中目录同样展开（懒加载真实内容）；要新 tab 打开用 hover 的「打开」按钮。
  const handleClick = useCallback(()=>{
    if (consumeSuppressedClick()) return;
    if(node.isDir){ const n=!open; onToggle(node.fullPath, n); if(n&&!loaded) loadChildren(); } else { onOpenFile(node.fullPath); }
  }, [consumeSuppressedClick, node, open, loaded, loadChildren, onOpenFile, onToggle]);
  const handleRowClick = useCallback((e: any)=>{
    if(node.isDir) return; // 目录行不用
    if (consumeSuppressedClick()) return;
    if(e.target.closest("[data-fileops]")) return; // 点操作区不冒泡
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    // 点后 40% 等效悬停，显示操作区（大小屏一致）
    if(relX>=0.6){ setHovered(true); return; }
    // 点行其余区域 → 开文件
    handleClick();
  }, [node.isDir, handleClick, consumeSuppressedClick]);
  const norm = normSlash(node.fullPath)!;
  const git = gitByPath.get(norm);
  const containsGit = node.isDir && (git!==undefined || changedDirs.has(norm));
  // Nearest repo dir at or above self: this row's own menus (Git Review) scope there.
  const myScope = isGitRepo ? node.fullPath : parentGitScope;
  const indent = 8 + (depth + 1) * 14;
  const rowMeta = buildRowMeta(node);
  const baseTitle = node.ignored ? (node.name === ".git" ? ct("files.ignoredGitInternalTip", { path: node.fullPath }) : ct("files.ignoredByRulesTip", { path: node.fullPath })) : node.fullPath;
  const nameTitle = rowMeta ? `${baseTitle}\n${rowMeta.tip}` : baseTitle;
  const touchOnly = isTouchOnlyPointer();
  return (
    <div key="row" role="none">
      <div key="row-inner" className="aiti-folder-row" data-file-node={node.fullPath} data-file-name={node.name} data-file-dir={node.isDir?"1":"0"} data-file-open={node.isDir&&open?"1":"0"} role="treeitem" aria-selected={node.fullPath===hlPath?"true":undefined} onClick={node.isDir?handleClick:handleRowClick} onMouseEnter={()=>setHovered(true)} onMouseLeave={()=>setHovered(false)}
        onPointerDown={beginLongPress} onPointerMove={moveLongPress} onPointerUp={cancelLongPress} onPointerCancel={cancelLongPress}
        onContextMenu={(e:any)=>{
          e.preventDefault(); e.stopPropagation();
          cancelLongPress();
          if (touchPointerRef.current) {
            // A browser contextmenu arriving after our long-press timer must not move the anchor.
            if (Date.now() - suppressClickAtRef.current < 1000) return;
            openRowMenuAt(e.clientX, e.clientY, true);
          } else {
            openRowMenuAt(e.clientX, e.clientY, false);
          }
        }}
        draggable={!node.isDir && !touchOnly}
        onDragStart={(e:any)=>{ if (touchPointerRef.current) { e.preventDefault(); return; } try { e.dataTransfer.setData("text/plain", buildAtText(node.fullPath) + " "); e.dataTransfer.setData("application/x-aiti-file-path", node.fullPath); e.dataTransfer.effectAllowed = "copyLink"; } catch { /* noop */ } }}
        style={{ position:"relative", display:"flex", alignItems:"center", gap:4, paddingLeft:8+depth*14, paddingRight:8, height:24, cursor:"pointer", background: node.fullPath===hlPath ? "rgba(79,142,247,0.18)" : (selSelected?"rgba(79,142,247,0.10)":(hovered?"var(--bg-hover)":"transparent")), borderRadius:4, userSelect:"none" }}>
        {selMode && !node.isDir ? (
          <input type="checkbox" checked={selSelected} aria-label={tt("sidebar.multiselect")}
            onClick={(e:any)=>e.stopPropagation()}
            onChange={(e:any)=>onSelectRow?.(node.fullPath, e.target.checked === true)}
            style={{ width:11, height:11, margin:0, flexShrink:0, accentColor:"var(--accent)", cursor:"pointer" }} />
        ) : null}
        {node.isDir ? (
          <svg width={10} height={10} viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" style={{flexShrink:0, transform:open?"rotate(90deg)":"none", transition:"transform 0.1s"}}><polyline points="3 2 7 5 3 8"/></svg>
        ) : <span style={{width:10,flexShrink:0}} />}
        <span style={{flexShrink:0, display:"flex", alignItems:"center"}}>{node.isDir?<FolderIcon open={open}/>:(<FileTypeIconEl name={node.name} size={13}/>)}</span>
        <span ref={nameLabelRef} style={{fontSize:12, color: node.ignored ? "var(--text-dim, #777)" : "var(--text)", fontStyle: node.ignored ? "italic" : "normal", opacity: node.ignored ? 0.75 : 1, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", flex:1}} title={nameTitle}>{nameLabel}</span>
        {loading ? <svg width={10} height={10} viewBox="0 0 24 24" fill="none" stroke="var(--text-dim)" strokeWidth={2} strokeLinecap="round" style={{animation:"spin 0.8s linear infinite"}}><path d="M21 12a9 9 0 1 1-5.7-8.4"/></svg> : null}
        {(!hovered && !node.isDir && git) ? <GitBadge status={git} t={tt} /> : null}
        {(!hovered && containsGit) ? (
          <span title={tt("files.containsChangedFiles")} aria-label={tt("files.containsChangedFiles")} style={{width:14,height:14,flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center"}}>
            <span style={{width:6,height:6,borderRadius:"50%",background:"#d6a84b"}} />
          </span>
        ) : null}
        {rowMeta && !hovered && !menuOpen ? (
          <span className="aiti-folder-meta" title={rowMeta.tip}>
            {rowMeta.size ? <span className="aiti-folder-meta-size">{rowMeta.size}</span> : null}
            <span className="aiti-folder-meta-date">{rowMeta.date}</span>
          </span>
        ) : null}
        {(node.isDir) ? <DirOpsMenu dir={node.fullPath} hovered={hovered} onChanged={handleChanged} onRefresh={handleRefreshTree} onOpenFile={onOpenFile} onOpenFolder={onOpenFolder} onAtMention={onAtMention} onTrash={onTrash} t={tt} root={root} cwd={cwd} gitScope={myScope} anchor={ctxAnchor} onAnchorConsumed={()=>setCtxAnchor(null)} onOpenChange={setMenuOpen} /> : null}
        {(node.isDir && hovered) ? (
          <button onClick={e=>{e.stopPropagation(); handleRefreshTree();}} title={tt("files.refresh")} aria-label={tt("files.refresh")}
            style={{position:"absolute",right:128,top:"50%",transform:"translateY(-50%)",display:"flex",alignItems:"center",justifyContent:"center",height:20,width:22,padding:0,background:"var(--bg-panel)",border:"1px solid var(--border)",borderRadius:4,color:"var(--text-muted)",cursor:"pointer"}}><MiRefresh/></button>
        ) : null}
        {(node.isDir && hovered && onAtMention) ? (
          <button onClick={e=>{e.stopPropagation(); onAtMention(relTo(node.fullPath,cwd),false);}} title={tt("files.insertPathTitle")}
            style={{position:"absolute",right:80,top:"50%",transform:"translateY(-50%)",display:"flex",alignItems:"center",justifyContent:"center",height:20,width:22,padding:0,background:"var(--bg-panel)",border:"1px solid var(--border)",borderRadius:4,color:"var(--accent)",cursor:"pointer",fontSize:11,fontWeight:700}}>@</button>
        ) : null}
        {(node.isDir && hovered) ? (
          <button onClick={e=>{e.stopPropagation(); openNewWindow("folder", node.fullPath);}} title={tt("files.openNewWindow")}
            style={{position:"absolute",right:104,top:"50%",transform:"translateY(-50%)",display:"flex",alignItems:"center",justifyContent:"center",height:20,width:22,padding:0,background:"var(--bg-panel)",border:"1px solid var(--border)",borderRadius:4,color:"var(--accent)",cursor:"pointer",fontSize:11}}><NewWindowIcon/></button>
        ) : null}
        {(node.isDir && hovered) ? (
          <button onClick={e=>{e.stopPropagation(); onOpenFolder(node.fullPath, node.name);}} title={tt("files.openInPanel")}
            style={{position:"absolute",right:32,top:"50%",transform:"translateY(-50%)",display:"flex",alignItems:"center",justifyContent:"center",height:20,padding:"0 8px",background:"var(--bg-panel)",border:"1px solid var(--border)",borderRadius:4,color:"var(--accent)",cursor:"pointer",fontSize:11,fontWeight:600,whiteSpace:"nowrap"}}>{tt("files.open")}</button>
        ) : null}
        {(!node.isDir && (onAtMention||onTrash)) ? <FileOpsMenu filePath={node.fullPath} cwd={cwd} root={root} onOpenFile={onOpenFile} onOpenFolder={onOpenFolder} onAtMention={onAtMention} onTrash={onTrash} hovered={hovered} t={tt} onRefresh={handleChanged} gitScope={parentGitScope} missing={git?.status === "deleted"} anchor={ctxAnchor} onAnchorConsumed={()=>setCtxAnchor(null)} onOpenChange={setMenuOpen} /> : null}
      </div>
      {/* Nested git repo chip + inline changes section (mounted when the parent scan flagged this dir) */}
      {(node.isDir && isGitRepo) ? (
        <NestedGit dir={node.fullPath} indent={indent} bump={scanSeq} onStatus={onNestedStatus} onGitChanged={handleNestedGitChanged}
          onOpenFile={onOpenFile} onOpenFolder={onOpenFolder} onAtMention={onAtMention} onTrash={onTrash}
          onRequestDiscard={onRequestDiscard || ((o: any) => { void uiConfirm({ title: o.title, message: o.message, confirmText: ct("git.discardTitle"), cancelText: ct("files.cancel"), danger: true }).then((ok) => { if (ok) o.run(); }); })}
          t={tt} cwd={cwd} />
      ) : null}
      {(node.isDir && open) ? (
        <div key="tree" role="group">
          {childWindow.shown.map((ch:any)=> <TreeNode key={ch.fullPath} node={ch} depth={depth+1} cwd={cwd} expanded={expanded} refreshSeq={downSeq} onToggle={onToggle} onOpenFile={onOpenFile} onOpenFolder={onOpenFolder} onAtMention={onAtMention} onTrash={onTrash} onChanged={onChanged} onLiveChange={o.onLiveChange} gitByPath={gitByPath} changedDirs={changedDirs} highlightPath={hlPath} t={tt} root={root} showIgnored={showIgnored} selMode={selMode} selSelected={selSelected} onSelectRow={onSelectRow}
            isGitRepo={isNestedRepo(childRepos, ch.fullPath)}
            gitScope={isNestedRepo(childRepos, ch.fullPath) ? ch.fullPath : myScope}
            onNestedStatus={onNestedStatus} onGitChanged={onGitChanged} onRequestDiscard={onRequestDiscard} />)}
          {(childWindow.remaining > 0) ? <MoreRow indent={8+(depth+1)*14} remaining={childWindow.remaining} showMore={childWindow.showMore} moreRef={childWindow.moreRef} t={tt} /> : null}
          {(children.length===0 && loaded) ? <div key="empty" style={{paddingLeft:8+(depth+1)*14,fontSize:11,color:"var(--text-dim)",height:22,display:"flex",alignItems:"center"}}>{tt("files.noFiles")}</div> : null}
        </div>
      ) : null}
    </div>
  );
}


const REFRESH_CSS_ID = "aiti-folder-refresh-css";
/** The calm 2px refresh strip's keyframes (once per document). */
function ensureRefreshCss(): void {
  try {
    if (typeof document === "undefined" || document.getElementById(REFRESH_CSS_ID)) return;
    const el = document.createElement("style");
    el.id = REFRESH_CSS_ID;
    el.textContent = "@keyframes aiti-folder-refresh-pulse { 0%,100% { opacity: .25 } 50% { opacity: .85 } }";
    document.head.appendChild(el);
  } catch { /* no DOM (test stub) */ }
}

const ROW_META_CSS_ID = "aiti-folder-row-meta-css";
/** Row metadata layout: right-aligned columns, hidden stepwise when the row is narrow. */
function ensureRowMetaCss(): void {
  try {
    if (typeof document === "undefined" || document.getElementById(ROW_META_CSS_ID)) return;
    const el = document.createElement("style");
    el.id = ROW_META_CSS_ID;
    el.textContent = ".aiti-folder-row{container-type:inline-size;-webkit-touch-callout:none}"
      + ".aiti-folder-meta{display:flex;align-items:center;gap:5px;flex:none;margin-left:5px;font-size:10px;line-height:1;color:var(--text-dim);font-variant-numeric:tabular-nums;white-space:nowrap}"
      + ".aiti-folder-meta-size{min-width:44px;text-align:right}"
      + ".aiti-folder-meta-date{min-width:54px;text-align:right}"
      + "@container (max-width:300px){.aiti-folder-meta-size{display:none}}"
      + "@container (max-width:240px){.aiti-folder-meta{display:none}}"
      + "[data-folder-tree]:focus-visible{outline:2px solid var(--accent,#2563eb);outline-offset:-2px;border-radius:4px}"
      + "[data-folder-tree]:focus:not(:focus-visible){outline:none}";
    document.head.appendChild(el);
  } catch { /* no DOM (test stub) */ }
}

export function FolderBrowser(props: any) {
  const dense = props.dense === true; // sidebar 窄容器形态（FolderDockBlock）：工具栏横向可滚
  useEffect(()=>{ ensureRefreshCss(); ensureRowMetaCss(); }, []);
  // "Show ignored items" switch for this folder (per root; requests then carry hidden=1 and
  // ignored entries render dimmed). Dock faces receive it as a controlled prop from
  // folder-dock; a plain folder tab follows the same per-root stored switch itself.
  const showIgnoredControlled = typeof props.showIgnored === "boolean";
  // v3 dock 头单行化（方案 pi-web-dock-header-toolbar-plan §2.8）：传 dockItemKey = 本实例
  // 嵌入 dock 区块——工具条整行移除（按钮上提头行），命令/状态/菜单经 store 与 face 互通。
  const dockItemKey: string | undefined = typeof props.dockItemKey === "string" && props.dockItemKey ? props.dockItemKey : undefined;
  const dockHoist = Boolean(dockItemKey);
  // Dock instance this browser belongs to (left block / right-panel tab / float window): a
  // directory switch is recorded on the instance, so a refresh reopens in that directory
  // instead of the one the instance was created with.
  const instanceKey: string = dockItemKey || (typeof props.instanceKey === "string" ? props.instanceKey : "");
  const root0: string = props.filePath; const cwd: string = props.cwd;
  const onOpenFile = props.onOpenFile || (()=>{}); const onOpenFolder = props.onOpenFolder || (()=>{}); const onAtMention = props.onAtMention;
  // Instance browsing root recorded by an earlier switch (never for plain folder tabs).
  const recordedStart = (): string => (instanceKey && readItemRoot(instanceKey)) || root0;
  const startRoot: string = recordedStart();
  // 初始化：存活期内有快照 → 直接恢复展开状态与目录列表（切回零请求秒开，不闪 loading）
  const restoredRef = loadExpandedSnapshot(startRoot);
  const startShowIgnored = showIgnoredControlled ? props.showIgnored === true : isShowIgnored(startRoot);
  const cachedRootsRef = peekEntries(startRoot, startShowIgnored);
  const cachedListRef = peekList(startRoot, startShowIgnored);
  const [root, setRoot] = useState(startRoot);
  // Heal a home-relative root (`~/x` from a chat link or an older stored face): the file
  // API expands `~` server-side, but git endpoints require an absolute cwd.
  useEffect(() => {
    if (!isTildeFolderPath(root)) return;
    let alive = true;
    const target = root;
    void ensureAbsoluteFolderPath(target).then((abs) => {
      if (alive && abs !== target) setRoot((prev) => (prev === target ? abs : prev));
    });
    return () => { alive = false; };
  }, [root]);
  // Controlled by the dock faces; a plain folder tab follows the same per-root stored switch.
  const storedShowIgnored = useShowIgnored(root);
  const showIgnored = showIgnoredControlled ? props.showIgnored === true : storedShowIgnored;
  const [roots, setRoots] = useState<any[]>(cachedRootsRef ?? []);
  const rootWindow = useTreeWindow(roots, root);
  // 可上溯的父目录（后端按允许 file roots 判定；null = 已在可浏览边界，隐藏「上一个目录」按钮）
  const [parent, setParent] = useState<string | null>(cachedListRef?.parentPath ?? null);
  const [loading, setLoading] = useState(!cachedListRef); // Placeholder only without a cached listing (an expanded snapshot alone still counts as a first load).
  const [refreshing, setRefreshing] = useState(false); // Thin top strip: the old tree stays visible while new data loads.
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(()=>restoredRef ?? new Set());
  const [gitFiles, setGitFiles] = useState<any[]>([]);
  const [gitStats, setGitStats] = useState({additions:0,deletions:0});
  const [refreshKey, setRefreshKey] = useState(0);
  const [gitBump, setGitBump] = useState(0); // Directory live change → refresh git badges only, never re-fetch the tree.
  const [refreshDone, setRefreshDone] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadMsg, setUploadMsg] = useState<any>(null);
  const msgTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Transient success feedback (e.g. "moved to trash ✓"): clear uploadMsg after 3s and drop the timer on unmount so the notice never sticks around.
  useEffect(()=>{
    return ()=>{ if (msgTimerRef.current) { clearTimeout(msgTimerRef.current); msgTimerRef.current = null; } };
  }, []);
  const setTimedMsg = useCallback((msg: any, ms = 3000)=>{
    if (msgTimerRef.current) { clearTimeout(msgTimerRef.current); msgTimerRef.current = null; }
    setUploadMsg(msg);
    if (msg && msg.ok) {
      msgTimerRef.current = setTimeout(()=>{
        setUploadMsg(null);
        msgTimerRef.current = null;
      }, ms);
    }
  }, []);
  const [plusOpen, setPlusOpen] = useState(false);
  // dock 模式 + 按钮的头行锚点（face 经 request payload 传入；非 dock 模式用 plusRef 工具栏锚点）
  const [plusAnchor, setPlusAnchor] = useState<{ left: number; right: number; top: number; bottom: number } | null>(null);
  const [newKind, setNewKind] = useState<string | null>(null); // "file" | "folder" | null
  const [newName, setNewName] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [pendingTrash, setPendingTrash] = useState<any>(null); // { path, name, isDir } | null
  const [trashBusy, setTrashBusy] = useState(false);
  // In-page discard confirmation (shared ui-dialogs; never window.confirm).
  const requestDiscard = useCallback((o: { title: string; message: string; run: () => void }) => {
    void uiConfirm({
      title: o.title,
      message: o.message,
      confirmText: ct("git.discardTitle"),
      cancelText: ct("files.cancel"),
      danger: true,
    }).then((ok) => { if (ok) o.run(); });
  }, []);
  const [activePath, setActivePath] = useState<string | null>(null);
  const activePathRef = useRef<string | null>(null);
  activePathRef.current = activePath;
  const treeRef = useRef<HTMLDivElement | null>(null);
  const typeAheadRef = useRef<TypeAheadState | null>(null);
  const moreObserverRef = useRef<MutationObserver | null>(null);
  useEffect(() => () => {
    try { moreObserverRef.current?.disconnect(); } catch { /* noop */ }
    moreObserverRef.current = null;
  }, []);
  // Row rename modal (F2) state.
  const [rowRenameTarget, setRowRenameTarget] = useState<{ path: string; name: string; isDir: boolean } | null>(null);
  const [rowRenameValue, setRowRenameValue] = useState("");
  const [rowRenameBusy, setRowRenameBusy] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const dirUploadInputRef = useRef<HTMLInputElement | null>(null);
  const plusRef = useRef<HTMLDivElement | null>(null);
  // + 菜单固定定位（2026-09）：absolute 锚定会被两层 overflow 裁掉——dense 工具栏行自身
  // overflowX:auto（CSS 规则另一轴同时变 auto = 滚动容器），外层 sidebar-container/
  // StackCell/DockBody 全 hidden，菜单向下弹即被整段裁没（点了显示不出来）。改 fixed
  // 锚定 + 按钮矩形：首帧离屏 → 测量 → 下开（底部装不下且上方更宽则上翻）→ 视口钳制
  // （popup-anchor；transformed 祖先构成 fixed containing block 时按其原点校正）。
  const plusMenuRef = useRef<HTMLDivElement | null>(null);
  const [plusPos, setPlusPos] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    if (!plusOpen) return;
    const menu = plusMenuRef.current;
    if (!menu) return;
    // dock mode: anchor = header-button rect (passed via command payload); toolbar mode: the
    // toolbar + button. No anchor (create/upload fired from the dock ⋯ menu — no toolbar row):
    // fall back to upper-center viewport placement so the popup stays reachable.
    const a = plusAnchor ?? (plusRef.current ? plusRef.current.getBoundingClientRect() : null);
    if (!a) {
      const m0 = menu.getBoundingClientRect();
      setPlusPos({ left: Math.max(8, (window.innerWidth - m0.width) / 2), top: Math.max(8, Math.min(96, window.innerHeight * 0.18)) });
      return;
    }
    const m = menu.getBoundingClientRect();
    const gap = 4, pad = 8;
    let top = a.bottom + gap;
    const below = window.innerHeight - pad - top;
    const above = a.top - gap - pad;
    if (m.height > below && above > below) top = a.top - gap - m.height; // 上翻
    const c = clampToViewport(a.left, top, m.width, m.height, pad);
    const o = fixedOrigin(menu);
    const z = zoomFactorOf(menu);
    const next = { left: (c.left - o.x) / z, top: (c.top - o.y) / z };
    setPlusPos((cur) => (cur && cur.left === next.left && cur.top === next.top) ? cur : next);
  }, [plusOpen, newKind, plusAnchor]);
  // fixed 菜单不随内容滚（工具栏横向滚/树滚 → 滞留旧位 = 错位），任意容器滚动即关。
  useEffect(() => {
    if (!plusOpen) return;
    const onScroll = () => setPlusOpen(false);
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, [plusOpen]);
  // ⋯ 更多菜单（目录级共享菜单：与文件顶栏 aiti-editor FileToolbar 的 ⋯ 集合对齐 + 目录特有项）
  const [moreOpen, setMoreOpen] = useState(false);
  const [morePos, setMorePos] = useState<{ left: number; top: number } | null>(null);
  const [moreRename, setMoreRename] = useState(false);
  const [moreRenameName, setMoreRenameName] = useState("");
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreInfoOpen, setMoreInfoOpen] = useState(false);
  // Inline create inside the ⋯ menu (same UX as the + menu: icon row opens the name input;
  // on success the menu closes and a created file opens right away)
  const [moreKind, setMoreKind] = useState<string | null>(null); // "file" | "folder" | null
  const [moreName, setMoreName] = useState("");
  // 根目录移动/复制弹窗：null=关，"move"/"copy"=弹窗模式（共用 TransferDialog）
  const [moreTransfer, setMoreTransfer] = useState<null | "move" | "copy">(null);
  const moreRef = useRef<HTMLDivElement | null>(null);
  // ── 钉住 + 批量关闭（对齐 aiti-editor ⋯ 菜单 5 条；作用域=folder tab）──
  // 钉住定义 = 区块清单 pin（一个定义一个展示，跨面同步）；翻转后事件回灌驱动菜单 ✓ 刷新
  const [, setUiTick] = useState(0);
  // 当前 tab id：fileViewer props.filePath 是 tab 打开路径（内部切根不回写宿主）→ "folder:"+root0 恒可定位本 tab
  const tabId = folderTabId(root0);
  // dock 面板形态感知：非 closed（docked/floating）= 停靠/浮窗面（TabBar id = dock:<key>，
  // 关闭须走状态机 closePanel）；closed = 旧式独立 fileViewer folder tab（走 closeFileTabs）。
  const panelKey = folderItemKey(root0);
  const panelState = usePresent(panelKey);
  const isDockPanel = panelState !== "closed";
  const isTabPinned = () => isFolderPinned(root0);
  const toggleTabPin = () => {
    toggleFolderPin(root0);
    setUiTick((n) => n + 1);
    setTimedMsg({ ok: isFolderPinned(root0) ? t("files.pinDone") : t("files.unpinDone") });
  };
  // 关闭当前 folder 面板/tab（无脏状态，直接关；批量关闭见 batchCloseTabs）
  const closeCurrentTab = () => { if (isDockPanel) closePanel(panelKey); else closeFileTabs([tabId]); };
  // 批量关闭 folder tab：all/left/right；钉住的不关；当前 tab 不在批量范围（用「关闭」单独处理）。
  // 文件 tab 不碰：脏确认归 aiti-editor（其批量关闭也跳过 folder tab，两类 tab 互不越界）
  const batchCloseTabs = (mode: "all" | "left" | "right") => {
    const tabs = getFileTabs().filter((x) => x.kind === "folder");
    const activeIdx = tabs.findIndex((x) => x.id === tabId);
    const targets = tabs.filter((x, i) => {
      if (x.id === tabId) return false;
      const p = x.id.startsWith("folder:") ? x.id.slice("folder:".length) : "";
      if (x.pinned || (p && isFolderPinned(p))) return false; // 钉住不受批量关闭影响
      if (mode === "all") return true;
      if (mode === "left") return i < activeIdx;
      if (mode === "right") return i > activeIdx;
      return false;
    });
    if (targets.length === 0) return;
    closeFileTabs(targets.map((x) => x.id));
    setTimedMsg({ ok: t("files.batchClosed", { count: targets.length }) });
  };
  // ── 文件搜索（对齐 pi-web 原版 FileExplorer）：/api/file-index 复用 @ mention 缓存索引，
  // 结果 buildSearchTree 折叠成树（预展开含匹配的祖先目录；有查询时替换普通树）──
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchPaths, setSearchPaths] = useState<string[]>([]);
  const [dirHits, setDirHits] = useState<Set<string>>(new Set()); // 命中目录（相对路径）——展开时懒加载真实全量内容，区别于纯祖先的过滤视图
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchExpanded, setSearchExpanded] = useState<Set<string>>(new Set());
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchResultsRef = useRef<HTMLDivElement | null>(null);
  const [searchSel, setSearchSel] = useState(-1);
  const searchSelRef = useRef(-1);
  const [searchActivePath, setSearchActivePath] = useState<string | null>(null);
  const hasSearchQuery = searchQuery.trim().length > 0;
  // ── 正文模式（P2 文档全文检索，复用 aiti-doc-center services.docs，经本扩展 server 代理）──
  const [searchMode, setSearchMode] = useState<"files" | "fulltext" | "content">("files");
  // ── Content mode (borrow plan §2.5: workspace ripgrep bounded search via this extension's server content-search) ──
  const [contentMatches, setContentMatches] = useState<any[]>([]);
  const [contentTruncated, setContentTruncated] = useState(false);
  const [contentFiles, setContentFiles] = useState(0);
  const [rgAvailable, setRgAvailable] = useState<boolean | null>(null); // null = unknown; false = rg absent (hide the content tab)
  const [docItems, setDocItems] = useState<any[]>([]);
  const [docsAvailable, setDocsAvailable] = useState<boolean | null>(null); // null=未知（页签默认显示；首次请求后由 server available 定）
  const [fullScope, setFullScope] = useState(false); // 跳过当前 root 前缀过滤，看全部 workspace 的命中
  // ── Search history (VS Code search-box analogue): one local list per project root plus
  //    a global list, mirrored to the host KV (`folder.search-history`). Up/Down walks it,
  //    the clock picks, Enter / opening a hit / closing the panel records. ──
  const {
    history: searchHistory,
    remember: rememberQuery,
    remove: removeHistoryEntry,
    clear: clearHistory,
  } = useSearchHistory({ apiUrl, storageKey: SEARCH_HISTORY_KEY, category: SEARCH_HISTORY_CATEGORY, active: searchOpen, root });
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyWalkRef = useRef<HistoryWalk | null>(null);
  // A query/mode/root/panel change always starts the result selection over.
  useEffect(() => {
    searchSelRef.current = -1;
    setSearchSel(-1);
    setSearchActivePath(null);
  }, [searchQuery, searchMode, root, searchOpen]);
  // Switching roots drops the previous root's selection and any pending type-ahead buffer.
  useEffect(() => {
    setActivePath(null);
    activePathRef.current = null;
    typeAheadRef.current = null;
  }, [root]);
  const pickHistory = useCallback((query: string) => {
    historyWalkRef.current = null;
    setSearchQuery(query);
    setHistoryOpen(false);
    searchInputRef.current?.focus();
  }, []);
  const clearHistoryEntries = useCallback(() => {
    historyWalkRef.current = null;
    clearHistory();
    setHistoryOpen(false);
  }, [clearHistory]);
  // ── Multi-select batch actions (borrow plan §2.6: check arbitrary files → @ new session / trash; file-row checkboxes) ──
  const [selMode, setSelMode] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [selBusy, setSelBusy] = useState(false);
  const toggleSelectRow = useCallback((fp: string, on: boolean) => {
    setSelectedPaths(prev => { const n = new Set(prev); if (on) n.add(fp); else n.delete(fp); return n; });
  }, []);
  const exitSelMode = useCallback(() => { setSelMode(false); setSelectedPaths(new Set()); }, []);
  // Batch @ into a new session: one @-mention per line (multi-line text brought in at once)
  const batchAtNew = useCallback(async () => {
    if (selectedPaths.size === 0) return;
    try {
      const text = [...selectedPaths].map((p) => buildAtText(p)).join("\n");
      await openNewSessionWithExtSvc({ text, targetDir: root, targetPath: root, currentCwd: cwd, apiUrl, extSvc });
    } catch { /* noop */ }
  }, [selectedPaths, root, cwd]);
  // Batch trash: POST /trash {paths[]} (system trash, recoverable) → invalidate cache + refresh + clear selection
  const batchTrash = useCallback(async () => {
    if (selectedPaths.size === 0 || selBusy) return;
    setSelBusy(true);
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-folder/trash"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paths: [...selectedPaths] }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) { setUploadMsg({ err: d.error || ("HTTP " + r.status) }); return; }
      setTimedMsg({ ok: t("sidebar.batchTrashDone", { n: selectedPaths.size }) });
      setSelectedPaths(new Set());
      invalidateEntries(root);
      setRefreshKey(k => k + 1); // the /api/git/status effect depends on refreshKey — badges re-pull with it
    } catch (e: any) { setUploadMsg({ err: e && e.message ? e.message : String(e) }); }
    finally { setSelBusy(false); }
  }, [selectedPaths, selBusy, root]);
  // 最新 root/expanded 镜像：卸载/切根时写快照用
  const stateRef = useRef({ root, expanded });
  stateRef.current = { root, expanded };
  useEffect(() => () => saveExpandedSnapshot(stateRef.current.root, stateRef.current.expanded), []);
  useEffect(()=>{ setRoot(recordedStart()); }, [root0]);
  // 切换目录/工作区：搜索展开集按绝对路径存，旧 root 的集合全部失效，清空（输入保留，防抖请求按新 root 自动重发）
  useEffect(()=>{ setSearchExpanded(new Set()); setDirHits(new Set()); setDocItems([]); setContentMatches([]); }, [root0]);
  // 搜索请求（文件模式）：150ms 防抖 + AbortController（仅输入变化竞态取消；切目录立即重搜）。
  // 文件与目录条目都保留——目录命中可展开查看真实全量内容。
  useEffect(() => {
    if (!searchOpen || searchMode !== "files") return;
    const query = searchQuery.trim();
    if (!query) { setSearchPaths([]); setDirHits(new Set()); setSearchLoading(false); setSearchError(false); return; }
    const controller = new AbortController();
    setSearchLoading(true); setSearchError(false);
    const timer = setTimeout(() => {
      // POST body 传 cwd/q：绝对路径不进 URL（访问日志/代理日志安全）
      fetch(apiUrl("/api/file-index"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: root, q: query }),
        signal: controller.signal,
      })
        .then(r => r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)))
        .then((d: any) => {
          const ms = (d.matches || []) as any[];   // 文件与目录都保留（目录条目服务端已参与评分 +10）
          setSearchPaths(ms.map((e: any) => e.path as string));
          setDirHits(new Set(ms.filter((e: any) => e.isDir).map((e: any) => e.path as string)));
        })
        .catch(() => { if (!controller.signal.aborted) { setSearchPaths([]); setSearchError(true); } })
        .finally(() => { if (!controller.signal.aborted) setSearchLoading(false); });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [root, searchOpen, searchMode, searchQuery]);
  // 搜索请求（正文模式）：同款防抖，走本扩展 server 代理（server 进程内消费 doc-center services.docs）。
  // server 拉全量（limit 200），当前 root 前缀过滤在客户端做——doc-center 的 under 按「收集时 root」前缀匹配，
  // 子目录 root 下搜不到父 workspace 收集的文档（方案 §5.2）。
  useEffect(() => {
    if (!searchOpen || searchMode !== "fulltext") return;
    const query = searchQuery.trim();
    if (!query) { setDocItems([]); setSearchLoading(false); setSearchError(false); return; }
    const controller = new AbortController();
    setSearchLoading(true); setSearchError(false);
    const timer = setTimeout(() => {
      fetch(apiUrl("/api/extensions/aiti-folder/doc-search"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ q: query, limit: 200 }),
        signal: controller.signal,
      })
        .then(r => r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)))
        .then((d: any) => {
          if (d.available !== true) {
            // doc-center 未装/未启用：隐藏「正文」页签、回落文件模式、通知一次
            setDocsAvailable(false);
            setSearchMode("files");
            setDocItems([]);
            setUploadMsg({ err: t("sidebar.docCenterUnavailable") });
            return;
          }
          setDocsAvailable(true);
          setDocItems(Array.isArray(d.items) ? d.items : []);
        })
        .catch(() => { if (!controller.signal.aborted) { setDocItems([]); setSearchError(true); } })
        .finally(() => { if (!controller.signal.aborted) setSearchLoading(false); });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [root, searchOpen, searchMode, searchQuery]);
  // Content-mode request (borrow plan §2.5): same debounce; server ripgrep bounded (≤200 matches / 60 files / 8s),
  // rg absent → hide the tab and fall back to files mode; stale responses dropped via request seq (spawn cannot AbortController).
  const contentReqSeq = useRef(0);
  useEffect(() => {
    if (!searchOpen || searchMode !== "content") return;
    const query = searchQuery.trim();
    if (!query) { setContentMatches([]); setContentTruncated(false); setContentFiles(0); setSearchLoading(false); setSearchError(false); return; }
    const seq = ++contentReqSeq.current;
    setSearchLoading(true); setSearchError(false);
    const timer = setTimeout(() => {
      fetch(apiUrl("/api/extensions/aiti-folder/content-search"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ root, q: query }),
      })
        .then(r => r.json().then((d: any) => ({ status: r.status, d })).catch(() => ({ status: r.status, d: null })))
        .then(({ status, d }) => {
          if (seq !== contentReqSeq.current) return; // stale
          if (d && d.rgMissing) { setRgAvailable(false); setSearchMode("files"); setUploadMsg({ err: t("sidebar.rgUnavailable") }); return; }
          if (status !== 200 || !d?.ok) { setContentMatches([]); setSearchError(true); return; }
          setRgAvailable(true);
          setContentMatches(Array.isArray(d.matches) ? d.matches : []);
          setContentTruncated(d.truncated === true);
          setContentFiles(Number(d.files) || 0);
        })
        .catch(() => { if (seq === contentReqSeq.current) { setContentMatches([]); setSearchError(true); } })
        .finally(() => { if (seq === contentReqSeq.current) setSearchLoading(false); });
    }, 150);
    return () => clearTimeout(timer);
  }, [root, searchOpen, searchMode, searchQuery]);
  // Group content results (keep rg relevance order; 3 preview lines per file)
  const contentGroups = useMemo(() => groupContentMatches(contentMatches, 3), [contentMatches]);
  // Flattened render indexes: group headers and their preview rows share one sequence
  // (matches the DOM order the search-result keyboard selection walks).
  const contentRowIndex = useMemo(() => {
    let seq = 0;
    return contentGroups.map((g: any) => {
      const headerIndex = seq;
      seq += 1;
      const previews = (g.previews || []).map((m: any) => {
        const index = seq;
        seq += 1;
        return { m, index };
      });
      return { g, headerIndex, previews };
    });
  }, [contentGroups]);
  // Content-search hit: open the file at its line — the host viewer centres and marks the
  // range, and the editor takeover reveals it. The injected onOpenFile callback carries
  // no options, so go through the ctx API (same capability, plus lines); fall back to it
  // when the host has no ctx openFile.
  const openContentHit = useCallback((path: string, line: number) => {
    const n = Number.isFinite(line) && line >= 1 ? Math.floor(line) : 1;
    rememberQuery(searchQuery);
    if (!openFile(path, lastSeg(path), { lines: { start: n, end: n } })) onOpenFile(path);
  }, [onOpenFile, rememberQuery, searchQuery]);
  // 打开搜索条时自动聚焦输入框
  useEffect(() => { if (searchOpen) searchInputRef.current?.focus(); }, [searchOpen]);
  // 结果渲染成树：含匹配文件的祖先目录自动展开（只增不删，保留用户手动折叠）
  useEffect(() => {
    if (searchPaths.length === 0) return;
    const dirs = new Set<string>();
    for (const relative of searchPaths) {
      const parts = relative.split("/");
      let path = "";
      for (let i = 0; i < parts.length - 1; i++) { path = path ? path + "/" + parts[i] : parts[i]; dirs.add(joinPath(root, path)!); }
    }
    setSearchExpanded(prev => {
      let changed = false; const next = new Set(prev);
      for (const dir of dirs) if (!next.has(dir)) { next.add(dir); changed = true; }
      return changed ? next : prev;
    });
  }, [root, searchPaths]);
  const searchRoots = useMemo(() => {
    // 命中目录（即使无子命中、树角色为叶子）也纠正为目录节点；
    // 展开时懒加载真实全量内容（不过滤）；纯祖先目录保持预填充命中子树（过滤视图）
    const toNode = (n: SearchTreeNode): any => {
      const isHitDir = dirHits.has(n.path);
      return { name: n.name, fullPath: joinPath(root, n.path), isDir: n.isDir || isHitDir, size: 0, children: isHitDir ? [] : n.children.map(toNode), loaded: !isHitDir };
    };
    return buildSearchTree(searchPaths).map(toNode);
  }, [root, searchPaths, dirHits]);
  // 开/关搜索：关闭时清空输入与结果、模式复位文件（下次打开是干净状态）
  const toggleSearch = useCallback(() => {
    if (searchOpen) { rememberQuery(searchQuery); setSearchOpen(false); setSearchQuery(""); setSearchPaths([]); setDirHits(new Set()); setDocItems([]); setSearchError(false); setSearchLoading(false); setSearchExpanded(new Set()); setSearchMode("files"); setContentMatches([]); setContentTruncated(false); setContentFiles(0); setHistoryOpen(false); }
    else setSearchOpen(true);
  }, [searchOpen, searchQuery, rememberQuery]);
  // Locate in tree (borrow plan §2.5): close search (normal tree renders again) → reuse the folder-reveal chain (expand ancestors + highlight + scroll)
  const locateInTree = useCallback((target: string) => {
    if (searchOpen) { rememberQuery(searchQuery); setSearchOpen(false); setSearchQuery(""); setSearchPaths([]); setDirHits(new Set()); setDocItems([]); setSearchError(false); setSearchLoading(false); setSearchExpanded(new Set()); setSearchMode("files"); setContentMatches([]); setContentTruncated(false); setContentFiles(0); setHistoryOpen(false); }
    try {
      const detail = { root, target };
      window.dispatchEvent(new CustomEvent("pi-web:folder-reveal", { detail }));
      (window as any).__piFolderRevealLast = { ...detail, ts: Date.now() };
    } catch { /* noop */ }
  }, [searchOpen, searchQuery, rememberQuery, root]);
  // 切换文件/正文模式：清两模式各自结果（输入保留，防抖请求按新模式自动重发）
  const switchSearchMode = useCallback((m: "files" | "fulltext" | "content") => {
    if (m === searchMode) return;
    setSearchMode(m); setSearchPaths([]); setDirHits(new Set()); setDocItems([]); setSearchError(false); setSearchLoading(false);
    setContentMatches([]); setContentTruncated(false); setContentFiles(0);
  }, [searchMode]);
  // 正文模式可见集：默认限当前 root 前缀（doc-center 的 under 按收集时 root 前缀匹配，子目录 root 下搜不到父 workspace 的文档，故在客户端过滤）；fullScope 开关看全部
  const visibleDocs = useMemo(() => {
    if (fullScope) return docItems;
    const base = root || "/";
    return docItems.filter(d => typeof d.path === "string" && pathIsWithin(base, d.path));
  }, [docItems, fullScope, root]);
  // 「在目录打开」：AppShell 派发 pi-web:folder-reveal → 在 root 内展开到目标并高亮滚动；
  // 新开 tab 时事件可能早于本组件挂载，挂载时从 window.__piFolderRevealLast 重放（10s 内）。
  const revealPath = useCallback((rootPath: string, target: string)=>{
    if(!pathIsWithin(rootPath, target)) return;
    const chain = [target];
    let cur: string | null = target === rootPath ? null : dirOf(target);
    for(let i=0; i<64 && cur; i++){
      if(cur === rootPath){ chain.push(cur); break; }
      if(!pathIsWithin(rootPath, cur)) break;
      chain.push(cur);
      const p = dirOf(cur);
      if(!p || p === cur) break;
      cur = p;
    }
    setExpanded(prev => new Set([...prev, ...chain]));
    setActivePath(target);
    activePathRef.current = target;
    const started = Date.now();
    const poll = ()=>{
      const el = [...document.querySelectorAll("[data-file-node]")].find(n => n.getAttribute("data-file-node") === target);
      if(el){ el.scrollIntoView({ block:"center", behavior:"smooth" }); return; }
      if(Date.now() - started < 3000) setTimeout(poll, 120);
    };
    setTimeout(poll, 60);
  }, []);
  useEffect(()=>{
    const onReveal = (e: any)=>{ const d = e.detail; if(d && d.root && d.target) revealPath(d.root, d.target); };
    window.addEventListener("pi-web:folder-reveal", onReveal as EventListener);
    const last = (window as any).__piFolderRevealLast;
    if(last && Date.now() - last.ts < 10000 && last.root === root) revealPath(last.root, last.target);
    return ()=>window.removeEventListener("pi-web:folder-reveal", onReveal as EventListener);
  }, [root, revealPath]);
  // Close the + menu on outside mousedown. The popup itself renders OUTSIDE plusRef (fixed
  // positioning), so the check must exempt the popup's interior too — otherwise menu-item
  // clicks are never received (the menu unmounts during mousedown), which showed up as
  // "New File disappears on click". When plusRef is absent (dock mode) only the popup
  // interior is exempted.
  useEffect(()=>{
    if(!plusOpen) return;
    const onDown = (e: any)=>{
      const el = e.target as Element | null;
      if (el && ((plusRef.current && plusRef.current.contains(el)) || (plusMenuRef.current && plusMenuRef.current.contains(el)))) return;
      setPlusOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return ()=>document.removeEventListener("mousedown", onDown);
  }, [plusOpen]);
  // ⋯ 更多菜单点外部关闭 / 滚动关闭（fixed 定位弹层不随头滚动）
  useEffect(()=>{
    if(!moreOpen) return;
    const onDown = (e: any)=>{ if(moreRef.current && !moreRef.current.contains(e.target)) setMoreOpen(false); };
    const onWheel = ()=>setMoreOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("wheel", onWheel, { passive: true } as any);
    return ()=>{ document.removeEventListener("mousedown", onDown); document.removeEventListener("wheel", onWheel); };
  }, [moreOpen]);
  const toggleMore = useCallback((e: any)=>{
    if(moreOpen){ setMoreOpen(false); return; }
    const r = e.currentTarget.getBoundingClientRect();
    // 菜单固定视口定位（同 DirOpsMenu）：left 夹在视口内；底部空间不足时向上翻转。
    // Height estimate: 4 icon rows (incl. close row) + 8 text rows + Git + 8 separators +
    // padding + gap ≈ 400; use 480 as buffer; clamp to top when neither side fits.
    const mh = 480;
    const menuWidth = 230;
    const left = Math.max(8, Math.min(r.right - menuWidth, window.innerWidth - menuWidth - 8));
    const overflowDown = r.bottom + 4 + mh > window.innerHeight;
    const overflowUp = r.top - mh - 4 < 0;
    let top: number;
    if (overflowDown && !overflowUp) {
      top = Math.max(8, r.top - mh - 4);
    } else if (overflowDown && overflowUp) {
      top = 8;
    } else {
      top = r.bottom + 4;
    }
    // Panel UI scale (zoomed panel containers): viewport-space estimates must be
    // divided back before being written as insets (see popup-anchor.zoomFactorOf).
    const moreZoom = zoomFactorOf(moreRef.current || document.body);
    setMorePos({ left: left / moreZoom, top: top / moreZoom });
    setMoreOpen(true);
  }, [moreOpen]);
  // 复制路径（对齐文件顶栏「复制路径」；结果走头部通知位，失败显错误）
  const doCopyRoot = useCallback(()=>{
    void copyText(root).then((ok)=>{
      if (ok) setTimedMsg({ ok: t("files.copyDone") });
      else setUploadMsg({ err: t("files.copyFailed") });
      setMoreOpen(false);
    });
  }, [root]);
  // 重命名根目录：成功后打开新路径（tab 跟随新名；与子目录重命名行为一致，旧 tab 不强制迁移）
  const doRenameRoot = useCallback(async ()=>{
    const n = moreRenameName.trim();
    if(!n || !moreRename || moreBusy) return;
    setMoreBusy(true);
    try{
      const r = await fetch(apiUrl("/api/extensions/aiti-folder/rename"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ path: root, newName: n }) });
      const d = await r.json().catch(()=>({}));
      if(!r.ok || !d.ok){ setUploadMsg({ err: d.error || t("files.renameFailed") }); return; }
      const parent = root.slice(0, root.lastIndexOf("/")) || "/";
      setMoreOpen(false); setMoreRename(false); setMoreRenameName("");
      setTimedMsg({ ok: t("files.renameSuccess") });
      onOpenFolder(parent + "/" + n, n);
    }catch(e:any){ setUploadMsg({ err: e && e.message ? e.message : String(e) }); }
    finally{ setMoreBusy(false); }
  }, [root, moreRename, moreRenameName, moreBusy, onOpenFolder]);
  // "@ to new session" for the root (trailing-slash directory mention, absolute path — relative
  // mentions are unreliable across workspaces; same as DirOpsMenu). Always keeps the current CWD.
  const doRootAtNew = useCallback(async ()=>{
    try{
      const p = root + "/";
      const text = buildAtText(p);
      await openNewSessionWithExtSvc({ text, targetDir: root, targetPath: root, currentCwd: cwd, apiUrl, extSvc });
    }catch{/* noop */}
    setMoreOpen(false);
  }, [root, cwd]);
  // 打开上级目录并定位本目录（对齐文件顶栏「在目录打开」的 openFolder + folder-reveal 链路）
  const doOpenParent = useCallback(()=>{
    const parent = root.slice(0, root.lastIndexOf("/")) || "/";
    setMoreOpen(false);
    if(parent === root) return;
    if(onOpenFolder) onOpenFolder(parent, lastSeg(parent) || undefined);
    try{
      const detail = { root: parent, target: root };
      window.dispatchEvent(new CustomEvent("pi-web:folder-reveal", { detail }));
      (window as any).__piFolderRevealLast = { ...detail, ts: Date.now() };
    }catch{/* noop */}
  }, [root, onOpenFolder]);
  // 下载根目录打包（同 DirOpsMenu：票据两步下载，路径不进 URL）
  const doDownloadRoot = useCallback(async ()=>{
    setMoreOpen(false);
    try{
      const r = await fetch(apiUrl("/api/extensions/aiti-folder/archive-ticket"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ path: root }) });
      const d = await r.json().catch(()=>({} as any));
      if(!r.ok || !d.ok || !d.ticket){ setUploadMsg({ err: d.error || ("HTTP "+r.status) }); return; }
      const a = document.createElement("a"); a.href = apiUrl("/api/extensions/aiti-folder/archive?ticket="+encodeURIComponent(d.ticket)); a.download = lastSeg(root)+".tar.gz"; a.click();
    }catch{/* noop */}
  }, [root]);
  // ── Silent refresh: the old tree stays visible; swap the fetched listing atomically (identical → no setState) ──
  const sameEntries = (a: any[], b: any[]) =>
    a.length === b.length && a.every((e, i) => e.name === b[i].name && e.isDir === b[i].isDir && e.size === b[i].size && e.modified === b[i].modified);
  const rootsFetchRef = useRef<Promise<void> | null>(null);
  const rootsQueuedRef = useRef(false);
  const rootNowRef = useRef(root); rootNowRef.current = root;
  const showIgnoredNowRef = useRef(showIgnored); showIgnoredNowRef.current = showIgnored;
  const loadRootsFor = useCallback((): Promise<void> => {
    if (rootsFetchRef.current) { rootsQueuedRef.current = true; return rootsFetchRef.current; }
    // Do not flash the strip for a fast local listing: show it only after 150ms.
    const showTimer = setTimeout(()=>setRefreshing(true), 150);
    const reqRoot = root, reqShowIgnored = showIgnored;
    const p = (async () => {
      const list = await fetchList(apiUrl, reqRoot, { force: true, showIgnored: reqShowIgnored });
      // A stale response must not overwrite a different root (tab or switch changed).
      if (rootNowRef.current !== reqRoot || showIgnoredNowRef.current !== reqShowIgnored) return;
      setRoots(prev => sameEntries(prev, list.entries) ? prev : list.entries);
      setParent(list.parentPath ?? null);
      setError(null);
    })().catch((e) => {
      // A failure keeps the tree: the old content stays usable, the error becomes a hint line.
      if (rootNowRef.current !== reqRoot || showIgnoredNowRef.current !== reqShowIgnored) return;
      setError(e && e.message ? e.message : String(e));
    }).finally(() => {
      clearTimeout(showTimer);
      rootsFetchRef.current = null;
      setRefreshing(false);
      setLoading(false);
      // Changes during a fetch schedule one trailing fetch (coalesced, never stacked).
      if (rootsQueuedRef.current) { rootsQueuedRef.current = false; queueMicrotask(() => { void loadRootsRef.current?.(); }); }
    });
    rootsFetchRef.current = p;
    return p;
  }, [root, showIgnored]);
  const loadRootsRef = useRef(loadRootsFor);
  loadRootsRef.current = loadRootsFor;
  // Root / show-ignored switch: show the snapshot first (instant), then fetch fresh data.
  useEffect(()=>{
    const cached = peekList(root, showIgnored);
    setRoots(cached?.entries ?? []);
    setParent(cached?.parentPath ?? null);
    setLoading(!cached);
    setError(null);
    void loadRootsRef.current?.();
  }, [root, showIgnored]);
  // Explicit refresh (button / after a write): loaded subtrees reload too; root list and git state refresh together.
  const refreshSeenRef = useRef(refreshKey);
  useEffect(()=>{
    if(refreshSeenRef.current===refreshKey) return;
    refreshSeenRef.current=refreshKey;
    void loadRootsRef.current?.();
  }, [refreshKey]);
  // Live directory changes: root-list and git-badge refreshes each coalesce (one run per 600ms burst).
  const liveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleGit = useCallback(()=>{
    if(gitTimerRef.current) return;
    gitTimerRef.current = setTimeout(()=>{ gitTimerRef.current=null; setGitBump(k=>k+1); }, 600);
  }, []);
  const scheduleLiveRoot = useCallback(()=>{
    if(liveTimerRef.current) return;
    liveTimerRef.current = setTimeout(()=>{
      liveTimerRef.current = null;
      invalidateEntries(root);
      invalidateNestedRepos(root);
      void loadRootsRef.current?.();
      setGitBump(k=>k+1);
    }, 600);
  }, [root]);
  useEffect(()=>()=>{
    if(liveTimerRef.current) clearTimeout(liveTimerRef.current);
    if(gitTimerRef.current) clearTimeout(gitTimerRef.current);
  }, []);
  // Root live watch: a frame refreshes the root list and git badges only (each child watches itself).
  useEffect(()=>{ return watchDir(root, ()=>scheduleLiveRoot()); }, [root, scheduleLiveRoot]);
  // Show-ignored switch → full tree reload (root effect handles the root; loaded subtrees follow refreshKey).
  const showIgnoredPrevRef = useRef(showIgnored);
  useEffect(()=>{ if(showIgnoredPrevRef.current===showIgnored) return; showIgnoredPrevRef.current=showIgnored; setRefreshKey(k=>k+1); }, [showIgnored]);
  // git 工具面（git-ops M3）：引擎在位探测 + refs + `aiti-git-ops:changed:*` topic 订阅；
  // statusBump 追加进 /api/git/status 拉取依赖——引擎写操作/checkout 后树徽标即时刷新（零轮询）。
  const folderGit = useFolderGit(root);
  // Parent explorer refresh key (a run / tool end while the sidebar is visible): the same signal
  // already refreshes the dirty badges below, and the branch / ahead-behind chip is git state
  // too. Without this it stays stale when external activity (a terminal, another agent) never
  // emits the engine's changed topic. The key is held back while the sidebar is closed.
  const refreshGitRefs = folderGit.refresh;
  const gitKeySeenRef = useRef(props.gitRefreshKey);
  useEffect(() => {
    if (gitKeySeenRef.current === props.gitRefreshKey) return;
    gitKeySeenRef.current = props.gitRefreshKey;
    refreshGitRefs();
  }, [props.gitRefreshKey, refreshGitRefs]);
  // ── Nested-repo status merge (plan §3.5): each mounted NestedGit reports its repo's dirty
  // rows here; merged into the badge maps so files inside nested repos get GitBadges and their
  // ancestors get the change dot. Compare-guarded: identical reports keep the Map reference
  // (no render churn); unmount reports null and prunes. ──
  const [nestedFiles, setNestedFiles] = useState<Map<string, any[]>>(() => new Map());
  const handleNestedStatus = useCallback((dir: string, files: any[] | null) => {
    setNestedFiles((prev) => {
      if (!files) { if (!prev.has(dir)) return prev; const n = new Map(prev); n.delete(dir); return n; }
      const cur = prev.get(dir);
      if (cur && cur.length === files.length && cur.every((f, i) => f.filePath === files[i].filePath && f.status === files[i].status)) return prev;
      const n = new Map(prev); n.set(dir, files); return n;
    });
  }, []);
  const nestedRows = useMemo(() => { const out: any[] = []; for (const fs of nestedFiles.values()) out.push(...fs); return out; }, [nestedFiles]);
  const allGitFiles = useMemo(() => (nestedRows.length > 0 ? [...gitFiles, ...nestedRows] : gitFiles), [gitFiles, nestedRows]);
  // Git badges: 250ms debounce + single-flight coalescing (no status/diff pile-up while an agent writes).
  const gitFetchingRef = useRef(false);
  const gitFetchAgainRef = useRef(false);
  const runGitStatusFetch = useCallback(async () => {
    if (gitFetchingRef.current) { gitFetchAgainRef.current = true; return; }
    gitFetchingRef.current = true;
    const reqRoot = root;
    try {
      const r = await fetch(apiUrl("/api/git/status"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ cwd: reqRoot }) });
      const st = await r.json();
      if (rootNowRef.current !== reqRoot) return;
      setGitFiles(st.isGitRepository?st.files:[]);
      setGitStats(st.isGitRepository?{additions:st.additions||0,deletions:st.deletions||0}:{additions:0,deletions:0});
    } catch { /* keep the previous badges */ }
    finally {
      gitFetchingRef.current = false;
      if (gitFetchAgainRef.current) { gitFetchAgainRef.current = false; void runGitStatusFetch(); }
    }
  }, [root]);
  useEffect(()=>{
    const t = setTimeout(()=>{ void runGitStatusFetch(); }, 250);
    return ()=>clearTimeout(t);
  }, [root, refreshKey, props.gitRefreshKey, folderGit.statusBump, gitBump, runGitStatusFetch]);
  const gitByPath = useMemo(()=>buildGitByPath(allGitFiles), [allGitFiles]);
  const changedDirs = useMemo(()=>buildChangedDirs(allGitFiles, root), [allGitFiles, root]);
  // Nested-repo detection for the root listing (plan §3.5): which top-level entries carry .git.
  // The scan cache absorbs redundant calls; explicit refreshes go forced (refreshKey > 0).
  const [rootRepos, setRootRepos] = useState<string[]>(() => peekNestedRepos(root) ?? []);
  useEffect(() => { setRootRepos(peekNestedRepos(root) ?? []); }, [root]);
  useEffect(() => {
    if (roots.length === 0) return;
    let c = false;
    fetchNestedRepos(apiUrl, root, refreshKey > 0 ? { force: true } : undefined)
      .then((rs) => { if (!c) setRootRepos((prev) => (prev.length === rs.length && prev.every((p, i) => p === rs[i])) ? prev : rs); })
      .catch(() => { /* keep the previous list */ });
    return () => { c = true; };
  }, [root, roots, refreshKey]);
  const toggle = useCallback((fp: string,o: boolean)=>{ setExpanded(p=>{ const n=new Set(p); if(o) n.add(fp); else n.delete(fp); return n; }); }, []);
  // The refresh button must also re-probe the git refs: the ahead/behind chip only updates on
  // engine events, so external git activity would otherwise leave it stale behind a refresh.
  const doRefresh = useCallback(()=>{ setRefreshKey(k=>k+1); setGitBump(k=>k+1); refreshGitRefs(); setRefreshDone(true); setTimeout(()=>setRefreshDone(false), 1500); }, [refreshGitRefs]);
  function restoreTreeFocus(): void {
    requestAnimationFrame(() => { try { treeRef.current?.focus({ preventScroll: true }); } catch { /* noop */ } });
  }
  function closeRowRename(): void {
    setRowRenameTarget(null);
    setRowRenameValue("");
    restoreTreeFocus();
  }
  // Row rename (F2): same endpoint as the row menus, in a small modal owned by the browser.
  const doRenameRow = useCallback(async ()=>{
    const target = rowRenameTarget;
    const n = rowRenameValue.trim();
    if (!target || !n || rowRenameBusy) return;
    if (n === target.name) { closeRowRename(); return; }
    setRowRenameBusy(true);
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-folder/rename"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ path: target.path, newName: n }) });
      const d = await r.json().catch(()=>({}));
      if (!r.ok || !d.ok) { setUploadMsg({ err: d.error || t("files.renameFailed") }); return; }
      setTimedMsg({ ok: (t("files.renameSuccess") as string) || "✓" });
      const parent = dirOf(target.path);
      if (parent) invalidateEntries(parent);
      const nextPath = joinPath(parent, n) || n;
      setActivePath(nextPath);
      activePathRef.current = nextPath;
      closeRowRename();
      doRefresh();
    } catch (e:any) { setUploadMsg({ err: e && e.message ? e.message : String(e) }); }
    finally { setRowRenameBusy(false); }
  }, [rowRenameTarget, rowRenameValue, rowRenameBusy, doRefresh]);
  // 变更文件行「加入 .gitignore」（untracked 新文件）：引擎 ignore-add → 通知位反馈 → 刷新变更
  // （必须定义在 doRefresh 之后：useCallback deps 数组立即求值，const 前置引用会 TDZ 崩溃）
  const handleGitIgnore = useCallback(async (rel: string) => {
    try {
      await folderGit.ignoreAdd(rel);
      setTimedMsg({ ok: t("files.gitIgnoreDone") + " ✓" });
    } catch (e:any) { setUploadMsg({ err: e && e.message ? e.message : String(e) }); }
    doRefresh();
  }, [folderGit, doRefresh]);
  const handleUploadInput = useCallback(async (ev: any)=>{
    const files = Array.from(ev.target.files||[]); ev.target.value="";
    if(files.length===0||uploadBusy) return;
    setUploadBusy(true); setUploadMsg(null);
    try{
      const fd = new FormData(); fd.append("directory", root); (files as any[]).forEach(f=>fd.append("files", f, f.name));
      const r = await fetch(apiUrl("/api/files/upload?conflict=skip"), { method:"POST", body:fd });
      const d = await r.json().catch(()=>({}));
      if(!r.ok && !d.conflicts) { setUploadMsg({err:d.error||("HTTP "+r.status)}); }
      else { setUploadMsg({ up:(d.uploaded||[]).length, skip:(d.skipped||[]).length, err: (d.errors||[]).length }); setRefreshKey(k=>k+1); }
    }catch(e:any){ setUploadMsg({err:e&&e.message?e.message:String(e)}); }
    finally{ setUploadBusy(false); }
  }, [root, uploadBusy]);
  // 上传文件夹：webkitdirectory 多选，按相对路径（含顶层文件夹名）整体上传到 root 下
  const handleDirUploadInput = useCallback(async (ev: any)=>{
    const files = Array.from(ev.target.files||[]); ev.target.value="";
    if(files.length===0||uploadBusy) return;
    setUploadBusy(true); setUploadMsg(null);
    try{
      const fd = new FormData();
      fd.append("dir", root);
      for (const f of files as any[]) {
        const rel = (f.webkitRelativePath||f.name||"").replace(/\\/g,"/");
        fd.append("files", f, rel || f.name);
      }
      const r = await fetch(apiUrl("/api/extensions/aiti-folder/upload-tree"), { method:"POST", body:fd });
      const d = await r.json().catch(()=>({}));
      if(!r.ok || !d.ok) { setUploadMsg({err:d.error||("HTTP "+r.status)}); }
      else { setUploadMsg({ up:(d.uploaded||[]).length, skip:(d.skipped||[]).length, err:(d.errors||[]).length }); setRefreshKey(k=>k+1); }
    }catch(e:any){ setUploadMsg({err:e&&e.message?e.message:String(e)}); }
    finally{ setUploadBusy(false); }
  }, [root, uploadBusy]);
  // 删除 → 移入系统回收站（可恢复）
  const handleTrash = useCallback(async ()=>{
    if(!pendingTrash || trashBusy) return;
    setTrashBusy(true);
    try{
      const r = await fetch(apiUrl("/api/extensions/aiti-folder/trash"), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ paths: [pendingTrash.path] }) });
      const d = await r.json().catch(()=>({}));
      if(!r.ok || !d.ok) { setUploadMsg({err:d.error||("HTTP "+r.status)}); }
      else if (d.errors && d.errors.length) {
        const firstErr = String((d.errors[0] && d.errors[0].error) || "");
        // The entry vanished between listing and click (stale row / deleted by another tool):
        // force a refresh so the ghost row disappears instead of leaving a raw error.
        if (/不存在/.test(firstErr)) { setTimedMsg({ ok: t("files.goneRefreshed") }); setRefreshKey(k=>k+1); }
        else setUploadMsg({err:firstErr||t("files.trashFailed")});
      }
      else {
        setTimedMsg({ ok: t("files.trashDone")+" ✓" });
        setRefreshKey(k=>k+1);
        if(pendingTrash.isDir) setExpanded(p=>{ const n=new Set(p); n.delete(pendingTrash.path); return n; });
      }
      setPendingTrash(null);
    }catch(e:any){ setUploadMsg({err:e&&e.message?e.message:String(e)}); setPendingTrash(null); }
    finally{ setTrashBusy(false); }
  }, [pendingTrash, trashBusy]);
  // Create file/folder (shared by the + menu and the ⋯ menu): refresh the tree on success;
  // open a created file right away. `done` lets each caller clear its own input state and
  // close its own menu.
  const runCreate = useCallback(async (kind: string | null, rawName: string, done: () => void) => {
    const name = rawName.trim();
    if(!name||!kind||createBusy) return;
    const endpoint = kind==="file" ? "/api/extensions/aiti-folder/create-file" : "/api/extensions/aiti-folder/create-folder";
    setCreateBusy(true);
    try{
      const r = await fetch(apiUrl(endpoint), { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ dir: root, name }) });
      const d = await r.json().catch(()=>({}));
      if(!r.ok || !d.ok) { setUploadMsg({err:d.error||("HTTP "+r.status)}); }
      else {
        setTimedMsg({ ok:(kind==="file"?t("files.newFile"):t("files.newFolder"))+" ✓" });
        done();
        setRefreshKey(k=>k+1);
        if(kind==="file" && d.path) onOpenFile(d.path);
      }
    }catch(e:any){ setUploadMsg({err:e&&e.message?e.message:String(e)}); }
    finally{ setCreateBusy(false); }
  }, [root, onOpenFile, createBusy]);
  /* ── dock 头命令 / 状态 / 菜单注册（v3；仅 dock 模式）──────────────────────────
   * face 按钮经 requestDockCommand 进来；未挂载时 store 先展开区块并排队，挂载后补跑。
   * 菜单项 = 原工具栏「⋮ 更多」全量并入 dock 头 ⋮ 的「文件操作」段。 */
  const buildDockMenuItems = (): DockMenuItem[] => {
    const items: DockMenuItem[] = [];
    const push = (id: string, label: string, run: () => void, icon?: any) => items.push({ kind: "item", id, label, icon, run });
    // ── 菜单顺序对齐 folder 三菜单定稿（2026-11-24 菜单单行化，方案 docs/aiti-menu-single-row-plan.md §3.3）：
    //    浏览 → 窗口 → 路径引用 → Git → 整理 → 导出；组名标题去除（sep 分段）；
    //    同段多动作合并为 iconsRow（框架 v5 图标排形态，DockMenuItem iconsRow kind），
    //    单动作保持 icon+文字 item 行——形态与工具栏 ⋮ MoreMenu 定稿一致。
    //    钉住/关闭不在此注册：dock 区块形态由 DockBody 区块操作区统一提供（清单 pin/关面板）。──
    items.push({ kind: "iconsRow", label: t("files.menuBrowse"), items: [
      { key: "op", icon: <MiArrowUp/>, label: t("files.openParentDir"), run: () => doOpenParent() },
      { key: "rf", icon: <MiRefresh/>, label: t("files.refresh"), run: () => doRefresh() },
      { key: "info", icon: <MiInfo/>, label: t("files.entryInfo"), run: () => setMoreInfoOpen(true) },
    ] });
    items.push({ kind: "iconsRow", label: t("files.menuWindow"), items: [
      { key: "nw", icon: <NewWindowIcon/>, label: t("files.openNewWindow"), run: () => openNewWindow("folder", root) },
      { key: "ot", icon: <TerminalIcon/>, label: t("files.openTerminal"), run: () => { void openTerminal(root).then((err) => { if (err) setUploadMsg({ err }); }); } },
      { key: "fm", icon: <MiFolderOpen/>, label: t("files.openInFileManager"), run: () => { void openInFileManager(root).then((err) => { if (err) setUploadMsg({ err }); }); } },
      // 关闭归位「窗口」排（2026-11-15 用户拍板：区块段末尾不好找）。语义 = removeFolderInstance
      //（关面板并移出清单，刷新不回弹）——与折叠未挂载态的区块段「关闭」同语义，唯一化。
      // 实例路径从 dockItemKey 反解（浏览子目录后 root 已偏离实例路径，不能拿 root 去匹配清单）。
      { key: "close", icon: <MiX/>, label: t("i18n.close"), run: () => { if (dockItemKey && dockItemKey.startsWith("aiti-folder:folder:")) { removeFolderInstance(dockItemKey.slice("aiti-folder:folder:".length)); } else if (dockItemKey) { closePanel(dockItemKey); } else { closeCurrentTab(); } } },
    ] });
    // 「移动」行占位（含钉住钮，经 DockBody moveRowPin）：前移到窗口排之下（2026-11-24 用户拍板）
    items.push({ kind: "moveRow" });
    items.push({ kind: "sep" });
    // @ 提及（插入路径到聊天）与 @ 到新会话并列（2026-11-24 用户补齐；仅 onAtMention 环境渲染；
    // 头行常驻 @ 按钮仍保留——常驻直达 + 菜单全量命令中心并存，与 MoreMenu/编辑器同哲学）
    if (onAtMention) push("at", t("files.insertPath"), () => { try { onAtMention(relTo(root, cwd || root), false); } catch (_) { /* noop */ } }, <MiAt/>);
    push("cp", t("files.copyPath"), () => { void doCopyRoot(); }, <MiCopy/>);
    push("atn", t("files.atNewSession"), () => { void doRootAtNew(); }, <MiAt/>);
    items.push({ kind: "sep" });
    push("gr", "Git Review", () => { void openGitReview({ kind: "directory", path: root }); }, <GrEyeIcon size={13}/>);
    items.push({ kind: "sep" });
    // Create / Upload icon row (mirror of the + menu's group — the ⋯ menu is the command
    // center; the hidden upload inputs moved out of the toolbar row so dock mode works too)
    items.push({ kind: "iconsRow", label: t("files.menuCreate"), items: [
      { key: "nf", icon: <MiFilePlus/>, label: t("files.newFile"), run: () => { setPlusPos(null); setPlusAnchor(null); setPlusOpen(true); setNewKind("file"); setNewName(""); } },
      { key: "nd", icon: <MiFolderPlus/>, label: t("files.newFolder"), run: () => { setPlusPos(null); setPlusAnchor(null); setPlusOpen(true); setNewKind("folder"); setNewName(""); } },
      { key: "uf", icon: <MiUpload/>, label: t("files.uploadFile"), run: () => { setPlusOpen(false); if (uploadInputRef.current) uploadInputRef.current.click(); } },
      { key: "ud", icon: <MiFolderUp/>, label: t("files.uploadFolder"), run: () => { setPlusOpen(false); if (dirUploadInputRef.current) dirUploadInputRef.current.click(); } },
    ] });
    items.push({ kind: "sep" });
    push("rn", t("files.rename"), () => { setMoreRename(true); setMoreRenameName(lastSeg(root) || ""); }, <MiPencil/>);
    push("mv", t("files.move"), () => { setMoreTransfer("move"); }, <MiMove/>);
    push("cpto", t("files.copyTo"), () => { setMoreTransfer("copy"); }, <MiCopyTo/>);
    items.push({ kind: "sep" });
    push("dl", t("files.download"), () => { void doDownloadRoot(); }, <MiDownload/>);
    return items;
  };
  /** Root switch (dock header switcher / ↑ parent / in-pane picker): swap roots with the
   *  expanded-state snapshot round-trip and record the directory on the dock instance, so a
   *  refresh reopens here instead of the instance's creation path. */
  const switchRoot = (next: string) => {
    const p = (next || "").trim();
    if (!p || p === root) return;
    saveExpandedSnapshot(root, expanded);
    setParent(null);
    setRoot(p);
    setExpanded(loadExpandedSnapshot(p) ?? new Set());
    if (instanceKey) recordDockRoot(root0, p);
  };
  // ── Explorer-style keyboard navigation (tree) ───────────────────────────────
  // The tree container keeps focus; the active row is tracked in activePath and
  // highlighted through the same highlightPath prop the reveal flow uses.
  useEffect(() => {
    const path = activePath;
    if (!path) return;
    const el = findFolderRow(treeRef.current, path);
    if (!el) return;
    try { el.scrollIntoView({ block: "nearest" }); } catch { /* noop */ }
  }, [activePath, expanded, roots, refreshKey, showIgnored]);

  // "Show more" pagination: when the keyboard would cross a MoreRow between the
  // active row and the next/target row in DOM order, click that MoreRow once and wait
  // for the new rows (event-driven MutationObserver, no polling) before continuing.
  function moreButtonBetween(container: HTMLElement | null, afterEl: HTMLElement | null, beforeEl: HTMLElement | null): HTMLButtonElement | null {
    if (!container) return null;
    const moreEls = Array.from(container.querySelectorAll<HTMLElement>("[data-folder-more]"));
    for (let i = 0; i < moreEls.length; i += 1) {
      const more = moreEls[i];
      if (!isRenderedElement(more)) continue;
      if (afterEl && !(afterEl.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if (beforeEl && !(more.compareDocumentPosition(beforeEl) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      const btn = more.querySelector<HTMLButtonElement>("button");
      if (btn) return btn;
    }
    return null;
  }
  function waitForMoreRows(
    container: HTMLElement | null,
    btn: HTMLButtonElement | null,
    currentCount: number,
    countRows: () => number,
    onReady: () => void,
  ): boolean {
    if (!container || !btn) return false;
    try { moreObserverRef.current?.disconnect(); } catch { /* noop */ }
    let observer: MutationObserver | null = null;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try { observer?.disconnect(); } catch { /* noop */ }
      if (moreObserverRef.current === observer) moreObserverRef.current = null;
    };
    observer = new MutationObserver(() => {
      if (finished) return;
      if (countRows() <= currentCount) return;
      finish();
      onReady();
    });
    moreObserverRef.current = observer;
    observer.observe(container, { childList: true, subtree: true });
    try { btn.click(); } catch { finish(); return false; }
    return true;
  }

  function selectRowIndex(rows: FolderRowMeta[], index: number): boolean {
    if (index < 0 || index >= rows.length) return false;
    const row = rows[index];
    activePathRef.current = row.path;
    setActivePath(row.path);
    try { row.el.scrollIntoView({ block: "nearest" }); } catch { /* noop */ }
    return true;
  }

  function focusFolderSearch(): void {
    if (!searchOpen) { setSearchOpen(true); return; }
    const el = searchInputRef.current;
    if (el) { el.focus(); try { el.select(); } catch { /* noop */ } }
  }

  function insertPathAtMention(path: string): boolean {
    if (!onAtMention || !path) return false;
    try { onAtMention(relTo(path, cwd || root), false); return true; } catch { return false; }
  }

  function openRowRename(row: FolderRowMeta): void {
    setRowRenameTarget({ path: row.path, name: row.name, isDir: row.isDir });
    setRowRenameValue(row.name);
  }

  function handleTreeClickCapture(e: any): void {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest("button,input,select,textarea,a,[contenteditable='true'],[data-fileops],[data-dirops]")) return;
    const rowEl = target.closest("[data-file-node]") as HTMLElement | null;
    if (!rowEl) return;
    const path = rowEl.getAttribute("data-file-node");
    if (!path) return;
    activePathRef.current = path;
    setActivePath(path);
    typeAheadRef.current = null;
    try { treeRef.current?.focus({ preventScroll: true }); } catch { /* noop */ }
  }

  function handleTreeKeyDown(e: any): void {
    if (e.defaultPrevented) return;
    if (e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229) return;
    const target = e.target as HTMLElement | null;
    if (target && target !== e.currentTarget && target.closest?.("input,textarea,select,button,a,[contenteditable='true']")) return;
    const key = String(e.key || "");
    const ctrl = !!(e.ctrlKey || e.metaKey);
    const alt = !!e.altKey;
    const now = Date.now();
    const rows = visibleFolderRows(treeRef.current);
    const activeIndex = activePathRef.current ? rows.findIndex((r) => r.path === activePathRef.current) : -1;
    const activeRow = activeIndex >= 0 ? rows[activeIndex] : null;
    const clearTypeAhead = () => { typeAheadRef.current = null; };
    const consume = () => { e.preventDefault(); e.stopPropagation(); };

    if (ctrl && !alt) {
      const lower = key.toLowerCase();
      const wantsAt = lower === "2" || lower === "@" || e.code === "Digit2";
      const wantsI = !e.shiftKey && (lower === "i" || e.code === "KeyI");
      if (wantsAt || wantsI) {
        if (activeRow && insertPathAtMention(activeRow.path)) { clearTypeAhead(); consume(); }
        return;
      }
      if (!e.shiftKey && (lower === "f" || lower === "e" || e.code === "KeyF" || e.code === "KeyE")) {
        clearTypeAhead(); consume(); focusFolderSearch();
        return;
      }
      return;
    }
    if (alt) {
      if (key === "ArrowUp") {
        if (parent && parent !== root) { clearTypeAhead(); consume(); switchRoot(parent); }
      }
      return;
    }
    if (key === "F3") { clearTypeAhead(); consume(); focusFolderSearch(); return; }
    if (key === "F2") { if (activeRow) { clearTypeAhead(); consume(); openRowRename(activeRow); } return; }
    if (key === "Delete") {
      if (activeRow) { clearTypeAhead(); consume(); setPendingTrash({ path: activeRow.path, name: activeRow.name, isDir: activeRow.isDir }); }
      return;
    }
    if (key === "F5") { clearTypeAhead(); consume(); doRefresh(); return; }

    if (key === "ArrowDown" || key === "ArrowUp" || key === "PageUp" || key === "PageDown" || key === "Home" || key === "End") {
      if (rows.length === 0) { clearTypeAhead(); consume(); return; }
      let rowHeight = 24;
      try { rowHeight = rows[0]?.el.getBoundingClientRect().height || 24; } catch { /* noop */ }
      let page = 10;
      try {
        const height = treeRef.current?.clientHeight || 0;
        if (height > 0 && rowHeight > 0) page = Math.max(1, Math.floor(height / rowHeight));
      } catch { /* noop */ }
      const navKey = key as RowNavKey;
      const next = nextRowIndex(activeIndex, rows.length, navKey, page);
      clearTypeAhead();
      if ((navKey === "ArrowDown" || navKey === "PageDown") && activeRow) {
        const container = treeRef.current;
        const desired = activeIndex + (navKey === "PageDown" ? page : 1);
        const targetRow = rows[Math.min(desired, rows.length - 1)];
        const beforeEl = targetRow && targetRow.el !== activeRow.el ? targetRow.el : null;
        const moreBtn = moreButtonBetween(container, activeRow.el, beforeEl);
        if (moreBtn) {
          const started = waitForMoreRows(
            container,
            moreBtn,
            rows.length,
            () => visibleFolderRows(container).length,
            () => {
              const fresh = visibleFolderRows(container);
              if (fresh.length <= rows.length) return;
              const target = Math.min(desired, fresh.length - 1);
              selectRowIndex(fresh, target > activeIndex ? target : activeIndex + 1);
            },
          );
          if (started) { consume(); return; }
        }
      }
      if (next >= 0) selectRowIndex(rows, next);
      consume();
      return;
    }
    if (key === "ArrowRight") {
      clearTypeAhead();
      if (!activeRow) { consume(); return; }
      consume();
      if (!activeRow.isDir) return;
      if (!activeRow.open) { toggle(activeRow.path, true); return; }
      const nextRow = rows[activeIndex + 1];
      if (nextRow) {
        const prefix = (normSlash(activeRow.path) || "").replace(/\/+$/, "") + "/";
        if ((normSlash(nextRow.path) || "").startsWith(prefix)) selectRowIndex(rows, activeIndex + 1);
      }
      return;
    }
    if (key === "ArrowLeft") {
      clearTypeAhead();
      if (!activeRow) { consume(); return; }
      consume();
      if (activeRow.isDir && activeRow.open) { toggle(activeRow.path, false); return; }
      const parentPath = dirOf(activeRow.path);
      if (parentPath) {
        const parentIndex = rows.findIndex((r) => r.path === parentPath);
        if (parentIndex >= 0) selectRowIndex(rows, parentIndex);
      }
      return;
    }
    if (key === "Enter") {
      clearTypeAhead();
      if (!activeRow) { consume(); return; }
      consume();
      if (activeRow.isDir) toggle(activeRow.path, !activeRow.open);
      else onOpenFile(activeRow.path);
      return;
    }
    if (key === "Backspace") {
      if (!typeAheadAlive(typeAheadRef.current, now)) { typeAheadRef.current = null; consume(); return; }
      const step = backspaceTypeAhead(typeAheadRef.current, rows, activeIndex, now);
      typeAheadRef.current = step.state;
      if (step.index >= 0 && step.index !== activeIndex) selectRowIndex(rows, step.index);
      consume();
      return;
    }
    if (key === "Escape") {
      if (typeAheadAlive(typeAheadRef.current, now)) {
        typeAheadRef.current = null;
        consume();
      }
      return;
    }
    if (key.length === 1) {
      const alive = typeAheadAlive(typeAheadRef.current, now);
      if (key === " " && !alive) return;
      const step = stepTypeAhead(alive ? typeAheadRef.current : null, key, rows, activeIndex, now);
      typeAheadRef.current = step.state;
      if (step.index >= 0 && step.index !== activeIndex) selectRowIndex(rows, step.index);
      consume();
    }
  }

  // ── Search box result selection (Search Everywhere semantics) ───────────────
  function searchResultRows(): HTMLElement[] {
    return searchResultRowsOf(searchResultsRef.current);
  }
  function applySearchSelection(index: number): void {
    const rows = searchResultRows();
    if (index < 0 || index >= rows.length) {
      searchSelRef.current = -1;
      setSearchSel(-1);
      setSearchActivePath(null);
      return;
    }
    const row = rows[index];
    searchSelRef.current = index;
    setSearchSel(index);
    setSearchActivePath(row.getAttribute("data-file-node") || null);
    try { row.scrollIntoView({ block: "nearest" }); } catch { /* noop */ }
  }
  function searchRowPath(row: HTMLElement | null): string {
    if (!row) return "";
    return row.getAttribute("data-file-node") || row.getAttribute("data-search-path") || "";
  }
  function openSearchSelection(index: number): boolean {
    const rows = searchResultRows();
    const row = rows[index];
    if (!row) return false;
    if (row.hasAttribute("data-file-node")) {
      const path = row.getAttribute("data-file-node") || "";
      if (!path) return false;
      if (row.getAttribute("data-file-dir") === "1") {
        const isOpen = row.getAttribute("data-file-open") === "1";
        setSearchExpanded((prev) => {
          const next = new Set(prev);
          if (isOpen) next.delete(path); else next.add(path);
          return next;
        });
        return true;
      }
      rememberQuery(searchQuery);
      onOpenFile(path);
      return true;
    }
    const kind = row.getAttribute("data-search-kind") || "";
    const path = row.getAttribute("data-search-path") || "";
    if (!path) return false;
    if (kind === "doc") { rememberQuery(searchQuery); onOpenFile(path); return true; }
    if (kind === "content-group") { locateInTree(path); return true; }
    if (kind === "content-hit") {
      const line = Number(row.getAttribute("data-search-line") || "1");
      openContentHit(path, Number.isFinite(line) && line >= 1 ? line : 1);
      return true;
    }
    return false;
  }
  function handleSearchResultClick(e: any): void {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest("button,input,select,textarea,a,[data-fileops],[data-dirops]")) return;
    const row = target.closest("[data-search-row], [data-file-node]") as HTMLElement | null;
    if (!row) return;
    const rows = searchResultRows();
    const idx = rows.indexOf(row);
    if (idx < 0) return;
    searchSelRef.current = idx;
    setSearchSel(idx);
    setSearchActivePath(row.getAttribute("data-file-node") || null);
  }
  function handleSearchInputKeyDown(e: any): void {
    if (e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229) return;
    const key = String(e.key || "");
    const ctrl = !!(e.ctrlKey || e.metaKey);
    if (ctrl && !e.altKey) {
      const lower = key.toLowerCase();
      const wantsAt = lower === "2" || lower === "@" || e.code === "Digit2";
      const wantsI = !e.shiftKey && (lower === "i" || e.code === "KeyI");
      if (wantsAt || wantsI) {
        const rows = searchResultRows();
        const cur = searchSelRef.current;
        const row = cur >= 0 && cur < rows.length ? rows[cur] : null;
        const path = searchRowPath(row);
        if (path && insertPathAtMention(path)) { e.preventDefault(); e.stopPropagation(); }
      }
      return;
    }
    const historyKey = key === "ArrowUp" || key === "ArrowDown";
    const hasQuery = searchQuery.trim().length > 0;
    const rows = hasQuery ? searchResultRows() : [];
    const rowCount = rows.length;
    if (historyKey && (e.altKey || historyOpen || !hasQuery || (!searchLoading && rowCount === 0))) {
      const step = stepSearchHistory(searchHistory, searchQuery, historyWalkRef.current, key === "ArrowUp" ? "up" : "down");
      if (!step) return;
      e.preventDefault();
      historyWalkRef.current = step.walk.index < 0 ? null : step.walk;
      searchSelRef.current = -1;
      setSearchSel(-1);
      setSearchActivePath(null);
      setSearchQuery(step.value);
      // Keep the caret after the recalled text, as a shell-style history walk does.
      requestAnimationFrame(() => { const el = searchInputRef.current; if (el) { el.selectionStart = el.selectionEnd = el.value.length; } });
      return;
    }
    const navKey = key === "ArrowUp" || key === "ArrowDown" || key === "PageUp" || key === "PageDown" || key === "Home" || key === "End";
    if (navKey && rowCount > 0 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      let page = 8;
      try {
        const cur = searchSelRef.current;
        const rowEl = cur >= 0 && cur < rows.length ? rows[cur] : rows[0];
        const rowHeight = rowEl?.getBoundingClientRect().height || 28;
        const boxHeight = searchResultsRef.current?.clientHeight || 0;
        if (boxHeight > 0 && rowHeight > 0) page = Math.max(1, Math.floor(boxHeight / rowHeight));
      } catch { /* noop */ }
      const curSel = searchSelRef.current;
      if ((key === "ArrowDown" || key === "PageDown") && curSel >= 0 && rows[curSel]) {
        const container = searchResultsRef.current;
        const activeEl = rows[curSel];
        const desired = curSel + (key === "PageDown" ? page : 1);
        const targetEl = rows[Math.min(desired, rowCount - 1)] || null;
        const beforeEl = targetEl && targetEl !== activeEl ? targetEl : null;
        const moreBtn = moreButtonBetween(container, activeEl, beforeEl);
        if (moreBtn) {
          const started = waitForMoreRows(
            container,
            moreBtn,
            rowCount,
            () => searchResultRows().length,
            () => {
              const fresh = searchResultRows();
              if (fresh.length <= rowCount) return;
              const target = Math.min(desired, fresh.length - 1);
              applySearchSelection(target > curSel ? target : curSel + 1);
            },
          );
          if (started) return;
        }
      }
      applySearchSelection(nextSearchSelection(curSel, rowCount, key as RowNavKey, page));
      return;
    }
    if (key === "Enter") {
      e.preventDefault();
      historyWalkRef.current = null;
      const cur = searchSelRef.current;
      if (hasQuery && cur >= 0 && cur < rows.length) {
        if (openSearchSelection(cur)) return;
      }
      rememberQuery(searchQuery);
      return;
    }
    if (key === "Escape") {
      e.preventDefault();
      if (historyOpen) setHistoryOpen(false); else toggleSearch();
    }
  }

  useDockCommands(dockItemKey, dockItemKey ? {
    search: () => { try { writeBlockCollapsed(dockItemKey, false); } catch { /* ignore */ } toggleSearch(); },
    terminal: () => { void openTerminal(root).then((err) => { if (err) setUploadMsg({ err }); }); },
    refresh: () => doRefresh(),
    multiselect: () => { if (selMode) exitSelMode(); else setSelMode(true); },
    changes: () => setChangesOpen((v) => !v),
    at: () => { try { if (onAtMention) onAtMention(relTo(root, cwd || root), false); } catch { /* ignore */ } },
    plus: (payload?: unknown) => {
      const a = payload && typeof payload === "object" ? (payload as any).anchor : null;
      setPlusAnchor(a && typeof a.left === "number" ? a : null);
      setPlusPos(null);
      setPlusOpen(true);
    },
    setRoot: (payload?: unknown) => {
      const p = typeof payload === "string" ? payload : "";
      switchRoot(p);
    },
    parent: () => {
      // Dock-header switcher "↑ Parent directory" navigates THIS block in place
      // (same semantics as the in-pane ↑ button / setRoot command): prefer the
      // backend-allowed parentPath (naive string parent only as fallback), swap root
      // with expanded-state snapshot round-trip. doOpenParent's "open parent as a new
      // folder + locate" flow stays only for the More-menu "open parent" action.
      const target = (parent ?? root.slice(0, root.lastIndexOf("/"))) || "/";
      if (!target || target === root) { doOpenParent(); return; }
      switchRoot(target);
    },
  } : null);
  useDockHeaderState(dockItemKey, dockItemKey ? {
    searchOpen, refreshDone, root, gitCount: gitFiles.length, changesOpen, hasParent: parent != null, parentPath: parent, selMode,
  } : null);
  useDockHeaderMenuItems(dockItemKey, dockItemKey ? buildDockMenuItems() : null);

  return (
    <div style={{ height:"100%", display:"flex", flexDirection:"column", background:"var(--bg)" }}>
      {/* 头部一行（仅非 dock 模式）：v3 嵌入 dock 区块时整行移除，按钮上提 dock 头（§2.8） */}
      {!dockHoist && (<div style={{ display:"flex", alignItems:"center", gap:4, padding:"4px 8px", borderBottom:"1px solid var(--border)", background:"var(--bg-panel)", flexShrink:0, ...(dense ? { overflowX:"auto" as const, flexWrap:"nowrap" as const, minHeight:33 } : {}) }}>
        {/* 上一个目录：回到允许浏览的父级（后端按 file roots 判定；父级不在允许集合内=已到边界，隐藏） */}
        {parent ? (
          <button type="button" onClick={()=>switchRoot(parent ?? "")} title={t("files.parentDir")} aria-label={t("files.parentDir")}
            style={{ height:22, padding:"0 6px", border:"1px solid var(--border)", borderRadius:4, background:"var(--bg-panel)", color:"var(--text-muted)", cursor:"pointer", fontSize:12, flexShrink:0 }}>↑</button>
        ) : null}
        <FolderSwitcher path={root} onSelect={(p)=>switchRoot(p)} />
        {/* + 菜单：新建文件 / 新建文件夹 / 上传文件 / 上传文件夹 */}
        <div ref={plusRef} style={{ position:"relative", flexShrink:0 }}>
          {TBtn({ key:"plus", onClick:()=>{ if (plusOpen) { setPlusOpen(false); } else { setPlusPos(null); setPlusOpen(true); } }, title:t("files.newFile")+" / "+t("files.newFolder")+" / "+t("files.uploadFile")+" / "+t("files.uploadFolder"), color:plusOpen?"var(--accent)":"var(--text-dim)", bg:plusOpen?"var(--bg-selected)":"transparent", children:<PlusIcon/> })}
        </div>
        <span style={{flex:1}} />
        {/* 开放点：其他扩展的目录级工具条按钮（如 aiti-git-review 的「审此目录」——仅该目录下有变更时 match 返回 true） */}
        {folderActions.filter((a) => { try { return a.match && a.match(root, { gitFiles }); } catch { return false; } }).map((a) =>
          TBtn({ key: String(a.id || a.title || (typeof a.label === "string" ? a.label : "act")), onClick: () => { try { a.onClick(root); } catch {/* noop */} }, title: String(a.title || (typeof a.label === "string" ? a.label : "")), children: a.icon ? a.icon : <span style={{ fontSize: 13, lineHeight: 1 }}>{a.label}</span> }))}
        {TBtn({ key:"srch", onClick:toggleSearch, title:t("sidebar.searchFiles"), pressed:searchOpen, color:searchOpen?"var(--accent)":"var(--text-dim)", bg:searchOpen?"var(--bg-selected)":"transparent", children:<MiSearch/> })}
        {TBtn({ key:"sel", onClick:()=>{ if (selMode) exitSelMode(); else setSelMode(true); }, title:t("sidebar.multiselectTitle"), pressed:selMode, color:selMode?"var(--accent)":"var(--text-dim)", bg:selMode?"var(--bg-selected)":"transparent",
          children:<SelIcon/> })}
        {gitFiles.length>0 ? TBtn({ key:"ch", onClick:()=>setChangesOpen(v=>!v), title:t("sidebar.changedFiles",{count:gitFiles.length}), pressed:changesOpen, color:changesOpen?"var(--accent)":"var(--text-dim)", bg:changesOpen?"var(--bg-selected)":"transparent",
          children: <span style={{position:"relative",display:"inline-flex"}}>
            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="3"/><path d="M3 12h6"/><path d="M15 12h6"/></svg>
            <span style={{position:"absolute",top:-6,right:-8,fontSize:9,color:"var(--text-muted)",background:"var(--bg-panel)",border:"1px solid var(--border)",borderRadius:6,padding:"0 3px",lineHeight:1.4}}>{String(gitFiles.length)}</span>
          </span> }) : null}
        {TBtn({ key:"term", onClick:()=>void openTerminal(root).then(err=>{ if (err) setUploadMsg({ err }); }), title:t("files.openTerminal"), children:<TerminalIcon/> })}
        {TBtn({ key:"nw", onClick:()=>openNewWindow("folder", root), title:t("files.openNewWindow"), children:<NewWindowIcon/> })}
        {TBtn({ key:"rf", onClick:doRefresh, title:t("sidebar.refreshExplorer"), color:refreshDone?"var(--ok, #4ade80)":"var(--text-dim)", bg:refreshDone?"color-mix(in srgb, var(--ok, #4ade80) 18%, transparent)":"transparent",
          children: refreshDone
            ? <svg width={13} height={13} viewBox="0 0 24 24" fill="none" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" style={{ stroke: "var(--ok, #4ade80)" }}><polyline points="20 6 9 17 4 12"/></svg>
            : <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg> })}
        {/* @ 将路径插入聊天：高频动作恒留外面（对齐文件行操作区），不收进 ⋯ 菜单 */}
        {onAtMention ? TBtn({ key:"at", onClick:()=>onAtMention(relTo(root,cwd),false), title:t("files.insertPathTitle"), color:"var(--accent)", children:<span style={{fontSize:12,fontWeight:700,lineHeight:1}}>@</span> }) : null}
        {/* ⋯ 更多菜单：目录级共享菜单（刷新/复制路径/新窗口/重命名/@到新session/信息/上级目录/下载/Git Review）——与文件顶栏 ⋯ 菜单对齐 */}
        <div ref={moreRef} style={{ position:"relative", flexShrink:0 }}>
          {TBtn({ key:"more", onClick:toggleMore, title:t("files.newFile")+" / "+t("files.rename")+" / "+t("files.copyPath")+" / "+t("files.entryInfo")+" / "+t("files.download"), color:moreOpen?"var(--accent)":"var(--text-dim)", bg:moreOpen?"var(--bg-selected)":"transparent", children:<span style={{fontSize:14,fontWeight:700,lineHeight:1}}>⋮</span> })}
          {moreOpen ? (
            <div style={{ position:"fixed", left:morePos!.left, top:morePos!.top, zIndex:400, minWidth:220, padding:6, background:"var(--bg,#fff)", border:"1px solid var(--border,#d0d0d0)", borderRadius:10, boxShadow:"0 4px 12px rgba(0,0,0,0.15)", fontSize:12, display:"flex", flexDirection:"column", gap:2 }}>
              {moreKind ? (
                <div style={{ display:"flex", flexDirection:"column", gap:6, padding:"2px 2px 4px" }}>
                  <div style={{fontSize:11,color:"var(--text-dim,#888)",fontWeight:600}}>{moreKind==="file"?t("files.newFile"):t("files.newFolder")}</div>
                  <input autoFocus value={moreName} onChange={e=>setMoreName(e.target.value)} onKeyDown={e=>{ if(e.key==="Enter") void runCreate(moreKind, moreName, ()=>{ setMoreKind(null); setMoreName(""); setMoreOpen(false); }); if(e.key==="Escape") setMoreKind(null); }} placeholder={moreKind==="file"?t("files.namePlaceholderFile"):t("files.namePlaceholderFolder")}
                    style={{ width:"100%", boxSizing:"border-box", fontSize:12, fontFamily:"var(--font-mono,ui-monospace,monospace)", padding:"5px 8px", border:"1px solid var(--border,#d0d0d0)", borderRadius:5, outline:"none", background:"var(--bg,#fff)", color:"var(--text,#222)" }} />
                  <div style={{display:"flex",gap:6,justifyContent:"flex-end"}}>
                    <button type="button" onClick={()=>setMoreKind(null)} style={{...createBtnStyle,background:"transparent",border:"1px solid var(--border,#d0d0d0)",color:"var(--text,#222)"}}>{t("files.cancel")}</button>
                    <button type="button" onClick={()=>void runCreate(moreKind, moreName, ()=>{ setMoreKind(null); setMoreName(""); setMoreOpen(false); })} disabled={!moreName.trim()||createBusy} style={{...createBtnStyle,background:"var(--accent,#4f8ef7)",color:"#fff",border:"none",opacity:!moreName.trim()||createBusy?0.5:1}}>{createBusy?"…":t("files.create")}</button>
                  </div>
                </div>
              ) : (moreRename ? (
                <div style={{display:"flex",flexDirection:"column",gap:6,padding:"2px 2px 4px"}}>
                  <div style={{fontSize:11,color:"var(--text-dim,#888)",fontWeight:600}}>{t("files.rename")}</div>
                  <input autoFocus value={moreRenameName} onChange={e=>setMoreRenameName(e.target.value)} onKeyDown={e=>{ if(e.key==="Enter") void doRenameRoot(); if(e.key==="Escape") setMoreRename(false); }} placeholder={(t("files.renamePlaceholder") as string)||""}
                    style={{width:"100%",boxSizing:"border-box",fontSize:12,fontFamily:"var(--font-mono,ui-monospace,monospace)",padding:"5px 8px",border:"1px solid var(--border,#d0d0d0)",borderRadius:5,outline:"none",background:"var(--bg,#fff)",color:"var(--text,#222)"}} />
                  <div style={{display:"flex",gap:6,justifyContent:"flex-end"}}>
                    <button type="button" onClick={()=>setMoreRename(false)} style={{...createBtnStyle,background:"transparent",border:"1px solid var(--border,#d0d0d0)",color:"var(--text,#222)"}}>{t("files.cancel")}</button>
                    <button type="button" onClick={()=>void doRenameRoot()} disabled={!moreRenameName.trim()||moreBusy} style={{...createBtnStyle,background:"var(--accent,#4f8ef7)",color:"#fff",border:"none",opacity:!moreRenameName.trim()||moreBusy?0.5:1}}>{moreBusy?"…":t("files.confirm")}</button>
                  </div>
                </div>
              ) : [
                // ── 菜单单行化重排（2026-11-24，方案 docs/aiti-menu-single-row-plan.md §3.3/§5.3）：
                //    关闭排 → 浏览排（上级/刷新/信息）→ 窗口排（钉住/新窗口/终端）→ 路径引用 → Git → 整理 → 下载。
                //    钉住移入窗口排（状态切换：未钉 📌 / 已钉 ✓ accent；点击不关菜单，反馈走 uploadMsg）。──
                <FolderCloseIconRow key="close-row" closeTab={()=>{ setMoreOpen(false); closeCurrentTab(); }} batch={(scope)=>{ setMoreOpen(false); batchCloseTabs(scope); }} t={t} />,
                menuSep("s-browse"),
                menuActionRow("row-browse", t("files.menuBrowse"), [
                  { key:"op", title: t("files.openParentDir"), icon:<MiArrowUp/>, onClick: doOpenParent },
                  { key:"rf", title: t("files.refresh"), icon:<MiRefresh/>, onClick: ()=>{ setMoreOpen(false); doRefresh(); } },
                  // 先关菜单再开弹窗：EntryInfoModal 挂 FolderBrowser 根级，不受菜单开关影响（保真契约 §5.3#10）
                  { key:"info", title: t("files.entryInfo"), icon:<MiInfo/>, onClick: ()=>{ setMoreOpen(false); setMoreInfoOpen(true); } },
                  // Toolbar quick-button mirror (⋯ menu = command center: search/multi-select reachable here too)
                  { key:"srch", title: t("sidebar.searchFiles"), icon:<MiSearch/>, onClick: ()=>{ setMoreOpen(false); toggleSearch(); } },
                  { key:"sel", title: t("sidebar.multiselectTitle"), icon:<SelIcon/>, onClick: ()=>{ setMoreOpen(false); if (selMode) exitSelMode(); else setSelMode(true); } },
                  // Dock faces already carry the eye in their header menu; a plain tab gets it here.
                  ...(showIgnoredControlled ? [] : [{ key:"si", title: showIgnored ? ct("files.hideIgnored") : ct("files.showIgnored"), icon:<MiEye/>, onClick: ()=>{ toggleShowIgnored(root); } }]),
                ]),
                menuActionRow("row-window", t("files.menuWindow"), [
                  { key:"pin", title: isTabPinned() ? t("files.unpin") : t("files.pin"), icon: isTabPinned() ? <MiPinOff/> : <MiPin/>, onClick: toggleTabPin },
                  { key:"nw", title: t("files.openNewWindow"), icon:<NewWindowIcon/>, onClick: ()=>{ setMoreOpen(false); openNewWindow("folder", root); } },
                  { key:"ot", title: t("files.openTerminal"), icon:<TerminalIcon/>, onClick: ()=>{ setMoreOpen(false); void openTerminal(root).then(err=>{ if (err) setUploadMsg({ err }); }); } },
                  { key:"fm", title: t("files.openInFileManager"), icon:<MiFolderOpen/>, onClick: ()=>{ setMoreOpen(false); void openInFileManager(root).then(err=>{ if (err) setUploadMsg({ err }); }); } },
                ]),
                // ── 路径引用 ──
                menuSep("s-ref"),
                menuItem(<MiCopy/>, t("files.copyPath"), doCopyRoot, "cp"),
                menuItem(<MiAt/>, t("files.atNewSession"), doRootAtNew, "atn"),
                // ── Git ──
                menuSep("s-git"),
                <button type="button" key="gr" onClick={(e)=>{ e.stopPropagation(); setMoreOpen(false); void openGitReview({ kind: "directory", path: root }); }} style={{ display:"flex", alignItems:"center", gap:6, width:"100%", padding:"5px 10px", border:"none", background:"transparent", color:"var(--accent)", cursor:"pointer", textAlign:"left", fontSize:12, borderRadius:6, whiteSpace:"nowrap" }}>
                  <GrEyeIcon size={13} />
                  Git Review
                </button>,
                // Changes-panel toggle (mirror of the toolbar badge button; hidden with no changes, same semantics)
                gitFiles.length>0 ? menuItem(<ChangesIcon/>, t("sidebar.changedFiles", { count: gitFiles.length }), ()=>{ setMoreOpen(false); setChangesOpen(v=>!v); }, "chg") : null,
                // Create / Upload icon row (mirror of the + menu's group — the ⋯ menu is the command center)
                menuSep("s-new"),
                menuActionRow("row-new", t("files.menuCreate"), [
                  { key:"nf", title: t("files.newFile"), icon:<MiFilePlus/>, onClick: ()=>{ setMoreKind("file"); setMoreName(""); } },
                  { key:"nd", title: t("files.newFolder"), icon:<MiFolderPlus/>, onClick: ()=>{ setMoreKind("folder"); setMoreName(""); } },
                  { key:"uf", title: t("files.uploadFile"), icon:<MiUpload/>, onClick: ()=>{ setMoreOpen(false); if(uploadInputRef.current) uploadInputRef.current.click(); } },
                  { key:"ud", title: t("files.uploadFolder"), icon:<MiFolderUp/>, onClick: ()=>{ setMoreOpen(false); if(dirUploadInputRef.current) dirUploadInputRef.current.click(); } },
                ]),
                // ── 整理（重命名/移动到/复制到，全文字行）──
                menuSep("s-org"),
                menuItem(<MiPencil/>, t("files.rename"), ()=>{ setMoreRename(true); setMoreRenameName(lastSeg(root)||""); }, "rn"),
                menuItem(<MiMove/>, t("files.move"), ()=>{ setMoreOpen(false); setMoreTransfer("move"); }, "mv"),
                menuItem(<MiCopyTo/>, t("files.copyTo"), ()=>{ setMoreOpen(false); setMoreTransfer("copy"); }, "cpto"),
                // ── 导出 ──
                menuSep("s-exp"),
                menuItem(<MiDownload/>, t("files.download"), ()=>void doDownloadRoot(), "dl"),
              ])}
            </div>
          ) : null}
        </div>
        {uploadMsg ? <span style={{fontSize:10,color:uploadMsg.err?"var(--danger, #f87171)":(uploadMsg.ok?"var(--ok, #4ade80)":"var(--text-muted)"),overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",marginLeft:2}} title={String(uploadMsg.err||"")}>{uploadMsg.err ? uploadMsg.err : (uploadMsg.ok ? uploadMsg.ok : ct("files.uploadToolbarSummary", { up: uploadMsg.up||0, skip: uploadMsg.skip||0, err: uploadMsg.err||0 }))}</span> : null}
      </div>)}
      {dockHoist && uploadMsg ? (
        <div style={{ padding:"3px 8px", fontSize:10, borderBottom:"1px solid var(--border)", background:"var(--bg-panel)", color: uploadMsg.err ? "var(--danger, #f87171)" : (uploadMsg.ok ? "var(--ok, #4ade80)" : "var(--text-muted)"), overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", flexShrink:0 }} title={String(uploadMsg.err||"")}>
          {uploadMsg.err ? uploadMsg.err : (uploadMsg.ok ? uploadMsg.ok : ct("files.uploadToolbarSummary", { up: uploadMsg.up||0, skip: uploadMsg.skip||0, err: uploadMsg.err||0 }))}
        </div>
      ) : null}
      {/* Hidden upload inputs: rendered permanently outside the toolbar row (dock mode does not
          render that row — locking the inputs inside would mute upload in the +/⋯ menus) */}
      <input ref={uploadInputRef} type="file" multiple hidden onChange={e=>void handleUploadInput(e)} />
      <input ref={dirUploadInputRef} type="file" multiple hidden {...({ webkitdirectory: "" } as any)} onChange={e=>void handleDirUploadInput(e)} />
          {plusOpen ? (
            <div ref={plusMenuRef} style={{ position:"fixed", zIndex:120, minWidth:180, padding:6, background:"var(--bg,#fff)", border:"1px solid var(--border,#d0d0d0)", borderRadius:10, boxShadow:"0 4px 12px rgba(0,0,0,0.15)", fontSize:12, display:"flex", flexDirection:"column", gap:2, ...(plusPos ? { left: plusPos.left, top: plusPos.top } : { left: -99999, top: -99999 }) }}>
              {newKind ? (
                <div style={{ display:"flex", flexDirection:"column", gap:6, padding:"2px 2px 4px" }}>
                  <div style={{fontSize:11,color:"var(--text-dim,#888)",fontWeight:600}}>{newKind==="file"?t("files.newFile"):t("files.newFolder")}</div>
                  <input autoFocus value={newName} onChange={e=>setNewName(e.target.value)} onKeyDown={e=>{ if(e.key==="Enter") void runCreate(newKind, newName, ()=>{ setNewKind(null); setNewName(""); setPlusOpen(false); }); if(e.key==="Escape") setNewKind(null); }} placeholder={newKind==="file"?t("files.namePlaceholderFile"):t("files.namePlaceholderFolder")}
                    style={{ width:"100%", boxSizing:"border-box", fontSize:12, fontFamily:"var(--font-mono,ui-monospace,monospace)", padding:"5px 8px", border:"1px solid var(--border,#d0d0d0)", borderRadius:5, outline:"none", background:"var(--bg,#fff)", color:"var(--text,#222)" }} />
                  <div style={{display:"flex",gap:6,justifyContent:"flex-end"}}>
                    <button type="button" onClick={()=>setNewKind(null)} style={{...createBtnStyle,background:"transparent",border:"1px solid var(--border,#d0d0d0)",color:"var(--text,#222)"}}>{t("files.cancel")}</button>
                    <button type="button" onClick={()=>void runCreate(newKind, newName, ()=>{ setNewKind(null); setNewName(""); setPlusOpen(false); })} disabled={!newName.trim()||createBusy} style={{...createBtnStyle,background:"var(--accent,#4f8ef7)",color:"#fff",border:"none",opacity:!newName.trim()||createBusy?0.5:1}}>{createBusy?"…":t("files.create")}</button>
                  </div>
                </div>
              ) : [
                menuItem(<MiFilePlus/>, t("files.newFile"), ()=>{ setNewKind("file"); setNewName(""); }, "nf"),
                menuItem(<MiFolderPlus/>, t("files.newFolder"), ()=>{ setNewKind("folder"); setNewName(""); }, "nd"),
                <div key="sep" style={{height:1,background:"var(--border,#eee)",margin:"2px 4px"}} />,
                menuItem(<MiUpload/>, t("files.uploadFile"), ()=>{ setPlusOpen(false); if(uploadInputRef.current) uploadInputRef.current.click(); }, "uf"),
                menuItem(<MiUpload/>, t("files.uploadFolder"), ()=>{ setPlusOpen(false); if(dirUploadInputRef.current) dirUploadInputRef.current.click(); }, "ud"),
              ]}
            </div>
          ) : null}
          {moreInfoOpen ? <EntryInfoModal path={root} onClose={()=>setMoreInfoOpen(false)} t={t} onOpenFolder={onOpenFolder} /> : null}
          {moreTransfer ? <TransferDialog path={root} cwd={cwd} root={root} mode={moreTransfer} t={t} onClose={()=>setMoreTransfer(null)} onMoved={(newPath)=>{ setMoreTransfer(null); if(moreTransfer==="copy"){ setTimedMsg({ ok: t("files.copyDoneAction")+" ✓" }); return; } if (newPath && newPath!==root){ switchRoot(newPath); if(onOpenFolder) onOpenFolder(newPath, lastSeg(newPath) || undefined); } else { doRefresh(); } }} /> : null}
      {dockHoist && moreRename ? (
        <div onClick={(e)=>{ if(e.target===e.currentTarget) setMoreRename(false); }} style={{ position:"fixed", inset:0, zIndex:400, background:"rgba(0,0,0,0.35)", display:"flex", alignItems:"center", justifyContent:"center" }}>
          <div style={{ width:"min(420px,92vw)", background:"var(--bg-panel)", border:"1px solid var(--border)", borderRadius:8, boxShadow:"0 8px 32px rgba(0,0,0,0.3)", padding:12, display:"flex", flexDirection:"column", gap:8 }}>
            <div style={{ fontSize:12, fontWeight:600, color:"var(--text)" }}>{t("files.rename")}</div>
            <input autoFocus value={moreRenameName} onChange={e=>setMoreRenameName(e.target.value)}
              onKeyDown={e=>{ if(e.key==="Enter") void doRenameRoot(); if(e.key==="Escape") setMoreRename(false); }}
              placeholder={(t("files.renamePlaceholder") as string)||""}
              style={{ width:"100%", boxSizing:"border-box", fontSize:12, fontFamily:"var(--font-mono,ui-monospace,monospace)", padding:"5px 8px", border:"1px solid var(--border)", borderRadius:5, outline:"none", background:"var(--bg)", color:"var(--text)" }} />
            <div style={{ display:"flex", gap:6, justifyContent:"flex-end" }}>
              <button type="button" onClick={()=>setMoreRename(false)} style={{ ...createBtnStyle, background:"transparent", border:"1px solid var(--border)", color:"var(--text)" }}>{t("files.cancel")}</button>
              <button type="button" onClick={()=>void doRenameRoot()} disabled={!moreRenameName.trim()||moreBusy} style={{ ...createBtnStyle, background:"var(--accent)", color:"#fff", border:"none", opacity:!moreRenameName.trim()||moreBusy?0.5:1 }}>{moreBusy?"…":t("files.confirm")}</button>
            </div>
          </div>
        </div>
      ) : null}
      {rowRenameTarget ? (
        <div onClick={(e)=>{ if(e.target===e.currentTarget && !rowRenameBusy) closeRowRename(); }} style={{ position:"fixed", inset:0, zIndex:420, background:"rgba(0,0,0,0.35)", display:"flex", alignItems:"center", justifyContent:"center" }}>
          <div role="dialog" aria-modal="true" data-modal-dialog="1" tabIndex={-1} style={{ width:"min(420px,92vw)", background:"var(--bg-panel)", border:"1px solid var(--border)", borderRadius:8, boxShadow:"0 8px 32px rgba(0,0,0,0.3)", padding:12, display:"flex", flexDirection:"column", gap:8 }}>
            <div style={{ fontSize:12, fontWeight:600, color:"var(--text)" }}>{t("files.rename")}</div>
            <input ref={renameInputRef} autoFocus value={rowRenameValue} onChange={e=>setRowRenameValue(e.target.value)}
              onFocus={(e:any)=>{ const el=e.currentTarget; const v=el.value; let end=v.length; if(rowRenameTarget && !rowRenameTarget.isDir){ const dot=v.lastIndexOf("."); if(dot>0) end=dot; } try { el.setSelectionRange(0, end); } catch { /* noop */ } }}
              onKeyDown={(e:any)=>{ if(e.key==="Enter"){ e.preventDefault(); void doRenameRow(); } if(e.key==="Escape"){ e.preventDefault(); e.stopPropagation(); closeRowRename(); } }}
              placeholder={(t("files.renamePlaceholder") as string)||""}
              style={{ width:"100%", boxSizing:"border-box", fontSize:12, fontFamily:"var(--font-mono,ui-monospace,monospace)", padding:"5px 8px", border:"1px solid var(--border)", borderRadius:5, outline:"none", background:"var(--bg)", color:"var(--text)" }} />
            <div style={{ display:"flex", gap:6, justifyContent:"flex-end" }}>
              <button type="button" onClick={closeRowRename} style={{ ...createBtnStyle, background:"transparent", border:"1px solid var(--border)", color:"var(--text)" }}>{t("files.cancel")}</button>
              <button type="button" onClick={()=>void doRenameRow()} disabled={!rowRenameValue.trim()||rowRenameBusy} style={{ ...createBtnStyle, background:"var(--accent)", color:"#fff", border:"none", opacity:!rowRenameValue.trim()||rowRenameBusy?0.5:1 }}>{rowRenameBusy?"…":t("files.confirm")}</button>
            </div>
          </div>
        </div>
      ) : null}
      <div style={{ flex:1, overflowY:"auto", overflowX:"hidden", padding:"2px 0" }}>
        {/* 搜索条 + 结果树（对齐 pi-web 原版：搜索打开时显示在树区顶部；有查询时替换普通树） */}
        {searchOpen ? (
          <div style={{ padding:"6px 8px", borderBottom:"1px solid var(--border)" }}>
            <div style={{ position:"relative" }}>
              <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden
                style={{ position:"absolute", left:8, top:"50%", transform:"translateY(-50%)", color:"var(--text-dim)", pointerEvents:"none" }}>
                <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
              </svg>
              <input ref={searchInputRef} value={searchQuery}
                onChange={e=>{ historyWalkRef.current = null; setHistoryOpen(false); searchSelRef.current = -1; setSearchSel(-1); setSearchActivePath(null); setSearchQuery(e.target.value); }}
                onKeyDown={handleSearchInputKeyDown}
                onBlur={()=>setHistoryOpen(false)}
                placeholder={t("sidebar.searchFilesPlaceholder")} aria-label={t("sidebar.searchFiles")} aria-haspopup="listbox" aria-expanded={historyOpen}
                style={{ width:"100%", boxSizing:"border-box", padding:`6px ${searchQuery ? 42 : 24}px 6px 24px`, border:"1px solid var(--border)", borderRadius:5, outline:"none", background:"var(--bg)", color:"var(--text)", fontFamily:"var(--font-mono)", fontSize:11 }} />
              {searchQuery ? (
                <button type="button" onClick={()=>{ historyWalkRef.current = null; searchSelRef.current = -1; setSearchSel(-1); setSearchActivePath(null); setSearchQuery(""); }} title={t("sidebar.clearSearch")} aria-label={t("sidebar.clearSearch")}
                  style={{ position:"absolute", right:22, top:"50%", transform:"translateY(-50%)", display:"flex", alignItems:"center", justifyContent:"center", width:18, height:18, padding:0, border:"none", borderRadius:4, background:"none", color:"var(--text-dim)", cursor:"pointer" }}>
                  <svg width={10} height={10} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
                </button>
              ) : null}
              <SearchHistoryClock
                open={historyOpen}
                onClick={()=>setHistoryOpen(v=>!v)}
                labels={{ title: t("sidebar.searchHistoryTitle"), empty: t("sidebar.searchHistoryEmpty"), clear: t("sidebar.searchHistoryClear"), remove: t("sidebar.searchHistoryRemove") }}
                style={{ position:"absolute", right:4, top:"50%", transform:"translateY(-50%)" }}
              />
            </div>
            {historyOpen ? (
              <SearchHistoryList
                items={searchHistory}
                current={searchQuery}
                labels={{ title: t("sidebar.searchHistoryTitle"), empty: t("sidebar.searchHistoryEmpty"), clear: t("sidebar.searchHistoryClear"), remove: t("sidebar.searchHistoryRemove") }}
                onPick={pickHistory}
                onRemove={removeHistoryEntry}
                onClear={clearHistoryEntries}
                dataAttr="data-folder-search-history"
                style={{ marginTop:4 }}
              />
            ) : null}
            {/* Mode tabs (files/content always; docs tab only when doc-center is present) + per-mode hints */}
            {rgAvailable !== false ? (
              <div style={{ display:"flex", alignItems:"center", gap:2, padding:"4px 2px 0" }}>
                {(["files", "fulltext", "content"] as const).filter((m) => m !== "fulltext" || docsAvailable !== false).map((m) => {
                  const label = m === "files" ? t("sidebar.searchTabFiles") : m === "fulltext" ? t("sidebar.searchTabFulltext") : t("sidebar.searchTabContent");
                  const on = searchMode === m;
                  return <button key={m} type="button" onClick={()=>switchSearchMode(m)}
                    style={{ height:18, padding:"0 8px", fontSize:10, border:"none", borderRadius:4, cursor:"pointer", fontWeight:on?600:400,
                      background:on?"var(--bg-selected)":"transparent", color:on?"var(--accent)":"var(--text-dim)" }}>{label}</button>;
                })}
                {searchMode==="fulltext" ? (
                  <span title={t("sidebar.fulltextHintTitle")}
                    style={{ fontSize:9, color:"var(--text-dim)", opacity:0.85, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", minWidth:0, flexShrink:1, marginLeft:2 }}>{t("sidebar.fulltextHint")}</span>
                ) : null}
                {searchMode==="content" ? (
                  <span title={t("sidebar.contentHintTitle")}
                    style={{ fontSize:9, color:"var(--text-dim)", opacity:0.85, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", minWidth:0, flexShrink:1, marginLeft:2 }}>{t("sidebar.contentHint")}</span>
                ) : null}
                <span style={{ flex:1 }} />
                {searchMode==="fulltext" ? (
                  <label title={t("sidebar.fullScopeAll")} style={{ display:"flex", alignItems:"center", gap:3, fontSize:10, color:"var(--text-dim)", cursor:"pointer" }}>
                    <input type="checkbox" checked={fullScope} onChange={e=>setFullScope(e.target.checked)} style={{ width:10, height:10, margin:0, accentColor:"var(--accent)" }} />
                    {t("sidebar.fullScopeAll")}
                  </label>
                ) : null}
              </div>
            ) : null}
            {hasSearchQuery ? (
              <div style={{ paddingTop:3 }}>
                {searchLoading ? <div role="status" style={{ padding:"6px 2px", fontSize:10, color:"var(--text-dim)" }}>{searchMode==="fulltext" ? t("sidebar.searchingDocs") : searchMode==="content" ? t("sidebar.searchingContent") : t("sidebar.searchingFiles")}</div> : null}
                {!searchLoading && searchError ? <div role="alert" style={{ padding:"6px 2px", fontSize:10, color:"var(--danger, #f87171)" }}>{t("i18n.networkError")}</div> : null}
                {!searchLoading && !searchError && (searchMode==="files" ? searchPaths.length===0 : searchMode==="content" ? contentGroups.length===0 : visibleDocs.length===0) ? <div style={{ padding:"6px 2px", fontSize:10, color:"var(--text-dim)" }}>{searchMode==="fulltext" ? t("sidebar.noMatchingDocs") : searchMode==="content" ? t("sidebar.noMatchingContent") : t("sidebar.noMatchingFiles")}</div> : null}
                <div ref={searchResultsRef} onClickCapture={handleSearchResultClick}>
                {!searchLoading && !searchError && searchMode==="files" && searchPaths.length>0 ? (
                  <div>
                    {searchRoots.map((node:any)=> (
                      <TreeNode key={searchQuery+":"+node.fullPath} node={node} depth={0} cwd={cwd||root} expanded={searchExpanded}
                        onToggle={(fp:string,o:boolean)=>setSearchExpanded(prev=>{ const n=new Set(prev); if(o) n.add(fp); else n.delete(fp); return n; })}
                        onOpenFile={(p: string) => { rememberQuery(searchQuery); onOpenFile(p); }} onOpenFolder={onOpenFolder} onAtMention={onAtMention} onTrash={setPendingTrash} onChanged={doRefresh} onLiveChange={scheduleGit}
                        gitByPath={gitByPath} changedDirs={changedDirs} highlightPath={searchActivePath} t={t} root={root} selMode={selMode} selSelected={selectedPaths.has(node.fullPath)} onSelectRow={toggleSelectRow}
                        isGitRepo={isNestedRepo(rootRepos, node.fullPath)}
                        gitScope={isNestedRepo(rootRepos, node.fullPath) ? node.fullPath : root}
                        onNestedStatus={handleNestedStatus} onGitChanged={scheduleGit} onRequestDiscard={requestDiscard} />
                    ))}
                  </div>
                ) : null}
                {!searchLoading && !searchError && searchMode==="fulltext" && visibleDocs.length>0 ? (
                  <div style={{ display:"flex", flexDirection:"column", gap:1 }}>
                    {visibleDocs.map((d:any, di:number) => (
                      <div key={d.path} role="treeitem" aria-selected={searchSel===di?"true":undefined} data-search-row={di} data-search-kind="doc" data-search-path={d.path} onClick={()=>{ rememberQuery(searchQuery); onOpenFile(d.path); }} title={d.path}
                        style={{ display:"flex", flexDirection:"column", gap:1, padding:"3px 10px", cursor:"pointer", borderRadius:4, userSelect:"none", background: searchSel===di ? "var(--bg-selected, rgba(79,142,247,0.18))" : undefined }}
                        onMouseEnter={e=>{ if (searchSel !== di) e.currentTarget.style.background="var(--bg-hover)"; }} onMouseLeave={e=>{ if (searchSel !== di) e.currentTarget.style.background="transparent"; }}>
                        <div style={{ display:"flex", alignItems:"baseline", gap:6 }}>
                          <span style={{ fontSize:12, color:"var(--text)", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", flex:1 }}>{middleEllipsisName(d.title || lastSeg(d.path), 24)}</span>
                          {d.mtimeMs ? <span style={{ fontSize:9, color:"var(--text-dim)", flexShrink:0 }}>{new Date(d.mtimeMs).toLocaleDateString()}</span> : null}
                        </div>
                        <span style={{ fontSize:10, color:"var(--text-dim)", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{relTo(d.path, root) || d.path}</span>
                        {d.snippet ? <span style={{ fontSize:11, color:"var(--text-muted)", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}><MarkedText text={d.snippet} /></span> : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                {!searchLoading && !searchError && searchMode==="content" && contentGroups.length>0 ? (
                  <div style={{ display:"flex", flexDirection:"column", gap:1 }}>
                    {contentRowIndex.map(({ g, headerIndex, previews }: any) => {
                      const rel = relTo(g.path, root) || g.path;
                      return (
                        <div key={g.path} style={{ padding:"2px 4px" }}>
                          {/* File group header: click = locate in tree (close search + expand ancestors + highlight/scroll); opens the file via title row */}
                          <div className="gitops-row" role="treeitem" aria-selected={searchSel===headerIndex?"true":undefined} data-search-row={headerIndex} data-search-kind="content-group" data-search-path={g.path} onClick={()=>locateInTree(g.path)}
                            title={t("sidebar.locateInTree") + " · " + g.path}
                            style={{ display:"flex", alignItems:"center", gap:6, padding:"3px 6px", borderRadius:4, cursor:"pointer", userSelect:"none", background: searchSel===headerIndex ? "var(--bg-selected, rgba(79,142,247,0.18))" : undefined }}
                            onMouseEnter={e=>{ if (searchSel !== headerIndex) e.currentTarget.style.background="var(--bg-hover)"; }} onMouseLeave={e=>{ if (searchSel !== headerIndex) e.currentTarget.style.background="transparent"; }}>
                            <span style={{ fontSize:11.5, color:"var(--text)", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", flex:1, fontFamily:"var(--font-mono)" }}>{rel}</span>
                            <span style={{ fontSize:9.5, color:"var(--text-dim)", flexShrink:0 }}>{g.count}</span>
                            <span title={t("sidebar.locateInTree")} style={{ fontSize:9.5, color:"var(--text-dim)", flexShrink:0, border:"1px solid var(--border)", borderRadius:4, padding:"0 4px" }}>⌖</span>
                          </div>
                          {previews.map(({ m, index }: any) => (
                            <div key={index} className="gitops-row" role="treeitem" aria-selected={searchSel===index?"true":undefined} data-search-row={index} data-search-kind="content-hit" data-search-path={m.path} data-search-line={m.line} onClick={()=>openContentHit(m.path, m.line)}
                              title={t("sidebar.openHitFile") + " · L" + m.line}
                              style={{ display:"flex", alignItems:"baseline", gap:6, padding:"1.5px 6px 1.5px 16px", cursor:"pointer", borderRadius:4, minHeight:16, background: searchSel===index ? "var(--bg-selected, rgba(79,142,247,0.18))" : undefined }}
                              onMouseEnter={e=>{ if (searchSel !== index) e.currentTarget.style.background="var(--bg-hover)"; }} onMouseLeave={e=>{ if (searchSel !== index) e.currentTarget.style.background="transparent"; }}>
                              <span style={{ fontSize:9.5, color:"var(--text-dim)", fontFamily:"var(--font-mono)", flexShrink:0, minWidth:26, textAlign:"right" }}>{m.line}</span>
                              <span style={{ fontSize:10.5, color:"var(--text-muted)", fontFamily:"var(--font-mono)", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", flex:1, minWidth:0 }}>
                                <HighlightedLine text={m.text} query={searchQuery} />
                              </span>
                            </div>
                          ))}
                        </div>
                      );
                    })}
                    {contentTruncated ? (
                      <div style={{ padding:"4px 10px", fontSize:9.5, color:"var(--warn, #f59e0b)", opacity:0.9 }}>{t("sidebar.contentTruncated", { files: contentFiles })}</div>
                    ) : null}
                  </div>
                ) : null}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        {/* git 工具条（引擎在位才渲染；⎇ 分支面板 / ↑↓ 同步 / ✎ 提交——git-ops M3） */}
        <GitBar root={root} git={folderGit} cwd={cwd} onChanged={doRefresh} changesOpen={changesOpen} onToggleChanges={() => setChangesOpen((v: boolean) => !v)} onCwdChange={switchRoot} />
        {/* Changes section (open on purpose; shares ChangesList with nested-repo inline sections) */}
        {(changesOpen && gitFiles.length>0) ? (
          <ChangesList root={root} cwd={cwd || root} git={folderGit} files={gitFiles} stats={gitStats}
            onOpenFile={onOpenFile} onOpenFolder={onOpenFolder} onAtMention={onAtMention} onTrash={setPendingTrash}
            t={t} onRefresh={doRefresh} onGitIgnore={handleGitIgnore} onRequestDiscard={requestDiscard} onFeedback={setUploadMsg} />
        ) : null}
        {/* Thin 2px refresh strip: always reserved (no shift), pulses while loading; the tree never disappears. */}
        <div aria-hidden data-folder-refreshing={refreshing ? "1" : undefined}
          style={{ flexShrink:0, height:2, background:"var(--accent, #4f8ef7)", opacity: refreshing ? 1 : 0, transition:"opacity .15s", animation: refreshing ? "aiti-folder-refresh-pulse 1.1s ease-in-out infinite" : "none" }} />
        {error ? <div role="status" title={error} style={{ padding:"3px 10px", fontSize:10, color:"var(--danger, #f87171)", borderBottom:"1px solid var(--border)", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", flexShrink:0 }}>{error}</div> : null}
        {/* 树（有搜索查询时隐藏，腾位给结果树；对齐 pi-web (!fileSearchOpen || !hasSearchQuery)） */}
        {!hasSearchQuery ? (
          <div ref={treeRef} tabIndex={0} role="tree" aria-label={t("files.treeAria")} data-folder-tree="1"
            onClickCapture={handleTreeClickCapture} onKeyDown={handleTreeKeyDown}>
            {loading && roots.length===0 ? <div style={{padding:"12px",fontSize:12,color:"var(--text-dim)"}}>{t("files.loading")}</div>
            : roots.length===0 ? <div style={{padding:"12px",fontSize:12,color:"var(--text-dim)"}}>{t("files.noFiles")}</div>
            : <>
              {rootWindow.shown.map((node:any)=> <TreeNode key={node.fullPath} node={node} depth={0} cwd={cwd||root} expanded={expanded} refreshKey={refreshKey} onToggle={toggle} onOpenFile={onOpenFile} onOpenFolder={onOpenFolder} onAtMention={onAtMention} onTrash={setPendingTrash} onChanged={doRefresh} onLiveChange={scheduleGit} gitByPath={gitByPath} changedDirs={changedDirs} highlightPath={activePath} t={t} root={root} showIgnored={showIgnored} selMode={selMode} selSelected={selectedPaths.has(node.fullPath)} onSelectRow={toggleSelectRow}
              isGitRepo={isNestedRepo(rootRepos, node.fullPath)}
              gitScope={isNestedRepo(rootRepos, node.fullPath) ? node.fullPath : root}
              onNestedStatus={handleNestedStatus} onGitChanged={scheduleGit} onRequestDiscard={requestDiscard} />)}
              {rootWindow.remaining > 0 ? <MoreRow indent={8} remaining={rootWindow.remaining} showMore={rootWindow.showMore} moreRef={rootWindow.moreRef} t={t} /> : null}
            </>}
          </div>
        ) : null}
      </div>
      {/* 删除确认弹窗（移入系统回收站，可恢复） */}
      {/* Multi-select batch bar (borrow plan §2.6): sticky bottom bar with selected count + actions; rows toggled via checkboxes */}
      {selMode ? (
        <div style={{ flexShrink:0, display:"flex", alignItems:"center", gap:6, padding:"5px 10px", borderTop:"1px solid var(--border)", background:"var(--bg-panel)", fontSize:11 }}>
          <span style={{ color: selectedPaths.size ? "var(--accent)" : "var(--text-dim)", fontWeight:600, flexShrink:0 }}>{t("sidebar.selectedCount", { n: selectedPaths.size })}</span>
          <span style={{ flex:1 }} />
          <button type="button" disabled={selectedPaths.size === 0 || selBusy} onClick={()=>void batchAtNew()} title={t("sidebar.batchAtTitle")}
            style={{ height:22, padding:"0 9px", borderRadius:5, border:"1px solid var(--border)", background:"var(--bg)", color: selectedPaths.size ? "var(--accent)" : "var(--text-dim)", fontSize:11, cursor: selectedPaths.size ? "pointer" : "not-allowed", fontWeight:600 }}>@</button>
          <button type="button" disabled={selectedPaths.size === 0 || selBusy} onClick={()=>void batchTrash()} title={t("sidebar.batchTrashTitle")}
            style={{ height:22, padding:"0 9px", borderRadius:5, border:"1px solid var(--border)", background:"var(--bg)", color: selectedPaths.size ? "var(--danger, #ef4444)" : "var(--text-dim)", fontSize:11, cursor: selectedPaths.size ? "pointer" : "not-allowed" }}>{selBusy ? "…" : t("sidebar.batchTrash")}</button>
          <button type="button" onClick={exitSelMode} title={t("sidebar.batchCancel")}
            style={{ height:22, padding:"0 9px", borderRadius:5, border:"1px solid var(--border)", background:"transparent", color:"var(--text-muted)", fontSize:11, cursor:"pointer" }}>{t("sidebar.batchCancel")}</button>
        </div>
      ) : null}
      {pendingTrash ? (
        <div onClick={(e)=>{ if(e.target===e.currentTarget && !trashBusy) setPendingTrash(null); }} style={{ position:"fixed", inset:0, zIndex:400, background:"rgba(0,0,0,0.35)", display:"flex", alignItems:"center", justifyContent:"center" }}>
          <div style={{ width:360, padding:"16px 18px", borderRadius:12, background:"var(--bg,#fff)", border:"1px solid var(--border,#ddd)", boxShadow:"0 12px 40px rgba(0,0,0,0.25)", fontSize:13, display:"flex", flexDirection:"column", gap:10 }}>
            <div style={{ fontWeight:600, fontSize:14 }}>{t("files.trashConfirmTitle")}</div>
            <div style={{ fontFamily:"var(--font-mono,ui-monospace,monospace)", color:"var(--text-dim,#888)", fontSize:12, wordBreak:"break-all", lineHeight:1.5 }}>{pendingTrash.name}</div>
            <div style={{ color:"var(--text-dim,#888)", fontSize:12 }}>{t("files.trashConfirmBody")}</div>
            <div style={{ display:"flex", gap:8, justifyContent:"flex-end" }}>
              <button type="button" onClick={()=>setPendingTrash(null)} disabled={trashBusy} style={{ height:28, padding:"0 12px", borderRadius:5, background:"transparent", border:"1px solid var(--border,#d0d0d0)", color:"var(--text,#222)", cursor:trashBusy?"default":"pointer", fontSize:12 }}>{t("files.cancel")}</button>
              <button type="button" onClick={()=>void handleTrash()} disabled={trashBusy} style={{ height:28, padding:"0 12px", borderRadius:5, background:"var(--danger, #ef4444)", border:"none", color:"#fff", cursor:trashBusy?"default":"pointer", fontSize:12, fontWeight:600, opacity:trashBusy?0.6:1 }}>{trashBusy?"…":t("files.trash")}</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
