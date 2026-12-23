/**
 * Merge a worktree's branch back into a target branch, optionally removing the
 * worktree and its branch afterwards.
 *
 * All git writes happen in the target checkout (the main worktree by default):
 * a merge commit must live on the branch that receives the work. The preview is
 * side-effect free: ancestry checks plus `git merge-tree --write-tree`, which
 * computes the merge in the object database without touching any index or
 * working tree.
 *
 * A conflicting merge is deliberately left in place (MERGE_HEAD) so the user
 * can hand it to an AI session or abort it; `abortWorktreeMerge` only aborts a
 * merge that still starts at the HEAD recorded before it began.
 */
import { execFile } from "child_process";
import { promisify } from "util";
import { projectGitEnvironment } from "./git-environment.ts";
import { samePath } from "./paths.ts";
import { isWorktreeDirty, listWorktrees, removeWorktree, resolveProject } from "./worktree.ts";
import { withRepoLock } from "./worktree-lock.ts";
import { errorMessage } from "./errors.ts";

const execFileAsync = promisify(execFile);

export type MergeBlockCode =
  | "source_is_main"
  | "source_missing"
  | "detached_source"
  | "detached_target"
  | "same_branch"
  | "target_branch_missing"
  | "target_branch_not_checked_out"
  | "target_dirty"
  | "target_merge_in_progress"
  | "merge_not_from_source"
  | "provisioning"
  | "merge_check_failed"
  | "already_merged"
  | "not_fast_forward"
  | "stale";

export interface MergeBlocker {
  code: MergeBlockCode;
  detail?: string;
}

export type MergeState = "up_to_date" | "fast_forward" | "clean" | "conflict" | "blocked";

export interface MergePreview {
  sourcePath: string;
  sourceBranch: string | null;
  targetPath: string;
  targetBranch: string | null;
  targetHead: string | null;
  state: MergeState;
  conflicts: string[];
  blockers: MergeBlocker[];
  /** Commits the target has that the source lacks. */
  ahead: number;
  /** Commits the source has that the target lacks. */
  behind: number;
  targetDirty: boolean;
  /** Uncommitted entries of the target checkout (porcelain XY + path); the AI handoff may discard the ones the user marks. */
  targetDirtyFiles: { xy: string; path: string; from?: string }[];
  sourceDirty: boolean;
  mergeInProgress: boolean;
  /** The in-progress merge in the target is merging this source branch (safe to offer abort). */
  mergeInProgressFromSource: boolean;
}

export type WorktreeMergeErrorCode = "blocked" | "conflict" | "stale" | "not_found" | "failed";

export class WorktreeMergeError extends Error {
  readonly code: WorktreeMergeErrorCode;
  readonly blockers?: MergeBlocker[];
  readonly conflicts?: string[];
  constructor(code: WorktreeMergeErrorCode, message: string, extra?: { blockers?: MergeBlocker[]; conflicts?: string[] }) {
    super(message);
    this.code = code;
    this.blockers = extra?.blockers;
    this.conflicts = extra?.conflicts;
  }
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

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function gitRaw(cwd: string, args: string[], timeoutMs = 30_000): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["-C", cwd, ...args], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: projectGitEnvironment(),
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: unknown; stdout?: string; stderr?: string; message?: string };
    if (typeof e.code === "number") {
      return { code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? e.message ?? "" };
    }
    throw error;
  }
}

async function git(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
  const result = await gitRaw(cwd, args, timeoutMs);
  if (result.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
  }
  return result.stdout.trim();
}

async function headSha(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "HEAD"]);
}

