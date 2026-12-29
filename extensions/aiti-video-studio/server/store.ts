/**
 * store — project/run layout on disk + scene.json read/write.
 *
 * Layout (extension data contract: scene/archive → stateDir, tts cache → cacheDir):
 *   <stateDir>/video-studio/<projectId>/scene.json
 *   <stateDir>/video-studio/<projectId>/auth/<file>          (storage states)
 *   <stateDir>/video-studio/<projectId>/runs/<runId>/        (raw.webm, shots/, narration-XX.mp3, timeline.json, final.mp4/srt, meta.json)
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultScene, validateScene, SCENE_FORMAT, type DemoScene } from "./scene.ts";
import { sceneForTemplate } from "./templates.ts";
import { normalizeSceneInput } from "./argo-compat.ts";
import { PACING_PRESETS, type PacingPreset } from "../shared/pacing.ts";
import { DEFAULT_BASE_LANGUAGE } from "../shared/languages.ts";

export function studioRoot(stateDir: string): string {
  return join(stateDir, "video-studio");
}

export function projectDir(stateDir: string, id: string): string {
  if (!isValidProjectId(String(id))) throw new Error(`invalid project id: ${JSON.stringify(id)}`);
  return join(studioRoot(stateDir), id);
}

/** Slugify a display name into a project id ([a-z0-9-]). */
export function slugify(name: string): string {
  const s = String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || "demo";
}

export interface ProjectRow {
  id: string;
  name: string;
  updatedAt: number;
  runs: number;
  /** target host from scene.json (sidebar display). */
  target?: string;
  /** last run summary (sidebar status). */
  lastRun?: { runId: string; startedAt: number; hasMp4: boolean; formats: string[] } | null;
  /** absolute project directory (multi-workspace). */
  dir?: string;
}

export function listProjects(stateDir: string): ProjectRow[] {
  const root = studioRoot(stateDir);
  if (!existsSync(root)) return [];
  const out: ProjectRow[] = [];
  for (const id of readdirSync(root)) {
    if (!isValidProjectId(id)) continue; // ignore stray/invalid dirs
    const dir = join(root, id);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const scenePath = join(dir, "scene.json");
    if (!existsSync(scenePath)) continue;
    let name = id;
    try { name = (JSON.parse(readFileSync(scenePath, "utf8")) as { name?: string })?.name || id; } catch { /* broken scene */ }
    let runs = 0;
    try { runs = readdirSync(join(dir, "runs")).filter((r) => statSync(join(dir, "runs", r), { throwIfNoEntry: false })?.isDirectory()).length; } catch { /* no runs yet */ }
    let updatedAt = 0;
    try { updatedAt = statSync(scenePath).mtimeMs; } catch { /* ignore */ }
    let target: string | undefined;
    try {
      const u = new URL(String((JSON.parse(readFileSync(scenePath, "utf8")) as { target?: { url?: string } })?.target?.url || ""));
      target = u.host;
    } catch { /* broken/relative target */ }
    const runsList = listRuns(dir);
    out.push({ id, name, updatedAt, runs, target, lastRun: runsList[0] ? { runId: runsList[0].runId, startedAt: runsList[0].startedAt, hasMp4: runsList[0].hasMp4, formats: runsList[0].formats } : null });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export function createProject(stateDir: string, name: string, pacingPreset: PacingPreset = "natural", language: string = DEFAULT_BASE_LANGUAGE): { id: string; dir: string } {
  const base = slugify(name);
  let id = base;
  const root = studioRoot(stateDir);
  let n = 2;
  while (existsSync(join(root, id))) id = `${base.slice(0, 36)}-${n++}`;
  mkdirSync(join(root, id, "runs"), { recursive: true });
  mkdirSync(join(root, id, "auth"), { recursive: true });
  mkdirSync(join(root, id, "scripts"), { recursive: true });
  mkdirSync(join(root, id, "assets"), { recursive: true });
  writeFileSync(join(root, id, "scene.json"), JSON.stringify(defaultScene(name, PACING_PRESETS[pacingPreset], language), null, 2), "utf8");
  return { id, dir: join(root, id) };
}

/** Resolve a scene file name inside a project dir. Any *.json basename is allowed
 *  (multi-variant scenes: scene.json, scene-e2e.json, demo-full.json, ...);
 *  path traversal / non-json / overly long names are rejected. */
export function resolveSceneFile(dir: string, file?: string): string {
  const name = (file || "scene.json").trim();
  if (!name.endsWith(".json")) throw new Error(`scene file must end with .json (got "${name}")`);
  if (name.includes("/") || name.includes("\\") || name.includes("..") || name.length > 120) {
    throw new Error(`scene file must be a plain .json basename (got "${name}")`);
  }
  return join(dir, name);
}

export function readSceneFile(dir: string, file?: string): unknown {
  const p = resolveSceneFile(dir, file);
  if (!existsSync(p)) throw new Error(`${file || "scene.json"} not found in ${dir}`);
  return JSON.parse(readFileSync(p, "utf8"));
}

export function writeSceneFile(dir: string, rawRaw: unknown): { errors: string[]; warnings: string[] } {
  // accept Argo scenes manifests dropped in as scene.json (normalized before writing)
  const conv = normalizeSceneInput(rawRaw);
  const scene = withSceneFormat(conv.scene);
  const v = validateScene(scene);
  if (!v.ok) throw new Error("scene invalid: " + v.errors.join("; "));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "scene.json"), JSON.stringify(scene, null, 2), "utf8");
  return { errors: [], warnings: [...conv.warnings, ...v.warnings] };
}

