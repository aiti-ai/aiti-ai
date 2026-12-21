/**
 * aiti-editor · 接管主组件（fileViewer slot）—— JSX 版（自手写 h() 版迁移，功能一比一）。
 *
 * M1：文本文件接管（Monaco 编辑 + 保存 + 冲突检测）
 * M2：Markdown 双模式（编辑/预览 tab + Ctrl+B/I） + 注册表开放（window.__aitiEditor）
 */
import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { apiUrl, editorBase, ensureEditorTicket, ticketedEditorPath, extSvc, getTopicItems, regSvc, t } from "./host-shim.ts";
import { createTicketedApi } from "./ticket-api";
import { getCtx, editorRefHolder } from "./env";
import { ENCODINGS, encDisplay, formatSize, mdSlug, sourceLinesForText, isDarkTheme, describeMonacoError, stepIndex } from "./lib";
import { detectLanguage, mdFenceDescriptors } from "./registry";
import { markdownPreviewHtml, markdownRenderHtml, preparePrintDocument, frontmatterToFence } from "./markdown";
import { markdownToDocxBlob } from "./export-docx";
import { renderMermaidForDocx } from "./mermaid-render";
import { previewKindOf, defaultViewModeOf, previewModeItems } from "./preview";
import { absPreviewBase, docDirRel, namespaceRootOf, previewBasePath, previewDocBase, resolvePreviewPath } from "./preview-resource";
import { sameDiskSig, shouldAutoReload, sigOfFrame, mediaUrlWithBust, previewBudget, diffRange, DISK_RELOAD_QUIET_MS, DISK_RELOAD_MAX_MS, type DiskSig } from "./disk-refresh";
import { createCoalescer, type Coalescer } from "./coalesce";
import { normalizeDiffEol, isEolOnlyChange, hunksFromDiffs, pickDiffCounts, detectEolKind, countLines } from "./diff-eol";
import { deriveGitViewState, pickJumpTarget, outlinePlacement, type GitView } from "./git-view-model";
import { getPopover, previewClickInfo, registerSelectionContainer, unregisterSelectionContainer, previewSelectionMeta, closePreviewPopover, mdSmartEnabled } from "./md-smart";
import { openViewerWindow } from "@aiti-ai/ext-shared/open-viewer-window";
import { takePendingLineReveal, onLineReveal, type EditorLineRange } from "./reveal-line";
import { openNewSessionWithExtSvc } from "@aiti-ai/ext-shared/new-session-cwd";
import { uiConfirm, uiPrompt } from "@aiti-ai/ext-shared/ui-dialogs";
import { middleEllipsisName } from "@aiti-ai/ext-shared/file-name";
import { FileTypeIcon as FileTypeIconBase } from "@aiti-ai/ext-shared/file-type-icons";
import { pathIsWithin } from "@aiti-ai/ext-shared/paths-browser";
// FileTypeIconBase is typed `unknown`-returning (host h() flavor); retype so TSX accepts it.
const FileTypeIcon = FileTypeIconBase as (props: { name: string; size?: number; dir?: boolean; tint?: boolean }) => any;
import { ImageViewer } from "./image-viewer";
import { NotesDock } from "./notes/NotesDock";
import { HtmlPreviewPane } from "./html-preview";
import { LargeFileInfo as LargeFileInfoBase, LargeFileViewer as LargeFileViewerBase } from "./large-file";
// Both are typed `unknown`-returning (host h() flavor); retype so TSX accepts them.
const LargeFileInfo = LargeFileInfoBase as (props: any) => any;
const LargeFileViewer = LargeFileViewerBase as (props: any) => any;
import { countTextLines } from "./json-outline";
import {
  DEFAULT_LIMITS, limitBytes, decideOpenModeWith, canOpenInEditorWith, canForceOpenWith,
  isDeferredMode, type EditorLimits, type OpenMode,
} from "../../shared/limits";
import { setRuntimeLimits } from "./limits-runtime";
import { FileToolbar, type MenuAction, MiPin, MiChevronL, MiChevronR, MiRefresh } from "./file-toolbar";
import { MoveToDialog } from "./move-dialog";
import { ThirdPartyProviderHost } from "./provider-host";
import { plainSlice, PLAIN_LINE_HEIGHT } from "./plain-view.ts";
import {
  loadMonaco, loadContribution, registerSiblingLibs,
  setupCsvDecorations, setupModelDiagnostics, applyLanguageServices, formatTable, detectTable,
  ensureMonacoExtras,
} from "./monaco-setup";

// url-filepath-ok-file: every URL below goes through ticketedEditorPath(), which replaces
// ?filePath= with /t/<short-ticket>/<endpoint> before the request leaves the page — the
// filesystem path never enters a URL (see host-shim.ts). The literals here are the
// pre-rewrite API signatures, so the gate cannot see the substitution.
// The call itself (plus its one expired-ticket retry) lives in ticket-api.ts, unit-tested
// there: the server's ticket map drops on reload / dev HMR while this page still caches old
// tickets up to 55min, so a 403 must be retried once with a forced-fresh ticket.
const api = createTicketedApi({ base: editorBase, rewrite: ticketedEditorPath });

// 实时徽标脉冲动画（注入一次）
if (typeof document !== "undefined" && !document.getElementById("aiti-live-pulse-style")) {
  const st = document.createElement("style");
  st.id = "aiti-live-pulse-style";
  st.textContent = "@keyframes aitiLivePulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.35; transform: scale(0.8); } }";
  document.head.appendChild(st);
}

/** Word import preview state (docx converted in the browser, saved next to the open file). */
interface ImportWordState {
  fileName: string;
  imageDir: string;
  markdown: string;
  images: Array<{ name: string; bytes: Uint8Array; contentType: string }>;
  warnings: string[];
  targetPath: string;
  /** Original .docx bytes (saved as <stem>.source.docx when AI repair is requested). */
  sourceBytes: Uint8Array;
  /** Default off: hand both files to the AI after saving. */
  aiRepair: boolean;
}

/** Base64 for the binary save route (chunked: a spread over the whole file overflows the stack). */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// Spinner keyframes for the read-only hint (monaco-setup injects the same id later;
// it checks the id first, so injecting early here is safe and lets the hint animate).
if (typeof document !== "undefined" && !document.getElementById("aiti-editor-spinner")) {
  const st = document.createElement("style");
  st.id = "aiti-editor-spinner";
  st.textContent = "@keyframes aiti-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}";
  document.head.appendChild(st);
}

/** The line a content-search hit / line link landed on (Monaco whole-line className). */
function ensureLineHitCss(): void {
  if (typeof document === "undefined" || document.getElementById("aiti-ed-line-hit-css")) return;
  const st = document.createElement("style");
  st.id = "aiti-ed-line-hit-css";
  st.textContent = ".aiti-ed-line-hit{background:color-mix(in srgb, var(--accent,#3b82f6) 16%, transparent)!important;}"
    + ".aiti-ed-line-hit-bar{background:var(--accent,#3b82f6);width:3px!important;border-radius:2px;margin-left:3px;}";
  document.head.appendChild(st);
}

/** Path identity for list matching: separators unified to `/`, duplicate/trailing slashes
 *  dropped, and Windows-style roots lowercased (that filesystem is case-insensitive).
 *  The server lists with path.join, while a tab may carry the host's `/` form (`D:/x`
 *  vs `D:\\x`) or a link-written path with `//`/trailing separators: raw string
 *  comparison made the current file "not in the list" and the ‹ › arrows no-ops. */
