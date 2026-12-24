/**
 * Base-ref inspection and safe sync for worktree creation.
 *
 * Moving a base branch to its upstream is a ref-only operation, but a careless
 * one loses commits: this module backs the old tip up on a branch, then performs
 * one `update-ref` transaction that CAS-checks both the branch and the
 * remote-tracking ref. It refuses branches checked out anywhere, shallow
 * clones, and in-progress rebases/merges/bisects.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { projectGitEnvironment } from "./git-environment.ts";
import { runGit } from "./worktree.ts";

export type BaseRefRejectReason =
  | "not_a_branch"
  | "no_upstream"
  | "checked_out"
  | "shallow"
  | "operation_in_progress"
  | "unborn"
  | "error";

export interface BaseRefStatus {
  branch: string;
  localOid: string | null;
  remoteRef: string | null;
  remoteShort: string | null;
  remoteOid: string | null;
  ahead: number;
  behind: number;
  eligible: boolean;
  reason?: BaseRefRejectReason;
  checkedOutPath?: string;
  error?: string;
}

export type BaseRefSyncFailureReason = "changed" | "checked_out" | "not_eligible" | "busy" | "error";

export type BaseRefSyncResult =
  | { status: "synced"; backupBranch: string; newOid: string }
  | { status: "failed"; reason: BaseRefSyncFailureReason; gitOutput?: string }
  | { status: "uncertain"; backupBranch?: string };

export type BaseRefUndoResult =
  | { status: "restored"; branchOid: string }
  | { status: "failed"; reason: BaseRefSyncFailureReason; gitOutput?: string }
  | { status: "uncertain"; backupBranch: string };

/**
 * Conservative local-branch check mirroring git's ref-name rules. Git remains
 * authoritative; this only keeps obviously bad input out of ref arguments.
 */
