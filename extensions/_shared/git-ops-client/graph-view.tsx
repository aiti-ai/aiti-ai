/**
 * git-ops-client · standalone graph view (menu-unify plan M2).
 *
 * The "Graph" item in the unified git menu opens this larger floating view directly — the graph
 * stops being the deepest stacked section inside the 330px branch panel. Same data pipeline as
 * the panel's graph tab (api.log page slicing + graph-lanes lane assignment + graph-art SVG),
 * wider layout (560px), branch/tag filter, load-more pagination, row click → shared CommitCard.
 *
 * Write actions from the card: checkout runs through the engine directly (409 surfaces in the
 * view's error bar); branch-create gets its own small create-at overlay (no worktree-mode
 * concept here — that stays a BranchPanel semantic).
 *
 * Theme: host CSS vars only; aiti-float contract attrs for drag/persist (floatKey per consumer).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clampToViewport, fixedOrigin, zoomFactorOf } from "../popup-anchor";
import { createGitOpsApi } from "./api.mjs";
import { assignLanes, parseGraphRows } from "./graph-lanes.mjs";
import { graphLineStyle, GraphLaneArt, GraphRefChip } from "./graph-art";
import { CommitCard } from "./commit-card";
import { makeT } from "./i18n.mjs";

/** Trailing-slash trim without `/\/+$/` — the regex's end-anchor rescan is
 *  quadratic on inputs like "///…/x". */
function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charAt(end - 1) === "/") end--;
  return path.slice(0, end);
}

export interface GraphViewProps {
  apiUrl: (p: string) => string;
  cwd: string;
  locale?: string;
  open: boolean;
  onClose: () => void;
  /** Trigger rect (the menu item's rect) — the view right-aligns under it. */
  anchor: { left: number; top: number; right: number; bottom: number } | null;
  /** aiti-float persistence key (per consumer). */
  floatKey?: string;
  /** Write notify (checkout / branch-create): host re-probe + topic. */
  onChanged?: () => void;
  extSvc?: <T>(key: string) => T | undefined;
  ensureMaterialized?: (id: string) => Promise<boolean> | undefined;
  onExtServiceChange?: (cb: (key: string, phase: "up" | "down") => void) => (() => void) | null | undefined;
  openFile?: (absPath: string) => void;
}

const VIEW_W = 560;
const VIEW_H_MAX = 720;

