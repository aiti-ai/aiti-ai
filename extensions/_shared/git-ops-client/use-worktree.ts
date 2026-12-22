/**
 * git-ops-client · shared worktree state/handlers (bundle source inlined by consumers).
 *
 * Data and writes go to the host /api/worktrees* exception (the only worktree surface that
 * bypasses the git engine; a subdirectory cwd resolves to its repo root server-side). Lazy:
 * consumers call ensure() when their branch panel opens; a cwd change only invalidates the
 * current data (no request) and an in-flight answer for an older cwd is dropped.
 *
 * Consumers: session-manager (sidebar chip / new-session picker) and aiti-folder (root git bar
 * and nested repo bars). Each injects its own apiUrl + workspace-key normalizer.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export interface WorktreeEntry {
  path: string;
  branch?: string;
  isMain?: boolean;
}

export interface WorktreeStateInfo {
  forCwd: string;
  projectRoot: string;
  projectKey: string;
  isGit: boolean;
  isTopLevel: boolean;
  currentWorktreePath: string | null;
  worktrees: WorktreeEntry[];
}

export interface MergeBlocker {
  code: string;
  detail?: string;
}

export interface MergePreview {
  sourcePath: string;
  sourceBranch: string | null;
  targetPath: string;
  targetBranch: string | null;
  targetHead: string | null;
  state: "up_to_date" | "fast_forward" | "clean" | "conflict" | "blocked";
  conflicts: string[];
  blockers: MergeBlocker[];
  ahead: number;
  behind: number;
  targetDirty: boolean;
  targetDirtyFiles?: { xy: string; path: string; from?: string }[];
  sourceDirty: boolean;
  mergeInProgress: boolean;
  /** The in-progress merge is merging this source branch (safe to offer abort). */
  mergeInProgressFromSource?: boolean;
}

export interface MergeCleanupResult {
  removed: boolean;
  branchDeleted: boolean;
  errors: string[];
}

export interface MergeResult {
  merged: true;
  strategy: "fast-forward" | "merge";
  commit: string;
  cleanup?: MergeCleanupResult;
}

export interface MergeFailure {
  error: string;
  code?: string;
  conflicts?: string[];
  blockers?: MergeBlocker[];
}

export interface WorktreeRuntime {
  state: WorktreeStateInfo | null;
  loading: boolean;
  /** Last load failure ("timeout" for an aborted request; consumers localize it). Reset by the next load. */
  error: string | null;
  currentWorktree: WorktreeEntry | undefined;
  currentWorktreePath: string | null;
  /** Lazy load (call when the panel opens): idempotent for the same cwd; force=true refetches. */
  ensure: (force?: boolean) => void;
  refresh: () => void;
  /** Switch to a worktree path through the consumer's cwd-change chain. */
  select: (path: string) => void;
  /** Host-side create (switches to the new path on success); options drive setup approval. */
  create: (
    branch: string,
    options?: { setup?: "inherit" | "run" | "skip"; approvedSetupHash?: string },
  ) => Promise<{ path?: string; error?: string; provisioning?: { id: string; state: string } }>;
  /** Host-side remove (a dirty checkout without force answers { dirty: true } for the panel's confirm flow). */
  remove: (
    path: string,
    force: boolean,
    options?: { runArchiveHook?: boolean; approvedArchiveHash?: string },
  ) => Promise<{ dirty?: boolean; error?: string }>;
  /** Side-effect free merge preview for one worktree. */
  previewMerge: (path: string, targetBranch?: string) => Promise<{ preview?: MergePreview; error?: string }>;
  /** Merge the worktree's branch; a conflict answers code "conflict" and keeps the merge in place. */
  merge: (
    path: string,
    options: { strategy: "ff" | "no-ff"; expectedTargetHead: string; cleanup?: boolean; deleteBranch?: boolean; targetBranch?: string },
  ) => Promise<{ result?: MergeResult; error?: string; code?: string; conflicts?: string[]; blockers?: MergeBlocker[] }>;
  /** Abort a merge that still starts at expectedTargetHead. */
  abortMerge: (path: string, expectedTargetHead: string, targetBranch?: string) => Promise<{ error?: string }>;
}