/** Ensure newly written scenes carry the P1b type marker; legacy inputs stay readable. */
function withSceneFormat(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  if (obj.aitiFormat !== undefined && obj.aitiFormat !== null && obj.aitiFormat !== "") return obj;
  return { aitiFormat: SCENE_FORMAT, ...obj };
}

export function loadValidatedScene(dir: string, file?: string, opts?: { checksMode?: "on" | "off" }): DemoScene {
  const conv = normalizeSceneInput(readSceneFile(dir, file));
  const v = validateScene(conv.scene, opts);
  if (!v.ok || !v.scene) throw new Error("scene.json invalid: " + v.errors.join("; "));
  return v.scene;
}

export interface RunRow {
  runId: string;
  hasVideo: boolean;      // raw.webm or raw.mp4
  hasMp4: boolean;        // final.mp4
  hasTimeline: boolean;
  hasVtt: boolean;
  hasReport: boolean;
  hasWaveform: boolean;
  formats: string[];      // extra export formats present (final-9x16.mp4 / final-1x1.mp4 / final.gif)
  language?: string | null;
  startedAt: number;
}

const EXTRA_FORMATS: Array<{ file: string; label: string }> = [
  { file: "final-9x16.mp4", label: "9:16" },
  { file: "final-1x1.mp4", label: "1:1" },
  { file: "final.gif", label: "gif" },
];

export function listRuns(dir: string): RunRow[] {
  const runsDir = join(dir, "runs");
  if (!existsSync(runsDir)) return [];
  const rows: RunRow[] = [];
  for (const runId of readdirSync(runsDir)) {
    const rd = join(runsDir, runId);
    if (!statSync(rd, { throwIfNoEntry: false })?.isDirectory()) continue;
    let language: string | null = null;
    try { language = JSON.parse(readFileSync(join(rd, "meta.json"), "utf8")).language ?? null; } catch { /* old/partial run */ }
    rows.push({
      runId,
      language,
      hasVideo: existsSync(join(rd, "raw.webm")) || existsSync(join(rd, "raw.mp4")),
      hasMp4: existsSync(join(rd, "final.mp4")),
      hasTimeline: existsSync(join(rd, "timeline.json")),
      hasVtt: existsSync(join(rd, "final.vtt")),
      hasReport: existsSync(join(rd, "report.md")),
      hasWaveform: existsSync(join(rd, "waveform.png")),
      formats: EXTRA_FORMATS.filter((f) => existsSync(join(rd, f.file))).map((f) => f.label),
      startedAt: statSync(rd).mtimeMs,
    });
  }
  return rows.sort((a, b) => b.runId.localeCompare(a.runId));
}

export function latestRunId(dir: string): string | null {
  const runs = listRuns(dir);
  return runs[0]?.runId ?? null;
}

/** Path-safe run id lookup (no traversal): only plain run-dir names accepted. */
export function resolveRunDir(dir: string, runId: string): string | null {
  const id = String(runId);
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
  const p = join(dir, "runs", id);
  if (!statSync(p, { throwIfNoEntry: false })?.isDirectory()) return null;
  return p;
}