export function GraphView(p: GraphViewProps) {
  const t = makeT(p.locale);
  const api = useMemo(() => createGitOpsApi({ apiUrl: p.apiUrl }), [p.apiUrl]);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [repoDir, setRepoDir] = useState("");
  const [logRef, setLogRef] = useState("");
  const [log, setLog] = useState<{ lines: string[]; nextCursor: number | null }>({ lines: [], nextCursor: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [commitSha, setCommitSha] = useState<string | null>(null);
  const [createAt, setCreateAt] = useState<string | null>(null);
  const [createName, setCreateName] = useState("");

  const run = useCallback(async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await fn(); } finally { setBusy(false); }
  }, [busy]);

  const refresh = useCallback(async () => {
    if (!p.cwd) return;
    const [r, g] = await Promise.all([api.refs(p.cwd), api.log(p.cwd, 0, { ref: logRef })]);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setBranches(r.data?.branches ?? []);
    setRepoDir(String(r.data?.repo || p.cwd || ""));
    setLog({ lines: g.data?.lines ?? [], nextCursor: g.data?.nextCursor ?? null });
  }, [api, p.cwd, logRef]);

  useEffect(() => {
    if (!p.open || !p.cwd) return;
    void refresh();
  }, [p.open, p.cwd, refresh]);

  const loadMore = useCallback(async () => {
    if (!p.cwd || log.nextCursor == null) return;
    const g = await api.log(p.cwd, log.nextCursor, { ref: logRef });
    if (g.status === 200) setLog((prev) => ({ lines: [...prev.lines, ...(g.data?.lines ?? [])], nextCursor: g.data?.nextCursor ?? null }));
  }, [api, p.cwd, log.nextCursor, logRef]);

  const switchRef = useCallback((ref: string) => {
    setLogRef(ref);
    setLog({ lines: [], nextCursor: null });
  }, []);

  const graphRows = useMemo(() => assignLanes(parseGraphRows(log.lines)), [log.lines]);

  // Positioning: right-align under the trigger, clamp to viewport (same pipeline as BranchPanel).
  useLayoutEffect(() => {
    if (!p.open || !p.anchor) return;
    const el = boxRef.current;
    const width = Math.min(VIEW_W, window.innerWidth - 16);
    let left = p.anchor.right - width;
    let top = (p.anchor.bottom ?? 0) + 6;
    const maxH = window.innerHeight - top - 8;
    if (el) {
      const c = clampToViewport(left, top, width, Math.min(el.offsetHeight, Math.max(maxH, 200)), 8);
      left = c.left; top = c.top;
    }
    const o = fixedOrigin(el);
    const z = zoomFactorOf(el);
    setPos((cur) => (cur && cur.left === (left - o.x) / z && cur.top === (top - o.y) / z ? cur : { left: (left - o.x) / z, top: (top - o.y) / z }));
  });

  useEffect(() => {
    if (!p.open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (boxRef.current?.contains(target)) return;
      if (target && typeof (target as Element).closest === "function" && (target as Element).closest("[data-git-menu]")) return;
      p.onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") p.onClose(); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [p.open, p.onClose]);

  if (!p.open) return null;

  const afterWrite = () => { p.onChanged?.(); };
  const absFile = (rel: string) => trimTrailingSlashes(repoDir) + "/" + rel;

  const submitCreate = () => run(async () => {
    const name = createName.trim();
    if (!name || !createAt) return;
    const r = await api.branchCreate(p.cwd, name, createAt, true);
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setCreateAt(null); setCreateName("");
    afterWrite();
  });

  const doCheckout = (ref: string) => run(async () => {
    const r = await api.checkout(p.cwd, ref);
    if (r.status === 409 && r.data?.conflict) {
      setError(t("conflictTitle") + " " + ref + " · " + (r.data.files ?? []).join(", "));
      return;
    }
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setToast(t("gvCheckoutDone"));
    afterWrite();
  });

  const miniBtn = (disabled?: boolean) => ({
    height: 25, padding: "0 10px", borderRadius: 6, background: "var(--accent)", color: "var(--bg)",
    fontSize: 10.5, display: "inline-flex", alignItems: "center", whiteSpace: "nowrap" as const,
    border: "1px solid var(--accent)", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.6 : 1,
  } as const);

  return (
    <div ref={boxRef}
      data-ext-float="1"
      data-ext-float-full="1"
      data-ext-float-pos="asis"
      data-ext-float-w={Math.min(VIEW_W, window.innerWidth - 16)}
      data-ext-float-h={Math.round(Math.min(window.innerHeight * 0.7, VIEW_H_MAX))}
      {...(p.floatKey ? { "data-ext-float-key": p.floatKey } : {})}
      style={{
        position: "fixed", zIndex: 1000,
        left: pos ? pos.left : -99999, top: pos ? pos.top : -99999, width: Math.min(VIEW_W, window.innerWidth - 16),
        height: "min(70vh, " + VIEW_H_MAX + "px)",
        display: "flex", flexDirection: "column",
        background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 10,
        boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 14%, transparent)",
        overflow: "hidden", fontFamily: "inherit", textAlign: "left",
      }}>
      {/* Head: title + ref filter + close */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 12px", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text)" }}>{t("graphShort")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {p.cwd}
        </span>
        <span style={{ flex: 1 }} />
        <select value={logRef} title={t("graphBranch")} onChange={(e) => switchRef(e.target.value)}
          style={{ height: 22, maxWidth: 150, boxSizing: "border-box" as const, fontSize: 10.5,
            fontFamily: "var(--font-mono)", color: "var(--text-muted)", background: "var(--bg-hover)",
            border: "1px solid var(--border)", borderRadius: 5, padding: "0 4px", outline: "none", cursor: "pointer" }}>
          <option value="">{t("graphBranchHead")}</option>
          {branches.map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
        <button type="button" title={t("close")} onClick={p.onClose}
          style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 12, padding: "0 2px", flexShrink: 0 }}>✕</button>
      </div>

      <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" as const }}>
        {log.lines.length === 0 && <div style={{ padding: "8px 12px 4px", fontSize: 11, color: "var(--text-dim)" }}>{t("graphEmpty")}</div>}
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
          <button type="button" disabled={busy} onClick={() => void loadMore()} style={{ display: "block", width: "100%", textAlign: "center" as const, padding: "6px 0", fontSize: 10.5, color: "var(--text-dim)", background: "none", border: "none", cursor: "pointer" }}>
            {t("graphMore")}
          </button>
        )}
      </div>

      {/* Commit detail card (shared component; covers the whole view) */}
      {commitSha ? (
        <CommitCard
          sha={commitSha}
          onClose={() => setCommitSha(null)}
          cwd={p.cwd}
          repoDir={repoDir}
          api={api}
          apiUrl={p.apiUrl}
          locale={p.locale}
          extSvc={p.extSvc}
          ensureMaterialized={p.ensureMaterialized}
          onExtServiceChange={p.onExtServiceChange}
          openFile={p.openFile}
          onCreateAt={(from) => { setCreateAt(from); setCreateName(""); }}
          onCheckout={(ref) => void doCheckout(ref)}
          onChanged={afterWrite}
        />
      ) : null}

      {/* Create-at card (from the commit card's "branch" chip; stacks above the detail card) */}
      {createAt ? (
        <div style={{ position: "absolute" as const, inset: 0, background: "var(--bg)", padding: "12px", display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>{t("createAt")}</div>
          <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>{t("from")}: <span style={{ fontFamily: "var(--font-mono)" }}>{createAt}</span></div>
          <input value={createName} onChange={(e) => setCreateName(e.target.value)} placeholder={t("newBranchPlaceholder")} autoFocus
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void submitCreate(); } if (e.key === "Escape") setCreateAt(null); }}
            style={{ height: 27, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--accent)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: "var(--font-mono)", padding: "0 8px", outline: "none" }} />
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" disabled={busy || !createName.trim()} onClick={() => void submitCreate()} style={{ ...miniBtn(busy || !createName.trim()), flex: 1 }}>{t("createCheckout")}</button>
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
