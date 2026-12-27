/**
 * includes - expand `include` steps into media segments that reference other
 * video-studio projects.
 *
 * A master scene lists:
 *   { "action": "include", "project": "s1/e00-intro", "run": "latest" }
 * and the step becomes a regular `media` video step: the sub-scene's
 * `final.mp4` is copied under `<master>/assets/includes/` (media only reads
 * local assets from there), its duration is probed instead of typed, and with
 * `record: true` the sub-scene is recorded first (a child CLI process, no
 * polling). `record` is ignored in check mode: a dry run uses an existing run.
 *
 * The expansion manifest (`expanded-includes.json`, written by jobs.ts) keeps
 * the provenance for compose: which step used which project/run, the segment
 * duration and the sub-scene's subtitle sidecar (re-attached as soft subtitles).
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { DemoScene } from "./scene.ts";
import { latestRunId, resolveRunDir } from "./store.ts";
import { probeDuration, resolveBin } from "./tools.ts";

/** Manifest written next to the run: one row per expanded include step. */
export const INCLUDES_MANIFEST = "expanded-includes.json";

export interface IncludedScene {
  /** Zero-based index of the include step in the master scene. */
  index: number;
  /** Project id (`<workspace>/<slug>`). */
  project: string;
  /** Run id of the sub-scene used. */
  runId: string;
  /** Copied video, relative to the master project dir. */
  file: string;
  absFile: string;
  durationMs: number;
  /** Copied subtitle sidecar (final.srt), relative to the master project dir. */
  subtitleFile: string | null;
  absSubtitle: string | null;
  /** Sub-scene language (run meta.json, else its scene). */
  language: string | null;
}

const INCLUDE_DEPTH_ENV = "AITI_VS_INCLUDE_DEPTH";
const INCLUDE_STACK_ENV = "AITI_VS_INCLUDE_STACK";
const MAX_DEPTH = 3;

/** Validate a project id and return it normalized (forward slashes). */
function safeProjectId(raw: unknown): string {
  const s = String(raw ?? "").trim().replace(/\\/g, "/");
  if (!s || s.startsWith("/") || s.split("/").some((p) => !p || p === "." || p === "..")) {
    throw new Error(`include.project: invalid project id ${JSON.stringify(raw)}`);
  }
  return s;
}

/** Project directory under a studio root; rejects traversal (used by tests and simple roots). */
export function includeProjectDir(studioRootDir: string, project: string): string {
  const id = safeProjectId(project);
  const root = resolve(studioRootDir);
  const dir = resolve(root, id);
  if (dir !== root && !dir.startsWith(root + sep)) throw new Error(`include.project escapes the studio root: ${project}`);
  return dir;
}

/**
 * Resolve an include.project reference: workspace project keys keep working
 * (`<workspace-id>/<dir>` or a managed workspace project id); otherwise a
 * project-relative directory below the master project is tried first, so a
 * self-contained source archive can reference nested scenes such as
 * `film-src/intro` without depending on a machine-local workspace hash.
 */
export function resolveIncludeProjectDir(
  masterDir: string,
  project: string,
  resolveWorkspaceProject: (project: string) => string,
): string {
  const id = safeProjectId(project);
  // Full workspace project keys (`<workspace-id>/<dir>`) always go through
  // the registry; other references try a project-relative child first and
  // fall back to managed-workspace project lookup.
  if (!/^w-[a-f0-9]{8,16}\//.test(id)) {
    const base = resolve(masterDir);
    const rel = resolve(base, id);
    if (rel !== base && rel.startsWith(base + sep) && existsSync(join(rel, "scene.json"))) {
      try {
        const baseReal = realpathSync(base);
        const relReal = realpathSync(rel);
        if (relReal !== baseReal && relReal.startsWith(baseReal + sep)) return relReal;
      } catch { /* fall through to workspace lookup */ }
    }
  }
  return resolveWorkspaceProject(id);
}

