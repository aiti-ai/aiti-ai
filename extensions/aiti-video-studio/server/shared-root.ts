/**
 * shared-root — optional read-only source root shared between sibling projects.
 *
 * Archived multi-locale projects (e.g. videos/<slug>/zh-CN) keep locale-neutral
 * sources once in a sibling shared/ directory instead of duplicating them in
 * every locale. Resolution is read-only: project files always win, shared/ is a
 * read fallback, and every write stays inside the project directory.
 *
 * Shared root discovery order:
 *   1. env AITI_VIDEO_STUDIO_SHARED_ROOT (relative paths resolve against projectDir)
 *   2. <projectDir>/project.json "sharedRoot" (relative to projectDir, or absolute)
 *   3. convention: sibling "../shared" next to the project dir (skipped when it
 *      carries scene.json, i.e. it is itself a project)
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

export const SHARED_ROOT_ENV = "AITI_VIDEO_STUDIO_SHARED_ROOT";
export const SHARED_DIR_NAME = "shared";

export interface SharedReadPath {
  /** Realpath of the file (inside the project dir or the shared root). */
  abs: string;
  /** true when the file came from the shared root. */
  shared: boolean;
}

function realDir(dir: string): string | null {
  try {
    const real = realpathSync(dir);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** Resolve rel inside rootReal and require a regular, non-symlink file that stays inside rootReal. */
function realFileIn(rootReal: string, rel: string): string | null {
  const abs = resolve(rootReal, rel);
  if (!abs.startsWith(rootReal + sep)) return null;
  try {
    if (!existsSync(abs)) return null;
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const real = realpathSync(abs);
    if (!real.startsWith(rootReal + sep)) return null;
    return real;
  } catch {
    return null;
  }
}

/** Validate a project-relative read path (no absolute path, no empty/"."/".." segments). */
export function normalizeProjectRelPath(rel: unknown): string | null {
  let clean = String(rel ?? "").trim().replace(/\\/g, "/");
  while (clean.startsWith("./")) clean = clean.slice(2);
  if (!clean || clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return null;
  if (clean.split("/").some((part) => !part || part === "." || part === "..")) return null;
  return clean;
}

/** Resolve the read-only shared root of a project directory (null when there is none). */
export function resolveSharedRoot(projectDir: string): string | null {
  const projectReal = realDir(String(projectDir || ""));
  if (!projectReal) return null;
  const candidates: Array<{ dir: string; explicit: boolean }> = [];
  const env = String(process.env[SHARED_ROOT_ENV] || "").trim();
  if (env) candidates.push({ dir: isAbsolute(env) ? env : resolve(projectReal, env), explicit: true });
  if (process.env[SHARED_ROOT_ENV] === undefined) {
    try {
      const meta = JSON.parse(readFileSync(join(projectReal, "project.json"), "utf8")) as { sharedRoot?: unknown };
      const raw = typeof meta?.sharedRoot === "string" ? meta.sharedRoot.trim() : "";
      if (raw) candidates.push({ dir: isAbsolute(raw) ? raw : resolve(projectReal, raw), explicit: true });
    } catch { /* no project.json or malformed */ }
  }
  candidates.push({ dir: resolve(projectReal, "..", SHARED_DIR_NAME), explicit: false });
  for (const candidate of candidates) {
    const real = realDir(candidate.dir);
    if (!real || real === projectReal) continue;
    if (!candidate.explicit && existsSync(join(real, "scene.json"))) continue; // a project, not a shared root
    return real;
  }
  return null;
}

/**
 * Resolve a read-only project-relative path: project dir first, then the shared root.
 * `subdir` restricts the path to a top-level directory (e.g. "assets" or "scripts").
 */
export function resolveProjectRead(
  projectDir: string,
  rel: unknown,
  opts: { subdir?: string } = {},
): SharedReadPath | null {
  const clean = normalizeProjectRelPath(rel);
  if (!clean) return null;
  if (opts.subdir && !clean.startsWith(`${opts.subdir.replace(/\/+$/, "")}/`)) return null;
  const projectReal = realDir(String(projectDir || ""));
  if (!projectReal) return null;
  const inProject = realFileIn(projectReal, clean);
  if (inProject) return { abs: inProject, shared: false };
  const sharedRoot = resolveSharedRoot(projectReal);
  if (!sharedRoot) return null;
  const inShared = realFileIn(sharedRoot, clean);
  return inShared ? { abs: inShared, shared: true } : null;
}

/** Absolute path of a readable project-relative file (project first, then shared root). */
export function resolveProjectReadPath(projectDir: string, rel: unknown, opts: { subdir?: string } = {}): string | null {
  return resolveProjectRead(projectDir, rel, opts)?.abs ?? null;
}

/** True when rel exists only in the shared root (the project has no local override). */
export function isSharedOnlyPath(projectDir: string, rel: unknown): boolean {
  const clean = normalizeProjectRelPath(rel);
  if (!clean) return false;
  const projectReal = realDir(String(projectDir || ""));
  if (!projectReal) return false;
  if (realFileIn(projectReal, clean)) return false;
  const sharedRoot = resolveSharedRoot(projectReal);
  return !!sharedRoot && realFileIn(sharedRoot, clean) !== null;
}

/** Regular files of one top-level subdirectory (e.g. "assets") in the shared root, as project-relative paths. */
export function listSharedFiles(projectDir: string, subdir: string): Array<{ path: string; abs: string; size: number; mtimeMs: number }> {
  const sharedRoot = resolveSharedRoot(projectDir);
  if (!sharedRoot) return [];
  const base = join(sharedRoot, subdir);
  if (!realDir(base)) return [];
  const rows: Array<{ path: string; abs: string; size: number; mtimeMs: number }> = [];
  const visit = (dir: string, relDir: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const abs = join(dir, ent.name);
      let lst;
      try { lst = lstatSync(abs); } catch { continue; }
      if (lst.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (lst.isDirectory()) { visit(abs, rel); continue; }
      if (!lst.isFile()) continue;
      const st = statSync(abs);
      rows.push({ path: `${subdir}/${rel}`, abs, size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  visit(base, "");
  return rows;
}
