/**
 * git-toolbar · aiti-folder's git surface (git-ops shared engine, docs/aiti-git-ops-shared-plan.md §4).
 *
 * - useFolderGit(root): engine availability probe + refs (branch / ahead-behind / dirty files) +
 *   subscription to the `aiti-git-ops:changed:*` topic (aiti-event-bus subscribe-topics service,
 *   frames carry a repo filter) → the folder tree's badge and this toolbar refresh as soon as the
 *   engine finishes a write (no polling).
 * - GitBar: one line above the changes section — ⎇ branch (shared BranchPanel) · ↑ahead ↓behind
 *   (SyncBar confirm flow) · ✎ manual commit (pick files → stage → commit). The whole bar hides
 *   when the engine is absent or the folder is not a git repo (soft dependency, degrades).
 * - Every git call goes straight to the engine REST `/api/extensions/aiti-git-ops/git/*`
 *   (the endpoint is the engine, so folder adds no server route).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiUrl, extSvc, extEnsureMaterialized, extOnSvcChange, openFile, getLocale, createPortal, showToast } from "./host-shim";
import { ct, currentLocale } from "./comp-i18n";
import { uiConfirm, uiPrompt } from "@aiti-ai/ext-shared/ui-dialogs";
import { createGitOpsApi } from "@aiti-ai/ext-shared/git-ops-client/api";
// ⚠ Create the api instance inside the hook only (never at module level: under the
// folder-browser → git-toolbar cycle a module-level const hits the TDZ "Cannot access before
// initialization", measured 2026-11-24).
import { BranchPanel, BranchChipBadge } from "@aiti-ai/ext-shared/git-ops-client/branch-panel";
import { useWorktree } from "@aiti-ai/ext-shared/git-ops-client/use-worktree";
import { startAiSession } from "@aiti-ai/ext-shared/git-ops-client/start-ai-session";
import { pathIsWithin } from "@aiti-ai/ext-shared/paths-browser";
import { GitMenu } from "@aiti-ai/ext-shared/git-ops-client/git-menu";
import { GraphView } from "@aiti-ai/ext-shared/git-ops-client/graph-view";
import { RemoteDialog } from "@aiti-ai/ext-shared/git-ops-client/remote-dialog";
import { CommitPlanDialog } from "./git-plan";
import { RepoSwitcher, useRepoSwitch, type CommitDirtyFile } from "./commit-repo-switcher";
import { repoKey } from "./commit-repo-list";
import { SyncDialog, type SyncPlan } from "./git-sync-dialog";
import { setupCommitActions, useCommitActions, type CommitActionCtx } from "./commit-actions";
import { prependHeader } from "./wi-pick-core";
import { buildGitOpsFailureText, escalateLang, handoffToComposer } from "./ai-escalate";
import { isConflictXy } from "./nested-git";
import { conflictItemsFromRefs } from "./conflict-ai";
import { ConflictAiDialog } from "./conflict-ai-dialog";

export type RepoOperation = "merge" | "rebase" | "cherry-pick" | "revert" | "am";

export interface FolderGitRefs {
  current: string | null;
  detached: boolean;
  aheadBehind: [number, number] | null;
  dirtyCount: number;
  dirtyFiles: { xy: string; path: string }[];
  /** In-progress multi-step operation (merge / rebase / cherry-pick / revert / am), null when idle. */
  operation: RepoOperation | null;
  /** Unmerged conflict paths (never capped). */
  conflicts: string[];
  /** Repository toplevel path (engine refs.repo) — AI handoff cwd + prompt path base. */
  repo: string | null;
}

export interface FolderGit {
  /** Engine presence: null = probing; true = aiti-git-ops answered; false = absent/disabled. */
  engine: boolean | null;
  /** Repo state: null = probing; false = not a git repo; true = available (the bar shows). */
  avail: boolean | null;
  refs: FolderGitRefs | null;
  /** Local refresh counter after an engine write / topic frame (appended to the /api/git/status
   *  effect deps) */
  statusBump: number;
  refresh: () => void;
  /** Per-file row action (git-ops M4: the two-column row buttons); returns the HTTP status */
  op: (kind: "stage" | "unstage" | "discard", path: string) => Promise<number>;
  /** Batch (bucket header "stage all / unstage all"): one engine call, then re-probe + statusBump */
  opPaths: (kind: "stage" | "unstage" | "discard", paths: string[]) => Promise<number>;
  /** Untracked row "add to .gitignore" (engine ignore-add); declared for callers (folder nested-git) */
  ignoreAdd: (rel: string) => Promise<unknown>;
  /** Take one side of a conflicted file wholesale (git checkout --ours/--theirs + git add). */
  resolveConflict: (path: string, side: "ours" | "theirs") => Promise<{ status: number; data: any }>;
  /** Continue the in-progress merge/rebase/cherry-pick/revert/am after all conflicts are resolved. */
  continueOp: () => Promise<{ status: number; data: any }>;
  /** Abort the in-progress operation, restoring the pre-operation worktree. */
  abortOp: () => Promise<{ status: number; data: any }>;
}

