/**
 * workspaces — multi-folder registry for video projects.
 *
 * Design:
 *   - A workspace is an absolute folder the user opens.
 *   - A project is an immediate child directory containing scene.json (marker).
 *   - Two levels only: workspace → project (never recursive).
 *   - The managed workspace (<stateDir>/video-studio) always exists and keeps
 *     legacy projects; it is a system row and does not consume the user limit.
 *   - At most MAX_UNPINNED user workspaces may be unpinned; pinned rows bypass
 *     the limit. The current pi-web cwd is auto-added once when first seen.
 *
 * Project keys:
 *   managed project          -> "<raw-id>"          (backward compatible)
 *   external workspace proj  -> "<workspace-id>/<raw-id>"
 * Raw directory names never contain "/", so the first slash is unambiguous.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { listProjectsAt, isSafeProjectDirName, type ProjectRow } from "./store.ts";

export const MAX_UNPINNED = 3;

export interface WorkspaceInfo {
  id: string;
  name: string;
  path: string;
  pinned: boolean;
  system: boolean;
  available: boolean;
  projectCount: number;
  addedAt: number;
}

export interface ProjectInfo extends ProjectRow {
  /** project key used by every API call */
  id: string;
  /** raw directory name (display) */
  dirId: string;
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  dir: string;
}

interface StoredWorkspace {
  id: string;
  name: string;
  path: string;
  pinned: boolean;
  addedAt: number;
  /** Auto-added from the current pi-web cwd (removal remembers the dismissal). */
  auto?: boolean;
}

interface ConfigFile { version: 1; workspaces: StoredWorkspace[]; dismissed?: string[] }

let cfgDir = "";
let managedPath = "";
let configPath = "";
let external: StoredWorkspace[] = [];
let dismissed: string[] = [];
let loaded = false;

function normalizePath(input: string): string {
  let p = String(input || "").trim();
  if (!p) throw new Error("workspace path required");
  if (p === "~" || p.startsWith("~/")) p = join(homedir(), p.slice(1));
  if (!isAbsolute(p)) throw new Error("workspace path must be absolute");
  p = resolve(p);
  let st;
  try { st = statSync(p); } catch { throw new Error(`workspace path does not exist: ${p}`); }
  if (!st.isDirectory()) throw new Error(`workspace path is not a directory: ${p}`);
  return realpathSync(p);
}