export function isValidBranchName(branch: string): boolean {
  if (!branch || branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/")) return false;
  if (branch.endsWith(".") || branch.endsWith(".lock")) return false;
  if (branch === "@" || branch.includes("@{") || branch.includes("..") || branch.includes("//")) return false;
  if (/[\s~\^:?*[\\\0]/.test(branch)) return false;
  if (branch.split("/").some((segment) => !segment || segment === "." || segment === "..")) return false;
  return true;
}

interface Eligibility {
  reason?: Exclude<BaseRefRejectReason, "no_upstream">;
  checkedOutPath?: string;
}

/** Checks that apply to both sync and undo (the branch must be free and the repo usable). */
async function checkEligibility(repoPath: string, branch: string): Promise<Eligibility> {
  const worktrees = await runGit(repoPath, ["worktree", "list", "--porcelain"]);
  let currentPath = "";
  for (const line of worktrees.split("\n")) {
    if (line.startsWith("worktree ")) currentPath = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${branch}`) return { reason: "checked_out", checkedOutPath: currentPath };
  }
  try {
    if ((await runGit(repoPath, ["rev-parse", "--is-shallow-repository"])).trim() === "true") {
      return { reason: "shallow" };
    }
  } catch {
    // Older git has no --is-shallow-repository; .git/shallow is the same signal.
    const shallow = (await runGit(repoPath, ["rev-parse", "--git-path", "shallow"])).trim();
    if (shallow && existsSync(resolve(repoPath, shallow))) return { reason: "shallow" };
  }
  const markers = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];
  for (const marker of markers) {
    try {
      const relative = (await runGit(repoPath, ["rev-parse", "--git-path", marker])).trim();
      if (relative && existsSync(resolve(repoPath, relative))) return { reason: "operation_in_progress" };
    } catch {
      // An unreadable marker path is not evidence of an operation.
    }
  }
  return {};
}

async function revParse(repoPath: string, ref: string): Promise<string | null> {
  try {
    return (await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim() || null;
  } catch {
    return null;
  }
}

/** Read the current state of a local branch against its upstream. Never writes. */
export async function inspectBaseRef(repoPath: string, branch: string): Promise<BaseRefStatus> {
  const base: BaseRefStatus = {
    branch,
    localOid: null,
    remoteRef: null,
    remoteShort: null,
    remoteOid: null,
    ahead: 0,
    behind: 0,
    eligible: false,
  };
  if (!isValidBranchName(branch)) return { ...base, reason: "not_a_branch" };

  const localOid = await revParse(repoPath, `refs/heads/${branch}`);
  if (!localOid) return { ...base, reason: "not_a_branch" };

  let remoteRef = "";
  try {
    remoteRef = (await runGit(repoPath, ["for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`])).trim();
  } catch {
    remoteRef = "";
  }
  const remoteOid = remoteRef ? await revParse(repoPath, remoteRef) : null;
  if (!remoteRef || !remoteOid) {
    return { ...base, localOid, reason: "no_upstream" };
  }
  const remoteShort = remoteRef.replace(/^refs\/remotes\//, "").replace(/^refs\/heads\//, "");

  const eligibility = await checkEligibility(repoPath, branch);
  if (eligibility.reason) {
    return {
      ...base,
      localOid,
      remoteRef,
      remoteShort,
      remoteOid,
      ...(eligibility.checkedOutPath ? { checkedOutPath: eligibility.checkedOutPath } : {}),
      reason: eligibility.reason,
    };
  }

  let ahead = 0;
  let behind = 0;
  try {
    const counts = await runGit(
      repoPath,
      ["rev-list", "--left-right", "--count", `${localOid}...${remoteOid}`],
      30_000,
    );
    const [left, right] = counts.trim().split(/\s+/).map(Number);
    ahead = Number.isFinite(left) ? left : 0;
    behind = Number.isFinite(right) ? right : 0;
  } catch (error) {
    return {
      ...base,
      localOid,
      remoteRef,
      remoteShort,
      remoteOid,
      reason: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return {
    ...base,
    localOid,
    remoteRef,
    remoteShort,
    remoteOid,
    ahead,
    behind,
    eligible: true,
  };
}

interface GitStdinResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function gitWithInput(cwd: string, args: string[], input: string): Promise<GitStdinResult> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      env: projectGitEnvironment(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => resolvePromise({ code: null, stdout, stderr: stderr + error.message }));
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

function classifyTransactionFailure(stderr: string): BaseRefSyncFailureReason {
  if (/is at .* but expected|cannot lock ref|expected .* but got/i.test(stderr)) return "changed";
  if (/cannot lock ref|unable to create .*lock|another git process/i.test(stderr)) return "busy";
  return "error";
}

async function pickBackupBranch(repoPath: string, branch: string): Promise<string | null> {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const suffix = attempt === 1 ? "" : `-${attempt}`;
    const candidate = `backup/${branch}-${stamp}${suffix}`;
    if (!isValidBranchName(candidate)) continue;
    if (!(await revParse(repoPath, `refs/heads/${candidate}`))) return candidate;
  }
  return null;
}

/**
 * Move `branch` to its upstream after saving the old tip on a backup branch.
 * `expectedLocalOid`/`expectedRemoteOid` come from a prior inspect and are
 * CAS-verified inside the same transaction.
 */
export async function syncBaseRef(
  repoPath: string,
  args: {
    branch: string;
    expectedLocalOid: string;
    expectedRemoteOid: string;
    acceptLocalOnly?: boolean;
  },
): Promise<BaseRefSyncResult> {
  const status = await inspectBaseRef(repoPath, args.branch);
  if (!status.eligible || !status.localOid || !status.remoteOid || !status.remoteRef) {
    return {
      status: "failed",
      reason: status.reason === "checked_out" ? "checked_out" : "not_eligible",
      ...(status.error ? { gitOutput: status.error } : {}),
    };
  }
  if (status.localOid !== args.expectedLocalOid || status.remoteOid !== args.expectedRemoteOid) {
    return { status: "failed", reason: "changed" };
  }
  if (status.behind === 0) {
    return { status: "failed", reason: "not_eligible", gitOutput: "the branch is not behind its upstream" };
  }
  if (status.ahead > 0 && !args.acceptLocalOnly) {
    return {
      status: "failed",
      reason: "not_eligible",
      gitOutput: `the branch has ${status.ahead} commit(s) not on the upstream; confirm to move them to a backup branch`,
    };
  }

  const backupBranch = await pickBackupBranch(repoPath, args.branch);
  if (!backupBranch) return { status: "failed", reason: "busy" };

  // `update <ref> <new> <old>` is the CAS; a separate verify of the same ref
  // plus an update is rejected by git's transaction ("multiple updates").
  const transaction = [
    "start",
    `verify ${status.remoteRef} ${status.remoteOid}`,
    `create refs/heads/${backupBranch} ${status.localOid}`,
    `update refs/heads/${args.branch} ${status.remoteOid} ${status.localOid}`,
    "prepare",
    "commit",
    "",
  ].join("\n");
  const result = await gitWithInput(
    repoPath,
    ["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"],
    transaction,
  );
  if (result.code !== 0) {
    return { status: "failed", reason: classifyTransactionFailure(result.stderr), gitOutput: result.stderr.trim() };
  }
  const now = await revParse(repoPath, `refs/heads/${args.branch}`);
  if (now === status.remoteOid) {
    return { status: "synced", backupBranch, newOid: status.remoteOid };
  }
  return { status: "uncertain", backupBranch };
}

/**
 * Move `branch` back to its backup tip. The backup branch is kept (same rule
 * as the reference implementation) so an undo can itself be redone by hand.
 */
export async function undoBaseRefSync(
  repoPath: string,
  args: { branch: string; backupBranch: string; expectedLocalOid: string },
): Promise<BaseRefUndoResult> {
  if (!isValidBranchName(args.branch) || !isValidBranchName(args.backupBranch)) {
    return { status: "failed", reason: "not_eligible" };
  }
  const currentOid = await revParse(repoPath, `refs/heads/${args.branch}`);
  const backupOid = await revParse(repoPath, `refs/heads/${args.backupBranch}`);
  if (!currentOid || !backupOid) return { status: "failed", reason: "not_eligible" };
  if (currentOid !== args.expectedLocalOid) return { status: "failed", reason: "changed" };

  const eligibility = await checkEligibility(repoPath, args.branch);
  if (eligibility.reason) {
    return {
      status: "failed",
      reason: eligibility.reason === "checked_out" ? "checked_out" : "not_eligible",
    };
  }

  const transaction = [
    "start",
    `verify refs/heads/${args.backupBranch} ${backupOid}`,
    `update refs/heads/${args.branch} ${backupOid} ${currentOid}`,
    "prepare",
    "commit",
    "",
  ].join("\n");
  const result = await gitWithInput(
    repoPath,
    ["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"],
    transaction,
  );
  if (result.code !== 0) {
    return { status: "failed", reason: classifyTransactionFailure(result.stderr), gitOutput: result.stderr.trim() };
  }
  const restored = await revParse(repoPath, `refs/heads/${args.branch}`);
  if (restored === backupOid) return { status: "restored", branchOid: backupOid };
  return { status: "uncertain", backupBranch: args.backupBranch };
}
