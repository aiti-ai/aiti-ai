/**
 * nested-git (client) · detection cache + status helpers for nested git repositories.
 *
 * Pure module (no React, no host imports) so both the vite bundle and node --test can load it.
 * Detection itself lives server-side (POST /nested-git); this file only caches scan results and
 * turns the git-ops engine's dirtyFiles into GitFileStatus rows for the tree badge merge
 * (semantics mirror core lib/git-status.ts classifyGitStatus).
 */

// ── path normalize (local copy of lib.normSlash: keeps this module dependency-free) ──
function normSlash(p?: string) { return p ? p.replace(/\\/g, "/") : p; }

// ── scan cache (TTL, same pattern as lib.entriesCache; keyed by normalized dir) ──
const NESTED_TTL = 5 * 60 * 1000;
const cache = new Map<string, { repos: string[]; ts: number }>();
function pruneNested() { const now = Date.now(); for (const [k, v] of cache) if (now - v.ts > NESTED_TTL) cache.delete(k); }
function nestedKey(dir: string) { return normSlash(dir) || ""; }
export function invalidateNestedRepos(dir?: string) { if (dir) cache.delete(nestedKey(dir)); else cache.clear(); }
/** Synchronous cache read; null when no fresh scan is cached. */
export function peekNestedRepos(dir: string): string[] | null {
  pruneNested();
  return cache.get(nestedKey(dir))?.repos ?? null;
}
/**
 * Whether a tree row is one of the scanned repo dirs. Scan results are slash-normalized,
 * while a row's fullPath keeps the OS separator (Windows), so compare both normalized.
 */
export function isNestedRepo(repos: string[], fullPath: string): boolean {
  const p = normSlash(fullPath);
  return p !== undefined && repos.includes(p);
}
/** Repo dirs (normalized absolute paths) among the direct children of dir; force bypasses the cache. */
export async function fetchNestedRepos(apiUrlFn: (p: string) => string, dir: string, opts?: { force?: boolean }): Promise<string[]> {
  const key = nestedKey(dir);
  pruneNested();
  if (!opts?.force) { const hit = cache.get(key); if (hit) return hit.repos; }
  const r = await fetch(apiUrlFn("/api/extensions/aiti-folder/nested-git"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir }) });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d?.ok) throw new Error((d && d.error) || "HTTP " + r.status);
  // Server paths carry the OS separator: normalize so comparisons against tree fullPath
  // (always "/") hold on Windows too. The engine accepts either form as cwd.
  const repos = (Array.isArray(d.repos) ? d.repos : []).map((e: any) => normSlash(String(e?.path || ""))).filter(Boolean);
  cache.set(key, { repos, ts: Date.now() });
  return repos;
}

// ── xy → status synthesis ──
const CONFLICT_PAIRS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
/** Whether an xy pair (git status porcelain v1) is an unmerged entry. */
export function isConflictXy(xy: string): boolean {
  const pair = (xy || "  ").slice(0, 2).padEnd(2, " ");
  return CONFLICT_PAIRS.has(pair) || pair.includes("U");
}
/** Engine dirtyFiles xy pair → GitFileStatus kind. `!!` (ignored) → null (not surfaced). */
export function statusFromXy(xy: string): { status: string; code: string } | null {
  const pair = (xy || "  ").slice(0, 2).padEnd(2, " ");
  if (pair === "??") return { status: "untracked", code: "U" };
  if (pair === "!!") return null;
  if (isConflictXy(pair)) return { status: "conflict", code: "C" };
  if (pair.includes("D")) return { status: "deleted", code: "D" };
  if (pair.includes("R") || pair.includes("C")) return { status: "renamed", code: "R" };
  if (pair.includes("A")) return { status: "added", code: "A" };
  return { status: "modified", code: "M" };
}
/**
 * Changes-list bucket for a status row: unmerged entries win, then staged (index column
 * non-blank and not `?`), everything else is an unstaged worktree change.
 * Prefers the row's own indexStatus/worktreeStatus (the host status payload always carries
 * them, so a truncated dirtyFiles list cannot misclassify); falls back to the xy pair.
 */
export function changeBucketOf(
  st: { status?: string; indexStatus?: string; worktreeStatus?: string } | null | undefined,
  xy?: string,
): "conflict" | "staged" | "unstaged" {
  if (st && st.status === "conflict") return "conflict";
  const hasPair = !!(st && typeof st.indexStatus === "string" && typeof st.worktreeStatus === "string"
    && st.indexStatus.length === 1 && st.worktreeStatus.length === 1);
  const pair = hasPair ? (st!.indexStatus! + st!.worktreeStatus!).slice(0, 2) : (xy || "").slice(0, 2).padEnd(2, " ");
  if (isConflictXy(pair)) return "conflict";
  return pair[0] !== " " && pair[0] !== "?" ? "staged" : "unstaged";
}
/** Engine refs.dirtyFiles (repo-relative) → absolute GitFileStatus rows for the badge merge. */
export function nestedStatusRows(repoDir: string, dirtyFiles: { xy: string; path: string }[] | undefined | null): any[] {
  const base = normSlash(repoDir) || "";
  if (!base) return [];
  const out: any[] = [];
  for (const f of Array.isArray(dirtyFiles) ? dirtyFiles : []) {
    if (!f || typeof f.path !== "string" || !f.path) continue;
    const st = statusFromXy(f.xy || "");
    if (!st) continue;
    const rel0 = f.path.replace(/\\/g, "/").replace(/^\/+/, "");
    // git may still answer a directory entry (nested repo: -uall cannot recurse into it):
    // keep it one row, but strip the trailing slash so tree/badge/editor paths stay file-shaped.
    const isDirectory = /\/$/.test(rel0);
    const rel = rel0.replace(/\/+$/, "");
    if (!rel) continue;
    out.push({
      filePath: base.replace(/\/+$/, "") + "/" + rel,
      isDirectory,
      ...st,
      indexStatus: (f.xy || " ")[0] || " ",
      worktreeStatus: (f.xy || "  ")[1] || " ",
    });
  }
  return out;
}