function save(): void {
  if (!configPath) return;
  mkdirSync(cfgDir, { recursive: true });
  const tmp = `${configPath}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ version: 1, workspaces: external, dismissed } satisfies ConfigFile, null, 2), "utf8");
  renameSync(tmp, configPath);
}

/**
 * Over-broad roots that must NOT be auto-registered just because a scene.json
 * sits under them: the user's home directory, any ancestor of home, and
 * filesystem/drive roots. Opening ~/Downloads/scene.json yields workspace=~
 * — registering that would turn every home subdirectory into a "project".
 */
export function isBroadWorkspaceRoot(inputPath: string): boolean {
  let dir: string;
  try { dir = normalizePath(inputPath); } catch { return false; }
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const target = norm(dir);
  let home: string | null = null;
  try { home = norm(realpathSync(homedir())); } catch { home = null; }
  if (home) {
    if (target === home) return true;
    const prefix = target.endsWith(sep) ? target : `${target}${sep}`;
    if (home.startsWith(prefix)) return true;
  }
  return norm(dirname(dir)) === target;
}

export function initWorkspaces(opts: { configDir: string; stateDir: string }): void {
  cfgDir = opts.configDir;
  managedPath = join(opts.stateDir, "video-studio");
  configPath = join(cfgDir, "workspaces.json");
  external = [];
  dismissed = [];
  loaded = true;
  try { mkdirSync(managedPath, { recursive: true }); } catch { /* surface later */ }
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<ConfigFile>;
    if (Array.isArray(raw?.workspaces)) {
      for (const w of raw.workspaces) {
        if (!w || typeof w !== "object") continue;
        const id = String((w as any).id || "").trim();
        const path = String((w as any).path || "").trim();
        if (!/^w-[a-f0-9]{8,16}$/.test(id) || !path || !isAbsolute(path)) continue;
        if (external.some((x) => x.id === id || x.path === path)) continue;
        external.push({
          id,
          name: String((w as any).name || basename(path)).slice(0, 80),
          path,
          pinned: (w as any).pinned === true,
          addedAt: Number((w as any).addedAt) || Date.now(),
          auto: (w as any).auto === true,
        });
      }
      if (Array.isArray((raw as any).dismissed)) dismissed = (raw as any).dismissed.filter((p: unknown) => typeof p === "string").slice(0, 50);
    }
  } catch { /* first run / corrupt config: start with managed only */ }
}

function ensureLoaded(): void {
  if (!loaded) throw new Error("workspaces not initialized");
}

function allExternal(): StoredWorkspace[] {
  return [...external].sort((a, b) => (a.pinned === b.pinned ? a.addedAt - b.addedAt : a.pinned ? -1 : 1));
}

function workspaceInfo(w: StoredWorkspace & { system?: boolean }): WorkspaceInfo {
  const available = (() => { try { return statSync(w.path).isDirectory(); } catch { return false; } })();
  let projectCount = 0;
  if (available) { try { projectCount = listProjectsAt(w.path).length; } catch { /* unreadable */ } }
  return {
    id: w.id, name: w.name, path: w.path,
    pinned: w.pinned, system: w.system === true,
    available, projectCount, addedAt: w.addedAt,
  };
}

export function managedWorkspace(): WorkspaceInfo {
  ensureLoaded();
  return workspaceInfo({ id: "managed", name: "Video Studio", path: managedPath, pinned: true, addedAt: 0, system: true });
}

export function listWorkspaces(): WorkspaceInfo[] {
  ensureLoaded();
  return [managedWorkspace(), ...allExternal().map(workspaceInfo)];
}

export function getWorkspace(id: string): WorkspaceInfo | null {
  ensureLoaded();
  if (id === "managed") return managedWorkspace();
  const w = external.find((x) => x.id === id);
  return w ? workspaceInfo(w) : null;
}

/** Find an already-registered workspace by its directory path (managed or external); null when unknown. */
export function findWorkspaceByPath(inputPath: string): WorkspaceInfo | null {
  ensureLoaded();
  let path: string;
  try { path = normalizePath(inputPath); } catch { return null; }
  if (path === realpathSync(managedPath)) return managedWorkspace();
  const w = external.find((x) => x.path === path);
  return w ? workspaceInfo(w) : null;
}

function externalUnpinned(): StoredWorkspace[] {
  return external.filter((w) => !w.pinned);
}

export function addWorkspace(inputPath: string, name?: string, pinned = false, auto = false): WorkspaceInfo {
  ensureLoaded();
  const path = normalizePath(inputPath);
  if (path === realpathSync(managedPath)) return managedWorkspace();
  const existing = external.find((w) => w.path === path);
  if (existing) return workspaceInfo(existing);
  if (!pinned && externalUnpinned().length >= MAX_UNPINNED) {
    const names = externalUnpinned().map((w) => w.name).join(", ");
    throw new Error(`at most ${MAX_UNPINNED} unpinned workspaces (${names}); pin one or remove one first`);
  }
  let id = `w-${createHash("sha1").update(path).digest("hex").slice(0, 8)}`;
  while (external.some((w) => w.id === id)) id = `w-${createHash("sha1").update(`${path}:${Date.now()}`).digest("hex").slice(0, 10)}`;
  const w: StoredWorkspace = {
    id, path,
    name: String(name || basename(path) || path).trim().slice(0, 80),
    pinned: pinned === true,
    addedAt: Date.now(),
    auto: auto === true,
  };
  external.push(w);
  dismissed = dismissed.filter((p) => p !== path);
  save();
  return workspaceInfo(w);
}

export function updateWorkspace(id: string, patch: { pinned?: boolean; name?: string }): WorkspaceInfo {
  ensureLoaded();
  const w = external.find((x) => x.id === id);
  if (!w) throw new Error("workspace not found (the managed workspace cannot be edited)");
  if (patch.pinned === false && w.pinned && externalUnpinned().length >= MAX_UNPINNED) {
    throw new Error(`at most ${MAX_UNPINNED} unpinned workspaces; remove one before unpinning this one`);
  }
  if (patch.pinned !== undefined) w.pinned = patch.pinned === true;
  if (patch.name !== undefined) {
    const name = String(patch.name).trim();
    if (!name) throw new Error("workspace name must not be empty");
    w.name = name.slice(0, 80);
  }
  save();
  return workspaceInfo(w);
}

export function removeWorkspace(id: string): { removed: boolean } {
  ensureLoaded();
  if (id === "managed") throw new Error("the managed workspace cannot be removed");
  const before = external.length;
  const removed = external.find((w) => w.id === id);
  external = external.filter((w) => w.id !== id);
  if (external.length === before) return { removed: false };
  if (removed?.auto) dismissed = [removed.path, ...dismissed.filter((p) => p !== removed.path)].slice(0, 50);
  save();
  return { removed: true };
}

/** Add the current pi-web cwd once (if it fits under the unpinned limit). */
export function ensureCurrentWorkspace(cwd?: string | null): { workspace: WorkspaceInfo | null; notice?: string } {
  ensureLoaded();
  const raw = String(cwd || "").trim();
  if (!raw) return { workspace: null };
  let path: string;
  try { path = normalizePath(raw); } catch { return { workspace: null, notice: `current workspace not open: ${raw}` }; }
  if (path === realpathSync(managedPath)) return { workspace: null };
  if (dismissed.includes(path)) return { workspace: null };
  const existing = external.find((w) => w.path === path);
  if (existing) return { workspace: workspaceInfo(existing) };
  try {
    const w = addWorkspace(path, basename(path), false, true);
    return { workspace: w };
  } catch (e) {
    return { workspace: null, notice: String((e as Error).message || e) };
  }
}

export function projectKey(workspaceId: string, dirId: string): string {
  return workspaceId === "managed" ? dirId : `${workspaceId}/${dirId}`;
}

export function parseProjectKey(key: string): { workspaceId: string; dirId: string } | null {
  const s = String(key || "");
  if (!s) return null;
  const slash = s.indexOf("/");
  if (slash < 0) return isSafeProjectDirName(s) ? { workspaceId: "managed", dirId: s } : null;
  const workspaceId = s.slice(0, slash);
  const dirId = s.slice(slash + 1);
  if (!/^w-[a-f0-9]{8,16}$/.test(workspaceId) || !isSafeProjectDirName(dirId)) return null;
  return { workspaceId, dirId };
}

export interface ResolvedProject {
  key: string;
  workspace: WorkspaceInfo;
  dirId: string;
  dir: string;
}

export function resolveProject(key: string): ResolvedProject | null {
  ensureLoaded();
  const parsed = parseProjectKey(key);
  if (!parsed) return null;
  const ws = getWorkspace(parsed.workspaceId);
  if (!ws || !ws.available) return null;
  return { key: projectKey(ws.id, parsed.dirId), workspace: ws, dirId: parsed.dirId, dir: join(ws.path, parsed.dirId) };
}

export function requireProject(key: string): ResolvedProject {
  const p = resolveProject(key);
  if (!p) throw new Error(`project not found: ${key}`);
  if (!existsSync(join(p.dir, "scene.json"))) throw new Error(`project not found: ${key} (missing scene.json)`);
  return p;
}

export function listProjectsInWorkspace(workspaceId: string): ProjectInfo[] {
  ensureLoaded();
  const ws = getWorkspace(workspaceId);
  if (!ws || !ws.available) return [];
  return listProjectsAt(ws.path).map((row) => ({
    ...row,
    id: projectKey(ws.id, row.id),
    dirId: row.id,
    workspaceId: ws.id,
    workspaceName: ws.name,
    workspacePath: ws.path,
    dir: join(ws.path, row.id),
  }));
}

export function listAllProjects(): ProjectInfo[] {
  ensureLoaded();
  return listWorkspaces().flatMap((w) => listProjectsInWorkspace(w.id));
}
