/**
 * git-ops-client · commit detail card shared by BranchPanel and GraphView.
 *
 * Extracted verbatim from branch-panel.tsx (2026-11-25 menu-unify plan M1-1): the card loads
 * its own commit info/diff when `sha` changes and renders as a full-cover overlay
 * (position:absolute inset:0 — mount it inside the positioned panel/view root).
 *
 * Deliberate behavior fix vs the pre-extraction panel: tag-create / cherry-pick errors used to
 * land on the panel-level error bar, which paints *below* this overlay (positioned vs static
 * siblings) and was therefore invisible while the card was open. The card now carries its own
 * error/toast surface at its foot, so card-initiated failures are always visible.
 *
 * Writes (tag / cherry-pick) call `onChanged` so the host panel re-probes refs + notifies the
 * topic; branch creation and checkout stay panel-level decisions injected via `onCreateAt` /
 * `onCheckout` (the panel's createAt card and switchTo pipeline keep their wtMode semantics).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { buildAtText, openNewSessionWithExtSvc } from "../new-session-cwd";
import { openGitReviewRange } from "./review-open.mjs";
import { makeT } from "./i18n.mjs";

/** Trailing-slash trim without `/\/+$/` — the regex's end-anchor rescan is
 *  quadratic on inputs like "///…/x". */
function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charAt(end - 1) === "/") end--;
  return path.slice(0, end);
}

export interface CommitCardProps {
  /** Short or full sha to show; the card (re)loads whenever it changes. */
  sha: string;
  onClose: () => void;
  cwd: string;
  /** Absolute repo root (refsData.repo || cwd upstream) — used for copy/open/@ paths. */
  repoDir: string;
  /** createGitOpsApi instance (consumer-owned, stable identity). */
  api: any;
  /** basePath-aware URL builder (the @-new-session fallback posts through it). */
  apiUrl: (p: string) => string;
  locale?: string;
  extSvc?: <T>(key: string) => T | undefined;
  ensureMaterialized?: (extId: string) => Promise<boolean | void>;
  onExtServiceChange?: (fn: (key: string, phase: string) => void) => () => void;
  /** Open a workspace file (folder injects; absent hides the "open" button). */
  openFile?: (absPath: string) => void;
  /** "Branch" chip on the card: hand off to the host create-at flow (wtMode-aware upstream).
   *  Absent (or `readOnly`) hides the chip. */
  onCreateAt?: (from: string) => void;
  /** "Checkout" chip: host pipeline (409 three-way conflict card upstream). Absent hides it. */
  onCheckout?: (ref: string) => void;
  /** Hide the checkout chip in worktree mode (panel semantic: wtMode opens worktrees instead). */
  showCheckout?: boolean;
  /** Read-only mode (preview from the push dialog): hides every write chip (branch / tag /
   *  checkout / pick) so browsing a commit can never move HEAD mid-flow. */
  readOnly?: boolean;
  /** Back-button tooltip override (e.g. "back to the push list"). */
  backTitle?: string;
  /** Optional danger chips (history browser): revert (append) / soft reset to this commit.
   *  The host owns confirmation UI — the card only forwards the sha. */
  onRevert?: (sha: string) => void;
  onResetSoft?: (sha: string) => void;
  /** After a card write (tag / cherry-pick): host re-probe + topic notify. */
  onChanged: () => void;
}

