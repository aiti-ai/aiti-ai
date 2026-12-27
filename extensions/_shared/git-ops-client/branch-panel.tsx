/**
 * git-ops-client · shared branch panel (menu-unify plan M3: stacked sections → tabs) + chip badge.
 *
 * Consumers (session-manager collapsed-header chip / new-session picker / aiti-folder toolbar)
 * inline it from bundle source; react hooks delegate via the host alias (_shared convention);
 * apiUrl is injected by the consumer (basePath-aware).
 *
 * Layout (2026-11-25): header (branch + ahead/behind + dirty badge + worktree-mode toggle) →
 * tab bar (Branches / Graph / Stash / Worktree*) → tab body. The tab selection persists per
 * floatKey ("gitops.panel.tab:<floatKey>"); the worktree tab appears only when the consumer
 * injects the host worktree callbacks. The commit detail card lives in commit-card.tsx (shared
 * with GraphView) and opens as a full-cover overlay; the lane renderer lives in graph-art.tsx.
 *
 * Hard theme rule (§2 v2 promotion): every color goes through host CSS vars
 * （--bg/--bg-hover/--border/--text/--text-muted/--text-dim/--accent/--font-mono），
 * translucent derivations always use color-mix with a var base — zero hardcoded color values; acceptance = dark/light theme screenshot comparison.
 *
 * Data: fetched once on open (refs/log/stash), locally refreshed after write operations — zero polling.
 * Worktree section data and operations are injected by the consumer (the host /api/worktrees* exception bypasses the engine, §2).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clampToViewport, fixedOrigin, zoomFactorOf } from "../popup-anchor";
import { createGitOpsApi } from "./api.mjs";
import { assignLanes, parseGraphRows } from "./graph-lanes.mjs";
import { graphLineStyle, GraphLaneArt, GraphRefChip } from "./graph-art";
import { CommitCard } from "./commit-card";
import { BranchRowMenu } from "./row-menu";
import { openGitReviewRange } from "./review-open.mjs";
import { buildAtText, openNewSessionWithExtSvc } from "../new-session-cwd";
import { makeT } from "./i18n.mjs";
import { buildMergeAiPrompt } from "./merge-ai-prompt.mjs";
import type { MergePreview, MergeResult } from "./use-worktree";

/* ── chip badge (right end of the collapsed header; non-git / engine-absent is gated off by the consumer) ── */

export function BranchChipBadge(p: {
  branch: string;
  dirtyCount?: number;
  open?: boolean;
  compact?: boolean;   // small screen: ⎇ icon only (title keeps the full text)
  title?: string;
}) {
  const label = p.compact ? "" : p.branch;
  return (
    <span
      data-branch-chip="1"
      title={p.title ?? `${p.branch}${p.dirtyCount ? ` · ${p.dirtyCount}` : ""}`}
      style={{
        display: "inline-flex", alignItems: "center", gap: 5,
        fontFamily: "var(--font-mono)", fontSize: 10.5,
        color: p.open ? "var(--accent)" : "var(--text)",
        background: "var(--bg-hover)",
        border: "1px solid " + (p.open ? "var(--accent)" : "var(--border)"),
        borderRadius: 6, padding: "2.5px 8px", cursor: "pointer",
        maxWidth: p.compact ? 26 : 150, lineHeight: 1.3, flexShrink: 0,
      }}
    >
      <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" style={{ flexShrink: 0 }}>
        <circle cx="4" cy="3.5" r="1.8" /><circle cx="4" cy="12.5" r="1.8" /><circle cx="12" cy="3.5" r="1.8" />
        <path d="M4 5.3v5.4M12 5.3c0 3-3 3.6-6 4.1" />
      </svg>
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      {typeof p.dirtyCount === "number" && p.dirtyCount > 0 && !p.compact ? (
        <span style={{ color: "var(--text-dim)", fontSize: 9.5, flexShrink: 0 }}>{p.dirtyCount}</span>
      ) : null}
    </span>
  );
}

/* ── panel ── */

export interface BranchPanelProps {
  apiUrl: (p: string) => string;
  cwd: string;
  homeDir?: string;
  locale?: string;
  open: boolean;
  onClose: () => void;
  /** chip 按钮视口矩形（getBoundingClientRect；面板右对齐其右缘、展开其下） */
  anchor: { left: number; top: number; right: number; bottom: number } | null;
  /** Open on this tab the first time the panel shows (e.g. a toolbar worktree button opens the
   *  Worktrees tab). Later tab choices persist per floatKey as before. */
  initialTab?: string;
  /** worktree 例外（宿主 /api/worktrees* 数据与操作，消费方注入） */
  projectRoot?: string | null;
  worktrees?: { path: string; branch?: string; isMain?: boolean }[];
  currentWorktreePath?: string | null;
  onSelectWorktree?: (path: string) => void;
  onCreateWorktree?: (branch: string) => Promise<{ path?: string; error?: string } | void>;
  onRemoveWorktree?: (path: string, force: boolean) => Promise<{ dirty?: boolean; error?: string } | void>;
  onWorktreeChanged?: () => void;
  /** Merge & cleanup (host /api/worktrees/merge). The worktree merge menu only shows when onPreviewMerge is injected. */
  onPreviewMerge?: (path: string, targetBranch?: string) => Promise<{ preview?: MergePreview; error?: string }>;
  onMergeWorktree?: (path: string, options: {
    strategy: "ff" | "no-ff";
    expectedTargetHead: string;
    cleanup?: boolean;
    deleteBranch?: boolean;
    targetBranch?: string;
  }) => Promise<{ result?: MergeResult; error?: string; code?: string; conflicts?: string[] }>;
  onAbortMerge?: (path: string, expectedTargetHead: string, targetBranch?: string) => Promise<{ error?: string }>;
  /** Hand a merge to a fresh AI session (the consumer starts it; the prompt is built here). */
  onAiMerge?: (args: { cwd: string; prompt: string }) => Promise<{ sessionId?: string; error?: string }>;
  /** Worktree list load state: an empty list reads as loading / failed instead of "no worktrees". */
  worktreesLoading?: boolean;
  worktreesError?: string | null;
  /** 块级 -p（aiti-cmd PTY；缺席不渲染按钮） */
  pty?: {
    available: boolean;
    stashInteractive: (mode: "push" | "apply", index?: number) => Promise<{ ok: boolean; error?: string }>;
  };
  /** 写操作成功后通知消费方（刷新其他 git 面板） */
  onChanged?: () => void;
  /** Client-side service resolution (getExtService wrapper): needed by Git Review direct-open / @ to a new session; hides the corresponding buttons when absent */
  extSvc?: <T>(key: string) => T | undefined;
  /** Lazy-load v2: deterministically materialize a lazy extension's client before consuming its
   *  ext services. aiti-git-review is lazy (ui.clientImmediately:false) — ".open" registers at
   *  materialize, ".work" only after its review UI's first mount; without this the Review
   *  button is silent-dead while the extension never loaded. Passed through to CommitCard. */
  ensureMaterialized?: (id: string) => Promise<boolean> | undefined;
  /** Subscribe to client service up/down (present the review UI once ".work" registers after
   *  materialize; event-driven, no polling; absent → best-effort). Passed through to CommitCard. */
  onExtServiceChange?: (cb: (key: string, phase: "up" | "down") => void) => (() => void) | null | undefined;
  /** Open a workspace file (folder injects; absent hides the "Open" button in the commit card) */
  openFile?: (absPath: string) => void;
  /** aiti-float persistence key (the panel portals to body with no data-ext-item ancestor, so it must be explicit; each consumer passes its own) */
  floatKey?: string;
  /** Host-injected portal (host-shim createPortal) for the row "…" menu. Client bundles must NOT import react-dom
   *  directly (some consumer vite builds leave raw process.env refs → import-time crash); absent → in-tree fallback. */
  createPortal?: (children: any, container: Element | DocumentFragment) => any;
}

const PANEL_W = 330;

/** A load that never settles (dropped mobile connection, stalled request) is given up after this. */
const LOAD_TIMEOUT_MS = 15000;

/** Tab persistence key, scoped per floatKey so the four mounts remember independently. */
const tabStorageKey = (floatKey?: string) => "gitops.panel.tab:" + (floatKey || "default");