/** Copy unless an identical file is already there (same size); returns the path. */
function copyOnce(src: string, dst: string): string {
  try {
    if (existsSync(dst) && statSync(dst).size === statSync(src).size) return dst;
  } catch { /* fall through to copy */ }
  copyFileSync(src, dst);
  return dst;
}

/** Whether a recorded sub-scene already burns its subtitle cues into the video frames. */
function childBurnsSubtitles(childDir: string, runDir: string): boolean {
  const candidates = [
    join(runDir, "scene-used.json"),
    join(runDir, "scene-expanded.json"),
    join(childDir, "scene.json"),
  ];
  for (const file of candidates) {
    try {
      const scene = JSON.parse(readFileSync(file, "utf8")) as { surface?: string; subtitle?: { mode?: string } };
      const mode = scene.subtitle?.mode || "post";
      if (mode === "off") return false;
      if (scene.surface === "desktop" && mode === "overlay") return false;
      return true;
    } catch { /* try next snapshot */ }
  }
  return false;
}

function runLanguage(childDir: string, runDir: string): string | null {
  try {
    const meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8")) as { language?: string };
    if (meta?.language) return String(meta.language);
  } catch { /* no meta */ }
  try {
    const scene = JSON.parse(readFileSync(join(childDir, "scene.json"), "utf8")) as { language?: string; baseLanguage?: string };
    return scene.language || scene.baseLanguage || null;
  } catch {
    return null;
  }
}

/** Record a sub-scene with the same CLI in a child process; resolves on exit. */
function recordChild(args: { cliPath: string; projectDir: string; project: string; onLog?: (msg: string) => void }): Promise<void> {
  const depth = Number(process.env[INCLUDE_DEPTH_ENV] || 0);
  if (depth >= MAX_DEPTH) return Promise.reject(new Error(`include nesting too deep (${depth}); max ${MAX_DEPTH}`));
  const stack = String(process.env[INCLUDE_STACK_ENV] || "").split(",").filter(Boolean);
  if (stack.includes(args.project)) return Promise.reject(new Error(`include cycle: ${[...stack, args.project].join(" -> ")}`));
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [args.cliPath, "record", args.projectDir, "--auto"], {
      env: { ...process.env, [INCLUDE_DEPTH_ENV]: String(depth + 1), [INCLUDE_STACK_ENV]: [...stack, args.project].join(",") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let tail = "";
    const onData = (d: Buffer) => {
      const text = d.toString();
      tail = (tail + text).slice(-4000);
      const line = text.trim().split("\n").filter(Boolean).pop();
      if (line) args.onLog?.(line);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`include record failed (exit ${code}): ${tail.slice(-800)}`));
    });
  });
}

export interface ExpandIncludesOptions {
  /** Resolve a project id to its absolute directory (workspaces registry in the app). */
  resolveProjectDir: (project: string) => string;
  /** Master project dir (assets/includes lives here). */
  masterDir: string;
  /** Run dir (only used for logging paths). */
  runDir: string;
  scene: DemoScene;
  mode: "record" | "check" | "live" | "compose";
  /** Absolute path of the CLI entry used to record sub-scenes. */
  cliPath: string;
  /** check mode only: still record record:true sub-scenes (CLI --record-includes). */
  checkRecordIncludes?: boolean;
  onLog?: (msg: string) => void;
}

/**
 * Replace every `include` step with a `media` video step.
 * Returns the rewritten scene and the provenance rows for the manifest.
 */
