/**
 * git-sync-dialog · sync confirmation with the commit lists (push / pull / both).
 *
 * The count-only uiConfirm ("push 6 commits?") hid what actually moves. This dialog lists the
 * commits in both directions — `<upstream>..HEAD` (to push) and `HEAD..<upstream>` (to pull) —
 * using the same pipeline as the graph view (api.log + graph-lanes lane assignment + graph-art
 * SVG), so rows look exactly like GraphView rows and a row click opens the shared CommitCard
 * (read-only: a preview must never move HEAD while the sync is pending).
 *
 * Ordering: when the branch has diverged (ahead AND behind) a push must be preceded by a pull,
 * otherwise the remote rejects it as non-fast-forward. The dialog therefore reports both sides
 * and the host runs pull → push in that order (rebase mode: ff-only cannot merge diverged
 * branches). Ahead-only → push; behind-only → ff-only pull.
 *
 * Data comes from the aiti-git-ops engine (soft dependency: the sync buttons only render while the
 * engine reports a non-zero counter, so the engine is always present here). The git commands stay
 * with the host toolbar (it owns the toast/refresh pipeline) via `onRun`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiUrl, extSvc, extEnsureMaterialized, extOnSvcChange, openFile, getLocale } from "./host-shim";
import { createGitOpsApi } from "@aiti-ai/ext-shared/git-ops-client/api";
import { assignLanes, parseGraphRows } from "@aiti-ai/ext-shared/git-ops-client/graph-lanes";
import { graphLineStyle, GraphLaneArt, GraphRefChip } from "@aiti-ai/ext-shared/git-ops-client/graph-art";
import { CommitCard } from "@aiti-ai/ext-shared/git-ops-client/commit-card";
import { makeT } from "@aiti-ai/ext-shared/git-ops-client/i18n";
import { uiConfirm } from "@aiti-ai/ext-shared/ui-dialogs";
import { ct } from "./comp-i18n";
import { buildSyncFailureText, escalateLang, handoffToComposer } from "./ai-escalate";

/** What the host should run, in order: pull (null = skip) → push. */
export interface SyncPlan {
  pull: "ff-only" | "rebase" | null;
  push: boolean;
}

/** One direction's paged slice (`--graph` lines + cursor for "load more"). */
interface LogSlice {
  lines: string[];
  nextCursor: number | null;
}

const EMPTY_SLICE: LogSlice = { lines: [], nextCursor: null };

