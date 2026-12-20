/**
 * Plan-based worktree cleanup.
 *
 * A preview stores a bounded plan (id + hash + expiry); apply re-analyzes the
 * repository under a lock and only removes worktrees whose holds still pass.
 * Branches are never deleted.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { dataRoot } from "./ext/data-dir.ts";
import { samePath } from "./paths.ts";
import { removeWorktree } from "./worktree.ts";
import { analyzeWorktreeSpace, type WorktreeSpaceEntry, type WorktreeSpaceOptions } from "./worktree-space.ts";

export interface CleanupRules {
  minAgeDays: number;
  requireMerged: boolean;
  requireClean: boolean;
  includeSavedSessions: boolean;
}

/** Why a worktree is held, as a stable code the client localizes. */
export type CleanupHoldCode =
  | "main_worktree"
  | "current_worktree"
  | "detached_head"
  | "scan_error"
  | "scan_truncated"
  | "provisioning"
  | "active_session"
  | "saved_session"
  | "dirty"
  | "unmerged"
  | "merge_unknown"
  | "last_commit_unknown"
  | "younger_than"
  | "no_longer_registered";

export interface CleanupHold {
  code: CleanupHoldCode;
  /** Session count for active/saved-session holds. */
  count?: number;
  /** Configured age for younger_than. */
  days?: number;
  /** Human-readable detail for scan_error (the only free-text field). */
  detail?: string;
}

export interface CleanupCandidate {
  path: string;
  branch: string | null;
  bytes: number;
  eligible: boolean;
  holds: CleanupHold[];
}

export interface CleanupPlan {
  id: string;
  repoRoot: string;
  createdAt: string;
  expiresAt: string;
  rulesHash: string;
  planHash: string;
  rules: CleanupRules;
  analysisScannedAt: string;
  candidates: CleanupCandidate[];
  eligibleCount: number;
  reclaimableBytes: number;
}

export interface CleanupApplyResult {
  planId: string;
  removed: Array<{ path: string; bytes: number }>;
  kept: Array<{ path: string; holds: CleanupHold[] }>;
  failed: Array<{ path: string; error: string }>;
  reclaimedBytes: number;
}

export const CLEANUP_PLAN_TTL_MS = 30 * 60 * 1000;

export const DEFAULT_CLEANUP_RULES: CleanupRules = {
  minAgeDays: 30,
  requireMerged: true,
  requireClean: true,
  includeSavedSessions: false,
};

export type WorktreeCleanupErrorCode = "not_found" | "expired" | "hash_mismatch" | "repo_mismatch";