export async function expandIncludes(opts: ExpandIncludesOptions): Promise<{ scene: DemoScene; included: IncludedScene[] }> {
  const steps = opts.scene.steps as Array<Record<string, unknown>>;
  if (!steps.some((s) => s.action === "include")) return { scene: opts.scene, included: [] };
  if (opts.scene.surface === "desktop") throw new Error("include steps need the browser surface (they expand to media segments)");
  const included: IncludedScene[] = [];
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.action !== "include") {
      out.push(step);
      continue;
    }
    const project = safeProjectId(step.project);
    const childDir = opts.resolveProjectDir(project);
    if (!existsSync(childDir)) throw new Error(`include step ${i}: project not found: ${project} (${childDir})`);
    const record = step.record === true;
    if (record && (opts.mode !== "check" || opts.checkRecordIncludes === true)) {
      opts.onLog?.(`${project}: recording sub-scene first`);
      await recordChild({ cliPath: opts.cliPath, projectDir: childDir, project, onLog: opts.onLog });
    }
    const want = String(step.run ?? "latest");
    const runId = want === "latest" ? latestRunId(childDir) : want;
    if (!runId) throw new Error(`include step ${i}: ${project} has no runs${record ? " (the sub-scene record produced none)" : " - record it first or set record: true"}`);
    const childRunDir = resolveRunDir(childDir, runId);
    if (!childRunDir) throw new Error(`include step ${i}: run ${runId} not found in ${project}`);
    const srcVideo = join(childRunDir, "final.mp4");
    if (!existsSync(srcVideo) || statSync(srcVideo).size === 0) throw new Error(`include step ${i}: ${project}/${runId} has no final.mp4 (compose it first)`);
    const ffprobeBin = await resolveBin("ffprobe");
    if (!ffprobeBin) throw new Error("ffprobe not found (needed for include duration)");
    const durationMs = Math.max(1, Math.round((await probeDuration(ffprobeBin, srcVideo)) * 1000));
    const slug = project.replace(/[^A-Za-z0-9._-]+/g, "__");
    const assetDir = join(opts.masterDir, "assets", "includes");
    mkdirSync(assetDir, { recursive: true });
    const videoName = `${slug}-${runId}.mp4`;
    const absVideo = copyOnce(srcVideo, join(assetDir, videoName));
    const srcSrt = join(childRunDir, "final.srt");
    let subtitleFile: string | null = null;
    let absSubtitle: string | null = null;
    // `subtitles: "auto"` (default): a child whose own compose burned captions
    // into the frames keeps them; do not add the same cues again in the master
    // timeline. A child without burned captions re-attaches its SRT sidecar.
    const subtitlesMode = String(step.subtitles ?? "auto");
    const carrySrt = subtitlesMode === "always" || (subtitlesMode === "auto" && !childBurnsSubtitles(childDir, childRunDir));
    if (carrySrt && existsSync(srcSrt)) {
      const srtName = `${slug}-${runId}.srt`;
      absSubtitle = copyOnce(srcSrt, join(assetDir, srtName));
      subtitleFile = `assets/includes/${srtName}`;
    }
    included.push({ index: i, project, runId, file: `assets/includes/${videoName}`, absFile: absVideo, durationMs, subtitleFile, absSubtitle, language: runLanguage(childDir, childRunDir) });
    opts.onLog?.(`step ${i}: ${project}/${runId} -> ${videoName} (${Math.round(durationMs / 100) / 10}s)`);
    out.push({
      ...step,
      action: "media",
      kind: "video",
      src: `assets/includes/${videoName}`,
      durationMs,
      audioVolume: step.audioVolume === undefined ? 1 : step.audioVolume,
      project: undefined,
      run: undefined,
      record: undefined,
      sceneFile: undefined,
      subtitles: undefined,
    });
  }
  return { scene: { ...opts.scene, steps: out as DemoScene["steps"] }, included };
}

export function writeIncludesManifest(runDir: string, included: IncludedScene[]): void {
  if (!included.length) return;
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, INCLUDES_MANIFEST), JSON.stringify({ version: 1, includes: included }, null, 2), "utf8");
}

export function readIncludesManifest(runDir: string): IncludedScene[] {
  try {
    const raw = JSON.parse(readFileSync(join(runDir, INCLUDES_MANIFEST), "utf8")) as { includes?: IncludedScene[] };
    return Array.isArray(raw?.includes) ? raw.includes : [];
  } catch {
    return [];
  }
}
