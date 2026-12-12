/**
 * aiti-git-history · full-page browser app (menu-unify sibling of the BranchPanel family).
 *
 * Views: commits (lane graph unfiltered / filtered list) · file history (--follow) · blame
 * (per-viewport windows) · two-ref compare · reflog. Write actions: revert, reset-soft/mixed
 * (both double-confirmed), branch-create from any sha. All reads/writes go through the shared
 * aiti-git-ops engine REST — this file holds no git logic (plan §3: the engine is the only source).
 *
 * Cross-extension: "aiti-git-review.open" for Review hand-off (lazy-materialize + change
 * subscription, the same race-safe pattern as BranchPanel), new-session @-mention for asking
 * an agent about a commit. Theme: host CSS vars only — zero hardcoded colors.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { apiUrl, t as hostT, extSvc, extEnsureMaterialized, extOnSvcChange, locale, hostCtx } from "./host-shim";
import { createGitOpsApi } from "@aiti-ai/ext-shared/git-ops-client/api";
import { assignLanes, parseGraphRows } from "@aiti-ai/ext-shared/git-ops-client/graph-lanes";
import { graphLineStyle, GraphLaneArt, GraphRefChip } from "@aiti-ai/ext-shared/git-ops-client/graph-art";
import { CommitCard } from "@aiti-ai/ext-shared/git-ops-client/commit-card";
import { computeWindow } from "./lib/virtual";

/* ── pending-open slot (early callers record intent; the page applies on mount) ── */

let pendingOpen: { cwd?: string; ref?: string; path?: string; view?: string; at: number } | null = null;

export function openHistory(opts: { cwd?: string; ref?: string; path?: string; view?: string } = {}) {
  pendingOpen = { ...opts, at: Date.now() };
  // The page component stays mounted (pages slot) and renders only when opened; the event
  // wakes the mounted instance — pre-mount callers are applied by the mount effect.
  try { window.dispatchEvent(new CustomEvent("aiti-git-history:open")); } catch { /* noop */ }
}

const REPO_KEY = "gh.repo";
const MONO = "var(--font-mono)";

const relTime = (iso: string): string => {
  const s = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(s) || s < 0) return "";
  const m = Math.floor(s / 60000);
  if (m < 1) return "now";
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h";
  const d = Math.floor(h / 24);
  return d < 30 ? d + "d" : new Date(iso).toISOString().slice(0, 10);
};