export function BranchPanel(p: BranchPanelProps) {
  const t = useMemo(() => makeT(p.locale), [p.locale]);
  const api = useMemo(() => createGitOpsApi({ apiUrl: p.apiUrl }), [p.apiUrl]);
  const [refsData, setRefsData] = useState<any>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [wtMode, setWtMode] = useState<boolean>(() => {
    try { return localStorage.getItem("gitops.panel.wtMode") === "1"; } catch { return false; }
  });
  const [remotesOpen, setRemotesOpen] = useState(false);
  const [log, setLog] = useState<{ lines: string[]; nextCursor: number | null }>({ lines: [], nextCursor: null });
  const [logCursor, setLogCursor] = useState(0);
  // graph view branch filter ("" = HEAD; dsh-better-sidebar borrow plan §2.1)
  const [logRef, setLogRef] = useState("");
  const [stash, setStash] = useState<any[]>([]);
  const [stashFiles, setStashFiles] = useState<Record<number, { tracked: string[]; untracked: string[] }>>({});
  const [expandedStash, setExpandedStash] = useState<number | null>(null);
  const [checkedExtract, setCheckedExtract] = useState<Set<string>>(() => new Set());
  const [partOpen, setPartOpen] = useState(false);
  const [partChecked, setPartChecked] = useState<Set<string> | null>(null);
  const [dropConfirm, setDropConfirm] = useState<number | null>(null);
  const [conflict, setConflict] = useState<{ ref: string; files: string[] } | null>(null);
  const [createAt, setCreateAt] = useState<{ from: string; suggested?: string } | null>(null);
  const [createName, setCreateName] = useState("");
  // ── commit detail card (graph row click; the card itself lives in commit-card.tsx) ──
  const [commitSha, setCommitSha] = useState<string | null>(null);
  // ── branch-row "…" menu + row-level ops (branch-row-menu plan §3.2) ──
  const [rowMenu, setRowMenu] = useState<{ kind: "branch" | "remote" | "tag"; name: string; anchor: { left: number; top: number; right: number; bottom: number } } | null>(null);
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [renameAt, setRenameAt] = useState<{ name: string; value: string } | null>(null);
  const [delAt, setDelAt] = useState<{ name: string; force: boolean } | null>(null);
  const [wtNewOpen, setWtNewOpen] = useState(false);
  const [wtNewName, setWtNewName] = useState("");
  const [wtForceRemove, setWtForceRemove] = useState<string | null>(null);
  const [wtMenu, setWtMenu] = useState<string | null>(null);
  const [wtMerge, setWtMerge] = useState<{
    entry: { path: string; branch?: string; isMain?: boolean };
    cleanup: boolean;
    targetBranch: string;
    loading: boolean;
    preview: MergePreview | null;
    previewError: string | null;
    alwaysAi: boolean;
    /** The user toggled alwaysAi by hand: a re-preview no longer overrides it. */
    alwaysAiTouched: boolean;
    aiCleanup: boolean;
    prompt: string;
    conflicts: string[];
    discard: string[];
    aiCwdMode: "cwd" | "target" | "custom";
    aiCwdCustom: string;
    mergeStarted: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  // In-flight load: aborted on timeout, close, cwd change or a newer refresh, so a hung fetch
  // can never leave the panel on "Loading…" forever.
  const loadAbort = useRef<AbortController | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  // ── tabs (menu-unify plan M3): persisted per floatKey; worktree tab only when injected ──
  const [tab, setTabState] = useState<string>(() => {
    try { return localStorage.getItem(tabStorageKey(p.floatKey)) || "branches"; } catch { return "branches"; }
  });
  const setTab = useCallback((next: string) => {
    setTabState(next);
    try { localStorage.setItem(tabStorageKey(p.floatKey), next); } catch { /* storage unavailable: session-only */ }
  }, [p.floatKey]);
  const activeTab = tab === "worktree" && !p.onCreateWorktree ? "branches" : tab;

  // An explicit opener (toolbar worktree button) wins over the persisted tab for that opening;
  // the user's own tab clicks afterwards behave as usual.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (p.open && !wasOpen.current && p.initialTab) setTabState(p.initialTab);
    wasOpen.current = p.open;
  }, [p.open, p.initialTab]);

  const refreshData = useCallback(async () => {
    loadAbort.current?.abort();
    if (!p.cwd) { setLoadError(t("noRepo")); return; }
    const ac = new AbortController();
    loadAbort.current = ac;
    const timer = setTimeout(() => ac.abort(), LOAD_TIMEOUT_MS);
    setLoadError(null);
    try {
      const [r, g, s] = await Promise.all([
        api.refs(p.cwd, { signal: ac.signal }),
        api.log(p.cwd, 0, { ref: logRef, signal: ac.signal }),
        api.stashList(p.cwd, { signal: ac.signal }),
      ]);
      if (loadAbort.current !== ac) return; // superseded by a newer load or a close
      if (r.data?.aborted) { setLoadError(t("loadTimeout")); return; }
      if (r.status === 404 || r.status === 0) { setLoadError(r.data?.error || "HTTP " + r.status); return; }
      if (r.status !== 200) { setLoadError(r.data?.error || "HTTP " + r.status); setRefsData(null); return; }
      setRefsData(r.data);
      setLog({ lines: g.data?.lines ?? [], nextCursor: g.data?.nextCursor ?? null });
      setLogCursor(0);
      setStash(s.data?.items ?? []);
    } catch (e) {
      if (loadAbort.current !== ac) return;
      setLoadError(e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(timer);
      if (loadAbort.current === ac) loadAbort.current = null;
    }
  }, [api, p.cwd, logRef, t]);

  // Fetch once on open (refetch when cwd changes); no cwd at all is a visible state, not a spinner.
  useEffect(() => {
    if (!p.open) return;
    if (!p.cwd) { setLoadError(t("noRepo")); return; }
    void refreshData();
  }, [p.open, p.cwd, refreshData, t]);

  // Closing the panel or unmounting drops the in-flight load: its late answer must not land
  // on a stale panel.
  useEffect(() => {
    if (p.open) return;
    loadAbort.current?.abort();
    loadAbort.current = null;
  }, [p.open]);
  useEffect(() => () => { loadAbort.current?.abort(); }, []);

  const loadMoreLog = useCallback(async () => {
    if (!p.cwd || log.nextCursor == null) return;
    const g = await api.log(p.cwd, log.nextCursor, { ref: logRef });
    if (g.status === 200) {
      setLog((prev) => ({ lines: [...prev.lines, ...(g.data?.lines ?? [])], nextCursor: g.data?.nextCursor ?? null }));
      setLogCursor(log.nextCursor);
    }
  }, [api, p.cwd, log.nextCursor, logRef]);

  // graph branch filter switch: clearing lines + bumping refreshData identity reloads page 0 with the ref
  const switchGraphRef = useCallback((ref: string) => {
    setLogRef(ref);
    setLog({ lines: [], nextCursor: null });
  }, []);

  const graphRows = useMemo(() => assignLanes(parseGraphRows(log.lines)), [log.lines]);

  // Positioning: right-align to the chip, expand below it; if it doesn't fit below, compress the height (scroll inside the panel, never flip up — the mockup shape)
  useLayoutEffect(() => {
    if (!p.open || !p.anchor) return;
    const el = boxRef.current;
    const width = Math.min(PANEL_W, window.innerWidth - 16);
    let left = p.anchor.right - width;
    let top = (p.anchor.bottom ?? 0) + 6;
    const maxH = window.innerHeight - top - 8;
    if (el) {
      const c = clampToViewport(left, top, width, Math.min(el.offsetHeight, Math.max(maxH, 120)), 8);
      left = c.left; top = c.top;
    }
    const o = fixedOrigin(el);
    const z = zoomFactorOf(el);
    setPos((cur) => (cur && cur.left === (left - o.x) / z && cur.top === (top - o.y) / z ? cur : { left: (left - o.x) / z, top: (top - o.y) / z }));
  });

  // Close on outside click (except the chip itself — the chip onClick is the single toggle) + Escape
  useEffect(() => {
    if (!p.open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (boxRef.current?.contains(target)) return;
      if (target && typeof (target as Element).closest === "function" && (target as Element).closest("[data-branch-chip]")) return;
      if (target && typeof (target as Element).closest === "function" && (target as Element).closest("[data-branch-row-menu]")) return;
      p.onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") p.onClose(); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [p.open, p.onClose]);

  const run = useCallback(async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await fn(); } finally { setBusy(false); }
  }, [busy]);

  const afterWrite = useCallback(() => {
    void refreshData();
    p.onChanged?.();
  }, [refreshData, p.onChanged]);

  /** Checkout pipeline with the 409 three-way conflict card. Explicit (menu "Checkout") — ignores the global wtMode toggle. */
  const doCheckout = useCallback((ref: string) => run(async () => {
    const r = await api.checkout(p.cwd, ref);
    if (r.status === 409 && r.data?.conflict) { setConflict({ ref, files: r.data.files ?? [] }); return; }
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    afterWrite();
  }), [run, api, p.cwd, afterWrite]);

  /** Open as a worktree: switch directly when a same-named worktree exists; otherwise the host creates it (and switches project automatically) */
  const openAsWorktree = useCallback(async (branchName: string) => {
    if (!p.onCreateWorktree) { setError("worktree unavailable"); return; }
    const existing = (p.worktrees ?? []).find((w) => w.branch === branchName);
    if (existing) { p.onSelectWorktree?.(existing.path); p.onClose(); return; }
    const r = await p.onCreateWorktree(branchName);
    if (r && typeof r === "object" && r.error) { setError(r.error); return; }
    p.onClose();
  }, [p.onCreateWorktree, p.worktrees, p.onSelectWorktree, p.onClose]);

  /** Unified pipeline for the checkout family: 409 → three-way conflict card (declared after openAsWorktree — its deps array reads it at render time) */
  const switchTo = useCallback((ref: string) => run(async () => {
    if (wtMode) { await openAsWorktree(ref); return; }
    await doCheckout(ref);
  }), [run, wtMode, doCheckout, openAsWorktree]);

  /** Remote branch → ensure the same-named local branch first (no tracking semantics, MVP), then worktree/checkout */
  const ensureLocalBranch = useCallback(async (remoteRef: string): Promise<string | null> => {
    const short = remoteRef.replace(/^[^/]+\//, "");
    if ((refsData?.branches ?? []).includes(short)) return short;
    const r = await api.branchCreate(p.cwd, short, remoteRef, false);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return null; }
    return short;
  }, [refsData, api, p.cwd]);

  const onBranchRow = useCallback((branch: string, isRemote = false) => run(async () => {
    const target = isRemote ? await ensureLocalBranch(branch) : branch;
    if (!target) return;
    if (wtMode) await openAsWorktree(target);
    else await switchTo(target);
  }), [run, ensureLocalBranch, wtMode, openAsWorktree, switchTo]);

  const submitCreate = useCallback((from?: string) => run(async () => {
    const name = createName.trim();
    if (!name) return;
    if (wtMode) {
      const cr = await api.branchCreate(p.cwd, name, from, false);
      if (cr.status !== 200) { setError(cr.data?.error ?? "HTTP " + cr.status); return; }
      setCreateAt(null); setCreateName("");
      await openAsWorktree(name);
      return;
    }
    const r = await api.branchCreate(p.cwd, name, from, true);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setCreateAt(null); setCreateName("");
    afterWrite();
  }), [run, createName, wtMode, api, p.cwd, openAsWorktree, afterWrite]);

  const submitWtNew = useCallback(() => run(async () => {
    const name = wtNewName.trim();
    if (!name) return;
    const r = await p.onCreateWorktree?.(name);
    if (r && typeof r === "object" && r.error) { setError(r.error); return; }
    setWtNewOpen(false); setWtNewName("");
    p.onWorktreeChanged?.();
    p.onClose();
  }), [run, wtNewName, p.onCreateWorktree, p.onWorktreeChanged, p.onClose]);

  const submitWtRemove = useCallback((path: string, force: boolean) => run(async () => {
    const r = await p.onRemoveWorktree?.(path, force);
    if (r && typeof r === "object" && r.dirty && !force) { setWtForceRemove(path); return; }
    if (r && typeof r === "object" && r.error) { setError(r.error); return; }
    setWtForceRemove(null);
    p.onWorktreeChanged?.();
  }), [run, p.onRemoveWorktree, p.onWorktreeChanged]);

  // ── worktree merge & cleanup ──
  /** Fetch one preview for (source, target) and fold the answer into the open card.
   *  A blocked / conflicting preview preselects the AI handoff: the local buttons could not run. */
  const loadWtPreview = useCallback((entry: { path: string; branch?: string; isMain?: boolean }, targetBranch: string) => {
    setWtMerge((prev) => prev
      ? { ...prev, entry, targetBranch, loading: true, preview: null, previewError: null, conflicts: [], mergeStarted: false }
      : prev);
    void (async () => {
      const r = await p.onPreviewMerge?.(entry.path, targetBranch || undefined);
      setWtMerge((prev) => {
        if (!prev || prev.entry.path !== entry.path || prev.targetBranch !== targetBranch) return prev;
        const preview = r?.preview ?? null;
        return {
          ...prev,
          loading: false,
          preview,
          previewError: r?.error ?? null,
          alwaysAi: prev.alwaysAiTouched ? prev.alwaysAi : (preview?.state === "conflict" || preview?.state === "blocked"),
        };
      });
    })();
  }, [p.onPreviewMerge]);

  /** Open the merge card for one worktree; the preview is a single read-only request (no polling). */
  const openWtMerge = useCallback((entry: { path: string; branch?: string; isMain?: boolean }, cleanup: boolean) => {
    setWtMenu(null);
    const targetBranch = (p.worktrees ?? []).find((w) => w.isMain)?.branch ?? "";
    setWtMerge({ entry, cleanup, targetBranch, loading: true, preview: null, previewError: null, alwaysAi: false, alwaysAiTouched: false, aiCleanup: false, prompt: "", conflicts: [], discard: [], aiCwdMode: "cwd", aiCwdCustom: "", mergeStarted: false });
    loadWtPreview(entry, targetBranch);
  }, [loadWtPreview, p.worktrees]);

  const changeWtSource = useCallback((path: string) => {
    const entry = (p.worktrees ?? []).find((w) => w.path === path);
    if (!entry) return;
    loadWtPreview(entry, wtMerge?.targetBranch ?? "");
  }, [p.worktrees, wtMerge?.targetBranch, loadWtPreview]);

  const changeWtTarget = useCallback((targetBranch: string) => {
    if (!wtMerge) return;
    // The dirty-file list belongs to the target checkout: a new target starts unmarked.
    setWtMerge((prev) => prev ? { ...prev, discard: [] } : prev);
    loadWtPreview(wtMerge.entry, targetBranch);
  }, [wtMerge, loadWtPreview]);

  const toggleWtDiscard = useCallback((path: string) => {
    setWtMerge((prev) => {
      if (!prev) return prev;
      const marked = prev.discard.includes(path);
      return { ...prev, discard: marked ? prev.discard.filter((x) => x !== path) : [...prev.discard, path] };
    });
  }, []);

  const toggleWtDiscardAll = useCallback(() => {
    setWtMerge((prev) => {
      if (!prev) return prev;
      const files = (prev.preview?.targetDirtyFiles ?? []).map((f) => f.path);
      const all = files.length > 0 && files.every((f) => prev.discard.includes(f));
      return { ...prev, discard: all ? [] : files };
    });
  }, []);

  const submitWtMerge = useCallback((strategy: "ff" | "no-ff") => run(async () => {
    const m = wtMerge;
    if (!m?.preview?.targetHead) return;
    const r = await p.onMergeWorktree?.(m.entry.path, {
      strategy,
      expectedTargetHead: m.preview.targetHead,
      cleanup: m.cleanup,
      deleteBranch: m.cleanup,
      ...(m.targetBranch ? { targetBranch: m.targetBranch } : {}),
    });
    if (r?.result) {
      setWtMerge(null);
      const cleanupErrors = r.result.cleanup?.errors ?? [];
      if (cleanupErrors.length > 0) setError(cleanupErrors.join("; "));
      setToast(m.cleanup && cleanupErrors.length === 0 ? t("mergeCleanupDone") : t("mergeDone"));
      p.onWorktreeChanged?.();
      p.onChanged?.();
      return;
    }
    if (r?.code === "conflict") {
      setWtMerge((prev) => prev ? { ...prev, mergeStarted: true, conflicts: r.conflicts ?? [] } : prev);
      return;
    }
    setError(r?.error ?? "merge failed");
  }), [run, wtMerge, p, t]);

  const submitWtAbort = useCallback(() => run(async () => {
    const m = wtMerge;
    if (!m?.preview?.targetHead) return;
    const r = await p.onAbortMerge?.(m.entry.path, m.preview.targetHead, m.targetBranch || undefined);
    if (r?.error) { setError(r.error); return; }
    setToast(t("mergeAborted"));
    p.onWorktreeChanged?.();
    p.onChanged?.();
    loadWtPreview(m.entry, m.targetBranch);
  }), [run, wtMerge, p, t, loadWtPreview]);

  /** Build the handoff prompt and let the consumer start the AI session. */
  const submitWtAi = useCallback(() => run(async () => {
    const m = wtMerge;
    if (!m) return;
    const targetBranch = m.preview?.targetBranch ?? m.targetBranch;
    const targetPath = m.preview?.targetPath
      ?? (p.worktrees ?? []).find((w) => w.branch === targetBranch)?.path
      ?? p.projectRoot ?? p.cwd;
    const sourceBranch = m.preview?.sourceBranch ?? m.entry.branch ?? "";
    if (!sourceBranch || !targetBranch) { setError(t("mergeTargetUnknown")); return; }
    const prompt = buildMergeAiPrompt({
      sourceBranch,
      sourcePath: m.entry.path,
      targetBranch,
      targetPath,
      conflicts: m.conflicts.length ? m.conflicts : (m.preview?.conflicts ?? []),
      discardFiles: m.discard.filter((path) => (m.preview?.targetDirtyFiles ?? []).some((f) => f.path === path)),
      blockers: (m.preview?.blockers ?? []).map((b) => b.detail ? `${b.code} (${b.detail})` : b.code),
      mergeStarted: m.mergeStarted,
      userPrompt: m.prompt,
      autoCleanup: m.cleanup && m.aiCleanup,
    });
    const aiCwd = m.aiCwdMode === "target" ? targetPath
      : m.aiCwdMode === "custom" ? (m.aiCwdCustom.trim() || p.cwd)
        : p.cwd;
    const r = await p.onAiMerge?.({ cwd: aiCwd, prompt });
    if (r?.error) { setError(r.error); return; }
    setWtMerge(null);
    setToast(r?.sessionId ? t("aiMergeStarted", r.sessionId.slice(0, 8)) : t("aiMergeStartedShort"));
  }), [run, wtMerge, p, t]);

  const expandStash = useCallback((index: number) => run(async () => {
    if (expandedStash === index) { setExpandedStash(null); return; }
    const f = await api.stashFiles(p.cwd, index);
    if (f.status !== 200) { setError(f.data?.error ?? "HTTP " + f.status); return; }
    setStashFiles((prev) => ({ ...prev, [index]: { tracked: f.data.tracked ?? [], untracked: f.data.untracked ?? [] } }));
    setCheckedExtract(new Set([...(f.data.tracked ?? []), ...(f.data.untracked ?? [])]));
    setExpandedStash(index);
  }), [run, expandedStash, api, p.cwd]);

  const extractChecked = useCallback((index: number) => run(async () => {
    const paths = [...checkedExtract];
    if (paths.length === 0) return;
    const r = await api.stashApply(p.cwd, index, { paths });
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setExpandedStash(null);
    afterWrite();
  }), [run, checkedExtract, api, p.cwd, afterWrite]);

  const stashAct = useCallback((index: number, opts: { pop?: boolean } = {}) => run(async () => {
    const r = await api.stashApply(p.cwd, index, opts);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    afterWrite();
  }), [run, api, p.cwd, afterWrite]);

  const dropStash = useCallback((index: number) => run(async () => {
    const r = await api.stashDrop(p.cwd, index);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setDropConfirm(null);
    afterWrite();
  }), [run, api, p.cwd, afterWrite]);

  const submitPartialStash = useCallback(() => run(async () => {
    const checked = [...(partChecked ?? [])];
    if (checked.length === 0) return;
    const dirtyFiles = refsData?.dirtyFiles ?? [];
    const includeUntracked = checked.some((s) => dirtyFiles.find((f: any) => f.path === s)?.xy === "??");
    const r = await api.stashPush(p.cwd, { message: "aiti-git-ops partial", includeUntracked, paths: checked });
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setPartOpen(false);
    afterWrite();
  }), [run, partChecked, refsData, api, p.cwd, afterWrite]);

  const stashInteractive = useCallback((mode: "push" | "apply", index?: number) => run(async () => {
    const r = await p.pty?.stashInteractive(mode, index);
    if (r?.ok) setToast(t("stashInteractiveDone"));
    else setError((r?.error) || t("stashInteractiveFail"));
  }), [run, p.pty, t]);

  const repoDir = () => String(refsData?.repo || p.cwd || "");

  // ── branch-row helpers (branch-row-menu plan §3.2) ──
  const metaOf = useCallback((name: string) => refsData?.branchMeta?.[name], [refsData]);

  /** Commit-age label: relative under 30 days (i18n aware), then ISO date. */
  const fmtRel = useCallback((ts: number) => {
    if (!ts) return "";
    const diff = Date.now() / 1000 - ts;
    if (diff < 60) return t("relNow");
    if (diff < 3600) return t("relMin", Math.floor(diff / 60));
    if (diff < 86400) return t("relHour", Math.floor(diff / 3600));
    if (diff < 30 * 86400) return t("relDay", Math.floor(diff / 86400));
    return new Date(ts * 1000).toISOString().slice(0, 10);
  }, [t]);

  /** Review baseline candidate for a local branch: upstream → main/master/origin/main/origin/master, skipping the row itself. */
  const findReviewBase = useCallback((name: string) => {
    const branchList: string[] = refsData?.branches ?? [];
    const remoteList: string[] = refsData?.remotes ?? [];
    const up = String(refsData?.branchMeta?.[name]?.up || "");
    for (const c of [up, "main", "master", "origin/main", "origin/master"]) {
      if (!c || c === name) continue;
      if (branchList.includes(c) || remoteList.includes(c)) return c;
    }
    return null;
  }, [refsData]);

  const copyText = useCallback(async (s: string, okMsg?: string) => {
    try {
      await navigator.clipboard.writeText(s);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = s;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch { /* clipboard unavailable: silent */ }
      ta.remove();
    }
    if (okMsg) setToast(okMsg);
  }, []);

  /** Row "…" menu → action dispatcher. Async failures land on the panel error bar. */
  const runRowAction = useCallback((action: string) => {
    const rm = rowMenu;
    if (!rm) return;
    const { kind, name } = rm;
    setRowMenu(null);
    if (action === "view") {
      const meta = metaOf(name);
      if (meta?.sha) setCommitSha(meta.sha);
      return;
    }
    if (action === "copy") { void copyText(name, t("copyDone")); return; }
    if (action === "createFrom") {
      const sug = kind === "tag" ? "tag/" + name.replace(/[^\w.-]+/g, "-") : "";
      setCreateAt({ from: name, ...(sug ? { suggested: sug } : {}) });
      setCreateName(sug);
      return;
    }
    if (action === "rename") { setRenameAt({ name, value: name }); return; }
    if (action === "delete") { setDelAt({ name, force: false }); return; }
    if (action === "checkout") {
      void run(async () => {
        const target = kind === "remote" ? await ensureLocalBranch(name) : name;
        if (!target) return;
        await doCheckout(target);
      });
      return;
    }
    if (action === "wt") {
      void run(async () => {
        const target = kind === "remote" ? await ensureLocalBranch(name) : name;
        if (!target) return;
        await openAsWorktree(target);
      });
      return;
    }
    if (action === "push") {
      void run(async () => {
        const r = await api.push(p.cwd, { remote: "origin", branch: name, setUpstream: true });
        if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
        setToast(t("pushDone"));
        afterWrite();
      });
      return;
    }
    if (action === "at") {
      const short = kind === "remote" ? name.replace(/^[^/]+\//, "") : name;
      const wt = (p.worktrees ?? []).find((w) => w.branch === short);
      const dir = wt?.path || repoDir();
      const text = `${buildAtText(dir, true)}${t("branchAtNewLabel", name)}`;
      void openNewSessionWithExtSvc({ text, targetDir: dir, targetPath: dir, currentCwd: p.cwd, apiUrl: p.apiUrl, extSvc: p.extSvc });
      return;
    }
    if (action === "chat") {
      // @ to chat: reference the branch's directory (worktree preferred, else repo root) into the
      // open composer via the host composer service (session-manager insertSessionReference pattern).
      const svc = p.extSvc?.("pi-web.composer") as { get?: (name: string) => unknown } | undefined;
      const get = svc && typeof svc.get === "function" ? (n: string) => svc.get!(n) : null;
      if (!get) return;
      const setInputValue = get("setInputValue") as ((value: string) => void) | undefined;
      if (typeof setInputValue !== "function") return;
      const short = kind === "remote" ? name.replace(/^[^/]+\//, "") : name;
      const wt = (p.worktrees ?? []).find((w) => w.branch === short);
      const dir = wt?.path || repoDir();
      const ta = (get("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined)?.current;
      const prev = ta ? ta.value : "";
      setInputValue(prev.trim() ? `${prev.trimEnd()}\n${buildAtText(dir, true)}` : buildAtText(dir, true));
      const focus = get("focusComposer") as (() => void) | undefined;
      if (typeof focus === "function") focus();
      return;
    }
    if (action === "review") {
      const baseRef = findReviewBase(name);
      if (!baseRef) return;
      void run(async () => {
        const mb = await api.mergeBase(p.cwd, [baseRef, name]);
        if (mb.status !== 200) { setError(mb.data?.error ?? "HTTP " + mb.status); return; }
        const base = String(mb.data?.sha || "");
        if (!base) { setError("merge-base empty"); return; }
        await openGitReviewRange({
          extSvc: p.extSvc, ensureMaterialized: p.ensureMaterialized, onExtServiceChange: p.onExtServiceChange,
          open: { path: repoDir(), base, ref2: name },
        });
      });
      return;
    }
  }, [rowMenu, metaOf, copyText, t, run, ensureLocalBranch, doCheckout, openAsWorktree, api, p.cwd, p.worktrees, p.extSvc, p.apiUrl, p.ensureMaterialized, p.onExtServiceChange, afterWrite, repoDir, findReviewBase]);

  /** Rename: branch -m via the engine; keep the row selected post-write. */
  const submitRename = useCallback(() => run(async () => {
    if (!renameAt) return;
    const newName = renameAt.value.trim();
    if (!newName || newName === renameAt.name) { setRenameAt(null); return; }
    const r = await api.branchRename(p.cwd, renameAt.name, newName);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setRenameAt(null);
    setToast(t("renameDone", newName));
    afterWrite();
  }), [run, renameAt, api, p.cwd, t, afterWrite]);

  /** Two-stage delete: safe -d first; when git rejects (unmerged) escalate to the -D confirm card. */
  const submitDelete = useCallback((force: boolean) => run(async () => {
    if (!delAt) return;
    const r = await api.branchDelete(p.cwd, delAt.name, force);
    if (r.status !== 200) {
      if (!force) { setDelAt({ name: delAt.name, force: true }); return; }
      setError(r.data?.error ?? "HTTP " + r.status);
      setDelAt(null);
      return;
    }
    setDelAt(null);
    setToast(t("deleteDone", delAt.name));
    afterWrite();
  }), [run, delAt, api, p.cwd, t, afterWrite]);

  /** The "⋯" trigger rect → row-menu state (kind-tagged hover keys keep namespaces apart). */
  const openRowMenu = useCallback((e: React.MouseEvent, kind: "branch" | "remote" | "tag", name: string) => {
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setRowMenu({ kind, name, anchor: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } });
  }, []);

  /** Right-aligned row meta: `sha · relative time` (title keeps full sha + upstream). */
  const rowMetaEl = useCallback((name: string) => {
    const meta = refsData?.branchMeta?.[name];
    if (!meta?.sha) return null;
    return (
      <span title={`${meta.sha}${meta.up ? ` · ${meta.up}` : ""}`} style={{ fontFamily: "var(--font-mono)", fontSize: 9.5, color: "var(--text-dim)", whiteSpace: "nowrap" as const, flexShrink: 0 }}>
        {meta.sha.slice(0, 7)} · {fmtRel(meta.ts)}
      </span>
    );
  }, [refsData, fmtRel]);

  /** Row-end "⋯" trigger (subtle at rest for touch, full on hover/while its menu is open). */
  const kebabEl = useCallback((hk: string, kind: "branch" | "remote" | "tag", name: string) => (
    <button type="button" aria-haspopup="menu" aria-label={name}
      onClick={(e) => openRowMenu(e, kind, name)}
      onMouseEnter={() => setHoverKey(hk)}
      style={{ border: "none", background: "none", color: hoverKey === hk || rowMenu?.name === name ? "var(--text)" : "var(--text-dim)", cursor: "pointer", fontSize: 12, lineHeight: 1, padding: "0 2px", flexShrink: 0, opacity: hoverKey === hk || rowMenu?.name === name ? 1 : 0.55 }}>⋯</button>
  ), [hoverKey, rowMenu, openRowMenu]);

  if (!p.open) return null;

  const rowStyle = { display: "flex", alignItems: "center", gap: 7, padding: "4px 12px", fontSize: 12, cursor: "pointer", color: "var(--text)" } as const;

  const filtered = (list: string[]) => {
    const q = filter.trim().toLowerCase();
    return q ? list.filter((x) => x.toLowerCase().includes(q)) : list;
  };
  /** Time-descending sort by last-commit age (branch-row-menu v2.1): the current branch pins to
   *  the top, then newest first, name as the tiebreak. Refs without meta sink to the bottom. */
  const byRecency = (list: string[], pinCurrent?: string | null) =>
    [...list].sort((a, b) => {
      if (pinCurrent) {
        if (a === pinCurrent) return -1;
        if (b === pinCurrent) return 1;
      }
      const ta = refsData?.branchMeta?.[a]?.ts ?? 0;
      const tb = refsData?.branchMeta?.[b]?.ts ?? 0;
      if (tb !== ta) return tb - ta;
      return a.localeCompare(b);
    });
  const currentRef = refsData?.detached ? null : (refsData?.current ?? null);
  const branches = byRecency(filtered(refsData?.branches ?? []), currentRef);
  const tags = byRecency(filtered(refsData?.tags ?? []));
  const remotes = byRecency(filtered(refsData?.remotes ?? []));
  const showFilter = (refsData?.branches?.length ?? 0) + (refsData?.tags?.length ?? 0) >= 8;
  const dirtyCount = refsData?.dirtyCount ?? 0;

  const priBtn = (b: boolean) => ({
    height: 27, borderRadius: 7, display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
    fontSize: 11.5, cursor: b ? "not-allowed" : "pointer", fontWeight: 600,
    background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--accent)", opacity: b ? 0.6 : 1,
  } as const);
  const secBtn = () => ({
    height: 27, borderRadius: 7, display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
    fontSize: 11.5, cursor: "pointer", background: "var(--bg-hover)", color: "var(--text)", border: "1px solid var(--border)",
  } as const);
  const ghostBtn = () => ({
    height: 27, borderRadius: 7, display: "flex", alignItems: "center", justifyContent: "center",
    fontSize: 11.5, cursor: "pointer", background: "none", color: "var(--text-dim)", border: "none",
  } as const);
  const miniBtn = (disabled?: boolean) => ({
    height: 25, padding: "0 10px", borderRadius: 6, background: "var(--accent)", color: "var(--bg)",
    fontSize: 10.5, display: "inline-flex", alignItems: "center", whiteSpace: "nowrap" as const,
    border: "1px solid var(--accent)", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.6 : 1,
  } as const);
  const iconBtn = () => ({
    border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11,
    padding: "2px 3px", flexShrink: 0,
  } as const);

  const tabDefs = [
    { key: "branches", label: t("branches") },
    { key: "graph", label: t("graphShort") },
    { key: "stash", label: `${t("stash")}${stash.length ? ` (${stash.length})` : ""}` },
    ...(p.onCreateWorktree ? [{ key: "worktree", label: t("worktree") }] : []),
  ];

  return (
    <div
      ref={boxRef}
      // aiti-float floating-window contract (docs/aiti-web-ext-float-dialogs.md): desktop drag/resize/move/persistence +
      // an automatic ⛶ maximize button; small screens (≤640px) fill the viewport. pos="asis" first appears below the chip; restored after persistence.
      data-ext-float="1"
      data-ext-float-full="1"
      data-ext-float-pos="asis"
      data-ext-float-w={Math.min(PANEL_W, window.innerWidth - 16)}
      data-ext-float-h={Math.round(Math.min(window.innerHeight * 0.62, 620))}
      {...(p.floatKey ? { "data-ext-float-key": p.floatKey } : {})}
      style={{
        position: "fixed", zIndex: 1000,
        left: pos ? pos.left : -99999, top: pos ? pos.top : -99999, width: Math.min(PANEL_W, window.innerWidth - 16),
        height: "min(62vh, 620px)",
        display: "flex", flexDirection: "column",
        background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 10,
        boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 14%, transparent)",
        overflow: "hidden",
        fontFamily: "inherit", textAlign: "left",
      }}
    >
      {/* Current state: branch + dirty-file badge (click opens the partial-stash card) */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 12px", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          ⎇ {refsData?.current ?? (loadError ? t("noRepo") : t("loading"))}
        </span>
        {refsData?.aheadBehind ? (
          <span style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)", flexShrink: 0 }}>↑{refsData.aheadBehind[0]} ↓{refsData.aheadBehind[1]}</span>
        ) : null}
        <span style={{ flex: 1 }} />
        {typeof dirtyCount === "number" && dirtyCount > 0 ? (
          <button
            type="button"
            title={t("stashPartTitle")}
            onClick={() => {
              setPartOpen((v) => !v);
              setPartChecked(new Set((refsData?.dirtyFiles ?? []).map((f: any) => f.path)));
            }}
            style={{ fontSize: 10, color: "var(--text)", background: "color-mix(in srgb, var(--accent) 12%, transparent)",
              border: "1px solid color-mix(in srgb, var(--accent) 35%, transparent)", borderRadius: 5, padding: "1px 6px", cursor: "pointer", whiteSpace: "nowrap" as const, flexShrink: 0 }}
          >
            {t("dirty", dirtyCount)}
          </button>
        ) : null}
        <button type="button" title={t("wtModeOn")} onClick={() => {
          const next = !wtMode;
          setWtMode(next);
          try { localStorage.setItem("gitops.panel.wtMode", next ? "1" : "0"); } catch { /* ignore */ }
        }}
          style={{ fontSize: 10, color: wtMode ? "var(--accent)" : "var(--text-dim)", background: wtMode ? "color-mix(in srgb, var(--accent) 12%, transparent)" : "none",
            border: "1px solid " + (wtMode ? "color-mix(in srgb, var(--accent) 35%, transparent)" : "var(--border)"), borderRadius: 5, padding: "1px 6px", cursor: "pointer", whiteSpace: "nowrap" as const, flexShrink: 0 }}
        >wt</button>
        <button type="button" title={t("close")} onClick={p.onClose}
          style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 12, padding: "0 2px", flexShrink: 0 }}>✕</button>
      </div>

      {loadError ? (
        <div style={{ padding: "14px 12px", fontSize: 11.5, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" as const }}>{loadError}</span>
          <button type="button" onClick={() => void refreshData()}
            style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)", borderRadius: 5, fontSize: 11, padding: "3px 9px", cursor: "pointer", flexShrink: 0 }}>{t("retry")}</button>
        </div>
      ) : !refsData ? (
        <div style={{ padding: "14px 12px", fontSize: 11.5, color: "var(--text-muted)" }}>{t("loading")}</div>
      ) : (
        <>
          {/* Tab bar (menu-unify plan M3): Branches / Graph / Stash / Worktree* — persisted per floatKey */}
          <div style={{ display: "flex", gap: 2, padding: "5px 8px 0", borderBottom: "1px solid var(--border)", flexShrink: 0, overflowX: "auto" as const }}>
            {tabDefs.map((tb) => (
              <button key={tb.key} type="button" onClick={() => setTab(tb.key)}
                style={{ border: "none", background: "none", padding: "4px 9px", cursor: "pointer", fontSize: 11,
                  fontWeight: activeTab === tb.key ? 600 : 400,
                  color: activeTab === tb.key ? "var(--accent)" : "var(--text-dim)",
                  borderBottom: "2px solid " + (activeTab === tb.key ? "var(--accent)" : "transparent"),
                  whiteSpace: "nowrap" as const }}>
                {tb.label}
              </button>
            ))}
          </div>

          <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" as const, position: "relative" as const }}>
            {/* Worktree merge card (covers the body while open) */}
            {wtMerge ? (() => {
              const m = wtMerge;
              const conflicts = m.conflicts.length ? m.conflicts : (m.preview?.conflicts ?? []);
              const dirtyFiles = m.preview?.targetDirtyFiles ?? [];
              const dirtyMarked = dirtyFiles.filter((f) => m.discard.includes(f.path)).length;
              const blockerLabel = (code: string) => {
                const key = `mergeBlock_${code}`;
                const label = t(key);
                return label === key ? code : label;
              };
              const secondary = { ...miniBtn(), background: "var(--bg-hover)", color: "var(--text)", border: "1px solid var(--border)" } as const;
              const showPrompt = m.alwaysAi || m.preview?.state === "conflict" || m.mergeStarted || m.discard.length > 0;
              const bad = m.preview?.state === "conflict" || m.preview?.state === "blocked";
              const selectStyle = { height: 26, minWidth: 0, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 10.5, fontFamily: "var(--font-mono)", padding: "0 4px", outline: "none" } as const;
              const sourceOptions = (p.worktrees ?? []).filter((w) => !w.isMain);
              const targetOptions = (p.worktrees ?? []).filter((w) => !!w.branch);
              return (
                <div style={{ position: "absolute" as const, inset: 0, zIndex: 2, background: "var(--bg)", overflowY: "auto" as const, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 600 }}>{t("mergeTitle")}</span>
                    {m.cleanup ? <span style={{ fontSize: 9.5, color: "var(--text-dim)", border: "1px solid var(--border)", borderRadius: 4, padding: "1px 5px", whiteSpace: "nowrap" as const }}>{t("mergeCleanupChip")}</span> : null}
                    <span style={{ flex: 1 }} />
                    <button type="button" onClick={() => setWtMerge(null)} style={iconBtn()}>✕</button>
                  </div>
                  {sourceOptions.length > 0 && targetOptions.length > 0 ? (
                    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) auto minmax(0,1fr)", gap: 6, alignItems: "center" }}>
                      <select aria-label={t("mergeSource")} title={t("mergeSource")} disabled={m.mergeStarted || m.loading} value={m.entry.path} onChange={(e) => changeWtSource(e.target.value)} style={selectStyle}>
                        {sourceOptions.map((w) => <option key={w.path} value={w.path}>{w.branch ?? w.path}</option>)}
                        {sourceOptions.every((w) => w.path !== m.entry.path) ? <option value={m.entry.path}>{m.entry.branch ?? m.entry.path}</option> : null}
                      </select>
                      <span style={{ color: "var(--text-dim)", fontSize: 11 }}>→</span>
                      <select aria-label={t("mergeTarget")} title={t("mergeTarget")} disabled={m.mergeStarted || m.loading} value={m.targetBranch} onChange={(e) => changeWtTarget(e.target.value)} style={selectStyle}>
                        {targetOptions.map((w) => <option key={w.path} value={w.branch}>{w.branch}{w.isMain ? ` · ${t("worktreeMain")}` : ""}</option>)}
                      </select>
                    </div>
                  ) : (
                    <div style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)", overflowWrap: "anywhere" as const }}>
                      {t("mergeInto", m.preview?.sourceBranch ?? m.entry.branch ?? m.entry.path, m.preview?.targetBranch ?? m.targetBranch ?? "?")}
                    </div>
                  )}
                  {m.loading ? <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("mergeChecking")}</div> : null}
                  {m.previewError ? (
                    <div style={{ fontSize: 11, color: "var(--text)", display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" as const }}>{t("mergeCheckFailed")}: {m.previewError}</span>
                      <button type="button" onClick={() => loadWtPreview(m.entry, m.targetBranch)} style={miniBtn()}>{t("retry")}</button>
                    </div>
                  ) : null}
                  {m.preview ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, color: bad ? "var(--text)" : "var(--accent)", fontWeight: 600 }}>
                        <span style={{ width: 6, height: 6, borderRadius: 3, background: "currentColor", flexShrink: 0 }} />
                        {m.preview.state === "up_to_date" ? t("mergeStateUpToDate")
                          : m.preview.state === "fast_forward" ? t("mergeStateFastForward", m.preview.behind)
                          : m.preview.state === "clean" ? t("mergeStateClean")
                          : m.preview.state === "conflict" ? t("mergeStateConflict")
                          : t("mergeStateBlocked")}
                      </div>
                      {bad && m.alwaysAi ? <div style={{ fontSize: 10.5, color: "var(--text-dim)" }}>{t("mergeAiPreset")}</div> : null}
                      {m.preview.blockers.map((b) => (
                        <div key={b.code} style={{ color: "var(--text-muted)" }}>• {blockerLabel(b.code)}{b.detail ? ` (${b.detail})` : ""}</div>
                      ))}
                      {m.preview.sourceDirty ? <div style={{ color: "var(--text-muted)" }}>• {t("mergeSourceDirty")}</div> : null}
                      {conflicts.length > 0 ? (
                        <>
                          <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>{t("mergeConflicts", conflicts.length)}</div>
                          <div style={{ background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, padding: "6px 9px", fontFamily: "var(--font-mono)", fontSize: 10.5, maxHeight: 90, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2 }}>
                            {conflicts.map((f) => <span key={f} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{f}</span>)}
                          </div>
                        </>
                      ) : null}
                      {dirtyFiles.length > 0 ? (
                        <>
                          <div style={{ border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-hover)", overflow: "hidden", marginTop: 2 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 9px", fontSize: 10, color: "var(--text-dim)", borderBottom: "1px solid var(--border)" }}>
                              <span>{t("mergeDirtyFiles", dirtyFiles.length)}</span>
                              <span style={{ flex: 1 }} />
                              <button type="button" onClick={toggleWtDiscardAll}
                                style={{ border: "none", background: "none", color: "var(--accent)", fontSize: 10, padding: 0, cursor: "pointer" }}>
                                {dirtyMarked === dirtyFiles.length ? t("mergeClearAll") : t("mergeSelectAll")}
                              </button>
                            </div>
                            <div style={{ maxHeight: 150, overflowY: "auto" }}>
                              {dirtyFiles.map((f) => {
                                const marked = m.discard.includes(f.path);
                                return (
                                  <label key={f.path} title={f.path} style={{ display: "flex", alignItems: "center", gap: 7, padding: "3px 9px", fontSize: 10.5, cursor: "pointer" }}>
                                    <input type="checkbox" checked={marked} onChange={() => toggleWtDiscard(f.path)}
                                      style={{ accentColor: "var(--accent)", margin: 0, flexShrink: 0 }} />
                                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 9.5, color: "var(--text-dim)", width: 14, flexShrink: 0 }}>{f.xy.trim() || "M"}</span>
                                    <span style={{ fontFamily: "var(--font-mono)", color: marked ? "var(--text-dim)" : "var(--text)", textDecoration: marked ? "line-through" : "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, flex: 1, minWidth: 0 }}>{f.path}</span>
                                    {marked ? (
                                      <span style={{ fontSize: 9, color: "var(--accent)", border: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)", borderRadius: 4, padding: "0 4px", flexShrink: 0 }}>{t("mergeDiscardTag")}</span>
                                    ) : null}
                                  </label>
                                );
                              })}
                            </div>
                          </div>
                          <div style={{ fontSize: 10, color: "var(--text-dim)" }}>{t("mergeDiscardHint")}</div>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: m.alwaysAi ? "var(--text)" : "var(--text-muted)", cursor: "pointer" }}>
                    <input type="checkbox" checked={m.alwaysAi} onChange={(e) => setWtMerge((prev) => prev ? { ...prev, alwaysAi: e.target.checked, alwaysAiTouched: true } : prev)} />
                    {t("mergeAlwaysAi")}
                  </label>
                  {showPrompt ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                      <div style={{ fontSize: 10.5, color: "var(--text-dim)" }}>{t("mergePromptLabel")}</div>
                      <textarea value={m.prompt} onChange={(e) => setWtMerge((prev) => prev ? { ...prev, prompt: e.target.value } : prev)}
                        placeholder={t("mergePromptPlaceholder")} rows={3}
                        style={{ boxSizing: "border-box", width: "100%", resize: "vertical", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, padding: "5px 8px", outline: "none" }} />
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span style={{ fontSize: 10.5, color: "var(--text-dim)", flexShrink: 0 }}>{t("mergeAiCwd")}</span>
                        <select value={m.aiCwdMode}
                          title={m.aiCwdMode === "target" ? (m.preview?.targetPath ?? p.projectRoot ?? p.cwd) : m.aiCwdMode === "custom" ? m.aiCwdCustom : p.cwd}
                          onChange={(e) => setWtMerge((prev) => prev ? { ...prev, aiCwdMode: e.target.value as "cwd" | "target" | "custom" } : prev)}
                          style={{ ...selectStyle, height: 22, flex: 1 }}>
                          <option value="cwd">{t("mergeAiCwdCurrent")}</option>
                          <option value="target">{t("mergeAiCwdTarget")}</option>
                          <option value="custom">{t("mergeAiCwdCustom")}</option>
                        </select>
                      </div>
                      {m.aiCwdMode === "custom" ? (
                        <input value={m.aiCwdCustom}
                          onChange={(e) => setWtMerge((prev) => prev ? { ...prev, aiCwdCustom: e.target.value } : prev)}
                          placeholder={t("mergeAiCwdPlaceholder")}
                          style={{ boxSizing: "border-box", width: "100%", height: 25, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 10.5, fontFamily: "var(--font-mono)", padding: "0 8px", outline: "none" }} />
                      ) : null}
                      {m.alwaysAi ? (
                        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10.5, color: "var(--text-muted)", cursor: "pointer" }}>
                          <input type="checkbox" checked={m.aiCleanup} onChange={(e) => setWtMerge((prev) => prev ? { ...prev, aiCleanup: e.target.checked } : prev)} />
                          {t("mergeAiCleanup")}
                        </label>
                      ) : null}
                    </div>
                  ) : null}
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {m.preview && !m.mergeStarted && !m.alwaysAi ? (
                      <>
                        {m.preview.state === "fast_forward" ? (
                          <button type="button" disabled={busy} onClick={() => void submitWtMerge("ff")} style={miniBtn(busy)}>{m.cleanup ? t("mergeFastForwardCleanup") : t("mergeFastForward")}</button>
                        ) : null}
                        {m.preview.state === "clean" || m.preview.state === "fast_forward" ? (
                          <button type="button" disabled={busy} onClick={() => void submitWtMerge("no-ff")} style={secondary}>{m.cleanup ? t("mergeCommitCleanup") : t("mergeCommitBtn")}</button>
                        ) : null}
                        {m.preview.state === "up_to_date" && m.cleanup ? (
                          <button type="button" disabled={busy} onClick={() => void submitWtMerge("ff")} style={miniBtn(busy)}>{t("mergeCleanupOnly")}</button>
                        ) : null}
                      </>
                    ) : null}
                    {showPrompt ? (
                      <button type="button" disabled={busy} onClick={() => void submitWtAi()} style={miniBtn(busy)}>{t("mergeToAi")}</button>
                    ) : null}
                    {m.mergeStarted || m.preview?.mergeInProgressFromSource ? (
                      <button type="button" disabled={busy} onClick={() => void submitWtAbort()} style={secondary}>{t("mergeAbort")}</button>
                    ) : null}
                    <button type="button" onClick={() => setWtMerge(null)} style={secondary}>{t("cancel")}</button>
                  </div>
                </div>
              );
            })() : null}
            {/* Three-way conflict card (covers the body, mockup ③) */}
            {conflict ? (
              <div style={{ padding: "10px 12px" }}>
                <div style={{ fontSize: 12, fontWeight: 600, display: "flex", gap: 7, alignItems: "center" }}>
                  <span title="">⚠</span>{t("conflictTitle")} <span style={{ fontFamily: "var(--font-mono)" }}>{conflict.ref}</span>
                </div>
                <div style={{ fontSize: 11, color: "var(--text-muted)", margin: "5px 0 7px" }}>{t("conflictDesc", conflict.files.length)}</div>
                <div style={{ background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, padding: "6px 9px",
                  fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)", display: "flex", flexDirection: "column", gap: 3, maxHeight: 96, overflowY: "auto" }}>
                  {conflict.files.map((f) => (
                    <span key={f} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{f}</span>
                  ))}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 9 }}>
                  {p.onCreateWorktree ? (
                    <button type="button" disabled={busy} onClick={() => run(async () => { await openAsWorktree(conflict.ref); setConflict(null); })}
                      style={priBtn(busy)}>{t("conflictWt")}</button>
                  ) : null}
                  <button type="button" disabled={busy} onClick={() => run(async () => {
                    const r = await api.checkout(p.cwd, conflict.ref, "stash-then-switch");
                    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
                    setConflict(null); afterWrite();
                  })} style={secBtn()}>{t("conflictStash")}</button>
                  <button type="button" onClick={() => setConflict(null)} style={ghostBtn()}>{t("cancel")}</button>
                </div>
              </div>
            ) : partOpen ? (
              /* Partial-stash card (below mockup ③) */
              <div style={{ padding: "10px 12px" }}>
                <div style={{ fontSize: 12, fontWeight: 600, display: "flex", alignItems: "center", gap: 7 }}>
                  {t("stashPartTitle")}
                  <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10, fontWeight: 400, fontFamily: "var(--font-mono)" }}>{t("stashPartHint")}</span>
                </div>
                <div style={{ marginTop: 7, display: "flex", flexDirection: "column", maxHeight: 180, overflowY: "auto" }}>
                  {(refsData?.dirtyFiles ?? []).map((f: any) => {
                    const on = partChecked?.has(f.path) ?? false;
                    return (
                      <label key={f.path} style={{ display: "flex", alignItems: "center", gap: 7, fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)", padding: "2.5px 0", cursor: "pointer" }}>
                        <input type="checkbox" checked={on} onChange={(e) => {
                          setPartChecked((prev) => {
                            const next = new Set(prev ?? []);
                            if (e.target.checked) next.add(f.path); else next.delete(f.path);
                            return next;
                          });
                        }} style={{ accentColor: "var(--accent)", margin: 0, flexShrink: 0 }} />
                        <span style={{ color: f.xy === "??" ? "var(--text-dim)" : "var(--text)", width: 20, flexShrink: 0 }}>{f.xy}</span>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{f.path}</span>
                      </label>
                    );
                  })}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 9 }}>
                  <button type="button" disabled={busy || !partChecked?.size} onClick={submitPartialStash} style={miniBtn(busy || !partChecked?.size)}>{t("stashPartBtn")}</button>
                  {p.pty?.available ? (
                    <button type="button" disabled={busy} onClick={() => stashInteractive("push")}
                      style={{ fontSize: 10.5, color: "var(--text-dim)", background: "none", border: "none", cursor: "pointer", padding: 0 }}>{t("stashInteractive")}</button>
                  ) : null}
                </div>
                <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 7 }}>{t("stashPartNote")}；{t("stashExtractNote")}</div>
                <button type="button" onClick={() => setPartOpen(false)} style={{ ...ghostBtn(), marginTop: 9, width: "100%" }}>{t("cancel")}</button>
              </div>
            ) : activeTab === "branches" ? (
              <>
                {showFilter && (
                  <div style={{ padding: "8px 12px 0", flexShrink: 0 }}>
                    <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("filter")}
                      onKeyDown={(e) => { if (e.key === "Escape") { setFilter(""); } }}
                      style={{ width: "100%", height: 26, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6,
                        color: "var(--text)", fontSize: 11, padding: "0 9px", outline: "none" }} />
                  </div>
                )}

                {/* Branches */}
                <div style={{ paddingBottom: 2 }}>
                  {branches.map((b) => {
                    const isCur = !refsData.detached && b === refsData.current;
                    return (
                      <div key={b} className="gitops-row" onClick={() => void onBranchRow(b)} style={rowStyle}
                        onMouseEnter={() => setHoverKey("b:" + b)} onMouseLeave={() => setHoverKey((k) => (k === "b:" + b ? null : k))}>
                        {isCur
                          ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                          : <span style={{ width: 10, flexShrink: 0 }} />}
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{b}</span>
                        <span style={{ marginLeft: "auto", flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 6, paddingLeft: 6 }}>
                          {isCur && <span style={{ color: "var(--text-dim)", fontSize: 10 }}>{t("current")}</span>}
                          {rowMetaEl(b)}
                          {kebabEl("b:" + b, "branch", b)}
                        </span>
                      </div>
                    );
                  })}
                  {(refsData?.remotes?.length ?? 0) > 0 && (
                    <div onClick={() => setRemotesOpen((v) => !v)} style={{ ...rowStyle, color: "var(--text-muted)", fontSize: 11 }}>
                      <span style={{ width: 10, flexShrink: 0 }} />
                      {t("remotes", refsData.remotes.length)}
                    </div>
                  )}
                  {remotesOpen && remotes.map((b) => {
                    const hk = "r:" + b;
                    return (
                      <div key={b} className="gitops-row" onClick={() => void onBranchRow(b, true)} style={{ ...rowStyle, paddingLeft: 28 }}
                        onMouseEnter={() => setHoverKey(hk)} onMouseLeave={() => setHoverKey((k) => (k === hk ? null : k))}>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{b}</span>
                        <span style={{ marginLeft: "auto", flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 6, paddingLeft: 6 }}>
                          {rowMetaEl(b)}
                          {kebabEl(hk, "remote", b)}
                        </span>
                      </div>
                    );
                  })}
                </div>

                {/* Tag */}
                {tags.map((tag) => {
                  const hk = "t:" + tag;
                  return (
                    <div key={tag} style={{ display: "flex", alignItems: "center" }}>
                      <div className="gitops-row" onClick={() => void onBranchRow(tag)} style={{ ...rowStyle, flex: 1, minWidth: 0 }}
                        onMouseEnter={() => setHoverKey(hk)} onMouseLeave={() => setHoverKey((k) => (k === hk ? null : k))}>
                        <span style={{ width: 10, flexShrink: 0 }} />
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{tag}</span>
                        <span style={{ marginLeft: "auto", flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 6, paddingLeft: 8 }}>
                          <span style={{ color: "var(--text-dim)", fontSize: 10 }}>{t("tagCheckoutHint")}</span>
                          {rowMetaEl(tag)}
                          {kebabEl(hk, "tag", tag)}
                        </span>
                      </div>
                      <button type="button" title={t("createFromRef")} onClick={(e) => { e.stopPropagation(); setCreateAt({ from: tag, suggested: "tag/" + tag.replace(/[^\w.-]+/g, "-") }); setCreateName("tag/" + tag.replace(/[^\w.-]+/g, "-")); }}
                        style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11, padding: "4px 8px", flexShrink: 0 }}>⎘</button>
                    </div>
                  );
                })}

                {/* New branch */}
                <div style={{ display: "flex", gap: 6, margin: "10px 12px 2px", borderTop: "1px solid var(--border)", paddingTop: 8 }}>
                  <input value={createName} onChange={(e) => { setCreateName(e.target.value); setCreateAt((prev) => (prev ? { ...prev } : null)); }}
                    placeholder={t("newBranchPlaceholder")}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void submitCreate(createAt?.from); } }}
                    style={{ flex: 1, minWidth: 0, height: 25, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: "var(--font-mono)", padding: "0 8px", outline: "none" }} />
                  <button type="button" disabled={busy || !createName.trim()} onClick={() => void submitCreate(createAt?.from)} style={miniBtn(busy || !createName.trim())}>
                    {wtMode ? t("createWt") : t("createCheckout")}
                  </button>
                </div>
                {createAt?.from && createAt.from !== "HEAD" ? (
                  <div style={{ fontSize: 10, color: "var(--text-dim)", margin: "3px 12px 0" }}>{t("from")}: <span style={{ fontFamily: "var(--font-mono)" }}>{createAt.from}</span>
                    <button type="button" onClick={() => { setCreateAt(null); setCreateName(""); }} style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 10, padding: "0 4px" }}>✕</button>
                  </div>
                ) : null}

                {/* Rename (row menu entry; branch-row-menu plan §3.2) */}
                {renameAt ? (
                  <div style={{ margin: "8px 12px 2px", borderTop: "1px solid var(--border)", paddingTop: 8 }}>
                    <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 5 }}>{t("renameTitle")} · <span style={{ fontFamily: "var(--font-mono)", fontWeight: 400 }}>{renameAt.name}</span></div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input autoFocus value={renameAt.value} onChange={(e) => setRenameAt((p0) => (p0 ? { ...p0, value: e.target.value } : p0))}
                        placeholder={t("renamePlaceholder")}
                        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void submitRename(); } if (e.key === "Escape") setRenameAt(null); }}
                        style={{ flex: 1, minWidth: 0, height: 25, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--accent)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: "var(--font-mono)", padding: "0 8px", outline: "none" }} />
                      <button type="button" disabled={busy || !renameAt.value.trim()} onClick={() => void submitRename()} style={miniBtn(busy || !renameAt.value.trim())}>✓</button>
                      <button type="button" onClick={() => setRenameAt(null)} style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-muted)", borderRadius: 5, fontSize: 11, padding: "3px 9px", cursor: "pointer" }}>{t("cancel")}</button>
                    </div>
                  </div>
                ) : null}

                {/* Delete two-stage confirm (safe -d first; git rejects → -D confirm card; branch-row-menu plan §3.2) */}
                {delAt ? (
                  <div style={{ margin: "8px 12px 2px", padding: "8px 10px", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6 }}>
                    <div style={{ fontSize: 11.5, fontWeight: 600 }}>⚠ {delAt.force ? t("delForceTitle") : t("menuDelete")}</div>
                    <div style={{ fontSize: 10.5, color: "var(--text-muted)", margin: "4px 0 6px", fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
                      {delAt.name}{metaOf(delAt.name)?.sha ? ` · ${metaOf(delAt.name).sha.slice(0, 7)}` : ""}
                    </div>
                    {delAt.force ? <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 8 }}>{t("delForceNote")}</div> : null}
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" disabled={busy} onClick={() => void submitDelete(delAt.force)} style={miniBtn(busy)}>{delAt.force ? "Force" : t("menuDelete")}</button>
                      <button type="button" onClick={() => setDelAt(null)} style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-muted)", borderRadius: 5, fontSize: 11, padding: "3px 9px", cursor: "pointer" }}>{t("cancel")}</button>
                    </div>
                  </div>
                ) : null}
              </>
            ) : activeTab === "graph" ? (
              /* graph tab (borrow plan §2.1: lane-rendered --graph + ref badges + branch filter) */
              <div style={{ paddingBottom: 2 }}>
                <div style={{ display: "flex", alignItems: "center", padding: "8px 12px 4px" }}>
                  <select value={logRef} title={t("graphBranch")} onChange={(e) => switchGraphRef(e.target.value)}
                    style={{ height: 20, maxWidth: "100%", boxSizing: "border-box" as const, fontSize: 10,
                      fontFamily: "var(--font-mono)", color: "var(--text-muted)", background: "var(--bg-hover)",
                      border: "1px solid var(--border)", borderRadius: 5, padding: "0 4px", outline: "none", cursor: "pointer" }}>
                    <option value="">{t("graphBranchHead")}</option>
                    {(refsData?.branches ?? []).map((b: string) => <option key={b} value={b}>{b}</option>)}
                  </select>
                </div>
                {log.lines.length === 0 && <div style={{ padding: "2px 12px 4px", fontSize: 11, color: "var(--text-dim)" }}>{t("graphEmpty")}</div>}
                {graphRows.map((row, i) => row.raw !== undefined ? (
                  <div key={i} style={{ ...graphLineStyle, opacity: 0.7 }}>{row.raw}</div>
                ) : (
                  <div key={i} className="gitops-row" onClick={row.sha ? () => setCommitSha(row.sha.slice(0, 7)) : undefined}
                    title={row.sha ? t("commitView") : undefined}
                    style={{ ...graphLineStyle, cursor: row.sha ? "pointer" : "default", alignItems: "center" }}>
                    <GraphLaneArt graph={row.graph} lanes={row.lanes} prevLanes={row.prevLanes}
                      nodeCol={row.nodeCol} nodeLane={row.nodeLane} isHead={row.refs.some((r) => r.startsWith("HEAD"))} />
                    {row.sha ? <span style={{ color: "var(--accent)", flexShrink: 0 }}>{row.sha.slice(0, 7)}</span> : null}
                    {row.refs.map((r, ri) => <GraphRefChip key={ri} text={r} headLabel={t("graphRefHead")} />)}
                    {row.subject ? (
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, color: "var(--text-muted)" }}>{row.subject}</span>
                    ) : null}
                  </div>
                ))}
                {log.nextCursor != null && (
                  <button type="button" disabled={busy} onClick={() => void loadMoreLog()} style={{ display: "block", width: "100%", textAlign: "center" as const, padding: "5px 0", fontSize: 10, color: "var(--text-dim)", background: "none", border: "none", cursor: "pointer" }}>
                    {t("graphMore")}
                  </button>
                )}
              </div>
            ) : activeTab === "stash" ? (
              /* stash tab */
              <div style={{ paddingBottom: 6 }}>
                {stash.length === 0 && <div style={{ padding: "2px 12px 4px", fontSize: 11, color: "var(--text-dim)" }}>{t("stashEmpty")}</div>}
                {stash.map((it: any, idxFromEnd: number) => {
                  const index = stash.length - 1 - idxFromEnd; // stash@{0} = newest (first row)
                  const no = stash.length - 1 - idxFromEnd;
                  const files = stashFiles[index];
                  return (
                    <div key={it.sha + String(index)}>
                      <div style={{ display: "flex", alignItems: "center", gap: 7, padding: "4px 12px" }}>
                        <span className="gitops-row" onClick={() => void expandStash(index)} title={t("stashExpand")}
                          style={{ display: "flex", alignItems: "center", gap: 7, flex: 1, minWidth: 0, cursor: "pointer", fontSize: 12 }}>
                          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--accent)", flexShrink: 0 }}>{`stash@{${no}}`}</span>
                          <span style={{ color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, fontSize: 11 }}>{it.message}</span>
                        </span>
                        <button type="button" title={t("stashApply")} onClick={() => void stashAct(index)} style={iconBtn()}>↧</button>
                        <button type="button" title={t("stashPop")} onClick={() => void stashAct(index, { pop: true })} style={iconBtn()}>⤓</button>
                        <button type="button" title={t("stashDrop")} onClick={() => setDropConfirm(index)} style={iconBtn()}>✕</button>
                      </div>
                      {expandedStash === index && files ? (
                        <div style={{ margin: "2px 12px 6px", padding: "6px 9px", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6 }}>
                          <div style={{ maxHeight: 110, overflowY: "auto" }}>
                            {[...files.tracked.map((f) => ({ f, u: false })), ...files.untracked.map((f) => ({ f, u: true }))].map(({ f, u }) => {
                              const on = checkedExtract.has(f);
                              return (
                                <label key={f} style={{ display: "flex", alignItems: "center", gap: 7, fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)", padding: "2px 0", cursor: "pointer" }}>
                                  <input type="checkbox" checked={on} onChange={(e) => {
                                    setCheckedExtract((prev) => {
                                      const next = new Set(prev);
                                      if (e.target.checked) next.add(f); else next.delete(f);
                                      return next;
                                    });
                                  }} style={{ accentColor: "var(--accent)", margin: 0, flexShrink: 0 }} />
                                  <span style={{ color: u ? "var(--text-dim)" : "var(--text)", flexShrink: 0 }}>{u ? "??" : "M "}</span>
                                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{f}</span>
                                </label>
                              );
                            })}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
                            <button type="button" disabled={busy || checkedExtract.size === 0} onClick={() => void extractChecked(index)} style={miniBtn(busy || checkedExtract.size === 0)}>{t("stashExtract")}</button>
                            {p.pty?.available ? (
                              <button type="button" disabled={busy} onClick={() => stashInteractive("apply", index)} style={{ fontSize: 10.5, color: "var(--text-dim)", background: "none", border: "none", cursor: "pointer", padding: 0 }}>{t("stashInteractive")}</button>
                            ) : null}
                          </div>
                          <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 5 }}>{t("stashExtractNote")}</div>
                        </div>
                      ) : null}
                      {dropConfirm === index ? (
                        <div style={{ margin: "2px 12px 6px", padding: "8px 10px", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6 }}>
                          <div style={{ fontSize: 11.5, fontWeight: 600 }}>⚠ {t("dropConfirmTitle")}</div>
                          <div style={{ fontSize: 10.5, color: "var(--text-muted)", margin: "4px 0 8px", fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
                            stash@{`{${index}}`} {it.sha} · {it.message}
                          </div>
                          <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 8 }}>{t("dropConfirmNote")}</div>
                          <div style={{ display: "flex", gap: 6 }}>
                            <button type="button" disabled={busy} onClick={() => void dropStash(index)} style={miniBtn(busy)}>{t("stashDrop")}</button>
                            <button type="button" onClick={() => setDropConfirm(null)} style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-muted)", borderRadius: 5, fontSize: 11, padding: "3px 9px", cursor: "pointer" }}>{t("cancel")}</button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              /* worktree tab: renders only when the consumer provides the host worktree callbacks (folder has no such side) */
              <div style={{ paddingBottom: 2 }}>
                {(p.worktrees ?? []).length === 0 && p.worktreesError ? (
                  <div style={{ padding: "6px 12px", fontSize: 11, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" as const }}>{p.worktreesError === "timeout" ? t("loadTimeout") : p.worktreesError}</span>
                    <button type="button" onClick={() => p.onWorktreeChanged?.()} style={miniBtn()}>{t("retry")}</button>
                  </div>
                ) : (p.worktrees ?? []).length === 0 && p.worktreesLoading ? (
                  <div style={{ padding: "6px 12px", fontSize: 11, color: "var(--text-muted)" }}>{t("loading")}</div>
                ) : null}
                {(p.worktrees ?? []).map((w) => {
                  const isCur = w.path === p.currentWorktreePath;
                  if (wtForceRemove === w.path) {
                    return (
                      <div key={w.path} style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 12px", background: "color-mix(in srgb, var(--text) 6%, transparent)", fontSize: 11 }}>
                        <span style={{ flex: 1, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{t("worktreeForceConfirm")}</span>
                        <button type="button" disabled={busy} onClick={() => void submitWtRemove(w.path, true)} style={miniBtn(busy)}>Force</button>
                        <button type="button" onClick={() => setWtForceRemove(null)} style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-muted)", borderRadius: 5, fontSize: 11, padding: "3px 9px", cursor: "pointer" }}>{t("cancel")}</button>
                      </div>
                    );
                  }
                  return (
                    <div key={w.path}>
                      <div style={{ display: "flex", alignItems: "center" }}>
                        <div className="gitops-row" onClick={() => { p.onSelectWorktree?.(w.path); p.onClose(); }} title={w.path} style={{ ...rowStyle, flex: 1, minWidth: 0 }}>
                          <span style={{ color: isCur ? "var(--accent)" : "var(--text-dim)", fontSize: 10, flexShrink: 0 }}>●</span>
                          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
                            {w.branch ?? w.path}{w.isMain ? ` · ${t("worktreeMain")}` : ""}
                          </span>
                        </div>
                        {!w.isMain && (p.onPreviewMerge ? (
                          <button type="button" title={t("mergeTitle")} onClick={() => setWtMenu((cur) => cur === w.path ? null : w.path)}
                            style={{ border: "none", background: "none", color: wtMenu === w.path ? "var(--text)" : "var(--text-dim)", cursor: "pointer", fontSize: 12, lineHeight: 1, padding: "4px 8px", flexShrink: 0 }}>⋯</button>
                        ) : (
                          <button type="button" title={t("worktreeRemoveTitle")} onClick={() => void submitWtRemove(w.path, false)}
                            style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11, padding: "4px 8px", flexShrink: 0 }}>✕</button>
                        ))}
                      </div>
                      {wtMenu === w.path ? (
                        <div style={{ display: "flex", gap: 6, padding: "2px 12px 7px", flexWrap: "wrap" }}>
                          <button type="button" onClick={() => openWtMerge(w, false)} style={miniBtn()}>{t("mergeMenu")}</button>
                          <button type="button" onClick={() => openWtMerge(w, true)} style={miniBtn()}>{t("mergeCleanupMenu")}</button>
                          <button type="button" onClick={() => { setWtMenu(null); void submitWtRemove(w.path, false); }}
                            style={{ ...miniBtn(), background: "var(--bg-hover)", color: "var(--text)", border: "1px solid var(--border)" }}>{t("worktreeRemoveTitle")}</button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                {wtNewOpen ? (
                  <div style={{ display: "flex", gap: 6, margin: "4px 12px 6px" }}>
                    <input value={wtNewName} onChange={(e) => setWtNewName(e.target.value)} placeholder={t("worktreeBranchPlaceholder")} autoFocus
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void submitWtNew(); } if (e.key === "Escape") setWtNewOpen(false); }}
                      style={{ flex: 1, minWidth: 0, height: 25, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--accent)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: "var(--font-mono)", padding: "0 8px", outline: "none" }} />
                    <button type="button" disabled={busy || !wtNewName.trim()} onClick={() => void submitWtNew()} style={miniBtn(busy || !wtNewName.trim())}>{t("createWt")}</button>
                  </div>
                ) : (
                  <div className="gitops-row" onClick={() => setWtNewOpen(true)} style={{ ...rowStyle, color: "var(--text-muted)", fontSize: 11, marginTop: 8 }}>{t("newWorktree")}</div>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* Branch-row "…" menu (portaled to body; branch-row-menu plan §3.2) */}
      {rowMenu && refsData ? (
        <BranchRowMenu
          open
          onClose={() => setRowMenu(null)}
          anchor={rowMenu.anchor}
          kind={rowMenu.kind}
          name={rowMenu.name}
          isCurrent={!refsData.detached && rowMenu.name === refsData.current}
          hasWt={!!p.onCreateWorktree}
          hasExtSvc={!!p.extSvc}
          hasComposer={!!p.extSvc?.("pi-web.composer")}
          canReview={rowMenu.kind === "branch" && !!findReviewBase(rowMenu.name)}
          onAction={runRowAction}
          locale={p.locale}
          createPortal={p.createPortal}
        />
      ) : null}

      {/* Commit detail card (shared with GraphView; covers the whole panel) */}
      {commitSha && !conflict && !partOpen && refsData ? (
        <CommitCard
          sha={commitSha}
          onClose={() => setCommitSha(null)}
          cwd={p.cwd}
          repoDir={repoDir()}
          api={api}
          apiUrl={p.apiUrl}
          locale={p.locale}
          extSvc={p.extSvc}
          ensureMaterialized={p.ensureMaterialized}
          onExtServiceChange={p.onExtServiceChange}
          openFile={p.openFile}
          showCheckout={!wtMode}
          onCreateAt={(from) => { setCreateAt({ from }); setCreateName(""); }}
          onCheckout={(ref) => { void switchTo(ref); }}
          onChanged={afterWrite}
        />
      ) : null}

      {/* Commit branch-creation card (graph/tag entries; covers the body; rendered after the detail card = stacked on top, cancel returns to the detail card) */}
      {createAt && !conflict && !partOpen ? (
        <div style={{ position: "absolute" as const, inset: 0, background: "var(--bg)", padding: "12px", display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>{t("createAt")}</div>
          <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>{t("from")}: <span style={{ fontFamily: "var(--font-mono)" }}>{createAt.from}</span></div>
          <input value={createName} onChange={(e) => setCreateName(e.target.value)} placeholder={t("newBranchPlaceholder")} autoFocus
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void submitCreate(createAt.from); } if (e.key === "Escape") setCreateAt(null); }}
            style={{ height: 27, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--accent)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: "var(--font-mono)", padding: "0 8px", outline: "none" }} />
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" disabled={busy || !createName.trim()} onClick={() => void submitCreate(createAt.from)} style={{ ...miniBtn(busy || !createName.trim()), flex: 1 }}>
              {wtMode ? t("createWt") : t("createCheckout")}
            </button>
            <button type="button" onClick={() => setCreateAt(null)} style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-muted)", borderRadius: 5, fontSize: 11, padding: "3px 9px", cursor: "pointer" }}>{t("cancel")}</button>
          </div>
        </div>
      ) : null}

      {error ? (
        <div style={{ padding: "6px 12px 8px", fontSize: 11, color: "var(--text)", background: "color-mix(in srgb, var(--text) 6%, transparent)", borderTop: "1px solid var(--border)", overflowWrap: "anywhere" as const, flexShrink: 0 }}>
          {t("errPrefix")}：{error}
          <button type="button" onClick={() => setError(null)} style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11, padding: "0 4px" }}>✕</button>
        </div>
      ) : null}
      {toast ? (
        <div style={{ padding: "6px 12px 8px", fontSize: 11, color: "var(--text-muted)", borderTop: "1px solid var(--border)", flexShrink: 0, display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ flex: 1 }}>{toast}</span>
          <button type="button" onClick={() => setToast(null)} style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11, padding: 0 }}>✕</button>
        </div>
      ) : null}
    </div>
  );
}
