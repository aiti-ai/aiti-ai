/**
 * Watch-list adapter (plan §6.2): aiti-git-trace owns the project's watch list;
 * aiti-codehub only reads it (service first) and scans sibling repos for UI
 * suggestions. Degraded mode (trace absent) keeps rule resolution working —
 * only the batch-hook / list surface disappears.
 */
import { existsSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { getServices } from "./runtime.ts";

export interface WatchRepo {
  path: string;
  repoRoot: string | null;
  origin?: string;
  kind?: string;
}

export interface WatchList {
  available: boolean;
  repos: WatchRepo[];
  reason?: string;
}

interface WatchService {
  list?: (cwd: string) => unknown;
  add?: (cwd: string, path: string) => unknown;
  remove?: (cwd: string, path: string) => unknown;
}

function watchService(): WatchService | null {
  const svc = getServices()?.get?.("aiti-git-trace.watch") as WatchService | undefined;
  return svc && typeof svc === "object" ? svc : null;
}

/** Normalize whatever the trace service returns into WatchRepo[]. */
function normalizeRepos(raw: unknown): WatchRepo[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { paths?: unknown }).paths)
      ? (raw as { paths: unknown[] }).paths
      : [];
  const out: WatchRepo[] = [];
  for (const p of arr) {
    if (!p || typeof p !== "object") continue;
    const o = p as Record<string, unknown>;
    const path = String(o.path || "");
    if (!path) continue;
    out.push({
      path,
      repoRoot: typeof o.repoRoot === "string" && o.repoRoot ? o.repoRoot : null,
      origin: typeof o.origin === "string" ? o.origin : undefined,
      kind: typeof o.kind === "string" ? o.kind : undefined,
    });
  }
  return out;
}

export function watchList(cwd: string): WatchList {
  const svc = watchService();
  if (!svc?.list) return { available: false, repos: [], reason: "aiti-git-trace.watch service unavailable" };
  try {
    return { available: true, repos: normalizeRepos(svc.list(cwd)) };
  } catch (e) {
    return { available: false, repos: [], reason: e instanceof Error ? e.message : String(e) };
  }
}

export function watchAdd(cwd: string, path: string): { ok: boolean; reason?: string } {
  const svc = watchService();
  if (!svc?.add) return { ok: false, reason: "aiti-git-trace.watch service unavailable" };
  try {
    svc.add(cwd, path);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

export function watchRemove(cwd: string, path: string): { ok: boolean; reason?: string } {
  const svc = watchService();
  if (!svc?.remove) return { ok: false, reason: "aiti-git-trace.watch service unavailable" };
  try {
    svc.remove(cwd, path);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Direct-child repo scan (plan §7.2): one level, `.git` dir OR file (worktree),
 * no recursion, no symlink following. Suggestions only — never auto-added.
 */
export function scanDirectChildRepos(root: string): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return out;
  }
  for (const name of names) {
    const child = join(root, name);
    let st;
    try {
      st = lstatSync(child);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    if (existsSync(join(child, ".git", "HEAD")) || existsSync(join(child, ".git"))) out.push(child);
    if (out.length >= 200) break;
  }
  return out.sort();
}