export function GitHistoryApp() {
  const t = useCallback((k: string, p?: Record<string, unknown>) => hostT(k, p), []);
  const loc = locale();
  const api = useMemo(() => createGitOpsApi({ apiUrl }), []);
  const [repo, setRepo] = useState<string>(() => {
    try { return localStorage.getItem(REPO_KEY) || ""; } catch { return ""; }
  });
  const [repoInput, setRepoInput] = useState<string>("");
  const [probe, setProbe] = useState<null | "ok" | "engine" | "notRepo">(null);
  const [repoDir, setRepoDir] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [current, setCurrent] = useState("");
  const [view, setView] = useState<string>("history");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // commits view
  const [filters, setFilters] = useState({ ref: "", author: "", path: "", grep: "", pickaxe: "", since: "", until: "" });
  const [rows, setRows] = useState<any[]>([]);
  const [cursor, setCursor] = useState<number | null>(0);
  const [graphLines, setGraphLines] = useState<string[]>([]);
  const [graphCursor, setGraphCursor] = useState<number | null>(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [vpH, setVpH] = useState(600);
  const ROW_H = 28;

  // commit detail drawer
  const [commitSha, setCommitSha] = useState<string | null>(null);

  // file history / blame
  const [fhPath, setFhPath] = useState("");
  const [fhRows, setFhRows] = useState<any[]>([]);
  const [fhCursor, setFhCursor] = useState<number | null>(null);
  const [fhDiff, setFhDiff] = useState<{ path: string; oldPath?: string; patch: string; truncated: boolean; binary: boolean } | null>(null);
  const [blameState, setBlameState] = useState<{ path: string; lines: any[]; loadedEnd: number; binary?: boolean; truncated?: boolean } | null>(null);

  // compare
  const [cmp, setCmp] = useState<{ base: string; target: string }>({ base: "HEAD~1", target: "HEAD" });
  const [cmpFiles, setCmpFiles] = useState<any[] | null>(null);
  const [cmpDiff, setCmpDiff] = useState<{ path: string; oldPath?: string; patch: string; truncated: boolean; binary: boolean } | null>(null);
  const [cmpStats, setCmpStats] = useState<{ additions: number; deletions: number; truncated: boolean } | null>(null);

  // reflog
  const [reflogRows, setReflogRows] = useState<any[]>([]);
  const [reflogCursor, setReflogCursor] = useState<number | null>(null);

  // modals
  const [confirmBox, setConfirmBox] = useState<null | { kind: "revert" | "reset"; sha: string; subject?: string }>(null);
  const [resetMode, setResetMode] = useState<"soft" | "mixed">("soft");
  const [branchBox, setBranchBox] = useState<null | { from: string }>(null);
  const [branchName, setBranchName] = useState("");

  const run = useCallback(async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await fn(); } finally { setBusy(false); }
  }, [busy]);

  const afterWrite = useCallback(() => {
    setToast(t("gh.done"));
    // branch may have moved: refresh refs
    if (repo) api.refs(repo).then((r: any) => {
      if (r.status === 200) { setBranches(r.data?.branches ?? []); setCurrent(r.data?.current ?? ""); setRepoDir(r.data?.repo ?? repo); }
    }).catch(() => {});
  }, [api, repo, t]);

  const doProbe = useCallback(async (path: string): Promise<boolean> => {
    if (!path) return false;
    const r = await api.refs(path).catch(() => ({ status: 0, data: null as any }));
    if (r.status === 404) { setProbe("engine"); return false; }
    if (r.status !== 200) { setProbe("notRepo"); return false; }
    setProbe("ok");
    setBranches(r.data?.branches ?? []);
    setCurrent(r.data?.current ?? "");
    setRepoDir(r.data?.repo ?? path);
    try { localStorage.setItem(REPO_KEY, path); } catch { /* ignore */ }
    return true;
  }, [api]);

  // wake-up event: toolbar / service open while mounted
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener("aiti-git-history:open", onOpen);
    return () => window.removeEventListener("aiti-git-history:open", onOpen);
  }, []);

  // apply pending open + default repo (ctx cwd → last used)
  useEffect(() => {
    const ctx = hostCtx() as any;
    if (pendingOpen) setOpen(true);
    const p = pendingOpen;
    pendingOpen = null;
    const target = p?.cwd || ctx?.cwd || "";
    if (p?.cwd) { setRepo(p.cwd); setRepoInput(p.cwd); }
    if (p?.view) setView(p.view);
    if (p?.path) { setFhPath(p.path); setView("file-history"); }
    const start = async () => {
      const r = target || (() => { try { return localStorage.getItem(REPO_KEY) || ""; } catch { return ""; } })();
      if (!r) { setRepoInput(target); return; }
      if (!target && !repoInput) setRepoInput(r);
      setRepo(r);
      await doProbe(r);
      if (p?.ref) setFilters((f) => ({ ...f, ref: p.ref! }));
    };
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // load data per view (reset = filters/repo changed)
  const loadHistory = useCallback(async (reset: boolean) => {
    if (!repo || probe !== "ok") return;
    const cur = reset ? 0 : cursor ?? 0;
    const r = await api.history(repo, { ...filters, cursor: cur, limit: 50 });
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setRows((prev) => (reset ? (r.data?.rows ?? []) : [...prev, ...(r.data?.rows ?? [])]));
    setCursor(r.data?.nextCursor ?? null);
  }, [api, repo, filters, cursor, probe]);

  const loadGraph = useCallback(async (reset: boolean) => {
    if (!repo || probe !== "ok") return;
    const cur = reset ? 0 : graphCursor ?? 0;
    const g = await api.log(repo, cur, filters.ref ? { ref: filters.ref } : undefined);
    if (g.status !== 200) { setError(g.data?.error ?? "HTTP " + g.status); return; }
    setGraphLines((prev) => (reset ? (g.data?.lines ?? []) : [...prev, ...(g.data?.lines ?? [])]));
    setGraphCursor(g.data?.nextCursor ?? null);
  }, [api, repo, filters.ref, graphCursor, probe]);

  const isFiltered = !!(filters.author || filters.path || filters.grep || filters.pickaxe || filters.since || filters.until);

  const resetAndLoad = useCallback(() => {
    setRows([]); setCursor(0); setGraphLines([]); setGraphCursor(0); setCommitSha(null);
    if (isFiltered) void loadHistory(true);
    else void loadGraph(true);
  }, [isFiltered, loadHistory, loadGraph]);

  // initial + filter-change loads for the commits view
  useEffect(() => {
    if (probe !== "ok" || view !== "history") return;
    resetAndLoad();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probe, repo, view, filters]);

  const loadFileHistory = useCallback(async (reset: boolean) => {
    if (!repo || !fhPath) return;
    const r = await api.fileHistory(repo, fhPath, { cursor: reset ? 0 : fhCursor ?? 0, limit: 50 });
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setFhRows((prev) => (reset ? (r.data?.rows ?? []) : [...prev, ...(r.data?.rows ?? [])]));
    setFhCursor(r.data?.nextCursor ?? null);
  }, [api, repo, fhPath, fhCursor]);

  useEffect(() => {
    if (view === "file-history" && fhPath) void loadFileHistory(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, fhPath]);

  const openFhDiff = useCallback((row: any) => run(async () => {
    const d = await api.diffFile(repo, row.sha + "^", row.sha, fhPath, row.oldPath);
    if (d.status !== 200) { setError(d.data?.error ?? "HTTP " + d.status); return; }
    setFhDiff({ path: fhPath, oldPath: row.oldPath, patch: d.data?.patch ?? "", truncated: !!d.data?.truncated, binary: !!d.data?.binary });
  }), [run, api, repo, fhPath]);

  const loadBlameWindow = useCallback((path: string, from: number) => run(async () => {
    // Fix: the shared client shim forwards only (cwd, path, opts-object) — the old positional
    // "HEAD"/from/to args were dropped, so every window requested the whole-file blame.
    const r = await api.blame(repo, path, { rev: "HEAD", startLine: from, endLine: from + 399 });
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    const got = r.data?.lines ?? [];
    setBlameState((prev) => {
      const base = prev && prev.path === path ? prev : { path, lines: [] as any[], loadedEnd: 0 };
      const lines = [...base.lines.filter((l: any) => l.line < from), ...got].sort((a: any, b: any) => a.line - b.line);
      return { path, lines, loadedEnd: Math.max(base.loadedEnd, from + got.length - 1), binary: !!r.data?.binary, truncated: !!r.data?.truncated };
    });
  }), [run, api, repo]);

  useEffect(() => {
    if (view === "blame" && fhPath && probe === "ok") { setBlameState(null); void loadBlameWindow(fhPath, 1); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, fhPath, probe]);

  const runCompare = useCallback(() => run(async () => {
    const r = await api.compare(repo, cmp.base, cmp.target);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setCmpFiles(r.data?.files ?? []);
    setCmpStats({ additions: r.data?.additions ?? 0, deletions: r.data?.deletions ?? 0, truncated: !!r.data?.truncated });
    setCmpDiff(null);
  }), [run, api, repo, cmp]);

  const loadReflog = useCallback(async (reset: boolean) => {
    if (!repo) return;
    const r = await api.reflog(repo, { cursor: reset ? 0 : reflogCursor ?? 0, limit: 50 });
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setReflogRows((prev) => (reset ? (r.data?.rows ?? []) : [...prev, ...(r.data?.rows ?? [])]));
    setReflogCursor(r.data?.nextCursor ?? null);
  }, [api, repo, reflogCursor]);

  useEffect(() => {
    if (view === "reflog" && probe === "ok") void loadReflog(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, probe, repo]);

  const openCmpDiff = useCallback((f: any) => run(async () => {
    const d = await api.diffFile(repo, cmp.base, cmp.target, f.path, f.oldPath);
    if (d.status !== 200) { setError(d.data?.error ?? "HTTP " + d.status); return; }
    setCmpDiff({ path: f.path, oldPath: f.oldPath, patch: d.data?.patch ?? "", truncated: !!d.data?.truncated, binary: !!d.data?.binary });
  }), [run, api, repo, cmp]);

  const sendReview = useCallback(async (payload: { base: string; ref2: string; files?: string[] }) => {
    let open = extSvc<(o: any) => void>("aiti-git-review.open") as ((o: any) => void) | undefined;
    let work = extSvc<() => void>("aiti-git-review.work") as (() => void) | undefined;
    if (!open) {
      try { await extEnsureMaterialized("aiti-git-review"); } catch { /* old host — degrade */ }
      open = extSvc<(o: any) => void>("aiti-git-review.open");
      work = extSvc<() => void>("aiti-git-review.work");
    }
    if (!open) { setToast("aiti-git-review unavailable"); return; }
    open({ path: repoDir || repo, base: payload.base, ref2: payload.ref2, ...(payload.files?.length ? { files: payload.files } : {}) });
    if (typeof work === "function") { try { work(); } catch { /* noop */ } return; }
    const off = extOnSvcChange((key, phase) => {
      if (key !== "aiti-git-review.work" || phase !== "up") return;
      try { off && off(); } catch { /* noop */ }
      const w = extSvc<() => void>("aiti-git-review.work");
      try { typeof w === "function" && w(); } catch { /* noop */ }
    });
  }, [repoDir, repo]);

  const doRevert = useCallback((sha: string) => run(async () => {
    const r = await api.revert(repo, sha);
    if (r.status === 409) {
      setError(t("gh.revertConfirm") + " — " + (r.data?.files ?? []).join(", "));
      return;
    }
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setConfirmBox(null);
    afterWrite();
    resetAndLoad();
  }), [run, api, repo, afterWrite, resetAndLoad, t]);

  const doResetSoft = useCallback((sha: string, mode: "soft" | "mixed") => run(async () => {
    const r = await api.resetSoft(repo, sha, mode);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setConfirmBox(null);
    afterWrite();
    resetAndLoad();
  }), [run, api, repo, afterWrite, resetAndLoad]);

  const doBranchAt = useCallback(() => run(async () => {
    if (!branchBox || !branchName.trim()) return;
    const r = await api.branchCreate(repo, branchName.trim(), branchBox.from, true);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setBranchBox(null); setBranchName("");
    afterWrite();
    resetAndLoad();
  }), [run, api, repo, branchBox, branchName, afterWrite, resetAndLoad]);

  const graphRows = useMemo(() => assignLanes(parseGraphRows(graphLines)), [graphLines]);
  const filteredRows = useMemo(() => {
    const q = (filters.grep || "").trim().toLowerCase();
    return q ? rows.filter((x) => (x.subject || "").toLowerCase().includes(q)) : rows;
  }, [rows, filters.grep]);

  // windowed rendering for the commit list
  const listSpec = { count: isFiltered ? filteredRows.length : graphRows.length, viewport: vpH, scrollTop, rowHeight: ROW_H, overscan: 10 };
  const win = computeWindow(listSpec);
  const onScrollList = useCallback((e: any) => {
    setScrollTop(e.currentTarget.scrollTop);
    // near end → append next page
    const w = computeWindow({ count: listSpec.count, viewport: e.currentTarget.clientHeight, scrollTop: e.currentTarget.scrollTop, rowHeight: ROW_H });
    if (w.nearEnd && !busy) {
      if (isFiltered && cursor != null) void loadHistory(false);
      else if (!isFiltered && graphCursor != null) void loadGraph(false);
    }
  }, [listSpec.count, busy, isFiltered, cursor, graphCursor, loadHistory, loadGraph]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const update = () => setVpH(el.clientHeight || 600);
    update();
    const ro = new (window as any).ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [probe, view]);

  const copyText = useCallback(async (s: string) => {
    try { await navigator.clipboard.writeText(s); } catch { /* clipboard unavailable: silent */ }
    setToast("copied ✓");
  }, []);

  if (!open) return null;

  if (!probe) {
    return (
      <div style={{ position: "fixed", inset: 0, zIndex: 2147482900, background: "var(--bg)", color: "var(--text)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, fontFamily: "inherit" }}>
        <div style={{ fontSize: 15, fontWeight: 600 }}>{t("gh.title")}</div>
        <div style={{ display: "flex", gap: 6 }}>
          <input value={repoInput} onChange={(e) => setRepoInput(e.target.value)} placeholder={t("gh.repo")}
            onKeyDown={(e) => { if (e.key === "Enter") { setRepo(repoInput); void doProbe(repoInput); } }}
            style={{ width: 340, height: 28, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 12, fontFamily: MONO, padding: "0 9px", outline: "none" }} />
          <button type="button" onClick={() => { setRepo(repoInput); void doProbe(repoInput); }}
            style={{ height: 28, padding: "0 12px", borderRadius: 6, background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--accent)", fontSize: 12, cursor: "pointer" }}>{t("gh.probe")}</button>
        </div>
      </div>
    );
  }

  if (probe === "engine" || probe === "notRepo") {
    return (
      <div style={{ position: "fixed", inset: 0, zIndex: 2147482900, background: "var(--bg)", color: "var(--text)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, fontFamily: "inherit" }}>
        <div style={{ fontSize: 13, color: "var(--text-muted)", maxWidth: 420, textAlign: "center" as const }}>
          {probe === "engine" ? t("gh.engineMissing") : t("gh.notRepo")}
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <input value={repoInput} onChange={(e) => setRepoInput(e.target.value)} placeholder={t("gh.repo")}
            style={{ width: 340, height: 28, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 12, fontFamily: MONO, padding: "0 9px", outline: "none" }} />
          <button type="button" onClick={() => { setRepo(repoInput); void doProbe(repoInput); }}
            style={{ height: 28, padding: "0 12px", borderRadius: 6, background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--accent)", fontSize: 12, cursor: "pointer" }}>{t("gh.probe")}</button>
        </div>
      </div>
    );
  }

  const tabDefs = [
    { key: "history", label: t("gh.tabHistory") },
    { key: "file-history", label: t("gh.tabFileHistory") },
    { key: "blame", label: t("gh.tabBlame") },
    { key: "compare", label: t("gh.tabCompare") },
    { key: "reflog", label: t("gh.tabReflog") },
  ];

  const chipBtn = (disabled?: boolean) => ({
    height: 24, padding: "0 9px", borderRadius: 6, display: "inline-flex", alignItems: "center", gap: 4,
    fontSize: 11, whiteSpace: "nowrap" as const, flexShrink: 0,
    background: "var(--bg-hover)", color: "var(--text)", border: "1px solid var(--border)",
    cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.55 : 1,
  } as const);

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 2147482900, background: "var(--bg)", color: "var(--text)", display: "flex", flexDirection: "column", fontFamily: "inherit", overflow: "hidden" }}>
      {/* header: title + repo + view tabs + close */}
      <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 8, padding: "9px 14px", borderBottom: "1px solid var(--border)", background: "var(--panel, var(--bg))" }}>
        <span style={{ fontSize: 14, fontWeight: 600 }}>{t("gh.title")}</span>
        <span style={{ fontFamily: MONO, fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }} title={repoDir || repo}>
          {repoDir || repo}
        </span>
        <span style={{ fontFamily: MONO, fontSize: 10, color: "var(--text-dim)", flexShrink: 0 }}>⎇ {current || "—"}</span>
        <span style={{ flex: 1 }} />
        <input value={repoInput} onChange={(e) => setRepoInput(e.target.value)} placeholder={t("gh.repo")}
          onKeyDown={(e) => { if (e.key === "Enter") { setRepo(repoInput); void doProbe(repoInput).then((ok) => ok && resetAndLoad()); } }}
          style={{ width: 260, height: 26, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: MONO, padding: "0 8px", outline: "none" }} />
        <button type="button" onClick={() => { setRepo(repoInput); void doProbe(repoInput).then((ok) => ok && resetAndLoad()); }} style={chipBtn()}>{t("gh.probe")}</button>
      </div>
      <div style={{ flexShrink: 0, display: "flex", gap: 2, padding: "6px 10px 0", borderBottom: "1px solid var(--border)" }}>
        {tabDefs.map((tb) => (
          <button key={tb.key} type="button" onClick={() => { setView(tb.key); setCommitSha(null); }}
            style={{ border: "none", background: "none", padding: "5px 12px", cursor: "pointer", fontSize: 12,
              fontWeight: view === tb.key ? 600 : 400,
              color: view === tb.key ? "var(--accent)" : "var(--text-muted)",
              borderBottom: "2px solid " + (view === tb.key ? "var(--accent)" : "transparent") }}>
            {tb.label}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: MONO, alignSelf: "center", marginRight: 8 }}>
          aiti-git-ops engine · zero polling
        </span>
      </div>

      {/* body */}
      <div style={{ flex: "1 1 auto", minHeight: 0, display: "flex", flexDirection: "column" }}>
        {view === "history" ? (
          <>
            {/* filter bar */}
            <div style={{ flexShrink: 0, display: "flex", flexWrap: "wrap" as const, gap: 6, padding: "8px 12px", borderBottom: "1px solid var(--border)" }}>
              <select value={filters.ref} title={t("gh.filterRef")} onChange={(e) => setFilters((f) => ({ ...f, ref: e.target.value }))}
                style={{ height: 24, maxWidth: 170, background: "var(--bg-hover)", color: "var(--text-muted)", border: "1px solid var(--border)", borderRadius: 6, fontSize: 11, fontFamily: MONO, padding: "0 4px", outline: "none" }}>
                <option value="">{t("gh.filterRefHead")}</option>
                {branches.map((b) => <option key={b} value={b}>{b}</option>)}
              </select>
              <input value={filters.grep} placeholder={t("gh.filterGrep")} onChange={(e) => setFilters((f) => ({ ...f, grep: e.target.value }))}
                style={{ width: 150, height: 24, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, padding: "0 7px", outline: "none" }} />
              <input value={filters.author} placeholder={t("gh.filterAuthor")} onChange={(e) => setFilters((f) => ({ ...f, author: e.target.value }))}
                style={{ width: 110, height: 24, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, padding: "0 7px", outline: "none" }} />
              <input value={filters.path} placeholder={t("gh.filterPath")} onChange={(e) => setFilters((f) => ({ ...f, path: e.target.value }))}
                style={{ width: 170, height: 24, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: MONO, padding: "0 7px", outline: "none" }} />
              <input value={filters.pickaxe} placeholder={t("gh.filterPickaxe")} onChange={(e) => setFilters((f) => ({ ...f, pickaxe: e.target.value }))}
                style={{ width: 150, height: 24, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: MONO, padding: "0 7px", outline: "none" }} />
              <input type="date" value={filters.since} title={t("gh.filterSince")} onChange={(e) => setFilters((f) => ({ ...f, since: e.target.value }))}
                style={{ height: 24, background: "var(--bg-hover)", color: "var(--text-muted)", border: "1px solid var(--border)", borderRadius: 6, fontSize: 11, padding: "0 4px", outline: "none" }} />
              <input type="date" value={filters.until} title={t("gh.filterUntil")} onChange={(e) => setFilters((f) => ({ ...f, until: e.target.value }))}
                style={{ height: 24, background: "var(--bg-hover)", color: "var(--text-muted)", border: "1px solid var(--border)", borderRadius: 6, fontSize: 11, padding: "0 4px", outline: "none" }} />
              {isFiltered || filters.ref ? (
                <button type="button" onClick={() => setFilters({ ref: "", author: "", path: "", grep: "", pickaxe: "", since: "", until: "" })} style={chipBtn()}>{t("gh.filtersClear")}</button>
              ) : null}
            </div>
            {/* commit list: lane graph (unfiltered) / filtered rows; windowed */}
            <div ref={listRef} onScroll={onScrollList} style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" as const }}>
              <div style={{ height: win.totalHeight, position: "relative" as const }}>
                {(isFiltered ? filteredRows.slice(win.start, win.end) : graphRows.slice(win.start, win.end)).map((row: any, i: number) => {
                  const idx = win.start + i;
                  if (!isFiltered && row.raw !== undefined) {
                    return <div key={"r" + idx} style={{ position: "absolute" as const, top: idx * ROW_H, height: ROW_H, left: 0, right: 0, ...graphLineStyle, opacity: 0.7, alignItems: "center" }}>{row.raw}</div>;
                  }
                  const sha = isFiltered ? row.sha : row.sha;
                  const subject = isFiltered ? row.subject : (row.subject || "");
                  const refs = isFiltered ? (row.refs || []) : (row.refs || []);
                  const open = () => { if (sha) setCommitSha(isFiltered ? row.sha : row.sha.slice(0, 7)); };
                  return (
                    <div key={sha + idx} className="gitops-row" onClick={open} title={subject}
                      style={{ position: "absolute" as const, top: idx * ROW_H, height: ROW_H, left: 0, right: 0, display: "flex", alignItems: "center", gap: 8, padding: "0 12px", fontSize: 12, cursor: "pointer", borderBottom: "1px solid var(--border-soft, var(--border))" }}>
                      {!isFiltered ? (
                        <GraphLaneArt graph={row.graph} lanes={row.lanes} prevLanes={row.prevLanes} nodeCol={row.nodeCol} nodeLane={row.nodeLane} isHead={row.refs.some((r: string) => r.startsWith("HEAD"))} />
                      ) : null}
                      <span style={{ color: "var(--accent)", fontFamily: MONO, fontSize: 10.5, flexShrink: 0 }}>{sha.slice(0, 7)}</span>
                      <span style={{ display: "inline-flex", gap: 3, minWidth: 0, overflow: "hidden" }}>
                        {refs.map((r: string, ri: number) => <GraphRefChip key={ri} text={r} headLabel="HEAD" />)}
                      </span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, color: "var(--text)" }}>{subject}</span>
                      <span style={{ marginLeft: "auto", flexShrink: 0, color: "var(--text-dim)", fontSize: 10.5 }}>
                        {isFiltered ? row.author : ""} {row.date ? relTime(row.date) : ""}
                      </span>
                    </div>
                  );
                })}
              </div>
              {((isFiltered && cursor == null && filteredRows.length === 0) || (!isFiltered && graphCursor == null && graphRows.length === 0)) ? (
                <div style={{ padding: "10px 14px", fontSize: 11.5, color: "var(--text-dim)" }}>{t("gh.empty")}</div>
              ) : null}
            </div>
          </>
        ) : view === "file-history" ? (
          <>
            <div style={{ flexShrink: 0, display: "flex", gap: 6, padding: "8px 12px", borderBottom: "1px solid var(--border)", alignItems: "center" }}>
              <input value={fhPath} onChange={(e) => setFhPath(e.target.value)} placeholder={t("gh.file") + " (--follow, rename-safe)"}
                onKeyDown={(e) => { if (e.key === "Enter") void loadFileHistory(true); }}
                style={{ flex: 1, maxWidth: 480, height: 26, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: MONO, padding: "0 8px", outline: "none" }} />
              <button type="button" disabled={busy || !fhPath} onClick={() => void loadFileHistory(true)} style={chipBtn(busy || !fhPath)}>{t("gh.probe")}</button>
            </div>
            <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto" }}>
              {fhRows.map((h) => (
                <div key={h.sha} className="gitops-row" style={{ display: "flex", alignItems: "center", gap: 9, padding: "7px 14px", borderBottom: "1px solid var(--border-soft, var(--border))" }}>
                  <span className="gitops-row" onClick={() => void openFhDiff(h)} style={{ display: "flex", alignItems: "center", gap: 9, flex: 1, minWidth: 0, cursor: "pointer" }}>
                    <span style={{ width: 16, textAlign: "center" as const, fontFamily: MONO, fontSize: 10, fontWeight: 600, color: h.status === "A" ? "var(--ok, var(--accent))" : h.status === "D" ? "var(--danger, var(--text-muted))" : h.status === "R" ? "var(--accent)" : "var(--warn, var(--text))", flexShrink: 0 }}>{h.status}</span>
                    <span style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
                      <span style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{h.subject}</span>
                      <span style={{ marginTop: 1, color: "var(--text-dim)", fontSize: 10, display: "flex", gap: 8, fontFamily: MONO }}>
                        <span style={{ color: "var(--accent)" }}>{h.shortSha}</span><span>{h.author}</span>
                        {h.oldPath ? <span style={{ color: "var(--text-dim)" }}>{h.oldPath} → </span> : null}
                        {h.additions ? <span style={{ color: "var(--ok, var(--accent))" }}>+{h.additions}</span> : null}
                        {h.deletions ? <span style={{ color: "var(--danger, var(--text-muted))" }}>−{h.deletions}</span> : null}
                      </span>
                    </span>
                  </span>
                  <button type="button" className="gitops-row" onClick={() => setCommitSha(h.sha)} style={chipBtn()}>{t("gh.tabHistory")}</button>
                </div>
              ))}
              {fhCursor != null ? (
                <button type="button" disabled={busy} onClick={() => void loadFileHistory(false)} style={{ display: "block", width: "100%", padding: "6px 0", fontSize: 11, color: "var(--text-dim)", background: "none", border: "none", cursor: "pointer" }}>{t("gh.loadMore")}</button>
              ) : null}
              {fhDiff ? (
                <div style={{ margin: "10px 14px", border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 10px", background: "var(--bg-hover)", borderBottom: "1px solid var(--border)", fontSize: 10.5, fontFamily: MONO, color: "var(--text-muted)" }}>
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{fhDiff.oldPath ? fhDiff.oldPath + " → " : ""}{fhDiff.path}</span>
                    <button type="button" onClick={() => setFhDiff(null)} style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer" }}>✕</button>
                  </div>
                  <pre style={{ margin: 0, padding: "8px 0", overflow: "auto", maxHeight: 300, fontFamily: MONO, fontSize: 10.5, lineHeight: 1.5, whiteSpace: "pre" as const }}>
                    {fhDiff.binary ? "Binary" : fhDiff.patch.split("\n").map((ln, i) => (
                      <div key={i} style={{ padding: "0 10px", color: ln.startsWith("+") && !ln.startsWith("+++") ? "var(--ok, var(--accent))" : ln.startsWith("-") && !ln.startsWith("---") ? "var(--danger, var(--text-muted))" : ln.startsWith("@@") || ln.startsWith("diff ") || ln.startsWith("index ") ? "var(--text-dim)" : "var(--text-muted)" }}>{ln || " "}</div>
                    ))}
                  </pre>
                </div>
              ) : null}
            </div>
          </>
        ) : view === "blame" ? (
          <>
            <div style={{ flexShrink: 0, display: "flex", gap: 6, padding: "8px 12px", borderBottom: "1px solid var(--border)", alignItems: "center" }}>
              <input value={fhPath} onChange={(e) => setFhPath(e.target.value)} placeholder={t("gh.file")}
                onKeyDown={(e) => { if (e.key === "Enter") { setBlameState(null); void loadBlameWindow(fhPath, 1); } }}
                style={{ flex: 1, maxWidth: 480, height: 26, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: MONO, padding: "0 8px", outline: "none" }} />
              <button type="button" disabled={busy || !fhPath} onClick={() => { setBlameState(null); void loadBlameWindow(fhPath, 1); }} style={chipBtn(busy || !fhPath)}>{t("gh.probe")}</button>
            </div>
            {blameState?.binary || blameState?.truncated ? (
              <div style={{ padding: 14, fontSize: 12, color: "var(--text-muted)" }}>{t("gh.blameBinary")}</div>
            ) : (
              <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", background: "var(--bg)" }}>
                {(blameState?.lines ?? []).map((l: any, i: number) => {
                  const prev = i > 0 ? blameState!.lines[i - 1] : null;
                  const cont = prev && prev.sha === l.sha;
                  return (
                    <div key={l.line} className="gitops-row" style={{ display: "grid", gridTemplateColumns: "180px 44px 1fr", minHeight: 19, fontFamily: MONO, fontSize: 11, lineHeight: "19px" }}>
                      <span className="gitops-row" onClick={() => setCommitSha(l.sha)} title={l.summary} style={{ display: "flex", alignItems: "center", gap: 6, padding: "0 7px", borderRight: "1px solid var(--border)", background: "var(--panel, var(--bg-hover))", color: "var(--text-dim)", fontSize: 9.5, cursor: "pointer", overflow: "hidden" }}>
                        {cont ? <span style={{ visibility: "hidden" }}>·</span> : <><span style={{ color: "var(--accent)" }}>{l.shortSha}</span><span style={{ color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis" }}>{l.author}</span><span style={{ marginLeft: "auto", fontSize: 9 }}>{(l.time || "").slice(5, 10)}</span></>}
                      </span>
                      <span style={{ color: "var(--text-dim)", textAlign: "right" as const, padding: "0 8px", fontSize: 10, borderRight: "1px solid var(--border-soft, var(--border))", userSelect: "none" as const }}>{l.line}</span>
                      <span style={{ padding: "0 12px", whiteSpace: "pre" as const, color: "var(--text)" }}>{l.content || " "}</span>
                    </div>
                  );
                })}
                {blameState && !blameState.binary && !blameState.truncated ? (
                  <button type="button" disabled={busy} onClick={() => void loadBlameWindow(fhPath, blameState.loadedEnd + 1)} style={{ display: "block", width: "100%", padding: "6px 0", fontSize: 11, color: "var(--text-dim)", background: "none", border: "none", cursor: "pointer" }}>{t("gh.blameLoadMore")}</button>
                ) : null}
              </div>
            )}
          </>
        ) : view === "compare" ? (
          <>
            <div style={{ flexShrink: 0, display: "flex", gap: 6, padding: "8px 12px", borderBottom: "1px solid var(--border)", alignItems: "center", flexWrap: "wrap" as const }}>
              <input value={cmp.base} onChange={(e) => setCmp((c) => ({ ...c, base: e.target.value }))} placeholder={t("gh.compareBase")}
                style={{ width: 190, height: 26, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: MONO, padding: "0 8px", outline: "none" }} />
              <button type="button" title={t("gh.compareSwap")} onClick={() => setCmp((c) => ({ base: c.target, target: c.base }))} style={chipBtn()}>⇄</button>
              <input value={cmp.target} onChange={(e) => setCmp((c) => ({ ...c, target: e.target.value }))} placeholder={t("gh.compareTarget")}
                style={{ width: 190, height: 26, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: MONO, padding: "0 8px", outline: "none" }} />
              <button type="button" disabled={busy} onClick={() => void runCompare()} style={chipBtn(busy)}>{t("gh.compareGo")}</button>
              <button type="button" onClick={() => setCmp({ base: "HEAD~1", target: "HEAD" })} style={chipBtn()}>{t("gh.compareShortcut")}</button>
              {cmpFiles ? (
                <button type="button" onClick={() => void sendReview({ base: cmp.base, ref2: cmp.target })} style={{ ...chipBtn(), color: "var(--accent)", borderColor: "color-mix(in srgb, var(--accent) 35%, var(--border))" }}>{t("gh.compareSendReview")}</button>
              ) : null}
              {cmpStats ? (
                <span style={{ fontFamily: MONO, fontSize: 10.5, color: "var(--text-dim)", display: "inline-flex", gap: 8 }}>
                  <span style={{ color: "var(--ok, var(--accent))" }}>+{cmpStats.additions}</span>
                  <span style={{ color: "var(--danger, var(--text-muted))" }}>−{cmpStats.deletions}</span>
                  <span>{cmpFiles?.length ?? 0}{cmpStats.truncated ? "+ (capped)" : ""}</span>
                </span>
              ) : null}
            </div>
            <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto" }}>
              {cmpFiles?.length === 0 ? <div style={{ padding: 14, fontSize: 12, color: "var(--text-dim)" }}>{t("gh.compareEmpty")}</div> : null}
              {(cmpFiles ?? []).map((f) => (
                <div key={f.path + (f.oldPath ?? "")} className="gitops-row" onClick={() => void openCmpDiff(f)}
                  style={{ display: "flex", alignItems: "center", gap: 8, padding: "5px 14px", borderBottom: "1px solid var(--border-soft, var(--border))", cursor: "pointer", fontSize: 11 }}>
                  <span style={{ width: 16, textAlign: "center" as const, fontFamily: MONO, fontSize: 10, fontWeight: 600, color: f.status === "A" ? "var(--ok, var(--accent))" : f.status === "D" ? "var(--danger, var(--text-muted))" : f.status === "R" ? "var(--accent)" : "var(--warn, var(--text))", flexShrink: 0 }}>{f.status}</span>
                  <span style={{ flex: 1, minWidth: 0, fontFamily: MONO, fontSize: 10.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
                    {f.oldPath ? f.oldPath + " → " : ""}{f.path}
                  </span>
                  <span style={{ fontFamily: MONO, fontSize: 10, flexShrink: 0 }}>
                    {f.additions ? <b style={{ color: "var(--ok, var(--accent))", fontWeight: 500 }}>+{f.additions}</b> : null}
                    {f.deletions ? <i style={{ color: "var(--danger, var(--text-muted))", fontStyle: "normal" }}> −{f.deletions}</i> : null}
                  </span>
                </div>
              ))}
              {cmpDiff ? (
                <div style={{ margin: "10px 14px", border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 10px", background: "var(--bg-hover)", borderBottom: "1px solid var(--border)", fontSize: 10.5, fontFamily: MONO, color: "var(--text-muted)" }}>
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{cmpDiff.oldPath ? cmpDiff.oldPath + " → " : ""}{cmpDiff.path}</span>
                    <button type="button" onClick={() => void sendReview({ base: cmp.base, ref2: cmp.target, files: cmpDiff.oldPath ? [cmpDiff.path, cmpDiff.oldPath] : [cmpDiff.path] })} style={chipBtn()}>{t("gh.compareSendReview")}</button>
                    <button type="button" onClick={() => setCmpDiff(null)} style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer" }}>✕</button>
                  </div>
                  <pre style={{ margin: 0, padding: "8px 0", overflow: "auto", maxHeight: "46vh", fontFamily: MONO, fontSize: 10.5, lineHeight: 1.5, whiteSpace: "pre" as const }}>
                    {cmpDiff.binary ? "Binary" : cmpDiff.patch.split("\n").map((ln, i) => (
                      <div key={i} style={{ padding: "0 10px", color: ln.startsWith("+") && !ln.startsWith("+++") ? "var(--ok, var(--accent))" : ln.startsWith("-") && !ln.startsWith("---") ? "var(--danger, var(--text-muted))" : ln.startsWith("@@") || ln.startsWith("diff ") || ln.startsWith("index ") ? "var(--text-dim)" : "var(--text-muted)" }}>{ln || " "}</div>
                    ))}
                  </pre>
                </div>
              ) : null}
            </div>
          </>
        ) : (
          /* reflog */
          <>
            <div style={{ flexShrink: 0, padding: "7px 14px", borderBottom: "1px solid var(--border)", fontSize: 11, color: "var(--text-dim)" }}>
              {t("gh.reflogHint")}
            </div>
            <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", background: "var(--bg)" }}>
              {reflogRows.map((r) => (
                <div key={r.selector + r.sha} className="gitops-row" style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 14px", borderBottom: "1px solid var(--border-soft, var(--border))", fontSize: 11.5 }}>
                  <span style={{ width: 84, flexShrink: 0, fontFamily: MONO, fontSize: 10.5, color: "var(--text-muted)" }}>{r.selector}</span>
                  <span style={{ width: 92, flexShrink: 0, fontFamily: MONO, fontSize: 10.5, color: "var(--accent)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{r.action}</span>
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }} title={r.subject}>{r.subject}</span>
                  <span style={{ fontFamily: MONO, fontSize: 10, color: "var(--text-dim)", flexShrink: 0 }}>{r.shortSha}</span>
                  <button type="button" className="gitops-row" title={t("gh.branchAt")} onClick={() => { setBranchBox({ from: r.sha }); setBranchName(""); }} style={chipBtn()}>{t("gh.reflogBranchAt")}</button>
                  <button type="button" className="gitops-row" title={t("gh.resetSoftConfirm")} onClick={() => { setResetMode("soft"); setConfirmBox({ kind: "reset", sha: r.sha }); }} style={{ ...chipBtn(), color: "var(--danger, var(--text-muted))", borderColor: "color-mix(in srgb, var(--danger, var(--text)) 30%, var(--border))" }}>{t("gh.reflogResetAt")}</button>
                </div>
              ))}
              {reflogCursor != null ? (
                <button type="button" disabled={busy} onClick={() => void loadReflog(false)} style={{ display: "block", width: "100%", padding: "6px 0", fontSize: 11, color: "var(--text-dim)", background: "none", border: "none", cursor: "pointer" }}>{t("gh.loadMore")}</button>
              ) : null}
            </div>
          </>
        )}
      </div>

      {/* commit detail drawer (shared CommitCard; needs a positioned ancestor — this page root) */}
      {commitSha ? (
        <div style={{ position: "absolute" as const, top: 0, bottom: 0, right: 0, width: "min(560px, 100%)", borderLeft: "1px solid var(--border)", boxShadow: "-12px 0 30px color-mix(in srgb, var(--text) 12%, transparent)" }}>
          <CommitCard
            sha={commitSha}
            onClose={() => setCommitSha(null)}
            cwd={repo}
            repoDir={repoDir || repo}
            api={api}
            apiUrl={apiUrl}
            locale={loc}
            extSvc={extSvc}
            ensureMaterialized={extEnsureMaterialized}
            onExtServiceChange={extOnSvcChange}
            showCheckout
            onRevert={(sha) => { const c = rows.find((x) => x.sha === sha) ?? {}; setConfirmBox({ kind: "revert", sha, subject: c.subject }); }}
            onResetSoft={(sha) => { setResetMode("soft"); const c = rows.find((x) => x.sha === sha) ?? {}; setConfirmBox({ kind: "reset", sha, subject: c.subject }); }}
            onCreateAt={(from) => { setBranchBox({ from }); setBranchName(""); }}
            onCheckout={(ref) => run(async () => {
              const r = await api.checkout(repo, ref);
              if (r.status === 409) { setError(t("gh.errorPrefix") + ": " + (r.data?.files ?? []).join(", ")); return; }
              if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
              afterWrite();
            })}
            onChanged={() => { afterWrite(); }}
          />
        </div>
      ) : null}

      {/* branch-at mini card */}
      {branchBox ? (
        <div style={{ position: "absolute" as const, inset: 0, background: "color-mix(in srgb, var(--text) 8%, transparent)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 20 }}>
          <div style={{ width: "min(420px, 92%)", background: "var(--panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 9 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600 }}>{t("gh.branchAt")}</div>
            <div style={{ fontSize: 10.5, color: "var(--text-muted)", fontFamily: MONO }}>{branchBox.from.slice(0, 12)}</div>
            <input autoFocus value={branchName} onChange={(e) => setBranchName(e.target.value)} placeholder={t("gh.branchName")}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void doBranchAt(); } if (e.key === "Escape") setBranchBox(null); }}
              style={{ height: 27, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--accent)", borderRadius: 6, color: "var(--text)", fontSize: 11.5, fontFamily: MONO, padding: "0 8px", outline: "none" }} />
            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              <button type="button" onClick={() => setBranchBox(null)} style={chipBtn()}>{t("gh.cancel")}</button>
              <button type="button" disabled={busy || !branchName.trim()} onClick={() => void doBranchAt()} style={{ ...chipBtn(busy || !branchName.trim()), background: "var(--accent)", color: "var(--bg)", borderColor: "var(--accent)" }}>{t("gh.create")}</button>
            </div>
          </div>
        </div>
      ) : null}

      {/* revert / reset confirm modal (double confirmation; --hard never offered) */}
      {confirmBox ? (
        <div style={{ position: "absolute" as const, inset: 0, background: "color-mix(in srgb, var(--text) 8%, transparent)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 21 }}>
          <div style={{ width: "min(460px, 94%)", background: "var(--panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600 }}>
              {confirmBox.kind === "revert" ? t("gh.revertConfirm") : t("gh.resetSoftConfirm")}
            </div>
            <div style={{ background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 7, padding: "7px 10px", fontFamily: MONO, fontSize: 10.5, color: "var(--text)" }}>
              {confirmBox.sha.slice(0, 12)}{confirmBox.subject ? " · " + confirmBox.subject : ""}
            </div>
            {confirmBox.kind === "reset" ? (
              <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 11.5, color: "var(--text-muted)", cursor: "pointer" }}>
                <input type="checkbox" checked={resetMode === "mixed"} onChange={(e) => setResetMode(e.target.checked ? "mixed" : "soft")} style={{ accentColor: "var(--accent)" }} />
                {t("gh.resetMixedGo")}
              </label>
            ) : null}
            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              <button type="button" onClick={() => setConfirmBox(null)} style={chipBtn()}>{t("gh.cancel")}</button>
              {confirmBox.kind === "revert" ? (
                <button type="button" disabled={busy} onClick={() => void doRevert(confirmBox.sha)} style={{ ...chipBtn(busy), background: "var(--accent)", color: "var(--bg)", borderColor: "var(--accent)" }}>{t("gh.revertGo")}</button>
              ) : (
                <button type="button" disabled={busy} onClick={() => void doResetSoft(confirmBox.sha, resetMode)} style={{ ...chipBtn(busy), background: "var(--danger, var(--accent))", color: "var(--bg)", borderColor: "var(--danger, var(--accent))" }}>
                  {resetMode === "soft" ? t("gh.resetSoftGo") : t("gh.resetMixedGo")}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {error ? (
        <div style={{ flexShrink: 0, padding: "6px 14px", fontSize: 11, color: "var(--text)", background: "color-mix(in srgb, var(--danger, var(--text)) 8%, transparent)", borderTop: "1px solid var(--border)", overflowWrap: "anywhere" as const }}>
          {t("gh.errorPrefix")}：{error}
          <button type="button" onClick={() => setError(null)} style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11, padding: "0 4px" }}>✕</button>
        </div>
      ) : null}
      {toast ? (
        <div style={{ flexShrink: 0, padding: "6px 14px", fontSize: 11, color: "var(--text-muted)", borderTop: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ flex: 1 }}>{toast}</span>
          <button type="button" onClick={() => setToast(null)} style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11, padding: 0 }}>✕</button>
        </div>
      ) : null}
    </div>
  );
}