export function SyncDialog(p: {
  /** Repo cwd (root bar) or nested repo dir (nested bar). */
  root: string;
  /** Remote scope (opened from the remote dialog): compare HEAD with <remote>/<branch>. */
  remote?: string;
  /** Remote branch name (defaults to the checked-out branch when attached). */
  branch?: string;
  /** Runs the plan; resolves null on success or an error message (rendered inside the dialog). */
  onRun: (plan: SyncPlan) => Promise<string | null>;
  /** Force push (history rewrite): fetch → back up the upstream tip as `backupName` → force push.
   *  Resolves null on success or an error message. */
  onForce: (backupName: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const locale = getLocale();
  const t = makeT(locale);
  const api = useMemo(() => createGitOpsApi({ apiUrl }), []);
  const [meta, setMeta] = useState<{ branch: string; upstream: string; repo: string; ahead: number; behind: number } | null>(null);
  const [ahead, setAhead] = useState<LogSlice>(EMPTY_SLICE);
  const [behind, setBehind] = useState<LogSlice>(EMPTY_SLICE);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  /** Which action is running (null = idle): drives each button's progress label. */
  const [running, setRunning] = useState<null | "pull" | "push" | "both" | "force">(null);
  const busy = running !== null;
  /** Command line of the last attempt — the "@ AI" report names what actually ran. */
  const attemptedRef = useRef("");
  const [error, setError] = useState<string | null>(null);
  const [handoffNote, setHandoffNote] = useState<string | null>(null);
  const [sha, setSha] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [fetching, setFetching] = useState(false);
  /** Remote scope: <remote>/<branch> does not exist yet (first push). */
  const [missingRef, setMissingRef] = useState(false);

  // Load refs (branch + upstream) then both slices — the exact sets the sync moves.
  useEffect(() => {
    let dead = false;
    void (async () => {
      setLoading(true); setLoadErr(null); setAhead(EMPTY_SLICE); setBehind(EMPTY_SLICE); setMissingRef(false);
      // Remote scope: fetch first so the graph/confirm reflects the real remote tip (a pull would
      // fetch anyway; confirming a stale graph would hide incoming commits).
      if (p.remote) {
        const f = await api.fetch(p.root, p.remote);
        if (dead) return;
        if (f.status !== 200) {
          setLoadErr(String(f.data?.error ?? "HTTP " + f.status));
          setLoading(false);
          return;
        }
      }
      const r = await api.refs(p.root);
      if (dead) return;
      if (r.status !== 200) { setLoadErr(r.data?.error ?? "HTTP " + r.status); setLoading(false); return; }
      const d = r.data || {};
      const current = String(d.current || "");
      const target = String(p.branch || (d.detached ? "" : current) || "");
      const repo = String(d.repo || p.root);
      if (p.remote && !target) {
        setMeta({ branch: d.detached ? "HEAD" : current, upstream: "", repo, ahead: 0, behind: 0 });
        setLoadErr(ct("git.remoteBranchRequired"));
        setLoading(false);
        return;
      }
      const upstream = p.remote ? `${p.remote}/${target}` : String(d.branchMeta?.[current]?.up || "");
      let ahead = d.aheadBehind?.[0] ?? 0;
      let behind = d.aheadBehind?.[1] ?? 0;
      let missing = false;
      if (p.remote) {
        const ab = await api.aheadBehind(p.root, upstream, { missingOk: true });
        if (dead) return;
        if (ab.status !== 200) {
          setMeta({ branch: d.detached ? "HEAD" : current, upstream, repo, ahead: 0, behind: 0 });
          setLoadErr(ab.status === 404 ? ct("git.remoteRefMissing", { ref: upstream }) : String(ab.data?.error ?? "HTTP " + ab.status));
          setLoading(false);
          return;
        }
        ahead = ab.data?.ahead ?? 0;
        behind = ab.data?.behind ?? 0;
        missing = !!ab.data?.missing;
        setMissingRef(missing);
      }
      setMeta({ branch: d.detached ? "HEAD" : current, upstream, repo, ahead, behind });
      if (!upstream) { setLoading(false); return; }
      const [ga, gb] = await Promise.all([
        api.log(p.root, 0, { ref: missing ? "HEAD" : upstream + "..HEAD" }),
        missing ? Promise.resolve({ status: 200, data: { lines: [], nextCursor: null } }) : api.log(p.root, 0, { ref: "HEAD.." + upstream }),
      ]);
      if (dead) return;
      const err = ga.status !== 200 ? ga.data?.error : gb.status !== 200 ? gb.data?.error : null;
      if (err || ga.status !== 200 || gb.status !== 200) {
        setLoadErr(String(err ?? "HTTP " + (ga.status !== 200 ? ga.status : gb.status)));
        setLoading(false);
        return;
      }
      setAhead({ lines: ga.data?.lines ?? [], nextCursor: ga.data?.nextCursor ?? null });
      setBehind({ lines: gb.data?.lines ?? [], nextCursor: gb.data?.nextCursor ?? null });
      setLoading(false);
    })().catch((e) => {
      if (dead) return;
      setLoadErr(e instanceof Error ? e.message : String(e));
      setLoading(false);
    });
    return () => { dead = true; };
  }, [api, p.root, p.remote, p.branch, reload]);

  const loadMore = useCallback(async (side: "ahead" | "behind") => {
    const up = meta?.upstream;
    const cur = side === "ahead" ? ahead : behind;
    if (!up || cur.nextCursor == null) return;
    const ref = side === "ahead" ? (missingRef ? "HEAD" : up + "..HEAD") : "HEAD.." + up;
    const g = await api.log(p.root, cur.nextCursor, { ref });
    if (g.status !== 200) return;
    const add = { lines: g.data?.lines ?? [], nextCursor: g.data?.nextCursor ?? null };
    if (side === "ahead") setAhead((prev) => ({ lines: [...prev.lines, ...add.lines], nextCursor: add.nextCursor }));
    else setBehind((prev) => ({ lines: [...prev.lines, ...add.lines], nextCursor: add.nextCursor }));
  }, [api, p.root, meta?.upstream, ahead, behind, missingRef]);

  /** Remote scope only: fetch the selected remote after a missing/stale remote-tracking ref. */
  const doFetch = useCallback(() => {
    if (!p.remote || fetching) return;
    setFetching(true);
    void api.fetch(p.root, p.remote).then((r: { status: number; data: any }) => {
      setFetching(false);
      if (r.status !== 200) setLoadErr(r.data?.error ?? "HTTP " + r.status);
      else { setLoadErr(null); setReload((v) => v + 1); }
    }, (e: unknown) => { setFetching(false); setLoadErr(e instanceof Error ? e.message : String(e)); });
  }, [api, p.remote, p.root, fetching]);

  const aheadRows = useMemo(() => assignLanes(parseGraphRows(ahead.lines)), [ahead.lines]);
  const behindRows = useMemo(() => assignLanes(parseGraphRows(behind.lines)), [behind.lines]);
  // refs carries the real counts; the log slice is paged (50 per page), so take the larger of the
  // two — either side alone under-reports when a direction has more commits than one page.
  const aheadCount = Math.max(meta?.ahead ?? 0, aheadRows.filter((row: any) => row.sha).length);
  const behindCount = Math.max(meta?.behind ?? 0, behindRows.filter((row: any) => row.sha).length);
  // Diverged (both directions) → pull first, then push; a lone direction → that one only.
  // Diverged (both directions) → every action is offered separately: pull only (rebase local
  // commits onto upstream, no push), force push (overwrite upstream after a dated backup), or
  // pull-then-push. A lone direction → just that one.
  const both = aheadCount > 0 && behindCount > 0;
  const pullPlan: SyncPlan = { pull: both ? "rebase" : "ff-only", push: false };
  const pushPlan: SyncPlan = { pull: null, push: true };
  const plan: SyncPlan = both
    ? { pull: "rebase", push: true }
    : aheadCount > 0 ? pushPlan
      : behindCount > 0 ? pullPlan
        : { pull: null, push: false };

  const title = both ? ct("git.syncTitle") : plan.push ? ct("git.pushTitle") : ct("git.pullTitle");
  const subtitle = both
    ? ct("git.syncConfirm", { pull: behindCount, push: aheadCount })
    : plan.push ? ct("git.pushConfirm", { count: aheadCount })
      : behindCount > 0 ? ct("git.pullConfirm", { count: behindCount })
        : ct("git.syncUpToDate");
  const actionLabel = both ? ct("git.pullThenPush") : plan.push ? ct("git.pushTitle") : ct("git.pullTitle");
  const pullLabel = both ? ct("git.pullOnly") : ct("git.pullTitle");

  const run = useCallback((next: SyncPlan, mode: "pull" | "push" | "both") => {
    if (busy || (!next.pull && !next.push)) return;
    attemptedRef.current = mode === "both" ? "git pull --rebase --autostash && git push"
      : mode === "push" ? "git push"
        : next.pull === "rebase" ? "git pull --rebase --autostash" : "git pull --ff-only";
    setRunning(mode); setError(null); setHandoffNote(null);
    void p.onRun(next).then((err) => {
      if (err) { setError(err); setRunning(null); return; }
      p.onClose();
    }, (e) => {
      setError(e instanceof Error ? e.message : String(e));
      setRunning(null);
    });
  }, [busy, p]);

  /** Dated backup branch name: the upstream tip parked before a force push overwrites it. */
  const backupName = () => {
    const d = new Date();
    const p2 = (n: number) => String(n).padStart(2, "0");
    return `backup/${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
  };

  /** Force push (diverged only): always backs the current upstream up first. */
  const force = useCallback(() => {
    if (busy || behindCount === 0) return;
    const backup = backupName();
    void uiConfirm({
      title: ct("git.forcePushTitle"),
      message: ct("git.forcePushConfirm", { branch: meta?.branch || "?", upstream: meta?.upstream || "?", backup }),
      confirmText: ct("git.forcePush"),
      cancelText: ct("files.cancel"),
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      attemptedRef.current = `git fetch ${p.remote || "origin"}; git branch ${backup} ${meta?.upstream || "<upstream>"}; git push ${p.remote || "origin"} ${backup}; git push --force-with-lease`;
      setRunning("force"); setError(null); setHandoffNote(null);
      void p.onForce(backup).then((err) => {
        if (err) { setError(err); setRunning(null); return; }
        p.onClose();
      }, (e) => {
        setError(e instanceof Error ? e.message : String(e));
        setRunning(null);
      });
    });
  }, [busy, behindCount, meta, p]);

  /** "@ AI": append a self-contained failure report to the composer draft (never sends) and close
   *  the dialog so the input box is reachable. */
  const askAi = useCallback(() => {
    if (!error) return;
    const text = buildSyncFailureText({
      repo: meta?.repo || p.root,
      branch: meta?.branch || "",
      upstream: meta?.upstream || "",
      ahead: aheadCount,
      behind: behindCount,
      action: attemptedRef.current,
      error,
    }, escalateLang(locale));
    if (handoffToComposer(text, extSvc)) p.onClose();
    else setHandoffNote(ct("git.aiHandoffFail"));
  }, [error, meta, aheadCount, behindCount, p, locale]);

  // Esc: close the commit card first, then the dialog (never while the sync is running).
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
  const sectionHead = { padding: "6px 12px 2px", fontSize: 10, fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase" as const, color: "var(--text-dim)", display: "flex", gap: 8, flexShrink: 0 } as const;

  const section = (rows: any[], slice: LogSlice, side: "ahead" | "behind", label: string, count: number) => (
    <>
      <div style={sectionHead}>
        <span style={{ flexShrink: 0 }}>{label}</span>
        <span style={{ fontWeight: 400, textTransform: "none" as const, letterSpacing: 0, fontFamily: mono }}>{count}</span>
      </div>
      {rows.map((row: any, i: number) => row.raw !== undefined ? (
        <div key={side + i} style={{ ...graphLineStyle, opacity: 0.7 }}>{row.raw}</div>
      ) : (
        <div key={side + i} className="gitops-row" onClick={row.sha ? () => setSha(row.sha.slice(0, 7)) : undefined}
          role={row.sha ? "button" : undefined}
          tabIndex={row.sha ? 0 : undefined}
          aria-label={row.sha ? `${row.sha.slice(0, 7)} ${row.subject || ""}`.trim() : undefined}
          onKeyDown={row.sha ? (e) => {
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            setSha(row.sha.slice(0, 7));
          } : undefined}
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
      ))}
      {slice.nextCursor != null ? (
        <button type="button" onClick={() => void loadMore(side)}
          style={{ display: "block", width: "100%", textAlign: "center" as const, padding: "6px 0", fontSize: 10.5, color: "var(--text-dim)", background: "none", border: "none", cursor: "pointer" }}>
          {t("graphMore")}
        </button>
      ) : null}
    </>
  );

  return (
    <div onClick={(e) => { if (e.target === e.currentTarget && !busy) p.onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 900, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}>
      {/* data-ext-float: aiti-float owns drag / resize / persistence; full = small screens
          (≤640px) fill the viewport — same contract as the commit dialog. */}
      <div data-ext-float="1" data-ext-float-full="1"
        role="dialog" aria-modal="true" aria-label={title} data-modal-dialog="1" data-ext-float-keepmask="1" tabIndex={-1}
        data-ext-float-key="aiti-folder.sync.v1" data-ext-float-w={440} data-ext-float-h={540} data-ext-float-min-h={320}
        onClick={(e) => e.stopPropagation()}
        style={{ position: "relative", width: 440, height: 540, maxWidth: "92vw", maxHeight: "82vh", display: "flex", flexDirection: "column",
          borderRadius: 10, background: "var(--bg)", border: "1px solid var(--border)",
          boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)", fontWeight: 600, flexShrink: 0 }}>
          {title}
          {meta?.branch ? (
            <span title={meta.branch + " → " + meta.upstream}
              style={{ fontFamily: mono, fontSize: 10, fontWeight: 400, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, minWidth: 0 }}>
              {meta.branch}{meta.upstream ? " → " + meta.upstream : ""}
            </span>
          ) : null}
          <span style={{ flex: 1 }} />
          <button type="button" onClick={p.onClose} aria-label={ct("i18n.close")} title={ct("i18n.close")} data-modal-esc-close="1"
            style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 12, padding: "2px 4px" }}>✕</button>
        </div>

        <div style={{ padding: "8px 12px 4px", fontSize: 11.5, color: "var(--text)", flexShrink: 0 }}>
          {subtitle}
        </div>
        {missingRef ? (
          <div style={{ padding: "0 12px 4px", fontSize: 10, color: "var(--text-dim)", flexShrink: 0 }}>{ct("git.newRemoteBranchHint", { ref: meta?.upstream || "" })}</div>
        ) : null}
        {behindCount > 0 ? (
          <div style={{ padding: "0 12px 4px", fontSize: 10, color: "var(--text-dim)", flexShrink: 0 }}>{ct("git.forcePushHint")}</div>
        ) : null}

        <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" as const, borderTop: "1px solid var(--border)" }}>
          {loading ? (
            <div style={{ padding: "8px 12px", fontSize: 11, color: "var(--text-dim)" }}>{ct("git.pushListLoading")}</div>
          ) : loadErr ? (
            <div style={{ padding: "8px 12px", fontSize: 11, color: "var(--text-muted)", overflowWrap: "anywhere" as const, display: "flex", gap: 8, alignItems: "flex-start" }}>
              <span style={{ flex: 1, minWidth: 0 }}>⚠ {ct("git.pushListFail")}：{loadErr}</span>
              {p.remote ? (
                <button type="button" disabled={fetching} onClick={doFetch}
                  style={{ flexShrink: 0, height: 20, padding: "0 7px", borderRadius: 5, fontSize: 10.5, fontWeight: 600, cursor: fetching ? "not-allowed" : "pointer",
                    background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent)", border: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)", opacity: fetching ? 0.6 : 1 }}>
                  {fetching ? ct("git.fetching") : ct("git.fetchFirst")}
                </button>
              ) : null}
            </div>
          ) : !meta?.upstream ? (
            <div style={{ padding: "8px 12px", fontSize: 11, color: "var(--text-dim)" }}>{ct("git.pushNoUpstream")}</div>
          ) : behindCount === 0 && aheadCount === 0 ? (
            <div style={{ padding: "8px 12px", fontSize: 11, color: "var(--text-dim)" }}>{ct("git.syncUpToDate")}</div>
          ) : (
            <>
              {behindCount > 0 ? section(behindRows, behind, "behind", ct("git.pullListTitle"), behindCount) : null}
              {aheadCount > 0 ? section(aheadRows, ahead, "ahead", ct("git.pushListTitle"), aheadCount) : null}
            </>
          )}
        </div>

        <div style={{ padding: "8px 12px 10px", borderTop: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 7, flexShrink: 0 }}>
          {error ? (
            <div style={{ fontSize: 10.5, color: "var(--text)", background: "color-mix(in srgb, var(--text) 6%, transparent)", borderRadius: 5, padding: "4px 8px", overflowWrap: "anywhere" as const, display: "flex", gap: 8, alignItems: "flex-start" }}>
              <span style={{ flex: 1, minWidth: 0 }}>⚠ {error}</span>
              <button type="button" onClick={askAi} title={ct("git.aiHandoffTitle")}
                style={{ flexShrink: 0, height: 20, padding: "0 7px", borderRadius: 5, fontSize: 10.5, fontWeight: 600, cursor: "pointer",
                  background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent)", border: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)" }}>@ AI</button>
            </div>
          ) : null}
          {handoffNote ? <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>⚠ {handoffNote}</div> : null}
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" as const, justifyContent: "flex-end" }}>
            <button type="button" disabled={busy} onClick={p.onClose} data-modal-esc-close="1"
              style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-muted)", borderRadius: 7, fontSize: 11, padding: "0 12px", height: 27, cursor: busy ? "not-allowed" : "pointer", opacity: busy ? 0.6 : 1 }}>
              {ct("files.cancel")}
            </button>
            {behindCount > 0 ? (
              <button type="button" disabled={busy} onClick={() => run(pullPlan, "pull")} title={ct("git.pullOnlyTitle")}
                style={{ height: 27, padding: "0 10px", borderRadius: 7, fontSize: 11, cursor: busy ? "not-allowed" : "pointer",
                  background: "transparent", color: "var(--text)", border: "1px solid var(--border)", opacity: busy ? 0.6 : 1 }}>
                {running === "pull" ? ct("git.pulling") : pullLabel}
              </button>
            ) : null}
            {behindCount > 0 ? (
              <button type="button" disabled={busy} onClick={force} title={ct("git.forcePushTitle")}
                style={{ height: 27, padding: "0 10px", borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: busy ? "not-allowed" : "pointer",
                  background: "transparent", color: "var(--danger, #ef4444)", border: "1px solid color-mix(in srgb, var(--danger, #ef4444) 45%, var(--border))", opacity: busy ? 0.6 : 1 }}>
                {running === "force" ? ct("git.forcePushing") : ct("git.forcePush")}
              </button>
            ) : null}
            {aheadCount > 0 ? (
              <button type="button" disabled={busy} onClick={() => run(plan, both ? "both" : "push")}
                style={{ minWidth: 92, height: 27, borderRadius: 7, fontSize: 11.5, fontWeight: 600, cursor: busy ? "not-allowed" : "pointer",
                  background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--accent)", opacity: busy ? 0.6 : 1 }}>
                {running === "both" ? ct("git.syncing") : running === "push" ? ct("git.pushing") : actionLabel}
              </button>
            ) : null}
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