export function CommitCard(p: CommitCardProps) {
  const t = makeT(p.locale);
  const [info, setInfo] = useState<any>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ path: string; oldPath?: string; patch: string; truncated: boolean } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [tagInput, setTagInput] = useState(false);
  const [tagName, setTagName] = useState("");
  const [pickConflict, setPickConflict] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  // Capture the opener during render (before the host focus observer moves focus):
  // closing the card returns focus to the row/button that opened it.
  const openerRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null,
  );
  useEffect(() => {
    try { cardRef.current?.focus({ preventScroll: true }); } catch { /* stub env */ }
    return () => {
      const opener = openerRef.current;
      if (opener && opener.isConnected && typeof opener.focus === "function") {
        try { opener.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    };
  }, []);

  const commitRef = () => String(info?.sha || p.sha || "");
  const absFile = (rel: string) => trimTrailingSlashes(String(p.repoDir || "")) + "/" + rel;

  const run = useCallback(async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await fn(); } finally { setBusy(false); }
  }, [busy]);

  // (Re)load whenever the requested sha changes; reset the card-local editing state.
  useEffect(() => {
    if (!p.sha) return;
    let dead = false;
    setInfo(null); setLoadErr(null); setDiff(null); setPickConflict(null); setTagInput(false); setTagName("");
    p.api.commitShow(p.cwd, p.sha).then((r: any) => {
      if (dead) return;
      if (r.status !== 200) { setLoadErr(r.data?.error ?? "HTTP " + r.status); return; }
      setInfo(r.data);
    }).catch(() => { if (!dead) setLoadErr("network"); });
    return () => { dead = true; };
  }, [p.sha, p.cwd]);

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

  const openInReview = async (opts?: { files?: string[] }): Promise<boolean> => {
    const full = commitRef();
    if (!full || info?.parents?.length === 0) return false; // root commit has no base; the picker decides manually
    return openGitReviewRange({
      extSvc: p.extSvc, ensureMaterialized: p.ensureMaterialized, onExtServiceChange: p.onExtServiceChange,
      open: { path: p.repoDir, base: full + "^", ref2: full, ...(opts?.files?.length ? { files: opts.files } : {}) },
    });
  };

  const atNewSession = async (text: string, targetDir: string) => {
    await openNewSessionWithExtSvc({
      text,
      targetDir,
      targetPath: targetDir,
      currentCwd: p.cwd,
      apiUrl: p.apiUrl,
      extSvc: p.extSvc,
    });
  };

  const submitTag = useCallback(() => run(async () => {
    const name = tagName.trim();
    if (!name || !commitRef()) return;
    const r = await p.api.tagCreate(p.cwd, name, commitRef());
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setTagInput(false);
    setTagName("");
    setToast(t("commitTagDone", name));
    p.onChanged();
  }), [run, tagName, p.api, p.cwd, p.onChanged, t]);

  const pickCommit = useCallback(() => run(async () => {
    const r = await p.api.cherryPick(p.cwd, commitRef());
    if (r.status === 409 && r.data?.conflict) { setPickConflict(r.data.files ?? []); return; }
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setToast(t("commitPickDone"));
    p.onChanged();
  }), [run, p.api, p.cwd, p.onChanged, t]);

  const abortPick = useCallback(() => run(async () => {
    const r = await p.api.cherryPick(p.cwd, "", { abort: true });
    if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
    setPickConflict(null);
    p.onChanged();
  }), [run, p.api, p.cwd, p.onChanged]);

  const showCommitDiff = useCallback((path: string, oldPath?: string) => run(async () => {
    setDiffLoading(true);
    try {
      const r = await p.api.commitDiff(p.cwd, commitRef(), oldPath ? [path, oldPath] : [path]);
      if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
      setDiff({ path, oldPath, patch: r.data?.patch ?? "", truncated: !!r.data?.truncated });
    } finally {
      setDiffLoading(false);
    }
  }), [run, p.api, p.cwd]);

  const miniBtn = (disabled?: boolean) => ({
    height: 25, padding: "0 10px", borderRadius: 6, background: "var(--accent)", color: "var(--bg)",
    fontSize: 10.5, display: "inline-flex", alignItems: "center", whiteSpace: "nowrap" as const,
    border: "1px solid var(--accent)", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.6 : 1,
  } as const);
  const iconBtn = () => ({
    border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11,
    padding: "2px 3px", flexShrink: 0,
  } as const);
  /** Small button for the commit card action row (lightweight chip: outline + var base color, honors the hard theme rule) */
  const chipBtn = (disabled?: boolean) => ({
    height: 22, padding: "0 8px", borderRadius: 6, display: "inline-flex", alignItems: "center", gap: 4,
    fontSize: 10.5, whiteSpace: "nowrap" as const, flexShrink: 0,
    background: "var(--bg-hover)", color: "var(--text)", border: "1px solid var(--border)",
    cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.55 : 1,
  } as const);

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-modal="true"
      aria-label={t("commitView")}
      data-modal-dialog="1"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        const native = e.nativeEvent;
        if (native?.isComposing || native?.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        if (diff) { setDiff(null); return; }
        if (tagInput) { setTagInput(false); return; }
        p.onClose();
      }}
      style={{ position: "absolute" as const, inset: 0, background: "var(--bg)", display: "flex", flexDirection: "column" }}
    >
      {/* Head: back + sha/subject + meta + action row */}
      <div style={{ padding: "8px 12px 8px", borderBottom: "1px solid var(--border)", flexShrink: 0, display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button type="button" title={p.backTitle || t("commitBack")} onClick={p.onClose} style={iconBtn()}>←</button>
          <span role="button" tabIndex={0}
            style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: "var(--accent)", cursor: "pointer", flexShrink: 0 }}
            title={t("commitCopySha")} onClick={() => void copyText(commitRef(), t("commitCopySha"))}
            onKeyDown={(e) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              void copyText(commitRef(), t("commitCopySha"));
            }}>
            {commitRef().slice(0, 9)}
          </span>
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, fontSize: 11.5, color: "var(--text)" }}
            title={info?.subject || undefined}>
            {info?.subject ?? (loadErr ? "" : "…")}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)", flexWrap: "wrap" as const }}>
          {loadErr ? <span style={{ color: "var(--text-muted)" }}>{t("commitLoadFail")}：{loadErr}</span> : null}
          {info ? <span>{info.author} · {String(info.date || "").slice(0, 10)}</span> : null}
          {info?.merge ? <span>{t("commitMergeNote", String(info.parents?.[0] || "").slice(0, 8))}</span> : null}
        </div>
        <div style={{ display: "flex", flexWrap: "wrap" as const, gap: 5 }}>
          {p.readOnly ? null : (
            <>
              {p.onCreateAt ? <button type="button" disabled={busy} title={t("createAt")} onClick={() => p.onCreateAt?.(commitRef())} style={chipBtn()}>{t("commitBranch")}</button> : null}
              <button type="button" disabled={busy} onClick={() => { setTagInput((v) => !v); setTagName(""); }} style={chipBtn()}>{t("commitTag")}</button>
              {p.showCheckout !== false && p.onCheckout ? (
                <button type="button" disabled={busy} title={t("commitCheckoutTitle")} onClick={() => p.onCheckout?.(commitRef())} style={chipBtn()}>{t("commitCheckout")}</button>
              ) : null}
              <button type="button" disabled={busy} title={t("commitPickTitle")} onClick={() => void pickCommit()} style={chipBtn()}>{t("commitPick")}</button>
            </>
          )}
          {p.extSvc ? (
            <button type="button" disabled={busy} title={t("commitReviewTitle")} onClick={() => { openInReview(); }} style={chipBtn()}>{t("commitReview")}</button>
          ) : null}
          {p.onRevert ? (
            <button type="button" disabled={busy} title={t("commitRevertTitle")} onClick={() => p.onRevert?.(commitRef())} style={{ ...chipBtn(), color: "var(--danger, var(--text-muted))", borderColor: "color-mix(in srgb, var(--danger, var(--text)) 30%, var(--border))" }}>{t("commitRevert")}</button>
          ) : null}
          {p.onResetSoft ? (
            <button type="button" disabled={busy} title={t("commitResetSoftTitle")} onClick={() => p.onResetSoft?.(commitRef())} style={{ ...chipBtn(), color: "var(--danger, var(--text-muted))", borderColor: "color-mix(in srgb, var(--danger, var(--text)) 30%, var(--border))" }}>{t("commitResetSoft")}</button>
          ) : null}
          <button type="button" disabled={busy} title={t("commitAtNewTitle")} onClick={() => {
            const s = info?.subject ? `（${info.subject}）` : "";
            void atNewSession(`请解读 commit ${commitRef()}${s} 的改动`, p.repoDir);
          }} style={chipBtn()}>{t("commitAtNew")}</button>
        </div>
        {tagInput ? (
          <div style={{ display: "flex", gap: 6 }}>
            <input autoFocus value={tagName} onChange={(e) => setTagName(e.target.value)} placeholder={t("commitTagPlaceholder")}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void submitTag(); } if (e.key === "Escape") setTagInput(false); }}
              style={{ flex: 1, minWidth: 0, height: 25, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--accent)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: "var(--font-mono)", padding: "0 8px", outline: "none" }} />
            <button type="button" disabled={busy || !tagName.trim()} onClick={() => void submitTag()} style={miniBtn(busy || !tagName.trim())}>✓</button>
          </div>
        ) : null}
        {pickConflict ? (
          <div style={{ padding: "6px 8px", background: "color-mix(in srgb, var(--text) 6%, transparent)", border: "1px solid var(--border)", borderRadius: 6 }}>
            <div style={{ fontSize: 10.5, color: "var(--text)" }}>{t("commitPickConflict")}</div>
            <div style={{ margin: "4px 0 6px", display: "flex", flexDirection: "column", maxHeight: 72, overflowY: "auto", fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-muted)" }}>
              {pickConflict.map((f) => <span key={f} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{f}</span>)}
            </div>
            <button type="button" disabled={busy} title={t("commitPickAbortTitle")} onClick={() => void abortPick()} style={miniBtn(busy)}>{t("commitPickAbort")}</button>
          </div>
        ) : null}
      </div>
      {/* Body: single-file diff view / changed-file list */}
      {diff ? (
        <div style={{ flex: "1 1 auto", minHeight: 0, display: "flex", flexDirection: "column" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 5, padding: "5px 12px", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
            <button type="button" title={t("commitBack")} onClick={() => setDiff(null)} style={iconBtn()}>←</button>
            <span style={{ flex: 1, minWidth: 0, fontFamily: "var(--font-mono)", fontSize: 10.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }} title={diff.oldPath ? `${diff.oldPath} → ${diff.path}` : diff.path}>
              {diff.oldPath ? `${diff.oldPath} → ${diff.path}` : diff.path}
            </span>
            <button type="button" title={t("commitCopyPath")} onClick={() => void copyText(absFile(diff.path))} style={iconBtn()}>⎘</button>
            {p.openFile ? (
              <button type="button" title={t("commitOpenFile")} onClick={() => p.openFile?.(absFile(diff.path))} style={iconBtn()}>↗</button>
            ) : null}
            <button type="button" title={t("commitAtFile")} onClick={() => {
              const abs = absFile(diff.path);
              void atNewSession(buildAtText(abs), abs);
            }} style={iconBtn()}>@</button>
            {p.extSvc ? (
              <button type="button" title={t("commitReviewFile")} onClick={() => { openInReview({ files: diff.oldPath ? [diff.path, diff.oldPath] : [diff.path] }); }} style={iconBtn()}>👁</button>
            ) : null}
          </div>
          <pre style={{ flex: "1 1 auto", minHeight: 0, overflow: "auto", margin: 0, padding: "6px 0 10px", fontFamily: "var(--font-mono)", fontSize: 10, lineHeight: 1.45, whiteSpace: "pre" as const }}>
            {diff.patch.split("\n").map((ln, i) => (
              <div key={i} style={{
                padding: "0 12px",
                color: ln.startsWith("+") && !ln.startsWith("+++") ? "var(--ok, var(--accent))"
                  : ln.startsWith("-") && !ln.startsWith("---") ? "var(--danger, var(--text-muted))"
                  : ln.startsWith("@@") || ln.startsWith("diff ") || ln.startsWith("index ") ? "var(--text-dim)"
                  : "var(--text-muted)",
                background: ln.startsWith("+") && !ln.startsWith("+++") ? "color-mix(in srgb, var(--ok, var(--accent)) 10%, transparent)"
                  : ln.startsWith("-") && !ln.startsWith("---") ? "color-mix(in srgb, var(--danger, var(--text-muted)) 10%, transparent)"
                  : undefined,
              }}>{ln || " "}</div>
            ))}
          </pre>
          {diff.truncated ? (
            <div style={{ padding: "4px 12px 8px", fontSize: 10, color: "var(--text-dim)", flexShrink: 0 }}>{t("commitDiffTruncated")}</div>
          ) : null}
        </div>
      ) : (
        <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" as const }}>
          <div style={{ padding: "7px 12px 3px", fontSize: 10, fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase" as const, color: "var(--text-dim)", display: "flex", alignItems: "baseline", gap: 8 }}>
            <span style={{ flexShrink: 0 }}>{info ? t("commitFiles", info.files?.length ?? 0) : "…"}</span>
            {info ? (
              <span style={{ fontWeight: 400, textTransform: "none" as const, letterSpacing: 0, fontFamily: "var(--font-mono)" }}>
                +{info.additions ?? 0} / −{info.deletions ?? 0}
              </span>
            ) : null}
          </div>
          {(info?.files ?? []).map((f: any) => (
            <div key={f.path} className="gitops-row" role="button" tabIndex={0}
              aria-label={f.oldPath ? `${f.path} ← ${f.oldPath}` : f.path}
              onClick={() => void showCommitDiff(f.path, f.oldPath)} title={t("commitFileDiffTitle")}
              onKeyDown={(e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                void showCommitDiff(f.path, f.oldPath);
              }}
              style={{ display: "flex", alignItems: "center", gap: 7, padding: "3.5px 12px", fontSize: 11, cursor: "pointer" }}>
              <span style={{ width: 12, flexShrink: 0, fontFamily: "var(--font-mono)", color: f.status === "A" ? "var(--ok, var(--accent))" : f.status === "D" ? "var(--danger, var(--text-muted))" : "var(--text-dim)" }}>{f.status}</span>
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, fontFamily: "var(--font-mono)", color: "var(--text)" }} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
                {f.oldPath ? `${f.path} ← ${f.oldPath}` : f.path}
              </span>
              <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-dim)" }}>
                {f.additions ? `+${f.additions}` : ""}{f.deletions ? ` −${f.deletions}` : ""}
              </span>
            </div>
          ))}
          {info && (info.files?.length ?? 0) === 0 ? (
            <div style={{ padding: "4px 12px", fontSize: 11, color: "var(--text-dim)" }}>—</div>
          ) : null}
        </div>
      )}
      {/* Card-local error/toast (fixes the pre-extraction invisible-error paint order issue) */}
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
