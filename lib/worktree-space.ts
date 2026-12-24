/**
 * Read-only disk and state analysis for a repository's worktrees.
 *
 * The scan is bounded (entries and bytes), never follows symlinks (so a shared
 * node_modules is counted once at its real location), and reports truncation
 * instead of pretending a partial number is exact.
 */
import { lstat, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { defaultAgentDir } from "./pi-agent-dir.ts";
import { listWorktrees, runGit } from "./worktree.ts";

export interface WorktreeSpaceItem {
  name: string;
  bytes: number;
  entries: number;
}

export interface WorktreeSpaceEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
  isCurrent: boolean;
  bytes: number;
  entries: number;
  topLevel: WorktreeSpaceItem[];
  omittedTopLevelCount: number;
  omittedTopLevelBytes: number;
  lastCommitAt: string | null;
  dirty: boolean;
  merged: boolean | null;
  savedSessions: number;
  activeSessions: number;
  provisioning: boolean;
  error?: string;
  truncated?: boolean;
}

export interface WorktreeSpaceAnalysis {
  scannedAt: string;
  repoRoot: string;
  totalBytes: number;
  worktreeCount: number;
  scannedWorktreeCount: number;
  unavailableWorktreeCount: number;
  truncated: boolean;
  worktrees: WorktreeSpaceEntry[];
}

export interface WorktreeSpaceOptions {
  currentCwd?: string;
  activeSessionCwds?: string[];
  provisioningActive?: (worktreePath: string) => boolean;
  sessionsRoot?: string;
  signal?: AbortSignal;
}

const DEFAULT_MAX_ENTRIES = 300_000;
const DEFAULT_MAX_BYTES = 100 * 1024 ** 3;
const TOP_LEVEL_LIMIT = 20;

function numberFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** True when `child` is `parent` or below it (lexical, resolved). */
export function isPathInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !rel.includes(`..${sep}`));
}

/** pi encodes a session's cwd into its directory name (see scripts/migrate-session-dirs.mjs). */
export function encodeSessionDir(cwd: string): string {
  return "--" + String(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
}

async function countSavedSessions(sessionsRoot: string, worktreePath: string): Promise<number> {
  const dir = join(sessionsRoot, encodeSessionDir(worktreePath));
  if (!existsSync(dir)) return 0;
  try {
    const children = await readdir(dir, { withFileTypes: true });
    return children.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).length;
  } catch {
    return 0;
  }
}

interface TreeScan {
  bytes: number;
  entries: number;
  top: Map<string, { bytes: number; entries: number }>;
  truncated: boolean;
  error?: string;
}

async function scanTree(
  root: string,
  limits: { maxEntries: number; maxBytes: number },
  signal?: AbortSignal,
): Promise<TreeScan> {
  const top = new Map<string, { bytes: number; entries: number }>();
  let bytes = 0;
  let entries = 0;
  let truncated = false;
  let error: string | undefined;
  const stack: Array<{ path: string; name: string; top: string }> = [{ path: root, name: "", top: "" }];

  while (stack.length > 0) {
    if (signal?.aborted) {
      truncated = true;
      break;
    }
    if (entries >= limits.maxEntries || bytes >= limits.maxBytes) {
      truncated = true;
      break;
    }
    const current = stack.pop()!;
    let info;
    try {
      info = await lstat(current.path);
    } catch (cause) {
      error ??= cause instanceof Error ? cause.message : String(cause);
      continue;
    }
    // Never follow links: shared dependencies count where they really live.
    if (info.isSymbolicLink()) {
      entries += 1;
      if (current.top) {
        const bucket = top.get(current.top) ?? { bytes: 0, entries: 0 };
        bucket.entries += 1;
        top.set(current.top, bucket);
      }
      continue;
    }
    if (info.isDirectory()) {
      if (current.name === ".git") continue;
      entries += 1;
      if (current.top) {
        const bucket = top.get(current.top) ?? { bytes: 0, entries: 0 };
        bucket.entries += 1;
        top.set(current.top, bucket);
      }
      let children: string[];
      try {
        children = await readdir(current.path);
      } catch (cause) {
        error ??= cause instanceof Error ? cause.message : String(cause);
        continue;
      }
      for (const child of children) {
        stack.push({
          path: join(current.path, child),
          name: child,
          top: current.top || child,
        });
      }
      continue;
    }
    if (info.isFile()) {
      bytes += info.size;
      entries += 1;
      const bucket = top.get(current.top) ?? { bytes: 0, entries: 0 };
      bucket.bytes += info.size;
      bucket.entries += 1;
      top.set(current.top, bucket);
    }
  }

  return { bytes, entries, top, truncated, ...(error ? { error } : {}) };
}

