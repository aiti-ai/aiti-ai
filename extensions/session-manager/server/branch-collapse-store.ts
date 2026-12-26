/**
 * session-manager — session-branch-collapse.json storage (atomic writes).
 * Data dir: ~/.pi/web/data/session-manager/config/ (framework convention).
 *
 * Persisted server-side copy of the sidebar's per-session branch collapse state
 * (a session family's subagent/branch children folded under its root row). The
 * client keeps the live Set in memory and mirrors each toggle here, so the fold
 * state survives reloads and follows the user across browsers/devices.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const FILE_NAME = "session-branch-collapse.json";
/** Upper bound on stored ids: orphans (deleted sessions) are harmless, the cap only guards runaway growth. */
export const MAX_BRANCH_COLLAPSE_IDS = 5000;

export interface BranchCollapseData {
  version: 1;
  collapsed: Record<string, 1>;
}

export function emptyBranchCollapseData(): BranchCollapseData {
  return { version: 1, collapsed: {} };
}

/** Session ids pi writes (UUIDs and external-source variants); same shape as the host's session reader. */
export function isBranchCollapseId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && /^[A-Za-z0-9._-]+$/.test(value);
}

/** Tolerant read: anything malformed counts as nothing stored. */
export function normalizeBranchCollapseData(value: unknown): BranchCollapseData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = (value as { collapsed?: unknown }).collapsed;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const collapsed: Record<string, 1> = {};
  for (const [id, flag] of Object.entries(raw)) {
    if (!isBranchCollapseId(id) || flag !== 1) continue;
    collapsed[id] = 1;
  }
  return { version: 1, collapsed };
}

// mtime cache: the file is tiny (ids only), but a busy sidebar toggles in bursts and
// compile storms made every GET stall on sync reads; an unchanged mtime answers from memory.
const cache = new Map<string, { mtimeMs: number; data: BranchCollapseData }>();

export function invalidateBranchCollapseCache(configDir: string): void {
  cache.delete(configDir);
}

export function branchCollapseFilePath(configDir: string): string {
  return path.join(configDir, FILE_NAME);
}

/** Never throws; missing/malformed → empty (does not rewrite on read). */
export function readBranchCollapseData(configDir: string): BranchCollapseData {
  try {
    const p = branchCollapseFilePath(configDir);
    const st = fs.statSync(p);
    const cached = cache.get(configDir);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.data;
    const parsed = normalizeBranchCollapseData(JSON.parse(fs.readFileSync(p, "utf8")));
    const data = parsed ?? emptyBranchCollapseData();
    cache.set(configDir, { mtimeMs: st.mtimeMs, data });
    return data;
  } catch {
    return emptyBranchCollapseData();
  }
}

/**
 * Merges `ids` into (collapsed=true) or out of (false) the stored set; returns the
 * next data. New ids past the cap are skipped (no push-out), so repeated toggles
 * of already-stored ids keep working even when full.
 */
export function updateBranchCollapseData(
  configDir: string,
  ids: string[],
  collapsed: boolean,
): BranchCollapseData {
  const data = readBranchCollapseData(configDir);
  const collapsedMap = { ...data.collapsed };
  let changed = false;
  for (const id of ids) {
    if (!isBranchCollapseId(id)) continue;
    if (collapsed) {
      if (collapsedMap[id] !== 1) {
        if (Object.keys(collapsedMap).length >= MAX_BRANCH_COLLAPSE_IDS && collapsedMap[id] === undefined) continue;
        collapsedMap[id] = 1;
        changed = true;
      }
    } else if (collapsedMap[id] !== undefined) {
      delete collapsedMap[id];
      changed = true;
    }
  }
  const next: BranchCollapseData = changed
    ? { version: 1, collapsed: collapsedMap }
    : { version: data.version, collapsed: collapsedMap };
  if (changed) writeBranchCollapseData(configDir, next);
  return next;
}

export function writeBranchCollapseData(configDir: string, data: BranchCollapseData): void {
  const p = branchCollapseFilePath(configDir);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, p);
  invalidateBranchCollapseCache(configDir);
}