// ── project management (rename / duplicate / system trash / templates) ───────

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function isValidProjectId(id: string): boolean {
  return SLUG_RE.test(String(id));
}

/** Rename the display name and/or the directory id. Returns the final id. */
export function renameProject(stateDir: string, id: string, opts: { name?: string; newId?: string }): { id: string; name: string } {
  const root = studioRoot(stateDir);
  const src = projectDir(stateDir, id);
  if (!existsSync(join(src, "scene.json"))) throw new Error(`project not found: ${id}`);
  let finalId = id;
  if (opts.newId !== undefined && opts.newId !== id) {
    const next = String(opts.newId).trim();
    if (!isValidProjectId(next)) throw new Error("newId must match [a-z0-9][a-z0-9-]{0,39}");
    const dest = join(root, next);
    if (existsSync(dest)) throw new Error(`project id already exists: ${next}`);
    renameSync(src, dest);
    finalId = next;
  }
  if (opts.name !== undefined) {
    const name = String(opts.name).trim();
    if (!name) throw new Error("name must not be empty");
    const scenePath = join(root, finalId, "scene.json");
    const raw = JSON.parse(readFileSync(scenePath, "utf8")) as Record<string, unknown>;
    raw.name = name;
    writeFileSync(scenePath, JSON.stringify(withSceneFormat(raw), null, 2), "utf8");
  }
  const scene = JSON.parse(readFileSync(join(root, finalId, "scene.json"), "utf8")) as { name?: string };
  return { id: finalId, name: String(scene.name || finalId) };
}

/** Copy scene + project-local dependencies (auth/assets/blocks), never runs. */
export function duplicateProject(stateDir: string, id: string, name?: string): { id: string; name: string } {
  const root = studioRoot(stateDir);
  const src = projectDir(stateDir, id);
  if (!existsSync(join(src, "scene.json"))) throw new Error(`project not found: ${id}`);
  const raw = JSON.parse(readFileSync(join(src, "scene.json"), "utf8")) as { name?: string };
  const display = String(name || `${raw.name || id} copy`);
  let nextId = slugify(display);
  let n = 2;
  while (existsSync(join(root, nextId))) nextId = `${slugify(display).slice(0, 36)}-${n++}`;
  const dest = join(root, nextId);
  mkdirSync(dest, { recursive: true });
  const scene = JSON.parse(JSON.stringify(raw)) as { name?: string };
  scene.name = display;
  writeFileSync(join(dest, "scene.json"), JSON.stringify(withSceneFormat(scene), null, 2), "utf8");
  for (const dir of ["auth", "assets", "blocks", "scripts"]) {
    if (existsSync(join(src, dir))) cpSync(join(src, dir), join(dest, dir), { recursive: true });
  }
  // Scripts are code: never inherit the source project's trust approval.
  writeFileSync(join(dest, "project.json"), JSON.stringify({ version: 1, trustScripts: false, scriptsHash: null, trustedAt: null }, null, 2), "utf8");
  mkdirSync(join(dest, "runs"), { recursive: true });
  return { id: nextId, name: display };
}