function pathKey(p: string): string {
  let s = String(p || "").replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (s.length > 1) s = s.replace(/\/+$/, "");
  if (/^[a-zA-Z]:\//.test(s) || s.startsWith("//")) s = s.toLowerCase();
  return s;
}

/** Directory of a path, both separators, drive root kept (C:/a → C:/, /a → /). */
function dirOfPath(fp: string): string {
  const s = fp.replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (i < 0) return s;
  if (i === 0) return s.slice(0, 1);
  if (i === 2 && /^[a-zA-Z]:[\\/]/.test(s)) return s.slice(0, 3);
  return s.slice(0, i);
}

/** 媒体时长格式化：秒 → m:ss / h:mm:ss（非法/未知返回空串） */
function fmtMediaDuration(s: number): string {
  if (typeof s !== "number" || !isFinite(s) || s < 0) return "";
  const total = Math.round(s);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
}

// ── 🔊 speek file-read follow (reverse service from aiti-ai-speek to this extension;
// docs/aiti-ai-speek-file-read-plan.md §3.4) ──
// Registry: filePath → { editorRef, previewRef, viewModeRef } (each open tab registers its own;
// whatever file is being read is the one that follows).
// Follow has two paths: Monaco (edit/split) reveal + line highlight; md preview (preview/split)
// matches the block element by text inside the iframe document + scrollIntoView.
// The service is lazily installed as a singleton (on first component mount; __setCtx runs at entry
// register before render, so the module top level can't have it).
type SpeekEditorEntry = { editorRef: { current: any }; previewRef: { current: any }; viewModeRef: { current: string } };
const speekEditorRefs = new Map<string, SpeekEditorEntry>();
let speekFollowDecor: string[] = []; // current Monaco follow-highlight decoration ids (one global speech stream, one set)
let speekPreviewHl: { doc: Document; el: Element; prev: string } | null = null; // preview follow highlight (records the original background for restore)
let speekFollowSvcInstalled = false;
/** Normalization: whitespace-stripped comparison (preview DOM textContent vs spoken segment match) */
function speekNorm(s: unknown): string {
  return String(s || "").replace(/\s+/g, "");
}
/** Text-match scroll + highlight inside the preview iframe; skipped when match is empty (code-block/table summary segments) */
function speekFollowPreview(entry: SpeekEditorEntry, match: string): boolean {
  const iframe = entry.previewRef && entry.previewRef.current;
  const doc: Document | null = iframe && iframe.contentDocument;
  if (!doc || !doc.body || !match) return false;
  const want = speekNorm(match);
  if (!want) return false;
  const blocks = doc.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,td");
  let hit: Element | null = null;
  for (const el of blocks) {
    const txt = speekNorm(el.textContent);
    if (!txt) continue;
    if (txt.includes(want) || want.includes(txt)) { hit = el; break; }
  }
  if (!hit) return false;
  try { (hit as HTMLElement).scrollIntoView({ block: "center", behavior: "smooth" }); } catch { /* noop */ }
  try {
    if (speekPreviewHl && speekPreviewHl.doc === doc && speekPreviewHl.el !== hit) {
      (speekPreviewHl.el as HTMLElement).style.background = speekPreviewHl.prev; // restore the previous line
    }
    const he = hit as HTMLElement;
    speekPreviewHl = { doc, el: he, prev: he.style.background || "" };
    he.style.background = "color-mix(in srgb, var(--accent,#3b82f6) 20%, transparent)";
  } catch { /* noop */ }
  return true;
}
function ensureSpeekFollowSvc() {
  if (speekFollowSvcInstalled) return;
  speekFollowSvcInstalled = true;
  regSvc("aiti-editor.speekFollow", {
    /** Called per spoken sentence: Monaco reveal / preview scroll + highlight; path not in the
     *  registry (already closed) → false silently. match = the segment's raw text (non-empty for
     *  body/headings/list items; empty for code-block/table summaries — the preview path skips those) */
    followLine(path: string, line: number, match?: string): boolean {
      const entry = speekEditorRefs.get(path);
      if (!entry) return false;
      const mode = entry.viewModeRef ? entry.viewModeRef.current : "edit";
      let ok = false;
      // preview/split: follow in the preview iframe (DOM can only be found with a match)
      if ((mode === "preview" || mode === "split") && match) {
        ok = speekFollowPreview(entry, match) || ok;
      }
      // edit/split: Monaco reveal + line highlight (skipped when the editor is invisible in preview mode)
      if (mode === "edit" || mode === "split") {
        const ed = entry.editorRef && entry.editorRef.current;
        if (ed && typeof line === "number" && line >= 1 && ((ed.getModel()?.getLineCount?.() ?? 0) >= line)) {
          try { ed.revealLinesInCenter(line, line); } catch { /* noop */ }
          try {
            speekFollowDecor = ed.deltaDecorations(speekFollowDecor, [{
              range: { startLineNumber: line, endLineNumber: line, startColumn: 1, endColumn: 1 },
              options: { isWholeLine: true, inlineStyle: "background-color: color-mix(in srgb, var(--accent,#3b82f6) 22%, transparent)" },
            }]);
          } catch { /* deltaDecorations unavailable → scroll only, no highlight */ }
          ok = true;
        }
      }
      return ok;
    },
    /** Clear highlights on speek stop / read-finished return-switch (Monaco decoration + preview background restore) */
    clearFollow() {
      for (const entry of speekEditorRefs.values()) {
        const ed = entry.editorRef && entry.editorRef.current;
        if (ed && speekFollowDecor.length) { try { ed.deltaDecorations(speekFollowDecor, []); } catch { /* noop */ } }
        if (speekPreviewHl) {
          try { (speekPreviewHl.el as HTMLElement).style.background = speekPreviewHl.prev; } catch { /* noop */ }
        }
      }
      speekFollowDecor = [];
      speekPreviewHl = null;
    },
  });
}
function registerSpeekEditor(path: string, refs: SpeekEditorEntry) {
  ensureSpeekFollowSvc();
  speekEditorRefs.set(path, refs);
}
function unregisterSpeekEditor(path: string) {
  speekEditorRefs.delete(path);
  // registry empty (all files closed) → clear leftover highlight references (decorations vanish with editor dispose)
  if (!speekEditorRefs.size) { speekFollowDecor = []; speekPreviewHl = null; }
}

export function EditorApp(props: Record<string, any>) {
  const filePath = props.filePath;
  const cwd = props.cwd;
  const sourceSessionId = props.sourceSessionId;
  // Line target (search hit / chat `:42` link). Host tabs mount a fresh viewer per target and
  // pass the range as props; a dock face is not remounted and listens on the reveal channel.
  const targetLines = useMemo<EditorLineRange | null>(() => {
    const raw = props.initialLines;
    const start = Number(raw?.start);
    if (!Number.isFinite(start) || start < 1) return null;
    const end = Number(raw?.end);
    return { start: Math.floor(start), end: Number.isFinite(end) && end >= start ? Math.floor(end) : Math.floor(start) };
  }, [props.initialLines?.start, props.initialLines?.end]);
  const fileKey = useMemo(() => String(filePath || "").trim().replace(/[\\/]+$/, ""), [filePath]);
  // dock face 态（file-dock.tsx 三面渲染；方案 docs/file-dock-face-plan.md）：
  // onFaceClose = FileToolbar「关闭」自我重路由 + 容量逐出跳过 + 钉住项隐藏的开关。
  const faceMode = typeof props.onFaceClose === "function";

  const containerRef = useRef<any>(null);
  const plainScrollTopRef = useRef(0); // read-only first paint scroll, handed over to Monaco
  const previewRef = useRef<any>(null);
  const previewWrapRef = useRef<any>(null);
  const lastSelSrcRef = useRef<string>("monaco"); // @ 提及：选区来源（monaco / preview）
  const lastSelLocRef = useRef<any>(null);   // 预览选区来源行区间 {start,end}（mouseup 时捕获，避免点击 @ 时丢失）
  const lastSelTextRef = useRef("");         // 预览选区文本（mouseup 时捕获，同上）
  const [status, setStatus] = useState<{ phase: string; error: any }>({ phase: "loading", error: null });

  // ── 多编辑器仲裁（M0）：命中队列 + 当前生效 provider；带 render 的第三方 → 接管渲染。
  //    重渲染触发源：provider/偏好/能力变化（onActiveProviderChange，含跨 tab 广播）
  //    + 晚到注册（aiti-editor:registry-ready 事件）。零轮询。 ──
  const [arbTick, setArbTick] = useState(0);
  useEffect(() => {
    const we = (window as any).__aitiEditor;
    if (!we?.onActiveProviderChange) return;
    const un = we.onActiveProviderChange(() => setArbTick((t: number) => t + 1));
    const onReady = () => setArbTick((t: number) => t + 1);
    window.addEventListener("aiti-editor:registry-ready", onReady);
    return () => { un(); window.removeEventListener("aiti-editor:registry-ready", onReady); };
  }, []);
  const arbChain: any[] = useMemo(() => {
    void arbTick; // 订阅翻转 tick 驱动重算
    const we = (window as any).__aitiEditor;
    return (we?._resolveProviders?.(filePath) || []) as any[];
  }, [filePath, arbTick]);
  const activeProvider = useMemo(() => {
    const we = (window as any).__aitiEditor;
    return (we?.getActiveProvider?.(filePath) || arbChain[0] || null) as any;
  }, [filePath, arbChain]);
  // 第三方渲染 provider（内建 provider 无 render → 走原有分支零回归）
  const thirdParty = activeProvider && typeof (activeProvider as any).render === "function" ? activeProvider : null;
  // 「关于编辑器」数据源：当前生效 provider 的 about 元数据
  const aboutProp = useMemo(() => {
    const p: any = activeProvider;
    if (!p) return undefined;
    return { name: p.displayName || p.id, id: p.id, source: p.sourceExt, ...(p.about || {}) };
  }, [activeProvider]);
  const thirdPartyRef = useRef<any>(null);
  thirdPartyRef.current = thirdParty; // 渲染期同步（loadContent 等闭包内读取，避免依赖锿变）

  const [monacoErr, setMonacoErr] = useState<string | null>(null); // Monaco 加载失败（可重试）
  const [monacoRetry, setMonacoRetry] = useState(0); // 点重试 +1 → 重新触发 mount effect
  const [monacoReady, setMonacoReady] = useState(false); // editor instance mounted into the container (spinner covers the blank window)
  const [meta, setMeta] = useState<any>(null);
  // ── size policy (docs: aiti-editor-large-file-plan.md) ──
  // openMode is decided from /stat BEFORE any content is requested; large files never enter
  // Monaco / edit cache / preview. viewerOpen = user explicitly asked for "show part".
  const [openMode, setOpenMode] = useState<OpenMode>("edit");
  const [viewerOpen, setViewerOpen] = useState(false);
  const [statInfo, setStatInfo] = useState<{ size: number; mtimeMs: number } | null>(null);
  const [limits, setLimits] = useState<EditorLimits>(DEFAULT_LIMITS);
  const limitB = useMemo(() => limitBytes(limits), [limits]);
  const [lineCount, setLineCount] = useState<number | null>(null);
  const [openingEditor, setOpeningEditor] = useState(false);
  // The buffer/cache merge has settled → Monaco may mount. The editor MUST NOT be created
  // before the server-cache merge: onDidChangeModelContent would write the disk version
  // back over the recovered edits. The read-only first paint does not wait for it.
  const [bufferSettled, setBufferSettled] = useState(false);
  const [infoTick, setInfoTick] = useState(0);
  useEffect(() => { setViewerOpen(false); setLineCount(null); setOpenMode("edit"); setBufferSettled(false); }, [filePath]);
  const [openEncoding, setOpenEncoding] = useState("auto"); // 以指定编码重新打开
  const [showEnc, setShowEnc] = useState(false); // 编码菜单
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<any>(null);
  // 瞬时反馈（@ 提及等）走 toast：自动消失、不占标题栏
  const [toast, setToast] = useState<any>(null);
  const toastTimerRef = useRef<any>(null);
  const showToast = useCallback((kind: string, text: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ kind, text });
    toastTimerRef.current = setTimeout(() => { toastTimerRef.current = null; setToast(null); }, 2400);
  }, []);
  useEffect(() => () => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current); }, []);

  // ── Word import (.docx → Markdown): hidden file input + preview dialog state ──
  const importInputRef = useRef<any>(null);
  const [importWord, setImportWord] = useState<ImportWordState | null>(null);
  const [importBusy, setImportBusy] = useState(false);

  // 🔊 speek follow registration: this instance's three refs enter the registry (keyed by filePath) —
  // when aiti-ai-speek reads this file, follow by view (Monaco/preview)
  useEffect(() => {
    registerSpeekEditor(filePath, { editorRef, previewRef, viewModeRef });
    return () => unregisterSpeekEditor(filePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath]);

  // 🔊 "read" button callback: the text view always renders; service absent → toast + extman locate
  // guidance (docs/aiti-ai-speek-file-read-plan.md §3.4)
  const doSpeakFile = useCallback(() => {
    const svc = extSvc("aiti-ai-speek.readText") as { speak?: (p: unknown) => Promise<{ ok?: boolean; chunks?: number; error?: string }> } | undefined;
    if (!svc?.speak) {
      showToast("warn", t("aiti-ai-speek 未安装或未启用——已打开扩展管理，请启用后重试"));
      try { (extSvc("aiti-extman.open") as ((id?: string) => void) | undefined)?.("aiti-ai-speek"); } catch { /* extman absent too: toast only */ }
      return;
    }
    const text = editorRef.current ? editorRef.current.getValue() : ((meta?.content as string) || "");
    if (!text || !text.trim()) { showToast("warn", t("文件内容为空，无可朗读内容")); return; }
    const name = filePath.split(/[\\/]/).pop() || filePath;
    Promise.resolve(svc.speak({ path: filePath, name, text }))
      .then((r) => {
        if (r && r.ok) showToast("ok", t("开始朗读：{name}（{chunks} 块 · 播放条可控）", { name, chunks: r.chunks }));
        else showToast("err", t("朗读失败：{msg}", { msg: (r && r.error) || t("未知原因") }));
      })
      .catch((e) => showToast("err", t("朗读失败：{msg}", { msg: String(e) })));
  }, [filePath, meta]);
  // 编辑内容变化 → 防抖重算 git 变更行标注/大纲（大文件跳过实时重算，仅关键节点重算）
  // （声明在组件前部：Monaco mount effect 的 deps 引用它，必须早于该 effect 声明）
  const [chgTick, setChgTick] = useState(0);
  const chgTimerRef = useRef<any>(null);
  const bumpChg = useCallback(() => {
    if (chgTimerRef.current) clearTimeout(chgTimerRef.current);
    chgTimerRef.current = setTimeout(() => { chgTimerRef.current = null; setChgTick((t) => t + 1); }, 400);
  }, []);
  useEffect(() => () => { if (chgTimerRef.current) clearTimeout(chgTimerRef.current); }, []);
  // 视图模式：有预览面的文件（markdown/html）默认「预览」，其余默认「编辑」（判据见 ./preview.ts）
  //   （用户切换后在本 tab 内保持，换文件再按新文件默认重置）
  const [viewMode, setViewMode] = useState<string>(() => defaultViewModeOf(filePath, detectLanguage(filePath)));
  const viewModeRef = useRef(viewMode);
  useEffect(() => { viewModeRef.current = viewMode; }, [viewMode]);
  // 同 tab 内切换文件（‹ › 导航 / 重开另一文件）→ 按新文件类型重置默认模式（首挂载值相同，setState bail-out 无额外渲染）
  useEffect(() => { setViewMode(defaultViewModeOf(filePath, detectLanguage(filePath))); }, [filePath]);
  // A line target is a source position: markdown/html default to preview, where the line
  // cannot be seen, so those switch to edit (declared after the per-file reset above).
  useEffect(() => {
    if (!targetLines) return;
    setViewMode((mode) => (mode === "preview" || mode === "split" ? "edit" : mode));
  }, [targetLines]);
  const [previewTick, setPreviewTick] = useState(0);
  const previewTickRef = useRef(0);
  // Coalesced preview refresh (plan §3.5): quiet-period debounce + max wait. A plain debounce
  // starves on a continuous agent stream; a dropping throttle can lose the final write.
  const previewBytesRef = useRef(0);
  const previewCoalescerRef = useRef<Coalescer | null>(null);
  if (!previewCoalescerRef.current) {
    previewCoalescerRef.current = createCoalescer({
      quietMs: () => previewBudget(previewBytesRef.current).quietMs,
      maxMs: () => previewBudget(previewBytesRef.current).maxMs,
      run: () => { previewTickRef.current += 1; setPreviewTick(previewTickRef.current); },
    });
  }
  const bumpPreview = useCallback(() => { previewCoalescerRef.current?.schedule(); }, []);
  // Markdown preview shell state: a signature change (theme/renderers) forces a full rebuild;
  // otherwise content updates go through __aitiMd.apply (same document, plan §3.2).
  const mdShellRef = useRef<{ sig: string; ready: boolean; token: number }>({ sig: "", ready: false, token: 0 });
  const mdBuildRef = useRef<{ sig: string; text: string } | null>(null);
  // Anchor element of the open msg-smart card: incremental updates keep it alive unless the
  // block it points at is the one that got replaced (plan §3.2).
  const mdPopoverAnchorRef = useRef<{ srcStart: number; srcEnd: number; doc: any } | null>(null);
  const mdForceRef = useRef(false);
  const mdPendingRestoreRef = useRef<any>(null);
  // Large documents render slower → the coalescer stretches its windows (plan §3.5).
  useEffect(() => { previewBytesRef.current = (meta && meta.size) || 0; }, [meta, filePath]);
  // A pending refresh must never leak across files (or outlive the component).
  useEffect(() => () => {
    previewCoalescerRef.current?.cancel();
    diskReloadCoalescerRef.current?.cancel();
  }, [filePath]);
  // A new file always starts from a fresh preview document (no inherited force/scroll snapshot).
  useEffect(() => {
    mdForceRef.current = false;
    mdPendingRestoreRef.current = null;
    mdBuildRef.current = null;
    mdPopoverAnchorRef.current = null;
    mdShellRef.current = { sig: "", ready: false, token: mdShellRef.current.token };
  }, [filePath]);
  const editorRef = useRef<any>(null);
  const baseMtimeRef = useRef<any>(null);
  const initialContentRef = useRef<any>(null);   // 打开时内容，dirty 判定基准

  const language = meta ? meta.language : detectLanguage(filePath);
  const fileType = (window as any).__aitiEditor._detectFileType(filePath);
  const isBinaryView = fileType !== "text";

  // ── Preview resource namespace: project root, document dir, ticketed base ──
  // `/x` means the document directory (user-picked semantics); `..` may walk up to the
  // project root but never past it. The ticket carries the root so the server can enforce it.
  const previewNsRoot = namespaceRootOf(filePath, cwd || "");
  const previewDocDir = docDirRel(filePath, previewNsRoot);
  // Filesystem root for dock rerouting: the namespace root, or the document directory when the
  // ticket has no root (preview namespace then equals the entry file directory).
  const previewFsRoot = previewNsRoot || (filePath.slice(0, Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"))) || "");

  // Ticket renewal on return to the tab (event-driven, no polling): the client cache expires
  // 5min before the server TTL, so a long-idle preview gets a fresh ticket on focus.
  useEffect(() => {
    const refresh = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      ensureEditorTicket(filePath, previewNsRoot || undefined)
        .then((tk) => setPathTicket((old) => (old === tk ? old : tk)))
        .catch(() => { /* offline: the next open/refresh path retries */ });
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [filePath, previewNsRoot]);

  // ── Media real-time listening: /watch SSE events; a disk change swaps the cache-bust fingerprint ──
  //   场景：agent 流式写媒体文件时，预览自动跟随增长（对齐核心 VideoViewer 的 watch 能力）
  const [mediaBust, setMediaBust] = useState(0);
  const [mediaDuration, setMediaDuration] = useState<number | null>(null);
  const isMediaFile = fileType === "video" || fileType === "audio";
  // 路径票据：媒体/下载等同步拼 URL 的场景先换票（路径不进 URL，安全基线）
  const [pathTicket, setPathTicket] = useState<string | null>(null);
  const previewNsBase = absPreviewBase(previewBasePath(editorBase(), pathTicket || ""),
    typeof location !== "undefined" ? location.href : "");
  const [watchLive, setWatchLive] = useState(false); // ed-watch 帧订阅中（实时同步徽标）
  // Media load auto-recovery: pool starvation / empty transient response / expired ticket
  // (1h idle or extension reload) → re-issue the ticket and retry (cap 3). The counter is
  // reset ONLY by a successful load, never by a fresh ticket: a persistently failing URL
  // would otherwise retry forever (error → new ticket → new URL → error → the preview
  // reloads in a tight loop and hammers the ticket endpoint).
  const mediaErrRef = useRef(0);
  const mediaElRef = useRef<any>(null);
  const recoverMedia = () => {
    if (mediaErrRef.current >= 3) return false;
    mediaErrRef.current += 1;
    setPathTicket(null);
    ensureEditorTicket(filePath, namespaceRootOf(filePath, cwd || "") || undefined, true).then((t) => { setPathTicket(t); }).catch(() => { /* noop */ });
    return true; // 已接手自愈，调用方不进失败态
  };
  useEffect(() => {
    setPathTicket(null);
    let alive = true;
    ensureEditorTicket(filePath, namespaceRootOf(filePath, cwd || "") || undefined).then((t) => { if (alive) setPathTicket(t); }).catch(() => { /* issuance failed: each endpoint reports its own error */ });
    return () => { alive = false; };
  }, [filePath, cwd]);
  // watch 走 pi-web 页面事件流（globalThis.__piPageEvents 广播的 ed-watch 帧，帧带
  // 随机 watchId，浏览器按 id 过滤；路径/句柄不进 URL）。全类型文件打开期间常开
  // （总线共享连接，零新增 socket；服务端 30min 无事件自动停兜底）。
  // 页面事件流客户端缺席（core 过旧）→ 静态预览降级 + ⋯菜单「重新加载」手动兜底。
  // 帧分派决策（回环抑制/节流/视图路由）见 ./disk-refresh（方案 §3.1）。
  const diskSigRef = useRef<DiskSig | null>(null);      // 最近已知磁盘签名（自己保存的回声抑制）
  const archiveTickRef = useRef(0);                      // 压缩包列表刷新 tick（帧到 → 重拉列表）
  const [archiveTick, setArchiveTick] = useState(0);
  // Coalesced disk auto-reload (plan §3.5): replaces the dropping throttle, so the last frame
  // of a burst is never lost. diskSigRef is only committed after a successful read.
  const pendingDiskSigRef = useRef<DiskSig | null>(null);
  const diskReloadCoalescerRef = useRef<Coalescer | null>(null);
  const reloadFromDiskRef = useRef<(sig?: DiskSig | null, opts?: { force?: boolean }) => void>(() => {});
  if (!diskReloadCoalescerRef.current) {
    diskReloadCoalescerRef.current = createCoalescer({
      quietMs: DISK_RELOAD_QUIET_MS,
      maxMs: DISK_RELOAD_MAX_MS,
      run: () => { reloadFromDiskRef.current(pendingDiskSigRef.current); },
    });
  }
  useEffect(() => {
    setMediaBust(0);
    setMediaDuration(null);
    mediaErrRef.current = 0; // new file → fresh recovery budget (count is per-file consecutive failures)
    diskSigRef.current = null;
    if (props.watchEnabled === false) return;
    let dead = false;
    let unsub: (() => void) | null = null;
    let watchId: string | null = null;
    const stop = () => { if (watchId) { void fetch(editorBase() + "/watch-stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ watchId }) }).catch(() => {}); watchId = null; } };
    const open = async () => {
      try {
        // 事件总线 topics 唯一（2026-09-09 拍板）：白名单 ed-watch；禁止任何兑底（全帧/core route 均已删）。
        // topics 服务缺席（event-bus 未启用）→ watch 不可用，静态预览（现有降级语义不变）。
        const client = (() => {
          const topicsSvc = extSvc<((h: (f: any) => void, types: string[]) => { off: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
          return topicsSvc ? { subscribePageFrames: (h: (f: any) => void) => topicsSvc(h, ["ed-watch"]).off } : null;
        })();
        if (!client?.subscribePageFrames) return; // 无总线 → 静态预览降级
        const res = await fetch(editorBase() + "/ticket", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ filePath, wantWatch: true }),
        }).then((r) => r.json());
        if (dead) return;
        watchId = res.watchId || null;
        if (!watchId) return;
        unsub = client.subscribePageFrames((frame: any) => {
          if (dead || frame.type !== "ed-watch" || frame.id !== watchId) return;
          try { diskFrameRef.current(frame); } catch { /* 帧处理异常不扩散 */ }
        });
        setWatchLive(true);
      } catch { /* 静默降级为静态预览 */ }
    };
    open();
    return () => { dead = true; setWatchLive(false); stop(); try { unsub?.(); } catch { /* noop */ } };
  }, [filePath, props.watchEnabled]);

  // ── Silent buffer update (plan §3.3; mirrors VSCode textFileEditorModel#reloadFromDisk) ──
  // Replace only the changed range: Monaco shifts the cursor by the edit delta (it stays on the
  // same text, never snaps back to 1:1), the edit is one undo group, and the caller restores the
  // scroll offset. A whole-document setValue would reset cursor, scroll and the undo stack.
  const applyTextSilently = useCallback((ed: any, next: string) => {
    try {
      const model = ed && typeof ed.getModel === "function" ? ed.getModel() : null;
      if (!model || typeof model.pushEditOperations !== "function") { if (ed) ed.setValue(next); return; }
      const edit = diffRange(model.getValue(), next);
      if (!edit) return; // identical → no undo entry, no re-render
      const start = model.getPositionAt(edit.start);
      const end = model.getPositionAt(edit.end);
      const scrollTop = typeof ed.getScrollTop === "function" ? ed.getScrollTop() : 0;
      const scrollLeft = typeof ed.getScrollLeft === "function" ? ed.getScrollLeft() : 0;
      model.pushEditOperations([], [{
        range: {
          startLineNumber: start.lineNumber, startColumn: start.column,
          endLineNumber: end.lineNumber, endColumn: end.column,
        },
        text: edit.text,
      }], () => null);
      if (typeof ed.setScrollTop === "function") ed.setScrollTop(scrollTop);
      if (typeof ed.setScrollLeft === "function") ed.setScrollLeft(scrollLeft);
    } catch {
      try { ed.setValue(next); } catch { /* noop */ }
    }
  }, []);

  // Reading-position snapshot (used by the manual full reload): editor cursor/scroll + the
  // preview iframe's source-line anchor.
  const captureViewSnapshot = useCallback(() => {
    const ed = editorRef.current;
    const pos = ed && typeof ed.getPosition === "function" ? ed.getPosition() : null;
    let preview: any = null;
    try {
      const d: any = previewRef.current && previewRef.current.contentDocument;
      if (d && d.__aitiMd && typeof d.__aitiMd.snapshot === "function") preview = d.__aitiMd.snapshot();
    } catch { /* same-origin srcdoc: only present while the preview is mounted */ }
    return {
      lineNumber: pos ? pos.lineNumber : 1,
      column: pos ? pos.column : 1,
      scrollTop: ed && typeof ed.getScrollTop === "function" ? ed.getScrollTop() : 0,
      scrollLeft: ed && typeof ed.getScrollLeft === "function" ? ed.getScrollLeft() : 0,
      preview,
    };
  }, []);

  const restoreEditorView = useCallback((ed: any, snap: any) => {
    const model = ed && typeof ed.getModel === "function" ? ed.getModel() : null;
    if (!model || !snap) return;
    try {
      const line = Math.min(Math.max(1, snap.lineNumber || 1), model.getLineCount());
      const column = Math.min(Math.max(1, snap.column || 1), model.getLineMaxColumn(line));
      ed.setPosition({ lineNumber: line, column });
      if (typeof ed.setScrollTop === "function") ed.setScrollTop(snap.scrollTop || 0);
      if (typeof ed.setScrollLeft === "function") ed.setScrollLeft(snap.scrollLeft || 0);
    } catch { /* noop */ }
  }, []);

  // Re-read the text from disk (shared by the clean auto-refresh and the menu "Reload").
  // force=true (manual full reload): whole-document setValue wipes the patch/undo state, then the
  // cursor and reading position are restored. force=false (auto): minimal edit, no cursor jump.
  // Both paths sync diskSigRef with what was actually read.
  const reloadFromDisk = useCallback((sig?: DiskSig | null, opts: { force?: boolean } = {}) => {
    // Info card / chunked viewer: never pull the whole file back; just refresh metadata
    // (and let the line-count effect re-run).
    if (isDeferredMode(openMode)) {
      setViewerOpen(false);
      api("/stat?filePath=" + encodeURIComponent(filePath)).then((r) => r.json())
        .then((m) => {
          if (m && m.ok) {
            setStatInfo({ size: m.size, mtimeMs: m.mtimeMs });
            setMeta((prev: any) => (prev ? { ...prev, size: m.size, mtimeMs: m.mtimeMs } : prev));
            baseMtimeRef.current = m.mtimeMs;
            diskSigRef.current = { mtimeMs: m.mtimeMs, size: m.size };
          }
        })
        .catch(() => {})
        .finally(() => setInfoTick((n) => n + 1));
      return;
    }
    const encU = meta && meta.encoding ? "&encoding=" + encodeURIComponent(meta.encoding) : "";
    const statP = api("/stat?filePath=" + encodeURIComponent(filePath)).then((r) => r.json()).catch(() => null);
    const rawP = api("/raw?filePath=" + encodeURIComponent(filePath) + encU).then((r) => r.json());
    Promise.all([statP, rawP]).then(([m, d]) => {
      if (d.error) { setNotice({ kind: "warn", text: t("刷新失败：{msg}", { msg: d.error }) }); return; }
      const content = d.content || "";
      const mtimeMs = (m && m.ok && typeof m.mtimeMs === "number") ? m.mtimeMs : (sig ? sig.mtimeMs : Date.now());
      const size = (m && m.ok && typeof m.size === "number") ? m.size : (sig ? sig.size : content.length);
      const ed = editorRef.current;
      const snap = opts.force ? captureViewSnapshot() : null;
      if (opts.force) {
        // Escape hatch: wipe incremental state entirely, then put the reader back where they were.
        if (ed) ed.setValue(content);
        restoreEditorView(ed, snap);
        mdPendingRestoreRef.current = snap ? snap.preview : null;
        mdShellRef.current = { ...mdShellRef.current, ready: false };
        mdForceRef.current = true;
        previewTickRef.current += 1;
        setPreviewTick(previewTickRef.current);
      } else if (ed) {
        applyTextSilently(ed, content);
      }
      initialContentRef.current = content;
      setMeta((prev: any) => (prev ? { ...prev, content, size } : prev));
      const cache = (window as any).__aitiEditor._cacheGet(filePath);
      if (cache) { cache.content = content; cache.original = content; cache.baseMtimeMs = mtimeMs; cache.size = size; }
      baseMtimeRef.current = mtimeMs;
      diskSigRef.current = { mtimeMs, size };
      setDirty(false);
      (window as any).__aitiEditor._setDirty(filePath, false);
      setExtChange(null);
    }).catch(() => { /* 下一次帧/渲染期磁盘检查兜底 */ });
  }, [filePath, meta, bumpPreview, openMode, applyTextSilently, captureViewSnapshot, restoreEditorView]);

  reloadFromDiskRef.current = reloadFromDisk;

  // ⋯菜单「重新加载」：clean 直接重读磁盘；dirty 不丢编辑 → 拉真实磁盘签名后弹
  // 「磁盘已修改」条（三路合并/加载磁盘版/保留当前）；二进制 → bust 强制重载。
  const doReload = useCallback(() => {
    if (fileType !== "text") { mediaErrRef.current = 0; setMediaBust((v: number) => v + 1); if (fileType === "archive") { archiveTickRef.current += 1; setArchiveTick(archiveTickRef.current); } return; }
    if (dirty) {
      api("/stat?filePath=" + encodeURIComponent(filePath)).then((r) => r.json())
        .then((m) => setExtChange({ diskMtimeMs: (m && m.ok && typeof m.mtimeMs === "number") ? m.mtimeMs : Date.now(), diskSize: (m && m.ok && typeof m.size === "number") ? m.size : 0 }))
        .catch(() => setExtChange({ diskMtimeMs: Date.now(), diskSize: 0 }));
      return;
    }
    reloadFromDisk(null, { force: true });
  }, [filePath, fileType, dirty, reloadFromDisk]);

  // 帧分派（每渲染重挂 ref——闭包始终拿最新 dirty/meta/fileType；订阅本身不随渲染重启）
  const diskFrameRef = useRef<(frame: any) => void>(() => {});
  useEffect(() => {
    diskFrameRef.current = (frame: any) => {
      if (frame.gone) { setNotice({ kind: "warn", text: t("磁盘上的文件已不存在（可能被移动或删除）") }); return; }
      const sig = sigOfFrame(frame);
      if (!sig) return;
      if (sameDiskSig(sig, diskSigRef.current)) return; // 自己保存的回声 / 已知状态，忽略
      if (fileType !== "text") {
        diskSigRef.current = sig;
        setMediaBust((v: number) => v + 1); // 图片/PDF/媒体：bust 换缓存指纹重载
        if (fileType === "archive") { archiveTickRef.current += 1; setArchiveTick(archiveTickRef.current); } // 压缩包列表重拉
        return;
      }
      if (!shouldAutoReload("text", dirty)) {
        // Dirty: show the "disk modified" bar once per signature (frames can be dense).
        setExtChange((prev: any) => (prev && prev.diskMtimeMs === sig.mtimeMs && prev.diskSize === sig.size
          ? prev : { diskMtimeMs: sig.mtimeMs, diskSize: sig.size }));
        return;
      }
      // NOT committed to diskSigRef here: a coalesced-away frame must not look "known" —
      // the reload below records the signature it actually read from disk.
      pendingDiskSigRef.current = sig;
      diskReloadCoalescerRef.current?.schedule();
    };
  }); // 无依赖数组：每渲染更新
  const isMarkdown = language === "markdown";
  // 预览面能力判定（方案 §3.1）：`isMarkdown` 此后只管 markdown 专属功能（md-smart 弹层、TOC
  // 滚动同步、表格格式化、导出 HTML/PDF），预览壳/分栏/模式切换器一律看 canPreview
  const previewKind = previewKindOf(filePath, language);
  // Preview renders the whole document (marked + iframe DOM): only for small, editable files.
  const canPreview = previewKind !== null && openMode === "edit" && (!meta || (meta.size || 0) <= limitB.previewBytes);
  // 压缩文件状态（顶层声明，遵守 Hooks 规则）
  const [archiveFiles, setArchiveFiles] = useState<any>(null);
  const [archiveErr, setArchiveErr] = useState<string | null>(null);
  useEffect(() => {
    if (fileType !== "archive") return;
    api("/archive?filePath=" + encodeURIComponent(filePath))
      .then((r) => r.json())
      .then((d) => { if (d.ok) setArchiveFiles(d.files); else setArchiveErr(d.error || t("解析失败")); })
      .catch((e) => setArchiveErr(String(e)));
  }, [filePath, fileType, archiveTick]); // archiveTick：ed-watch 帧到 → 重拉列表（磁盘上包被换了）

  // ── 同目录文件遍历（‹ ›）：服务端深度遍历（DFS、按名排序），仅文件不含文件夹 ──
  // 遍历根：优先项目根 cwd（子树走到头自然接上父级的下一个子树，不会卡在叶节点）；
  // 文件不在清单（如位于 node_modules 等被排除目录）时按路径序找插入点，prev/next 仍可用
  const siblingsRootOf = useCallback((fp: string) => {
    try {
      if (typeof cwd === "string" && cwd) {
        const root = cwd.replace(/[\\/]+$/, "");
        if (root && pathIsWithin(root, fp)) return root;
      }
    } catch {}
    return fp.slice(0, fp.lastIndexOf("/")) || "/";
  }, [cwd]);
  const [siblings, setSiblings] = useState<string[] | null>(null);
  const siblingsCacheRef = useRef<Map<string, string[]>>(new Map()); // 按遍历根缓存清单，切 tab 不重复拉
  useEffect(() => {
    // Images navigate within their own directory: the project-wide DFS truncates at
    // MAX_SIBLINGS, so a deep file is missing from the list (arrows hidden / no-op).
    // maxDepth=0 lists only this directory, which always contains the current file.
    const flat = fileType === "image";
    const root = flat ? dirOfPath(filePath) : siblingsRootOf(filePath);
    const cacheKey = root + (flat ? "#flat" : "");
    const hit = siblingsCacheRef.current.get(cacheKey);
    setSiblings(hit ?? null);
    let cancelled = false;
    api("/siblings?filePath=" + encodeURIComponent(filePath), {
      method: "POST",
      body: JSON.stringify(flat ? { root, maxDepth: 0 } : { root }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (!cancelled && d && d.ok && Array.isArray(d.files)) {
          siblingsCacheRef.current.set(cacheKey, d.files);
          setSiblings(d.files);
        }
      }).catch(() => {});
    return () => { cancelled = true; };
  }, [filePath, fileType, siblingsRootOf]);
  const pathKeyOf = pathKey(filePath);
  const sibIndex = siblings ? siblings.findIndex((p) => pathKey(p) === pathKeyOf) : -1;
  // 不在清单内 → 路径序插入点（next=插入位首个、prev=插入位前一个）
  let navIndex = sibIndex;
  if (navIndex < 0 && siblings && siblings.length > 0) {
    let lo = 0, hi = siblings.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pathKey(siblings[mid]) < pathKeyOf) lo = mid + 1; else hi = mid; }
    navIndex = lo;
  }
  // 容量控制：文件 tab 数（含即将新开的 extra 个）超 MAX 时，逐出最老 且 未钉住 且 未修改 的文件
  // （定义在 stepSibling/stepImage 之前，二者依赖它做逐出）
  const MAX_FILE_TABS = 5;
  const applyTabCap = useCallback((extra = 1) => {
    if (faceMode) return; // dock face 不占宿主 tab 容量，也不得为 face 逐出宿主 tab
    const ctx = getCtx();
    if (!ctx || typeof ctx.getFileTabs !== "function" || typeof ctx.closeFileTabs !== "function") return;
    const tabs = ctx.getFileTabs() || [];
    const fileTabs = tabs.filter((t: any) => t.kind !== "folder");
    if (fileTabs.length + extra <= MAX_FILE_TABS) return;
    const we = window as any;
    const toClose: string[] = [];
    for (const t of tabs) {
      if (t.kind === "folder") continue;
      if (we.__aitiEditor?.isTabPinned?.(t.filePath)) continue;
      if (we.__aitiEditor?.isFileDirty?.(t.filePath)) continue;
      toClose.push(t.id);
      if (fileTabs.length - toClose.length + extra <= MAX_FILE_TABS) break;
    }
    if (toClose.length) ctx.closeFileTabs(toClose);
  }, []);
  const stepSibling = useCallback((delta: number) => {
    if (!siblings || siblings.length === 0 || navIndex < 0) return;
    const n = siblings.length;
    // Found → neighbour of the current entry; not found → step off the insertion point
    // (next = first entry after it, prev = last entry before it), never skip one.
    const pos = stepIndex(n, sibIndex, navIndex, delta);
    if (pos < 0) return;
    const nextPath = siblings[pos];
    const ctx = getCtx();
    const tabs = (ctx && typeof ctx.getFileTabs === "function") ? (ctx.getFileTabs() || []) : [];
    const wasOpen = tabs.some((t: any) => t.filePath === nextPath); // 重访已开文件不触发逐出
    try { ctx?.openFile?.(nextPath, undefined, { select: true }); } catch {}
    if (!wasOpen) applyTabCap(); // 新开文件后做容量控制（FIFO 逐出未修改/未钉住）
  }, [siblings, sibIndex, navIndex, applyTabCap]);
  // 图片预览前后翻：仅在图片文件间导航（过滤 siblings 里的非图片）
  const IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico|tiff?)$/i;
  const imgSiblings = siblings ? siblings.filter((p) => IMG_RE.test(p)) : null;
  const imgFound = imgSiblings ? imgSiblings.findIndex((p) => pathKey(p) === pathKeyOf) : -1;
  // Not in the list (walk truncated at MAX_SIBLINGS, or a path-form drift) → step from the
  // path-order insertion point instead of no-op'ing: the arrows are rendered whenever the
  // list has more than one image, so they must always have somewhere to go.
  let imgIndex = imgFound;
  if (imgIndex < 0 && imgSiblings && imgSiblings.length > 0) {
    let lo = 0, hi = imgSiblings.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pathKey(imgSiblings[mid]) < pathKeyOf) lo = mid + 1; else hi = mid; }
    imgIndex = lo;
  }
  const stepImage = useCallback((delta: number) => {
    if (!imgSiblings || imgSiblings.length <= 1 || imgIndex < 0) return;
    const n = imgSiblings.length;
    const pos = stepIndex(n, imgFound, imgIndex, delta);
    if (pos < 0) return;
    const nextPath = imgSiblings[pos];
    const ctx = getCtx();
    const tabs = (ctx && typeof ctx.getFileTabs === "function") ? (ctx.getFileTabs() || []) : [];
    const wasOpen = tabs.some((t: any) => t.filePath === nextPath);
    try { ctx?.openFile?.(nextPath, undefined, { select: true }); } catch {}
    if (!wasOpen) applyTabCap();
  }, [imgSiblings, imgIndex, imgFound, applyTabCap]);

  const loadContent = useCallback(() => {
    // 第三方渲染 provider 接管：内容读取/缓存链由 provider 自理（EditorHost.readFile），
    // 不走文本 /raw + 编辑缓存链（docx/xlsx 等二进制进文本链只会产生乱码/报错）
    if (thirdPartyRef.current) { setStatus({ phase: "ready", error: null }); setBufferSettled(true); return; }
    setStatus({ phase: "loading", error: null });
    setBufferSettled(false); // a (re)load starts: no editor mount until the buffer settles
    // 二进制可渲染（图片/视频/音频/PDF）：不按文本解码，交给原生 viewer 展示
    const _binType = (window as any).__aitiEditor._detectFileType(filePath);
    if (_binType !== "text") {
      setMeta({ language: _binType, size: 0 });
      api("/stat?filePath=" + encodeURIComponent(filePath))
        .then((r) => r.json())
        .then((m) => { if (m && m.ok) setMeta((prev: any) => ({ ...(prev || {}), size: m.size, mtimeMs: m.mtimeMs })); })
        .catch(() => {});
      setStatus({ phase: "ready", error: null });
      setBufferSettled(true); // viewer only, no Monaco mount
      return;
    }
    // ── full load (edit mode): existing cache-aware path ──
    const loadFull = () => {
      setOpenMode("edit");
      setViewerOpen(false);
      const cache = (window as any).__aitiEditor._cacheGet(filePath) || null;
    // 有缓存（内存或服务端）：直接用缓存继续编辑；否则从磁盘读
    if (cache) {
      // 异步从服务端拉取（如果服务端有更新版本，覆盖内存缓存）
      (window as any).__aitiEditor._cacheFetchFromServer(filePath).then((srv: any) => {
        if (srv && srv.baseMtimeMs > cache.baseMtimeMs) {
          const ed = editorRef.current;
          if (ed) { ed.setValue(srv.content); }
          const ec = (window as any).__aitiEditor._cacheGet(filePath);
          if (ec) { ec.content = srv.content; ec.original = srv.original; ec.baseMtimeMs = srv.baseMtimeMs; }
          initialContentRef.current = srv.original;
          setDirty(srv.content !== srv.original);
          (window as any).__aitiEditor._setDirty(filePath, srv.content !== srv.original);
        }
      }).catch(() => {});

      setMeta({ language: cache.language || language, size: cache.size || 0, content: cache.content, encoding: cache.encoding || "utf-8", hasBOM: cache.hasBOM === true });
      initialContentRef.current = cache.original; // dirty 基线 = 离开前保存点
      setStatus({ phase: "ready", error: null });
      setBufferSettled(true); // in-memory cache is complete — safe to mount Monaco
      setDirty(cache.content !== cache.original);
      (window as any).__aitiEditor._setDirty(filePath, cache.content !== cache.original);
      // 磁盘变更检测：mtime 变了 → 静默三路合并（original vs local vs disk）。 // cjk-ok
      // 签名只在真正读过磁盘后才提交：刷新失败时保留旧签名，后续同签名的 watch 帧 // cjk-ok
      // 仍会触发重试，而不是被当成“已知状态”丢弃（旧实现在读成功前就写 diskSigRef， // cjk-ok
      // 一次 403 就会让视图永久停在旧缓存）。 // cjk-ok
      api("/stat?filePath=" + encodeURIComponent(filePath), { method: "GET" })
        .then((r) => r.json())
        .then((m) => {
          if (!m || !m.ok || typeof m.mtimeMs !== "number") return;
          const sig = { mtimeMs: m.mtimeMs, size: m.size || 0 };
          const commitDiskSig = () => {
            baseMtimeRef.current = sig.mtimeMs;
            diskSigRef.current = sig;
          };
          if (Math.abs(m.mtimeMs - cache.baseMtimeMs) <= 1) {
            commitDiskSig(); // 缓存基线就是当前磁盘版本，无需重读 // cjk-ok
            return;
          }
          const encU = meta && meta.encoding ? "&encoding=" + encodeURIComponent(meta.encoding) : "";
          api("/raw?filePath=" + encodeURIComponent(filePath) + encU).then((r) => r.json()).then(async (d) => {
            if (d.error) { setExtChange({ diskMtimeMs: m.mtimeMs, diskSize: m.size }); return; }
            const original = cache.original || "";
            const local = editorRef.current ? editorRef.current.getValue() : (cache.content || "");
            if (!original || !local || original === local) {
              // 无本地编辑：直接加载磁盘版 // cjk-ok
              const content = d.content || "";
              const ed = editorRef.current;
              if (ed) ed.setValue(content);
              initialContentRef.current = content;
              const c = (window as any).__aitiEditor._cacheGet(filePath);
              if (c) { c.content = content; c.original = content; c.baseMtimeMs = m.mtimeMs; }
              setDirty(false); (window as any).__aitiEditor._setDirty(filePath, false);
            } else {
              // 有本地编辑：三路合并 // cjk-ok
              const disk = d.content || "";
              try {
                const dmp = await (window as any).__aitiEditor.loadDmp();
                const patches = dmp.patch_make(original, local);
                const [merged, results] = dmp.patch_apply(patches, disk);
                const failCount = Array.isArray(results) ? results.filter(Boolean).length : 0;
                if (failCount === 0) {
                  // 合并成功，静默应用 // cjk-ok
                  const ed = editorRef.current;
                  if (ed) ed.setValue(merged);
                  initialContentRef.current = merged;
                  const c = (window as any).__aitiEditor._cacheGet(filePath);
                  if (c) { c.content = merged; c.original = merged; c.baseMtimeMs = m.mtimeMs; }
                  setDirty(false); (window as any).__aitiEditor._setDirty(filePath, false);
                } else {
                  setExtChange({ diskMtimeMs: m.mtimeMs, diskSize: m.size });
                }
              } catch {
                setExtChange({ diskMtimeMs: m.mtimeMs, diskSize: m.size });
              }
            }
            commitDiskSig(); // /raw 已成功：这一版磁盘内容已知，帧去重可以继续 // cjk-ok
          }).catch(() => setExtChange({ diskMtimeMs: m.mtimeMs, diskSize: m.size }));
        })
        .catch(() => {});
      return;
    }
    const u = new URLSearchParams({ encoding: openEncoding });
    // stat 与 /raw 并行：缓存基线（baseMtimeMs）必须是【磁盘真实 mtime】而非 Date.now()——
    // 否则服务端缓存的基线永远「比磁盘新」，磁盘新鲜度门卫（下方 stale 判定）永远失效。
    const diskStatP = api("/stat?filePath=" + encodeURIComponent(filePath), { method: "GET" })
      .then((r) => r.json()).catch(() => null);
    api("/raw?filePath=" + encodeURIComponent(filePath) + "&" + u.toString())
      .then((r) => r.json())
      .then((d) => {
        if (d.error) { setStatus({ phase: "error", error: d.error }); return; }
        const next = { language: d.language || language, size: d.size || 0, content: d.content || "", encoding: d.encoding || "utf-8", hasBOM: d.hasBOM === true };
        // Read-only first paint: show the disk content the moment /raw lands. The pane used to
        // wait for /cache-read (content+original, ≈2× the file) before even flipping to ready.
        // Monaco mounting stays gated on bufferSettled below — the server-cache merge must
        // land first, otherwise onDidChangeModelContent writes the disk version back over the
        // recovered edits.
        setMeta({ ...next });
        setStatus({ phase: "ready", error: null });
        // The server-cache merge decides what Monaco gets as its initial buffer.
        let _recoveredSrv: any = null;
        (window as any).__aitiEditor._cacheFetchFromServer(filePath, true).then(async (srv: any) => {
          _recoveredSrv = srv;
          if (srv && srv.contentHash && srv.contentHash !== (window as any).__aitiEditor._hashContent(next.content)) {
            // 磁盘新鲜度门卫（重开显示最新版）：用【基线内容 hash】而非 mtime——
            // 缓存的 original = 上次会话看到的磁盘版；它与当前磁盘内容不一致 = 文件已被
            // 外部更新（agent/shell），旧「未保存编辑」不再值得恢复 → 放弃恢复（磁盘版为准）
            // 并清掉过期服务端缓存，避免下次打开再误判 dirty。（mtime 维度不可靠：精度/回拨/旧版污染）
            try {
              const stale = srv && srv.original != null
                && (window as any).__aitiEditor._hashContent(String(srv.original))
                  !== (window as any).__aitiEditor._hashContent(d.content || "");
              if (stale) {
                _recoveredSrv = null;
                api("/cache-delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ filePath }) }).catch(() => {});
                next.content = d.content || "";
                next.encoding = d.encoding || "utf-8";
                next.hasBOM = d.hasBOM === true;
                next.size = d.size || next.content.length;
              } else {
                next.content = srv.content;
                next.encoding = srv.encoding || next.encoding;
              }
            } catch { next.content = srv.content; next.encoding = srv.encoding || next.encoding; }
          }
        }).finally(async () => {
          const isRecovered = _recoveredSrv && _recoveredSrv.contentHash && _recoveredSrv.contentHash !== (window as any).__aitiEditor._hashContent(d.content || "");
          const baseline = isRecovered ? (_recoveredSrv.original || _recoveredSrv.content) : next.content;
          initialContentRef.current = baseline;
          setMeta(next);
          setStatus({ phase: "ready", error: null });
          (window as any).__aitiEditor._setDirty(filePath, isRecovered);
          setDirty(isRecovered);
          setBufferSettled(true); // merge settled → Monaco may mount
          // 建缓存：恢复时 original=服务端基线（磁盘原版）→ dirty 判定正确；
          // baseMtimeMs = 磁盘真实 mtime（新鲜度门卫的基线信号，绝不能用 Date.now()）
          const _ds: any = await diskStatP.catch(() => null);
          const _diskMtime = _ds && _ds.ok && typeof _ds.mtimeMs === "number" ? _ds.mtimeMs : Date.now();
          (window as any).__aitiEditor._cacheSet(filePath, {
            content: next.content, original: baseline,
            baseMtimeMs: _diskMtime, language: next.language, size: next.size,
            encoding: next.encoding, hasBOM: next.hasBOM,
          });
          if (isRecovered) {
            setNotice({ kind: "warn", text: t("已恢复未保存编辑") });
          }
        });
        api("/stat?filePath=" + encodeURIComponent(filePath), { method: "GET" })
          .then((r) => r.json())
          .then((m) => {
            const mtimeMs = m && m.ok && typeof m.mtimeMs === "number" ? m.mtimeMs : Date.now();
            baseMtimeRef.current = mtimeMs;
            diskSigRef.current = { mtimeMs, size: (m && m.ok && typeof m.size === "number") ? m.size : 0 };
            // 缓存已建 → 只更新 baseMtime，不覆盖 content/original
            const ec = (window as any).__aitiEditor._cacheGet(filePath);
            if (ec) { ec.baseMtimeMs = mtimeMs; }
          })
          .catch(() => {});
      })
      .catch((e) => setStatus({ phase: "error", error: String(e) }));
    };

    // ── read-only load (1–2MB): no edit cache, no preview, no disk-merge machinery ──
    const loadReadonly = (size: number, mtimeMs: number) => {
      setViewerOpen(false);
      const u = new URLSearchParams({ encoding: openEncoding });
      api("/raw?filePath=" + encodeURIComponent(filePath) + "&" + u.toString())
        .then((r) => r.json())
        .then((d) => {
          if (d.error) { setStatus({ phase: "error", error: d.error }); return; }
          const content = String(d.content || "");
          initialContentRef.current = content;
          baseMtimeRef.current = mtimeMs;
          diskSigRef.current = { mtimeMs, size: Number(d.size) || size };
          setMeta({ language, size: Number(d.size) || size, mtimeMs, content, encoding: d.encoding || "utf-8", hasBOM: d.hasBOM === true });
          setStatus({ phase: "ready", error: null });
          setBufferSettled(true); // read-only mode: no cache merge to wait for
          setDirty(false);
          (window as any).__aitiEditor._setDirty(filePath, false);
        })
        .catch((e) => setStatus({ phase: "error", error: String(e) }));
    };

    // ── size gate: /stat is cheap (few ms); never ask for content we cannot show ──
    api("/stat?filePath=" + encodeURIComponent(filePath), { method: "GET" })
      .then((r) => r.json())
      .then((st) => {
        const size = st && st.ok && typeof st.size === "number" ? st.size : 0;
        const mtimeMs = st && typeof st.mtimeMs === "number" ? st.mtimeMs : 0;
        setStatInfo({ size, mtimeMs });
        // Server is authoritative: limits are user-editable in extman (editor-prefs.json).
        const lim = setRuntimeLimits(st && st.limits);
        setLimits(lim);
        const mode = decideOpenModeWith(lim, size);
        setOpenMode(mode);
        if (isDeferredMode(mode)) {
          // Info card: do NOT touch /raw, cache, preview, git or language services.
          setViewerOpen(false);
          setMeta({ language, size, mtimeMs, content: "" });
          setStatus({ phase: "ready", error: null });
          setBufferSettled(true); // info card / chunked viewer: Monaco never mounts
          setDirty(false);
          (window as any).__aitiEditor._setDirty(filePath, false);
          baseMtimeRef.current = mtimeMs;
          diskSigRef.current = { mtimeMs, size };
          return;
        }
        if (mode === "readonly") { loadReadonly(size, mtimeMs); return; }
        loadFull();
      })
      .catch(() => { loadFull(); }); // stat unavailable (old host / blip) → fall back to the legacy path
  }, [filePath, sourceSessionId, detectLanguage, language, openEncoding]);

  useEffect(() => {
    loadContent();
    // 记录 session 文件打开（墓碑制：刷新后恢复）
    const _sid = (window as any).__aitiEditor?._sessionId;
    if (_sid) {
      fetch(apiUrl("/api/extensions/aiti-editor") + "/session-files?t=" + Date.now(), {
        method: "POST", cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: _sid, filePath, action: "add" }),
      }).catch(() => {});
      // 首次打开文件时，恢复 session 中其他文件（延迟，不阻塞当前文件）
      if (!(window as any).__aitiEditor._sessionRestored) {
        (window as any).__aitiEditor._sessionRestored = true;
        fetch(apiUrl("/api/extensions/aiti-editor") + "/session-files?sessionId=" + encodeURIComponent(_sid) + "&t=" + Date.now(), { cache: "no-store" })
          .then((r) => r.json())
          .then((d) => {
            if (d.ok && d.files && d.files.length > 0) {
              for (let i = 0; i < d.files.length; i++) {
                const entry = d.files[i];
                const p = typeof entry === "string" ? entry : entry?.path;
                const kind = typeof entry === "string" ? "file" : (entry?.kind || "file");
                if (!p || p === filePath) continue;
                setTimeout(() => {
                  try {
                    // 恢复的历史文件/文件夹一律后台打开（select:false）：焦点留给用户
                    // 直接打开的文件——原先 i===0 带 select:true，会在 200ms 后把
                    // active tab 抢到第一个历史文件（独立新窗口/刷新后首开尤其明显）
                    if (kind === "folder") getCtx()?.openFolder?.(p, undefined, { select: false });
                    else getCtx()?.openFile?.(p, undefined, { select: false });
                  } catch {}
                }, 200 + i * 100);
              }
            }
          }).catch(() => {});
      }
    }
    // 启动 auto-save 定时器（每 30s 写 dirty 文件到服务端缓存）
    (window as any).__aitiEditor._startAutoSave();
    return () => {
      (window as any).__aitiEditor._stopAutoSave();
      // 仅「用户真正关闭该 tab」时才从 session 移除（confirmClose 已标记）
      const _sid2 = (window as any).__aitiEditor?._sessionId;
      if (_sid2 && (window as any).__aitiEditor._isSessionRealClose(filePath)) {
        fetch(apiUrl("/api/extensions/aiti-editor") + "/session-files?t=" + Date.now(), {
          method: "POST", cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: _sid2, filePath, action: "remove" }),
        }).catch(() => {});
        delete (window as any).__aitiEditor._sessionRemoveMark[filePath]; // 已标记消费，防残留误删同名文件
      }
    };
  }, [loadContent, sourceSessionId, filePath]);

  // Info card: line count is fetched on demand (server scans in chunks and yields);
  // it never blocks opening and is skipped entirely for editor modes.
  useEffect(() => {
    if (!isDeferredMode(openMode)) return;
    let dead = false;
    api("/line-count?filePath=" + encodeURIComponent(filePath))
      .then((r) => r.json())
      .then((d) => { if (!dead && d && d.ok && typeof d.lines === "number") setLineCount(d.lines); })
      .catch(() => {});
    return () => { dead = true; };
  }, [openMode, filePath, infoTick]);

  // Mount Monaco
  useEffect(() => {
    // Large-file modes never mount Monaco (info card / chunked viewer instead).
    if (isDeferredMode(openMode) || viewerOpen) return;
    if (status.phase !== "ready" || !meta || !containerRef.current || !bufferSettled) return;
    let cancelled = false;
    setMonacoReady(false); // retry/remount cycle: back to loading state until an editor is mounted
    // 模型语言以客户端注册表推断为准（provider/扩展名表是权威来源）：meta.language 可能被
    // 缓存恢复路径的 language:"text" 或异步竞态污染 → 偶发模型建成 plaintext、
    // CSV 彩虹列/诊断等语言专属功能全部失效。detect 为 plaintext 时才回退 meta.language
    //（兼容服务端独有、客户端未注册的语言）。
    let modelLang = language;
    try {
      const det = detectLanguage(filePath);
      if (det && det !== "plaintext") modelLang = det;
    } catch {}
    // Big documents skip the language workers entirely (monaco-json validates/folds the
    // whole model in a worker; on multi-MB exports it never finishes). Plain text keeps
    // the editor usable without any of that.
    const bigFile = (meta.size || 0) > limitB.readonlyBytes;
    const skipLanguageWorkers = (meta.size || 0) > limitB.providerBytes;
    if (skipLanguageWorkers) modelLang = "plaintext";
    const contributionP = skipLanguageWorkers ? Promise.resolve() : loadContribution(language);
    loadMonaco().then((monaco: any) => {
      if (cancelled || !containerRef.current) return;
      // 无论 monaco 由谁加载（本链 / git-review 预热快速通道），确保额外语言已注册
      ensureMonacoExtras(monaco);
      // Marks "this tab has used the editor": the warm-up in entry.tsx shortens its
      // quiet window to 250ms on later page loads (the user demonstrably opens files).
      try { sessionStorage.setItem("aiti-editor:opened", "1"); } catch { /* noop */ }
      // 已有编辑器：内容与语言都没变则复用；否则先 dispose 再重建
      const prev = editorRef.current;
      if (prev) {
        try {
          const m = prev.getModel();
          const same = m && m.getLanguageId() === modelLang && m.getValue() === meta.content;
          if (same) {
            editorRefHolder.ref = editorRef;
            setMonacoReady(true); // reusing the existing instance: editor already in the container, no blank window
            return;
          }
          prev.dispose();
          // 显式释放模型（外部 createModel 创建，editor.dispose 不会回收）
          if (m) { try { m.dispose(); } catch {}
          }
        } catch {}
        editorRef.current = null;
      }
      // 防御：清掉容器残留的 Monaco 内部属性
      containerRef.current.removeAttribute?.("data-keybinding-context");
      return contributionP.then(() => {
        // 异步竞态防御①：链发起后依赖又变了（旧链已 cancel）→ 不能再往容器里建编辑器
        if (cancelled || !containerRef.current) return;
        // 同目录兄弟文件注册 extraLib（fire-and-forget 不阻塞渲染）
        if (language === "typescript" || language === "javascript") {
          registerSiblingLibs(monaco, filePath).catch(() => {});
        }
        // 模型带真实扩展名 URI：TS 语言服务依 URI 后缀判定 ScriptKind（.tsx→TSX / .jsx→JSX）。
        // 语言以客户端注册表推断为准（provider/扩展名表是权威来源）：meta.language 可能被
        // 缓存恢复路径的 language:"text" 或异步竞态污染 → 偶发模型建成 plaintext、
        // CSV 彩虹列/诊断等语言专属功能全部失效。detect 为 plaintext 时才回退 meta.language
        //（兼容服务端独有、客户端未注册的语言）。
        // 异步竞态防御②：旧链已被 cancel 但编辑器已挂进容器（editorRef 未指向它）
        // → 孤儿 DOM 自带 data-keybinding-context，本次 create 会抛
        // "Element already has context attribute"。清掉孤儿再建。
        if (!editorRef.current && containerRef.current.firstChild) {
          try { containerRef.current.innerHTML = ""; } catch {}
          containerRef.current.removeAttribute?.("data-keybinding-context");
        }
        const content0 = ((window as any).__aitiEditor._cacheGet(filePath) || {}).content || meta.content;
        let model: any;
        try {
          const uri = /^[a-zA-Z]:[\\/]|\//.test(filePath)
            ? monaco.Uri.file(filePath)
            : monaco.Uri.parse("inmemory://aiti-editor/" + encodeURIComponent(filePath.split(/[\\/]/).pop() || "untitled"));
          model = monaco.editor.createModel(content0, modelLang, uri);
        } catch { model = monaco.editor.createModel(content0, modelLang); }
        // 自愈保险：无论上游哪条异步路径污染了语言，创建后强制对齐推断结果
        //（否则 CSV 彩虹列/YAML 诊断/Markdown 预览等语言专属功能全部失效且难恢复）
        try {
          if (model.getLanguageId() !== modelLang) monaco.editor.setModelLanguage(model, modelLang);
        } catch {}
        const editor = monaco.editor.create(containerRef.current, {
          model,
          theme: document.documentElement.classList.contains("dark") ? "vs-dark" : "vs",
          fontSize: 13,
          fontFamily: "var(--font-mono, ui-monospace, monospace)",
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          wordWrap: modelLang === "markdown" ? "on" : "off", // markdown 自动换行
          automaticLayout: true,
          tabSize: 2,
          readOnly: bigFile,
          renderLineHighlight: "line",
          largeFileOptimizations: true,
          // Read-only large documents: switch off every "scan the whole model" feature. None of
          // them help inspection, and folding/suggest/occurrences are what actually janks.
          ...(bigFile ? {
            folding: false,
            occurrencesHighlight: "off",
            wordBasedSuggestions: "off",
            codeLens: false,
            colorDecorators: false,
            quickSuggestions: false,
            suggestOnTriggerCharacters: false,
          } : {}),
        });
        // Read-only first paint → Monaco handover: keep the reader's scroll position.
        // Both views use a fixed line height (plain constant vs Monaco's option), so scale.
        try {
          const pst = plainScrollTopRef.current;
          if (pst > 0) {
            const lh = editor.getOption(monaco.editor.EditorOption.lineHeight) || PLAIN_LINE_HEIGHT;
            editor.setScrollTop(Math.round(pst * (lh / PLAIN_LINE_HEIGHT)));
          }
        } catch { /* scroll handover is best effort */ }
        editor.onDidChangeModelContent(() => {
          const isDirty = editor.getValue() !== initialContentRef.current;
          setDirty(isDirty);
          (window as any).__aitiEditor._setDirty(filePath, isDirty);
          // 编辑内容变化 → 写服务端缓存（不丢）
          const cache = (window as any).__aitiEditor._cacheGet(filePath);
          if (cache) { cache.content = editor.getValue(); (window as any).__aitiEditor._writeServerCache(filePath); }
          bumpPreview();
          if (editor.getValue().length <= 300000) bumpChg(); // debounced change markers/outline (large files skip live recompute)
        });
        // Split-view scroll sync: editor scroll → preview proportional scroll
        let _scrollT: any = null;
        editor.onDidScrollChange(() => {
          if (viewModeRef.current !== "split") return;
          if (Date.now() < scrollLockRef.current) return; // 预览回写防环
          if (_scrollT) clearTimeout(_scrollT);
          _scrollT = setTimeout(() => {
            const ifr = previewRef.current;
            const w = ifr && ifr.contentWindow;
            if (!w || !w.document.scrollingElement) return;
            const sTop = editor.getScrollTop();
            const sH = editor.getScrollHeight();
            const cH = editor.getLayoutInfo().height;
            const pct = sH - cH > 0 ? sTop / (sH - cH) : 0;
            const doc = w.document.scrollingElement;
            const pMax = Math.max(0, doc.scrollHeight - w.innerHeight);
            scrollLockRef.current = Date.now() + 300;
            w.__aitiSuppressScroll = true;
            w.scrollTo(0, pct * pMax);
            setTimeout(() => { w.__aitiSuppressScroll = false; }, 320);
          }, 60);
        });
        editorRef.current = editor;
        editorRefHolder.ref = editorRef; // 同步模块级引用（_getEditor）
        setMonacoReady(true); // editor mounted: spinner off — previously seconds of silent blank canvas
        setEditorTick((n) => n + 1); // 新实例 → 触发选区监听 effect 重挂到新编辑器
        // 语言服务桥 + 语言专属功能：按模型【实际】语言门控（而非 meta 推导值）
        const actualLang = model.getLanguageId();
        try { applyLanguageServices(monaco, actualLang, model); } catch {}
        if (actualLang === 'csv') {
          try { setupCsvDecorations(monaco, editor); } catch {}
        }
        if (actualLang === 'yaml' || actualLang === 'toml') {
          try { setupModelDiagnostics(monaco, editor); } catch {}
        }
      });
    }).catch((e: any) => {
      // Monaco 加载失败 → 独立错误态 + 可重试（describeMonacoError 把 AMD loader 的
      // "[object Event]" 类不可读错误转成可读文案，2026-09-25）
      if (!cancelled) setMonacoErr(describeMonacoError(e));
    });
    return () => { cancelled = true; };
  }, [status.phase, meta, language, bumpPreview, bumpChg, monacoRetry, openMode, viewerOpen, bufferSettled]);

  // ── Line reveal (content-search hit / chat `:42` line link) ──
  // The marked range scrolls to the centre and stays tinted (the core viewer's
  // is-link-target analogue). Host tabs remount per target, so the guard only keeps one
  // reveal per mounted instance; a dock face repeats the request through the event path.
  const lineDecorRef = useRef<string[]>([]);
  const revealedLinesRef = useRef<string | null>(null);
  const revealLines = useCallback((lines: EditorLineRange): boolean => {
    const ed = editorRef.current;
    if (!ed) return false;
    let count = 0;
    try { count = ed.getModel()?.getLineCount?.() ?? 0; } catch { /* disposed */ }
    if (count < 1) return false;
    const start = Math.min(Math.max(1, Math.floor(lines.start)), count);
    const end = Math.min(Math.max(start, Math.floor(lines.end)), count);
    try {
      // Re-layout first: markdown/html may be leaving preview, whose container had no size.
      ed.layout?.();
      ed.revealLinesInCenter(start, end);
      ed.setPosition({ lineNumber: start, column: 1 });
    } catch { return false; }
    try {
      ensureLineHitCss();
      lineDecorRef.current = ed.deltaDecorations(lineDecorRef.current, [{
        range: { startLineNumber: start, startColumn: 1, endLineNumber: end, endColumn: 1 },
        options: { isWholeLine: true, className: "aiti-ed-line-hit", linesDecorationsClassName: "aiti-ed-line-hit-bar" },
      }]);
    } catch { /* decoration API absent: scroll only */ }
    return true;
  }, []);
  // Reveal after the next two frames: the first lets a preview→edit switch size the
  // container, the second runs after Monaco's own layout pass.
  const revealLinesSoon = useCallback((lines: EditorLineRange, onRevealed?: () => void) => {
    let inner = 0;
    const outer = requestAnimationFrame(() => { inner = requestAnimationFrame(() => {
      if (revealLines(lines)) onRevealed?.();
    }); });
    return () => { cancelAnimationFrame(outer); if (inner) cancelAnimationFrame(inner); };
  }, [revealLines]);
  // Host-tab path: the props target, or a request that arrived while this face was mounting.
  useEffect(() => {
    if (!monacoReady) return;
    const lines = targetLines ?? takePendingLineReveal(fileKey);
    if (!lines) return;
    const key = `${fileKey}:${lines.start}:${lines.end}`;
    if (revealedLinesRef.current === key) return;
    revealedLinesRef.current = key;
    return revealLinesSoon(lines);
  }, [monacoReady, fileKey, targetLines, revealLinesSoon]);
  // Face path (right-panel dock / left block / float): already mounted, request arrives as an
  // event. A failed reveal keeps the pending entry (and the guard) for the effect above once
  // Monaco is ready, instead of marking an unapplied range as done.
  useEffect(() => onLineReveal((path, lines) => {
    if (path !== fileKey) return;
    setViewMode((mode) => (mode === "preview" || mode === "split" ? "edit" : mode));
    revealLinesSoon(lines, () => {
      revealedLinesRef.current = `${fileKey}:${lines.start}:${lines.end}`;
      takePendingLineReveal(path);
    });
  }), [fileKey, revealLinesSoon]);

  // 文件切换/加载时检查磁盘变更（每次渲染都检查，但防抖 3s）
  const _lastDiskCheckRef = useRef(0);
  useEffect(() => {
    if (status.phase !== "ready" || !meta || !editorRef.current) return;
    const now = Date.now();
    if (now - _lastDiskCheckRef.current < 3000) return;
    _lastDiskCheckRef.current = now;
    api("/stat?filePath=" + encodeURIComponent(filePath), { method: "GET" })
      .then((r) => r.json())
      .then((m) => {
        if (m && m.ok && typeof m.mtimeMs === "number" && baseMtimeRef.current && Math.abs(m.mtimeMs - baseMtimeRef.current) > 1) {
          baseMtimeRef.current = m.mtimeMs;
          const cache = (window as any).__aitiEditor._cacheGet(filePath);
          if (!cache) return;
          const original = cache.original || "";
          const local = editorRef.current ? editorRef.current.getValue() : (cache.content || "");
          if (!original || !local) return;
          if (original === local) {
            // 无本地编辑：直接加载磁盘版
            const encU = meta && meta.encoding ? "&encoding=" + encodeURIComponent(meta.encoding) : "";
            api("/raw?filePath=" + encodeURIComponent(filePath) + encU)
              .then((r) => r.json())
              .then((d) => {
                if (d.error) return;
                const content = d.content || "";
                const ed = editorRef.current;
                if (ed) ed.setValue(content);
                initialContentRef.current = content;
                const c = (window as any).__aitiEditor._cacheGet(filePath);
                if (c) { c.content = content; c.original = content; c.baseMtimeMs = m.mtimeMs; }
                setDirty(false); (window as any).__aitiEditor._setDirty(filePath, false);
              }).catch(() => {});
          } else {
            // 有本地编辑：三路合并
            const encU = meta && meta.encoding ? "&encoding=" + encodeURIComponent(meta.encoding) : "";
            api("/raw?filePath=" + encodeURIComponent(filePath) + encU)
              .then((r) => r.json())
              .then(async (d) => {
                if (d.error) return;
                const disk = d.content || "";
                try {
                  const dmp = await (window as any).__aitiEditor.loadDmp();
                  const patches = dmp.patch_make(original, local);
                  const [merged, results] = dmp.patch_apply(patches, disk);
                  if (Array.isArray(results) && results.filter(Boolean).length === 0) {
                    // 合并成功，静默应用
                    const ed = editorRef.current;
                    if (ed) ed.setValue(merged);
                    initialContentRef.current = merged;
                    const c = (window as any).__aitiEditor._cacheGet(filePath);
                    if (c) { c.content = merged; c.original = merged; c.baseMtimeMs = m.mtimeMs; }
                    setDirty(false); (window as any).__aitiEditor._setDirty(filePath, false);
                  } else {
                    setExtChange({ diskMtimeMs: m.mtimeMs, diskSize: d.size || 0 });
                  }
                } catch {
                  setExtChange({ diskMtimeMs: m.mtimeMs, diskSize: d.size || 0 });
                }
              }).catch(() => {});
          }
        }
      }).catch(() => {});
  });

  // 卸载清理：编辑内容写回缓存（内存+服务端）；「丢弃/保存后关闭」已 block 不重建缓存
  useEffect(() => () => {
    const ed = editorRef.current;
    if (ed) {
      const val = ed.getValue();
      // Never cache large documents (they are read-only anyway): the upload + full diff on
      // the UI thread is what used to freeze the page.
      if (val.length <= limitB.cacheBytes) {
        const cache = (window as any).__aitiEditor._cacheGet(filePath);
        if (cache) {
          cache.content = val; // normal edit (incl. switching away): write back so returning keeps edits
        } else if (!(window as any).__aitiEditor._cacheWriteBlockAt(filePath)) {
          // No cache and not discarded/saved-blocked: first visit creates it
          (window as any).__aitiEditor._cacheSet(filePath, { content: val, original: val, baseMtimeMs: baseMtimeRef.current || Date.now(), language, size: val.length });
        }
        // Make sure the server-side cache is flushed (restores edits after a page reload)
        const cache2 = (window as any).__aitiEditor._cacheGet(filePath);
        if (cache2 && cache2.content) {
          fetch(apiUrl("/api/extensions/aiti-editor") + "/cache-write?t=" + Date.now(), {
            method: "POST", cache: "no-store",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ filePath, content: cache2.content, original: cache2.original, baseMtimeMs: cache2.baseMtimeMs }),
          }).catch(() => {});
        }
      }
    }
    const _m = ed && ed.getModel();
    ed?.dispose();
    if (_m) { try { _m.dispose(); } catch {} }
    editorRef.current = null;
  }, []);

  // 自绘关闭问答 + 跨 tab 版本比对
  const [askState, setAskState] = useState<any>(null); // { path, blockers, resolve }
  const [extChange, setExtChange] = useState<any>(null); // 磁盘已修改（切回时检测）
  const askResolveRef = useRef<any>(null);
  const scrollLockRef = useRef(0); // 分栏滚动同步防环锁
  useEffect(() => {
    const A = (window as any).__aitiEditor;
    // 属主注册（keyed by 函数引用）：卸载只删自己——keep-alive 池下激活与逐出分处两个 commit，
    // 单例槽会被「后挂载者注册 → 被逐出者卸载置 null」打穿，脏关闭走 resolve(true) 静默放行
    //（方案 docs/aiti-editor-right-dock-keepalive-plan.md §9.3）
    const askCloseHandler = (path: string, blockers: any, resolve: any) => {
      askResolveRef.current = resolve;
      setAskState({ path, blockers });
    };
    const isVisible = () => !!containerRef.current && !(containerRef.current as any).closest?.("[hidden]");
    A?._setAskCloseHandler(askCloseHandler, { path: filePath, isVisible });
    // 注册跨 tab 版本比对
    const cacheListener = (msg: any) => {
      if (msg.filePath !== filePath) return;
      if (msg.type === 'delete') {
        // 另一窗口关闭时删了缓存 → 本窗口直接写完整内容重建缓存
        const cache = (window as any).__aitiEditor._cacheGet(filePath);
        if (cache && cache.content) {
          (window as any).__aitiEditor._resetServerBaseline(filePath);
          fetch(apiUrl("/api/extensions/aiti-editor") + "/cache-write?t=" + Date.now(), {
            method: "POST", cache: "no-store",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              filePath, strategy: "content",
              content: cache.content, original: cache.original || cache.content,
              contentHash: cache.contentHash || "",
              history: cache.history || [],
              baseMtimeMs: cache.baseMtimeMs || 0,
            }),
          }).then(() => {
            if ((window as any).__aitiEditor._bc) {
              (window as any).__aitiEditor._bc.postMessage({
                type: 'update', filePath,
                contentHash: cache.contentHash || "",
                historyHashes: cache.history || [],
              });
            }
          }).catch(() => {});
        }
        return;
      }
      if (msg.type === 'update') {
        const ed = editorRef.current;
        if (!ed) return;
        const myContent = ed.getValue();
        const myHash = (window as any).__aitiEditor._hashContent(myContent);
        if (myHash === msg.contentHash) return; // 已是最新
        if (msg.historyHashes && msg.historyHashes.includes(myHash)) {
          // 无冲突：当前版本是历史版本，直接从服务端拉最新
          (window as any).__aitiEditor._cacheFetchFromServer(filePath, true).then((srv: any) => {
            if (srv && srv.content && srv.content !== myContent) {
              ed.setValue(srv.content);
              const cache = (window as any).__aitiEditor._cacheGet(filePath);
              if (cache) { cache.content = srv.content; cache.contentHash = srv.contentHash; }
              const syncBaseline = srv.original || srv.content;
              initialContentRef.current = syncBaseline;
              const isDirty = srv.content !== syncBaseline;
              setDirty(isDirty);
              (window as any).__aitiEditor._setDirty(filePath, isDirty);
              setNotice({ kind: "warn", text: "\u5DF2\u540C\u6B65\u5230\u6700\u65B0\u7F16\u8F91\u5185\u5BB9" });
            }
          }).catch(() => {});
        } else {
          // 有冲突：提示手动合并
          setNotice({ kind: "warn", text: "\u53E6\u4E00\u4E2A\u7A97\u53E3\u5DF2\u66F4\u65B0\u6587\u4EF6\uFF0C\u8BF7\u624B\u52A8\u5408\u5E76" });
        }
      }
    };
    return () => {
      A?._clearAskCloseHandler(askCloseHandler);
      A._unregisterCacheListener(cacheListener);
    };
  }, [filePath]);
  const closeAsk = (result: boolean) => {
    // 用户确认真正关闭 → 标记：卸载时从 session 移除；取消不标记
    if (result && askState) (window as any).__aitiEditor._markSessionRealClose(askState.path);
    const r = askResolveRef.current; askResolveRef.current = null; setAskState(null); if (r) r(result);
  };

  // ── git change view: render axis (latest / side / inline) × outline toggle ──
  // Server only probes changes and serves the HEAD baseline; hunks come from dmp so the
  // latest-view decorations, the outline list and the badge counts share one data source.
  const [gitInfo, setGitInfo] = useState<any>(null);   // /git-changes payload
  const [gitView, setGitView] = useState<GitView>("latest"); // render mode (default: editable final content)
  const [gitOutlineOpen, setGitOutlineOpen] = useState<boolean>(() => {
    try { return localStorage.getItem("aiti-editor.gitOutline") === "1"; } catch { return false; }
  });
  const [gitBase, setGitBase] = useState<any>(null);   // /git-base payload | { error }
  const [dmpHunks, setDmpHunks] = useState<any[]>([]); // single source for markers/outline/counts
  const [dmpComputed, setDmpComputed] = useState(false);
  const [eolOnly, setEolOnly] = useState(false);
  const gitHunks = dmpHunks; // outline JSX alias
  const diffContainerRef = useRef<any>(null);
  const diffEditorRef = useRef<any>(null);
  const diffModelsRef = useRef<any>(null); // { original, modified }
  const [gitTick, setGitTick] = useState(0);           // event-driven re-probe (after save)
  const refreshGitInfo = useCallback(() => setGitTick((t) => t + 1), []);
  // VSCode-style Automatic layout: side-by-side degrades to inline below 900px of the
  // diff viewport (this docked pane, not the whole window). ResizeObserver = event-driven.
  const [viewportW, setViewportW] = useState(1440);
  const contentAreaRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = contentAreaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setViewportW(el.clientWidth || 0));
    ro.observe(el);
    setViewportW(el.clientWidth || 0);
    return () => ro.disconnect();
  }, [status.phase]);
  // Markdown preview/split keeps its own change-navigation button; the outline is for text editing.
  const mdPreviewActive = canPreview && (viewMode === "split" || viewMode === "preview");
  const gitState = deriveGitViewState({
    isRepo: !!gitInfo && gitInfo.isRepo !== false,
    binary: isBinaryView,
    ready: status.phase === "ready",
    changed: !!(gitInfo && gitInfo.changed),
    dirty,
    status: gitInfo?.status,
    baseline: !gitBase ? "pending" : (gitBase.error ? "error" : "ready"),
    hasBaseline: gitBase ? gitBase.hasBaseline !== false : null,
    view: gitView,
    outlineOpen: gitOutlineOpen,
    outlineSuppressed: mdPreviewActive,
    width: viewportW,
  });
  const gitHasDelta = gitState.hasDelta;
  const gitIsNewFile = gitState.isNewFile;
  const sideEffective = gitState.renderMode === "side";
  // Reset per file: each file starts on the editable final content (outline pref is global).
  useEffect(() => {
    setGitView("latest"); setGitInfo(null); setGitBase(null); setDmpHunks([]); setDmpComputed(false); setEolOnly(false);
  }, [filePath]);
  // Change probe: ready / after save (event-driven, no polling)
  useEffect(() => {
    // Deferred (large) modes never probe git: no baseline transfer and no diff UI needed.
    if (isBinaryView || status.phase !== "ready" || isDeferredMode(openMode)) return;
    let cancelled = false;
    api("/git-changes?filePath=" + encodeURIComponent(filePath))
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setGitInfo(d && d.ok ? d : null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [filePath, isBinaryView, status.phase, gitTick, openMode]);
  // Baseline text: fetched once per file on demand (clean files transfer nothing)
  useEffect(() => {
    if (!gitHasDelta || gitBase) return;
    let cancelled = false;
    api("/git-base?filePath=" + encodeURIComponent(filePath))
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setGitBase(d && d.ok ? d : { error: (d && d.error) || t("无法获取 HEAD 基线") }); })
      .catch(() => { if (!cancelled) setGitBase({ error: t("网络错误") }); });
    return () => { cancelled = true; };
  }, [gitHasDelta, gitBase, filePath]);
  // Hunk computation: dmp line diff over EOL-normalized text (baseline vs current editor content).
  useEffect(() => {
    if (!gitHasDelta || !gitBase || gitBase.error) { setDmpHunks([]); setDmpComputed(false); setEolOnly(false); return; }
    let cancelled = false;
    (async () => {
      try {
        const dmp = await (window as any).__aitiEditor.loadDmp();
        const cur = editorRef.current ? editorRef.current.getValue() : (meta ? meta.content : "");
        const orig = gitBase.original || "";
        const eolOnlyNow = isEolOnlyChange(orig, cur);
        if (!cancelled) setEolOnly(eolOnlyNow);
        // Large files skip the live diff (badge falls back to numstat to keep the UI responsive)
        if (orig.length > 600000 || cur.length > 600000) { if (!cancelled) { setDmpHunks([]); setDmpComputed(false); } return; }
        // Vendored dmp method names carry an underscore suffix; accept both variants.
        const toChars = dmp.diff_linesToChars_ || dmp.diff_linesToChars;
        const toLines = dmp.diff_charsToLines_ || dmp.diff_charsToLines;
        const a = toChars.call(dmp, normalizeDiffEol(orig), normalizeDiffEol(cur));
        const diffs = dmp.diff_main(a.chars1, a.chars2, false);
        toLines.call(dmp, diffs, a.lineArray);
        const hunks = hunksFromDiffs(diffs as [number, string][]);
        if (!cancelled) { setDmpHunks(hunks); setDmpComputed(true); }
      } catch { if (!cancelled) { setDmpHunks([]); setDmpComputed(false); setEolOnly(false); } }
    })();
    return () => { cancelled = true; };
  }, [gitHasDelta, gitBase, chgTick, filePath, meta]);
  // Diff editor creation (first entry into a diff view / file switch). View toggles reuse the instance.
  useEffect(() => {
    if (!gitState.diffActive || !gitBase || gitBase.error || !diffContainerRef.current) return;
    let cancelled = false;
    let dEd: any = null, oM: any = null, mM: any = null;
    loadMonaco().then((monaco: any) => {
      if (cancelled || !diffContainerRef.current) return;
      const c = diffContainerRef.current;
      if (c._aitiDiffEd) { try { c._aitiDiffEd.dispose(); } catch { /* ignore */ } c._aitiDiffEd = null; }
      c.removeAttribute?.("data-keybinding-context");
      let dl = detectLanguage(filePath);
      if (!dl || dl === "plaintext") dl = language;
      const curText = editorRef.current ? editorRef.current.getValue() : (meta ? meta.content : "");
      try {
        // Normalized text keeps the rendered diff consistent with the dmp counts/markers.
        oM = monaco.editor.createModel(normalizeDiffEol(gitBase.original || ""), dl);
        mM = monaco.editor.createModel(normalizeDiffEol(curText), dl);
        dEd = monaco.editor.createDiffEditor(c, {
          renderSideBySide: sideEffective,
          ignoreTrimWhitespace: true,
          readOnly: true, automaticLayout: true, fontSize: 12.5,
          minimap: { enabled: false }, scrollBeyondLastLine: false,
          theme: document.documentElement.classList.contains("dark") ? "vs-dark" : "vs",
        });
        dEd.setModel({ original: oM, modified: mM });
        diffEditorRef.current = dEd;
        diffModelsRef.current = { original: oM, modified: mM };
        c._aitiDiffEd = dEd;
      } catch (e) {
        try { if (oM) oM.dispose(); } catch { /* ignore */ }
        try { if (mM) mM.dispose(); } catch { /* ignore */ }
      }
    }).catch(() => {});
    return () => {
      cancelled = true;
      try { if (dEd) dEd.dispose(); } catch { /* ignore */ }
      try { if (oM) oM.dispose(); } catch { /* ignore */ }
      try { if (mM) mM.dispose(); } catch { /* ignore */ }
      diffEditorRef.current = null; diffModelsRef.current = null;
      if (diffContainerRef.current) diffContainerRef.current._aitiDiffEd = null;
    };
  }, [gitState.diffActive, gitBase, filePath]);
  // View / width change: reuse the instance (side-by-side vs inline), never rebuild.
  useEffect(() => {
    const dEd = diffEditorRef.current;
    if (dEd) try { dEd.updateOptions({ renderSideBySide: sideEffective }); } catch { /* ignore */ }
  }, [gitView, gitState.diffActive, sideEffective]);
  // Re-entering a diff view or dirty changes (save/merge): refresh the modified side.
  useEffect(() => {
    if (!gitState.diffActive) return;
    const mM = diffModelsRef.current && diffModelsRef.current.modified;
    const ed = editorRef.current;
    if (mM && ed) try {
      const next = normalizeDiffEol(ed.getValue());
      if (mM.getValue() !== next) mM.setValue(next);
    } catch { /* ignore */ }
  }, [gitState.diffActive, gitView, dirty]);
  // Outline click: editable editor in latest mode, read-only diff otherwise.
  const jumpHunk = (hk: any) => {
    const target = pickJumpTarget(gitState.renderMode, hk && hk.newStart);
    if (target.kind === "diff") {
      const dEd = diffEditorRef.current;
      if (!dEd) return;
      const med = dEd.getModifiedEditor ? dEd.getModifiedEditor() : dEd;
      try { med.revealLineInCenter(target.line); med.setPosition({ lineNumber: target.line, column: 1 }); } catch { /* ignore */ }
      return;
    }
    const ed = editorRef.current;
    if (!ed) return;
    try {
      ed.revealLineInCenter(target.line);
      ed.setPosition({ lineNumber: target.line, column: 1 });
      ed.focus();
    } catch { /* ignore */ }
  };
  const toggleGitOutline = () => {
    setGitOutlineOpen((on) => {
      const next = !on;
      try { localStorage.setItem("aiti-editor.gitOutline", next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  };
  // Wide viewports: right overlay (keeps the line-number gutter clear). Narrow: bottom drawer.
  const gitOutlineBoxStyle: any = outlinePlacement(viewportW) === "right"
    ? { position: "absolute", top: 6, right: 6, bottom: 6, width: "min(240px, 45vw)", overflowY: "auto",
        background: "var(--bg,#fff)", border: "1px solid var(--border,#ddd)", borderRadius: 8,
        boxShadow: "0 4px 16px rgba(0,0,0,.12)", zIndex: 40, padding: 6 }
    : { position: "absolute", left: 6, right: 6, bottom: 6, maxHeight: "40%", overflowY: "auto",
        background: "var(--bg,#fff)", border: "1px solid var(--border,#ddd)", borderRadius: 8,
        boxShadow: "0 4px 16px rgba(0,0,0,.12)", zIndex: 40, padding: 6 };

  const doSave = useCallback((force?: boolean, onSaved?: () => void, encOverride?: { encoding: string; hasBOM: boolean }) => {
    const editor = editorRef.current;
    if (!editor) return;
    setSaving(true);
    setNotice(null);
    // Auto-format before save when a formatter exists (format-on-save; YAML/CSV deliberately have no formatter — see registry.ts)
    const formatPromise = (window as any).monaco && !force
      ? editor.getAction("editor.action.formatDocument")?.run()?.then(() => {}) || Promise.resolve()
      : Promise.resolve();
    formatPromise.then(() => {
      const enc = encOverride || (meta ? { encoding: meta.encoding, hasBOM: meta.hasBOM === true } : { encoding: "utf-8", hasBOM: false });
      const body = {
        filePath, cwd: cwd || undefined, content: editor.getValue(),
        baseMtimeMs: force ? undefined : baseMtimeRef.current ?? undefined,
        encoding: enc.encoding || "utf-8",
        hasBOM: enc.hasBOM === true,
      };
      api("/save", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
        .then(async (r) => {
          const d = await r.json().catch(() => ({}));
          if (r.status === 409 && d.conflict) {
            if (await uiConfirm({ message: t("文件已被外部修改，用当前内容覆盖磁盘版本？"), danger: true })) return doSave(true);
            setNotice({ kind: "warn", text: "\u5DF2\u53D6\u6D88\u8986\u76D6\uFF0C\u6587\u4EF6\u4FDD\u6301\u672A\u4FDD\u5B58" });
            return;
          }
          if (!r.ok) { setNotice({ kind: "err", text: d.error || "\u4FDD\u5B58\u5931\u8D25 (" + r.status + ")" }); return; }
          baseMtimeRef.current = d.mtimeMs;
          diskSigRef.current = { mtimeMs: d.mtimeMs, size: typeof d.size === "number" ? d.size : editor.getValue().length }; // 回环抑制：自己保存触发的帧不再误报
          if (encOverride) {
            const c2 = (window as any).__aitiEditor._cacheGet(filePath);
            if (c2) { c2.encoding = encOverride.encoding; c2.hasBOM = encOverride.hasBOM === true; }
            setMeta((m: any) => (m ? { ...m, encoding: encOverride.encoding, hasBOM: encOverride.hasBOM === true } : m));
          }
          setDirty(false);
          (window as any).__aitiEditor._setDirty(filePath, false);
          initialContentRef.current = editor.getValue(); // 保存即新基线
          (window as any).__aitiEditor._cacheSet(filePath, {
            content: initialContentRef.current, original: initialContentRef.current,
            baseMtimeMs: d.mtimeMs, language, size: initialContentRef.current.length,
          });
          if (typeof onSaved === "function") onSaved();
          refreshGitInfo(); // 磁盘已更新 → 重探 git 变更（保存后可能已与 HEAD 一致，切换器自动消失）
          setNotice({ kind: "ok", text: "\u5DF2\u4FDD\u5B58" });
        })
        .catch((e) => setNotice({ kind: "err", text: String(e) }))
        .finally(() => setSaving(false));
    });
  }, [filePath, cwd]);

  // ⋯ 菜单：保存 / 另存为（文本编辑器）
  const doSaveAsText = useCallback(async () => {
    const editor = editorRef.current;
    if (!editor) return;
    const dir = filePath.slice(0, filePath.lastIndexOf("/")) || "/";
    const name0 = filePath.split(/[\\/]/).pop() || "untitled.txt";
    const suggested = name0.replace(/(\.[^.]*)$/, "") + t("-副本") + (name0.match(/\.[^.]*$/)?.[0] || "");
    const input = await uiPrompt({ message: t("另存为（输入完整路径或当前目录下的文件名）："), value: dir + "/" + suggested });
    if (!input) return;
    const newPath = input.trim();
    if (!newPath || newPath === filePath) return;
    setSaving(true);
    // 目标已存在 → 确认覆盖（新文件无冲突基线，直接写）
    const encU = meta && meta.encoding ? "&encoding=" + encodeURIComponent(meta.encoding) : "";
    api("/stat?filePath=" + encodeURIComponent(newPath) + encU)
      .then((r) => r.json())
      .then(async (st) => {
        if (st && st.ok) {
          if (!(await uiConfirm({ message: t("目标文件已存在：\n{p}\n覆盖？", { p: newPath }), danger: true }))) { setSaving(false); return; }
        }
        const enc = meta ? { encoding: meta.encoding, hasBOM: meta.hasBOM === true } : { encoding: "utf-8", hasBOM: false };
        return api("/save", {
          method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
          body: JSON.stringify({ filePath: newPath, content: editor.getValue(), encoding: enc.encoding, hasBOM: enc.hasBOM }),
        }).then(async (r) => {
          const d = await r.json().catch(() => ({} as any));
          if (!r.ok) { setNotice({ kind: "err", text: d.error || t("另存失败 ({status})", { status: r.status }) }); return; }
          setNotice({ kind: "ok", text: t("已另存为 {name}", { name: newPath.split(/[\\/]/).pop() || newPath }) });
          try { getCtx()?.openFile?.(newPath); } catch { /* 打开失败静默 */ }
        });
      })
      .catch((e) => setNotice({ kind: "err", text: String(e) }))
      .finally(() => setSaving(false));
  }, [filePath, meta]);

  // Ctrl+S save
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && editorRef.current) {
        e.preventDefault();
        doSave(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doSave]);

  // Ctrl+B/I markdown editing shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isMarkdown || !editorRef.current) return;
      const isCtrl = e.metaKey || e.ctrlKey;
      if (!isCtrl || (e.key.toLowerCase() !== "b" && e.key.toLowerCase() !== "i")) return;
      const editor = editorRef.current;
      const sel = editor.getSelection();
      if (!sel || sel.isEmpty()) return;
      const model = editor.getModel();
      if (!model) return;
      e.preventDefault();
      const txt = model.getValueInRange(sel);
      const wrap = e.key.toLowerCase() === "b" ? ["**", "**"] : ["*", "*"];
      const wrapped = wrap[0] + txt + wrap[1];
      editor.executeEdits("md-format", [{ range: sel, text: wrapped }]);
      editor.setSelection({
        startLineNumber: sel.startLineNumber, startColumn: sel.startColumn,
        endLineNumber: sel.startLineNumber, endColumn: sel.startColumn + wrapped.length,
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMarkdown]);

  // Markdown list continuation on Enter
  useEffect(() => {
    if (!isMarkdown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.metaKey) return;
      const editor = editorRef.current;
      if (!editor || !editor.hasTextFocus()) return;
      const model = editor.getModel();
      if (!model) return;
      const pos = editor.getPosition();
      if (!pos) return;
      const line = model.getLineContent(pos.lineNumber);
      const m = line.match(/^(\s*)([-*+]|\d+[.)])\s+/);
      if (!m) return;
      e.preventDefault();
      const prefix = m[0];
      // 空列表项（只剩前缀）→ 结束列表：删除整行内容
      if (line.trim().length <= prefix.trim().length) {
        editor.executeEdits("md-list", [{
          range: { startLineNumber: pos.lineNumber, startColumn: 1, endLineNumber: pos.lineNumber, endColumn: line.length + 1 },
          text: "",
        }]);
        editor.setPosition({ lineNumber: pos.lineNumber, column: 1 });
      } else {
        // 续新行 + 带前缀
        editor.executeEdits("md-list", [{
          range: { startLineNumber: pos.lineNumber, startColumn: line.length + 1, endLineNumber: pos.lineNumber, endColumn: line.length + 1 },
          text: "\n" + prefix,
        }]);
        editor.setPosition({ lineNumber: pos.lineNumber + 1, column: prefix.length + 1 });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMarkdown]);

  // Ctrl+Shift+S 另存为（弹编码菜单）；Alt+Shift+F 表格对齐
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const isCtrl = e.metaKey || e.ctrlKey;
      if (isCtrl && e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        setShowEnc(true); // 编码菜单含「以编码保存」区
        return;
      }
      if (!isCtrl && e.altKey && e.shiftKey && e.key.toLowerCase() === "f") {
        if (editorRef.current && isMarkdown) { e.preventDefault(); formatTable(editorRef.current); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMarkdown]);
    // 预览内 git 变更块高亮（markdown）：dmpHunks → 源码行区间传给预览 iframe（memo 稳定引用防 iframe 反复重载）
  const mdChgRanges = useMemo(() => dmpHunks
    .filter((h: any) => h.newLines > 0)
    .map((h: any) => ({ start: h.newStart, end: h.newStart + h.newLines - 1 })), [dmpHunks]);
  const chgGotoRef = useRef(0); // 定位循环游标（无需重渲染）
  const gotoMdChg = useCallback(() => {
    if (!mdChgRanges.length) return;
    chgGotoRef.current += 1;
    try { previewRef.current?.contentWindow?.postMessage({ type: "aiti-editor-chg-goto", idx: chgGotoRef.current - 1 }, "*"); } catch { /* 忽略 */ }
  }, [mdChgRanges]);

  // Markdown preview shell signature: changes here (theme / smart-click / fence renderer set)
  // require a fresh document; everything else is applied in place by __aitiMd.apply.
  const mdShellSignature = useCallback(() => {
    const dark = isDarkTheme();
    const fences = mdFenceDescriptors(dark).map((d: any) => d.lang + ":" + String((d && d.css) || "").length).join(",");
    // Ticket / document directory change the preview namespace baked into the srcdoc → rebuild.
    return (dark ? "dark" : "light") + "|" + (mdSmartEnabled() ? "smart" : "plain") + "|" + fences
      + "|" + (pathTicket || "") + "|" + previewDocDir;
  }, [pathTicket, previewDocDir]);

  useEffect(() => {
    if (previewKind !== "markdown") return;
    const ifr = previewRef.current;
    if (!ifr) return;
    const editor = editorRef.current;
    const text = editor ? editor.getValue() : (meta ? (meta.content || "") : "");
    const raw = frontmatterToFence(text);          // same normalization the srcdoc build applies
    const chg = mdChgRanges;
    const dark = isDarkTheme();
    const sig = mdShellSignature();
    const force = mdForceRef.current;
    mdForceRef.current = false;

    // Same document: silent incremental update (no iframe navigation → no flash, no scroll reset).
    const liveDoc: any = ifr.contentDocument;
    if (!force && mdShellRef.current.ready && mdShellRef.current.sig === sig
        && liveDoc && liveDoc.__aitiMd && typeof liveDoc.__aitiMd.apply === "function") {
      try {
        const r = liveDoc.__aitiMd.apply(raw, chg);
        if (r && r.ok) {
          // The card survives an update unless the anchor's source lines were inside a
          // replaced block (element identity is not reliable across an in-place patch).
          const anchor = mdPopoverAnchorRef.current;
          if (anchor && anchor.doc === liveDoc && r.changed && (r.removed || r.added)
              && r.srcFrom != null && r.srcTo != null
              && anchor.srcStart <= r.srcTo && anchor.srcEnd >= r.srcFrom) {
            closePreviewPopover();
            mdPopoverAnchorRef.current = null;
          }
          return;   // includes the no-op case (content + chg unchanged)
        }
      } catch { /* fall through to a clean rebuild */ }
    }

    // A rebuild for the same content is already in flight (e.g. the coalesced preview tick that
    // follows the forced reload) — starting another one would drop the pending scroll restore.
    if (!force && !mdShellRef.current.ready && mdBuildRef.current
        && mdBuildRef.current.sig === sig && mdBuildRef.current.text === text) return;

    // Rebuild path (first mount / shell change / force / apply failure): preserve the reading
    // position across the document swap so even a full reload does not jump to the top.
    let snap = mdPendingRestoreRef.current;
    if (!snap && liveDoc && liveDoc.__aitiMd && typeof liveDoc.__aitiMd.snapshot === "function") {
      try { snap = liveDoc.__aitiMd.snapshot(); } catch { snap = null; }
    }
    // Keep it until a document actually restores it: a superseding rebuild must inherit it.
    if (snap) mdPendingRestoreRef.current = snap;
    // 重建前先收掉预览里的弹层：srcdoc 重赋值会整体销毁 iframe 文档，弹层/监听随之消失
    // （不显式关 → msg-smart 的 state.opening 残留，下次点同段被判为 toggle 直接关闭）
    // and unregister the old document's selection container (its listener dies with the
    // document, but msg-smart's Map still holds the ref — clear it)
    const prevDoc = ifr.contentDocument;
    if (prevDoc) unregisterSelectionContainer(prevDoc);
    closePreviewPopover();
    mdPopoverAnchorRef.current = null;
    const token = ++mdShellRef.current.token;
    mdShellRef.current = { sig, ready: false, token };
    mdBuildRef.current = { sig, text };
    ifr.style.background = dark ? "#0d1117" : "#fff";  // hide the blank frame during navigation
    ifr.srcdoc = markdownPreviewHtml(text, dark, chg.length ? chg : undefined, mdSmartEnabled(), mdFenceDescriptors(dark),
      previewNsBase ? { base: previewNsBase, docDir: previewDocDir } : undefined);
    // New preview doc ready → register the selection container (msg-smart attaches pointerup
    // inside the iframe document directly: detect/read selection/render in one document — the
    // standard approach; the old five-step postMessage relay kept breaking, removed).
    ifr.addEventListener("load", () => {
      if (mdShellRef.current.token !== token) return;  // a newer rebuild superseded this one
      mdShellRef.current = { sig, ready: true, token };
      const doc = ifr.contentDocument;
      const win: any = ifr.contentWindow;
      if (doc && win) registerSelectionContainer(doc, win, previewSelectionMeta(filePath));
      mdBuildRef.current = null;
      const readyDoc: any = ifr.contentDocument;
      if (snap && readyDoc && readyDoc.__aitiMd && typeof readyDoc.__aitiMd.restore === "function") {
        try { readyDoc.__aitiMd.restore(snap); } catch { /* noop */ }
      }
      mdPendingRestoreRef.current = null;  // consumed (or superseded by a newer capture)
    }, { once: true });
  }, [viewMode, meta, previewKind, previewTick, mdChgRanges, filePath, mdShellSignature, previewNsBase, previewDocDir]);

  // 预览滚动消息 → 编辑器联动（分栏双向）
  useEffect(() => {
    if (!isMarkdown || viewMode !== "split") return;
    const onMsg = (e: MessageEvent) => {
      if (!e.data || !e.data.type || !e.data.type.startsWith("aiti-editor-scroll")) return;
      const ifr = previewRef.current;
      if (!ifr || !ifr.contentWindow || e.source !== ifr.contentWindow) return;
      const ed = editorRef.current;
      if (!ed) return;
      if (e.data.type === "aiti-editor-scroll-pct" && typeof e.data.pct === "number") {
        const sH = ed.getScrollHeight();
        const cH = ed.getLayoutInfo().height;
        scrollLockRef.current = Date.now() + 300;
        ed.setScrollTop(e.data.pct * Math.max(0, sH - cH));
        return;
      }
      if (e.data.type === "aiti-editor-scroll" && e.data.anchor) {
        // TOC/标题锚点点击：精确跳到对应源码行
        const model = ed.getModel();
        if (!model) return;
        for (let l = 1; l <= model.getLineCount(); l++) {
          const m = model.getLineContent(l).match(/^(#{1,6})\s+(.+)/);
          if (m && mdSlug(m[2].trim()) === e.data.anchor) {
            ed.revealLineInCenter(Math.max(l, 1));
            return;
          }
        }
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [isMarkdown, viewMode]);

  // Preview resource links: open local targets in the dock; an expired ticket asks for a fresh one.
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      const d = e.data;
      const ifr = previewRef.current;
      if (!d || !ifr || !ifr.contentWindow || e.source !== ifr.contentWindow) return;
      if (d.type === "aiti-editor-preview-open") {
        const href = typeof d.href === "string" ? d.href : "";
        const target = resolvePreviewPath(href, { base: "", docDir: previewDocDir }, previewFsRoot);
        if (!target) { showToast("warn", t("链接指向预览目录之外，未改道")); return; }
        try { getCtx()?.openFile?.(target, undefined, { select: true }); } catch { /* host has no openFile */ }
        return;
      }
      if (d.type === "aiti-editor-preview-ticket-expired") {
        ensureEditorTicket(filePath, previewNsRoot || undefined, true).then(setPathTicket).catch(() => { /* retried on focus */ });
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [filePath, previewNsRoot, previewDocDir, previewFsRoot, showToast]);

  // 预览 iframe 内交互 → 标记 @ 选区来源为 preview，并缓存选区文本/来源行区间
  // （后续 buildMentionRef 用缓存值：点击 @ 时 iframe 已失焦，getSelection() 常为空）
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.data && e.data.type === "aiti-editor-preview-sel"
          && e.source === (previewRef.current && previewRef.current.contentWindow)) {
        lastSelSrcRef.current = "preview";
        lastSelLocRef.current = (e.data && e.data.loc) || null;
        lastSelTextRef.current = (e.data && e.data.text) || "";
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, []);

  // In-preview click on a semantic block/code line → aiti-msg-smart popover engine (card renders
  // inside the iframe, see md-smart.ts). Selection does NOT go through here: container
  // registration (in the srcdoc effect) lets msg-smart attach pointerup inside the iframe itself.
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      const d = e.data;
      const ifr = previewRef.current;
      if (!d || d.type !== "aiti-editor-preview-click") return;
      if (!ifr || !ifr.contentWindow || e.source !== ifr.contentWindow) return;
      const api = getPopover();
      if (!api) return; // msg-smart 未装/禁用 → 静默降级，预览照常
      const info = previewClickInfo(d, {
        doc: ifr.contentDocument,
        win: ifr.contentWindow,
        filePath,
      });
      if (info) {
        mdPopoverAnchorRef.current = {
          srcStart: Number(d.srcStart) || 0,
          srcEnd: Number(d.srcEnd) || 0,
          doc: ifr.contentDocument,
        };
        api.open(info);
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [filePath]);

  // 离开预览/卸载时收掉弹层（视图切换后 iframe 不在，残留 state 会让下次点击被判 toggle）
  useEffect(() => () => { closePreviewPopover(); }, []);
  useEffect(() => {
    if (!(isMarkdown && (viewMode === "preview" || viewMode === "split"))) closePreviewPopover();
  }, [isMarkdown, viewMode]);

  // 显式撑满 preview iframe（CSS 环境兜底）
  useEffect(() => {
    const fit = () => {
      const wrap = previewWrapRef.current;
      const ifr = previewRef.current;
      if (!wrap || !ifr) return;
      const r = wrap.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) { ifr.style.width = r.width + "px"; ifr.style.height = r.height + "px"; }
    };
    fit();
    window.addEventListener("resize", fit);
    let ro: any = null;
    if (typeof ResizeObserver !== "undefined" && previewWrapRef.current) {
      ro = new ResizeObserver(fit); ro.observe(previewWrapRef.current);
    }
    return () => { window.removeEventListener("resize", fit); if (ro) ro.disconnect(); };
  }, [viewMode, isMarkdown, previewTick]);

  // 模式切换后强制 Monaco resize（含 diff 视图退出后编辑器重排）
  useEffect(() => { editorRef.current?.layout(); }, [viewMode, canPreview, gitState.diffActive]);

  // ── AI Inline 编辑：选区跟踪 + 浮动弹窗 ──
  const [aiPop, setAiPop] = useState<any>(null);
  const [selText, setSelText] = useState("");
  const [editorTick, setEditorTick] = useState(0); // 编辑器实例版本（重建后重挂选区监听）

  // 最新视图变更行标注（VSCode 风格）：绿色行号槽条 + 浅底色 + 概览标尺；
  // diff 视图期间编辑器隐藏不画（切回最新自动恢复）。依赖 editorTick：编辑器重建后重挂
  const chgCollRef = useRef<any>(null); // { ed, coll }
  useEffect(() => {
    if (document.getElementById("aiti-editor-chg-css")) return;
    const s = document.createElement("style");
    s.id = "aiti-editor-chg-css";
    s.textContent = ".aiti-ed-chg-bar{background:var(--ok, #22c55e);width:3px!important;border-radius:2px;margin-left:3px;}"
      + ".aiti-ed-chg-line{background:color-mix(in srgb, var(--ok, #22c55e) 8%, transparent)!important;}";
    document.head.appendChild(s);
  }, []);
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || typeof ed.createDecorationsCollection !== "function") return;
    const deco: any[] = [];
    if (gitHasDelta && !gitState.diffActive) {
      const model = ed.getModel();
      const max = model ? model.getLineCount() : 0;
      for (const hk of dmpHunks) {
        const start = Math.max(1, hk.newStart);
        const end = Math.min(max, hk.newStart + Math.max(0, hk.newLines - 1));
        if (end < start) continue; // 纯删除块（新侧无行）不标
        deco.push({
          range: { startLineNumber: start, startColumn: 1, endLineNumber: end, endColumn: 1 },
          options: {
            isWholeLine: true,
            className: "aiti-ed-chg-line",
            linesDecorationsClassName: "aiti-ed-chg-bar",
            overviewRuler: { color: "color-mix(in srgb, var(--ok, #22c55e) 70%, transparent)", position: ((window as any).monaco && (window as any).monaco.editor && (window as any).monaco.editor.OverviewRulerLane.Full) || 7 },
          },
        });
      }
    }
    // 编辑器重建（切文件/重挂）后旧 collection 失效 → 重建
    if (!chgCollRef.current || chgCollRef.current.ed !== ed) {
      chgCollRef.current = { ed, coll: ed.createDecorationsCollection() };
    }
    chgCollRef.current.coll.set(deco);
  }, [dmpHunks, gitHasDelta, gitState.diffActive, editorTick]);
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const dispose = editor.onDidChangeCursorSelection((e: any) => {
      lastSelSrcRef.current = "monaco";
      const sel = e.selection;
      if (!sel || sel.isEmpty()) { setAiPop(null); setSelText(""); return; }
      const model = editor.getModel();
      if (!model) return;
      const txt = model.getValueInRange(sel);
      if (!txt || txt.length > 8000) { setAiPop(null); setSelText(""); return; }
      setSelText(txt);
      // 计算弹窗位置（基于编辑器可视区域）
      const pos = editor.getScrolledVisiblePosition({ lineNumber: sel.startLineNumber, column: sel.startColumn });
      if (pos) setAiPop({ top: Math.max(0, pos.top - 36), left: pos.left });
    });
    return () => dispose.dispose();
  }, [status.phase, editorTick]);

  const lineNum = editorRef.current?.getSelection()?.startLineNumber;
  // 独立 viewer 窗口（__aitiViewerStandalone，viewer 页打标）：本窗无聊天面，composer 类动作
  // postMessage 回 opener（主面板 AppShell 接收端）执行。无 opener（复制链接新开）返回 false。
  const forwardComposer = (action: string, text: string): boolean => {
    try {
      if (!(window as any).__aitiViewerStandalone) return false;
      const opener = window.opener as Window | null;
      if (!opener || opener.closed) return false;
      opener.postMessage({ source: "aiti-viewer", type: "composer", action, text, cwd }, location.origin);
      return true;
    } catch { return false; }
  };
  // 写 pending composer 预填文本并切新建会话页（宿主 ChatInput 挂载后消费插入，不自动发送）；
  // cwd 缺省回退到文件所在目录，保证新建会话页有项目上下文；独立窗口则转发回主面板执行
  // 不随便切 CWD：目标文件在当前 CWD 或其关注路径（git-trace watchPaths）内 → 保持当前；
  // 只在目标属于别的仓库时才切过去（doc-center 同款判定，见 docs/pi-web-at-new-session-cwd-plan.md；
  // 能力收口 session-manager.mention 服务，缺席降级 _shared 同源实现）
  const sendToNewSession = async (text: string) => {
    if (forwardComposer("newSession", text)) return;
    if ((window as any).__aitiViewerStandalone) {
      showToast("err", t("主面板已关闭，无法写入输入框"));
      return;
    }
    const dir = filePath.slice(0, filePath.lastIndexOf("/"));
    await openNewSessionWithExtSvc({ text, targetDir: dir, targetPath: filePath, currentCwd: cwd, apiUrl, extSvc });
  };
  // 立即发送类 AI 动作（解释）：选区组装成代码块 steer 到当前会话；独立窗口转发主面板
  const aiAction = (prompt: string) => {
    if (!selText) return;
    const msg = prompt + "\n```" + language + "\n" + selText + "\n```\nFile: " + filePath + (lineNum ? " line " + lineNum : "");
    if (forwardComposer("steer", msg)) {
      // 独立窗口：转发主面板对当前会话 steer
    } else if ((window as any).__aitiViewerStandalone) {
      showToast("err", t("主面板已关闭，无法发送"));
    } else {
      getCtx()?.sendChatMessage?.(msg, "steer");
    }
    setAiPop(null);
  };
  // 仅插入不发送类 AI 动作（重构）：prompt+选区写入当前会话输入框，用户自主决定是否发送；
  // 独立窗口转发主面板 append 动作；无输入框能力时退化为剪贴板复制
  const aiInsert = (prompt: string) => {
    if (!selText) return;
    const msg = prompt + "\n```" + language + "\n" + selText + "\n```\nFile: " + filePath + (lineNum ? " line " + lineNum : "");
    if (forwardComposer("append", msg)) {
      // 独立窗口：已转发主面板插入当前输入框
    } else if ((window as any).__aitiViewerStandalone) {
      showToast("err", t("主面板已关闭，无法写入输入框"));
    } else if (typeof getCtx()?.appendText === "function") {
      getCtx()!.appendText(msg + " ");
      showToast("ok", t("已插入输入框，未发送"));
    } else {
      navigator.clipboard.writeText(msg).then(() => showToast("ok", t("已复制到剪贴板"))).catch(() => showToast("err", t(t("写入剪贴板失败"))));
    }
    setAiPop(null);
  };

  const isReadOnly = isBinaryView
    ? true
    : (openMode !== "edit" || (meta ? meta.size > limitB.readonlyBytes : false));
  const deferredMode = isDeferredMode(openMode);
  // Read-only first paint: the buffer is here, Monaco may not be. Skipped whenever another
  // surface owns the pane (preview / diff / binary / third-party provider).
  const plainVisible = status.phase === "ready" && !monacoReady && !isBinaryView
    && !deferredMode && !thirdParty && !gitState.diffActive
    && !(canPreview && viewMode === "preview")
    && typeof (meta && meta.content) === "string" && (meta.content as string).length > 0;
  const plainView = useMemo(() => {
    if (!plainVisible) return null;
    let lang = language || "plaintext";
    try {
      const det = detectLanguage(filePath);
      if (det && det !== "plaintext") lang = det;
    } catch { /* keep meta language */ }
    return { ...plainSlice(String(meta.content)), wrap: lang === "markdown" };
  }, [plainVisible, meta, filePath, language]);
  // Line count for the info card / status bar. In editor modes it comes from the memoized
  // content; in deferred modes from the server (async, chunked).
  const contentLineCount = useMemo(() => (meta && meta.content ? countTextLines(String(meta.content)) : null), [meta && meta.content]);
  const displayLineCount = lineCount != null ? lineCount : contentLineCount;
  const mentionRange = (a: number, b: number) => {
    const ref = "\u0040" + filePath + (a ? (a === b ? "#L" + a : "#L" + a + "-L" + b) : "");
    try {
      if (typeof getCtx()?.appendText === "function") { getCtx()!.appendText(ref + " "); showToast("ok", t("已插入引用")); }
      else navigator.clipboard.writeText(ref).catch(() => {});
    } catch (e) { showToast("err", String(e)); }
  };
  // Explicit escape hatch from the info card: load the file read-only into Monaco (never cached).
  const openInEditorNow = useCallback((force?: boolean) => {
    const st = statInfo;
    if (!st) return;
    const u = new URLSearchParams({ encoding: openEncoding });
    if (force) u.set("force", "1");
    setOpeningEditor(true);
    api("/raw?filePath=" + encodeURIComponent(filePath) + "&" + u.toString())
      .then((r) => r.json())
      .then((d) => {
        if (d.error) { setNotice({ kind: "warn", text: d.error }); return; }
        const content = String(d.content || "");
        setOpenMode("readonly");
        setViewerOpen(false);
        initialContentRef.current = content;
        baseMtimeRef.current = st.mtimeMs;
        diskSigRef.current = { mtimeMs: st.mtimeMs, size: Number(d.size) || st.size };
        setMeta({ language, size: Number(d.size) || st.size, mtimeMs: st.mtimeMs, content, encoding: d.encoding || "utf-8", hasBOM: d.hasBOM === true });
        setDirty(false);
        (window as any).__aitiEditor._setDirty(filePath, false);
        if (force) setNotice({ kind: "warn", text: t("已按你的选择强制打开（大文件，可能较卡）") });
      })
      .catch((e) => setNotice({ kind: "warn", text: String(e) }))
      .finally(() => setOpeningEditor(false));
  }, [statInfo, filePath, openEncoding, language]);
  const cardSize = (statInfo && statInfo.size) || (meta && meta.size) || 0;

  // Export functions
  const fileName = filePath.split(/[\\/]/).pop() || "export";
  function doExportHtml(): void {
    const content = editorRef.current ? editorRef.current.getValue() : (meta ? meta.content : "");
    if (!content) return;
    markdownRenderHtml(content, isDarkTheme(), fileName).then((html) => {
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = (filePath.split(/[\\/]/).pop() || "export") + ".html";
      a.click(); URL.revokeObjectURL(url);
    }).catch(() => {});
  }
  function doExportDocx(): void {
    const content = editorRef.current ? editorRef.current.getValue() : (meta ? meta.content : "");
    if (!content) return;
    // Resolve relative images through the same preview namespace the PDF export uses,
    // anchored at the document directory (Word embeds the images into the file).
    // CORS-blocked remote images fall back to the host's /fetch-image route; mermaid
    // fences are rendered to PNG through the self-hosted vendor bundle.
    ensureEditorTicket(filePath, previewNsRoot || undefined, true)
      .then((tk) => {
        const root = absPreviewBase(previewBasePath(editorBase(), tk), location.href);
        return markdownToDocxBlob(content, {
          imageBase: root ? previewDocBase(root, previewDocDir) : null,
          imageProxyUrl: editorBase() + "/fetch-image",
          mermaidAdapter: (code) => renderMermaidForDocx(code, false),
        });
      })
      .then(({ blob, failedImages, failedMermaid }) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = fileName.replace(/\.[^.]+$/, "") + ".docx";
        a.click();
        URL.revokeObjectURL(url);
        const problems: string[] = [];
        if (failedImages.length) problems.push(t("{n} 张图片未能嵌入", { n: failedImages.length }));
        if (failedMermaid) problems.push(t("{n} 个 Mermaid 图未能渲染", { n: failedMermaid }));
        if (problems.length) showToast("warn", problems.join("；"));
      })
      .catch((e) => showToast("err", t("导出 Word 失败：{msg}", { msg: String(e) })));
  }
  // ── Word import: pick → convert → preview → save/open or hand to the chat for AI cleanup ──
  function openImportWord(): void {
    importInputRef.current?.click();
  }
  async function onImportWordFile(e: any): Promise<void> {
    const file = e?.target?.files?.[0];
    if (e?.target) e.target.value = ""; // allow re-picking the same file
    if (!file) return;
    setImportBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { docxToMarkdown } = await import("@aiti-ai/ext-shared/docx-to-markdown");
      const stem = String(file.name || "document").replace(/\.docx$/i, "");
      const imageDir = stem + ".assets";
      const r = await docxToMarkdown(bytes, { imageDir });
      const dir = filePath.slice(0, Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"))) || ".";
      setImportWord({ fileName: file.name, imageDir, markdown: r.markdown, images: r.images, warnings: r.warnings, targetPath: dir + "/" + stem + ".md", sourceBytes: bytes, aiRepair: false });
    } catch (err) {
      showToast("err", String(err));
    } finally {
      setImportBusy(false);
    }
  }
  async function saveImportedWord(): Promise<void> {
    const imp = importWord;
    if (!imp || importBusy) return;
    setImportBusy(true);
    try {
      const target = String(imp.targetPath || "").trim();
      if (!/\.md$/i.test(target)) throw new Error(t("目标文件必须以 .md 结尾"));
      const cut = Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\"));
      // A bare file name lands in the directory of the file the import started from.
      const dir = cut >= 0 ? target.slice(0, cut)
        : (filePath.slice(0, Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"))) || ".");
      const stem = (target.slice(cut + 1) || "import").replace(/\.md$/i, "");
      const assetDir = stem + ".assets";
      // Never clobber an existing document silently (assets are covered by the same answer).
      const stat = await api("/stat?filePath=" + encodeURIComponent(target)).then((r) => r.json()).catch(() => null);
      if (stat && stat.ok && !(await uiConfirm({ message: t("目标文件已存在：\n{p}\n覆盖？", { p: target }), danger: true }))) return;
      const markdown = imp.markdown.split(imp.imageDir + "/").join(assetDir + "/");
      for (const img of imp.images) {
        const r = await api("/save-binary", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ filePath: dir + "/" + assetDir + "/" + img.name, cwd: cwd || undefined, dataBase64: bytesToBase64(img.bytes) }),
        });
        if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as any).error || ("save-binary " + r.status));
      }
      const r = await api("/save-binary", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ filePath: target, cwd: cwd || undefined, dataBase64: bytesToBase64(new TextEncoder().encode(markdown)) }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((d as any).error || ("save " + r.status));
      let sourcePath = "";
      if (imp.aiRepair) {
        sourcePath = dir + "/" + stem + ".source.docx";
        const sr = await api("/save-binary", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ filePath: sourcePath, cwd: cwd || undefined, dataBase64: bytesToBase64(imp.sourceBytes) }),
        });
        if (!sr.ok) throw new Error(((await sr.json().catch(() => ({}))) as any).error || ("save source " + sr.status));
      }
      setImportWord(null);
      showToast("ok", t("已保存并打开"));
      try { getCtx()?.openFile?.(target); } catch { /* host without openFile */ }
      if (sourcePath) {
        const prompt = t("请对比修复：第一个文件是原始 Word 文档，第二个文件是由它导出的 Markdown。按 aiti-editor 的 docx-roundtrip skill（skills/docx-roundtrip/SKILL.md）检查标题层级、表格、列表、脚注、公式（OMML → LaTeX）和代码块语言；不要改动事实内容，只输出修复后的 Markdown。");
        getCtx()?.appendText?.("@" + sourcePath + " @" + target + "\n" + prompt + "\n");
        showToast("ok", t("AI 修复请求已发到聊天输入框"));
      }
    } catch (err) {
      showToast("err", String(err));
    } finally {
      setImportBusy(false);
    }
  }
  function aiOptimizeImportedWord(): void {
    const imp = importWord;
    if (!imp) return;
    const ctx = getCtx();
    if (typeof ctx?.appendText !== "function") { showToast("err", t("当前窗口不支持发送到聊天输入框")); return; }
    const instruction = t("请优化这段由 Word 转换得到的 Markdown：修复标题层级、表格、列表与脚注；把丢失的公式按上下文补成 LaTeX；不要改动事实内容。只输出优化后的 Markdown。");
    // Outer fence must outlast any backtick run inside the document (CommonMark rule).
    const longest = [...imp.markdown.matchAll(/^ {0,3}(`+)/gm)].reduce((n, m) => Math.max(n, m[1].length), 2);
    const fence = "`".repeat(Math.max(3, longest + 1));
    ctx.appendText(instruction + "\n\n" + fence + "markdown\n" + imp.markdown + "\n" + fence + "\n");
    setImportWord(null);
    showToast("ok", t("已发送到聊天输入框"));
  }
  function doExportPdf(): void {
    const content = editorRef.current ? editorRef.current.getValue() : (meta ? meta.content : "");
    if (!content) return;
    // Print document resources: while the popup is still inside pi-web, rewrite its
    // relative references through the preview namespace and wait for images to settle
    // (about:blank has no base URL, and printing before images load drops them).
    // The downloaded HTML export keeps the author's original relative paths (plan section 7).
    const nsPromise = ensureEditorTicket(filePath, previewNsRoot || undefined)
      .then((tk) => {
        const base = absPreviewBase(previewBasePath(editorBase(), tk), location.href);
        return base ? { base, docDir: previewDocDir } : null;
      })
      .catch(() => null);
    Promise.all([markdownRenderHtml(content, isDarkTheme(), fileName), nsPromise]).then(([html, ns]) => {
      const w = window.open("", "_blank", "width=1000,height=800");
      if (w) {
        const started = Date.now();
        w.document.open();
        w.document.write(html);
        w.document.close();
        preparePrintDocument(w.document, ns).then(() => {
          // Keep the original 600ms grace for async blocks (mermaid) on top of image readiness.
          const wait = Math.max(0, 600 - (Date.now() - started));
          setTimeout(() => {
            try { if (!w.closed) { w.focus(); w.print(); } } catch { /* popup closed by user */ }
          }, wait);
        });
      } else {
        // 弹窗被拦截：退化为下载 .html
        const blob = new Blob([html], { type: "text/html;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url; a.download = fileName + ".html";
        a.click(); URL.revokeObjectURL(url);
      }
    }).catch(() => {});
  }

  const T: Record<string, any> = {
    bar: { display: "flex", alignItems: "center", gap: 8, padding: "5px 12px",
      borderBottom: "1px solid var(--border,#e0e0e0)", fontSize: 11,
      color: "var(--text-dim,#666)", background: "var(--bg,#fff)", flexShrink: 0 },
    path: { fontFamily: "var(--font-mono, ui-monospace, monospace)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    btn: { display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 10px",
      border: "1px solid var(--border,#d0d0d0)", borderRadius: 7, cursor: "pointer",
      background: "var(--bg-selected,#eef2ff)", color: "var(--text,#1a1a1a)",
      fontSize: 11, fontWeight: 500, fontFamily: "inherit" },
  };
  T.btnD = { ...T.btn, opacity: 0.5, cursor: "not-allowed", background: "var(--bg,#fff)" };

  // markdown 模式切换：交给 FileToolbar 的 modes（普通宽度内联 tabs，很小屏自动变下拉，见 file-toolbar.tsx）
  // 在独立窗口打开（pi-web /viewer：只含文件查看器的浏览器窗口）。
  // 换票+ready 握手+窗口尺寸全部收敛在 _shared/open-viewer-window（aiti-editor 与 aiti-folder 同用）。
  const openInNewWindow = () => {
    openViewerWindow(apiUrl, { path: filePath, kind: "file", cwd });
  };

  // 文件操作
  const copyPath = () => {
    const text = filePath;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => setNotice({ kind: "ok", text: t("已复制路径") })).catch(() => setNotice({ kind: "err", text: t("复制失败") }));
    } else {
      const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand("copy"); ta.remove(); setNotice({ kind: "ok", text: t("已复制路径") });
    }
  };
  // 复制内容（⋯ 菜单项，仅文本视图）：把当前文件全部文本写入剪贴板。
  // 上限 1MB（与服务端 MAX_EDIT_BYTES 同档）：过大的字符串既拖慢页面又易撑爆目标应用，直接拒绝。
  const COPY_CONTENT_LIMIT = 1024 * 1024;
  const copyContent = () => {
    const content = editorRef.current ? editorRef.current.getValue() : (meta ? meta.content : "");
    if (content == null) { setNotice({ kind: "err", text: t("内容未加载") }); return; }
    if (content.length > COPY_CONTENT_LIMIT) { setNotice({ kind: "err", text: t("内容太大，无法复制（超过 1MB）") }); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(content).then(() => setNotice({ kind: "ok", text: t("已复制内容") })).catch(() => setNotice({ kind: "err", text: t("复制失败") }));
    } else {
      const ta = document.createElement("textarea"); ta.value = content; document.body.appendChild(ta); ta.select();
      document.execCommand("copy"); ta.remove(); setNotice({ kind: "ok", text: t("已复制内容") });
    }
  };
  // 打开终端：独立查看窗（无 aiti-cmd 面板）→ postMessage 请主窗口（opener）代开，等回执；
  // 主窗口本地有 __aitiCmd.openShell 直接用（CWD=当前文件父目录）；都没有回退服务端端点。
  const openTerminal = () => {
    const parentDir = filePath.slice(0, filePath.lastIndexOf("/")) || "/";
    const openerWin: any = (window as any).opener;
    if (openerWin && !openerWin.closed) {
      const reqId = "ot-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
      const onMsg = (ev: MessageEvent) => {
        if (ev.origin !== location.origin || ev.source !== openerWin) return;
        const m: any = ev.data;
        if (!m || m.source !== "aiti-cmd" || m.type !== "open-shell-result" || m.reqId !== reqId) return;
        window.removeEventListener("message", onMsg);
        if (!m.ok) setNotice({ kind: "err", text: m.error || t("创建终端失败") });
      };
      window.addEventListener("message", onMsg);
      try {
        openerWin.postMessage({ source: "aiti-ext", type: "open-shell", reqId, cwd: parentDir, name: filePath.split(/[\\/]/).pop() || "bash" }, location.origin);
      } catch (e:any) {
        window.removeEventListener("message", onMsg);
        setNotice({ kind: "err", text: e && e.message ? e.message : String(e) });
        return;
      }
      setTimeout(() => {
        window.removeEventListener("message", onMsg);
        setNotice({ kind: "err", text: t("主窗口未响应（aiti-cmd 未启用？）") });
      }, 4000);
      return;
    }
    const bridge = (window as any).__aitiCmd;
    if (bridge && typeof bridge.openShell === "function") {
      bridge.openShell(parentDir, filePath.split(/[\\/]/).pop() || "bash")
        .then((r: any) => { if (!r || !r.ok) setNotice({ kind: "err", text: (r && r.error) || t("创建终端失败") }); });
      return;
    }
    fetch(apiUrl("/api/extensions/aiti-folder/open-terminal"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: filePath }) })
      .then(async (r) => {
        const d = await r.json().catch(() => ({} as any));
        if (!r.ok || !d.ok) setNotice({ kind: "err", text: d.error || t("打开终端失败 ({status})", { status: r.status }) });
      })
      .catch((e) => setNotice({ kind: "err", text: String(e) }));
  };
  const doRename = async () => {
    const oldName = filePath.split(/[\\/]/).pop() || "";
    const newName = await uiPrompt({ message: t("输入新文件名"), value: oldName });
    if (!newName || newName === oldName) return;
    setSaving(true);
    api("/rename", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ filePath, newName }) })
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) { setNotice({ kind: "err", text: d.error || t("重命名失败") }); return; }
        setNotice({ kind: "ok", text: t("已重命名为 {name}", { name: newName }) });
        getCtx()?.openFile?.(d.newPath || (filePath.slice(0, filePath.lastIndexOf("/") + 1) + newName), newName);
      })
      .finally(() => setSaving(false));
  };
  // 移动到：弹 MoveToDialog（两级选择 workspace → 目录）；成功后 openFile 打开新路径并提示
  const [moveOpen, setMoveOpen] = useState(false);
  const doMove = () => { setMoveOpen(true); };
  const onMoveDone = (newPath: string) => {
    setMoveOpen(false);
    const name = newPath.split(/[\\/]/).pop() || "";
    setNotice({ kind: "ok", text: t("已移动到 {name} → {dir}", { name: filePath.split(/[\\/]/).pop() || "", dir: newPath.slice(0, newPath.lastIndexOf("/")) }) });
    // 打开新路径（新内容由 openFile 重新加载；与重命名行为一致）
    getCtx()?.openFile?.(newPath, name);
  };
  // 在目录打开：打开父目录 folder tab 并派发定位事件
  const openDir = () => {
    const dir = filePath.slice(0, filePath.lastIndexOf("/"));
    getCtx()?.openFolder?.(dir);
    const detail = { root: dir, target: filePath };
    try {
      window.dispatchEvent(new CustomEvent("pi-web:folder-reveal", { detail }));
      (window as any).__piFolderRevealLast = { ...detail, ts: Date.now() };
    } catch { /* 忽略写入失败 */ }
  };
  // Open in the OS file manager: the browser cannot raise that window, only the server can.
  // Reuse aiti-folder's endpoint (the same cross-extension fallback channel as openTerminal;
  // the host's /api/open-in-explorer gates on a loopback Host and answers 403 behind the
  // reverse proxy): a directory opens itself, an entry opens selected in its folder.
  const openInFileManager = () => {
    fetch(apiUrl("/api/extensions/aiti-folder/open-in-file-manager"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: filePath }) })
      .then(async (r) => {
        const d = await r.json().catch(() => ({} as any));
        if (!r.ok || !d.ok) setNotice({ kind: "err", text: d.error || t("打开文件管理器失败 ({status})", { status: r.status }) });
      })
      .catch((e) => setNotice({ kind: "err", text: String(e) }));
  };
  // Download: force a fresh ticket, then hit the same-origin file endpoint (download=1 →
  // attachment). Tickets are dropped wholesale on extension reload, so a cached one makes the
  // download 403; mobile browsers that ignore a[download] still save the file via the header.
  const doDownload = () => {
    const name = filePath.split(/[\\/]/).pop() || "download";
    ensureEditorTicket(filePath, namespaceRootOf(filePath, cwd || "") || undefined, true)
      .then((tk) => {
        const a = document.createElement("a");
        a.href = editorBase() + "/t/" + tk + "/file?download=1";
        a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
      })
      .catch((e) => setNotice({ kind: "err", text: t("下载失败: {err}", { err: String((e && e.message) || e) }) }));
  };
  // @ 提及：构造 @ 引用串（选中区/预览选区/光标行定位）。
  // 返回 { ref, selOut, clip }：selOut=随引用带走的选中文本（预览态）；clip=需进剪贴板的选中文本（非预览态）
  const buildMentionRef = (): { ref: string; selOut: string; clip: string } => {
    let ref = "";
    let selOut = "";
    let clip = "";
    const ed = editorRef.current;
    // @ 用完整路径（AI 才能定位文件）；basename 仅提示用
    const fp = filePath;
    const inPrev = isMarkdown && (viewMode === "preview" || viewMode === "split");
    const usePreviewSel = inPrev && lastSelSrcRef.current === "preview";
    if (usePreviewSel && previewRef.current && previewRef.current.contentWindow
        && typeof previewRef.current.contentWindow.getSelection === "function") {
      // 选区文本/行区间优先用 mouseup 时捕获的缓存值（点击 @ 时 iframe 焦点已丢）；
      // 只有缓存仍为空才现读 iframe（sourceLinesForText 文本反推作兜底）
      let wt = (lastSelTextRef.current || "").trim();
      if (!wt) {
        const ws = previewRef.current.contentWindow.getSelection();
        wt = (ws && ws.toString ? ws.toString() : "").trim();
      }
      if (wt) {
        const source = (ed && typeof ed.getValue === "function") ? ed.getValue() : (meta ? meta.content : "");
        const loc = lastSelLocRef.current || sourceLinesForText(source || "", wt);
        selOut = wt;
        ref = "\u0040" + fp + (loc ? (loc.start === loc.end ? "#L" + loc.start : "#L" + loc.start + "-L" + loc.end) : "");
      } else {
        ref = "\u0040" + fp;
      }
    } else if (ed) {
      const sel = ed.getSelection();
      const m = ed.getModel();
      if (sel && !sel.isEmpty() && m && viewMode !== "preview") {
        const start = sel.startLineNumber;
        const end = sel.endLineNumber;
        const selText = m.getValueInRange(sel);
        ref = start === end ? "\u0040" + fp + "#L" + start
          : "\u0040" + fp + "#L" + start + "-L" + end;
        if (inPrev) {
          selOut = selText;
        } else {
          clip = selText;
        }
      } else {
        const pos = ed.getPosition && ed.getPosition();
        ref = "\u0040" + fp + (pos && pos.lineNumber ? "#L" + pos.lineNumber : "");
      }
    } else {
      ref = "\u0040" + fp;
    }
    return { ref, selOut, clip };
  };
  // @ 提及：选中文本/光标行写聊天输入框（无编辑器的二进制视图自动退化为整文件引用）
  const doMention = () => {
    try {
      const { ref, selOut, clip } = buildMentionRef();
      const fbase = filePath.split(/[\\/]/).pop();
      if (clip && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(clip).catch(() => {});
      }
      const out = selOut ? (ref + " " + selOut) : ref;
      if (typeof getCtx()?.appendText === "function") {
        getCtx()!.appendText(out + " ");
        showToast("ok", "\u5DF2\u63D2\u5165 @" + fbase);
      } else {
        navigator.clipboard.writeText(out).then(() => showToast("ok", "\u5DF2\u590D\u5236 " + out)).catch(() => showToast("err", "\u5199\u5165\u526A\u8D34\u677F\u5931\u8D25"));
      }
    } catch (e) { showToast("err", String(e)); }
  };
  // @ 到新会话：同款 @ 引用写 pending composer 预填文本，再切新建会话页
  // （收口 _shared/openNewSession——pendingComposer + pi-web:new-session；宿主 ChatInput 挂载后消费插入，不自动发送）
  const doMentionNewSession = () => {
    try {
      const { ref, selOut } = buildMentionRef();
      const out = selOut ? (ref + " " + selOut) : ref;
      sendToNewSession(out + " ");
      showToast("ok", "\u5DF2\u5728\u65B0\u4F1A\u8BDD\u63D2\u5165 @" + (filePath.split(/[\\/]/).pop() || ""));
    } catch (e) { showToast("err", String(e)); }
  };

  // 文件信息弹窗（⋯ 菜单「文件信息」）：现拉 /stat 取大小/修改时间，叠加 meta 的类型/编码/行数
  const [fileInfo, setFileInfo] = useState<any>(null);
  const doFileInfo = () => {
    setFileInfo({ loading: true, size: meta ? meta.size : 0, mtimeMs: 0 });
    api("/stat?filePath=" + encodeURIComponent(filePath))
      .then((r) => r.json())
      .then((m) => { setFileInfo(m && m.ok ? { size: m.size, mtimeMs: m.mtimeMs } : { size: meta ? meta.size : 0, mtimeMs: 0 }); })
      .catch(() => setFileInfo({ size: meta ? meta.size : 0, mtimeMs: 0 }));
  };
  const binaryTypeLabel = (({ image: t("图片"), video: t("视频"), audio: t("音频"), pdf: "PDF", archive: t("压缩包") } as Record<string, string>)[fileType] || t("文件"));
  const fmtTime = (ms: any) => { try { return ms ? new Date(ms).toLocaleString() : "—"; } catch { return "—"; } };
  const infoRow = (k: string, v: any, mono?: boolean) => (
    <div key={k} style={{ display: "flex", gap: 10, alignItems: "baseline" }}>
      <span style={{ flexShrink: 0, width: 62, color: "var(--text-dim,#888)" }}>{k}</span>
      <span style={{ flex: 1, minWidth: 0, wordBreak: "break-all", fontFamily: mono ? "var(--font-mono,ui-monospace,monospace)" : undefined }}>{v}</span>
    </div>
  );
  // 目录行可点击：点击打开对应目录（复用在目录打开的 openFolder + folder-reveal 链路）
  const parentDir = filePath.slice(0, filePath.lastIndexOf("/")) || "/";
  const infoRowDir = () => (
    <div key="dir" style={{ display: "flex", gap: 10, alignItems: "baseline" }}>
      <span style={{ flexShrink: 0, width: 62, color: "var(--text-dim,#888)" }}>{t("目录")}</span>
      <button type="button" title={t("点击打开该目录")} onClick={() => { setFileInfo(null); openDir(); }}
        style={{ flex: 1, minWidth: 0, wordBreak: "break-all", textAlign: "left", padding: 0, border: "none", background: "transparent", cursor: "pointer",
          color: "var(--accent,#4f8ef7)", fontFamily: "var(--font-mono,ui-monospace,monospace)", textDecoration: "underline", textDecorationStyle: "dotted", textUnderlineOffset: 3 }}>{parentDir}</button>
    </div>
  );
  const fileInfoModal = fileInfo ? (
    <div onClick={(e) => { if (e.target === e.currentTarget) setFileInfo(null); }}
      style={{ position: "fixed", inset: 0, zIndex: 800, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.35)" }}>
      <div style={{ width: 400, maxWidth: "92vw", padding: "16px 18px", borderRadius: 12, background: "var(--bg,#fff)", border: "1px solid var(--border,#ddd)", boxShadow: "0 12px 40px rgba(0,0,0,0.25)", fontSize: 13 }}>
        <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 10 }}>{t("文件信息")}</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 7, fontSize: 12 }}>
          {infoRow(t("文件名"), filePath.split(/[\\/]/).pop() || "—", true)}
          {infoRowDir()}
          {infoRow(t("类型"), isBinaryView ? binaryTypeLabel : language)}
          {infoRow(t("大小"), formatSize(fileInfo.size || 0))}
          {infoRow(t("修改时间"), fmtTime(fileInfo.mtimeMs))}
          {!isBinaryView && infoRow(t("编码"), meta ? encDisplay(meta.encoding, meta.hasBOM) : "UTF-8", true)}
          {!isBinaryView && displayLineCount != null && infoRow(t("行数"), String(displayLineCount))}
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
          <button type="button" onClick={() => setFileInfo(null)} style={T.btn}>{t("关闭")}</button>
        </div>
      </div>
    </div>
  ) : null;

  // ── 公共顶栏（file-toolbar.tsx）：文本/二进制视图共用同一套能力 ──
  const navProps = { siblings, index: sibIndex, insertPos: navIndex, onStep: stepSibling };

  // git change controls: badge + 3 render modes + an orthogonal outline toggle.
  const gitCurrentText = editorRef.current ? editorRef.current.getValue() : (meta ? meta.content : "");
  const gitEolLabel = (kind: string) => kind === "crlf" ? "CRLF" : kind === "lf" ? "LF" : kind === "mixed" ? "mixed" : "—";
  const gitCounts = pickDiffCounts({
    hunks: dmpHunks as any,
    dmpComputed,
    numstat: gitInfo && (typeof gitInfo.adds === "number" || typeof gitInfo.dels === "number")
      ? { adds: gitInfo.adds ?? null, dels: gitInfo.dels ?? null }
      : null,
  });
  const gitCountText = gitCounts.adds != null ? "+" + gitCounts.adds + " −" + (gitCounts.dels || 0) : "";
  const gitDiagnostic = gitBase && !gitBase.error
    ? t("基线 {ref}（{eol} · {lines} 行 · {bytes}B）· 工作区 {weol} · {wlines} 行", {
        ref: "HEAD",
        eol: gitEolLabel(gitBase.baselineEol || detectEolKind(gitBase.original || "")),
        lines: gitBase.baselineLines ?? countLines(gitBase.original || ""),
        bytes: gitBase.baselineBytes ?? 0,
        weol: gitEolLabel(gitInfo?.worktreeEol || detectEolKind(gitCurrentText)),
        wlines: countLines(gitCurrentText),
      })
    : "";
  const gitBadgeTone = gitIsNewFile ? "new" : (eolOnly && dmpComputed ? "eol" : "change");
  // Badge tone shared by the full cluster and the compact one-icon entry (new=green, eol=dim,
  // change=purple) + the status label both titles use.
  const gitTone = gitBadgeTone === "new"
    ? { color: "#16a34a", border: "rgba(22,163,74,.35)", bg: "rgba(22,163,74,.12)" }
    : gitBadgeTone === "eol"
      ? { color: "var(--text-dim,#6b7280)", border: "var(--border,#d0d0d0)", bg: "transparent" }
      : { color: "#7c3aed", border: "rgba(124,58,237,.35)", bg: "rgba(124,58,237,.12)" };
  const stLabel = (gitInfo && gitInfo.label) || t("有变更");
  const gitLeading = gitHasDelta ? (() => {
    const baseTitle = gitIsNewFile
      ? t("新文件（相对 HEAD 无基线，整篇均为新增{dirty}）；点击在 最新/左右 视图间切换", { dirty: dirty ? t("，含未保存编辑") : "" })
      : t("工作区 vs HEAD 有未提交变更（{label}{dirty}）；点击在 最新/左右 视图间切换", { label: stLabel, dirty: dirty ? t("，含未保存编辑") : "" });
    const badgeTitle = [baseTitle, gitDiagnostic, eolOnly && dmpComputed ? t("仅行尾差异（CRLF/LF），内容一致") : ""]
      .filter(Boolean).join("\n");
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
        <button type="button" title={badgeTitle}
          onClick={() => { if (gitState.selectVisible) setGitView(gitView === "latest" ? "side" : "latest"); }}
          style={{ fontSize: 10, fontFamily: "var(--font-mono, ui-monospace, monospace)", color: gitTone.color,
            border: "1px solid " + gitTone.border, borderRadius: 4, padding: "1px 6px",
            background: gitState.diffActive ? gitTone.bg : "transparent",
            cursor: gitState.selectVisible ? "pointer" : "default", whiteSpace: "nowrap" }}>
          {gitIsNewFile ? t("新文件") : (eolOnly && dmpComputed ? t("行尾差异") : "⇋ HEAD" + (gitCountText ? " " + gitCountText : ""))}
        </button>
        {gitState.selectVisible && (
          <select value={gitView} onChange={(e) => setGitView(e.target.value as GitView)}
            title={t("git 变更视图（工作区 vs HEAD；默认「最新」显示最终版）")
              + (gitState.autoInlined ? "\n" + t("宽度不足，当前自动使用合并视图") : "")}
            style={{ fontSize: 11, padding: "2px 4px", height: 24, border: "1px solid var(--border,#d0d0d0)",
              borderRadius: 6, background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)", fontFamily: "inherit", cursor: "pointer" }}>
            <option value="latest">{t("最新")}</option>
            <option value="side">{t("左右")}</option>
            <option value="inline">{t("合并")}</option>
          </select>
        )}
        {gitState.outlineToggleVisible && (
          <button type="button" onClick={toggleGitOutline}
            title={gitOutlineOpen
              ? t("隐藏变更大纲")
              : t("显示变更大纲（{n} 个变更区）", { n: dmpHunks.length })}
            aria-pressed={gitOutlineOpen}
            style={{ fontSize: 13, lineHeight: 1, minWidth: 24, height: 24, padding: "0 4px",
              border: "1px solid var(--border,#d0d0d0)", borderRadius: 6,
              background: gitOutlineOpen ? "rgba(124,58,237,.10)" : "transparent",
              color: "var(--text,#1a1a1a)", cursor: "pointer", fontFamily: "inherit" }}>☰</button>
        )}
        {gitState.baselineMissing && (
          <span style={{ fontSize: 10, color: "var(--danger,#f87171)", whiteSpace: "nowrap" }}>
            {t("无法读取 HEAD 基线（视图与大纲暂不可用）")}
          </span>
        )}
      </div>
    );
  })() : undefined;
  // One-icon compare entry for the narrow (compact) toolbar face: the full cluster (badge +
  // view select + outline) moves into the ⋯ menu (file-toolbar mirrors leading there at every
  // width), so the bar keeps a single ⇋ button cycling the view Latest → Side-by-side →
  // Inline → Latest. Hidden for new files (the view select is hidden there too — a dead button
  // would be worse); the menu row still carries the badge with its full title.
  const gitLeadingCompact = gitHasDelta && gitState.selectVisible ? (() => {
    const nextLabel = gitView === "latest" ? t("左右") : gitView === "side" ? t("合并") : t("最新");
    const iconTitle = [
      t("工作区 vs HEAD 有未提交变更（{label}{dirty}）", { label: stLabel, dirty: dirty ? t("，含未保存编辑") : "" }),
      gitDiagnostic,
      eolOnly && dmpComputed ? t("仅行尾差异（CRLF/LF），内容一致") : "",
      t("点击循环视图：最新 → 左右 → 合并（下一个：{next}）", { next: nextLabel }),
      gitState.autoInlined ? t("宽度不足，当前自动使用合并视图") : "",
    ].filter(Boolean).join("\n");
    return (
      <button type="button" title={iconTitle}
        onClick={() => setGitView(gitView === "latest" ? "side" : gitView === "side" ? "inline" : "latest")}
        style={{ fontSize: 13, lineHeight: 1, minWidth: 24, height: 24, padding: "0 5px",
          display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
          fontFamily: "var(--font-mono, ui-monospace, monospace)",
          border: "1px solid " + gitTone.border, borderRadius: 6,
          background: gitState.diffActive ? gitTone.bg : "transparent",
          color: gitTone.color, cursor: "pointer" }}
      >⇋</button>
    );
  })() : undefined;

  // ── 钉住 + 批量关闭（容量控制 applyTabCap 已提升至组件顶部 hooks 区，stepSibling/stepImage 依赖它）──
  const [, setUiTick] = useState(0); // 钉住状态存在 window.__aitiEditor（非 React state），翻转后强刷让菜单文案同步
  const isPinnedNow = () => !!(window as any).__aitiEditor?.isTabPinned?.(filePath);
  const togglePinNow = () => {
    const on = !!(window as any).__aitiEditor?.togglePin?.(filePath);
    setUiTick((n) => n + 1);
    showToast("ok", on ? t("已钉住（不受批量关闭/容量逐出影响）") : t("已取消钉住"));
  };
  // 批量关闭时未保存文件的逐个确认（保存/丢弃/取消）
  const [batchAsk, setBatchAsk] = useState<any>(null); // { path, resolve(choice) }
  // 关闭当前文件：脏→复用现有自绘确认（保存并关闭/不保存关闭/取消）
  const closeCurrentTab = async () => {
    const ok = await (window as any).__aitiEditor.confirmClose(filePath);
    if (ok) getCtx()?.closeFileTabs?.(["file:" + filePath]);
  };
  // 批量关闭：all/left/right；钉住与文件夹 tab 不受影响；当前文件用「关闭」单独处理
  const batchClose = async (mode: "all" | "left" | "right") => {
    const ctx = getCtx();
    const tabs = (ctx && typeof ctx.getFileTabs === "function") ? (ctx.getFileTabs() || []) : [];
    const we = window as any;
    const activeId = "file:" + filePath;
    const activeIdx = tabs.findIndex((t: any) => t.id === activeId);
    const targets = tabs.filter((t: any, i: number) => {
      if (t.kind === "folder") return false;
      if (we.__aitiEditor?.isTabPinned?.(t.filePath)) return false; // 钉住不受批量关闭影响
      if (t.id === activeId) return false; // 当前用「关闭」单独处理
      if (mode === "all") return true;
      if (mode === "left") return i < activeIdx;
      if (mode === "right") return i > activeIdx;
      return false;
    });
    if (targets.length === 0) return;
    for (const t of targets) {
      if (we.__aitiEditor?.isFileDirty?.(t.filePath)) {
        const choice = await new Promise<string>((resolve) => setBatchAsk({ path: t.filePath, resolve }));
        if (choice === "cancel") return;
        if (choice === "save") { const saved = await we.__aitiEditor.saveOpenFile(t.filePath); if (!saved) return; }
      }
    }
    getCtx()?.closeFileTabs?.(targets.map((t: any) => t.id));
  };
  // 扩展注册动作（aiti-git-review「👁️ 审此文件」等）→ 收进 ⋯ 菜单（原为工具条独立按钮）：
  // 按 match 过滤；菜单文案用 title（label 多为纯图标，菜单里不可读），icon-only label 回退 title/id
  const extMenuTop: MenuAction[] = (() => {
    try {
      const we: any = window as any;
      const acts = (we.__aitiEditor && typeof we.__aitiEditor._getActions === "function")
        ? we.__aitiEditor._getActions() : [];
      const hasText = (s: any) => /[\u4e00-\u9fa5a-zA-Z0-9]/.test(String(s || ""));
      return acts.filter((a: any) => !a.match || a.match(filePath, meta)).map((a: any) => ({
        label: hasText(a.label) ? a.label : (a.title || a.label || a.id),
        title: a.title,
        icon: a.icon, // 统一图标透传（如 aiti-git-review 的 GrEyeIcon）
        onClick: () => { try { a.onClick && a.onClick(filePath, meta); } catch (e) { setNotice({ kind: "err", text: String(e) }); } },
      }));
    } catch { return []; }
  })();
  // ⋯ 菜单顶部追加项（钉住 + 关闭族）；文本视图再叠加 markdown 导出
  // 关闭族（关闭/左侧/右侧/全部）已收编为「关闭」图标排（2026-09-15）：FileToolbar
  // closeActions 传入——大屏工具条右端常驻 4 图标，compact 收进 ⋯ 菜单同款一行图标排。
  // dock face 态：钉住隐藏（pinnedPaths 是宿主 tab 体系概念，face 无容量逐出/批量关闭）。
  // 钉住已移入 ⋯ 菜单「窗口」图标排（2026-11-24，方案 docs/aiti-menu-single-row-plan.md §4.3）：
  // 经 pin prop 下发（face 态 null=不渲染）；menuTopExtra 保留空数组维持 provider-host 注入位兼容。
  const menuTopExtra: MenuAction[] = [];
  // dock face 态：关闭族只留「关闭」自我，且重路由 face 关闭链（confirmClose → 移除实例；
  // 原实现关 "file:<path>" 宿主 tab——face 态该 tab 不存在，会 no-op 漏关）。
  const closeActions = faceMode ? {
    self: () => { void (props.onFaceClose as () => void)(); },
  } : {
    left: () => { void batchClose("left"); },
    self: () => { void closeCurrentTab(); },
    right: () => { void batchClose("right"); },
    all: () => { void batchClose("all"); },
  };
  // Expose the exact same actions to the host's right-panel header menu.
  // A ref keeps the registration stable across re-renders while always
  // invoking the latest component closures.
  const closeActionsRef = useRef(closeActions);
  closeActionsRef.current = closeActions;
  useEffect(() => {
    const A = (window as any).__aitiEditor;
    const owner = () => {};
    const isVisible = () => !!containerRef.current && !(containerRef.current as any).closest?.("[hidden]");
    // Only register actions this editor actually owns: dock faces expose just
    // "self", so the host must not offer left/right/all that silently no-op.
    const actions: Record<string, () => void> = {};
    for (const [action, run] of Object.entries(closeActionsRef.current)) {
      if (typeof run === "function") actions[action] = () => run();
    }
    A?._setPanelActionsHandler?.(owner, { path: filePath, isVisible, actions });
    return () => { A?._clearPanelActionsHandler?.(owner); };
  }, [filePath]);
  // 批量关闭未保存确认浮层（fixed 居中，任意视图可用）
  const batchAskModal = batchAsk ? (
    <div style={{ position: "fixed", inset: 0, zIndex: 900, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.35)" }}>
      <div style={{ width: 360, padding: "16px 18px", borderRadius: 12, background: "var(--bg,#fff)", border: "1px solid var(--border,#ddd)", boxShadow: "0 12px 40px rgba(0,0,0,0.25)", fontSize: 13 }}>
        <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 4 }}>{t("关闭未保存的文件")}</div>
        <div style={{ fontFamily: "var(--font-mono,ui-monospace,monospace)", color: "var(--text-dim,#888)", fontSize: 12, marginBottom: 14, wordBreak: "break-all" }}>{batchAsk.path}</div>
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button type="button" onClick={() => { const r = batchAsk.resolve; setBatchAsk(null); r && r("save"); }} style={T.btn}>{t("保存并关闭")}</button>
          <button type="button" onClick={() => { const r = batchAsk.resolve; setBatchAsk(null); r && r("discard"); }} style={T.btn}>{t("不保存关闭")}</button>
          <button type="button" onClick={() => { const r = batchAsk.resolve; setBatchAsk(null); r && r("cancel"); }} style={{ ...T.btn, border: "none", background: "transparent" }}>{t("取消")}</button>
        </div>
      </div>
    </div>
  ) : null;

  const renderBinaryBar = (typeLabel: string) => {
    const live = watchLive; // 全类型二进制视图都显示「实时」徽标（watch 已泛化到所有文件）
    const info = (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 1, overflow: "hidden",
        color: "var(--text-dim,#888)", fontSize: 11, fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>
        <span style={{ flexShrink: 0 }}>{typeLabel}</span>
        <span>·</span><span style={{ flexShrink: 0 }}>{formatSize(meta ? meta.size : 0)}</span>
        {isMediaFile && mediaDuration != null && isFinite(mediaDuration) ? (<><span>·</span><span style={{ flexShrink: 0 }}>{fmtMediaDuration(mediaDuration)}</span></>) : null}
        {live ? (
          <span title={t("文件变化实时同步中——agent 追写内容会自动刷新预览")}
            style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0, color: "var(--ok, #4ade80)" }}>
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: "var(--ok, #4ade80)", animation: "aitiLivePulse 1.6s ease-in-out infinite" }} />
            <span>{t("实时")}</span>
          </span>
        ) : null}
      </span>
    );
    return (
      <FileToolbar
        filePath={filePath}
        dot={{ title: t("二进制文件（只读预览）"), color: "var(--border,#e0e0e0)" }}
        nav={navProps}
        closeActions={closeActions}
        about={aboutProp}
        notice={notice}
        onMention={doMention}
        onMentionNewSession={doMentionNewSession}
        onFileInfo={doFileInfo}
        downloadBtn
        onDownload={doDownload} onCopyPath={copyPath} onRename={doRename} onOpenDir={openDir} onOpenInFileManager={openInFileManager}
        onMove={doMove}
        onNewWindow={openInNewWindow}
        onTerminal={openTerminal}
        onReload={doReload}
        pin={faceMode ? null : { isPinned: isPinnedNow, toggle: togglePinNow }}
        menuTop={[...extMenuTop, ...menuTopExtra]}
        infoAfterNav={info}
      />
    );
  };

  // ── 第三方渲染 provider 接管（M0 多编辑器仲裁）：render 返回的视图全权接管内容区，
  //    工具条复用 FileToolbar（▦ 打开方式 + 预览/编辑能力联动 + ⋯ 全套文件动作）。──
  if (thirdParty) {
    return (
      <>
        <ThirdPartyProviderHost
          key={thirdParty.id}
          provider={thirdParty}
          filePath={filePath}
          cwd={cwd}
          chain={arbChain}
          actions={{
            doMention, doMentionNewSession, doFileInfo, doDownload, copyPath,
            doRename, doMove, openDir, openInFileManager, openTerminal, openInNewWindow,
          }}
          extMenuTop={extMenuTop}
          menuTopExtra={menuTopExtra}
          pin={faceMode ? null : { isPinned: isPinnedNow, toggle: togglePinNow }}
          nav={navProps}
          showToast={showToast}
          watchEnabled={props.watchEnabled !== false}
        />
        {/* 能力联动 toast（第三方分支提前 return，主 return 的 toast 不可达） */}
        {toast && (
          <div style={{ position: "fixed", top: 40, left: "50%", transform: "translateX(-50%)", zIndex: 700,
            pointerEvents: "none", maxWidth: "70%", padding: "6px 14px", borderRadius: 999,
            background: toast.kind === "err" ? "rgba(220,38,38,0.92)" : toast.kind === "warn" ? "rgba(217,119,6,0.92)" : "rgba(22,101,52,0.92)",
            color: "#fff", fontSize: 12, lineHeight: 1.4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
            boxShadow: "0 4px 14px rgba(0,0,0,0.25)" }}>{toast.text}</div>
        )}
      </>
    );
  }

  // ── 二进制可渲染（压缩包）：内部文件列表 ──
  if (isBinaryView) {
    const fileUrl = pathTicket ? editorBase() + "/t/" + pathTicket + "/file" : "";
    const mediaSrc = mediaUrlWithBust(fileUrl, mediaBust);
    const typeLabel = ({ image: t("图片"), video: t("视频"), audio: t("音频"), pdf: "PDF", archive: t("压缩包") } as Record<string, string>)[fileType] || t("文件");
    let body: any;
    if (fileType === "archive") {
      body = archiveErr
        ? <div style={{ color: "var(--danger, #f87171)", fontSize: 13, padding: 20 }}>{archiveErr}</div>
        : !archiveFiles
          ? <div style={{ color: "var(--text-dim,#888)", fontSize: 13, textAlign: "center", padding: 40 }}>{t("正在加载压缩包内容…")}</div>
          : archiveFiles.length === 0
            ? <div style={{ color: "var(--text-dim,#888)", fontSize: 13, textAlign: "center", padding: 40 }}>{t("压缩包为空")}</div>
            : (
              <div style={{ width: "100%", fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 12 }}>
                <div style={{ display: "flex", padding: "6px 12px", borderBottom: "1px solid var(--border,#e0e0e0)", color: "var(--text-dim,#888)", fontWeight: 600, fontSize: 11 }}>
                  <span style={{ flex: "1 1 auto", minWidth: 0 }}>{t("文件名")}</span>
                  <span style={{ flex: "0 0 80px", textAlign: "right" }}>{t("大小")}</span>
                  <span style={{ flex: "0 0 140px", textAlign: "right", paddingRight: 8 }}>{t("时间")}</span>
                </div>
                {archiveFiles.map((f: any, i: number) => (
                  <div key={i} title={t("点击打开 {name}", { name: f.name })}
                    style={{ display: "flex", padding: "4px 12px", borderBottom: "1px solid var(--border,#f0f0f0)", cursor: "pointer",
                      background: i % 2 === 0 ? "transparent" : "rgba(0,0,0,0.02)" }}
                    onClick={() => {
                      // 提取压缩包内文件到临时缓存，然后用 ctx.openFile 打开
                      const innerName = f.name.split(/[\\/]/).pop() || f.name;
                      api("/archive-extract?archivePath=" + encodeURIComponent(filePath) + "&innerPath=" + encodeURIComponent(f.name))
                        .then((r) => r.json())
                        .then((d) => {
                          if (d.ok && d.extractPath) {
                            getCtx()?.openFile?.(d.extractPath, innerName);
                          } else {
                            setArchiveErr(d.error || t("提取失败"));
                          }
                        })
                        .catch((e) => setArchiveErr(String(e)));
                    }}>
                    <span style={{ flexShrink: 0, display: "inline-flex", marginRight: 2 }}><FileTypeIcon name={f.name} dir={f.name.endsWith("/")} size={13} /></span>
                    <span style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: f.name.endsWith("/") ? "var(--text-dim,#888)" : "inherit" }}>
                      {middleEllipsisName(f.name.replace(/\/$/, ""), 28) + (f.name.endsWith("/") ? "/" : "")}
                    </span>
                    <span style={{ flex: "0 0 80px", textAlign: "right", color: "var(--text-dim,#888)" }}>{f.size > 0 ? formatSize(f.size) : ""}</span>
                    <span style={{ flex: "0 0 140px", textAlign: "right", color: "var(--text-dim,#888)", paddingRight: 8 }}>{f.date || ""}</span>
                  </div>
                ))}
                <div style={{ padding: "6px 12px", color: "var(--text-dim,#888)", fontSize: 11, borderTop: "1px solid var(--border,#e0e0e0)" }}>
                  {t("共 {files} 个文件{dirs}", { files: archiveFiles.length, dirs: archiveFiles.filter((f: any) => f.name.endsWith("/")).length > 0 ? t("，{n} 个目录", { n: archiveFiles.filter((f: any) => f.name.endsWith("/")).length }) : "" })}
                </div>
              </div>
            );
      return (
        <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", background: "var(--bg,#fff)", position: "relative" }}>
          {renderBinaryBar(typeLabel)}
          <div style={{ flex: 1, minHeight: 0, minWidth: 0, overflow: "auto" }}>{body}</div>
          <NotesDock identity={filePath} kind={fileType === "video" ? "video" : fileType === "audio" ? "audio" : fileType === "pdf" ? "pdf" : fileType === "archive" ? "archive" : "other"}
            title={filePath.split(/[\\/]/).pop() || filePath}
            anchor={() => fileType === "video" || fileType === "audio"
              ? { kind: "media-time", seconds: mediaElRef.current?.currentTime ?? 0 }
              : { kind: "plain" }}
            hint={fileType === "video" || fileType === "audio" ? t("按当前播放时间添加") : t("添加一条文件批注")} />
          {batchAskModal}
          {fileInfoModal}
        </div>
      );
    }
    // 图片：独立查看器布局（缩放/平移/信息等，见 image-viewer.tsx）——不进通用居中容器；加 ‹ › 前后导航
    if (fileType === "image") {
      const hasNav = !!imgSiblings && imgSiblings.length > 1;
      const arrowBtn = { ...T.btn, padding: "9px 13px", fontSize: 18, opacity: 0.8 };
      // The count chip only claims a real position; an insertion-point step has no number.
      const navLabel = (hasNav && imgFound >= 0) ? ((imgFound + 1) + "/" + imgSiblings.length) : "";
      return (
        <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", background: "var(--bg,#fff)", position: "relative" }}>
          {renderBinaryBar(typeLabel)}
          <div style={{ flex: 1, minHeight: 0, minWidth: 0, position: "relative" }}>
            {mediaSrc
              ? <ImageViewer src={mediaSrc} filePath={filePath} fileSize={meta ? meta.size : undefined} mtimeMs={meta ? meta.mtimeMs : undefined} onSrcError={recoverMedia} onSrcLoaded={() => { mediaErrRef.current = 0; }} />
              : <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim,#888)", fontSize: 13 }}>{t("正在加载…")}</div>}
            {hasNav && (
              <>
                <button type="button" onClick={() => stepImage(-1)} title={t("上一个图片")} style={{ ...arrowBtn, position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", display: "inline-flex", alignItems: "center" }}><MiChevronL size={20} /></button>
                <button type="button" onClick={() => stepImage(1)} title={t("下一个图片")} style={{ ...arrowBtn, position: "absolute", right: 12, top: "50%", transform: "translateY(-50%)", display: "inline-flex", alignItems: "center" }}><MiChevronR size={20} /></button>
                {navLabel && <span style={{ position: "absolute", right: 16, bottom: 14, color: "rgba(255,255,255,0.75)", fontSize: 11, fontFamily: "var(--font-mono,ui-monospace,monospace)", background: "rgba(0,0,0,0.35)", padding: "2px 8px", borderRadius: 10 }}>{navLabel}</span>}
              </>
            )}
          </div>
          {batchAskModal}
          {fileInfoModal}
        </div>
      );
    }
    body =
      !fileUrl ? <div style={{ color: "var(--text-dim,#888)", fontSize: 13, textAlign: "center", padding: 40 }}>{t("正在加载…")}</div>
      // 注意：不要调 setMediaActive —— 该状态从未声明也无人消费（纯写不读），
      // 调用会抛 ReferenceError 使整个视频/音频预览崩溃（2026-09-06 实测）。
      : fileType === "video" ? <video ref={mediaElRef} key={mediaSrc} src={mediaSrc} controls playsInline preload="metadata" onPlay={() => { mediaErrRef.current = 0; }} onLoadedMetadata={(e: any) => { mediaErrRef.current = 0; setMediaDuration(e.currentTarget.duration); }} onError={recoverMedia} style={{ maxWidth: "100%", maxHeight: "100%" }} />
      : fileType === "audio" ? <audio ref={mediaElRef} key={mediaSrc} src={mediaSrc} controls preload="metadata" onPlay={() => { mediaErrRef.current = 0; }} onLoadedMetadata={(e: any) => { mediaErrRef.current = 0; setMediaDuration(e.currentTarget.duration); }} onError={recoverMedia} style={{ width: "90%", maxWidth: 480 }} />
      : fileType === "pdf" ? <iframe key={mediaSrc} src={mediaSrc} style={{ width: "100%", height: "100%", border: "none" }} />
      : <div style={{ color: "var(--text-dim,#888)", fontSize: 14, textAlign: "center", padding: 40 }}>{t("暂不支持预览此类型文件")}</div>;
    return (
      <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", background: "var(--bg,#fff)", position: "relative" }}>
        {renderBinaryBar(typeLabel)}
        <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center", overflow: "auto", padding: 12,
          background: fileType === "pdf" ? "var(--bg,#fff)" : "repeating-conic-gradient(#26262b 0% 25%, #2e2e33 0% 50%) 50% / 22px 22px" }}>
          {/* width 给 pdf/audio 定 100%：audio 无 intrinsic 尺寸且 width:90% 引用本层，
              本层 auto（flex item 由内容决定）→ 百分比循环解析为 0 → 控件不可见不可点（2026-09-06 实测） */}
          <div style={{ display: "flex", width: fileType === "pdf" || fileType === "audio" ? "100%" : "auto", height: fileType === "pdf" ? "100%" : "auto", alignItems: "center", justifyContent: "center" }}>{body}</div>
        </div>
        {batchAskModal}
        {fileInfoModal}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", position: "relative" }}>
<FileToolbar
        filePath={filePath}
        about={aboutProp}
        onSave={!isReadOnly ? () => doSave(false) : undefined}
        onSaveAs={!isReadOnly ? () => doSaveAsText() : undefined}
        onReload={doReload}
        onSpeak={doSpeakFile}
        dot={{ title: dirty ? "\u6709\u672A\u4FDD\u5B58\u4FEE\u6539" : "\u5DF2\u540C\u6B65", color: dirty ? "var(--warn, #f59e0b)" : "var(--border,#e0e0e0)" }}
        nav={navProps}
        closeActions={closeActions}
        notice={notice}
        leading={gitLeading}
        leadingCompact={gitLeadingCompact}
        modes={canPreview ? {
          items: previewModeItems(previewKind),
          value: viewMode,
          // 切预览模式时退出 git diff 视图（两个切换器不叠加）
          onChange: (v: string) => { setViewMode(v); setGitView("latest"); },
        } : undefined}
        onMention={doMention}
        onMentionNewSession={doMentionNewSession}
        onFileInfo={doFileInfo}
        mentionTitle={"\u63D0\u53CA\u6587\u4EF6\u2014\u2014\u5C06\u5F53\u524D\u9009\u533A\u6216\u884C\u5199\u5165\u804A\u5929\u8F93\u5165\u6846"}
        rightExtra={(
          <>
            {/* Full reload (escape hatch): wipes incremental/undo state, then restores the reading position by source line */}
            <button type="button" onClick={doReload} title={t("从头重新加载（重置增量状态并回到原阅读位置）")}
              aria-label={t("重新加载")}
              style={{ ...T.btn, flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 8px" }}>
              <MiRefresh size={13} />
            </button>
            {/* 保存（仅 dirty / 只读时显示）；编码徽标已移至底部状态栏 */}
            {(isReadOnly || saving || dirty) && (
              <button
                type="button" disabled={saving || isReadOnly}
                onClick={() => doSave(false)}
                style={{ ...((saving || isReadOnly) ? T.btnD : T.btn), flexShrink: 0 }}
              >{saving ? "\u4FDD\u5B58\u4E2D\u2026" : "\u4FDD\u5B58 \u25CF"}</button>
            )}
            {/* 扩展注册的工具条按钮已收进 ⋯ 菜单（extMenuTop） */}
          </>
        )}
        menuTop={[
          ...extMenuTop,
          { label: t("导入 Word…"), icon: <FileTypeIcon name="x.docx" size={14} />, onClick: openImportWord },
          ...menuTopExtra,
        ]}
        exportActions={isMarkdown && openMode === "edit" ? [
          { key: "export-html", title: t("导出 HTML"), icon: <FileTypeIcon name="x.html" size={16} />, onClick: doExportHtml },
          { key: "export-pdf", title: t("导出 PDF"), icon: <FileTypeIcon name="x.pdf" size={16} />, onClick: doExportPdf },
          { key: "export-word", title: t("导出 Word"), icon: <FileTypeIcon name="x.docx" size={16} />, onClick: doExportDocx },
        ] : undefined}
        onNewWindow={openInNewWindow}
        onDownload={doDownload} onCopyPath={copyPath} onCopyContent={deferredMode ? undefined : copyContent} onRename={doRename} onOpenDir={openDir} onOpenInFileManager={openInFileManager}
        onMove={doMove}
        onTerminal={openTerminal}
        pin={faceMode ? null : { isPinned: isPinnedNow, toggle: togglePinNow }}
      />
      {status.phase === "loading" && (
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 14, color: "var(--text-muted,#888)", fontSize: 14 }}>
          <div style={{ width: 30, height: 30, border: "3px solid var(--border,#e0e0e0)", borderTopColor: "#4f8ef7", borderRightColor: "#4f8ef7", borderRadius: "50%", animation: "aiti-spin 0.6s linear infinite" }} />
          {t("正在加载文件内容…")}
        </div>
      )}
      {status.phase === "error" && (
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--danger, #f87171)", fontSize: 13, padding: 16, textAlign: "center" }}>
          <div>
            {t("aiti-editor 接管失败")}<br />{String(status.error)}
            <div style={{ marginTop: 10, display: "flex", gap: 8, justifyContent: "center" }}>
              <button type="button" onClick={loadContent} style={T.btn}>{t("重试")}</button>
              {/* The takeover only fails this way when the path is a directory (e.g. a stale tab):
                  give the user the folder route instead of a dead end. */}
              {String(status.error) === "Target is not a file" && getCtx()?.openFolder ? (
                <button type="button" onClick={() => getCtx()?.openFolder?.(filePath)} style={T.btn}>{t("在目录打开")}</button>
              ) : null}
            </div>
          </div>
        </div>
      )}
      {status.phase === "ready" && deferredMode && (
        viewerOpen ? (
          <LargeFileViewer
            filePath={filePath}
            size={meta ? meta.size : 0}
            onBack={() => setViewerOpen(false)}
            onDownload={doDownload}
            onCopyPath={copyPath}
            onMentionLines={mentionRange}
          />
        ) : (
          <LargeFileInfo
            filePath={filePath}
            size={(statInfo && statInfo.size) || (meta && meta.size) || 0}
            mtimeMs={(statInfo && statInfo.mtimeMs) || 0}
            lineCount={displayLineCount}
            canEdit={canOpenInEditorWith(limits, cardSize)}
            canForce={canForceOpenWith(limits, cardSize)}
            forceMaxMB={limits.forceMaxMB}
            busy={openingEditor}
            onOpenViewer={() => setViewerOpen(true)}
            onOpenEditor={() => openInEditorNow(false)}
            onForceOpen={() => openInEditorNow(true)}
            onDownload={doDownload}
            onCopyPath={copyPath}
            onMention={() => mentionRange(0, 0)}
          />
        )
      )}
      {status.phase === "ready" && !deferredMode && (
        <div ref={contentAreaRef} style={{ flex: 1, minHeight: 0, minWidth: 0, position: "relative", overflow: "hidden" }}>
          {/* ── 文本文件：Monaco 编辑器容器 ── */}
          {!isBinaryView && (
            <div ref={containerRef} style={{
              position: "absolute", top: 0, bottom: 0, left: 0,
              right: canPreview && viewMode === "split" ? "50%" : 0,
              display: (canPreview && viewMode === "preview") || gitState.diffActive ? "none" : "block",
              overflow: "hidden",
            }} />
          )}
          {/* Read-only first paint: the buffer is already in memory while the Monaco chain
              loads — render it as a plain document so the pane is never a blank canvas.
              Unmounts the moment the editor instance mounts (monacoReady). */}
          {plainView && (
            <div
              data-plain-view="1"
              onScroll={(e) => { plainScrollTopRef.current = (e.currentTarget as HTMLElement).scrollTop; }}
              style={{ position: "absolute", top: 0, bottom: 0, left: 0,
                right: canPreview && viewMode === "split" ? "50%" : 0, zIndex: 400,
                overflow: "auto", background: "var(--bg,#fff)", color: "var(--text,#222)",
                fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 13, lineHeight: PLAIN_LINE_HEIGHT + "px" }}>
              <div style={{ display: "flex", width: "max-content", minWidth: "100%", padding: "0 0 24px" }}>
                <div aria-hidden style={{ flex: "0 0 auto", padding: "0 12px 0 14px", textAlign: "right",
                  color: "var(--text-dim,#999)", whiteSpace: "pre", userSelect: "none" }}>{plainView.gutter}</div>
                <pre style={{ margin: 0, padding: "0 20px 0 0", font: "inherit", lineHeight: "inherit",
                  whiteSpace: plainView.wrap ? "pre-wrap" : "pre",
                  overflowWrap: plainView.wrap ? "anywhere" : "normal" }}>{plainView.body}</pre>
              </div>
            </div>
          )}
          {/* Loading overlay while the editor instance is not yet mounted (bundle/AMD chain
              cold load takes seconds, worse on mobile — previously a silent blank canvas,
              confirmed by user screenshot 2026-11-24). Hidden once the read-only first paint
              has something to show: the small badge below replaces it. */}
          {!isBinaryView && !monacoReady && !monacoErr && !plainView && !gitState.diffActive && !(canPreview && viewMode === "preview") && (
            <div style={{ position: "absolute", top: 0, bottom: 0, left: 0,
                right: canPreview && viewMode === "split" ? "50%" : 0, zIndex: 500,
                display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 14,
                color: "var(--text-muted,#888)", fontSize: 14 }}>
              <div style={{ width: 30, height: 30, border: "3px solid var(--border,#e0e0e0)", borderTopColor: "#4f8ef7", borderRightColor: "#4f8ef7", borderRadius: "50%", animation: "aiti-spin 0.6s linear infinite" }} />
              {t("正在加载编辑器…")}
            </div>
          )}
          {/* Non-blocking hint while the read-only view is up and the editor is still loading. */}
          {plainView && !monacoReady && !monacoErr && (
            <div style={{ position: "absolute", bottom: 8, right: 10, zIndex: 460, pointerEvents: "none",
                display: "flex", alignItems: "center", gap: 6, padding: "3px 9px", borderRadius: 999,
                background: "rgba(24,26,32,0.78)", border: "none", boxShadow: "0 2px 10px rgba(0,0,0,0.18)",
                color: "#fff", fontSize: 11 }}>
              <span style={{ width: 10, height: 10, border: "2px solid rgba(255,255,255,0.35)",
                borderTopColor: "#8ab4ff", borderRadius: "50%", animation: "aiti-spin 0.6s linear infinite" }} />
              {t("正在加载编辑器…")}
            </div>
          )}
          {/* Monaco 加载失败遮罩（loadMonaco 已退避重试 3 次 → 手动兜底） */}
          {!isBinaryView && monacoErr && (
            <div style={{ position: "absolute", inset: 0, zIndex: 600,
                display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12,
                background: "rgba(0,0,0,0.35)", color: "var(--danger, #f87171)", fontSize: 13, padding: 16, textAlign: "center" }}>
              <div>{t("Monaco 编辑器加载失败")}<br />{monacoErr}</div>
              <div style={{ color: "var(--text-dim,#888)", fontSize: 12 }}>{t("重试会自动清除加载缓存；若反复失败请刷新页面（或检查网络）")}</div>
              <button
                type="button"
                onClick={() => { setMonacoErr(null); setMonacoRetry((n) => n + 1); }}
                style={T.btn}
              >{t("重试加载")}</button>
            </div>
          )}
          {/* preview/split 共用一个 wrap（split 占右半，preview 全屏）；git diff 视图激活时一并隐藏。
              预览面按 kind 分派：markdown = srcdoc iframe（本层 ref，fit 效果撑尺寸）；
              html = HtmlPreviewPane（自带 iframe 与预览条，两态切换，见 ./html-preview.tsx） */}
          {!isBinaryView && canPreview && !gitState.diffActive && (viewMode === "split" || viewMode === "preview") && (
            <div style={{
              position: "absolute", top: 0, bottom: 0,
              left: viewMode === "split" ? "50%" : 0, right: 0,
              display: "flex", overflow: "hidden", borderLeft: viewMode === "split" ? "1px solid var(--border,#d0d0d0)" : "none",
            }}>
              {previewKind === "markdown" ? (
                <div ref={previewWrapRef} style={{ display: "flex", flex: 1, minWidth: 0, overflow: "hidden" }}>
                  <iframe ref={previewRef} title="markdown preview" style={{ width: "100%", height: "100%", border: "none", display: "block" }} />
                </div>
              ) : (
                <HtmlPreviewPane
                  filePath={filePath}
                  root={previewNsRoot}
                  ticket={pathTicket}
                  previewTick={previewTick}
                  dirty={dirty}
                  dark={isDarkTheme()}
                  getBufferText={() => (editorRef.current ? editorRef.current.getValue() : (meta ? meta.content : ""))}
                  onSave={() => doSave(false)}
                  showToast={showToast}
                  onOpenPath={(p: string) => { try { getCtx()?.openFile?.(p, undefined, { select: true }); } catch { /* 宿主不接受打开 */ } }}
                />
              )}
            </div>
          )}
          {/* git diff view (side / inline): Monaco diff, baseline = HEAD, modified = current content */}
          {gitState.diffActive && (
            <div style={{ position: "absolute", inset: 0, overflow: "hidden", background: "var(--bg,#fff)" }}>
              <div ref={diffContainerRef} style={{ position: "absolute", inset: 0 }} />
              {!gitBase && (
                <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted,#888)", fontSize: 12 }}>
                  {t("正在获取 HEAD 基线…")}
                </div>
              )}
              {gitBase && (gitBase as any).error && (
                <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--danger, #f87171)", fontSize: 12, padding: 16, textAlign: "center" }}>
                  {(gitBase as any).error}
                </div>
              )}
              {gitBase && !(gitBase as any).error && gitBase.hasBaseline === false && !gitIsNewFile && (
                <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--danger, #f87171)", fontSize: 12, padding: 16, textAlign: "center" }}>
                  {t("无法读取 HEAD 基线（视图与大纲暂不可用）")}
                </div>
              )}
            </div>
          )}
          {/* Outline: navigation is orthogonal to the render mode, so it also works on the editable view. */}
          {gitState.outlineVisible && gitBase && !(gitBase as any).error && (
            <div style={gitOutlineBoxStyle}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6,
                fontSize: 11, fontWeight: 700, color: "var(--text-dim,#888)", padding: "4px 6px" }}>
                <span>{t("大纲 · {n} 个变更区", { n: gitHunks.length })}</span>
                <button type="button" onClick={toggleGitOutline} title={t("隐藏变更大纲")}
                  style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--text-dim,#888)", fontSize: 12, lineHeight: 1, padding: 2 }}>✕</button>
              </div>
              {gitHunks.length === 0 && (
                <div style={{ color: "var(--text-muted,#999)", fontSize: 12, padding: 8 }}>
                  {eolOnly ? t("仅行尾差异（CRLF/LF），内容一致") : t("无变更行（工作区与 HEAD 一致，或基线尚未加载）")}
                </div>
              )}
              {gitHunks.map((hk: any, i: number) => (
                <div key={i} onClick={() => jumpHunk(hk)}
                  style={{ padding: "5px 8px", borderRadius: 6, cursor: "pointer", fontSize: 11, marginBottom: 2,
                    fontFamily: "var(--font-mono, ui-monospace, monospace)", color: "var(--text,#333)" }}>
                  <div style={{ fontWeight: 700 }}>{"@@ +" + hk.newStart + "," + (hk.newLines || 0) + " @@"}</div>
                  {hk.preview ? (
                    <div style={{ color: "var(--text-dim,#888)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{hk.preview}</div>
                  ) : null}
                  <div style={{ color: "var(--text-dim,#888)", fontSize: 10 }}>{hk.adds + "+ / " + hk.dels + "-"}</div>
                </div>
              ))}
            </div>
          )}
          {/* git 变更定位钮（markdown 预览/分栏 + 有变更时）：循环滚动到下一个变更块并闪烁；
              新文件无 HEAD 基线、整篇即新增 → 只显示「新文件」徽标（定位无意义） */}
          {!isBinaryView && isMarkdown && !gitState.diffActive && (viewMode === "split" || viewMode === "preview") && (gitIsNewFile || mdChgRanges.length > 0) && (
            gitIsNewFile ? (
              <span
                title={t("新文件：相对 HEAD 无基线，整篇均为新增")}
                style={{ position: "absolute", right: 16, bottom: 14, zIndex: 30,
                  display: "inline-flex", alignItems: "center", gap: 5,
                  fontSize: 11, fontFamily: "var(--font-mono, ui-monospace, monospace)", color: "#16a34a",
                  border: "1px solid rgba(22,163,74,.4)", borderRadius: 999, padding: "4px 12px",
                  background: "var(--bg,#fff)", boxShadow: "0 3px 10px rgba(0,0,0,.15)" }}>
                {t("新文件")}
              </span>
            ) : (
              <button type="button" onClick={gotoMdChg}
                title={t("定位到下一个 git 变更块（循环）")}
                style={{ position: "absolute", right: 16, bottom: 14, zIndex: 30,
                  display: "inline-flex", alignItems: "center", gap: 5,
                  fontSize: 11, fontFamily: "var(--font-mono, ui-monospace, monospace)", color: "#7c3aed",
                  border: "1px solid rgba(124,58,237,.4)", borderRadius: 999, padding: "4px 12px",
                  background: "var(--bg,#fff)", cursor: "pointer", boxShadow: "0 3px 10px rgba(0,0,0,.15)" }}>
                {t("⇋ {n} 处改动 · 定位", { n: mdChgRanges.length })}
              </button>
            )
          )}
          {askState && (
            <div style={{ position: "absolute", inset: 0, zIndex: 500,
                display: "flex", alignItems: "center", justifyContent: "center",
                background: "rgba(0,0,0,0.35)" }}>
              <div style={{ width: 360, padding: "16px 18px", borderRadius: 12,
                background: "var(--bg,#fff)", border: "1px solid var(--border,#ddd)",
                boxShadow: "0 12px 40px rgba(0,0,0,0.25)", fontSize: 13 }}>
                {/* blockers 标题列表 */}
                <div style={{ marginBottom: 10 }}>
                  {(askState.blockers || []).map((b: any, bi: number) => (
                    <div key={bi} style={{ fontWeight: 600, fontSize: 14, marginBottom: 4 }}>{b.title}</div>
                  ))}
                </div>
                <div style={{ fontFamily: "var(--font-mono,ui-monospace,monospace)", color: "var(--text-dim,#888)", fontSize: 12, marginBottom: 14, wordBreak: "break-all" }}>{askState.path}</div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  {/* 按 blockers 声明的 actions 渲染按钮（save/discard 专属 dirty；cancel 恒有） */}
                  {(askState.blockers || []).some((b: any) => b.actions.includes("save")) && (
                    <button
                      type="button"
                      onClick={() => { doSave(false, () => { const b0 = (askState.blockers || [])[0]; if (b0 && b0.onSave) b0.onSave(); (window as any).__aitiEditor._setDirty(askState.path, false); closeAsk(true); }); }}
                      style={T.btn}
                    >{t("保存并关闭")}</button>
                  )}
                  {(askState.blockers || []).some((b: any) => b.actions.includes("discard")) && (
                    <button
                      type="button"
                      onClick={() => { const b0 = (askState.blockers || [])[0]; if (b0 && b0.onDiscard) b0.onDiscard(); (window as any).__aitiEditor._setDirty(askState.path, false); closeAsk(true); }}
                      style={T.btn}
                    >{t("不保存关闭")}</button>
                  )}
                  <button
                    type="button"
                    onClick={() => closeAsk(false)}
                    style={{ ...T.btn, border: "none", background: "transparent" }}
                  >{t("取消")}</button>
                </div>
              </div>
            </div>
          )}
          {/* 磁盘已修改提示（切回时检测到 mtime 变化） */}
          {extChange && (
            <div style={{ position: "absolute", inset: 0, zIndex: 500,
                display: "flex", alignItems: "center", justifyContent: "center",
                background: "rgba(0,0,0,0.35)" }}>
              <div style={{ width: 360, padding: "16px 18px", borderRadius: 12,
                background: "var(--bg,#fff)", border: "1px solid var(--border,#ddd)",
                boxShadow: "0 12px 40px rgba(0,0,0,0.25)", fontSize: 13 }}>
                <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 4 }}>{t("磁盘上的文件已被修改")}</div>
                <div style={{ color: "var(--text-dim,#888)", fontSize: 12, marginBottom: 14, wordBreak: "break-all" }}>{filePath}</div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    onClick={async () => {
                      const cache = (window as any).__aitiEditor._cacheGet(filePath);
                      const original = cache ? cache.original : "";
                      const local = editorRef.current ? editorRef.current.getValue() : (meta ? meta.content : "");
                      if (!original || !local) { setNotice({ kind: "err", text: "\u7F3A\u5C11\u539F\u59CB\u5185\u5BB9\uFF0C\u65E0\u6CD5\u5408\u5E76" }); return; }
                      const encU = meta && meta.encoding ? "&encoding=" + encodeURIComponent(meta.encoding) : "";
                      try {
                        const r = await api("/raw?filePath=" + encodeURIComponent(filePath) + encU);
                        const d = await r.json();
                        if (d.error) { setNotice({ kind: "err", text: d.error }); return; }
                        const disk = d.content || "";
                        const dmp = await (window as any).__aitiEditor.loadDmp();
                        const patches = dmp.patch_make(original, local);
                        const [merged, results] = dmp.patch_apply(patches, disk);
                        const failCount = Array.isArray(results) ? results.filter(Boolean).length : 0;
                        const ed = editorRef.current;
                        if (ed) ed.setValue(merged);
                        initialContentRef.current = merged;
                        const c = (window as any).__aitiEditor._cacheGet(filePath);
                        if (c) { c.content = merged; c.original = merged; c.baseMtimeMs = (extChange && extChange.diskMtimeMs) || Date.now(); }
                        baseMtimeRef.current = (extChange && extChange.diskMtimeMs) || Date.now();
                        diskSigRef.current = { mtimeMs: baseMtimeRef.current, size: (extChange && extChange.diskSize) || merged.length };
                        setDirty(false); (window as any).__aitiEditor._setDirty(filePath, false);
                        setExtChange(null);
                        const msg = failCount > 0 ? "\u5408\u5E76\u5B8C\u6210\uFF08" + (results.length - failCount) + "/" + results.length + " \u6210\u529F\uFF09" : "\u5DF2\u5408\u5E76\uFF08\u7528\u6237\u6539\u52A8\u5DF2\u5E94\u7528\u4E8E\u65B0\u7248\u672C\uFF09";
                        setNotice({ kind: "ok", text: msg });
                      } catch (e: any) { setNotice({ kind: "err", text: "\u5408\u5E76\u5931\u8D25\uFF1A" + (e && e.message || e) }); }
                    }}
                    style={T.btn}
                  >{t("合并")}</button>
                  <button
                    type="button"
                    onClick={() => {
                      const encU = meta && meta.encoding ? "&encoding=" + encodeURIComponent(meta.encoding) : "";
                      api("/raw?filePath=" + encodeURIComponent(filePath) + encU)
                        .then((r) => r.json())
                        .then((d) => {
                          if (d.error) { setNotice({ kind: "err", text: d.error }); return; }
                          const content = d.content || "";
                          const ed = editorRef.current;
                          if (ed) ed.setValue(content);
                          initialContentRef.current = content;
                          const cache = (window as any).__aitiEditor._cacheGet(filePath);
                          if (cache) { cache.content = content; cache.original = content; cache.baseMtimeMs = (extChange && extChange.diskMtimeMs) || Date.now(); }
                          baseMtimeRef.current = (extChange && extChange.diskMtimeMs) || Date.now();
                          diskSigRef.current = { mtimeMs: baseMtimeRef.current, size: (extChange && extChange.diskSize) || content.length };
                          setDirty(false); (window as any).__aitiEditor._setDirty(filePath, false);
                          setExtChange(null); setNotice({ kind: "ok", text: "\u5DF2\u52A0\u8F7D\u78C1\u76D8\u7248\u672C" });
                        })
                        .catch((e) => setNotice({ kind: "err", text: String(e) }));
                    }}
                    style={T.btn}
                  >{t("加载磁盘")}</button>
                  <button
                    type="button"
                    onClick={() => { setExtChange(null); setNotice({ kind: "warn", text: "\u4FDD\u7559\u5F53\u524D\u7F16\u8F91\uFF08\u4FDD\u5B58\u65F6\u5C06\u68C0\u6D4B\u51B2\u7A81\uFF09" }); }}
                    style={T.btn}
                  >{t("保留当前")}</button>
                </div>
              </div>
            </div>
          )}
          {aiPop && (
            <div style={{ position: "absolute", top: aiPop.top, left: aiPop.left, zIndex: 100,
              display: "flex", gap: 4, padding: "4px 8px",
              background: "var(--bg,#fff)", border: "1px solid var(--border,#d0d0d0)",
              borderRadius: 8, boxShadow: "0 4px 12px rgba(0,0,0,0.15)", fontSize: 11 }}>
              <button title={t("插入 @文件#行 引用到当前会话输入框（不发送）")} onClick={() => { doMention(); setAiPop(null); }} style={{ ...T.btn, padding: "2px 8px", gap: 4 }}>@</button>
              <button title={t("插入 @引用到新会话输入框（不发送）")} onClick={() => { doMentionNewSession(); setAiPop(null); }} style={{ ...T.btn, padding: "2px 8px", gap: 4 }}>{t("@ 到新会话")}</button>
              <button title={t("选区写入当前会话输入框，自主决定是否发送")} onClick={() => aiInsert(t("重构这段代码：\n"))} style={{ ...T.btn, padding: "2px 8px", gap: 4 }}>{t("重构")}</button>
              <button title={t("立即以 steer 发送到当前会话")} onClick={() => aiAction(t("解释这段代码：\n"))} style={{ ...T.btn, padding: "2px 8px", gap: 4 }}>{t("解释")}</button>
              {isMarkdown && detectTable(editorRef.current) && (
                <button title={t("按列宽对齐光标所在 Markdown 表格（Alt+Shift+F 同款）")} onClick={() => { formatTable(editorRef.current); setAiPop(null); }} style={{ ...T.btn, padding: "2px 8px", gap: 4 }}>{t("表格优化")}</button>
              )}
              {/* External selection actions — same msg-popover-top-action contract as msg-smart
                  cards (registerTopicItem(topic, { id, label, title?, onClick(text, cwd) })).
                  e.g. aiti-msg-share renders its share button here automatically. */}
              {getTopicItems<{ id: string; label: string; title?: string; onClick: (text: string, cwd?: string) => void }>("msg-popover-top-action").map((a) => (
                <button key={a.id || a.label} title={a.title || a.label || ""}
                  onClick={() => { try { a.onClick(selText, cwd); } catch { /* provider error must not break the bar */ } setAiPop(null); }}
                  style={{ ...T.btn, padding: "2px 8px", gap: 4 }}>{a.label}</button>
              ))}
            </div>
          )}
        </div>
      )}
      {/* 底部状态栏：编码（点击弹菜单）· 行数 · 文件大小 · 只读提示——统计信息集中在此，顶部工具栏只留高频操作 */}
      {!isBinaryView && (
        <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "3px 12px",
          borderTop: "1px solid var(--border,#e0e0e0)", fontSize: 11,
          color: "var(--text-dim,#888)", background: "var(--bg,#fff)", flexShrink: 0 }}>
          <span style={{ flexShrink: 0, fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>
            {meta && displayLineCount != null ? t("{n} 行", { n: displayLineCount }) : ""}
          </span>
          <span style={{ flexShrink: 0, fontFamily: "var(--font-mono, ui-monospace, monospace)" }}
            title={meta ? t("{n} 字节", { n: meta.size }) : ""}>{formatSize(meta ? meta.size : 0)}</span>
          {isReadOnly && <span style={{ color: "var(--warn, #f59e0b)", flexShrink: 0 }}>{t("超 1MB 只读")}</span>}
          <span style={{ flex: "1 1 auto" }} />
          <span style={{ flexShrink: 0 }}>{language}</span>
          {/* 编码徽标（点击弹编码菜单；向上弹出） */}
          <div style={{ position: "relative", flexShrink: 0 }}>
            <button
              type="button"
              onClick={() => setShowEnc(!showEnc)}
              style={{ ...T.btn, padding: "2px 7px", fontSize: 11, fontFamily: "var(--font-mono, ui-monospace, monospace)",
                color: (meta && meta.encoding && meta.encoding !== "utf-8") ? "var(--warn, #f59e0b)" : "var(--text-dim,#888)" }}
              title={"\u7F16\u7801\uFF1A" + ((meta && encDisplay(meta.encoding, meta.hasBOM)) || "UTF-8") + "\uFF08\u70B9\u51FB\u4EE5\u7F16\u7801\u91CD\u65B0\u6253\u5F00 / \u4FDD\u5B58\uFF09"}
            >{(meta && encDisplay(meta.encoding, meta.hasBOM)) || "UTF-8"}</button>
            {showEnc && (
              <div style={{ position: "absolute", bottom: "100%", right: 0, zIndex: 110,
                display: "flex", flexDirection: "column", gap: 1, padding: 6, minWidth: 210,
                background: "var(--bg,#fff)", border: "1px solid var(--border,#d0d0d0)", borderRadius: 10,
                boxShadow: "0 4px 12px rgba(0,0,0,0.15)", fontSize: 12 }}>
                <div style={{ padding: "4px 10px", fontWeight: 600, fontSize: 11, color: "var(--text-dim,#888)" }}>{t("以编码重新打开（不保存当前改动）")}</div>
                {ENCODINGS.map((e) => {
                  const cur = !e.id.startsWith("utf-8-bom") && ((meta && meta.encoding === e.id) || (e.id === "utf-8" && (!meta || meta.encoding !== "gbk") && !(meta && meta.hasBOM))) && e.id !== "auto";
                  const bomCur = e.id === "utf-8-bom" && meta && meta.hasBOM;
                  return (
                    <button
                      type="button" key={e.id}
                      onClick={() => { setShowEnc(false); setOpenEncoding(e.id === "auto" ? "auto" : (e.id === "utf-8-bom" ? "utf-8" : e.id)); }}
                      style={{ ...T.btn, justifyContent: "flex-start", textAlign: "left", background: "transparent", border: "none", padding: "5px 10px", fontSize: 12,
                        color: (cur || bomCur) ? "#4f8ef7" : "inherit", fontWeight: (cur || bomCur) ? 600 : 400 }}
                    >{e.label + ((cur || bomCur) ? "  \u2713" : "")}</button>
                  );
                })}
                <div style={{ height: 1, background: "var(--border,#eee)", margin: "3px 2px" }} />
                <div style={{ padding: "4px 10px", fontWeight: 600, fontSize: 11, color: "var(--text-dim,#888)" }}>{t("以编码保存（另存为新编码）")}</div>
                {ENCODINGS.filter((e) => e.id !== "auto").map((e) => (
                  <button
                    type="button" key={"s-" + e.id}
                    onClick={() => {
                      setShowEnc(false);
                      const enc = e.id === "utf-8-bom" ? { encoding: "utf-8", hasBOM: true } : { encoding: e.id, hasBOM: meta ? meta.hasBOM === true : false };
                      doSave(false, undefined, enc);
                    }}
                    style={{ ...T.btn, justifyContent: "flex-start", textAlign: "left", background: "transparent", border: "none", padding: "5px 10px", fontSize: 12 }}
                  >{e.label}</button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      {/* 批量关闭未保存确认浮层（任意 phase 可见） */}
      {batchAskModal}
      <NotesDock identity={filePath} kind="text" title={filePath.split(/[\\/]/).pop() || filePath}
        anchor={() => {
          const ed = editorRef.current;
          const sel = ed?.getSelection ? ed.getSelection() : null;
          const pos = ed?.getPosition ? ed.getPosition() : null;
          const start = sel?.startLineNumber ?? pos?.lineNumber ?? 1;
          const end = sel?.endLineNumber ?? start;
          return { kind: "text-range", startLine: Math.min(start, end), endLine: Math.max(start, end) };
        }}
        hint={t("按当前选区或光标行添加")} />
      {/* 文件信息弹窗（⋯ 菜单） */}
      {fileInfoModal}
      {/* 移动到弹窗（⋯ 菜单「移动到...」） */}
      {moveOpen ? <MoveToDialog filePath={filePath} root={cwd || filePath.slice(0, filePath.lastIndexOf("/")) || "/"} onClose={() => setMoveOpen(false)} onMoved={onMoveDone} /> : null}
      {/* Word import: hidden file input + preview dialog */}
      <input ref={importInputRef} type="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" style={{ display: "none" }} onChange={onImportWordFile} />
      {importWord && (
        <div style={{ position: "fixed", inset: 0, zIndex: 600, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
          onClick={(e) => { if (e.target === e.currentTarget && !importBusy) setImportWord(null); }}>
          <div style={{ width: "min(820px, 96vw)", maxHeight: "88vh", display: "flex", flexDirection: "column", gap: 10, padding: 16,
            borderRadius: 12, background: "var(--bg,#fff)", border: "1px solid var(--border,#ddd)", boxShadow: "0 12px 40px rgba(0,0,0,0.3)", fontSize: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <FileTypeIcon name="x.docx" size={18} />
              <b style={{ fontSize: 14 }}>{t("导入 Word")}</b>
              <span title={importWord.fileName} style={{ color: "var(--text-dim,#888)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 360 }}>{importWord.fileName}</span>
              <span style={{ flex: "1 1 auto" }} />
              <button type="button" disabled={importBusy} onClick={() => setImportWord(null)} style={{ ...T.btn, padding: "2px 9px" }}>✕</button>
            </div>
            {importWord.warnings.length > 0 && (
              <div style={{ maxHeight: 96, overflow: "auto", padding: "6px 9px", borderRadius: 6, background: "rgba(217,119,6,0.12)", color: "var(--warn,#b45309)", lineHeight: 1.5 }}>
                {importWord.warnings.map((w, i) => <div key={i}>• {w}</div>)}
              </div>
            )}
            <div style={{ display: "flex", alignItems: "center", gap: 10, color: "var(--text-dim,#888)" }}>
              <span>{t("{n} 张图片", { n: importWord.images.length })}</span>
              <span>·</span>
              <span>{t("{n} 个字符", { n: importWord.markdown.length })}</span>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ flexShrink: 0 }}>{t("保存路径")}</span>
              <input value={importWord.targetPath} onChange={(e) => setImportWord((cur) => cur ? { ...cur, targetPath: e.target.value } : cur)}
                style={{ flex: "1 1 auto", minWidth: 0, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--border,#d0d0d0)", background: "var(--bg,#fff)", color: "inherit", fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 11 }} />
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
              <input type="checkbox" checked={importWord.aiRepair}
                onChange={(e) => setImportWord((cur) => cur ? { ...cur, aiRepair: e.target.checked } : cur)} />
              <span>{t("AI 进一步修复（默认关）：保存后把原始 Word 与导出的 Markdown 一起 @ 给 AI")}</span>
            </label>
            <textarea readOnly value={importWord.markdown} spellCheck={false}
              style={{ flex: "1 1 auto", minHeight: 200, maxHeight: "44vh", resize: "vertical", padding: 10, borderRadius: 8, border: "1px solid var(--border,#d0d0d0)", background: "var(--bg-panel,#f8f8f8)", color: "inherit", fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 11, lineHeight: 1.5, whiteSpace: "pre-wrap" }} />
            <div style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" disabled={importBusy} onClick={aiOptimizeImportedWord} style={{ ...T.btn, gap: 5 }}>✨ {t("AI 优化")}</button>
              <button type="button" disabled={importBusy} onClick={() => { void saveImportedWord(); }} style={{ ...T.btn, background: "var(--primary,#4f8ef7)", color: "#fff", borderColor: "transparent" }}>{importBusy ? t("保存中…") : t("保存并打开")}</button>
              <button type="button" disabled={importBusy} onClick={() => setImportWord(null)} style={T.btn}>{t("取消")}</button>
            </div>
          </div>
        </div>
      )}
      {/* 瞬时反馈 toast：挂在根容器（任意 phase 可见） */}
      {toast && (
        <div style={{ position: "absolute", top: 40, left: "50%", transform: "translateX(-50%)", zIndex: 700,
          pointerEvents: "none", maxWidth: "70%", padding: "6px 14px", borderRadius: 999,
          background: toast.kind === "err" ? "rgba(220,38,38,0.92)" : toast.kind === "warn" ? "rgba(217,119,6,0.92)" : "rgba(22,101,52,0.92)",
          color: "#fff", fontSize: 12, lineHeight: 1.4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
          boxShadow: "0 4px 14px rgba(0,0,0,0.25)" }}>{toast.text}</div>
      )}
    </div>
  );
}