export function useFolderGit(root: string): FolderGit {
  const [engine, setEngine] = useState<boolean | null>(null);
  const [avail, setAvail] = useState<boolean | null>(null);
  const [refs, setRefs] = useState<FolderGitRefs | null>(null);
  const [statusBump, setStatusBump] = useState(0);
  // ⚠ memo: an unstable api re-runs the probe effect on every render → request storm (measured
  // in session-manager M2)
  const api = useMemo(() => createGitOpsApi({ apiUrl }), []);

  const probe = useCallback(async (cwd: string) => {
    const r = await api.refs(cwd);
    if (r.status === 200 && r.data?.ok !== false) {
      setEngine(true);
      setAvail(true);
      setRefs({
        current: r.data.current ?? null,
        detached: !!r.data.detached,
        aheadBehind: r.data.aheadBehind ?? null,
        dirtyCount: r.data.dirtyCount ?? 0,
        dirtyFiles: r.data.dirtyFiles ?? [],
        operation: r.data.operation ?? null,
        conflicts: Array.isArray(r.data.conflicts) ? r.data.conflicts : [],
        repo: typeof r.data.repo === "string" ? r.data.repo : null,
      });
    } else if (r.status === 404) {
      // Engine absent/disabled: hide the whole git surface.
      setEngine(false);
      setAvail(false);
      setRefs(null);
    } else if (r.status === 400) {
      // Engine present, cwd is not a git repo → offer Init instead of hiding.
      setEngine(true);
      setAvail(false);
      setRefs(null);
    } else {
      setEngine(null);
      setAvail(false);
      setRefs(null);
    }
  }, [api]);

  useEffect(() => {
    if (!root) { setEngine(null); setAvail(null); setRefs(null); return; }
    let cancelled = false;
    setEngine(null);
    setAvail(null);
    void probe(root).catch(() => { if (!cancelled) { setEngine(null); setAvail(false); setRefs(null); } });
    return () => { cancelled = true; };
  }, [root, probe]);

  // External git activity (a terminal, another agent/session, a push from elsewhere, or the
  // conflict AI handoff) writes the repo directly and never emits the engine topic above, so
  // without this the branch chip AND the changes list would stay stale forever. Re-probe refs
  // and bump the status scan when the page is focused again or becomes visible (user-driven,
  // zero polling; the folder's /api/git/status fetch depends on statusBump).
  useEffect(() => {
    if (!root) return;
    const onFocus = () => { void probe(root); setStatusBump((v) => v + 1); };
    const onVisible = () => { if (document.visibilityState === "visible") { void probe(root); setStatusBump((v) => v + 1); } };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [root, probe]);

  // Topic subscription (frames look like { type: "aiti-git-ops:changed:<hash>", kind, summary,
  // repo }): refresh only when repo covers this folder. The service is absent when the event bus
  // is off → no subscription; the bar then refreshes on mount and after each action.
  useEffect(() => {
    const svc = extSvc<((h: (f: any) => void, types: string[]) => { off: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
    if (!svc) return;
    return svc((f: any) => {
      if (!f || typeof f.repo !== "string") return;
      if (root && pathIsWithin(f.repo, root)) {
        void probe(root);
        setStatusBump((v) => v + 1);
      }
    }, ["aiti-git-ops:changed:*"]).off;
  }, [root, probe]);

  const refresh = useCallback(() => {
    if (root) void probe(root);
    setStatusBump((v) => v + 1);
  }, [root, probe]);

  const op = useCallback(async (kind: "stage" | "unstage" | "discard", path: string): Promise<number> => {
    const r = kind === "stage" ? await api.stage(root, [path])
      : kind === "unstage" ? await api.unstage(root, [path])
        : await api.discard(root, [path]);
    void probe(root);
    setStatusBump((v) => v + 1);
    return r.status;
  }, [api, root, probe]);

  const ignoreAdd = useCallback((rel: string) => api.ignoreAdd(root, [rel]), [api, root]);
  const opPaths = useCallback(async (kind: "stage" | "unstage" | "discard", paths: string[]): Promise<number> => {
    const r = kind === "stage" ? await api.stage(root, paths)
      : kind === "unstage" ? await api.unstage(root, paths)
        : await api.discard(root, paths);
    void probe(root);
    setStatusBump((v) => v + 1);
    return r.status;
  }, [api, root, probe]);
  const resolveConflict = useCallback(async (path: string, side: "ours" | "theirs") => {
    const r = await api.resolveConflict(root, path, side);
    void probe(root);
    setStatusBump((v) => v + 1);
    return r;
  }, [api, root, probe]);
  const continueOp = useCallback(async () => {
    const r = await api.opContinue(root);
    void probe(root);
    setStatusBump((v) => v + 1);
    return r;
  }, [api, root, probe]);
  const abortOp = useCallback(async () => {
    const r = await api.opAbort(root);
    void probe(root);
    setStatusBump((v) => v + 1);
    return r;
  }, [api, root, probe]);
  return { engine, avail, refs, statusBump, refresh, op, opPaths, ignoreAdd, resolveConflict, continueOp, abortOp };
}

const OP_LABEL_KEY: Record<RepoOperation, string> = {
  merge: "git.op.merge",
  rebase: "git.op.rebase",
  "cherry-pick": "git.op.cherryPick",
  revert: "git.op.revert",
  am: "git.op.am",
};

/** Banner for an in-progress merge/rebase/cherry-pick/revert: remaining conflicts, Continue, Abort. */
export function OperationBanner(p: { git: FolderGit }) {
  const { git } = p;
  const op = git.refs?.operation ?? null;
  const conflicts = git.refs?.conflicts ?? [];
  const [busy, setBusy] = useState<"continue" | "abort" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  if (!op) return null;
  const label = ct(OP_LABEL_KEY[op]);
  const runContinue = async () => {
    if (busy) return;
    setBusy("continue");
    setErr(null);
    try {
      const r = await git.continueOp();
      if (r.status !== 200 || r.data?.ok === false) setErr(String(r.data?.error || ("HTTP " + r.status)));
    } finally {
      setBusy(null);
    }
  };
  const runAbort = async () => {
    if (busy) return;
    const ok = await uiConfirm({
      title: ct("git.opAbort", { op: label }),
      message: ct("git.opAbortConfirm", { op: label }),
      confirmText: ct("git.opAbort", { op: label }),
      cancelText: ct("files.cancel"),
      danger: true,
    });
    if (!ok) return;
    setBusy("abort");
    setErr(null);
    try {
      const r = await git.abortOp();
      if (r.status !== 200 || r.data?.ok === false) setErr(String(r.data?.error || ("HTTP " + r.status)));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
    <div role="status" data-folder-git-op={op}
      style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", padding: "3px 10px", borderBottom: "1px solid var(--border)", fontSize: 10.5,
        background: conflicts.length > 0 ? "color-mix(in srgb, var(--git-conflict, #ad0707) 8%, transparent)" : "color-mix(in srgb, var(--warn, #b45309) 8%, transparent)" }}>
      <span style={{ fontWeight: 700, color: conflicts.length > 0 ? "var(--git-conflict, #ad0707)" : "var(--warn, #b45309)" }}>
        ⚠ {conflicts.length > 0 ? ct("git.opBannerConflicts", { op: label, count: conflicts.length }) : ct("git.opBannerReady", { op: label })}
      </span>
      <span style={{ flex: 1 }} />
      {err ? <span title={err} style={{ color: "var(--danger, #f87171)", maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{err}</span> : null}
      <button type="button" disabled={busy !== null} onClick={() => setAiOpen(true)} data-op-action="ai"
        style={{ height: 20, padding: "0 8px", borderRadius: 5, fontSize: 10.5, fontWeight: 700, cursor: busy ? "not-allowed" : "pointer",
          border: "1px solid color-mix(in srgb, var(--git-conflict, #ad0707) 45%, transparent)", background: "transparent", color: "var(--git-conflict, #ad0707)", opacity: busy ? 0.45 : 1 }}>
        {ct("git.aiLaunch")}
      </button>
      <button type="button" disabled={busy !== null || conflicts.length > 0} title={conflicts.length > 0 ? ct("git.opContinueBlocked") : undefined}
        onClick={() => void runContinue()} data-op-action="continue"
        style={{ height: 20, padding: "0 8px", borderRadius: 5, fontSize: 10.5, fontWeight: 700, cursor: busy || conflicts.length > 0 ? "not-allowed" : "pointer",
          border: "1px solid var(--accent)", background: "var(--accent)", color: "var(--bg, #fff)", opacity: busy || conflicts.length > 0 ? 0.45 : 1 }}>
        {busy === "continue" ? "…" : ct("git.opContinue", { op: label })}
      </button>
      <button type="button" disabled={busy !== null} onClick={() => void runAbort()} data-op-action="abort"
        style={{ height: 20, padding: "0 8px", borderRadius: 5, fontSize: 10.5, fontWeight: 600, cursor: busy ? "not-allowed" : "pointer",
          border: "1px solid color-mix(in srgb, var(--danger, #f87171) 45%, transparent)", background: "transparent", color: "var(--danger, #f87171)", opacity: busy ? 0.45 : 1 }}>
        {busy === "abort" ? "…" : ct("git.opAbort", { op: label })}
      </button>
    </div>
    {aiOpen ? (
      <ConflictAiDialog repo={git.refs?.repo || ""} operation={git.refs?.operation ?? null} branch={git.refs?.current ?? null}
        conflicts={conflictItemsFromRefs(git.refs)} onClose={() => setAiOpen(false)} />
    ) : null}
    </>
  );
}

/* ── GitBar: the single-line toolbar above the changes section ── */

export function GitBar(p: {
  root: string;
  git: FolderGit;
  onChanged?: () => void;
  /** Changes-section toggle (the dock header's switch is unreachable in some layouts — GitBar
   *  offers a guaranteed entry point) */
  changesOpen?: boolean;
  onToggleChanges?: () => void;
  /** Workspace cwd (session cwd or folder root) — passed through to the commit dialog's repo switcher. */
  cwd?: string;
  /** Switch the explorer to another directory (a worktree picked in the branch panel's Worktrees tab
   *  or created from it). Absent → the panel's worktree rows still list, but selecting does nothing. */
  onCwdChange?: (cwd: string) => void;
}) {
  const { git, root } = p;
  const [panelOpen, setPanelOpen] = useState(false);
  /** Which tab the next panel opening lands on (the worktree button forces its tab; the chip keeps the persisted one). */
  const [panelTab, setPanelTab] = useState<string | undefined>(undefined);
  const [anchor, setAnchor] = useState<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  // Unified git menu + standalone graph view (menu-unify plan M1/M2)
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const [graphOpen, setGraphOpen] = useState(false);
  const [graphAnchor, setGraphAnchor] = useState<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  /** Sync confirm dialog: push / pull / diverged (pull-then-push) with the commit lists.
   *  remote/branch set = opened from the remote dialog (scope = that remote/branch). */
  const [syncTarget, setSyncTarget] = useState<{ remote?: string; branch?: string } | null>(null);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [initBusy, setInitBusy] = useState(false);
  const [initErr, setInitErr] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const api = useMemo(() => createGitOpsApi({ apiUrl }), []);
  const ab = git.refs?.aheadBehind ?? null;
  const conflictCount = git.refs?.conflicts?.length ?? (git.refs?.dirtyFiles ?? []).filter((f) => isConflictXy(f.xy)).length;
  // Worktree surface for the shared branch panel (Worktrees tab + wt mode): host /api/worktrees*,
  // lazily loaded the first time the panel opens.
  const worktree = useWorktree({ cwd: root, apiUrl, onCwdChange: p.onCwdChange });
  const ensureWorktree = worktree.ensure;
  useEffect(() => { if (panelOpen) ensureWorktree(); }, [panelOpen, root, ensureWorktree]);

  /** Git Init: the only entry point for a non-repository root (user decision: root GitBar only). */
  const doInit = useCallback(async () => {
    if (initBusy) return;
    const branch = await uiPrompt({
      title: ct("git.initTitle"),
      message: ct("git.initMessage", { path: root }),
      placeholder: ct("git.initBranchPlaceholder"),
      value: "",
    });
    if (branch === null) return;
    setInitBusy(true);
    setInitErr(null);
    try {
      const r = await api.init(root, branch.trim() ? { initialBranch: branch.trim() } : {});
      if (r.status !== 200 || r.data?.ok === false) {
        setInitErr(String(r.data?.error || "HTTP " + r.status));
        return;
      }
      showToast(ct("git.initDone", { branch: String(r.data?.branch || "") }), { tone: "success" });
      git.refresh();
      p.onChanged?.();
    } finally {
      setInitBusy(false);
    }
  }, [initBusy, api, root, git, p]);

  const askAiInit = useCallback(() => {
    if (!initErr) return;
    const text = buildGitOpsFailureText({ repo: root, action: "git init", error: initErr }, escalateLang(getLocale()));
    if (!handoffToComposer(text, extSvc)) showToast(ct("git.aiHandoffFail"), { tone: "error" });
  }, [initErr, root]);

  const askAiRemote = useCallback((info: { error: string; action?: string; remote?: string; branch?: string }): boolean => {
    const text = buildGitOpsFailureText({
      repo: root, action: info.action || "git remote", remote: info.remote, branch: info.branch, error: info.error,
    }, escalateLang(getLocale()));
    const ok = handoffToComposer(text, extSvc);
    if (!ok) showToast(ct("git.aiHandoffFail"), { tone: "error" });
    return ok;
  }, [root]);

  /** Sync from the confirm dialog: pull first (rebase + autostash when diverged — ff-only cannot
   *  merge), then push; a pull failure aborts before any push. Errors return to the dialog so
   *  they stay visible above it. */
  const runSyncPlan = useCallback(async (plan: SyncPlan): Promise<string | null> => {
    if (syncBusy) return null;
    setSyncBusy(true); setError(null);
    const target = syncTarget;
    const scope = target?.remote ? { remote: target.remote, branch: target.branch } : {};
    try {
      if (plan.pull) {
        const r = await api.pull(root, plan.pull, { autoStash: true, ...scope });
        if (r.status !== 200) {
          const raw = r.data?.error ?? "HTTP " + r.status;
          return plan.pull === "rebase" ? raw + " " + ct("git.syncConflictHint") : raw;
        }
      }
      if (plan.push) {
        // Remote-scoped push always pushes HEAD to the named remote branch (works detached too).
        const r = await api.push(root, target?.remote
          ? { remote: target.remote, branch: target.branch, fromHead: true }
          : {});
        if (r.status !== 200) return r.data?.error ?? "HTTP " + r.status;
      }
      showToast(plan.pull && plan.push ? "pull ✓ · push ✓" : plan.push ? "push ✓" : "pull ✓", { tone: "success" });
      git.refresh();
      p.onChanged?.();
      return null;
    } finally {
      setSyncBusy(false);
    }
  }, [syncBusy, api, root, git, p.onChanged, syncTarget]);

  /** Force push (history rewrite): fetch first (the backup must capture the real upstream tip and
   *  --force-with-lease compares against it) → backup/<date> at the upstream tip → push the backup
   *  → force push the branch itself. Any step failing aborts before the overwrite. */
  const runForcePush = useCallback(async (backupName: string): Promise<string | null> => {
    if (syncBusy) return null;
    setSyncBusy(true); setError(null);
    const remote = syncTarget?.remote || "origin";
    const branch = syncTarget?.branch;
    try {
      const f = await api.fetch(root, remote);
      if (f.status !== 200) return f.data?.error ?? "HTTP " + f.status;
      const r0 = await api.refs(root);
      const up = branch ? `${remote}/${branch}` : String(r0.data?.branchMeta?.[String(r0.data?.current || "")]?.up || "");
      if (!up) return ct("git.forcePushNoUpstream");
      const mk = await api.branchCreate(root, backupName, up, false);
      if (mk.status !== 200) return mk.data?.error ?? "HTTP " + mk.status;
      const bp = await api.push(root, { remote, branch: backupName });
      if (bp.status !== 200) return bp.data?.error ?? "HTTP " + bp.status;
      const fp = await api.push(root, branch ? { remote, branch, force: true, fromHead: true } : { remote, force: true });
      if (fp.status !== 200) return fp.data?.error ?? "HTTP " + fp.status;
      showToast(ct("git.forcePushDone", { backup: backupName }), { tone: "success" });
      git.refresh();
      p.onChanged?.();
      return null;
    } finally {
      setSyncBusy(false);
    }
  }, [syncBusy, api, root, git, p.onChanged, syncTarget]);

  if (git.engine !== true) return null;
  if (git.avail !== true) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 5, padding: "3px 10px", borderBottom: "1px solid var(--border)", fontSize: 11, minHeight: 28 }}>
        <span style={{ fontFamily: "var(--font-mono)", fontWeight: 700, color: "var(--text-dim)" }}>Git</span>
        <span style={{ color: "var(--text-dim)" }}>·</span>
        <span style={{ color: "var(--text-muted)" }}>{ct("git.notRepo")}</span>
        <span style={{ flex: 1 }} />
        {initErr ? (
          <span title={initErr} style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, color: "var(--text)", fontSize: 10, fontFamily: "var(--font-mono)" }}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>⚠ {initErr}</span>
            <button type="button" onClick={askAiInit} title={ct("git.aiHandoffTitle")}
              style={{ flexShrink: 0, height: 20, padding: "0 7px", borderRadius: 5, fontSize: 10.5, fontWeight: 600, cursor: "pointer",
                background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent)", border: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)" }}>@ AI</button>
          </span>
        ) : null}
        <button type="button" disabled={initBusy} onClick={() => void doInit()}
          style={{ height: 22, padding: "0 9px", borderRadius: 5, fontSize: 11, fontWeight: 600, cursor: initBusy ? "not-allowed" : "pointer",
            background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--accent)", opacity: initBusy ? 0.6 : 1 }}>
          {initBusy ? ct("git.initRunning") : ct("git.initAction")}
        </button>
      </div>
    );
  }
  if (!git.refs?.current) return null;

  return (
    <>
    <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "3px 10px 3px", borderBottom: "1px solid var(--border)", fontSize: 11 }}>
      {/* ⎇ branch chip (shared BranchPanel) */}
      <span
        data-folder-git-chip="1"
        title={ct("git.branchPanelTitle")}
        onClick={(e) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setAnchor({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
          setPanelTab(undefined);
          setPanelOpen((v) => !v);
        }}
        style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "1px 6px", borderRadius: 5, cursor: "pointer",
          fontFamily: "var(--font-mono)", fontSize: 10.5, color: panelOpen ? "var(--accent)" : "var(--text)",
          border: "1px solid " + (panelOpen ? "var(--accent)" : "var(--border)"), background: "var(--bg-hover)",
          maxWidth: 150, overflow: "hidden", whiteSpace: "nowrap" as const, flexShrink: 1, minWidth: 0 }}
      >
        <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" style={{ flexShrink: 0 }}>
          <circle cx="4" cy="3.5" r="1.8" /><circle cx="4" cy="12.5" r="1.8" /><circle cx="12" cy="3.5" r="1.8" />
          <path d="M4 5.3v5.4M12 5.3c0 3-3 3.6-6 4.1" />
        </svg>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{git.refs.current}</span>
      </span>
      {conflictCount > 0 ? (
        <button type="button" data-folder-git-conflicts="1" title={ct("git.conflictChipTitle")} onClick={() => p.onToggleChanges?.()}
          style={{ display: "inline-flex", alignItems: "center", gap: 3, padding: "1px 6px", borderRadius: 5, cursor: p.onToggleChanges ? "pointer" : "default", fontFamily: "var(--font-mono)", fontSize: 10.5, fontWeight: 700, flexShrink: 0,
            color: "var(--git-conflict, #ad0707)", border: "1px solid color-mix(in srgb, var(--git-conflict, #ad0707) 45%, transparent)", background: "color-mix(in srgb, var(--git-conflict, #ad0707) 10%, transparent)" }}>
          ⚠ {ct("git.conflictChip", { count: conflictCount })}
        </button>
      ) : null}
      {/* SyncBar: ↑ahead ↓behind */}
      {ab && ab[0] > 0 ? (
        <button type="button" disabled={syncBusy} title={ct("git.pushTitle")} onClick={() => setSyncTarget({})}
          style={syncBtnStyle()}>{ab[0]}<MiArrowUpSmall /></button>
      ) : null}
      {ab && ab[1] > 0 ? (
        <button type="button" disabled={syncBusy} title={ct("git.pullTitle")} onClick={() => setSyncTarget({})}
          style={syncBtnStyle()}><MiArrowDownSmall />{ab[1]}</button>
      ) : null}
      {ab && ab[0] === 0 && ab[1] === 0 ? <span style={{ color: "var(--text-dim)", fontSize: 10, fontFamily: "var(--font-mono)" }}>✓</span> : null}
      <span style={{ flex: 1 }} />
      {/* Worktree quick entry: opens the shared panel straight on its Worktrees tab */}
      <button type="button" title={ct("git.worktreePanelTitle")}
        onClick={(e) => {
          e.stopPropagation();
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setAnchor({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
          setPanelTab("worktree");
          setPanelOpen(true);
        }}
        style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", border: "1px solid var(--border)",
          background: panelOpen && panelTab === "worktree" ? "color-mix(in srgb, var(--accent) 12%, transparent)" : "none",
          color: panelOpen && panelTab === "worktree" ? "var(--accent)" : "var(--text-dim)",
          cursor: "pointer", fontSize: 9.5, fontWeight: 700, padding: "1px 5px", borderRadius: 4, fontFamily: "var(--font-mono)", flexShrink: 0 }}>
        wt
      </button>
      {/* ⋯ unified git menu (menu-unify plan M1): the horizontal strip (Group/☰/Commit) moved
          into one always-visible vertical menu — same surface as the nested bar's menu */}
      <button type="button" title={ct("git.moreActions")} aria-haspopup="menu" aria-expanded={menuOpen}
        onClick={(e) => {
          e.stopPropagation();
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setMenuAnchor({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
          setMenuOpen((v) => !v);
        }}
        style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", border: "none",
          background: menuOpen ? "var(--bg-selected)" : "none", color: menuOpen ? "var(--accent)" : "var(--text-dim)",
          cursor: "pointer", fontSize: 12, fontWeight: 700, padding: "2px 5px", borderRadius: 4 }}>
        ⋯
      </button>
      {error ? (
        <span title={error} onClick={() => setError(null)}
          style={{ fontSize: 10, color: "var(--text)", cursor: "pointer", maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, fontFamily: "var(--font-mono)" }}>
          ⚠ {error}
        </span>
      ) : null}

      {/* Unified git menu (menu-unify plan M1) — popover anchored to the ⋯ rect */}
      <GitMenu
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        anchor={menuAnchor}
        engine={git.avail === true}
        changesOpen={p.changesOpen}
        locale={currentLocale()}
        onGraph={() => {
          const el = document.querySelector('[data-git-menu="1"]');
          const r = (el ? el.getBoundingClientRect() : null) ?? menuAnchor;
          if (r) setGraphAnchor({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
          setGraphOpen(true);
        }}
        onBranchPanel={() => {
          const el = document.querySelector('[data-git-menu="1"]');
          const r = (el ? el.getBoundingClientRect() : null) ?? menuAnchor;
          if (r) setAnchor({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
          setPanelTab(undefined);
          setPanelOpen(true);
        }}
        onPlan={() => { git.refresh(); setPlanOpen(true); }}
        onChanges={() => p.onToggleChanges?.()}
        onCommit={() => { git.refresh(); setCommitOpen(true); }}
        onRemotes={() => setRemoteOpen(true)}
        onRefresh={() => git.refresh()}
      />
      {/* Standalone graph view (menu-unify plan M2) — opened from the menu's Graph item */}
      <GraphView
        apiUrl={apiUrl}
        cwd={root}
        locale={currentLocale()}
        open={graphOpen}
        onClose={() => setGraphOpen(false)}
        anchor={graphAnchor}
        floatKey="folder-branch-graph"
        onChanged={() => { git.refresh(); p.onChanged?.(); }}
        extSvc={extSvc}
        ensureMaterialized={extEnsureMaterialized}
        onExtServiceChange={extOnSvcChange}
        openFile={(fp) => openFile(fp, fp.split("/").pop())}
      />

      {/* Shared BranchPanel (worktree surface injected: Worktrees tab + wt mode via /api/worktrees*) */}
      <BranchPanel
        apiUrl={apiUrl}
        cwd={root}
        floatKey="folder-branch-panel"
        locale={getLocale()}
        createPortal={createPortal}
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        anchor={anchor}
        initialTab={panelTab}
        extSvc={extSvc}
        ensureMaterialized={extEnsureMaterialized}
        onExtServiceChange={extOnSvcChange}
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
        onChanged={() => { git.refresh(); p.onChanged?.(); }}
      />

      {/* Manual commit dialog (pick files → stage → commit; the folder plan §5.4 manual path) */}
      {commitOpen ? (
        <CommitDialog root={root} dirtyFiles={git.refs.dirtyFiles} branch={git.refs.current} cwd={p.cwd}
          onClose={() => setCommitOpen(false)}
          onDone={() => { setCommitOpen(false); git.refresh(); p.onChanged?.(); }}
        />
      ) : null}
      {planOpen ? (
        <CommitPlanDialog root={root} git={git} cwd={p.cwd} onClose={() => setPlanOpen(false)} />
      ) : null}
      {syncTarget ? (
        <SyncDialog root={root} remote={syncTarget.remote} branch={syncTarget.branch}
          onRun={runSyncPlan} onForce={runForcePush}
          // The dialog re-probes refs on open: adopt its fresh counts on close (the chip may have
          // been stale, e.g. after external git activity the engine topic never reported).
          onClose={() => { setSyncTarget(null); git.refresh(); }} />
      ) : null}
      {/* Remote management: CRUD + fetch here; Pull/Push hand off to SyncDialog above. */}
      <RemoteDialog apiUrl={apiUrl} cwd={root} open={remoteOpen} locale={getLocale()}
        onClose={() => setRemoteOpen(false)}
        onChanged={() => { git.refresh(); p.onChanged?.(); }}
        onSync={(target) => { setRemoteOpen(false); setSyncTarget(target); }}
        onAskAi={askAiRemote} />
    </div>
    <OperationBanner git={git} />
    </>
  );
}

const syncBtnStyle = () => ({
  display: "inline-flex", alignItems: "center", gap: 2, border: "none", background: "none",
  color: "var(--text-dim)", cursor: "pointer", fontSize: 10.5, padding: "2px 4px", borderRadius: 4,
  fontFamily: "var(--font-mono)",
} as const);

function MiArrowUpSmall() {
  return <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="17 11 12 6 7 11" /><line x1="12" y1="6" x2="12" y2="20" /></svg>;
}
function MiArrowDownSmall() {
  return <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="7 13 12 18 17 13" /><line x1="12" y1="18" x2="12" y2="4" /></svg>;
}

/* ── manual commit dialog ── */

interface CommitDraft { message: string; auto: string | null }

/**
 * CommitDialog · manual commit (pick files → stage → commit). The shell owns the repository
 * switcher in the header (useRepoSwitch): the repo being committed on is the opener's root by
 * default, or any repo picked from the chip (sub / sibling repos, working directories, a browsed
 * folder). The body is keyed by that repo, so a switch starts clean (staged pre-check, rule state,
 * AI probe); only the message draft follows the user back (drafts ref, keyed by repo path).
 */
export function CommitDialog(p: {
  root: string;
  dirtyFiles: CommitDirtyFile[];
  onClose: () => void;
  onDone: () => void;
  initialMessage?: string;
  /** Branch of the opener's repo (chip label; a switched repo reads its own from refs). */
  branch?: string | null;
  /** Workspace cwd whose direct-child repos join the switcher (falls back to the session cwd). */
  cwd?: string;
}) {
  const sw = useRepoSwitch({ root: p.root, files: p.dirtyFiles, branch: p.branch });
  const drafts = useRef(new Map<string, CommitDraft>());

  return (
    <div onClick={(e) => { if (e.target === e.currentTarget && !sw.switching) p.onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 900, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}>
      {/* data-ext-float: aiti-float owns drag / resize / persistence; full = small screens
          (≤640px) fill the viewport, large screens keep the floating window — contract
          docs/aiti-web-ext-float-dialogs.md.
          No autoh here: the dialog's initial content (file list + message box + buttons) has a
          stable height, so a fixed initial height with vertical resizing is what users expect —
          autoh removes the bottom resize handle and never persists the height.
          Key suffix v2: an instance persisted under the old (autoh) key would carry its small
          height over the new default, so the bump lets the initial height apply once. */}
      <div data-ext-float="1" data-ext-float-full="1"
        role="dialog" aria-modal="true" aria-label={ct("git.commitTitle")} data-modal-dialog="1" data-ext-float-keepmask="1" tabIndex={-1}
        data-ext-float-key="aiti-folder.commit.v2" data-ext-float-w={380} data-ext-float-h={560} data-ext-float-min-h={360}
        onClick={(e) => e.stopPropagation()}
        style={{ width: 380, height: 560, maxWidth: "92vw", maxHeight: "80vh", display: "flex", flexDirection: "column", borderRadius: 10, background: "var(--bg)", border: "1px solid var(--border)", boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12 }}>
        {/* Header = the float drag handle (first child) and the helper's ✕ anchor — it stays first. */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)", fontWeight: 600 }}>
          <span style={{ flexShrink: 0 }}>{ct("git.commitTitle")}</span>
          <RepoSwitcher current={sw.root} branch={sw.branch} origin={p.root} cwd={p.cwd} busy={sw.switching} error={sw.error}
            onPick={sw.switchTo} onClearError={sw.clearError} onPickerOpenChange={sw.setPickerOpen} />
          <span style={{ flex: 1 }} />
          <button type="button" onClick={p.onClose} aria-label={ct("i18n.close")} title={ct("i18n.close")}
            style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 12, padding: "2px 4px" }}>✕</button>
        </div>
        {sw.error && !sw.pickerOpen ? (
          <div title={sw.error} style={{ margin: "6px 12px 0", fontSize: 10.5, color: "var(--text)", background: "color-mix(in srgb, var(--text) 6%, transparent)", borderRadius: 5, padding: "4px 8px", overflowWrap: "anywhere" as const }}>⚠ {sw.error}</div>
        ) : null}
        <CommitDialogBody key={repoKey(sw.root)} root={sw.root} dirtyFiles={sw.files}
          initialMessage={sw.isOrigin ? p.initialMessage : undefined}
          initialDraft={drafts.current.get(repoKey(sw.root))}
          onDraftChange={(message, auto) => { drafts.current.set(repoKey(sw.root), { message, auto }); }}
          onClose={p.onClose} onDone={p.onDone} />
      </div>
    </div>
  );
}

function CommitDialogBody(p: {
  root: string;
  dirtyFiles: CommitDirtyFile[];
  onClose: () => void;
  onDone: () => void;
  /** Opener-provided prefill — only applied on the opener's repo. */
  initialMessage?: string;
  /** The user's draft from an earlier stay on this repo (restored as typed, auto header included). */
  initialDraft?: CommitDraft;
  onDraftChange?: (message: string, auto: string | null) => void;
}) {
  const api = useMemo(() => createGitOpsApi({ apiUrl }), []);
  // Unmerged entries (UU/AA/DD/...) are not staged: checking one stages it as resolved
  // (`git add`), so keep them out of the initial selection and lower the bulk actions.
  const staged0 = useMemo(() => new Set(p.dirtyFiles.filter((f) => !isConflictXy(f.xy) && f.xy[0] !== " " && f.xy[0] !== "?").map((f) => f.path)), [p.dirtyFiles]);
  const conflictCount = p.dirtyFiles.filter((f) => isConflictXy(f.xy)).length;
  const [checked, setChecked] = useState<Set<string>>(staged0);
  const [message, setMessage] = useState(p.initialDraft?.message ?? p.initialMessage ?? "");
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Commit-rule (aiti-codehub) state: session binding drives prefill + final check.
  const [ruleBlocked, setRuleBlocked] = useState<string | null>(null); // require-level reason
  const [ruleNote, setRuleNote] = useState<string | null>(null); // warn-level reason
  const sessionId = useMemo(() => {
    try {
      const snap = extSvc<{ get?(): { sessionId?: string | null } }>("pi-web.session")?.get?.();
      return snap?.sessionId ? String(snap.sessionId) : "";
    } catch { return ""; }
  }, []);
  // Prefill from the session's bound work items once, when the message is still empty.
  // autoMsg remembers the exact auto-written value: while the message still equals it,
  // syncAutoMessage may re-pull the header (binding changed after the dialog opened).
  const autoMsg = useRef<string | null>(p.initialDraft?.auto ?? null);
  // Live message value for async callbacks (the sync fetch may outlive the render).
  const messageRef = useRef(message);
  messageRef.current = message;
  // Draft travel (repo switcher): remember what the user has on this repo, so switching away
  // and back restores it exactly — a restored auto header keeps following the work-item binding.
  const onDraftRef = useRef(p.onDraftChange);
  onDraftRef.current = p.onDraftChange;
  useEffect(() => { onDraftRef.current?.(message, autoMsg.current); }, [message]);
  useEffect(() => {
    if (message.trim()) return;
    let cancelled = false;
    void fetch(apiUrl("/api/extensions/aiti-codehub/commit-prepare"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: p.root, sessionId, message: "" }),
    }).then((r) => r.json()).then((d) => {
      if (cancelled) return;
      const res = d?.result;
      if (res?.changed && res?.message) setMessage((m: string) => {
        if (m.trim()) return m;
        autoMsg.current = String(res.message);
        return String(res.message);
      });
    }).catch(() => { /* codehub absent: keep the dialog as-is */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /** Re-pull the prefilled header when the binding changed after the dialog opened
   *  (work-item panel / another tab). Only while the message is exactly the auto value —
   *  a user edit is never overwritten. Returns the message to use right now. */
  const syncAutoMessage = useCallback(async (): Promise<string> => {
    const auto = autoMsg.current;
    const current = messageRef.current;
    if (auto === null || current !== auto) return current;
    const d = await fetch(apiUrl("/api/extensions/aiti-codehub/commit-prepare"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: p.root, sessionId, message: "" }),
    }).then((r) => r.json()).catch(() => null);
    // The user may have typed while the request was in flight: re-check the live value.
    if (messageRef.current !== auto) return messageRef.current;
    const res = d?.result;
    const next = res?.changed && res?.message ? String(res.message) : "";
    if (next === auto) return messageRef.current;
    autoMsg.current = next || null;
    setMessage(next);
    return next;
  }, [p.root, sessionId]);
  // Cross-extension action slot (docs: commit-actions.ts) — other extensions
  // register buttons into the message action row (first consumer: aiti-codehub
  // "Work item"); the built-in AI Generate stays the last button.
  const extActions = useCommitActions();
  const actionCtx = useMemo<CommitActionCtx>(() => ({
    root: p.root,
    scope: "single",
    getMessage: () => message,
    setMessage: (updater) => setMessage((m: string) => updater(m)),
    getFiles: () => [...checked],
    applyHeader: (header: string, sep: "\n\n" | " " = "\n\n") => setMessage((m: string) => prependHeader(header, m, sep)),
  }), [message, checked, p.root]);
  // AI commit message (docs/aiti-folder-commit-ai-message-plan.md): availability probe +
  // generation state
  const [aiAvail, setAiAvail] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  // Single delayed flag (no polling): once a generation passes ~25s the button says so,
  // so a slow run reads as "still working" instead of a stuck button.
  const [aiSlow, setAiSlow] = useState(false);
  // The server answered "past the deadline, still running": keep the busy state and pull the
  // same session instead of dropping the work.
  const [aiPending, setAiPending] = useState(false);

  useEffect(() => {
    if (!aiBusy) { setAiSlow(false); return; }
    const t = setTimeout(() => setAiSlow(true), 25_000);
    return () => clearTimeout(t);
  }, [aiBusy]);

  useEffect(() => {
    let cancelled = false;
    fetch(apiUrl("/api/extensions/aiti-folder/git-commit-ai-avail"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setAiAvail(!!d?.avail); })
      .catch(() => { if (!cancelled) setAiAvail(false); });
    return () => { cancelled = true; };
  }, []);

  // Run a message through the commit policy again (same endpoint as the prefill): the AI
  // reply replaces the box content, and the bound work-item header must survive the replace.
  const prepareMessage = useCallback(async (text: string): Promise<string> => {
    try {
      const d = await fetch(apiUrl("/api/extensions/aiti-codehub/commit-prepare"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: p.root, sessionId, message: text }),
      }).then((r) => r.json());
      const res = d?.result;
      return res?.changed && res?.message ? String(res.message) : text;
    } catch { return text; }
  }, [p.root, sessionId]);

  const genMessage = useCallback(async () => {
    if (aiBusy || checked.size === 0) return;
    if (message.trim() && !(await uiConfirm({ title: ct("git.commitTitle"), message: ct("git.aiMessageOverwrite"), confirmText: ct("git.commitBtn"), cancelText: ct("files.cancel") }))) return;
    setAiBusy(true); setAiPending(false); setError(null);
    try {
      // basePath is derived from apiUrl (the host-shim may prefix /dev etc.); origin is this
      // page's own (same as CommitPlanDialog.aiRefine)
      const p1 = apiUrl("/api/agent/new");
      const basePath = p1.slice(0, Math.max(0, p1.indexOf("/api/")));
      const r = await fetch(apiUrl("/api/extensions/aiti-folder/git-commit-ai-message"), {
        method: "POST", headers: { "content-type": "application/json" },
        // locale: the prompt template follows the caller's UI language (zh → Chinese
        // instructions). The generated message still follows the project's own language rule.
        body: JSON.stringify({ cwd: p.root, origin: location.origin, basePath, files: [...checked], amend, locale: currentLocale() }),
      }).then((x) => x.json()).catch(() => null);
      if (r?.ok) { setMessage(await prepareMessage(String(r.message || ""))); return; }
      const pendingId = r?.pending && r?.sessionId ? String(r.sessionId) : "";
      if (pendingId) {
        // The session keeps generating server-side: keep pulling it. Each pull is one long
        // request parked on the settle event — no timers, no polling.
        setAiPending(true);
        for (let attempt = 0; attempt < 3; attempt++) {
          const pr = await fetch(apiUrl("/api/extensions/aiti-folder/git-commit-ai-pull"), {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId: pendingId, waitMs: 180_000 }),
          }).then((x) => x.json()).catch(() => null);
          if (pr?.ok && pr.message) { setMessage(await prepareMessage(String(pr.message))); return; }
          if (!pr?.ok) break;
          if (!pr.pending) { setError(pr.error || ct("git.aiMessageEmpty")); return; } // settled without a usable answer
        }
        setError(ct("git.aiMessageStillPending"));
        return;
      }
      setError(r?.error || ct("i18n.networkError"));
    } finally {
      setAiBusy(false);
      setAiPending(false);
    }
  }, [aiBusy, checked, message, amend, p.root, prepareMessage]);

  const submit = useCallback(async () => {
    if (busy || (!message.trim() && !amend)) return;
    setBusy(true); setError(null);
    try {
      // The auto header follows the binding: re-pull it before validating/committing
      // (no-op when the user edited the message or the binding did not change).
      const finalMessage = await syncAutoMessage();
      if (!finalMessage.trim() && !amend) return;
      // Final rule check (read-only, rev 5.5): require blocks with an inline reason;
      // warn only annotates. codehub absent → the check is skipped entirely.
      let ruleError: string | null = null;
      let ruleWarn: string | null = null;
      try {
        const v = await fetch(apiUrl("/api/extensions/aiti-codehub/commit-validate"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd: p.root, sessionId, message: finalMessage }),
        }).then((x) => x.json());
        const res = v?.result;
        if (res?.blocked) ruleError = String(res.reason || ct("git.ruleBlocked"));
        else if (res?.reason) ruleWarn = String(res.reason);
      } catch { /* codehub absent */ }
      if (ruleError) { setRuleBlocked(ruleError); setRuleNote(null); return; }
      setRuleBlocked(null);
      setRuleNote(ruleWarn);
      // Checked but not yet staged → add; unchecked but already staged → restore --staged
      const toStage = [...checked].filter((f) => !staged0.has(f));
      const toUnstage = [...staged0].filter((f) => !checked.has(f));
      if (toStage.length > 0) {
        const r = await api.stage(p.root, toStage);
        if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
      }
      if (toUnstage.length > 0) {
        const r = await api.unstage(p.root, toUnstage);
        if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
      }
      const r = await api.commit(p.root, finalMessage.trim() || undefined, amend);
      if (r.status !== 200) { setError(r.data?.error ?? "HTTP " + r.status); return; }
      p.onDone();
    } finally {
      setBusy(false);
    }
  }, [busy, message, amend, checked, staged0, api, p.root, p.onDone, sessionId, syncAutoMessage]);

  return (
    <>
        <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: "6px 12px" }}>
          <div style={{ display: "flex", gap: 6, margin: "4px 0" }}>
            <button type="button" onClick={() => setChecked(new Set(p.dirtyFiles.filter((f) => !isConflictXy(f.xy)).map((f) => f.path)))} style={miniGhost()}>{ct("git.stageAll")}</button>
            <button type="button" onClick={() => setChecked(new Set(staged0))} style={miniGhost()}>{ct("git.stageNone")}</button>
            <span style={{ flex: 1 }} />
            <span style={{ fontSize: 10.5, color: "var(--text-dim)", alignSelf: "center", fontFamily: "var(--font-mono)" }}>
              {ct("git.stagedCount", { count: checked.size })}
            </span>
          </div>
          {conflictCount > 0 ? (
            <div role="note" style={{ fontSize: 10.5, color: "var(--git-conflict, #ad0707)", margin: "0 0 4px" }}>
              {ct("git.commitConflictHint", { count: conflictCount })}
            </div>
          ) : null}
          {p.dirtyFiles.map((f) => {
            const on = checked.has(f.path);
            const conflict = isConflictXy(f.xy);
            return (
              <label key={f.path} title={conflict ? ct("git.resolveTitle") : undefined} style={{ display: "flex", alignItems: "center", gap: 7, padding: "2.5px 0", cursor: "pointer", fontFamily: "var(--font-mono)", fontSize: 10.5, color: conflict ? "var(--git-conflict, #ad0707)" : "var(--text-muted)" }}>
                <input type="checkbox" checked={on} onChange={(e) => setChecked((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(f.path); else next.delete(f.path);
                  return next;
                })} style={{ accentColor: "var(--accent)", margin: 0, flexShrink: 0 }} />
                <span style={{ width: 20, flexShrink: 0, color: "var(--text)" }}>{f.xy}</span>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{f.path}</span>
              </label>
            );
          })}
        </div>
        <div style={{ padding: "8px 12px 10px", borderTop: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 7 }}>
          <textarea value={message} onChange={(e) => setMessage(e.target.value)} placeholder={ct("git.commitPlaceholder")} rows={4}
            onFocus={() => { void syncAutoMessage(); }}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); } }}
            style={{ width: "100%", boxSizing: "border-box" as const, resize: "vertical" as const, minHeight: 96, maxHeight: 220, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11.5, padding: "6px 8px", outline: "none", fontFamily: "inherit" }} />
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-muted)", cursor: "pointer" }}>
              <input type="checkbox" checked={amend} onChange={(e) => setAmend(e.target.checked)} style={{ accentColor: "var(--accent)", margin: 0 }} />
              {ct("git.amend")}
            </label>
            <span style={{ flex: 1 }} />
            {extActions.map((a) => {
              const act = a.factory(actionCtx);
              if (!act) return null;
              return (
                <button key={a.id} type="button" title={act.title} onClick={() => void act.onClick(actionCtx)}
                  style={{ height: 20, padding: "0 8px", borderRadius: 5, fontSize: 10.5, cursor: "pointer",
                    background: "var(--bg-hover)", color: "var(--text-muted)", border: "1px solid var(--border)" }}>
                  {act.label}
                </button>
              );
            })}
            {aiAvail ? (
              <button type="button" disabled={aiBusy || checked.size === 0} onClick={() => void genMessage()} title={ct("git.aiMessageTitle")}
                style={{ height: 20, padding: "0 8px", borderRadius: 5, fontSize: 10.5, cursor: aiBusy || checked.size === 0 ? "not-allowed" : "pointer",
                  background: "var(--bg-hover)", color: "var(--text-muted)", border: "1px solid var(--border)", opacity: aiBusy || checked.size === 0 ? 0.6 : 1 }}>
                {aiBusy
                  ? (aiPending ? ct("git.aiMessagePending") : aiSlow ? ct("git.aiMessageBusyLong") : ct("git.aiMessageBusy"))
                  : ct("git.aiMessage")}
              </button>
            ) : null}
          </div>
          {error ? <div style={{ fontSize: 10.5, color: "var(--text)", background: "color-mix(in srgb, var(--text) 6%, transparent)", borderRadius: 5, padding: "4px 8px", overflowWrap: "anywhere" as const }}>⚠ {error}</div> : null}
          {ruleBlocked ? <div style={{ fontSize: 10.5, color: "var(--text)", background: "color-mix(in srgb, var(--text) 8%, transparent)", borderRadius: 5, padding: "4px 8px", overflowWrap: "anywhere" as const }}>⛔ {ruleBlocked}</div> : null}
          {!ruleBlocked && ruleNote ? <div style={{ fontSize: 10.5, color: "var(--text-dim)", borderRadius: 5, padding: "2px 8px", overflowWrap: "anywhere" as const }}>⚠ {ruleNote}</div> : null}
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" disabled={busy || (!message.trim() && !amend) || checked.size === 0 || Boolean(ruleBlocked)} onClick={() => void submit()} style={{
              flex: 1, height: 27, borderRadius: 7, fontSize: 11.5, fontWeight: 600, cursor: busy || (!message.trim() && !amend) || checked.size === 0 || Boolean(ruleBlocked) ? "not-allowed" : "pointer",
              background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--accent)", opacity: busy || (!message.trim() && !amend) || checked.size === 0 || Boolean(ruleBlocked) ? 0.6 : 1,
            }}>{busy ? "…" : ct("git.commitBtn")}</button>
            <button type="button" onClick={p.onClose} data-modal-esc-close="1" style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-muted)", borderRadius: 7, fontSize: 11, padding: "0 12px", cursor: "pointer" }}>{ct("files.cancel")}</button>
          </div>
        </div>
    </>
  );
}

const miniGhost = () => ({
  height: 22, padding: "0 8px", borderRadius: 5, fontSize: 10.5, cursor: "pointer",
  background: "var(--bg-hover)", color: "var(--text-muted)", border: "1px solid var(--border)",
} as const);