export function createProjectFromTemplate(stateDir: string, name: string, template: string, targetUrl?: string, pacingPreset: PacingPreset = "natural", language: string = DEFAULT_BASE_LANGUAGE): { id: string; dir: string } {
  let id = slugify(name);
  const root = studioRoot(stateDir);
  let n = 2;
  while (existsSync(join(root, id))) id = `${slugify(name).slice(0, 36)}-${n++}`;
  const dir = join(root, id);
  mkdirSync(join(dir, "runs"), { recursive: true });
  mkdirSync(join(dir, "auth"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  const scene = sceneForTemplate(name, template, targetUrl, pacingPreset, language);
  writeFileSync(join(dir, "scene.json"), JSON.stringify(withSceneFormat(scene), null, 2), "utf8");
  return { id, dir };
}

/** freedesktop.org trash (used by desktop trash UI). Returns the trashed path. */
export function moveToSystemTrash(target: string): { ok: boolean; path?: string; error?: string } {
  if (!existsSync(target)) return { ok: false, error: "path does not exist" };
  if (process.platform !== "linux") {
    return { ok: false, error: `system trash is only wired for freedesktop Linux; delete manually: ${target}` };
  }
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const filesDir = join(dataHome, "Trash", "files");
  const infoDir = join(dataHome, "Trash", "info");
  try {
    mkdirSync(filesDir, { recursive: true });
    mkdirSync(infoDir, { recursive: true });
  } catch (e) {
    return { ok: false, error: `cannot create trash dirs: ${(e as Error).message}` };
  }
  const base = `${target.split("/").pop() || "project"}-${Date.now()}`;
  let finalName = base;
  let n = 2;
  while (existsSync(join(filesDir, finalName))) finalName = `${base}-${n++}`;
  const dest = join(filesDir, finalName);
  try {
    renameSync(target, dest);
  } catch {
    try {
      cpSync(target, dest, { recursive: true });
      rmSync(target, { recursive: true, force: true });
    } catch (e) {
      return { ok: false, error: `move to trash failed: ${(e as Error).message}` };
    }
  }
  const encoded = encodeURIComponent(target).replace(/%2F/g, "/");
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, "");
  try {
    writeFileSync(join(infoDir, `${finalName}.trashinfo`), `[Trash Info]\nPath=${encoded}\nDeletionDate=${stamp}\n`, "utf8");
  } catch { /* info sidecar is best-effort */ }
  return { ok: true, path: dest };
}

export function deleteProject(stateDir: string, id: string): { ok: boolean; path?: string; error?: string } {
  let dir: string;
  try { dir = projectDir(stateDir, id); } catch (e) { return { ok: false, error: String((e as Error).message || e) }; }
  if (!existsSync(join(dir, "scene.json"))) return { ok: false, error: `project not found: ${id}` };
  return moveToSystemTrash(dir);
}

export function deleteRun(stateDir: string, id: string, runId: string): { ok: boolean; path?: string; error?: string } {
  const dir = projectDir(stateDir, id);
  const runDir = resolveRunDir(dir, runId);
  if (!runDir) return { ok: false, error: `run not found: ${runId}` };
  return moveToSystemTrash(runDir);
}

/** Keep the newest N runs, move the rest to the system trash. */
export function cleanupRuns(stateDir: string, id: string, keep: number): { moved: string[]; errors: string[] } {
  const dir = projectDir(stateDir, id);
  const rows = listRuns(dir);
  const moved: string[] = [];
  const errors: string[] = [];
  for (const row of rows.slice(Math.max(0, keep))) {
    const r = deleteRun(stateDir, id, row.runId);
    if (r.ok) moved.push(row.runId);
    else errors.push(`${row.runId}: ${r.error}`);
  }
  return { moved, errors };
}

/** Delete regenerable intermediates (pass A / frame PNG / shots / frame dirs). */
export function cleanupTemp(stateDir: string, id: string, runId?: string, includeShots = true): { bytes: number; removed: string[] } {
  const dir = projectDir(stateDir, id);
  const runDirs: string[] = [];
  if (runId) {
    const rd = resolveRunDir(dir, runId);
    if (rd) runDirs.push(rd);
  } else {
    const runsDir = join(dir, "runs");
    if (existsSync(runsDir)) {
      for (const r of readdirSync(runsDir)) {
        const rd = join(runsDir, r);
        if (statSync(rd, { throwIfNoEntry: false })?.isDirectory()) runDirs.push(rd);
      }
    }
  }
  let bytes = 0;
  const removed: string[] = [];
  const sizeOf = (p: string): number => {
    try {
      const st = statSync(p);
      if (!st.isDirectory()) return st.size;
      let total = 0;
      for (const f of readdirSync(p)) total += sizeOf(join(p, f));
      return total;
    } catch { return 0; }
  };
  for (const rd of runDirs) {
    const targets = [join(rd, "pass-a.mp4"), join(rd, "frame.png"), join(rd, ".video"), join(rd, "frames")];
    if (includeShots) targets.push(join(rd, "shots"));
    for (const t of targets) {
      if (!existsSync(t)) continue;
      bytes += sizeOf(t);
      try { rmSync(t, { recursive: true, force: true }); removed.push(t.slice(rd.length + 1)); } catch { /* busy file */ }
    }
  }
  return { bytes, removed };
}

// ── multi-workspace generic helpers ─────────────────────────────────────────
//
// A workspace is a folder; a video project is an immediate child directory
// carrying scene.json (the project marker, analogous to package.json). The
// legacy helpers above operate on the managed studio root; these helpers take
// an explicit root so external workspace folders can be scanned without
// moving or rewriting existing projects.

export function isSafeProjectDirName(name: string): boolean {
  const s = String(name);
  return s.length > 0 && s.length <= 200 && s !== "." && s !== ".." &&
    !s.includes("/") && !s.includes("\\") && !s.includes("\0") && !s.startsWith(".");
}

export function projectDirAt(root: string, id: string): string {
  if (!isSafeProjectDirName(id)) throw new Error(`invalid project directory: ${JSON.stringify(id)}`);
  return join(root, id);
}

/** Scan one workspace root: direct child directories that contain scene.json. */
export function listProjectsAt(root: string): ProjectRow[] {
  if (!existsSync(root)) return [];
  const out: ProjectRow[] = [];
  for (const id of readdirSync(root)) {
    if (!isSafeProjectDirName(id)) continue;
    const dir = join(root, id);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const scenePath = join(dir, "scene.json");
    if (!existsSync(scenePath)) continue;
    let scene: { name?: string; target?: { url?: string } } = {};
    try { scene = JSON.parse(readFileSync(scenePath, "utf8")) as typeof scene; } catch { /* broken scene still listed */ }
    let runs = 0;
    try { runs = readdirSync(join(dir, "runs")).filter((r) => statSync(join(dir, "runs", r), { throwIfNoEntry: false })?.isDirectory()).length; } catch { /* no runs yet */ }
    let updatedAt = 0;
    try { updatedAt = statSync(scenePath).mtimeMs; } catch { /* ignore */ }
    let target: string | undefined;
    try {
      const u = new URL(String(scene.target?.url || ""));
      target = u.host;
    } catch { /* broken/relative target */ }
    const runsList = listRuns(dir);
    out.push({
      id, name: String(scene.name || id), updatedAt, runs, target,
      lastRun: runsList[0] ? { runId: runsList[0].runId, startedAt: runsList[0].startedAt, hasMp4: runsList[0].hasMp4, formats: runsList[0].formats } : null,
      dir,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function uniqueDirAt(root: string, name: string): { id: string; dir: string } {
  const base = slugify(name);
  let id = base;
  let n = 2;
  while (existsSync(join(root, id))) id = `${base.slice(0, 36)}-${n++}`;
  return { id, dir: join(root, id) };
}

export function createProjectAt(root: string, name: string, pacingPreset: PacingPreset = "natural", language: string = DEFAULT_BASE_LANGUAGE): { id: string; dir: string } {
  mkdirSync(root, { recursive: true });
  const { id, dir } = uniqueDirAt(root, name);
  mkdirSync(join(dir, "runs"), { recursive: true });
  mkdirSync(join(dir, "auth"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "scene.json"), JSON.stringify(defaultScene(name, PACING_PRESETS[pacingPreset], language), null, 2), "utf8");
  return { id, dir };
}

export function createProjectFromTemplateAt(root: string, name: string, template: string, targetUrl?: string, pacingPreset: PacingPreset = "natural", language: string = DEFAULT_BASE_LANGUAGE): { id: string; dir: string } {
  mkdirSync(root, { recursive: true });
  const { id, dir } = uniqueDirAt(root, name);
  mkdirSync(join(dir, "runs"), { recursive: true });
  mkdirSync(join(dir, "auth"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  const scene = sceneForTemplate(name, template, targetUrl, pacingPreset, language);
  writeFileSync(join(dir, "scene.json"), JSON.stringify(withSceneFormat(scene), null, 2), "utf8");
  return { id, dir };
}

export function renameProjectAt(root: string, id: string, opts: { name?: string; newId?: string }): { id: string; name: string } {
  const src = projectDirAt(root, id);
  if (!existsSync(join(src, "scene.json"))) throw new Error(`project not found: ${id}`);
  let finalId = id;
  if (opts.newId !== undefined && opts.newId !== id) {
    const next = String(opts.newId).trim();
    if (!isValidProjectId(next)) throw new Error("newId must match [a-z0-9][a-z0-9-]{0,39}");
    const dest = join(root, next);
    if (existsSync(dest)) throw new Error(`project id already exists: ${next}`);
    renameSync(src, dest);
    finalId = next;
  }
  if (opts.name !== undefined) {
    const name = String(opts.name).trim();
    if (!name) throw new Error("name must not be empty");
    const scenePath = join(root, finalId, "scene.json");
    const raw = JSON.parse(readFileSync(scenePath, "utf8")) as Record<string, unknown>;
    raw.name = name;
    writeFileSync(scenePath, JSON.stringify(withSceneFormat(raw), null, 2), "utf8");
  }
  const scene = JSON.parse(readFileSync(join(root, finalId, "scene.json"), "utf8")) as { name?: string };
  return { id: finalId, name: String(scene.name || finalId) };
}

export function duplicateProjectAt(root: string, id: string, name?: string): { id: string; name: string } {
  const src = projectDirAt(root, id);
  if (!existsSync(join(src, "scene.json"))) throw new Error(`project not found: ${id}`);
  const raw = JSON.parse(readFileSync(join(src, "scene.json"), "utf8")) as { name?: string };
  const display = String(name || `${raw.name || id} copy`);
  mkdirSync(root, { recursive: true });
  let nextId = slugify(display);
  let n = 2;
  while (existsSync(join(root, nextId))) nextId = `${slugify(display).slice(0, 36)}-${n++}`;
  const dest = join(root, nextId);
  mkdirSync(dest, { recursive: true });
  const scene = JSON.parse(JSON.stringify(raw)) as { name?: string };
  scene.name = display;
  writeFileSync(join(dest, "scene.json"), JSON.stringify(withSceneFormat(scene), null, 2), "utf8");
  for (const dir of ["auth", "assets", "blocks", "scripts"]) {
    if (existsSync(join(src, dir))) cpSync(join(src, dir), join(dest, dir), { recursive: true });
  }
  writeFileSync(join(dest, "project.json"), JSON.stringify({ version: 1, trustScripts: false, scriptsHash: null, trustedAt: null }, null, 2), "utf8");
  mkdirSync(join(dest, "runs"), { recursive: true });
  return { id: nextId, name: display };
}

export function deleteProjectAt(root: string, id: string): { ok: boolean; path?: string; error?: string } {
  let dir: string;
  try { dir = projectDirAt(root, id); } catch (e) { return { ok: false, error: String((e as Error).message || e) }; }
  if (!existsSync(join(dir, "scene.json"))) return { ok: false, error: `project not found: ${id}` };
  return moveToSystemTrash(dir);
}

export function deleteRunAt(dir: string, runId: string): { ok: boolean; path?: string; error?: string } {
  const runDir = resolveRunDir(dir, runId);
  if (!runDir) return { ok: false, error: `run not found: ${runId}` };
  return moveToSystemTrash(runDir);
}

export function cleanupRunsAt(dir: string, keep: number): { moved: string[]; errors: string[] } {
  const rows = listRuns(dir);
  const moved: string[] = [];
  const errors: string[] = [];
  for (const row of rows.slice(Math.max(0, keep))) {
    const r = deleteRunAt(dir, row.runId);
    if (r.ok) moved.push(row.runId);
    else errors.push(`${row.runId}: ${r.error}`);
  }
  return { moved, errors };
}

export function cleanupTempAt(dir: string, runId?: string, includeShots = true): { bytes: number; removed: string[] } {
  const runDirs: string[] = [];
  if (runId) {
    const rd = resolveRunDir(dir, runId);
    if (rd) runDirs.push(rd);
  } else {
    const runsDir = join(dir, "runs");
    if (existsSync(runsDir)) {
      for (const r of readdirSync(runsDir)) {
        const rd = join(runsDir, r);
        if (statSync(rd, { throwIfNoEntry: false })?.isDirectory()) runDirs.push(rd);
      }
    }
  }
  let bytes = 0;
  const removed: string[] = [];
  const sizeOf = (p: string): number => {
    try {
      const st = statSync(p);
      if (!st.isDirectory()) return st.size;
      let total = 0;
      for (const f of readdirSync(p)) total += sizeOf(join(p, f));
      return total;
    } catch { return 0; }
  };
  for (const rd of runDirs) {
    const targets = [join(rd, "pass-a.mp4"), join(rd, "frame.png"), join(rd, ".video"), join(rd, "frames")];
    if (includeShots) targets.push(join(rd, "shots"));
    for (const t of targets) {
      if (!existsSync(t)) continue;
      bytes += sizeOf(t);
      try { rmSync(t, { recursive: true, force: true }); removed.push(t.slice(rd.length + 1)); } catch { /* busy file */ }
    }
  }
  return { bytes, removed };
}