async function mergeHead(cwd: string): Promise<string | null> {
  const result = await gitRaw(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
  return result.code === 0 ? result.stdout.trim() : null;
}

function stripRefsHeads(name: string): string {
  return name.replace(/^refs\/heads\//, "");
}

interface ResolvedTargets {
  projectRoot: string;
  source: { path: string; branch: string | null; isMain: boolean };
  targetPath: string;
  targetBranch: string | null;
  /** False when an explicit target branch exists but no worktree has it checked out. */
  targetBranchCheckedOut: boolean;
}

async function resolveTargets(repoPath: string, worktreePath: string, targetBranch?: string): Promise<ResolvedTargets> {
  const project = await resolveProject(repoPath);
  const worktrees = await listWorktrees(repoPath);
  const source = worktrees.find((worktree) => samePath(worktree.path, worktreePath));
  if (!source) {
    throw new WorktreeMergeError("not_found", `Not a worktree of this repository: ${worktreePath}`);
  }
  const main = worktrees.find((worktree) => worktree.isMain);
  const mainPath = main?.path ?? project.projectRoot;
  let branch = targetBranch ? stripRefsHeads(targetBranch) : null;
  let targetPath = mainPath;
  let targetBranchCheckedOut = true;
  if (branch) {
    // A branch is checked out by at most one worktree: the merge must run in
    // that checkout, which is not necessarily the main one.
    const holder = worktrees.find((worktree) => worktree.branch === branch);
    if (holder) targetPath = holder.path;
    else targetBranchCheckedOut = false;
  } else {
    const head = await gitRaw(mainPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    branch = head.code === 0 ? head.stdout.trim() : null;
  }
  return { projectRoot: project.projectRoot, source, targetPath, targetBranch: branch, targetBranchCheckedOut };
}

/** Side-effect free merge preview. Never writes. */
export async function previewWorktreeMerge(args: {
  repoPath: string;
  worktreePath: string;
  targetBranch?: string;
  provisioningActive?: (worktreePath: string) => boolean;
}): Promise<MergePreview> {
  const { source, targetPath, targetBranch, targetBranchCheckedOut } = await resolveTargets(args.repoPath, args.worktreePath, args.targetBranch);
  const blockers: MergeBlocker[] = [];
  const conflicts: string[] = [];

  if (source.isMain) blockers.push({ code: "source_is_main" });
  if (!source.branch) blockers.push({ code: "detached_source" });
  if (!targetBranch) blockers.push({ code: "detached_target" });
  if (source.branch && targetBranch && source.branch === targetBranch) blockers.push({ code: "same_branch" });
  if (targetBranch) {
    const exists = await gitRaw(targetPath, ["rev-parse", "-q", "--verify", `refs/heads/${targetBranch}`]);
    if (exists.code !== 0) blockers.push({ code: "target_branch_missing", detail: targetBranch });
    else if (!targetBranchCheckedOut) blockers.push({ code: "target_branch_not_checked_out", detail: targetBranch });
  }
  if (args.provisioningActive?.(source.path)) blockers.push({ code: "provisioning", detail: source.path });
  if (args.provisioningActive?.(targetPath)) blockers.push({ code: "provisioning", detail: targetPath });

  const targetDirtyFiles = await listDirtyFiles(targetPath);
  const targetDirty = targetDirtyFiles.length > 0;
  const sourceDirty = await isWorktreeDirty(source.path);
  const pendingMerge = await mergeHead(targetPath);
  if (pendingMerge) blockers.push({ code: "target_merge_in_progress" });
  let mergeInProgressFromSource = false;
  if (pendingMerge && source.branch) {
    const srcSha = await gitRaw(targetPath, ["rev-parse", "-q", "--verify", `refs/heads/${source.branch}`]);
    const merged = pendingMerge.split("\n").map((line) => line.trim()).filter(Boolean);
    mergeInProgressFromSource = srcSha.code === 0 && merged.includes(srcSha.stdout.trim());
  }

  let targetHead: string | null = null;
  let ahead = 0;
  let behind = 0;
  let state: MergeState = "blocked";
  targetHead = await headSha(targetPath);

  if (blockers.length === 0 && source.branch && targetBranch) {
    const counts = await gitRaw(targetPath, ["rev-list", "--left-right", "--count", `${targetBranch}...${source.branch}`]);
    if (counts.code === 0) {
      const [left, right] = counts.stdout.trim().split(/\s+/).map(Number);
      ahead = Number.isFinite(left) ? left : 0;
      behind = Number.isFinite(right) ? right : 0;
    }
    const sourceInTarget = await gitRaw(targetPath, ["merge-base", "--is-ancestor", `refs/heads/${source.branch}`, `refs/heads/${targetBranch}`]);
    const targetInSource = await gitRaw(targetPath, ["merge-base", "--is-ancestor", `refs/heads/${targetBranch}`, `refs/heads/${source.branch}`]);
    if (sourceInTarget.code === 0) {
      state = "up_to_date";
    } else if (targetInSource.code === 0) {
      state = "fast_forward";
    } else {
      // New-style merge-tree (git >= 2.38): write the merged tree in the object
      // database only. Exit 0 = clean, 1 = conflicts, anything else = can't tell.
      const tree = await gitRaw(targetPath, ["merge-tree", "--write-tree", "--name-only", "--no-messages", `refs/heads/${targetBranch}`, `refs/heads/${source.branch}`]);
      if (tree.code === 0) {
        state = "clean";
      } else if (tree.code === 1) {
        state = "conflict";
        const lines = tree.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
        // First line is the written tree oid; the rest are conflicted paths.
        conflicts.push(...lines.slice(1));
      } else {
        blockers.push({ code: "merge_check_failed", detail: (tree.stderr || tree.stdout).trim().slice(0, 500) });
      }
    }
    // A dirty target only blocks an actual merge; an already-merged branch can still be cleaned up.
    if (targetDirty && state !== "up_to_date") blockers.push({ code: "target_dirty" });
    if (blockers.length > 0) state = "blocked";
  }

  return {
    sourcePath: source.path,
    sourceBranch: source.branch,
    targetPath,
    targetBranch,
    targetHead,
    state,
    conflicts,
    blockers,
    ahead,
    behind,
    targetDirty,
    targetDirtyFiles,
    sourceDirty,
    mergeInProgress: Boolean(pendingMerge),
    mergeInProgressFromSource,
  };
}

function blockedError(blockers: MergeBlocker[]): WorktreeMergeError {
  const codes = blockers.map((blocker) => blocker.code).join(", ");
  return new WorktreeMergeError("blocked", `Merge blocked: ${codes}`, { blockers });
}

/** Uncommitted entries of a checkout, in porcelain order; rename entries keep their source path. */
async function listDirtyFiles(worktreePath: string): Promise<{ xy: string; path: string; from?: string }[]> {
  const result = await gitRaw(worktreePath, ["status", "--porcelain=v1", "-z"]);
  if (result.code !== 0) return [];
  const fields = result.stdout.split("\0");
  const files: { xy: string; path: string; from?: string }[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (xy.includes("R") || xy.includes("C")) {
      const from = fields[++i];
      files.push(from ? { xy, path, from } : { xy, path });
    } else {
      files.push({ xy, path });
    }
  }
  return files;
}

async function unmergedFiles(cwd: string): Promise<string[]> {
  const result = await gitRaw(cwd, ["diff", "--name-only", "--diff-filter=U"]);
  return result.code === 0
    ? result.stdout.split("\n").map((line) => line.trim()).filter(Boolean)
    : [];
}

/**
 * Merge the source worktree's branch into the target branch.
 *
 * `expectedTargetHead` is a compare-and-swap guard: the merge is refused when
 * the target moved between preview and execution. A conflicting merge is kept
 * (for AI resolution or an explicit abort) and reported as `conflict`.
 */
export async function mergeWorktree(args: {
  repoPath: string;
  worktreePath: string;
  targetBranch?: string;
  strategy: "ff" | "no-ff";
  expectedTargetHead: string;
  cleanup?: boolean;
  deleteBranch?: boolean;
  provisioningActive?: (worktreePath: string) => boolean;
}): Promise<MergeResult> {
  const { projectRoot } = await resolveProject(args.repoPath);
  return withRepoLock(projectRoot, async () => {
    const preview = await previewWorktreeMerge({
      repoPath: args.repoPath,
      worktreePath: args.worktreePath,
      targetBranch: args.targetBranch,
      provisioningActive: args.provisioningActive,
    });
    if (preview.state === "blocked") throw blockedError(preview.blockers);
    if (preview.state === "up_to_date") {
      // Nothing to merge: only a cleanup can still be useful.
      if (!args.cleanup) {
        throw new WorktreeMergeError("blocked", "Branch is already merged into the target", { blockers: [{ code: "already_merged" }] });
      }
      const currentHead = await headSha(preview.targetPath);
      if (currentHead !== args.expectedTargetHead) {
        throw new WorktreeMergeError("stale", "Target HEAD changed since the preview", { blockers: [{ code: "stale" }] });
      }
      const cleanup = await cleanupMergedWorktree(args.repoPath, preview.sourcePath, preview.sourceBranch, preview.targetPath, args.deleteBranch !== false);
      return { merged: true, strategy: "fast-forward", commit: args.expectedTargetHead, cleanup };
    }
    if (args.strategy === "ff" && preview.state !== "fast_forward") {
      throw new WorktreeMergeError("blocked", "Fast-forward is not possible", { blockers: [{ code: "not_fast_forward" }] });
    }
    if (!preview.sourceBranch) throw new WorktreeMergeError("blocked", "Source has no branch", { blockers: [{ code: "detached_source" }] });
    const currentHead = await headSha(preview.targetPath);
    if (currentHead !== args.expectedTargetHead) {
      throw new WorktreeMergeError("stale", "Target HEAD changed since the preview", { blockers: [{ code: "stale" }] });
    }
    if (await mergeHead(preview.targetPath)) throw blockedError([{ code: "target_merge_in_progress" }]);

    const mergeArgs = args.strategy === "ff"
      ? ["merge", "--ff-only", preview.sourceBranch]
      : ["merge", "--no-ff", preview.sourceBranch];
    const merged = await gitRaw(preview.targetPath, mergeArgs, 120_000);
    if (merged.code !== 0) {
      if (await mergeHead(preview.targetPath)) {
        const conflicts = await unmergedFiles(preview.targetPath);
        throw new WorktreeMergeError("conflict", "Merge has conflicts", { conflicts });
      }
      throw new WorktreeMergeError("failed", (merged.stderr || merged.stdout).trim() || `git merge exited ${merged.code}`);
    }
    const commit = await headSha(preview.targetPath);
    const strategy: MergeResult["strategy"] = args.strategy === "ff" ? "fast-forward" : "merge";
    const cleanup = args.cleanup
      ? await cleanupMergedWorktree(args.repoPath, preview.sourcePath, preview.sourceBranch, preview.targetPath, args.deleteBranch !== false)
      : undefined;
    return { merged: true, strategy, commit, ...(cleanup ? { cleanup } : {}) };
  });
}

/**
 * Remove a merged worktree and (optionally) its branch. Never forces: a dirty
 * worktree stays, and `git branch -d` refuses anything not fully merged.
 */
async function cleanupMergedWorktree(
  repoPath: string,
  worktreePath: string,
  branch: string | null,
  targetPath: string,
  deleteBranch: boolean,
): Promise<MergeCleanupResult> {
  const errors: string[] = [];
  let removed = false;
  try {
    await removeWorktree(repoPath, worktreePath);
    removed = true;
  } catch (error) {
    errors.push(errorMessage(error));
  }
  let branchDeleted = false;
  if (removed && deleteBranch && branch) {
    const result = await gitRaw(targetPath, ["branch", "-d", branch]);
    if (result.code === 0) branchDeleted = true;
    else errors.push((result.stderr || result.stdout).trim() || `git branch -d ${branch} exited ${result.code}`);
  }
  return { removed, branchDeleted, errors };
}

/** Abort an in-progress merge that still starts at the recorded HEAD. */
export async function abortWorktreeMerge(args: {
  repoPath: string;
  worktreePath: string;
  targetBranch?: string;
  expectedTargetHead: string;
}): Promise<void> {
  const { projectRoot } = await resolveProject(args.repoPath);
  await withRepoLock(projectRoot, async () => {
    const { targetPath, source, targetBranchCheckedOut } = await resolveTargets(args.repoPath, args.worktreePath, args.targetBranch);
    if (!targetBranchCheckedOut) throw new WorktreeMergeError("not_found", "The target branch is not checked out in any worktree");
    const pending = await mergeHead(targetPath);
    if (!pending) throw new WorktreeMergeError("not_found", "No merge in progress");
    const currentHead = await headSha(targetPath);
    if (currentHead !== args.expectedTargetHead) {
      throw new WorktreeMergeError("stale", "Target HEAD changed since the merge started", { blockers: [{ code: "stale" }] });
    }
    // Only abort a merge of this worktree's branch: MERGE_HEAD lists the merged tips.
    if (source.branch) {
      const srcSha = await gitRaw(targetPath, ["rev-parse", "-q", "--verify", `refs/heads/${source.branch}`]);
      const merged = pending.split("\n").map((line) => line.trim()).filter(Boolean);
      if (srcSha.code === 0 && !merged.includes(srcSha.stdout.trim())) {
        throw new WorktreeMergeError("blocked", "The in-progress merge is not merging this worktree's branch", { blockers: [{ code: "merge_not_from_source" }] });
      }
    }
    await git(targetPath, ["merge", "--abort"]);
  });
}