export function useWorktree(opts: {
  cwd: string | null;
  apiUrl: (p: string) => string;
  onCwdChange?: (cwd: string) => void;
  /** Workspace-key normalizer for projectKey (each consumer keeps its own path rules). */
  normalizeKey?: (key: string) => string;
}): WorktreeRuntime {
  const { cwd, apiUrl, onCwdChange, normalizeKey } = opts;
  const [state, setState] = useState<WorktreeStateInfo | null>(null);
  const [loadingCwd, setLoadingCwd] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Request generation: bumped on cwd change / new request; stale answers are dropped.
  const reqSeq = useRef(0);
  // Mirrors for ensure()'s idempotence check (keeps ensure's identity stable so a consumer
  // effect depending on it cannot loop through state changes).
  const stateRef = useRef(state);
  const loadingRef = useRef(loadingCwd);
  stateRef.current = state;
  loadingRef.current = loadingCwd;

  const fetchFor = useCallback((target: string) => {
    const seq = ++reqSeq.current;
    setLoadingCwd(target);
    setError(null);
    // A stalled query must not leave the Worktrees tab on an empty "loading" forever.
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), 15000) : null;
    fetch(apiUrl("/api/worktrees/query"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: target }),
      ...(ctl ? { signal: ctl.signal } : {}),
    })
      .then((r) => r.json())
      .then((d: { projectRoot?: string; projectKey?: string; isGit?: boolean; isTopLevel?: boolean; currentWorktreePath?: string | null; worktrees?: WorktreeEntry[]; error?: string }) => {
        if (seq !== reqSeq.current) return;
        setLoadingCwd(null);
        if (d.error || !d.projectRoot) {
          setState(null);
          setError(d.error || "no project root");
          return;
        }
        const key = d.projectKey ?? d.projectRoot;
        setState({
          forCwd: target,
          projectRoot: d.projectRoot,
          projectKey: normalizeKey ? normalizeKey(key) : key,
          isGit: d.isGit ?? false,
          isTopLevel: d.isTopLevel ?? false,
          currentWorktreePath: d.currentWorktreePath ?? null,
          worktrees: d.worktrees ?? [],
        });
      })
      .catch((e: unknown) => {
        if (seq !== reqSeq.current) return;
        setLoadingCwd(null);
        setState(null);
        setError(e && typeof e === "object" && (e as { name?: string }).name === "AbortError" ? "timeout" : e instanceof Error ? e.message : String(e));
      })
      .finally(() => { if (timer) clearTimeout(timer); });
  }, [apiUrl, normalizeKey]);

  // Lazy: a cwd change only invalidates the data and any in-flight request.
  useEffect(() => {
    reqSeq.current += 1;
    setState(null);
    setLoadingCwd(null);
    setError(null);
  }, [cwd]);

  const ensure = useCallback((force = false) => {
    if (!cwd) return;
    if (!force && (stateRef.current?.forCwd === cwd || loadingRef.current === cwd)) return;
    fetchFor(cwd);
  }, [cwd, fetchFor]);

  const refresh = useCallback(() => { if (cwd) fetchFor(cwd); }, [cwd, fetchFor]);

  const select = useCallback((path: string) => {
    onCwdChange?.(path);
  }, [onCwdChange]);

  const create = useCallback(async (
    branch: string,
    options?: { setup?: "inherit" | "run" | "skip"; approvedSetupHash?: string },
  ): Promise<{ path?: string; error?: string; provisioning?: { id: string; state: string } }> => {
    const name = branch.trim();
    if (!name || !state) return { error: state ? "branch required" : "no project" };
    try {
      const res = await fetch(apiUrl("/api/worktrees"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: state.projectRoot,
          branch: name,
          ...(options?.setup ? { setup: options.setup } : {}),
          ...(options?.approvedSetupHash ? { approvedSetupHash: options.approvedSetupHash } : {}),
        }),
      });
      const data = await res.json().catch(() => ({})) as {
        path?: string;
        error?: string;
        provisioning?: { id: string; state: string };
      };
      if (!res.ok || data.error || !data.path) return { error: data.error ?? `HTTP ${res.status}` };
      setState((prev) => prev ? {
        ...prev,
        forCwd: data.path!,
        currentWorktreePath: data.path!,
        worktrees: [...prev.worktrees, { path: data.path!, branch: name, isMain: false }],
      } : prev);
      onCwdChange?.(data.path);
      return { path: data.path, ...(data.provisioning ? { provisioning: data.provisioning } : {}) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [state, apiUrl, onCwdChange]);

  const remove = useCallback(async (
    path: string,
    force: boolean,
    options?: { runArchiveHook?: boolean; approvedArchiveHash?: string },
  ): Promise<{ dirty?: boolean; error?: string }> => {
    if (!state) return { error: "no project" };
    try {
      const res = await fetch(apiUrl("/api/worktrees"), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: state.projectRoot,
          path,
          force,
          ...(options?.runArchiveHook ? { runArchiveHook: true } : {}),
          ...(options?.approvedArchiveHash ? { approvedArchiveHash: options.approvedArchiveHash } : {}),
        }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; dirty?: boolean };
      if (!res.ok) {
        if (data.dirty && !force) return { dirty: true };
        return { error: data.error ?? `HTTP ${res.status}` };
      }
      // Removing the current worktree goes back to the project root.
      const currentPath = state.worktrees.find((w) => w.path === state.currentWorktreePath)?.path
        ?? (state.forCwd === cwd && state.currentWorktreePath ? state.currentWorktreePath : undefined)
        ?? undefined;
      if (currentPath === path) onCwdChange?.(state.projectRoot);
      setState((prev) => prev ? {
        ...prev,
        worktrees: prev.worktrees.filter((w) => w.path !== path),
        currentWorktreePath: prev.currentWorktreePath === path ? prev.projectRoot : prev.currentWorktreePath,
      } : prev);
      return {};
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [state, cwd, apiUrl, onCwdChange]);

  const currentWorktree = state
    ? state.worktrees.find((w) => w.path === cwd)
      ?? (state.forCwd === cwd && state.currentWorktreePath
        ? state.worktrees.find((w) => w.path === state.currentWorktreePath)
        : undefined)
      ?? state.worktrees.find((w) => w.isMain)
    : undefined;

  const previewMerge = useCallback(async (path: string, targetBranch?: string): Promise<{ preview?: MergePreview; error?: string }> => {
    if (!state) return { error: "no project" };
    try {
      const res = await fetch(apiUrl("/api/worktrees/merge"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: state.projectRoot, worktreePath: path, action: "preview", ...(targetBranch ? { targetBranch } : {}) }),
      });
      const data = await res.json().catch(() => ({})) as MergePreview & { error?: string };
      if (!res.ok || data.error) return { error: data.error ?? `HTTP ${res.status}` };
      return { preview: data };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [state, apiUrl]);

  const merge = useCallback(async (
    path: string,
    options: { strategy: "ff" | "no-ff"; expectedTargetHead: string; cleanup?: boolean; deleteBranch?: boolean; targetBranch?: string },
  ): Promise<{ result?: MergeResult; error?: string; code?: string; conflicts?: string[]; blockers?: MergeBlocker[] }> => {
    if (!state) return { error: "no project" };
    try {
      const res = await fetch(apiUrl("/api/worktrees/merge"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: state.projectRoot, worktreePath: path, action: "merge", ...options }),
      });
      const data = await res.json().catch(() => ({})) as MergeResult & MergeFailure;
      if (!res.ok) return { error: data.error ?? `HTTP ${res.status}`, code: data.code, conflicts: data.conflicts, blockers: data.blockers };
      if (options.cleanup) {
        // The source worktree is gone now, so a query from it would fail: drop the row
        // locally (same update as remove) and move a current cwd back to the project root.
        const wasCurrent = state.currentWorktreePath === path || state.forCwd === path;
        setState((prev) => prev ? {
          ...prev,
          worktrees: prev.worktrees.filter((w) => w.path !== path),
          currentWorktreePath: prev.currentWorktreePath === path ? prev.projectRoot : prev.currentWorktreePath,
        } : prev);
        if (wasCurrent) onCwdChange?.(state.projectRoot);
      }
      return { result: data };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [state, apiUrl, onCwdChange]);

  const abortMerge = useCallback(async (path: string, expectedTargetHead: string, targetBranch?: string): Promise<{ error?: string }> => {
    if (!state) return { error: "no project" };
    try {
      const res = await fetch(apiUrl("/api/worktrees/merge"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: state.projectRoot, worktreePath: path, action: "abort", expectedTargetHead, ...(targetBranch ? { targetBranch } : {}) }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string };
      if (!res.ok) return { error: data.error ?? `HTTP ${res.status}` };
      return {};
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [state, apiUrl]);

  return {
    state,
    loading: Boolean(cwd && loadingCwd === cwd),
    error,
    currentWorktree,
    currentWorktreePath: currentWorktree?.path ?? null,
    ensure,
    refresh,
    select,
    create,
    remove,
    previewMerge,
    merge,
    abortMerge,
  };
}