async function resolveBaseRef(repoPath: string): Promise<string | null> {
  try {
    const head = (await runGit(repoPath, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])).trim();
    if (head) return head;
  } catch {
    // no origin/HEAD: fall back to common local names
  }
  for (const candidate of ["refs/heads/main", "refs/heads/master"]) {
    try {
      await runGit(repoPath, ["rev-parse", "--verify", "--quiet", candidate]);
      return candidate;
    } catch {
      // try the next one
    }
  }
  return null;
}

async function isMerged(worktreePath: string, branch: string | null, baseRef: string | null): Promise<boolean | null> {
  if (!branch || !baseRef) return null;
  try {
    await runGit(worktreePath, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, baseRef]);
    return true;
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code === 1) return false;
    return null;
  }
}

/** Analyze one repository's worktrees. Never writes. */
export async function analyzeWorktreeSpace(
  repoPath: string,
  options: WorktreeSpaceOptions = {},
): Promise<WorktreeSpaceAnalysis> {
  const worktrees = await listWorktrees(repoPath);
  const sessionsRoot = options.sessionsRoot ?? join(defaultAgentDir(), "sessions");
  const activeSessionCwds = options.activeSessionCwds ?? [];
  const maxEntries = numberFromEnv("PI_WEB_WORKTREE_SPACE_MAX_ENTRIES", DEFAULT_MAX_ENTRIES);
  const maxBytes = numberFromEnv("PI_WEB_WORKTREE_SPACE_MAX_BYTES", DEFAULT_MAX_BYTES);
  const baseRef = await resolveBaseRef(worktrees.find((worktree) => worktree.isMain)?.path ?? repoPath);

  let totalBytes = 0;
  let scanned = 0;
  let unavailable = 0;
  let anyTruncated = false;
  const entries: WorktreeSpaceEntry[] = [];

  for (const worktree of worktrees) {
    const scan = await scanTree(worktree.path, { maxEntries, maxBytes: maxBytes - totalBytes }, options.signal);
    totalBytes += scan.bytes;
    if (scan.error) unavailable += 1;
    else scanned += 1;
    if (scan.truncated) anyTruncated = true;

    const sortedTop = [...scan.top.entries()]
      .map(([name, value]) => ({ name, bytes: value.bytes, entries: value.entries }))
      .sort((left, right) => right.bytes - left.bytes || right.entries - left.entries);
    const topLevel = sortedTop.slice(0, TOP_LEVEL_LIMIT);
    const omitted = sortedTop.slice(TOP_LEVEL_LIMIT);

    let dirty = false;
    try {
      dirty = (await runGit(worktree.path, ["status", "--porcelain"])).trim().length > 0;
    } catch {
      dirty = true; // unreadable state is never a cleanup candidate
    }
    let lastCommitAt: string | null = null;
    try {
      lastCommitAt = (await runGit(worktree.path, ["log", "-1", "--format=%cI", worktree.branch ?? "HEAD"])).trim() || null;
    } catch {
      lastCommitAt = null;
    }

    entries.push({
      path: worktree.path,
      branch: worktree.branch,
      isMain: worktree.isMain,
      isCurrent: options.currentCwd ? isPathInside(worktree.path, options.currentCwd) : false,
      bytes: scan.bytes,
      entries: scan.entries,
      topLevel,
      omittedTopLevelCount: omitted.length,
      omittedTopLevelBytes: omitted.reduce((sum, item) => sum + item.bytes, 0),
      lastCommitAt,
      dirty,
      merged: await isMerged(worktree.path, worktree.branch, baseRef),
      savedSessions: await countSavedSessions(sessionsRoot, worktree.path),
      activeSessions: activeSessionCwds.filter((cwd) => isPathInside(worktree.path, cwd)).length,
      provisioning: options.provisioningActive?.(worktree.path) ?? false,
      ...(scan.error ? { error: scan.error } : {}),
      ...(scan.truncated ? { truncated: true } : {}),
    });
  }

  return {
    scannedAt: new Date().toISOString(),
    repoRoot: worktrees.find((worktree) => worktree.isMain)?.path ?? repoPath,
    totalBytes,
    worktreeCount: worktrees.length,
    scannedWorktreeCount: scanned,
    unavailableWorktreeCount: unavailable,
    truncated: anyTruncated,
    worktrees: entries,
  };
}
