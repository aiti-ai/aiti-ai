/**
 * git-sync-dialog · push confirmation with the pending-commit list.
 *
 * The count-only uiConfirm ("push 6 commits?") hid what actually leaves the machine. This dialog
 * keeps the confirmation but lists the commits first, using the same pipeline as the graph view
 * (api.log over `<upstream>..HEAD` → graph-lanes lane assignment → graph-art SVG), so rows look
 * exactly like GraphView rows and a row click opens the shared CommitCard (read-only: a commit
 * preview must never move HEAD while the push is pending).
 *
 * Data comes from the aiti-git-ops engine (soft dependency: the push button only renders while the
 * engine reports ahead > 0, so the engine is always present here). The push itself stays with the
 * host toolbar (it owns the toast/refresh pipeline) via `onPush`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiUrl, extSvc, extEnsureMaterialized, extOnSvcChange, openFile, getLocale } from "./host-shim";
import { createGitOpsApi } from "@aiti-ai/ext-shared/git-ops-client/api";
import { assignLanes, parseGraphRows } from "@aiti-ai/ext-shared/git-ops-client/graph-lanes";
import { graphLineStyle, GraphLaneArt, GraphRefChip } from "@aiti-ai/ext-shared/git-ops-client/graph-art";
import { CommitCard } from "@aiti-ai/ext-shared/git-ops-client/commit-card";
import { makeT } from "@aiti-ai/ext-shared/git-ops-client/i18n";
import { ct } from "./comp-i18n";

export function PushDialog(p: {
  /** Repo cwd (root bar) or nested repo dir (nested bar). */
  root: string;
  /** Runs the push; resolves null on success or an error message (rendered inside the dialog). */
  onPush: () => Promise<string | null>;
  onClose: () => void;
}) {
  const locale = getLocale();
  const t = makeT(locale);
  const api = useMemo(() => createGitOpsApi({ apiUrl }), []);
  const [meta, setMeta] = useState<{ branch: string; upstream: string; repo: string; ahead: number } | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sha, setSha] = useState<string | null>(null);

  // Load refs (branch + upstream) then the `<upstream>..HEAD` slice — the exact set a push sends.
  useEffect(() => {
    let dead = false;
    void (async () => {
      setLoading(true); setLoadErr(null); setLines([]); setNextCursor(null);
      const r = await api.refs(p.root);
      if (dead) return;
      if (r.status !== 200) { setLoadErr(r.data?.error ?? "HTTP " + r.status); setLoading(false); return; }
      const d = r.data || {};
      const branch = String(d.current || "");
      const upstream = String(d.branchMeta?.[branch]?.up || "");
      setMeta({ branch, upstream, repo: String(d.repo || p.root), ahead: d.aheadBehind?.[0] ?? 0 });
      if (!branch || !upstream) { setLoading(false); return; }
      const g = await api.log(p.root, 0, { ref: upstream + "..HEAD" });
      if (dead) return;
      if (g.status !== 200) { setLoadErr(g.data?.error ?? "HTTP " + g.status); setLoading(false); return; }
      setLines(g.data?.lines ?? []);
      setNextCursor(g.data?.nextCursor ?? null);
      setLoading(false);
    })().catch((e) => {
      if (dead) return;
      setLoadErr(e instanceof Error ? e.message : String(e));
      setLoading(false);
    });
    return () => { dead = true; };
  }, [api, p.root]);

  const loadMore = useCallback(async () => {
    const up = meta?.upstream;
    if (!up || nextCursor == null) return;
    const g = await api.log(p.root, nextCursor, { ref: up + "..HEAD" });
    if (g.status !== 200) return;
    setLines((prev) => [...prev, ...(g.data?.lines ?? [])]);
    setNextCursor(g.data?.nextCursor ?? null);
  }, [api, p.root, meta?.upstream, nextCursor]);

  const rows = useMemo(() => assignLanes(parseGraphRows(lines)), [lines]);
  const commitCount = rows.filter((row: any) => row.sha).length;
  const count = meta?.ahead || commitCount || 0;

  const confirm = useCallback(() => {
    if (busy) return;
    setBusy(true); setError(null);
    void p.onPush().then((err) => {
      if (err) { setError(err); setBusy(false); return; }
      p.onClose();
    }, (e) => {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    });
  }, [busy, p]);

  // Esc: close the commit card first, then the dialog (never while the push is running).
  const closeRef = useRef(p.onClose);
  closeRef.current = p.onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (sha) { setSha(null); return; }
      if (!busy) closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sha, busy]);

  const mono = "var(--font-mono)";

  return (
    <div onClick={(e) => { if (e.target === e.currentTarget && !busy) p.onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 900, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}>
      {/* data-ext-float: aiti-float owns drag / resize / persistence; full = small screens
          (≤640px) fill the viewport — same contract as the commit dialog. */}
      <div data-ext-float="1" data-ext-float-full="1"
        data-ext-float-key="aiti-folder.push.v1" data-ext-float-w={440} data-ext-float-h={540} data-ext-float-min-h={320}
        onClick={(e) => e.stopPropagation()}
        style={{ position: "relative", width: 440, height: 540, maxWidth: "92vw", maxHeight: "82vh", display: "flex", flexDirection: "column",
          borderRadius: 10, background: "var(--bg)", border: "1px solid var(--border)",
          boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)", fontWeight: 600, flexShrink: 0 }}>
          {ct("git.pushTitle")}
          {meta?.branch ? (
            <span title={meta.branch + " → " + meta.upstream}
              style={{ fontFamily: mono, fontSize: 10, fontWeight: 400, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, minWidth: 0 }}>
              {meta.branch}{meta.upstream ? " → " + meta.upstream : ""}
            </span>
          ) : null}
          <span style={{ flex: 1 }} />
          <button type="button" onClick={p.onClose} aria-label={ct("i18n.close")} title={ct("i18n.close")}
            style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 12, padding: "2px 4px" }}>✕</button>
        </div>

        <div style={{ padding: "8px 12px 4px", fontSize: 11.5, color: "var(--text)", flexShrink: 0 }}>
          {ct("git.pushConfirm", { count })}
        </div>

        <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" as const, borderTop: "1px solid var(--border)" }}>
          <div style={{ padding: "6px 12px 2px", fontSize: 10, fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase" as const, color: "var(--text-dim)", display: "flex", gap: 8 }}>
            <span style={{ flexShrink: 0 }}>{ct("git.pushListTitle")}</span>
            {commitCount > 0 ? <span style={{ fontWeight: 400, textTransform: "none" as const, letterSpacing: 0, fontFamily: mono }}>{commitCount}</span> : null}
          </div>
          {loading ? (
            <div style={{ padding: "4px 12px 8px", fontSize: 11, color: "var(--text-dim)" }}>{ct("git.pushListLoading")}</div>
          ) : loadErr ? (
            <div style={{ padding: "4px 12px 8px", fontSize: 11, color: "var(--text-muted)", overflowWrap: "anywhere" as const }}>⚠ {ct("git.pushListFail")}：{loadErr}</div>
          ) : !meta?.upstream ? (
            <div style={{ padding: "4px 12px 8px", fontSize: 11, color: "var(--text-dim)" }}>{ct("git.pushNoUpstream")}</div>
          ) : rows.length === 0 ? (
            <div style={{ padding: "4px 12px 8px", fontSize: 11, color: "var(--text-dim)" }}>{ct("git.pushListEmpty")}</div>
          ) : (
            rows.map((row: any, i: number) => row.raw !== undefined ? (
              <div key={i} style={{ ...graphLineStyle, opacity: 0.7 }}>{row.raw}</div>
            ) : (
              <div key={i} className="gitops-row" onClick={row.sha ? () => setSha(row.sha.slice(0, 7)) : undefined}
                title={row.sha ? t("commitView") : undefined}
                style={{ ...graphLineStyle, cursor: row.sha ? "pointer" : "default", alignItems: "center" }}>
                <GraphLaneArt graph={row.graph} lanes={row.lanes} prevLanes={row.prevLanes}
                  nodeCol={row.nodeCol} nodeLane={row.nodeLane} isHead={row.refs.some((r: string) => r.startsWith("HEAD"))} />
                {row.sha ? <span style={{ color: "var(--accent)", flexShrink: 0 }}>{row.sha.slice(0, 7)}</span> : null}
                {row.refs.map((r: string, ri: number) => <GraphRefChip key={ri} text={r} headLabel={t("graphRefHead")} />)}
                {row.subject ? (
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, color: "var(--text-muted)" }}>{row.subject}</span>
                ) : null}
              </div>
            ))
          )}
          {!loading && nextCursor != null ? (
            <button type="button" onClick={() => void loadMore()}
              style={{ display: "block", width: "100%", textAlign: "center" as const, padding: "6px 0", fontSize: 10.5, color: "var(--text-dim)", background: "none", border: "none", cursor: "pointer" }}>
              {t("graphMore")}
            </button>
          ) : null}
        </div>

        <div style={{ padding: "8px 12px 10px", borderTop: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 7, flexShrink: 0 }}>
          {error ? <div style={{ fontSize: 10.5, color: "var(--text)", background: "color-mix(in srgb, var(--text) 6%, transparent)", borderRadius: 5, padding: "4px 8px", overflowWrap: "anywhere" as const }}>⚠ {error}</div> : null}
          <div style={{ display: "flex", gap: 6 }}>
            <span style={{ flex: 1 }} />
            <button type="button" disabled={busy} onClick={p.onClose}
              style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-muted)", borderRadius: 7, fontSize: 11, padding: "0 12px", height: 27, cursor: busy ? "not-allowed" : "pointer", opacity: busy ? 0.6 : 1 }}>
              {ct("files.cancel")}
            </button>
            <button type="button" disabled={busy} onClick={confirm}
              style={{ minWidth: 92, height: 27, borderRadius: 7, fontSize: 11.5, fontWeight: 600, cursor: busy ? "not-allowed" : "pointer",
                background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--accent)", opacity: busy ? 0.6 : 1 }}>
              {busy ? ct("git.pushing") : ct("git.pushTitle")}
            </button>
          </div>
        </div>

        {/* Commit detail card (shared with the graph; absolute inset:0 covers this dialog) */}
        {sha ? (
          <CommitCard
            sha={sha}
            onClose={() => setSha(null)}
            cwd={p.root}
            repoDir={meta?.repo || p.root}
            api={api}
            apiUrl={apiUrl}
            locale={locale}
            extSvc={extSvc}
            ensureMaterialized={extEnsureMaterialized}
            onExtServiceChange={extOnSvcChange}
            openFile={(fp) => { openFile(fp, fp.split("/").pop()); }}
            readOnly
            backTitle={ct("git.pushBackToList")}
            onChanged={() => { /* read-only preview: nothing to refresh */ }}
          />
        ) : null}
      </div>
    </div>
  );
}