export class WorktreeCleanupError extends Error {
  readonly code: WorktreeCleanupErrorCode;
  constructor(code: WorktreeCleanupErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export function normalizeCleanupRules(input?: Partial<CleanupRules> | null): CleanupRules {
  const minAgeDays = Number(input?.minAgeDays);
  return {
    minAgeDays: Number.isFinite(minAgeDays) && minAgeDays >= 0 ? minAgeDays : DEFAULT_CLEANUP_RULES.minAgeDays,
    requireMerged: input?.requireMerged !== false,
    requireClean: input?.requireClean !== false,
    includeSavedSessions: input?.includeSavedSessions === true,
  };
}

/**
 * Everything that keeps a worktree out of a cleanup, in display order.
 * Fail-safe by design: unknown state holds.
 */
export function cleanupHolds(entry: WorktreeSpaceEntry, rules: CleanupRules, now = Date.now()): CleanupHold[] {
  const holds: CleanupHold[] = [];
  if (entry.isMain) holds.push({ code: "main_worktree" });
  if (entry.isCurrent) holds.push({ code: "current_worktree" });
  if (!entry.branch) holds.push({ code: "detached_head" });
  if (entry.error) holds.push({ code: "scan_error", detail: entry.error });
  if (entry.truncated) holds.push({ code: "scan_truncated" });
  if (entry.provisioning) holds.push({ code: "provisioning" });
  if (entry.activeSessions > 0) holds.push({ code: "active_session", count: entry.activeSessions });
  if (entry.savedSessions > 0 && !rules.includeSavedSessions) {
    holds.push({ code: "saved_session", count: entry.savedSessions });
  }
  if (rules.requireClean && entry.dirty) holds.push({ code: "dirty" });
  if (rules.requireMerged) {
    if (entry.merged === false) holds.push({ code: "unmerged" });
    else if (entry.merged === null) holds.push({ code: "merge_unknown" });
  }
  if (rules.minAgeDays > 0) {
    const last = entry.lastCommitAt ? Date.parse(entry.lastCommitAt) : Number.NaN;
    if (!Number.isFinite(last)) holds.push({ code: "last_commit_unknown" });
    else if (now - last < rules.minAgeDays * 86_400_000) holds.push({ code: "younger_than", days: rules.minAgeDays });
  }
  return holds;
}

function rulesHash(rules: CleanupRules): string {
  return createHash("sha256")
    .update(JSON.stringify([rules.minAgeDays, rules.requireMerged, rules.requireClean, rules.includeSavedSessions]))
    .digest("hex");
}

/** Hash of the facts apply must re-check; display-only fields are excluded. */
export function computeCleanupPlanHash(plan: Pick<CleanupPlan, "repoRoot" | "rules" | "createdAt" | "expiresAt" | "candidates">): string {
  return createHash("sha256")
    .update(JSON.stringify({
      repoRoot: plan.repoRoot,
      rules: plan.rules,
      createdAt: plan.createdAt,
      expiresAt: plan.expiresAt,
      candidates: plan.candidates.map(({ path, bytes, eligible }) => ({ path, bytes, eligible })),
    }))
    .digest("hex");
}

const PLAN_ID_PATTERN = /^plan_[a-f0-9-]{36}$/;

export function cleanupPlanPath(id: string): string | null {
  if (!PLAN_ID_PATTERN.test(id)) return null;
  return join(dataRoot(), "worktree-cleanup", `${id}.json`);
}

async function writePlan(plan: CleanupPlan): Promise<void> {
  const file = cleanupPlanPath(plan.id);
  if (!file) throw new WorktreeCleanupError("not_found", "invalid plan id");
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(plan, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, file);
}

async function readPlan(id: string): Promise<CleanupPlan> {
  const file = cleanupPlanPath(id);
  if (!file) throw new WorktreeCleanupError("not_found", "cleanup plan not found");
  try {
    return JSON.parse(await readFile(file, "utf8")) as CleanupPlan;
  } catch {
    throw new WorktreeCleanupError("not_found", "cleanup plan not found");
  }
}

function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const queues = (globalThis.__piWorktreeCleanupQueues ??= new Map<string, Promise<unknown>>());
  const previous = queues.get(repoRoot) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  const settled = next.catch(() => undefined);
  queues.set(repoRoot, settled);
  void settled.then(() => {
    if (queues.get(repoRoot) === settled) queues.delete(repoRoot);
  });
  return next;
}

declare global {
  var __piWorktreeCleanupQueues: Map<string, Promise<unknown>> | undefined;
}

/** Build a plan without deleting anything. */
export async function previewWorktreeCleanup(args: {
  repoPath: string;
  rules?: Partial<CleanupRules> | null;
  currentCwd?: string;
  activeSessionCwds?: string[];
  provisioningActive?: (worktreePath: string) => boolean;
  sessionsRoot?: string;
  signal?: AbortSignal;
}): Promise<CleanupPlan> {
  const rules = normalizeCleanupRules(args.rules);
  const analysis = await analyzeWorktreeSpace(args.repoPath, {
    currentCwd: args.currentCwd,
    activeSessionCwds: args.activeSessionCwds,
    provisioningActive: args.provisioningActive,
    sessionsRoot: args.sessionsRoot,
    signal: args.signal,
  } satisfies WorktreeSpaceOptions);
  const candidates: CleanupCandidate[] = analysis.worktrees.map((entry) => {
    const holds = cleanupHolds(entry, rules);
    return { path: entry.path, branch: entry.branch, bytes: entry.bytes, eligible: holds.length === 0, holds };
  });
  const eligible = candidates.filter((candidate) => candidate.eligible);
  const createdAt = new Date();
  const plan: CleanupPlan = {
    id: `plan_${randomUUID()}`,
    repoRoot: analysis.repoRoot,
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + CLEANUP_PLAN_TTL_MS).toISOString(),
    rulesHash: rulesHash(rules),
    planHash: "",
    rules,
    analysisScannedAt: analysis.scannedAt,
    candidates,
    eligibleCount: eligible.length,
    reclaimableBytes: eligible.reduce((sum, candidate) => sum + candidate.bytes, 0),
  };
  plan.planHash = computeCleanupPlanHash(plan);
  await writePlan(plan);
  return plan;
}

/**
 * Apply a reviewed plan. Every candidate is re-analyzed and re-held under the
 * repository lock; a mismatch keeps the worktree. The branch is never deleted.
 */
export async function applyWorktreeCleanup(args: {
  repoPath: string;
  planId: string;
  planHash: string;
  currentCwd?: string;
  activeSessionCwds?: string[];
  provisioningActive?: (worktreePath: string) => boolean;
  sessionsRoot?: string;
  signal?: AbortSignal;
}): Promise<CleanupApplyResult> {
  const plan = await readPlan(args.planId);
  if (Date.now() > Date.parse(plan.expiresAt)) {
    throw new WorktreeCleanupError("expired", "the cleanup plan expired; preview again");
  }
  if (plan.planHash !== args.planHash || computeCleanupPlanHash(plan) !== args.planHash) {
    throw new WorktreeCleanupError("hash_mismatch", "the cleanup plan does not match its hash");
  }

  return withRepoLock(plan.repoRoot, async () => {
    const analysis = await analyzeWorktreeSpace(plan.repoRoot, {
      currentCwd: args.currentCwd,
      activeSessionCwds: args.activeSessionCwds,
      provisioningActive: args.provisioningActive,
      sessionsRoot: args.sessionsRoot,
      signal: args.signal,
    });
    if (!samePath(analysis.repoRoot, plan.repoRoot)) {
      throw new WorktreeCleanupError("repo_mismatch", "the repository moved since the plan was made");
    }

    const result: CleanupApplyResult = {
      planId: plan.id,
      removed: [],
      kept: [],
      failed: [],
      reclaimedBytes: 0,
    };
    for (const candidate of plan.candidates) {
      if (!candidate.eligible) continue;
      const fresh = analysis.worktrees.find((entry) => samePath(entry.path, candidate.path));
      if (!fresh) {
        result.kept.push({ path: candidate.path, holds: [{ code: "no_longer_registered" }] });
        continue;
      }
      const holds = cleanupHolds(fresh, plan.rules);
      if (holds.length > 0) {
        result.kept.push({ path: candidate.path, holds });
        continue;
      }
      try {
        await removeWorktree(plan.repoRoot, fresh.path, false);
        result.removed.push({ path: candidate.path, bytes: fresh.bytes });
        result.reclaimedBytes += fresh.bytes;
      } catch (error) {
        result.failed.push({
          path: candidate.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return result;
  });
}
