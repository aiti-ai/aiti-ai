/**
 * jobs — pipeline orchestration for aiti-video-studio.
 *
 * One job per project (global cap 2). Phases: tts → recording → stitching → composing → done.
 * The runner child reports progress over stdout JSONL; every event updates the job
 * snapshot and is published on the "aiti-video-studio:jobs" event-bus topic (zero
 * polling: everything is event-driven; composition runs after the runner closes).
 *
 * Timeline model (see runner.mjs): step clocks are relative to the runner origin; the
 * lead (jpeg-stitch: first painted frame; video: context creation) shifts narration,
 * subtitle, chapter and camera times into video time.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadValidatedScene, resolveSceneFile, resolveRunDir, latestRunId, cleanupTempAt } from "./store.ts";
import { listAllProjects, listProjectsInWorkspace, requireProject } from "./workspaces.ts";
import { validateCheckList, validateScene, shouldBurnSubtitles, type DemoScene } from "./scene.ts";
import { synthNarration, cleanupCache, type TtsOpts } from "./tts.ts";
import { applyScenePronounce, type PolyphoneRule } from "../shared/pronounce.ts";

// ── shared user polyphone mappings (cross-extension layer) ──
// Speek owns the editing UI and stores user mappings at
// <dataRoot>/aiti-ai-speek/config/polyphone-rules.json; video-studio reads the same file so
// user habits apply to every project. mtime-cached: re-read only when the file changes.
let sharedRulesCache: { mtime: number; rules: PolyphoneRule[] } | null = null;

function sharedPronounceRules(): PolyphoneRule[] {
  const file = CFG?.sharedPolyphoneRulesFile;
  if (!file) return [];
  try {
    const st = statSync(file);
    const mtime = st.mtimeMs;
    if (sharedRulesCache && sharedRulesCache.mtime === mtime) return sharedRulesCache.rules;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const rules = Array.isArray(parsed?.rules) ? (parsed.rules as PolyphoneRule[]) : [];
    sharedRulesCache = { mtime, rules };
    return rules;
  } catch {
    // missing file (never saved) or transient read error → defaults only
    sharedRulesCache = { mtime: 0, rules: [] };
    return [];
  }
}
import { composeVideo, type CameraMark, type CheckGateStat, type CheckStats, type ComposeMeta, type SpeedStep } from "./compose.ts";
import { stitchFrames } from "./stitch.ts";
import { binaryPathDir, probeDuration, resolveBin, spawnP } from "./tools.ts";
import { gapWindows, keptSegments, mapRunnerTime, readCaptureGaps, totalKeptMs, trimAudioFilter, trimVideoFilter, type TimeWindow } from "./capture-gaps.ts";
import { ensureVirtualDisplay, type DisplayMode } from "./ui-env.ts";
import { resolveHostDisplay } from "./host-display.ts";
import { pacingValues } from "../shared/pacing.ts";
import { applySceneLanguage, effectiveNarration, missingSegmentTranslations, missingTranslations, sceneActiveLanguage, sceneBaseLanguage, sceneLanguages } from "./language.ts";
import { assertScriptsRunnable } from "./scripts.ts";
import { buildMediaProgram, prepareMediaAssets, prepareDynamicMediaAsset, parseSubtitleFile, readMediaAssets } from "./media.ts";
import { expandIncludes, readIncludesManifest, resolveIncludeProjectDir, writeIncludesManifest } from "./includes.ts";
import { generatedStepsStatus, materializeGeneratedSteps, type GenerationProgressEvent } from "./generation.ts";
import { aiToolCatalog, cdpMethodError as _unusedCdpGuard } from "../runner/ai-tools.mjs";
import { buildBrowserCaptureProgram } from "./browser-capture.ts";
import { buildWindowFollowProgram } from "./window-follow.ts";
import { buildDesktopOverlayProgram } from "./desktop-overlays.ts";
import { readProjectAssetText } from "./assets.ts";
import { resolveProjectReadPath, resolveSharedRoot } from "./shared-root.ts";
import { applyResolvedToScene, type ResolvedPlan } from "./plan.ts";
import { widgetChannel, widgetInteractionEnabled, type WidgetInteractionChannel } from "./widget-interaction-channel.ts";
import { browserChoiceForSession, resolveChromiumForJob, resolveJobHeadless, type JobBrowserInfo } from "./browser-choice.ts";

export const JOBS_TOPIC = "aiti-video-studio:jobs";
const KILL_TIMER_MS = 25 * 60_000; // hard watchdog for a stuck runner/compose
const DRIFT_WARN_MS = 250;
const FIXABLE_KEYS = new Set(["selector", "text", "url", "key", "fn", "state", "ms", "dy", "dx", "timeoutMs", "delayMs", "waitUntil", "color", "button", "clickCount", "value", "name", "guard", "expect"]);
/** Desktop steps need their own patch surface (os-* fields), not the Playwright set. */
const DESKTOP_FIXABLE_KEYS = new Set(["app", "args", "title", "class", "monitor", "x", "y", "width", "height", "ms", "dy", "dx", "timeoutMs", "delayMs", "text", "key", "value", "name", "at", "window", "guard", "expect"]);
function fixableKeysFor(surface?: string): Set<string> {
  return String(surface || "") === "desktop" ? DESKTOP_FIXABLE_KEYS : FIXABLE_KEYS;
}
const DECISION_SYSTEM = "You are a UI-automation decision engine inside a deterministic demo runner. Read the decision prompt, the page DOM snapshot and the script vars, then decide. Respond with STRICT JSON only: {\"value\": <string or object>}. No markdown, no explanations.";
const FIX_SYSTEM = "You repair single steps of Playwright UI-automation scripts. You receive the failed step, the error and the page DOM snapshot. PRESERVE THE ORIGINAL INTENT: infer what element the step meant to target from the broken selector's words (e.g. aria-label=\"Languages-Dropdown\" most likely means the \"Language\" control), then locate the closest actual match in the DOM snapshot — never a semantically different element. Return STRICT JSON only — a patch object with whitelisted keys only: selector, text, url, key, fn, state, ms, dy, dx, timeoutMs, delayMs, waitUntil, guard, expect. Prefer robust selectors (data-testid, [role=...], text=...). Return {} when the step cannot be repaired. When the failure is a guard/expect check, you may modify the guard/expect entries (selector, text, timeoutMs, onFail, expected values) to match the real page state, or fix the page itself with the available tools; every assertion change is audited and the gate is re-run before the step continues. Do not silently drop a gate when the state is genuinely missing: that is a product bug, so return {} (unrepairable) in that case.";

export interface JobsCfg {
  stateDir: string;
  cacheDir: string;
  extDir: string;
  /** Config root: hosts the generation provider registry (config, not state). */
  configDir?: string;
  /** Cross-extension user polyphone mappings (aiti-ai-speek polyphone-rules.json); mtime-cached. */
  sharedPolyphoneRulesFile?: string;
  /** Speek shared TTS cache dir (<dataRoot>/aiti-ai-speek/cache/tts-cache); shared storage. */
  speekCacheDir?: string;
  publish?: (type: string, data: Record<string, unknown>) => void;
  feature?: (fid: string) => boolean | string | undefined;
  /** Host AI channel (ctx.invokeAI); absent → decisions fall straight to ask-human. */
  /** Host ASR facade (`aiti-ai-input.asr`); lazy so startup order does not matter. */
  asrService?: import("./asr.ts").AsrServiceLike | null | (() => import("./asr.ts").AsrServiceLike | null);
  invokeAI?: (params: {
    provider?: string;
    modelId?: string;
    system?: string;
    messages: Array<{
      role: "system" | "user" | "assistant";
      content: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
    }>;
    maxTokens?: number; temperature?: number; reasoning?: string; caller?: string;
  }) => Promise<{ text: string; provider?: string; model?: string }>;
}

let CFG: JobsCfg | null = null;

/** Resolve the lazily-provided host ASR facade (extension startup order is not fixed). */
function asrServiceNow(): import("./asr.ts").AsrServiceLike | null {
  try {
    const v = CFG?.asrService;
    const r = typeof v === "function" ? (v() || null) : (v || null);
    if (process.env.AITI_VS_DEBUG_ASR) console.log(`[video-studio] asrService resolved: ${r ? "yes" : "no"}`);
    return r;
  } catch { return null; }
}
const jobs = new Map<string, JobState>();
const killers = new Map<string, (why: string) => void>();
/** Generation-phase abort controllers, one per project job. */
const genAborts = new Map<string, AbortController>();
const writers = new Map<string, (obj: Record<string, unknown>) => void>(); // projectId → runner stdin writer
const pendingControls = new Map<string, Array<{ action: string; step?: number }>>(); // before runner spawn

export type JobPhase = "planning" | "tts" | "stitching" | "recording" | "composing" | "done" | "error";

export interface StepState { action: string; state: "pending" | "running" | "done" | "error" | "skip"; tStart?: number; tEnd?: number; sourceIndex?: number; origin?: "scene" | "dynamic"; narration?: string; narrationAudio?: string; narrationDur?: number; error?: string; shot?: string; mediaIndex?: number; mediaVolume?: number; mediaCaptured?: boolean; mediaOverlay?: { file: string; x: number; y: number; width?: number; height?: number; animated?: boolean; durationMs?: number }; mediaConfig?: Record<string, any>; browserSegment?: { file: string; durationMs?: number; frames?: number; leadMs?: number }; captureBox?: { x: number; y: number; width: number; height: number }; skipReason?: "when" | "dependency" | "control" | "replay" | "check-skip"; missing?: string[] }

export interface StepGenState {
  id: string;
  action: string;
  state: "running" | "done" | "error" | "blocked";
  level?: number;
  durationMs?: number;
  file?: string;
  error?: string;
}

export interface JobState {
  runId: string;
  projectId: string;
  mode: "record" | "check" | "live" | "compose";
  state: JobPhase;
  error?: string;
  warnings: string[];
  steps: Record<number, StepState>;
  /** Generation-phase progress per ai-gen step (event-driven; cleared when recording starts). */
  gen?: Record<string, StepGenState>;
  leadMs?: number;
  runEndMs?: number;
  videoDurationMs?: number;
  outputDurationMs?: number;
  runDir?: string;
  /** Scene file basename this run loaded (any *.json; default "scene.json") —
   *  ai-fix write-back must patch the same file the run used. */
  sceneFile?: string;
  /** Project directory (for runtime dynamic media prefetch). */
  projectDir?: string;
  /** Scene snapshot for runtime dynamic TTS requests. */
  scene?: DemoScene;
  startedAt: number;
  endedAt?: number;
  artifacts?: Record<string, string>;
  pendingDecision?: { id: string; prompt: string; output: string; askedAt: number; via: "ai" | "human" } | null;
  pendingFix?: { i: number; error: string; askedAt: number } | null;
  /** Human interaction (user-confirm step) waiting for a click in the panel/global overlay. */
  pendingInteraction?: {
    id: string; kind: "confirm" | "choose" | "input"; prompt: string; detail?: string;
    options?: string[]; askedAt: number; timeoutSec?: number; onTimeout?: string; onCancel?: string;
    output?: string | null;
  } | null;
  lastAiModel?: string;
  /** Audited ai-decide / ai-fix tool calls for this run. */
  toolCalls?: Array<{ name: string; argsDigest: string; ok: boolean; ms: number; error?: string }>;
  /** live presentation paused (runner control channel). */
  paused?: boolean;
  /** Runner step index → narration duration (ms); per job (two projects may run at once). */
  narrationDurs?: Record<number, number>;
  /** tts-mode multi-segment narrations (step index → parts). */
  narrationParts?: Record<number, NarrationPart[]>;
  /** Camera marks captured by the runner (runner clock; lead is added at compose time). */
  cameraMarks?: Record<number, CameraMark>;
  /** guard/expect gate outcomes (per step + per kind), rendered in report.md. */
  checkStats?: CheckStats;
  /** Geometry probes from inspect steps / annotate check runs (step index → payload). */
  inspections?: Record<number, Record<string, unknown>>;
  captureMode?: string;
  /** Active narration/subtitle language (BCP-47). */
  language?: string;
  /** Resolved browser choice + executable for this run (global default or session override). */
  browser?: JobBrowserInfo;
  /** host (default) or aiti-ui-env virtual VNC. */
  display?: DisplayMode;
  /** Resolved ui-env display + env passed to the Playwright child. */
  displayInfo?: { display: string; vnc: boolean; displayNum?: number; platform?: "linux" | "windows"; monitor?: { x: number; y: number; w: number; h: number } };
  displayEnv?: Record<string, string>;
  frameCount?: number;
  encoder?: string;
  formats?: string[];
  transitions?: number;
  cameraMoves?: number;
  cancelled?: boolean;
  /** check mode: stop after this step index. */
  until?: number;
}

export function initJobs(cfg: JobsCfg): void {
  CFG = cfg;
  try {
    const r = cleanupCache(join(cfg.cacheDir, "video-studio", "tts"));
    if (r.cleaned || r.evicted) console.log(`[aiti-video-studio] tts cache cleanup: expired=${r.cleaned} evicted=${r.evicted}`);
  } catch { /* fresh install */ }
}

export function getJob(projectId: string): JobState | null {
  return jobs.get(projectId) ?? null;
}

/** Drop the in-memory job record (project deleted) and any queued entry. */
export function forgetJob(projectId: string): void {
  jobs.delete(projectId);
  clearQueue(projectId);
}

function publish(job: JobState, extra: Record<string, unknown> = {}): void {
  try {
    CFG?.publish?.(JOBS_TOPIC, { kind: "job", projectId: job.projectId, runId: job.runId, mode: job.mode, state: job.state, error: job.error ?? null, ts: Date.now(), ...extra });
  } catch { /* event bus missing — job continues */ }
}

function persistStatus(job: JobState): void {
  if (!job.runDir) return;
  // Compose (and re-runs on an existing run dir) persist a fresh job; the record-phase
  // audit must survive, otherwise the AI trail disappears from status.json.
  const prevAudit = (() => {
    if (job.toolCalls?.length && (job as unknown as { decisions?: unknown }).decisions) return {};
    try {
      const raw = JSON.parse(readFileSync(join(job.runDir!, "status.json"), "utf8")) as Record<string, unknown>;
      return {
        ...(job.toolCalls?.length ? {} : (raw.toolCalls ? { toolCalls: raw.toolCalls } : {})),
        ...((job as unknown as { decisions?: unknown }).decisions ? {} : (raw.decisions ? { decisions: raw.decisions } : {})),
      } as Record<string, unknown>;
    } catch { return {}; }
  })();
  const audit = {
    toolCalls: job.toolCalls?.length ? job.toolCalls : (prevAudit.toolCalls as unknown),
    decisions: (job as unknown as { decisions?: unknown }).decisions ?? prevAudit.decisions,
  };
  try {
    writeFileSync(join(job.runDir, "status.json"), JSON.stringify({
      runId: job.runId, projectId: job.projectId, mode: job.mode, state: job.state,
      error: job.error ?? null, warnings: job.warnings, leadMs: job.leadMs ?? null,
      runEndMs: job.runEndMs ?? null, videoDurationMs: job.videoDurationMs ?? null,
      outputDurationMs: job.outputDurationMs ?? null, captureMode: job.captureMode ?? null,
      display: job.display ?? "host", displayInfo: job.displayInfo ?? null, language: job.language ?? null, paused: job.paused === true,
      frameCount: job.frameCount ?? null, encoder: job.encoder ?? null, formats: job.formats ?? [],
      startedAt: job.startedAt, endedAt: job.endedAt ?? null, steps: job.steps,
      ...(job.checkStats ? { checkStats: job.checkStats } : {}),
      ...(audit.toolCalls ? { toolCalls: audit.toolCalls } : {}),
      ...(audit.decisions ? { decisions: audit.decisions } : {}),
    }, null, 2), "utf8");
  } catch { /* diagnostics only */ }
}

function setPhase(job: JobState, state: JobPhase, error?: string): void {
  job.state = state;
  if (error !== undefined) job.error = error;
  if (state === "done" || state === "error") { job.endedAt = Date.now(); job.pendingInteraction = null; }
  persistStatus(job);
  publish(job);
}

function newRunId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

function runningCount(): number {
  let n = 0;
  for (const j of jobs.values()) if (j.state !== "done" && j.state !== "error") n++;
  return n;
}

function maxConcurrent(): number {
  const n = Number(CFG?.feature?.("jobs.maxConcurrent") || 2);
  return Math.max(1, Math.min(4, Number.isFinite(n) ? n : 2));
}

/** record-all queue: start as many as the concurrency cap allows, queue the rest. */
const queue: Array<{ projectId: string; opts: RunOpts }> = [];

export function getQueue(): Array<{ projectId: string; mode: string }> {
  return queue.map((q) => ({ projectId: q.projectId, mode: q.opts.mode }));
}

/** Remove one project (or all) from the record-all queue. */
export function clearQueue(projectId?: string): string[] {
  const removed: string[] = [];
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!projectId || queue[i].projectId === projectId) {
      removed.push(queue.splice(i, 1)[0].projectId);
    }
  }
  return removed;
}

function pumpQueue(): void {
  while (queue.length > 0 && runningCount() < maxConcurrent()) {
    const next = queue[0];
    if (hasRunningJob(next.projectId)) { queue.shift(); continue; } // never double-run
    const r = startRecord(next.projectId, next.opts);
    if (r.ok) { queue.shift(); continue; }
    if (/already has a running job|too many running jobs/.test(r.error)) break; // retry when a slot frees
    queue.shift(); // permanently invalid (scene error etc.) — drop so the queue can progress
    const job = jobs.get(next.projectId);
    if (job) { job.error = r.error; setPhase(job, "error"); }
  }
}

function videoFileIn(runDir: string): string | null {
  if (existsSync(join(runDir, "raw.mp4"))) return "raw.mp4";
  if (existsSync(join(runDir, "raw.webm"))) return "raw.webm";
  return null;
}

function outSize(scene: DemoScene): { width: number; height: number } {
  const v = scene.target.viewport;
  return { width: Math.round(Number(v?.width) || 1280), height: Math.round(Number(v?.height) || 720) };
}

export function startRecord(projectId: string, opts: RunOpts): { ok: boolean; runId?: string; error?: string } {
  if (!CFG) return { ok: false, error: "jobs not initialized" };
  const existing = jobs.get(projectId);
  if (existing && existing.state !== "done" && existing.state !== "error") return { ok: false, error: `project already has a running job (${existing.runId}, ${existing.state})` };
  if (runningCount() >= maxConcurrent()) return { ok: false, error: `too many running jobs (${runningCount()}/${maxConcurrent()}) — wait or cancel one` };

  const dir = requireProject(projectId).dir;
  // Runtime check exception: explicit run option wins, then the env fallback.
  const checksMode = checksModeFor(opts);
  let scene: DemoScene;
  try { scene = loadValidatedScene(dir, opts.sceneFile, { checksMode }); } catch (e) { return { ok: false, error: String((e as Error).message || e) }; }
  if (opts.viewport) {
    // one-off viewport override (record a vertical/square cut without editing the scene)
    scene = { ...scene, target: { ...scene.target, viewport: opts.viewport } };
  }
  try { scene = resolveCustomBlocks(scene, dir); } catch (e) { return { ok: false, error: String((e as Error).message || e) }; }
  // Make the effective natural defaults explicit for existing scenes that predate
  // scene.pacing; the runner and the overview card must agree on the same rhythm.
  scene = { ...scene, pacing: pacingValues(scene.pacing) };
  scene = applySceneLanguage(scene, opts.language);
  try { assertScriptsRunnable(dir, scene); } catch (e) { return { ok: false, error: String((e as Error).message || e) }; }
  const language = sceneActiveLanguage(scene);
  const missing = missingTranslations(scene, language);
  const missingSegs = missingSegmentTranslations(scene, language);
  const runId = newRunId();
  const runDir = join(dir, "runs", runId);
  mkdirSync(runDir, { recursive: true });
  const display: DisplayMode = opts.display || (scene.target as { display?: DisplayMode }).display || "host";

  const job: JobState = {
    runId, projectId, mode: opts.mode, state: opts.mode === "record" ? "tts" : "recording",
    warnings: [], steps: {}, startedAt: Date.now(), runDir, until: opts.until, display, language, scene,
    ...(opts.sceneFile ? { sceneFile: opts.sceneFile } : {}),
  };
  if (missing) job.warnings.push(`language ${language}: ${missing} narration step(s) missing translation — falling back to ${scene.baseLanguage || "zh-CN"}`);
  if (missingSegs) job.warnings.push(`language ${language}: ${missingSegs} subtitle segment(s) missing translation — falling back to base text`);
  jobs.set(projectId, job);
  publish(job);
  // detached pipeline: the API returns immediately; phases report via events/status
  void runPipeline(job, dir, scene, runDir, opts).catch((e) => {
    setPhase(job, "error", String((e as Error).message || e));
  });
  return { ok: true, runId };
}

/** timeline rows for the on-disk timeline.json (narration times are lead-corrected). */
function stepRows(job: JobState, sceneSteps: Array<{ narration?: string; action?: string; subtitle?: { text?: string } }>): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const [k, st] of Object.entries(job.steps)) {
    const i = Number(k);
    if (st.state === "skip") continue;
    const generated = st.origin === "dynamic";
    const si = generated ? -1 : (Number.isInteger(st.sourceIndex) ? Number(st.sourceIndex) : i);
    const sourceStep = si >= 0 ? sceneSteps[si] : undefined;
    const narration = sourceStep?.narration || st.narration;
    const narrationAudio = st.narrationAudio || (narration && si >= 0 ? `narration-${String(si).padStart(2, "0")}.mp3` : undefined);
    const narrationDur = st.narrationDur ?? (si >= 0 ? job.narrationDurs?.[si] : undefined);
    const row: Record<string, unknown> = { index: i, ...(si >= 0 ? { sourceIndex: si } : {}), action: st.action, tStart: st.tStart ?? null, tEnd: st.tEnd ?? null, error: st.error ?? null };
    if (st.action === "media") {
      row.media = true;
      if (Number.isInteger(st.mediaIndex)) row.mediaIndex = st.mediaIndex;
      if (st.mediaVolume !== undefined) row.mediaVolume = st.mediaVolume;
      if (st.mediaCaptured) row.mediaCaptured = true;
      if (st.mediaOverlay) row.mediaOverlay = st.mediaOverlay;
      if (st.mediaConfig) row.mediaConfig = st.mediaConfig;
    }
    if (!narration && st.action === "media") {
      const subtitleText = sourceStep?.subtitle?.text || st.mediaConfig?.subtitle?.text;
      if (subtitleText) row.subtitleText = subtitleText;
    }
    if (narration) {
      row.narration = narration;
      row.narrationAudio = narrationAudio;
      row.narrationDur = narrationDur ?? null;
      row.subtitle = { tStart: (st.tStart ?? 0) + (job.leadMs ?? 0), dur: narrationDur ?? 0 };
      if (si >= 0 && job.narrationParts?.[si]?.length) row.narrationParts = job.narrationParts[si];
    }
    if (st.shot) row.shot = st.shot;
    if (st.browserSegment) row.browserSegment = st.browserSegment;
    if (st.captureBox) row.captureBox = st.captureBox;
    rows.push(row);
  }
  return rows.sort((a, b) => (Number(a.tStart) || 0) - (Number(b.tStart) || 0) || (a.index as number) - (b.index as number));
}

/** Runtime check-gate exception: explicit run option wins, then the env fallback. */
function checksModeFor(opts: { checks?: "on" | "off" }): "on" | "off" {
  return opts.checks === "off" || (opts.checks === undefined && process.env.AITI_VS_CHECKS === "off") ? "off" : "on";
}

interface RunOpts {
  compose: boolean;
  mode: "record" | "check" | "live";
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
  display?: DisplayMode;
  language?: string;
  until?: number;
  /** Generation-phase parallelism for this run (1..4); defaults to scene.generation.concurrency. */
  genConcurrency?: number;
  /** Scene file basename inside the project dir (any *.json; default "scene.json"). */
  sceneFile?: string;
  /** Per-run cleanup policy override for scene.setup (highest priority over the scene default). */
  setupCleanup?: "default" | "always" | "never";
  /** Runtime check-gate exception: "off" disables implicit/required guard-expect gates for this run. */
  checks?: "on" | "off";
  /** check mode only: record record:true include sub-scenes first (CLI --record-includes). */
  recordIncludes?: boolean;
  /** Session id for per-session browser selection (agent tools); omitted = global default. */
  sessionId?: string;
  /** Explicit browser choice override (tests / callers with an already-resolved choice). */
  browserChoice?: string;
}

function ttsOptsForDynamic(scene: DemoScene, runDir: string, id: string, voice?: string): TtsOpts {
  const opts = ttsOptsFor(scene, runDir, 0);
  opts.outPath = join(runDir, `narration-${id.replace(/[^A-Za-z0-9_.-]+/g, "-")}.mp3`);
  if (voice) opts.voice = voice;
  return opts;
}

function ttsOptsFor(scene: DemoScene, runDir: string, index: number, voiceOverride?: string): TtsOpts {
  const t = scene.tts || {};
  const filmCue = scene.surface === "film";
  const stepVoice = voiceOverride ?? (!filmCue && typeof scene.steps[index]?.voice === "string" ? scene.steps[index].voice : undefined);
  const stepModel = !filmCue && typeof scene.steps[index]?.model === "string" ? scene.steps[index].model : undefined;
  return {
    cacheDir: join(CFG!.cacheDir, "video-studio", "tts"),
    outPath: join(runDir, `narration-${String(index).padStart(2, "0")}.mp3`),
    voice: stepVoice || t.voice || "zh-CN-XiaoxiaoNeural",
    rate: t.rate || "+0%",
    pitch: t.pitch || "+0Hz",
    engine: t.engine || "edge",
    baseUrl: t.baseUrl,
    model: stepModel || t.model,
    apiKeyEnv: t.apiKeyEnv,
    apiKeyVault: t.apiKeyVault,
    projectDir: dirname(dirname(runDir)),
    lang: t.lang,
    edgeBin: (CFG?.feature?.("tts.bin") as string) || undefined,
    speekCacheDir: CFG?.speekCacheDir,
  };
}

/** Split a narration into sentence parts for tts-mode multi-segment subtitles. */
export function splitNarrationParts(text: string): string[] {
  return String(text || "").split(/\||[。！？!?；;]\n*/).map((x) => x.trim()).filter(Boolean);
}

export interface NarrationPart { audio: string; durMs: number; text: string }
export interface NarrationRow { index: number; durMs: number; text: string; parts?: NarrationPart[] }

/** Pre-generate every narration segment (strategy A) and return runner pacing rows. */
async function synthSceneNarrations(scene: DemoScene, runDir: string, job?: JobState): Promise<NarrationRow[]> {
  const narrations: NarrationRow[] = [];
  if (scene.surface === "film") {
    const cues = Array.isArray(scene.film?.cues) ? scene.film!.cues! : [];
    const total = cues.filter((c) => typeof c?.text === "string" && c.text.trim()).length;
    for (let i = 0; i < cues.length; i++) {
      const text = String(cues[i]?.text || "");
      if (!text.trim()) continue;
      const voice = typeof cues[i].voice === "string" ? cues[i].voice : undefined;
      const r = await synthNarration(applyScenePronounce(scene, undefined, text, sharedPronounceRules()), ttsOptsFor(scene, runDir, i, voice));
      (job ? (job.narrationDurs ||= {}) : {})[i] = r.durMs;
      narrations.push({ index: i, durMs: r.durMs, text });
      if (job) publish(job, { ttsDone: narrations.length, ttsTotal: total, engine: "tts" });
    }
    return narrations;
  }
  const total = scene.steps.filter((s) => s.narration).length;
  for (let i = 0; i < scene.steps.length; i++) {
    const text = scene.steps[i].narration;
    if (!text) continue;
    const ttsMode = String((scene.steps[i].subtitle as Record<string, unknown> | undefined)?.mode || "") === "tts";
    const parts = ttsMode ? splitNarrationParts(text) : [];
    if (parts.length > 1) {
      const audioParts: NarrationPart[] = [];
      let sum = 0;
      for (let p = 0; p < parts.length; p++) {
        const opts = ttsOptsFor(scene, runDir, i);
        opts.outPath = join(runDir, `narration-${String(i).padStart(2, "0")}-${String(p + 1).padStart(2, "0")}.mp3`);
        // rewrite TTS input only; parts[] (subtitle cues / timeline) keep the original text
        const r = await synthNarration(applyScenePronounce(scene, scene.steps[i], parts[p], sharedPronounceRules()), opts);
        audioParts.push({ audio: `narration-${String(i).padStart(2, "0")}-${String(p + 1).padStart(2, "0")}.mp3`, durMs: r.durMs, text: parts[p] });
        sum += r.durMs;
      }
      (job ? (job.narrationDurs ||= {}) : {})[i] = sum;
      (job as { narrationParts?: Record<number, NarrationPart[]> }).narrationParts = (job as { narrationParts?: Record<number, NarrationPart[]> }).narrationParts || {};
      (job as { narrationParts?: Record<number, NarrationPart[]> }).narrationParts![i] = audioParts;
      narrations.push({ index: i, durMs: sum, text, parts: audioParts });
    } else {
      const r = await synthNarration(applyScenePronounce(scene, scene.steps[i], text, sharedPronounceRules()), ttsOptsFor(scene, runDir, i));
      (job ? (job.narrationDurs ||= {}) : {})[i] = r.durMs;
      narrations.push({ index: i, durMs: r.durMs, text });
    }
    if (job) publish(job, { ttsDone: narrations.length, ttsTotal: total, engine: "tts" });
  }
  return narrations;
}

/** Inline project-local custom block HTML into the runner scene (author-controlled files). */
function resolveCustomBlocks(scene: DemoScene, projectDirAbs: string): DemoScene {
  const clone = JSON.parse(JSON.stringify(scene)) as DemoScene;
  for (const step of clone.steps) {
    const ov = step.overlay;
    if (!ov || ov.type !== "block" || ov.block !== "custom") continue;
    const src = String(ov.src || "");
    if (!src || src.startsWith("/") || src.includes("..")) throw new Error(`custom block src invalid: ${JSON.stringify(ov.src)} (relative path inside the project required)`);
    const abs = resolveProjectReadPath(projectDirAbs, src);
    if (!abs) throw new Error(`custom block not found: ${src} (expected in the project or its shared root)`);
    const st = statSync(abs);
    if (st.size > 300_000) throw new Error(`custom block too large: ${src} (${st.size}B > 300KB)`);
    (ov as { html?: string }).html = readFileSync(abs, "utf8");
  }
  return clone;
}

/** Fold one generation progress frame into the job + publish it (no polling). */
function applyGenProgress(job: JobState, ev: GenerationProgressEvent): void {
  const rows = (job.gen ||= {});
  if (ev.kind === "step-start") {
    rows[ev.id] = { id: ev.id, action: ev.action, state: "running", level: ev.level };
  } else if (ev.kind === "step-done") {
    rows[ev.id] = { ...(rows[ev.id] || { id: ev.id, action: ev.action, level: ev.level }), state: "done", durationMs: ev.durationMs, ...(ev.file ? { file: ev.file } : {}) };
  } else {
    rows[ev.id] = { ...(rows[ev.id] || { id: ev.id, action: ev.action, level: ev.level }), state: ev.blocked ? "blocked" : "error", durationMs: ev.durationMs, error: ev.error };
  }
  publish(job, { gen: rows[ev.id] });
}

async function runPipeline(job: JobState, dir: string, scene: DemoScene, runDir: string, opts: RunOpts): Promise<void> {
  job.runDir = runDir;
  job.projectDir = dir;
  const desktop = scene.surface === "desktop";
  const film = scene.surface === "film";
  if (film && opts.mode === "live") { setPhase(job, "error", "live mode is not supported for surface=film (use record or check)"); return; }
  if (!desktop && !film) {
    // Preflight: stale/refsStale warn (never block) so a re-picked upstream is
    // visible in the run report before the recording starts.
    for (const row of generatedStepsStatus(dir, scene)) {
      for (const msg of row.warnings) job.warnings.push(`ai-gen "${row.id}": ${msg}`);
      if (row.videoTask && !row.hasCandidates) job.warnings.push(`ai-gen "${row.id}": video task ${row.videoTask.status} (no candidate yet; /gen/video/status or CLI gen-video-status)`);
    }
    const genAbort = new AbortController();
    genAborts.set(job.projectId, genAbort);
    try {
      scene = await materializeGeneratedSteps(scene, dir, {
        invokeAI: CFG?.invokeAI,
        asrService: asrServiceNow(),
        configDir: CFG?.configDir,
        onWarning: (msg) => job.warnings.push(msg),
        concurrency: opts.genConcurrency ?? (scene.generation as { concurrency?: number } | undefined)?.concurrency,
        signal: genAbort.signal,
        onProgress: (ev: GenerationProgressEvent) => applyGenProgress(job, ev),
      });
    } finally {
      genAborts.delete(job.projectId);
    }
  }
  // ── include expansion: sub-scene references become media video segments ──
  // Runs before media prep/TTS; record:true records the sub-scene with the same CLI
  // in a child process (no polling). The expanded scene is snapshotted so compose
  // does not need to re-expand (and never re-records).
  if ((scene.steps as Array<Record<string, unknown>>).some((st) => st.action === "include")) {
    if (desktop) { setPhase(job, "error", "include steps need the browser surface (they expand to media segments)"); return; }
    setPhase(job, "planning");
    try {
      const exp = await expandIncludes({
        resolveProjectDir: (id) => resolveIncludeProjectDir(dir, id, (key) => requireProject(key).dir),
        masterDir: dir,
        runDir,
        scene,
        mode: opts.mode,
        checkRecordIncludes: opts.recordIncludes === true,
        cliPath: join(CFG!.extDir, "cli", "aiti-video-studio.mjs"),
        onLog: (m) => job.warnings.push(`[include] ${m}`),
      });
      scene = exp.scene;
      job.scene = scene;
      writeIncludesManifest(runDir, exp.included);
      writeFileSync(join(runDir, "scene-expanded.json"), JSON.stringify(scene, null, 2), "utf8");
    } catch (e) {
      setPhase(job, "error", String((e as Error).message || e));
      return;
    }
    setPhase(job, opts.mode === "record" ? "tts" : "recording");
  }
  const killTimer = setTimeout(() => { killers.get(job.projectId)?.("watchdog"); }, KILL_TIMER_MS);
  const archive = opts.mode === "record" || (opts.mode === "live" && opts.compose);
  try {
    // Resolve the browser for this run before any browser is launched. Browser-surface
    // runs fail fast when no Chromium is available; desktop runs keep a missing-browser
    // warning so pure os-* recordings still work (shell/timeline choose a browser lazily).
    try {
      const choice = (opts.browserChoice || browserChoiceForSession(opts.sessionId)) as JobBrowserInfo["choice"];
      if (desktop) {
        try {
          const r = await resolveChromiumForJob({ choice });
          job.browser = { choice, executablePath: r.executablePath, source: r.source, ...(r.warning ? { warning: r.warning } : {}) };
          if (r.warning) job.warnings.push(`browser: ${r.warning}`);
        } catch (e) {
          job.browser = { choice, error: String((e as Error).message || e) };
        }
      } else {
        const r = await resolveChromiumForJob({ choice });
        job.browser = { choice, executablePath: r.executablePath, source: r.source, ...(r.warning ? { warning: r.warning } : {}) };
        if (r.warning) job.warnings.push(`browser: ${r.warning}`);
      }
    } catch (e) {
      setPhase(job, "error", String((e as Error).message || e));
      return;
    }

    // Headed-window resolution: explicit scene target.headless wins; otherwise the
    // session/global browser settings toggle (default headless) applies. A VNC
    // display always forces headed.
    const vncDisplay = job.display.startsWith("vnc");
    const sceneHeadless = typeof scene.target.headless === "boolean" ? scene.target.headless : null;
    const headlessResolution = resolveJobHeadless({ display: job.display, sceneHeadless, sessionId: opts.sessionId });
    const jobHeadless = headlessResolution.headless;
    if (!jobHeadless && !vncDisplay && sceneHeadless === null && !desktop && !film) {
      job.warnings.push(`browser window: headed (${headlessResolution.source}; debugging mode from session environment)`);
    }

    // ── phase 0: displays (service env usually has no DISPLAY) ──
    // desktop surface: host display for system-runner screen capture.
    if (desktop && job.display === "host" && !job.displayEnv) {
      const hd = await resolveHostDisplay();
      if (!hd) {
        setPhase(job, "error", "desktop host display not found (set AITI_HOST_DISPLAY/DISPLAY + XAUTHORITY, or use VNC)");
        return;
      }
      job.displayEnv = hd.env;
      job.displayInfo = { display: hd.display, vnc: false };
      job.warnings.push(hd.warning || `desktop host display ${hd.display}`);
      publish(job, { display: "host", displayName: hd.display });
    }

    // browser surface live mode: the headed browser also needs a visible display.
    // The pi-web service runs without DISPLAY, so borrow the logged-in desktop's
    // X display (same probe as the desktop surface) before spawning the runner.
    if (!desktop && (opts.mode === "live" || jobHeadless === false) && job.display === "host" && !job.displayEnv && !process.env.DISPLAY && process.platform === "linux") {
      const hd = await resolveHostDisplay();
      if (!hd) {
        setPhase(job, "error", "headed browser mode needs a visible desktop, but no X display was found (env DISPLAY is empty, host display probe failed). Log into the desktop session on this machine (X11 or Wayland with Xwayland), set AITI_HOST_DISPLAY + XAUTHORITY for a non-standard display, or switch the run display to the aiti-ui-env virtual VNC desktop (or turn off Show browser window).");
        return;
      }
      job.displayEnv = hd.env;
      job.warnings.push(hd.warning || `headed browser borrowed desktop display ${hd.display}`);
      publish(job, { display: "host", displayName: hd.display });
    }

    // ── phase 0: virtual display (aiti-ui-env), before TTS so failures are immediate ──
    if (job.display.startsWith("vnc")) {
      try {
        const vd = await ensureVirtualDisplay(job.display);
        job.displayEnv = vd.env;
        job.displayInfo = { display: vd.display, vnc: true, ...(vd.displayNum ? { displayNum: vd.displayNum } : {}), ...(vd.platform ? { platform: vd.platform } : {}), ...(vd.monitor ? { monitor: vd.monitor } : {}) };
        job.warnings.push(`running on aiti-ui-env virtual VNC display ${vd.display} (headless forced off)`);
        if (vd.warnings.length) job.warnings.push(...vd.warnings.slice(0, 3));
        publish(job, { display: job.display, displayName: vd.display });
      } catch (e) {
        setPhase(job, "error", String((e as Error).message || e));
        return;
      }
    }

    // ── phase 1: optional plan pre-parse (before media/TTS) ──
    if (!desktop && opts.mode !== "check" && scene.dynamic?.resolveAt === "plan" && scene.steps.some((st) => st.action === "dynamic")) {
      setPhase(job, "planning");
      const planDir = join(runDir, ".plan");
      mkdirSync(join(planDir, "shots"), { recursive: true });
      const planJobFile = join(planDir, "runner-job.json");
      writeFileSync(planJobFile, JSON.stringify({
        mode: "check", record: false, scene,
        vars: { ...(scene.vars || {}) }, target: { url: scene.target.url },
        // Browser language: explicit target.browserLanguage wins; otherwise follow
        // the scene's active narration language (legacy target.locale is ignored).
        locale: (scene.target as { browserLanguage?: string }).browserLanguage || scene.language || null,
        isMobile: (scene.target as { isMobile?: boolean }).isMobile === true,
        hasTouch: (scene.target as { hasTouch?: boolean }).hasTouch === true,
        viewport: scene.target.viewport || null,
        headless: jobHeadless,
        display: job.display || "host",
        // Windows has no DISPLAY: the monitor rectangle drives window position and capture.
        displayMonitor: job.displayInfo?.monitor ?? null,
        storageStateAbs: scene.target.storageState ? (scene.target.storageState.startsWith("/") ? scene.target.storageState : join(dir, scene.target.storageState)) : null,
        userDataDirAbs: (scene.target as { userDataDir?: string }).userDataDir ? ((scene.target as { userDataDir?: string }).userDataDir as string).startsWith("/") ? (scene.target as { userDataDir?: string }).userDataDir : join(dir, (scene.target as { userDataDir?: string }).userDataDir as string) : null,
        projectDir: dir, sharedRoot: resolveSharedRoot(dir), runDir: planDir, shotsDir: join(planDir, "shots"), videoDir: join(planDir, ".video"),
        browser: job.browser || null, browserChoice: job.browser?.choice || browserChoiceForSession(opts.sessionId),
        narrations: [], until: null, setupCleanup: opts.setupCleanup || null,
      }, null, 2), "utf8");
      const runnerPath = join(CFG!.extDir, "runner", "runner.mjs");
      const planExit = await spawnRunner(job, runnerPath, planJobFile);
      if (planExit.code !== 0 || job.error) throw new Error(job.error || `planner runner exited ${planExit.code}`);
      const planFile = join(planDir, "resolved-steps.json");
      if (!existsSync(planFile)) throw new Error("planner produced no resolved-steps.json");
      const resolved = JSON.parse(readFileSync(planFile, "utf8")) as ResolvedPlan;
      scene = applyResolvedToScene(scene, resolved);
      writeFileSync(join(runDir, "plan-resolved.json"), JSON.stringify(resolved, null, 2), "utf8");
      writeFileSync(join(runDir, "planned-scene.json"), JSON.stringify(scene, null, 2), "utf8");
      job.scene = scene;
      job.warnings.push("dynamic resolveAt=plan: resolver ran in a dry-run planning pass; plan may differ from a live page state and may have side effects");
      // The planning pass populated job.steps/camera state; the real record starts fresh.
      job.steps = {}; job.cameraMarks = {}; job.runEndMs = undefined; job.leadMs = undefined; job.frameCount = undefined;
      setPhase(job, "tts");
    }

    // ── phase 2: media assets (browser surface only) ──
    if (!desktop && !film) {
      try { await prepareMediaAssets(scene, dir, runDir); }
      catch (e) { setPhase(job, "error", String((e as Error).message || e)); return; }
    }

    // ── phase 3: tts pre-generation (strategy A: durations known before recording) ──
    const narrations = opts.mode === "check" ? [] : await synthSceneNarrations(scene, runDir, job);

    // ── phase 2: deterministic replay (runner child) ──
    const storageRaw = scene.target.storageState;
    const storageStateAbs = storageRaw ? (storageRaw.startsWith("/") ? storageRaw : join(dir, storageRaw)) : undefined;
    const jobFile = join(runDir, "runner-job.json");
    writeFileSync(jobFile, JSON.stringify({
      mode: opts.mode,
      record: opts.compose, // live archive flag (runner archives video only when compose requested)
      scene,
      film: scene.film || null,
      vars: { ...(scene.vars || {}) },
      target: { url: scene.target.url },
      // Browser language: explicit target.browserLanguage wins; otherwise follow
      // the scene's active narration language (legacy target.locale is ignored).
      locale: (scene.target as { browserLanguage?: string }).browserLanguage || scene.language || null,
      isMobile: (scene.target as { isMobile?: boolean }).isMobile === true,
      hasTouch: (scene.target as { hasTouch?: boolean }).hasTouch === true,
      viewport: scene.target.viewport || null,
      headless: jobHeadless,
      display: job.display || "host",
      displayMonitor: job.displayInfo?.monitor ?? null,
      storageStateAbs: storageStateAbs || null,
      userDataDirAbs: (scene.target as { userDataDir?: string }).userDataDir ? ((scene.target as { userDataDir?: string }).userDataDir as string).startsWith("/") ? (scene.target as { userDataDir?: string }).userDataDir : join(dir, (scene.target as { userDataDir?: string }).userDataDir as string) : null,
      projectDir: dir,
      sharedRoot: resolveSharedRoot(dir),
      runDir,
      shotsDir: join(runDir, "shots"),
      browser: job.browser || null,
      browserChoice: job.browser?.choice || browserChoiceForSession(opts.sessionId),
      videoDir: join(runDir, ".video"),
      narrations,
      until: Number.isInteger(opts.until) ? opts.until : null,
      // three-tier cleanup policy override (design surface: scene setup.cleanup → per-run param)
      setupCleanup: opts.setupCleanup || null,
      // runtime check-gate exception (scene.checks is the file-level one)
      checksMode: checksModeFor(opts),
    }, null, 2), "utf8");

    setPhase(job, "recording");

    // Ensure the portable suite is present before spawning the runner: the
    // desktop runner calls the bare `ffmpeg` command, and compose needs it too.
    // Dry-run/check mode records nothing, so do not trigger a download there.
    if (opts.mode !== "check" && (desktop || opts.compose) && !(await resolveBin("ffmpeg"))) {
      throw new Error("ffmpeg not found — install it or allow the portable cache download");
    }
    const runnerPath = join(CFG!.extDir, "runner", desktop ? "system-runner.mjs" : film ? "film-runner.mjs" : "runner.mjs");
    if (!existsSync(runnerPath)) throw new Error(`runner script missing: ${runnerPath} (deploy incomplete?)`);
    const exit = await spawnRunner(job, runnerPath, jobFile);
    if (exit.code !== 0 && !job.error) job.error = `runner exited with code ${exit.code}`;
    if (job.error) throw new Error(job.error);

    // ── phase 3: stitch (jpeg-stitch frames) + timeline + calibration (archived runs only) ──
    let videoFile: string | null = null;
    let videoDurationMs: number | null = null;
    const sceneSteps = scene.steps as Array<{ narration?: string; playbackSpeed?: number }>;
    if (archive) {
      const ffprobeBin = await resolveBin("ffprobe");
      if (!ffprobeBin) throw new Error("ffprobe not found (install ffmpeg suite)");
      if (existsSync(join(runDir, "frames", "frames.json"))) {
        setPhase(job, "stitching");
        const ffmpegBin = await resolveBin("ffmpeg");
        if (!ffmpegBin) throw new Error("ffmpeg not found (install ffmpeg suite)");
        const st = await stitchFrames({
          runDir, ffmpegBin, runEndMs: job.runEndMs ?? 0,
          onLog: (m) => { job.warnings.push(`[stitch] ${m}`); publish(job, { stitch: m }); },
        });
        job.leadMs = st.leadMs;
        job.captureMode = "jpeg-stitch";
        job.frameCount = st.frameCount;
        videoFile = st.file;
        videoDurationMs = st.durationMs;
        job.warnings.push(`jpeg-stitch: ${st.frameCount} frames, paint span ${st.paintSpanMs}ms, lead ${st.leadMs}ms`);
      } else {
        videoFile = videoFileIn(runDir);
        if (!videoFile) throw new Error("no recording found after runner (raw.mp4/raw.webm missing)");
        job.captureMode = desktop ? "video" : film ? "frames" : (videoFile.endsWith(".mp4") ? "jpeg-stitch" : "video");
        videoDurationMs = Math.round((await probeDuration(ffprobeBin, join(runDir, videoFile))) * 1000);
      }
      if (videoDurationMs === null) {
        videoDurationMs = Math.round((await probeDuration(ffprobeBin, join(runDir, videoFile))) * 1000);
      }
      job.videoDurationMs = videoDurationMs;
      const drift = videoDurationMs - ((job.runEndMs ?? 0) + (job.leadMs ?? 0));
      // The video may legitimately run a bit LONGER than the timeline (the target page
      // keeps repainting until capture stops — live tail, harmless). Only a SHORT video
      // means dropped frames → narration would overrun the picture → warn.
      if (drift < -DRIFT_WARN_MS) job.warnings.push(`video ${-drift}ms shorter than timeline (> ${DRIFT_WARN_MS}ms) — frames likely dropped, check subtitle alignment`);
      const rows = stepRows(job, sceneSteps);
      const lead = job.leadMs ?? 0;
      const cameras = Object.values(job.cameraMarks || {}).sort((a, b) => a.tStart - b.tStart);
      // Logical pauses: capture could not stop while guard/expect/AI-fix waited.
      // They stay in the video; the editor deducts the marked windows.
      let captureGaps: { count: number; deductMs: number } | null = null;
      try {
        const g = JSON.parse(readFileSync(join(runDir, "capture-gaps.json"), "utf8")) as { gaps?: Array<{ startVideoMs?: number; endVideoMs?: number }> };
        const gaps = Array.isArray(g.gaps) ? g.gaps : [];
        const deductMs = gaps.reduce((sum, gap) => sum + Math.max(0, Number(gap.endVideoMs || 0) - Number(gap.startVideoMs || 0)), 0);
        if (gaps.length) {
          captureGaps = { count: gaps.length, deductMs };
          job.warnings.push(`capture was not pausable for ${gaps.length} check/fix window(s) (${deductMs}ms to deduct when editing)`);
        }
      } catch { /* no logical pauses */ }
      writeFileSync(join(runDir, "timeline.json"), JSON.stringify({
        startedAt: 0, language: job.language ?? scene.language ?? null, videoFile, leadMs: lead, videoDurationMs, runEndMs: job.runEndMs ?? null, driftMs: drift,
        capture: { mode: job.captureMode, frames: job.frameCount ?? null, fps: scene.surface === "desktop" ? (Number(scene.system?.capture?.fps) || 30) : scene.surface === "film" ? (Number(scene.film?.fps) || 30) : (scene.capture?.fps ?? 30) },
        ...(captureGaps ? { captureGaps } : {}),
        ...(job.checkStats ? { checks: job.checkStats } : {}),
        mediaRendered: job.mode === "live" && (scene.steps?.some((st: any) => st.action === "media") || Object.values(job.steps).some((st) => st.action === "media")),
        camera: cameras, steps: rows,
      }, null, 2), "utf8");
    }

    // ── phase 4: composition ──
    if (archive && opts.compose && videoFile && videoDurationMs) {
      setPhase(job, "composing");
      const meta = await composeRunDir(job, dir, scene, runDir, videoFile, videoDurationMs);
      job.warnings.push(...meta.warnings.filter((w) => !job.warnings.includes(w)));
      job.outputDurationMs = meta.outputDurationMs;
      job.encoder = meta.encoder;
      job.formats = meta.formats;
      job.transitions = meta.transitions;
      job.cameraMoves = meta.cameraMoves;
      job.artifacts = artifactsFor(meta);
      try { cleanupTempAt(requireProject(job.projectId).dir, job.runId, false); } catch { /* regenerable */ }
    }

    setPhase(job, "done");
  } finally {
    clearTimeout(killTimer);
    killers.delete(job.projectId);
    pendingControls.delete(job.projectId);
    pumpQueue();
  }
}

function artifactsFor(meta: ComposeMeta): Record<string, string> {
  const out: Record<string, string> = { mp4: "final.mp4", srt: "final.srt", vtt: "final.vtt", report: "report.md" };
  if (meta.chapters) out.chapters = "chapters.txt";
  if (meta.waveformFile) out.waveform = meta.waveformFile;
  if (meta.verifyFile) out.verify = meta.verifyFile;
  if (meta.paceFile) out.pace = meta.paceFile;
  for (const f of meta.formats) out[f] = f;
  return out;
}

async function spawnRunner(job: JobState, runnerPath: string, jobFile: string): Promise<{ code: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [runnerPath, "--job", jobFile], {
        cwd: CFG!.extDir,
        env: {
          ...process.env,
          ...(job.displayEnv || {}),
          // portable ffmpeg cache first; system PATH remains as a fallback
          PATH: [binaryPathDir(), process.env.PATH].filter(Boolean).join(process.platform === "win32" ? ";" : ":"),
          // explicit module dirs for the runner (kept in sync with runner/runner.mjs)
          VIDEO_STUDIO_MODULE_DIRS: process.env.VIDEO_STUDIO_MODULE_DIRS || process.env.DEMO_STUDIO_MODULE_DIRS || "",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) { reject(e); return; }

    killers.set(job.projectId, (why) => {
      if (!job.error) job.error = `job cancelled (${why})`;
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } }, 3000);
    });
    writers.set(job.projectId, (obj) => {
      try { child.stdin?.write(JSON.stringify(obj) + "\n"); } catch { /* runner gone */ }
    });
    const queuedControls = pendingControls.get(job.projectId) || [];
    if (queuedControls.length) {
      pendingControls.delete(job.projectId);
      for (const c of queuedControls) {
        try { child.stdin?.write(JSON.stringify({ kind: "control", ...c }) + "\n"); } catch { /* gone */ }
      }
    }

    let stderrTail = "";
    child.stderr?.on("data", (d: Buffer) => { stderrTail = (stderrTail + d.toString()).slice(-8000); });

    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let ev: Record<string, unknown>;
      try { ev = JSON.parse(line); } catch { job.warnings.push(`runner unparsable line: ${line.slice(0, 120)}`); return; }
      handleRunnerEvent(job, ev);
    });

    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      reject(new Error(`runner spawn failed: ${(e as Error).message} (playwright installed in shared root?)`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      writers.delete(job.projectId);
      if (code !== 0 && stderrTail) job.warnings.push(`runner stderr tail: ${stderrTail.slice(-400)}`);
      resolve({ code: code ?? -1 });
    });
  });
}

/** Widget mirror for user-confirm steps; hosts/tests may swap it (default: env-gated channel). */
let interactionMirror: { enabled: () => boolean; channel: WidgetInteractionChannel } = {
  enabled: widgetInteractionEnabled,
  channel: widgetChannel,
};

/** Replace the interaction mirror (returns a restore function). */
export function configureInteractionMirror(next: typeof interactionMirror | null): () => void {
  const previous = interactionMirror;
  interactionMirror = next ?? { enabled: widgetInteractionEnabled, channel: widgetChannel };
  return () => { interactionMirror = previous; };
}

export function handleRunnerEvent(job: JobState, ev: Record<string, unknown>): void {
  const t = String(ev.t);
  const i = Number(ev.i);
  if (t === "video-origin") { job.leadMs = Number(ev.leadMs) || 0; return; }
  if (t === "capture-start") { job.captureMode = String(ev.kind || "jpeg-stitch"); publish(job, { capture: job.captureMode, size: ev.size }); return; }
  if (t === "run-start") { publish(job, { phase: "start", capture: ev.capture }); return; }
  if (t === "step-start") { job.steps[i] = { action: String(ev.action), state: "running", origin: ev.origin === "dynamic" ? "dynamic" : "scene", ...(Number.isInteger(Number(ev.sourceIndex)) && Number(ev.sourceIndex) >= 0 ? { sourceIndex: Number(ev.sourceIndex) } : {}) }; publish(job, { step: i, stepState: "running" }); return; }
  if (t === "step-end") {
    job.steps[i] = { ...(job.steps[i] || { action: String(ev.action) }), state: "done", tStart: Number(ev.tStart), tEnd: Number(ev.tEnd), shot: ev.shot ? String(ev.shot) : undefined, origin: ev.origin === "dynamic" ? "dynamic" : (job.steps[i]?.origin || "scene"), narration: ev.narration ? String(ev.narration) : job.steps[i]?.narration, narrationAudio: ev.narrationAudio ? String(ev.narrationAudio) : job.steps[i]?.narrationAudio, narrationDur: Number.isFinite(Number(ev.narrationDur)) ? Number(ev.narrationDur) : job.steps[i]?.narrationDur, ...(Number.isInteger(Number(ev.sourceIndex)) && Number(ev.sourceIndex) >= 0 ? { sourceIndex: Number(ev.sourceIndex) } : {}), ...(Number.isInteger(Number(ev.mediaIndex)) ? { mediaIndex: Number(ev.mediaIndex) } : {}), ...(Number.isFinite(Number(ev.mediaVolume)) ? { mediaVolume: Number(ev.mediaVolume) } : {}), ...(ev.mediaCaptured === true ? { mediaCaptured: true } : {}), ...(ev.mediaOverlay && typeof ev.mediaOverlay === "object" ? { mediaOverlay: ev.mediaOverlay } : {}), ...(ev.mediaConfig && typeof ev.mediaConfig === "object" ? { mediaConfig: ev.mediaConfig as Record<string, any> } : {}), ...(ev.captureBox && typeof ev.captureBox === "object" ? { captureBox: ev.captureBox as { x: number; y: number; width: number; height: number } } : {}) } as StepState;
    publish(job, { step: i, stepState: "done", tStart: Number(ev.tStart), tEnd: Number(ev.tEnd) });
    return;
  }
  if (t === "browser-segment") {
    const st = job.steps[i];
    if (st && ev.file) {
      st.browserSegment = { file: String(ev.file), durationMs: Number.isFinite(Number(ev.durationMs)) ? Number(ev.durationMs) : undefined, frames: Number.isFinite(Number(ev.frames)) ? Number(ev.frames) : undefined, leadMs: Number.isFinite(Number(ev.leadMs)) ? Number(ev.leadMs) : undefined };
      publish(job, { step: i, browserSegment: st.browserSegment });
    }
    return;
  }
  if (t === "step-skip") {
    const reason = ["when", "dependency", "control", "replay", "check-skip"].includes(String(ev.reason || ""))
      ? String(ev.reason) as StepState["skipReason"]
      : (ev.when ? "when" : undefined);
    job.steps[i] = {
      ...(job.steps[i] || { action: String(ev.action ?? "?") }),
      action: String(ev.action ?? job.steps[i]?.action ?? "?"),
      state: "skip",
      ...(reason ? { skipReason: reason } : {}),
      ...(Array.isArray(ev.missing) && ev.missing.length ? { missing: ev.missing.map(String) } : {}),
      ...(Number.isInteger(Number(ev.sourceIndex)) && Number(ev.sourceIndex) >= 0 ? { sourceIndex: Number(ev.sourceIndex) } : {}),
    };
    publish(job, { step: i, stepState: "skip", ...(reason ? { skipReason: reason } : {}) });
    return;
  }
  if (t === "step-error") {
    job.steps[i] = { action: String(ev.action), state: "error", tStart: Number(ev.tStart) || undefined, error: String(ev.error) };
    job.error = `step ${i} failed: ${String(ev.error)}`;
    publish(job, { step: i, stepState: "error", error: String(ev.error) });
    return;
  }
  if (t === "check-ok" || t === "check-fail" || t === "check-retry") {
    const stats = (job.checkStats ||= { byStep: {}, byKind: {}, fixes: 0, retries: 0 });
    const row = (stats.byStep[String(i)] ||= {});
    if (!row.action && job.steps[i]?.action) row.action = String(job.steps[i].action);
    const phase = ev.phase === "pre" ? "pre" : ev.phase === "post" ? "post" : null;
    const kind = String(ev.kind || "?");
    const kindStat = (stats.byKind[kind] ||= { ok: 0, fail: 0, ms: 0, retries: 0 });
    if (t === "check-retry") {
      stats.retries++;
      kindStat.retries++;
      if (phase) (row[phase] ||= { ok: 0, fail: 0, ms: 0, retries: 0 }).retries++;
      return;
    }
    if (phase) {
      const gate = (row[phase] ||= { ok: 0, fail: 0, ms: 0, retries: 0 });
      if (t === "check-ok") gate.ok++; else gate.fail++;
      gate.ms += Number(ev.ms) || 0;
    }
    if (t === "check-ok") kindStat.ok++; else kindStat.fail++;
    kindStat.ms += Number(ev.ms) || 0;
    return;
  }
  if (t === "fix-applied") {
    const stats = (job.checkStats ||= { byStep: {}, byKind: {}, fixes: 0, retries: 0 });
    stats.fixes++;
    const row = (stats.byStep[String(i)] ||= {});
    row.fixes = (row.fixes || 0) + 1;
    return;
  }
  if (t === "shot") { const st = job.steps[i]; if (st && !st.shot) st.shot = String(ev.file); return; }
  if (t === "warn") { job.warnings.push(String(ev.msg)); return; }
  if (t === "inspect") {
    (job.inspections ||= {})[i] = {
      kind: String(ev.kind || "action"), name: String(ev.name || ""), url: String(ev.url || ""),
      viewport: ev.viewport ?? null, dpr: Number(ev.dpr) || 1, scroll: ev.scroll ?? null,
      items: Array.isArray(ev.items) ? ev.items : [],
    };
    publish(job, { step: i, inspect: Array.isArray(ev.items) ? ev.items.length : 0 });
    return;
  }
  if (t === "camera") {
    const m = ev.mark as CameraMark | undefined;
    if (m && Number.isFinite(m.tStart)) {
      (job.cameraMarks ||= {})[i] = { ...m, index: i };
      publish(job, { camera: m.index ?? i, scale: m.scale });
    }
    return;
  }
  if (t === "frames") { job.frameCount = Number(ev.count) || 0; if (ev.leadMs !== undefined) job.leadMs = Number(ev.leadMs) || 0; return; }
  if (t === "tts-request") { resolveTtsRequest(job, ev); return; }
  if (t === "media-request") { resolveDynamicMediaRequest(job, ev); return; }
  if (t === "decision-request") {
    // long-horizon ai-decide steps declare their horizon via timeout (seconds) —
    // scale the tool budget so multi-step flows (bindings, wizards) can complete
    const tsec = Number(ev.timeoutSec) || 0;
    if (tsec > 90) setToolBudget(tsec * 1000, 16);
    resolveDecision(job, ev); return;
  }
  if (t === "fix-request") { resolveFix(job, ev); return; }
  if (t === "decision-resolved") {
    if (job.pendingDecision?.id === String(ev.id)) job.pendingDecision = null;
    // Keep the answer in status.json: the var it writes is otherwise invisible.
    const answers = ((job as unknown as { decisions?: Record<string, unknown> }).decisions) || {};
    answers[String(ev.id || "")] = { value: ev.value ?? null, via: ev.via || "ai" };
    (job as unknown as { decisions?: Record<string, unknown> }).decisions = answers;
    publish(job, { resolved: "decision", id: String(ev.id), via: ev.via || "ai" });
    persistStatus(job);
    return;
  }
  if (t === "interaction-request") {
    const id = String(ev.id);
    const kind = (["confirm", "choose", "input"].includes(String(ev.kind)) ? String(ev.kind) : "confirm") as "confirm" | "choose" | "input";
    job.pendingInteraction = {
      id, kind,
      prompt: String(ev.prompt || ""),
      detail: ev.detail ? String(ev.detail) : undefined,
      options: Array.isArray(ev.options) ? ev.options.map(String) : undefined,
      askedAt: Date.now(),
      timeoutSec: Number(ev.timeoutSec) || 0,
      onTimeout: ev.onTimeout ? String(ev.onTimeout) : undefined,
      onCancel: ev.onCancel ? String(ev.onCancel) : undefined,
      output: ev.output ? String(ev.output) : null,
    };
    persistStatus(job);
    // NOTE: never put `kind` in the extra payload — it would overwrite the frame's
    // transport discriminator (`kind:"job"`) and subscribers would drop the frame.
    publish(job, { pending: "interaction", interactionKind: kind, id, prompt: job.pendingInteraction.prompt, detail: job.pendingInteraction.detail, options: job.pendingInteraction.options, timeoutSec: job.pendingInteraction.timeoutSec, onTimeout: job.pendingInteraction.onTimeout, onCancel: job.pendingInteraction.onCancel });
    // Optional external mirror: the same question also opens in an aiti-desktop-widget
    // window (AITI_VS_WIDGET_INTERACTION=1). Whoever answers first wins; the panel stays
    // usable and the runner keeps ownership of the timeout.
    if (interactionMirror.enabled()) {
      const asked = job.pendingInteraction;
      const captureRegion = job.scene?.surface === "desktop" ? job.scene?.system?.capture?.region : undefined;
      void interactionMirror.channel
        .ask({ id, kind, prompt: asked.prompt, detail: asked.detail, options: asked.options, timeoutSec: asked.timeoutSec }, { avoid: captureRegion })
        .then((answer) => {
          if (!answer) return;
          answerInteraction(job.projectId, { id, approved: answer.approved, value: answer.value });
        })
        .catch((error) => {
          console.warn(`[widget-interaction] ask failed (${String((error as Error)?.message || error)}); panel card stays active`);
        });
    }
    return;
  }
  if (t === "interaction-resolved") {
    if (job.pendingInteraction?.id === String(ev.id)) job.pendingInteraction = null;
    interactionMirror.channel.cancel(String(ev.id));
    persistStatus(job);
    publish(job, { resolved: "interaction", id: String(ev.id), via: ev.via || "human", value: ev.value ?? null });
    return;
  }
  if (t === "tool-result") {
    const toolId = String(ev.id || "");
    const pending = pendingTools.get(job.projectId)?.get(toolId);
    if (pending) pending.resolve(ev as Record<string, unknown>);
    return;
  }
  if (t === "fix-applied") { job.pendingFix = null; publish(job, { step: i, fixApplied: true, patch: ev.patch ?? null }); return; }
  if (t === "run-end") { job.runEndMs = Number(ev.totalMs) || 0; job.pendingInteraction = null; if (ev.fixesUsed) job.warnings.push(`ai-fix used ${ev.fixesUsed} time(s) this run (patches written back to scene.json)`); return; }
  if (t === "film-progress") { publish(job, { film: { frame: Number(ev.frame) || 0, total: Number(ev.total) || 0 } }); return; }
  if (t === "fatal") { job.error = String(ev.error); publish(job); return; }
  if (t === "video") { return; /* artifact paths are resolved server-side after the runner exits */ }
  // ── scene.setup lifecycle events (runner/env-setup.mjs) → event bus + warnings ──
  // Payload must not carry `kind` (it would overwrite the frame's transport discriminator).
  if (t === "setup-error" || t === "setup-script-error" || t === "setup-stop-failed" || t === "setup-verify-error" || t === "setup-clean-skipped") {
    const msg = t === "setup-verify-error" ? String(ev.error || "setup verify failed")
      : t === "setup-clean-skipped" ? `setup clean skipped: ${ev.path} (${ev.reason})`
      : t === "setup-stop-failed" ? `setup service stop failed: ${ev.name}`
      : t === "setup-script-error" ? `postComplete script failed: ${ev.error}`
      : `setup service "${ev.name}" error: ${ev.error}`;
    job.warnings.push(msg);
    publish(job, { setupEvent: t, name: ev.name ?? null });
    return;
  }
  if (t === "setup-start-total" || t === "setup-start" || t === "setup-ready" || t === "setup-stop" || t === "setup-kept" || t === "setup-clean" || t === "setup-verify-ok" || t === "setup-script-log") {
    publish(job, { setupEvent: t, name: ev.name ?? null, reused: ev.reused, readyMs: ev.readyMs });
    return;
  }
}

function writeToRunner(projectId: string, obj: Record<string, unknown>): void {
  writers.get(projectId)?.(obj);
}

/** invokeAI has no built-in deadline — a hung provider would block the whole chain. */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timeout (${Math.round(ms / 1000)}s)`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
const AI_CALL_TIMEOUT_MS = 45_000;

/** Parse the AI answer into a schema-valid decision value. */
function extractDecisionValue(text: string, schema: unknown): { ok: boolean; value?: unknown; why?: string } {
  const t = String(text || "").trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  const candidate = (fence ? fence[1] : t).trim();
  const sch = (schema || {}) as { type?: string; enum?: unknown[] };
  const tryParse = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };
  let parsed = tryParse(candidate);
  if (parsed === undefined) {
    if (/^"[^"]*"$/.test(candidate) || /^'[^']*'$/.test(candidate)) {
      parsed = candidate.slice(1, -1);
    } else if (sch.type === "string") {
      // prose reply with a string schema: a quoted token wins, else the whole line
      const m = /"([^"]{1,120})"|「([^」]{1,120})」/.exec(candidate);
      parsed = m ? (m[1] || m[2]) : candidate;
    } else {
      return { ok: false, why: "answer is not JSON" };
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "tool" in (parsed as Record<string, unknown>)) {
    // A tool call is not an answer. Without this guard the object would be stringified
    // by the schema-coercion below and silently accepted as the decision value.
    return { ok: false, why: "reply is a tool call, not an answer" };
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "value" in (parsed as Record<string, unknown>)) {
    parsed = (parsed as Record<string, unknown>).value;
  }
  if (sch.type === "string" && parsed !== undefined && parsed !== null && typeof parsed !== "string") parsed = String(parsed);
  if (parsed === undefined || parsed === null || parsed === "") return { ok: false, why: "empty value" };
  if (Array.isArray(sch.enum) && sch.enum.length && !sch.enum.map(String).includes(String(parsed))) {
    return { ok: false, why: `value ${JSON.stringify(parsed)} not in enum [${sch.enum.join(", ")}]` };
  }
  return { ok: true, value: parsed };
}

/** Strip code fences / extract the first JSON object from an AI reply. */
function extractJson(text: string): Record<string, unknown> | null {
  const t = String(text || "").trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  const candidate = (fence ? fence[1] : t).trim();
  try { return JSON.parse(candidate) as Record<string, unknown>; } catch { /* maybe prose around it */ }
  const m = /\{[\s\S]*\}/.exec(candidate);
  if (!m) return null;
  try { return JSON.parse(m[0]) as Record<string, unknown>; } catch { return null; }
}

/** Model fallback chain for AI calls (feature ai.model): comma-separated provider/modelId. */
function aiModelChain(): Array<{ provider?: string; modelId?: string }> {
  const raw = String(CFG?.feature?.("ai.model") || "").trim();
  if (!raw) return [{}]; // host default
  const chain = raw.split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
    const i = s.indexOf("/");
    return i > 0 ? { provider: s.slice(0, i), modelId: s.slice(i + 1) } : {}; // bare token → host default
  });
  return chain.length ? chain : [{}];
}

/** Decision point: try the model chain (1 attempt each), fall back to ask-human. */
function resolveTtsRequest(job: JobState, ev: Record<string, unknown>): void {
  const id = String(ev.id || "");
  const text = String(ev.text || "");
  void (async () => {
    try {
      if (!id || !text.trim()) throw new Error("tts-request: id and text required");
      if (!job.scene || !job.runDir) throw new Error("tts-request: job has no scene/runDir");
      const r = await synthNarration(applyScenePronounce(job.scene, undefined, text, sharedPronounceRules()), ttsOptsForDynamic(job.scene, job.runDir, id, ev.voice ? String(ev.voice) : undefined));
      writeToRunner(job.projectId, { kind: "tts", id, file: r.file.split(/[\\/]/).pop(), durMs: r.durMs });
    } catch (e) {
      writeToRunner(job.projectId, { kind: "tts", id, error: String((e as Error).message || e) });
    }
  })();
}

function resolveDynamicMediaRequest(job: JobState, ev: Record<string, unknown>): void {
  const id = String(ev.id || "");
  const index = Math.max(1, Math.round(Number(ev.index) || 0));
  const step = ev.step && typeof ev.step === "object" ? ev.step as Record<string, any> : null;
  void (async () => {
    try {
      if (!id || !step || !index) throw new Error("media-request: id/index/step required");
      if (!job.runDir || !job.projectDir) throw new Error("media-request: job has no runDir/projectDir");
      const asset = await prepareDynamicMediaAsset(job.projectDir, job.runDir, step, index);
      writeToRunner(job.projectId, { kind: "media", id, asset });
    } catch (e) {
      writeToRunner(job.projectId, { kind: "media", id, error: String((e as Error).message || e) });
    }
  })();
}

// ── ai-decide / ai-fix tool loop ────────────────────────────────────────────
const TOOL_CALL_TIMEOUT_MS = 10_000;
// Budget/calls scale with the decision timeout: long-horizon flows (multi-step
// bindings, setup wizards) legitimately need minutes of tool driving. The scene
// step's timeout (seconds) signals the horizon: budget = max(90s, timeout*1000).
let TOOL_BUDGET_MS = 90_000;
let TOOL_MAX_CALLS = 8;
const TOOL_MAX_CONSECUTIVE_ERRORS = 2;
export function setToolBudget(ms: number, calls: number): void {
  TOOL_BUDGET_MS = Math.max(90_000, ms);
  if (calls > 0) TOOL_MAX_CALLS = Math.max(8, calls);
}

const TOOLS_SYSTEM = [
  "You are a UI-automation decision/repair engine inside a deterministic demo runner.",
  "You may call tools to inspect or drive the live page before answering.",
  "Tool call format (STRICT JSON, one per reply): {\"tool\":\"<name>\",\"args\":{...}}",
  "Final answer format: {\"value\": <decision>} for decisions, {\"patch\": {...}} for repairs.",
  "Never invent tool names. Never explain. Reply with exactly one JSON object.",
].join("\n");

interface ToolCallRow { name: string; argsDigest: string; ok: boolean; ms: number; error?: string }

/** Message content accepted by the host channel: text or multimodal parts. */
type MessageContent = string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;

const VISION_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Read a screenshot from the run directory as a multimodal image part.
 * Returns null when vision is off, the file is missing, or it is too large.
 */
function visionPart(job: JobState, shotRelPath: string | null | undefined): { type: "image"; data: string; mimeType: string } | null {
  if (!shotRelPath || !job.runDir) return null;
  if (CFG?.feature?.("ai.tools.vision") !== true) return null;
  try {
    const rel = String(shotRelPath).replace(/^[./\\]+/, "");
    if (rel.includes("..")) return null;
    const abs = join(job.runDir, "shots", rel);
    const st = statSync(abs);
    if (!st.isFile() || st.size > VISION_MAX_BYTES) return null;
    const mimeType = /\\.jpe?g$/i.test(abs) ? "image/jpeg" : /\\.webp$/i.test(abs) ? "image/webp" : "image/png";
    return { type: "image", data: readFileSync(abs).toString("base64"), mimeType };
  } catch { return null; }
}

/** Console/network tail captured by the runner, formatted for the model's evidence. */
function diagText(ev: Record<string, unknown>): string {
  // Noisy pages (analytics consoles, thousands of 404s) can be switched off scene-wide.
  if (CFG?.feature?.("ai.diagnostics") === false) return "";
  const consoleRows = Array.isArray(ev.console) ? (ev.console as Array<Record<string, unknown>>) : [];
  const netRows = Array.isArray(ev.network) ? (ev.network as Array<Record<string, unknown>>) : [];
  if (!consoleRows.length && !netRows.length) return "";
  const lines = ["\nDiagnostics (tail):"];
  for (const c of consoleRows.slice(-12)) lines.push(`  console.${String(c.level)}: ${String(c.text).slice(0, 200)}`);
  for (const n of netRows.slice(-8)) lines.push(`  net ${String(n.method || "GET")} ${String(n.status ?? n.error)} ${String(n.url).slice(0, 160)}`);
  return lines.join("\n");
}

/**
 * Append one tool exchange to <runDir>/ai-tools.jsonl. The status.json audit keeps
 * only a digest; this log keeps the payloads so a surprising run can be replayed.
 */
function logAiTool(job: JobState, row: { name: string; args: unknown; ok: boolean; ms: number; result?: unknown; error?: string }): void {
  if (!job.runDir) return;
  try {
    const clip = (v: unknown, max: number) => {
      const t = JSON.stringify(v ?? null) ?? "null";
      return t.length > max ? { truncated: true, preview: t.slice(0, max) } : JSON.parse(t);
    };
    appendFileSync(join(job.runDir, "ai-tools.jsonl"), JSON.stringify({
      ts: Date.now(),
      name: row.name,
      args: clip(row.args, 4000),
      ok: row.ok,
      ms: row.ms,
      ...(row.result !== undefined ? { result: clip(row.result, 8000) } : {}),
      ...(row.error ? { error: String(row.error).slice(0, 500) } : {}),
    }) + "\n", "utf8");
  } catch { /* diagnostics only */ }
}

const pendingTools = new Map<string, Map<string, { resolve: (r: Record<string, unknown>) => void; timer: NodeJS.Timeout }>>();

function toolPendingFor(projectId: string): Map<string, { resolve: (r: Record<string, unknown>) => void; timer: NodeJS.Timeout }> {
  let m = pendingTools.get(projectId);
  if (!m) { m = new Map(); pendingTools.set(projectId, m); }
  return m;
}

/** Ask the runner to run one tool; resolves with its tool-result (or a timeout error). */
function requestRunnerTool(job: JobState, name: string, args: Record<string, unknown>, opts: { mutations: boolean; allowAnyCdp: boolean }): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const id = `tool-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const pending = toolPendingFor(job.projectId);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: `tool ${name} timed out after ${TOOL_CALL_TIMEOUT_MS / 1000}s` });
    }, TOOL_CALL_TIMEOUT_MS);
    pending.set(id, { resolve: (msg) => { clearTimeout(timer); pending.delete(id); resolve({ ok: msg.ok === true, result: msg.result ?? null, error: msg.error ? String(msg.error) : undefined }); }, timer });
    writeToRunner(job.projectId, { kind: "tool", id, name, args, mutations: opts.mutations, allowAnyCdp: opts.allowAnyCdp });
  });
}

/** Feature switches for the tool loop (defaults chosen by the 2026-11-23 decisions). */
function toolPolicy(): { enabled: boolean; mutations: boolean; allowAnyCdp: boolean; maxCalls: number } {
  const feat = (k: string) => CFG?.feature?.(k);
  const enabled = feat("ai.tools.enabled") !== false;
  const mutations = feat("ai.tools.mutations") !== false;
  const allowAnyCdp = feat("ai.tools.allowAnyCdp") === true;
  const raw = Number(feat("ai.tools.maxCalls"));
  const maxCalls = Number.isFinite(raw) && raw >= 1 ? Math.min(16, Math.round(raw)) : TOOL_MAX_CALLS;
  return { enabled, mutations, allowAnyCdp, maxCalls };
}

function toolDigest(args: Record<string, unknown>): string {
  const text = JSON.stringify(args ?? {});
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function toolsPromptBlock(mutations: boolean, surface: "browser" | "desktop"): string {
  const catalog = aiToolCatalog({ mutations, surface });
  return [
    "Available tools:",
    ...catalog.map((t) => `- ${t.name}: ${t.desc} args=${JSON.stringify(t.args)}`),
  ].join("\n");
}

/**
 * Verify the page against a step's `until` assertion. Returns null when the answer is
 * acceptable, or a human-readable reason to feed back into the tool loop.
 * Desktop surfaces have no DOM, so `until` is skipped there.
 */
/** Normalize `until` (object | array of objects) into a list of assertions. */
function untilList(until: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(until)) return until.filter((u): u is Record<string, unknown> => !!u && typeof u === "object" && !Array.isArray(u));
  if (until && typeof until === "object") return [until as Record<string, unknown>];
  return [];
}

async function checkDecisionUntil(
  job: JobState,
  untilInput: unknown,
  desktopSurface: boolean,
  mutations: boolean,
  allowAnyCdp: boolean,
): Promise<string | null> {
  // `until` may carry several assertions; the answer is accepted only when every one
  // holds. The first failure is reported (with its index) so the model can fix that
  // specific thing instead of guessing.
  const list = untilList(untilInput);
  if (!list.length) return null;
  for (let i = 0; i < list.length; i++) {
    const reason = await checkOneUntil(job, list[i], desktopSurface, mutations, allowAnyCdp);
    if (reason) return list.length > 1 ? `#${i + 1}/${list.length} ${reason}` : reason;
  }
  return null;
}

async function checkOneUntil(
  job: JobState,
  until: Record<string, unknown>,
  desktopSurface: boolean,
  mutations: boolean,
  allowAnyCdp: boolean,
): Promise<string | null> {
  if (!until) return null;
  // Desktop has no DOM: the assertion targets a window (title/state) instead.
  const args: Record<string, unknown> = desktopSurface
    ? {
      title: String(until.window || until.selector || ""),
      state: until.state ? String(until.state) : "exists",
      ...(until.text !== undefined ? { text: String(until.text) } : {}),
      ...(until.timeoutMs !== undefined ? { timeoutMs: Number(until.timeoutMs) } : {}),
    }
    : {
      selector: String(until.selector || ""),
      state: until.state ? String(until.state) : "visible",
      ...(until.text !== undefined ? { text: String(until.text) } : {}),
      ...(until.timeoutMs !== undefined ? { timeoutMs: Number(until.timeoutMs) } : {}),
    };
  if (desktopSurface && !args.title) return null;
  if (!desktopSurface && !args.selector) return null;
  const r = await requestRunnerTool(job, desktopSurface ? "desktop.assert" : "page.assert", args, { mutations, allowAnyCdp });
  if (!r.ok) return `${desktopSurface ? "desktop.assert" : "page.assert"} failed to run: ${String(r.error || "unknown")}`;
  const res = (r.result || {}) as Record<string, unknown>;
  if (res.passed === true) return null;
  return String(res.reason || `assertion ${JSON.stringify(args)} did not pass`);
}

/** One AI turn inside the tool loop; returns parsed JSON or a parse failure reason. */
async function toolLoopTurn(
  job: JobState,
  messages: Array<{ role: "system" | "user" | "assistant"; content: MessageContent }>,
  caller: string,
): Promise<{ ok: boolean; json?: Record<string, unknown>; model?: string; raw?: string; why?: string }> {
  let lastErr = "no model configured";
  for (const m of aiModelChain()) {
    const tag = `${m.provider || "default"}/${m.modelId || "default"}`;
    try {
      const r = await withTimeout(
        CFG!.invokeAI!({ ...m, system: TOOLS_SYSTEM, messages, maxTokens: 1400, temperature: 0.2, reasoning: "off", caller }),
        AI_CALL_TIMEOUT_MS,
        `${tag} (${caller})`,
      );
      const textOut = String(r.text || "").trim();
      if (!textOut) {
        // an empty completion is almost always a transient provider hiccup — retry once
        const retry = await withTimeout(
          CFG!.invokeAI!({ ...m, system: TOOLS_SYSTEM, messages, maxTokens: 1400, temperature: 0.2, reasoning: "off", caller }),
          AI_CALL_TIMEOUT_MS,
          `${tag} (${caller} retry)`,
        );
        const retryJson = extractJson(retry.text);
        if (retryJson) return { ok: true, json: retryJson, model: `${retry.provider}/${retry.model}`, raw: String(retry.text || "").slice(0, 400) };
        lastErr = `${tag}: empty reply (retried once)`;
        continue;
      }
      const json = extractJson(textOut);
      if (json) return { ok: true, json, model: `${r.provider}/${r.model}`, raw: textOut.slice(0, 400) };
      lastErr = `${tag}: reply is not JSON — ${textOut.slice(0, 160)}`;
    } catch (e) {
      lastErr = `${tag}: ${String((e as Error).message || e).slice(0, 200)}`;
    }
  }
  return { ok: false, why: lastErr };
}

function resolveDecision(job: JobState, ev: Record<string, unknown>): void {
  const id = String(ev.id);
  const schema = ev.schema ?? null;
  const onTimeout = String(ev.onTimeout || "ask-human");
  job.pendingDecision = { id, prompt: String(ev.prompt || ""), output: String(ev.output || ""), askedAt: Date.now(), via: "ai" };
  persistStatus(job);
  publish(job, { pending: "decision", id });
  void (async () => {
    let value: unknown = undefined;
    let ok = false;
    let usedModel = "";
    let lastErr = "";
    const policy = toolPolicy();
    const calls: ToolCallRow[] = [];
    if (CFG?.invokeAI) {
      let domText = "";
      if (ev.dom && job.runDir) {
        try { domText = readFileSync(join(job.runDir, "shots", String(ev.dom)), "utf8").slice(0, 40000); } catch { /* evidence missing */ }
      }
      const desktopSurface = String(ev.surface || "") === "desktop";
      const windowsText = Array.isArray(ev.windows) && ev.windows.length
        ? `\nVisible windows:\n${JSON.stringify((ev.windows as unknown[]).slice(0, 40)).slice(0, 8000)}`
        : "";
      const regionText = ev.region ? `\nCapture region: ${JSON.stringify(ev.region)}` : "";
      const vp = ev.viewport && typeof ev.viewport === "object" ? ev.viewport as Record<string, unknown> : null;
      const viewportText = vp
        ? `\nPage viewport: ${Number(vp.width) || 0}x${Number(vp.height) || 0} (dpr ${Number(ev.dpr) || 1})${ev.scroll ? `, scroll ${JSON.stringify(ev.scroll)}` : ""}`
        : "";
      const userText = [
        `Decision point "${id}": ${String(ev.prompt || "")}`,
        `Surface: ${desktopSurface ? "desktop (no DOM; window list + capture region + screenshot path)" : "browser page"}`,
        `Expected answer shape: ${JSON.stringify(schema || { type: "string" })}`,
        viewportText,
        `Script vars: ${JSON.stringify(ev.vars || {})}`,
        desktopSurface ? `${windowsText}${regionText}${ev.shot ? `\nScreenshot: shots/${String(ev.shot)}` : ""}` : (domText ? `\nCurrent page DOM snapshot (truncated):\n${domText}` : "\n(no DOM evidence captured)"),
        diagText(ev),
        `\nRespond with STRICT JSON: {"value": ...}`,
      ].join("\n");
      // Vision: the screenshot goes in as an image part (feature ai.tools.vision)
      const firstImage = visionPart(job, ev.shot ? String(ev.shot) : null);
      const user: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> =
        firstImage ? [{ type: "text", text: userText }, firstImage] : userText;
      // Tool loop: the model may inspect/drive the page before answering. Tools run in
      // the runner (live page) while this job waits for the decision answer.
      if (policy.enabled) {
        const startedAt = Date.now();
        const toolPrompt = toolsPromptBlock(policy.mutations, desktopSurface ? "desktop" : "browser");
        const firstText = typeof user === "string" ? `${user}\n\n${toolPrompt}` : null;
        const messages: Array<{ role: "system" | "user" | "assistant"; content: MessageContent }> = [
          firstText === null
            ? { role: "user", content: [...(user as Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>), { type: "text", text: `\n\n${toolPrompt}` }] }
            : { role: "user", content: firstText },
        ];
        let consecutiveErrors = 0;
        let untilAttempts = 0;
        for (let round = 0; round <= policy.maxCalls; round++) {
          if (Date.now() - startedAt > TOOL_BUDGET_MS) { lastErr = `tool budget ${TOOL_BUDGET_MS / 1000}s exhausted`; break; }
          if (round === policy.maxCalls) { lastErr = `tool call limit ${policy.maxCalls} reached without a final answer`; break; }
          const turn = await toolLoopTurn(job, messages, "aiti-video-studio/decide-tools");
          if (!turn.ok) { lastErr = turn.why; job.warnings.push(`decision "${id}": turn ${round + 1} failed — ${turn.why.slice(0, 160)}`); break; }
          const toolName = typeof turn.json.tool === "string" ? String(turn.json.tool) : "";
          if (!toolName) {
            // final answer — but first prove the page really reached the target state
            const ex = extractDecisionValue(JSON.stringify(turn.json), schema);
            if (ex.ok) {
              const untilRaw = ev.until ?? null;
              const until = untilList(untilRaw)[0] || null;
              const untilRetries = until && Number.isFinite(Number(until.retries)) ? Math.max(0, Math.min(6, Number(until.retries))) : 3;
              const reason = await checkDecisionUntil(job, untilRaw, desktopSurface, policy.mutations, policy.allowAnyCdp);
              if (!reason) { value = ex.value; ok = true; usedModel = turn.model; break; }
              if (untilRetries <= 0 || untilAttempts >= untilRetries) {
                lastErr = `answer rejected by step.until after ${untilAttempts + 1} attempt(s): ${reason}`;
                break;
              }
              untilAttempts++;
              job.warnings.push(`decision "${id}": answer rejected by until — ${reason}; asking the model to continue`);
              publish(job, { pending: "decision", id, retry: untilAttempts, reason });
              // Feed back fresh evidence, not just words: models otherwise repeat the same
              // answer because nothing in their context changed.
              // Keep the feedback small: a huge snapshot plus the original evidence trips
              // some providers into returning an empty completion.
              const freshT0 = Date.now();
              const freshName = desktopSurface ? "desktop.windows" : "page.snapshot";
              const freshArgs = desktopSurface ? {} : { maxChars: 4000 };
              const fresh = await requestRunnerTool(job, freshName, freshArgs, { mutations: policy.mutations, allowAnyCdp: policy.allowAnyCdp });
              logAiTool(job, { name: freshName, args: { ...freshArgs, reason: "until-retry" }, ok: fresh.ok, ms: Date.now() - freshT0, result: fresh.result, error: fresh.error });
              const freshView = fresh.ok
                ? (desktopSurface
                  ? JSON.stringify((fresh.result as Record<string, unknown>)?.windows ?? []).slice(0, 2500)
                  : String((fresh.result as Record<string, unknown>)?.dom || "").slice(0, 4000))
                : "";
              messages.push({
                role: "user",
                content: [
                  `You answered ${JSON.stringify(turn.json)}, but the page does not satisfy step.until yet — ${reason}`,
                  freshView ? `\nFresh state read right now (${desktopSurface ? "windows" : "DOM"}):\n${freshView}` : "",
                  `\nThe task is NOT done. Use tools to finish it, then answer again. Do not repeat the same answer without changing the page.`,
                ].join(""),
              });
              continue;
            }
            lastErr = `${ex.why} — reply: ${JSON.stringify(turn.json).slice(0, 160)}`;
            job.warnings.push(`decision "${id}": turn ${round + 1} unusable reply — ${turn.raw.slice(0, 160)}`);
            break;
          }
          const rawArgs = turn.json.args;
          const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {};
          const t0 = Date.now();
          const r = await requestRunnerTool(job, toolName, args, { mutations: policy.mutations, allowAnyCdp: policy.allowAnyCdp });
          const row: ToolCallRow = { name: toolName, argsDigest: toolDigest(args), ok: r.ok, ms: Date.now() - t0, ...(r.error ? { error: r.error.slice(0, 200) } : {}) };
          calls.push(row);
          logAiTool(job, { name: toolName, args, ok: r.ok, ms: row.ms, result: r.result, error: r.error });
          if (!r.ok) consecutiveErrors++; else consecutiveErrors = 0;
          const shotFile = r.ok && r.result && typeof r.result === "object"
            ? String((r.result as Record<string, unknown>).file || "") : "";
          const shotImage = shotFile ? visionPart(job, shotFile) : null;
          const toolText = r.ok
            ? `You called ${toolName} with ${JSON.stringify(args)}.\nResult: ${JSON.stringify(r.result).slice(0, 20000)}\n\nNext: another {"tool":...} or the final answer.`
            : `You called ${toolName} with ${JSON.stringify(args)}.\nError: ${String(r.error || "failed").slice(0, 400)}\n\nNext: another {"tool":...} or the final answer.`;
          messages.push({
            role: "user",
            content: shotImage
              ? [{ type: "text", text: `${toolText}\n\nThe screenshot you just took is attached.` }, shotImage]
              : toolText,
          });
          job.toolCalls = [...(job.toolCalls || []), row];
          if (consecutiveErrors >= TOOL_MAX_CONSECUTIVE_ERRORS) { lastErr = `tool loop aborted after ${consecutiveErrors} consecutive tool errors`; break; }
        }
        if (calls.length) {
          job.warnings.push(`decision "${id}": ${calls.length} tool call(s) — ${calls.map((c) => `${c.name}${c.ok ? "" : "(err)"}`).join(", ")}`);
          publish(job, { toolCalls: calls.length });
        }
      }
      if (!ok) {
        for (const m of aiModelChain()) {
          const tag = `${m.provider || "default"}/${m.modelId || "default"}`;
          try {
            const r = await withTimeout(CFG.invokeAI({ ...m, system: DECISION_SYSTEM, messages: [{ role: "user", content: user }], maxTokens: 400, temperature: 0.2, reasoning: "off", caller: "aiti-video-studio/decide" }), AI_CALL_TIMEOUT_MS, tag);
            const ex = extractDecisionValue(r.text, schema);
            if (ex.ok) {
              // The fallback path must honour step.until too — otherwise a single-shot
              // answer could silently accept a page that never reached the target state.
              const untilErr = await checkDecisionUntil(job, ev.until ?? null, desktopSurface, policy.mutations, policy.allowAnyCdp);
              if (untilErr) { lastErr = `answer rejected by step.until: ${untilErr}`; continue; }
              value = ex.value;
              ok = true;
              usedModel = `${r.provider}/${r.model}`;
              break;
            }
            lastErr = `${ex.why} — reply: ${String(r.text || "").slice(0, 160)}`;
          } catch (e) { lastErr = String((e as Error).message || e).slice(0, 200); }
        }
      }
    } else lastErr = "invokeAI unavailable (host core too old)";

    if (ok) {
      job.lastAiModel = usedModel;
      writeToRunner(job.projectId, { kind: "decision", id, value, via: "ai" });
      if (job.pendingDecision?.id === id) job.pendingDecision = null;
      publish(job, { resolved: "decision", id, via: "ai", model: job.lastAiModel });
    } else if (onTimeout === "abort") {
      writeToRunner(job.projectId, { kind: "decision", id, error: `AI decision unavailable: ${lastErr}` });
      if (job.pendingDecision?.id === id) job.pendingDecision = null;
      publish(job, { resolved: "decision", id, via: "none" });
    } else {
      // keep pending: a human answers via POST /decide-answer while the runner waits
      if (job.pendingDecision?.id === id) job.pendingDecision.via = "human";
      job.warnings.push(`decision "${id}": AI unavailable (${lastErr}) — waiting for a human answer (ask-human)`);
      persistStatus(job);
      publish(job, { pending: "decision", id, via: "human", error: lastErr });
    }
  })();
}
/** Step failure self-heal: AI proposes a patch; applied one is written back to scene.json. */
function resolveFix(job: JobState, ev: Record<string, unknown>): void {
  const id = String(ev.id);
  const i = Number(ev.i);
  job.pendingFix = { i, error: String(ev.error || ""), askedAt: Date.now() };
  persistStatus(job);
  publish(job, { pending: "fix", i, error: String(ev.error || "") });
  void (async () => {
    let patch: Record<string, unknown> | null = null;
    let lastErr = "";
    const tried: string[] = [];
    const fixKeys = fixableKeysFor(String(ev.surface || ""));
    if (CFG?.invokeAI) {
      let domText = "";
      if (ev.dom && job.runDir) {
        try { domText = readFileSync(join(job.runDir, "shots", String(ev.dom)), "utf8").slice(0, 40000); } catch { /* evidence missing */ }
      }
      const userText = [
        `Step ${i} (${String(ev.action || "")}) failed: ${String(ev.error || "")}`,
        `Step definition: ${JSON.stringify(ev.step || {})}`,
        ev.check ? `Failed gate (${String((ev.check as Record<string, unknown>).phase || "")}): ${JSON.stringify((ev.check as Record<string, unknown>).results || (ev.check as Record<string, unknown>).item || {})}` : "",
        `Script vars: ${JSON.stringify(ev.vars || {})}`,
        domText ? `\nPage DOM snapshot (truncated):\n${domText}` : "\n(no DOM evidence)",
        diagText(ev),
        `\nReturn STRICT JSON patch (whitelisted keys only), or {} when unrepairable.`,
      ].filter(Boolean).join("\n");
      const fixImage = visionPart(job, ev.shot ? String(ev.shot) : null);
      const user: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> =
        fixImage ? [{ type: "text", text: userText }, fixImage] : userText;
      // Tool loop: repairs may inspect (and drive) the live page to find the right
      // selector/handler before proposing a patch. Mutations follow the same gate.
      const policy = toolPolicy();
      if (policy.enabled) {
        const startedAt = Date.now();
        const calls: ToolCallRow[] = [];
        const fixToolPrompt = toolsPromptBlock(policy.mutations, "browser");
        const fixFirstText = typeof user === "string" ? `${user}\n\n${fixToolPrompt}` : null;
        const messages: Array<{ role: "system" | "user" | "assistant"; content: MessageContent }> = [
          fixFirstText === null
            ? { role: "user", content: [...(user as Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>), { type: "text", text: `\n\n${fixToolPrompt}` }] }
            : { role: "user", content: fixFirstText },
        ];
        let consecutiveErrors = 0;
        for (let round = 0; round < policy.maxCalls; round++) {
          if (Date.now() - startedAt > TOOL_BUDGET_MS) { tried.push("tool-budget"); break; }
          const turn = await toolLoopTurn(job, messages, "aiti-video-studio/fix-tools");
          if (!turn.ok) { tried.push(`tools: ${turn.why}`); break; }
          const toolName = typeof turn.json.tool === "string" ? String(turn.json.tool) : "";
          if (!toolName) {
            let cand: Record<string, unknown> | null = turn.json;
            if (cand && typeof cand.patch === "object" && cand.patch && !Array.isArray(cand.patch)) cand = cand.patch as Record<string, unknown>;
            const filtered: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(cand || {})) {
              if (fixKeys.has(k) && v !== null && v !== undefined && v !== "") filtered[k] = v;
            }
            if (Object.keys(filtered).length) {
              // Verify the repair before accepting it: a patch whose selector still does
              // not exist would burn a heal slot on a retry that cannot work. Failures are
              // fed back so the model can fix its own proposal in the same loop.
              const verify = await verifyPatch(job, filtered, policy, i);
              if (verify) {
                tried.push(`patch rejected: ${verify}`);
                job.warnings.push(`step ${i} ai-fix: proposed patch rejected — ${verify}`);
                publish(job, { pending: "fix", i, retry: "patch-verify", reason: verify });
                const repoT0 = Date.now();
                const fresh = await requestRunnerTool(job, "page.snapshot", { maxChars: 6000 }, { mutations: policy.mutations, allowAnyCdp: policy.allowAnyCdp });
                logAiTool(job, { name: "page.snapshot", args: { maxChars: 6000, reason: "patch-verify" }, ok: fresh.ok, ms: Date.now() - repoT0, result: fresh.result, error: fresh.error });
                const freshDom = fresh.ok ? String((fresh.result as Record<string, unknown>)?.dom || "").slice(0, 6000) : "";
                messages.push({
                  role: "user",
                  content: `Your patch ${JSON.stringify(filtered)} was rejected: ${verify}${freshDom ? `\n\nFresh DOM read right now:\n${freshDom}` : ""}\n\nPropose a corrected patch (or another tool call). Do not repeat the same selector.`,
                });
                continue;
              }
              patch = filtered;
              job.lastAiModel = turn.model;
            }
            else tried.push(`tools: no-whitelisted-keys(${JSON.stringify(turn.json).slice(0, 80)})`);
            break;
          }
          const rawArgs = turn.json.args;
          const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {};
          const t0 = Date.now();
          const r = await requestRunnerTool(job, toolName, args, { mutations: policy.mutations, allowAnyCdp: policy.allowAnyCdp });
          calls.push({ name: toolName, argsDigest: toolDigest(args), ok: r.ok, ms: Date.now() - t0, ...(r.error ? { error: r.error.slice(0, 200) } : {}) });
          logAiTool(job, { name: toolName, args, ok: r.ok, ms: Date.now() - t0, result: r.result, error: r.error });
          if (!r.ok) consecutiveErrors++; else consecutiveErrors = 0;
          const fixShotFile = r.ok && r.result && typeof r.result === "object"
            ? String((r.result as Record<string, unknown>).file || "") : "";
          const fixShotImage = fixShotFile ? visionPart(job, fixShotFile) : null;
          const fixToolText = r.ok
            ? `You called ${toolName} with ${JSON.stringify(args)}.\nResult: ${JSON.stringify(r.result).slice(0, 20000)}\n\nNext: another {"tool":...} or {"patch":{...}}.`
            : `You called ${toolName} with ${JSON.stringify(args)}.\nError: ${String(r.error || "failed").slice(0, 400)}\n\nNext: another {"tool":...} or {"patch":{...}}.`;
          messages.push({
            role: "user",
            content: fixShotImage
              ? [{ type: "text", text: `${fixToolText}\n\nThe screenshot you just took is attached.` }, fixShotImage]
              : fixToolText,
          });
          job.toolCalls = [...(job.toolCalls || []), calls[calls.length - 1]];
          if (consecutiveErrors >= TOOL_MAX_CONSECUTIVE_ERRORS) { tried.push(`tools: ${consecutiveErrors} consecutive errors`); break; }
        }
        if (calls.length) {
          job.warnings.push(`step ${i} ai-fix: ${calls.length} tool call(s) — ${calls.map((c) => `${c.name}${c.ok ? "" : "(err)"}`).join(", ")}`);
          publish(job, { toolCalls: calls.length });
        }
      }
      if (!patch) for (const m of aiModelChain()) {
        const tag = `${m.provider || "default"}/${m.modelId || "default"}`;
        try {
          const r = await withTimeout(CFG.invokeAI({ ...m, system: FIX_SYSTEM, messages: [{ role: "user", content: user }], maxTokens: 500, temperature: 0.2, reasoning: "off", caller: "aiti-video-studio/fix" }), AI_CALL_TIMEOUT_MS, tag);
          let p = extractJson(r.text);
          if (p && typeof p === "object" && p.patch && typeof p.patch === "object" && !Array.isArray(p.patch)) {
            p = p.patch as Record<string, unknown>; // tolerate {"patch": {...}} wrappers
          }
          if (!p || typeof p !== "object") { tried.push(`${tag}: not-json`); lastErr = `not a JSON object — reply: ${String(r.text || "").slice(0, 120)}`; continue; }
          const filtered: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(p)) {
            if (fixKeys.has(k) && v !== null && v !== undefined && v !== "") filtered[k] = v;
          }
          if (Object.keys(filtered).length === 0) {
            // structurally JSON but nothing usable — try the next model in the chain
            tried.push(`${tag}: no-whitelisted-keys(${String(r.text || "").slice(0, 80)})`);
            lastErr = `model ${tag} returned no whitelisted patch keys`;
            continue;
          }
          const legacyVerify = await verifyPatch(job, filtered, { mutations: policy.mutations, allowAnyCdp: policy.allowAnyCdp }, i);
          if (legacyVerify) {
            tried.push(`${tag}: patch rejected (${legacyVerify})`);
            lastErr = `patch rejected: ${legacyVerify}`;
            continue;
          }
          patch = filtered;
          job.lastAiModel = `${r.provider}/${r.model}`;
          break;
        } catch (e) { tried.push(`${tag}: throw`); lastErr = String((e as Error).message || e).slice(0, 200); }
      }
    } else lastErr = "invokeAI unavailable (host core too old)";

    if (patch && Object.keys(patch).length) {
      const applied = writeBackPatch(job, i, patch);
      writeToRunner(job.projectId, { kind: "fix", id, i, patch });
      job.warnings.push(`step ${i} patched by AI${applied ? " (written back to scene.json)" : " (write-back skipped: scene update invalid)"}: ${JSON.stringify(patch)}`);
      persistStatus(job);
      publish(job, { resolved: "fix", i, patch });
    } else {
      job.warnings.push(`step ${i} ai-fix: no usable patch — ${tried.join(" | ") || lastErr}`);
      writeToRunner(job.projectId, { kind: "fix", id, i, error: `ai-fix unavailable: ${lastErr || "no usable patch"}` });
      if (job.pendingFix?.i === i) job.pendingFix = null;
      publish(job, { resolved: "fix", i, via: "none", error: lastErr });
    }
  })();
}

/**
 * Pre-flight check for a proposed repair patch. Returns null when the patch looks
 * applicable, or a reason string to feed back to the model.
 * Only the browser surface can be verified cheaply (selector existence); desktop
 * patches are limited to the app whitelist the runner itself enforces.
 */
async function verifyPatch(job: JobState, patch: Record<string, unknown>, policy: { mutations: boolean; allowAnyCdp: boolean }, stepIndex = -1): Promise<string | null> {
  const selector = typeof patch.selector === "string" ? patch.selector.trim() : "";
  if (selector) {
    const r = await requestRunnerTool(job, "page.assert", { selector, state: "attached", timeoutMs: 1200 }, policy);
    if (!r.ok) return `could not check selector "${selector}" (${String(r.error || "runner error")})`;
    const res = (r.result || {}) as Record<string, unknown>;
    logAiTool(job, { name: "page.assert", args: { selector, state: "attached", reason: "patch-verify" }, ok: true, ms: 0, result: res });
    if (res.passed === false) return `selector "${selector}" does not exist on the page`;
  }
  if (Array.isArray(patch.fx)) {
    // fx rows reference selectors of their own; a typo there silently renders nothing
    for (const fx of patch.fx as Array<Record<string, unknown>>) {
      const s2 = typeof fx?.selector === "string" ? fx.selector.trim() : "";
      if (!s2) continue;
      const r = await requestRunnerTool(job, "page.assert", { selector: s2, state: "attached", timeoutMs: 1200 }, policy);
      const passed = r.ok && (r.result as Record<string, unknown> | undefined)?.passed !== false;
      if (!passed) return `fx selector "${s2}" does not exist on the page`;
    }
  }
  // guard/expect patches: validate structure, then probe selector SYNTAX only.
  // Existence is not required (a guard asserts a future state) but a malformed
  // selector is rejected before burning a heal slot on a check that cannot pass.
  for (const key of ["guard", "expect"] as const) {
    if (patch[key] === undefined) continue;
    const list = patch[key];
    if (!Array.isArray(list)) return `${key} must be an array`;
    const surface = job.scene?.surface === "desktop" ? "desktop" : "browser";
    const errors: string[] = [];
    validateCheckList(list, key, errors, surface);
    if (errors.length) return `${key} invalid: ${errors.slice(0, 4).join("; ")}`;
    for (const [idx, raw] of list.entries()) {
      const item = (raw || {}) as Record<string, unknown>;
      const sel = typeof item.selector === "string" ? item.selector.trim() : "";
      if (!sel) continue;
      const r = await requestRunnerTool(job, "page.assert", { selector: sel, state: "attached", timeoutMs: 1200 }, policy);
      if (!r.ok) return `could not check ${key}[${idx}] selector "${sel}" (${String(r.error || "runner error")})`;
      const res = (r.result || {}) as Record<string, unknown>;
      logAiTool(job, { name: "page.assert", args: { selector: sel, state: "attached", reason: `patch-verify-${key}` }, ok: true, ms: 0, result: res });
      if (res.passed === false) {
        const reason = String(res.reason || "");
        if (/not a valid selector|Unexpected token|Unknown engine|invalid selector|Failed to parse|malformed/i.test(reason)) {
          return `${key}[${idx}] selector "${sel}" is invalid: ${reason}`;
        }
        job.warnings.push(`step ${stepIndex >= 0 ? stepIndex : "?"} ai-fix: ${key}[${idx}] selector "${sel}" is valid but absent right now (${reason || "not found"})`);
      }
    }
  }
  return null;
}

/** Merge an applied fix patch into the on-disk scene file the run loaded
 *  (best effort, validated). Variant runs (sceneFile) patch their own file —
 *  the old hardcoded scene.json corrupted multi-variant workflows. Exported
 *  for tests. */
export function writeBackPatch(job: Pick<JobState, "runDir" | "sceneFile">, i: number, patch: Record<string, unknown>): boolean {
  if (!job.runDir) return false;
  try {
    // runDir = <project>/runs/<id> → scene file two levels up
    const scenePath = join(job.runDir, "..", "..", job.sceneFile || "scene.json");
    const raw = JSON.parse(readFileSync(scenePath, "utf8")) as { steps?: Array<Record<string, unknown>> };
    if (!Array.isArray(raw.steps) || !raw.steps[i]) return false;
    raw.steps[i] = { ...raw.steps[i], ...patch };
    const v = validateScene(raw);
    if (!v.ok) return false;
    writeFileSync(scenePath, JSON.stringify(raw, null, 2), "utf8");
    return true;
  } catch { return false;
  }
}

/** Answer a pending user-confirm interaction (global overlay / panel / agentTools). */
/** Send a live-presentation control command to the runner (pause/resume/skip/jump). */
export function controlJob(projectId: string, action: string, step?: number): { ok: boolean; error?: string } {
  const job = jobs.get(projectId);
  if (!job || job.state === "done" || job.state === "error") return { ok: false, error: "no running job" };
  if (job.mode !== "live") return { ok: false, error: "pause/skip/jump are only available in live mode" };
  if (!["pause", "resume", "skip", "jump"].includes(action)) return { ok: false, error: "action must be pause|resume|skip|jump" };
  if (action === "jump" && (!Number.isInteger(step) || (step as number) < 0)) return { ok: false, error: "jump needs a non-negative step" };
  const writer = writers.get(projectId);
  if (!writer) {
    // Runner may still be launching (ui-env/display/tts); queue instead of failing
    // the first click. Drained as soon as stdin is attached.
    const queue = pendingControls.get(projectId) || [];
    queue.push({ action, ...(action === "jump" ? { step } : {}) });
    pendingControls.set(projectId, queue.slice(-8));
  } else {
    writer({ kind: "control", action, ...(action === "jump" ? { step } : {}) });
  }
  if (action === "pause") { job.paused = true; publish(job); }
  else if (action === "resume") { job.paused = false; publish(job); }
  return { ok: true };
}

export function answerInteraction(projectId: string, payload: { id?: string; approved?: boolean; value?: unknown }): { ok: boolean; error?: string } {
  const job = jobs.get(projectId);
  if (!job?.pendingInteraction) return { ok: false, error: "no pending interaction" };
  const pending = job.pendingInteraction;
  if (payload.id && pending.id !== payload.id) return { ok: false, error: `pending interaction is "${pending.id}", not "${payload.id}"` };
  writeToRunner(projectId, { kind: "interaction", id: pending.id, approved: payload.approved !== false, value: payload.value, via: "human" });
  job.pendingInteraction = null;
  persistStatus(job);
  publish(job, { resolved: "interaction", id: pending.id, via: "human", value: payload.value ?? null });
  return { ok: true };
}

/** All pending interactions across running jobs (global overlay recovery after reload). */
export function listPendingInteractions(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const job of jobs.values()) {
    if (!job.pendingInteraction) continue;
    out.push({ projectId: job.projectId, runId: job.runId, mode: job.mode, ...job.pendingInteraction });
  }
  return out;
}

/** Human answer for a pending decision (panel / agentTools fallback channel). */
export function answerDecision(projectId: string, value: unknown): boolean {
  const job = jobs.get(projectId);
  if (!job?.pendingDecision) return false;
  const id = job.pendingDecision.id;
  writeToRunner(projectId, { kind: "decision", id, value, via: "human" });
  job.pendingDecision = null;
  publish(job, { resolved: "decision", id, via: "human" });
  return true;
}

interface TimelineFile {
  leadMs?: number;
  runEndMs?: number;
  videoFile?: string;
  videoDurationMs?: number;
  capture?: { mode?: string; frames?: number | null; fps?: number };
  /** Live archive: media was rendered in the browser and captured in raw video. */
  mediaRendered?: boolean;
  camera?: CameraMark[];
  /** guard/expect outcomes (see CheckStats). */
  checks?: CheckStats;
  steps: Array<{ index: number; sourceIndex?: number; tStart: number; tEnd: number; narration?: string; narrationAudio?: string; narrationDur?: number; narrationParts?: NarrationPart[]; action?: string; subtitleText?: string; media?: boolean; mediaIndex?: number; mediaVolume?: number; mediaCaptured?: boolean; mediaOverlay?: { file: string; x: number; y: number; width?: number; height?: number; animated?: boolean; durationMs?: number }; mediaConfig?: Record<string, any>; browserSegment?: { file: string; durationMs?: number; frames?: number }; captureBox?: { x: number; y: number; width: number; height: number } }>;
}

/** Compose (or re-compose) one run directory with the scene's full presentation config. */
async function composeRunDir(job: JobState, projectDirAbs: string, scene: DemoScene, runDir: string, videoFile: string, videoDurationMs: number): Promise<ComposeMeta> {
  // Recompose can load scene.json from disk without the record-time custom-block
  // inlining; resolve it again so desktop block/custom rendering sees cue.html.
  scene = resolveCustomBlocks(scene, projectDirAbs);
  // ai-gen steps only become `media` at materialization time; compose reads scene.json
  // (which still holds ai-gen-*), so materialize again — ASR results come from cache.
  if (scene.surface !== "desktop" && scene.surface !== "film") scene = await materializeGeneratedSteps(scene, projectDirAbs, { invokeAI: CFG?.invokeAI, asrService: asrServiceNow()});
  const ffmpegBin = (await resolveBin("ffmpeg")) as string | null;
  if (!ffmpegBin) throw new Error("ffmpeg not found (install ffmpeg suite)");
  const timeline = JSON.parse(readFileSync(join(runDir, "timeline.json"), "utf8")) as TimelineFile;
  const mediaRenderedInBrowser = timeline.mediaRendered === true;
  const leadMs = timeline.leadMs ?? job.leadMs ?? 0;
  // Logical pauses (capture could not stop during check/fix waits) are physically
  // cut out of the recording. Timeline rows + camera marks are shifted so every
  // downstream consumer (narration, subtitles, chapters, overlays, speed steps)
  // follows the trimmed video. System audio is cut with the same segments.
  const trimWindows = gapWindows(readCaptureGaps(runDir), leadMs, videoDurationMs);
  let trimSegments: TimeWindow[] = [];
  let trimmedGapMs = 0;
  if (trimWindows.length) {
    trimSegments = keptSegments(trimWindows, videoDurationMs);
    if (!trimSegments.length) throw new Error("capture gaps cover the whole recording");
    const trimmedRel = "raw-trimmed.mp4";
    const trimmed = await spawnP(ffmpegBin, [
      "-y", "-v", "error", "-i", videoFile,
      "-filter_complex", trimVideoFilter(trimSegments),
      "-map", "[v]", "-an", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18",
      "-pix_fmt", "yuv420p", "-movflags", "+faststart", trimmedRel,
    ], { cwd: runDir, timeoutMs: 30 * 60_000 });
    if (trimmed.code !== 0) throw new Error(`capture-gap trim failed (code ${trimmed.code}): ${trimmed.stderr.slice(-1200)}`);
    for (const row of timeline.steps) {
      if (Number.isFinite(row.tStart)) row.tStart = mapRunnerTime(row.tStart, trimWindows, leadMs);
      if (Number.isFinite(row.tEnd)) row.tEnd = Math.max(Number(row.tStart) || 0, mapRunnerTime(row.tEnd, trimWindows, leadMs));
    }
    for (const m of timeline.camera || []) {
      if (Number.isFinite(m.tStart)) m.tStart = mapRunnerTime(m.tStart, trimWindows, leadMs);
      if (Number.isFinite(m.tEnd)) m.tEnd = Math.max(Number.isFinite(m.tStart) ? m.tStart : 0, mapRunnerTime(m.tEnd, trimWindows, leadMs));
    }
    if (Number.isFinite(timeline.runEndMs)) timeline.runEndMs = mapRunnerTime(timeline.runEndMs as number, trimWindows, leadMs);
    const removedMs = Math.round(videoDurationMs - totalKeptMs(trimSegments));
    trimmedGapMs = removedMs;
    videoFile = trimmedRel;
    videoDurationMs = totalKeptMs(trimSegments);
    timeline.videoFile = videoFile;
    timeline.videoDurationMs = videoDurationMs;
    job.warnings.push(`logical pauses trimmed: ${trimWindows.length} window(s), -${(removedMs / 1000).toFixed(1)}s, ${trimSegments.length} kept segment(s)`);
  }
  // Narration cues keep their step provenance so per-language soft subtitle tracks can
  // verify the timeline text against the scene and swap in translations (see below).
  const narrationCues: Array<{ mp3: string; tStartMs: number; durMs: number; text: string; sourceIndex: number; isPart: boolean }> = [];
  for (const r of timeline.steps.filter((x) => x.narration && x.narrationAudio)) {
    const start = (r.tStart || 0) + leadMs;
    const sourceIndex = Number.isInteger(r.sourceIndex) ? Number(r.sourceIndex) : r.index;
    if (Array.isArray(r.narrationParts) && r.narrationParts.length) {
      let cursor = start;
      for (const p of r.narrationParts) {
        narrationCues.push({ mp3: join(runDir, String(p.audio)), tStartMs: cursor, durMs: p.durMs || 0, text: String(p.text), sourceIndex, isPart: true });
        cursor += p.durMs || 0;
      }
    } else {
      narrationCues.push({ mp3: join(runDir, String(r.narrationAudio)), tStartMs: start, durMs: r.narrationDur || 0, text: String(r.narration), sourceIndex, isPart: false });
    }
  }
  const narrations = narrationCues.map(({ mp3, tStartMs, durMs, text }) => ({ mp3, tStartMs, durMs, text }));
  const subtitleCues: Array<{ text: string; tStartMs: number; durMs: number; sourceIndex: number; segStartMs?: number; top: boolean }> = [];
  const staticSubtitles: Array<{ text: string; tStartMs: number; durMs: number }> = timeline.steps
    .filter((r) => r.subtitleText && Number.isFinite(r.tStart) && Number.isFinite(r.tEnd) && (r.tEnd as number) > (r.tStart as number))
    // Browser-rendered media already carries the caption/subtitle overlay.
    .filter((r) => !((mediaRenderedInBrowser || r.mediaCaptured) && r.action === "media"))
    .map((r) => ({ text: String(r.subtitleText), tStartMs: (r.tStart as number) + leadMs, durMs: Math.max(0, (r.tEnd as number) - (r.tStart as number)) }));
  const assets = scene.surface === "desktop" || scene.surface === "film" ? [] : await prepareMediaAssets(scene, projectDirAbs, runDir);
  // Runtime dynamic media appends high-index assets after the static prepass; merge
  // them so compose can mix their source audio (record) without duplicating visuals.
  if (scene.surface !== "desktop" && scene.surface !== "film") for (const a of readMediaAssets(runDir)) if (!assets.some((x) => x.index === a.index)) assets.push(a);
  const scriptStepsForMedia = scene.steps as Array<Record<string, any>>;
  // Optional media.subtitle.src: parse SRT/VTT and place cues relative to the step.
  for (const row of timeline.steps) {
    if (row.action !== "media" || !Number.isFinite(row.tStart)) continue;
    const sourceIndex = Number.isInteger(row.sourceIndex) ? Number(row.sourceIndex) : row.index;
    const step = scriptStepsForMedia[sourceIndex];
    // segments (canonical) win over src: when both exist (asr materialization writes
    // c1.srt AND inlines segments), parsing src again would double every cue.
    const inlineSegs = (step?.subtitle?.segments || null) as Array<{ text?: string; startMs?: number; endMs?: number }> | null;
    const position = String((step?.subtitle as Record<string, unknown> | undefined)?.position || "");
    if (Array.isArray(inlineSegs)) {
      for (const sg of inlineSegs) {
        const text = String(sg?.text || "").trim();
        const startMs = Number(sg?.startMs); const endMs = Number(sg?.endMs);
        if (text && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
          const top = position === "top";
          const tStartMs = (row.tStart as number) + leadMs + startMs;
          const durMs = Math.max(1, endMs - startMs);
          const sourceIndex = Number.isInteger(row.sourceIndex) ? Number(row.sourceIndex) : row.index;
          subtitleCues.push({ text: top ? `{\\an8}${text}` : text, tStartMs, durMs, sourceIndex, segStartMs: startMs, top });
          staticSubtitles.push({ text: top ? `{\\an8}${text}` : text, tStartMs, durMs });
        }
      }
      continue;
    }
    const src = typeof step?.subtitle?.src === "string" ? step.subtitle.src.trim() : "";
    if (!src) continue;
    try {
      const ext = src.slice(src.lastIndexOf(".")).toLowerCase();
      if (ext !== ".srt" && ext !== ".vtt") throw new Error("only .srt/.vtt");
      const cues = parseSubtitleFile(readProjectAssetText(projectDirAbs, src), ext === ".vtt" ? "vtt" : "srt", Number(step.subtitle?.offsetMs) || 0);
      for (const cue of cues) staticSubtitles.push({ text: position === "top" ? `{\\an8}${cue.text}` : cue.text, tStartMs: (row.tStart as number) + leadMs + cue.startMs, durMs: Math.max(1, cue.endMs - cue.startMs) });
    } catch (e) { job.warnings.push(`media subtitle ${src}: ${(e as Error).message}`); }
  }
  // Included sub-scenes: re-attach their subtitle sidecars as soft subtitles at the
  // segment's position in the master timeline (the child video keeps its own captions).
  for (const inc of readIncludesManifest(runDir)) {
    if (!inc.absSubtitle || !existsSync(inc.absSubtitle)) continue;
    const row = timeline.steps.find((r) => r.action === "media" && (Number.isInteger(r.sourceIndex) ? Number(r.sourceIndex) : r.index) === inc.index);
    if (!row || !Number.isFinite(row.tStart)) continue;
    const segStart = (row.tStart as number) + leadMs;
    const segEnd = Number.isFinite(row.tEnd) ? (row.tEnd as number) + leadMs : segStart + inc.durationMs;
    try {
      const cues = parseSubtitleFile(readFileSync(inc.absSubtitle, "utf8"), inc.absSubtitle.toLowerCase().endsWith(".vtt") ? "vtt" : "srt", 0);
      for (const cue of cues) {
        const startMs = Math.max(segStart, segStart + cue.startMs);
        const endMs = Math.min(segEnd, segStart + cue.endMs);
        if (endMs > startMs) staticSubtitles.push({ text: cue.text, tStartMs: startMs, durMs: endMs - startMs });
      }
    } catch (e) { job.warnings.push(`include subtitle ${inc.subtitleFile}: ${(e as Error).message}`); }
  }
  const mediaAudio = timeline.steps
    .filter((r) => r.action === "media" && Number.isFinite(r.tStart) && Number.isFinite(r.tEnd) && (r.tEnd as number) > (r.tStart as number))
    .map((r) => {
      const sourceIndex = Number.isInteger(r.sourceIndex) ? Number(r.sourceIndex) : r.index;
      const dynamicIndex = Number.isInteger(r.mediaIndex) ? Number(r.mediaIndex) : null;
      const step = dynamicIndex === null ? (scriptStepsForMedia[sourceIndex] || {}) : {};
      const asset = assets.find((a) => a.index === (dynamicIndex ?? sourceIndex));
      if (!asset) return null;
      const file = asset.kind === "audio" ? asset.file : asset.kind === "video" ? asset.audioFile : null;
      if (!file || (dynamicIndex === null && String(step.kind) !== asset.kind)) return null;
      const volume = dynamicIndex === null ? Number(step.audioVolume) : Number(r.mediaVolume);
      return {
        file,
        tStartMs: (r.tStart as number) + leadMs,
        durMs: Math.max(0, (r.tEnd as number) - (r.tStart as number)),
        volume: Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1)),
      };
    }).filter((x): x is { file: string; tStartMs: number; durMs: number; volume: number } => !!x);
  // Window follow: crop the full-screen desktop capture to each step's sampled box.
  let sourceSize = outSize(scene);
  try {
    const ts = JSON.parse(readFileSync(join(runDir, "timeline-source.json"), "utf8")) as { width?: number; height?: number };
    if (Number(ts.width) > 0 && Number(ts.height) > 0) sourceSize = { width: Number(ts.width), height: Number(ts.height) };
  } catch { /* browser runs have no timeline-source */ }
  const windowProgram = scene.surface === "film" ? null : await buildWindowFollowProgram({
    ffmpegBin, runDir, videoFile, videoDurationMs,
    sourceWidth: sourceSize.width, sourceHeight: sourceSize.height,
    timeline: { leadMs, steps: timeline.steps as any },
    fps: Number(timeline.capture?.fps) || Number(scene.capture?.fps) || 30,
    width: outSize(scene).width, height: outSize(scene).height,
    onLog: (m) => job.warnings.push(`[window-follow] ${m}`),
  });
  // Hybrid desktop runs can replace browser-step intervals with page-captured
  // segments (hard cuts, duration-preserving) before media prepass/compose.
  const browserProgram = scene.surface === "film" ? null : await buildBrowserCaptureProgram({
    ffmpegBin, runDir, videoFile: windowProgram?.file || videoFile, videoDurationMs: windowProgram?.durationMs || videoDurationMs,
    timeline: { leadMs, steps: timeline.steps as any },
    segmentTransition: scene.browser?.segmentTransition,
    fps: Number(timeline.capture?.fps) || Number(scene.capture?.fps) || 30,
    width: outSize(scene).width, height: outSize(scene).height,
    onLog: (m) => job.warnings.push(`[browser-capture] ${m}`),
  });
  const baseVideo = browserProgram?.file || windowProgram?.file || videoFile;
  const baseDuration = browserProgram?.durationMs || windowProgram?.durationMs || videoDurationMs;
  const program = scene.surface === "desktop" || scene.surface === "film" || mediaRenderedInBrowser ? null : await buildMediaProgram({
    ffmpegBin, projectDir: projectDirAbs, runDir, videoFile: baseVideo, videoDurationMs: baseDuration,
    timeline: { leadMs, steps: timeline.steps as any }, scene, assets,
    fps: Number(timeline.capture?.fps) || Number(scene.capture?.fps) || 30,
    width: outSize(scene).width, height: outSize(scene).height,
    onLog: (m) => job.warnings.push(`[media] ${m}`),
  });
  const composeFile = program?.file || baseVideo;
  const composeDuration = program?.durationMs || baseDuration;

  // Desktop surfaces have no DOM overlay layer. Burn the supported text cues
  // (lower-third/callout/badge/headline-card) post-capture, preserving duration.
  const desktopOverlayProgram = scene.surface === "desktop" ? await buildDesktopOverlayProgram({
    ffmpegBin,
    browser: job.browser,
    runDir,
    videoFile: composeFile,
    videoDurationMs: composeDuration,
    width: outSize(scene).width,
    height: outSize(scene).height,
    fps: Number(timeline.capture?.fps) || Number(scene.capture?.fps) || 30,
    timeline: { leadMs, steps: timeline.steps as any },
    sceneSteps: scene.steps as Array<Record<string, any>>,
    projectDir: projectDirAbs,
    fontName: scene.subtitle?.fontName || "Noto Sans CJK SC",
    onLog: (m) => job.warnings.push(`[desktop-overlay] ${m}`),
  }) : null;
  const presentedFile = desktopOverlayProgram?.file || composeFile;
  const presentedDuration = desktopOverlayProgram?.durationMs || composeDuration;

  const scriptSteps = scene.steps as Array<{ playbackSpeed?: number; narration?: string }>;
  const speedSteps: SpeedStep[] = timeline.steps
    .filter((r) => Number.isFinite(r.tStart) && Number.isFinite(r.tEnd) && r.tEnd > r.tStart)
    .map((r) => ({ tStartMs: r.tStart + leadMs, tEndMs: r.tEnd + leadMs, speed: Number(scriptSteps[Number.isInteger(r.sourceIndex) ? Number(r.sourceIndex) : r.index]?.playbackSpeed) || 1 }));
  const mediaBoundaries = timeline.steps
    .filter((r) => r.action === "media" && Number.isFinite(r.tStart) && Number.isFinite(r.tEnd))
    .flatMap((r) => [Number(r.tStart) + leadMs, Number(r.tEnd) + leadMs]);
  const boundaries = [...new Set([
    ...timeline.steps
      .filter((r) => r.narration && Number.isFinite(r.tStart))
      .map((r) => Number(r.tStart) + leadMs),
    ...mediaBoundaries,
  ].map((n) => Math.max(0, Math.round(n))).filter((n) => n > 0))].sort((a, b) => a - b);
  const chapters = timeline.steps
    .filter((r) => r.narration && r.narrationDur)
    .map((r) => ({ title: String(r.narration).replace(/\s+/g, " ").slice(0, 60), tStartMs: (r.tStart || 0) + leadMs }));
  const camera = (timeline.camera || []).map((m) => ({ ...m, tStart: m.tStart + leadMs, tEnd: m.tEnd + leadMs }));

  let systemAudioFile = join(runDir, "system-audio.wav");
  if (trimSegments.length && existsSync(systemAudioFile)) {
    if (leadMs !== 0) {
      job.warnings.push("system audio was not trimmed with the logical pauses (non-zero lead) — audio may drift");
    } else {
      const audioRel = "system-audio-trimmed.wav";
      const cut = await spawnP(ffmpegBin, [
        "-y", "-v", "error", "-i", "system-audio.wav",
        "-filter_complex", trimAudioFilter(trimSegments),
        "-map", "[a]", "-c:a", "pcm_s16le", audioRel,
      ], { cwd: runDir, timeoutMs: 10 * 60_000 });
      if (cut.code === 0) systemAudioFile = join(runDir, audioRel);
      else job.warnings.push(`system audio trim failed (code ${cut.code}) — audio may drift`);
    }
  }
  const systemAudio = scene.surface === "desktop" && existsSync(systemAudioFile)
    ? { file: systemAudioFile, volume: Number(scene.system?.audio?.volume) || 0.6 }
    : null;
  const musicRaw = scene.output?.audio?.music;
  const musicAbs = musicRaw
    ? (musicRaw.startsWith("/") ? musicRaw : (resolveProjectReadPath(projectDirAbs, musicRaw) ?? join(projectDirAbs, musicRaw)))
    : undefined;

  // Per-language soft subtitle tracks: for every translated language, mirror the
  // active-language cue timeline with that language's texts. Only cues whose active
  // text can be verified against the scene (step narration / media subtitle segments)
  // are replaced; anything else (tts narration parts, caption-bar texts, external
  // .src cue files) has no translation source and is dropped from that track.
  const activeLang = sceneActiveLanguage(scene);
  const baseLang = sceneBaseLanguage(scene);
  const sceneStepsForLang = scene.steps as Array<Record<string, any>>;
  const subtitleI18nRows: Record<string, Array<{ text: string; tStartMs: number; durMs: number }>> = {};
  const stripAn8 = (t: string) => t.replace(/^\{\\an\d\}/, "").trim();
  // Languages to embed: scene narration languages + every language declared in media
  // subtitle segments (sceneLanguages only walks narrationI18n).
  const segLangs = new Set<string>();
  for (const step of sceneStepsForLang) {
    const segs = (step?.subtitle?.segments || null) as Array<{ textI18n?: Record<string, string> }> | null;
    if (Array.isArray(segs)) for (const sg of segs) for (const l of Object.keys(sg?.textI18n || {})) segLangs.add(l);
  }
  // Film cues are single-language (no narrationI18n on film.cues): skip extra-language tracks.
  if (scene.surface !== "film") for (const lang of [...sceneLanguages(scene), ...segLangs]) {
    if (lang === activeLang) continue;
    const rows: Array<{ text: string; tStartMs: number; durMs: number }> = [];
    let dropped = 0;
    for (const c of narrationCues) {
      if (c.isPart) { dropped++; continue; }
      const step = sceneStepsForLang[c.sourceIndex];
      if (!step) { dropped++; continue; }
      const activeText = String(effectiveNarration(step as any, activeLang, baseLang) || "").trim();
      if (!activeText || c.text.trim() !== activeText) { dropped++; continue; }
      const langText = String(effectiveNarration(step as any, lang, baseLang) || "").trim();
      if (!langText) { dropped++; continue; }
      rows.push({ text: langText, tStartMs: c.tStartMs, durMs: c.durMs });
    }
    for (const c of subtitleCues) {
      const step = sceneStepsForLang[c.sourceIndex];
      const segs = (step?.subtitle?.segments || null) as Array<{ text?: string; startMs?: number; textI18n?: Record<string, string> }> | null;
      const sg = Array.isArray(segs) ? segs.find((s) => Number(s?.startMs) === c.segStartMs) : undefined;
      if (!sg) { dropped++; continue; }
      const activeText = String(sg.textI18n?.[activeLang] || sg.text || "").trim();
      if (!activeText || stripAn8(c.text) !== activeText) { dropped++; continue; }
      const langText = String(sg.textI18n?.[lang] || "").trim();
      if (!langText) { dropped++; continue; }
      rows.push({ text: langText, tStartMs: c.tStartMs, durMs: c.durMs });
    }
    if (rows.length) subtitleI18nRows[lang] = rows;
    else if (dropped) job.warnings.push(`[compose] subtitle track ${lang}: ${dropped} cue(s) without a verified translation — track skipped`);
  }

  const size = outSize(scene);
  const meta = await composeVideo({
    runDir,
    projectId: job.projectId,
    videoFile: presentedFile,
    videoDurationMs: presentedDuration,
    outWidth: size.width,
    outHeight: size.height,
    fps: Number(timeline.capture?.fps) || Number(scene.capture?.fps) || 30,
    crf: scene.output?.crf ?? 21,
    preset: scene.output?.preset || "medium",
    language: scene.language || job.language,
    fontName: scene.subtitle?.fontName || "Noto Sans CJK SC",
    burnSubtitles: shouldBurnSubtitles(scene),
    subtitleStyle: scene.subtitle?.style || "bottom-bar",
    subtitleFontSize: scene.subtitle?.fontSize,
    stripTrailingPeriod: scene.subtitle?.stripTrailingPeriod === true,
    narrations,
    staticSubtitles,
    mediaAudio,
    systemAudio,
    chapters,
    transitions: scene.output?.transition?.type ? { type: scene.output.transition.type, durationMs: Number(scene.output.transition.durationMs) || 500 } : null,
    boundaries,
    camera,
    speedRamp: (scene.output?.speedRamp || speedSteps.some((s) => s.speed !== 1))
      ? { gapSpeed: scene.output?.speedRamp?.gapSpeed, minGapMs: scene.output?.speedRamp?.minGapMs, steps: speedSteps }
      : null,
    audio: scene.output?.audio ? { loudnorm: scene.output.audio.loudnorm !== false, musicAbs, musicVolume: scene.output.audio.musicVolume, duck: scene.output.audio.duck, musicCredit: scene.output.audio.musicCredit, musicTerms: scene.output.audio.musicTerms } : null,
    frame: scene.output?.frame || null,
    sharpen: (scene.output?.sharpen || false) as false | { strength?: number },
    motionBlur: scene.output?.motionBlur || null,
    formats: scene.output?.formats || [],
    embedSubtitles: scene.output?.embedSubtitles !== false,
    metadata: scene.output?.metadata,
    subtitleI18nRows: Object.keys(subtitleI18nRows).length ? subtitleI18nRows : undefined,
    checkStats: timeline.checks,
    gapsDeductedMs: trimmedGapMs || undefined,
    gpu: scene.output?.gpu,
    ffmpegBin,
    onLog: (m) => job.warnings.push(`[compose] ${m}`),
  });
  writeFileSync(join(runDir, "meta.json"), JSON.stringify({
    runId: job.runId, projectId: job.projectId, mode: job.mode, language: job.language ?? scene.language ?? null,
    videoDurationMs: presentedDuration, leadMs, mediaVideoFile: program?.file || null, mediaRenderedInBrowser, desktopOverlays: desktopOverlayProgram ? { count: desktopOverlayProgram.count, types: desktopOverlayProgram.supported } : null, captureMode: timeline.capture?.mode ?? job.captureMode ?? null,
    narrations: narrations.length, mediaAudio: mediaAudio.length, systemAudio: systemAudio ? 1 : 0, camera: camera.length, chapters: chapters.length,
    warnings: job.warnings, ...meta,
  }, null, 2), "utf8");
  return meta;
}

/** Standalone compose of a finished run (record-only run, or re-compose after scene edits). */
export function startCompose(projectId: string, runId?: string, opts: { resynth?: boolean; sceneFile?: string; sessionId?: string } = {}): { ok: boolean; runId?: string; error?: string } {
  if (!CFG) return { ok: false, error: "jobs not initialized" };
  const existing = jobs.get(projectId);
  if (existing && existing.state !== "done" && existing.state !== "error") return { ok: false, error: `project already has a running job (${existing.runId})` };
  const dir = requireProject(projectId).dir;
  let scene: DemoScene;
  const id = runId || latestRunId(dir);
  const runDir = id ? resolveRunDir(dir, id) : null;
  try {
    // Priority: explicit opts.sceneFile > expanded snapshot (scene-expanded.json, includes
    // already expanded) > run snapshot (scene-used.json) > current scene.json.
    if (!opts.sceneFile && runDir && existsSync(join(runDir, "scene-expanded.json"))) {
      const snap = JSON.parse(readFileSync(join(runDir, "scene-expanded.json"), "utf8")) as DemoScene;
      const v = validateScene(snap as unknown as Record<string, unknown>);
      if (v.ok) { scene = snap; }
    }
    if (!scene && !opts.sceneFile && runDir && existsSync(join(runDir, "scene-used.json"))) {
      const snap = JSON.parse(readFileSync(join(runDir, "scene-used.json"), "utf8")) as DemoScene;
      const v = validateScene(snap as unknown as Record<string, unknown>);
      if (v.ok) { scene = snap; }
    }
    if (!scene) scene = loadValidatedScene(dir, opts.sceneFile);
  } catch (e) { return { ok: false, error: String((e as Error).message || e) }; }
  scene = applySceneLanguage(scene, scene.language);
  if (!runDir) return { ok: false, error: `run not found: ${id ?? "(none)"}` };
  const videoFile = videoFileIn(runDir);
  if (!videoFile) return { ok: false, error: "recording missing in run (record first)" };
  if (!existsSync(join(runDir, "timeline.json"))) return { ok: false, error: "timeline.json missing in run (record first)" };

  const job: JobState = { runId: id!, projectId, mode: "compose", state: "composing", warnings: [], steps: {}, startedAt: Date.now(), runDir, language: sceneActiveLanguage(scene) };
  jobs.set(projectId, job);
  publish(job);
  void (async () => {
    try {
      try {
        // Re-compose reuses the browser recorded by the original run when it is still
        // present; otherwise resolve again (session override for agent tools, else global).
        let reused: JobBrowserInfo | null = null;
        try {
          const prevJobPath = join(runDir, "runner-job.json");
          if (existsSync(prevJobPath)) {
            const prev = JSON.parse(readFileSync(prevJobPath, "utf8")) as { browser?: JobBrowserInfo };
            const b = prev.browser;
            if (b?.executablePath && b.choice && existsSync(b.executablePath)) {
              reused = { choice: b.choice, executablePath: b.executablePath, source: b.source || "previous-run", ...(b.warning ? { warning: b.warning } : {}) };
            }
          }
        } catch { /* fall back to resolving again */ }
        if (reused) {
          job.browser = reused;
          if (reused.warning) job.warnings.push(`browser: ${reused.warning}`);
        } else {
          const r = await resolveChromiumForJob({ sessionId: opts.sessionId });
          job.browser = { choice: r.choice, executablePath: r.executablePath, source: r.source, ...(r.warning ? { warning: r.warning } : {}) };
          if (r.warning) job.warnings.push(`browser: ${r.warning}`);
        }
      } catch (e) {
        job.warnings.push(`browser: ${String((e as Error).message || e)}`);
      }
      const ffprobeBin = await resolveBin("ffprobe");
      if (!ffprobeBin) throw new Error("ffprobe not found");
      const videoDurationMs = Math.round((await probeDuration(ffprobeBin, join(runDir, videoFile))) * 1000);
      if (opts.resynth) {
        // trace-lite: re-synthesize narration from the current scene text, keep the
        // recording (pacing may drift if durations changed — compose warns on overrun)
        const tl = JSON.parse(readFileSync(join(runDir, "timeline.json"), "utf8")) as TimelineFile;
        const narr = await synthSceneNarrations(scene, runDir, job);
        const byIndex = new Map(narr.map((n) => [n.index, n]));
        for (const row of tl.steps) {
          const n = byIndex.get(row.index);
          if (!n) continue;
          row.narration = n.text;
          row.narrationDur = n.durMs;
          row.narrationAudio = `narration-${String(row.index).padStart(2, "0")}.mp3`;
        }
        writeFileSync(join(runDir, "timeline.json"), JSON.stringify(tl, null, 2), "utf8");
        job.warnings.push("compose resynth: narration regenerated from the current scene (recording reused)");
      }
      job.videoDurationMs = videoDurationMs;
      const timeline = JSON.parse(readFileSync(join(runDir, "timeline.json"), "utf8")) as TimelineFile;
      job.captureMode = timeline.capture?.mode ?? (videoFile === "raw.mp4" ? "jpeg-stitch" : "video");
      job.leadMs = timeline.leadMs ?? 0;
      job.frameCount = timeline.capture?.frames ?? undefined;
      const meta = await composeRunDir(job, dir, scene, runDir, videoFile, videoDurationMs);
      job.warnings.push(...meta.warnings.filter((w) => !job.warnings.includes(w)));
      job.outputDurationMs = meta.outputDurationMs;
      job.encoder = meta.encoder;
      job.formats = meta.formats;
      job.transitions = meta.transitions;
      job.cameraMoves = meta.cameraMoves;
      job.artifacts = artifactsFor(meta);
      try { cleanupTempAt(requireProject(job.projectId).dir, job.runId, false); } catch { /* regenerable */ }
      if (job.cancelled) { setPhase(job, "error", "cancelled by user"); return; }
      setPhase(job, "done");
    } catch (e) {
      setPhase(job, "error", String((e as Error).message || e));
    } finally {
      pumpQueue();
    }
  })();
  return { ok: true, runId: id! };
}

/** Extract a clip / GIF from a composed run (Argo clip equivalent). */
export async function clipRun(projectId: string, runId: string | undefined, fromMs: number, toMs: number, format: "mp4" | "gif" = "mp4", crf = 21): Promise<{ ok: true; file: string } | { ok: false; error: string }> {
  if (!CFG) return { ok: false, error: "jobs not initialized" };
  const dir = requireProject(projectId).dir;
  const id = runId || latestRunId(dir);
  const runDir = id ? resolveRunDir(dir, id) : null;
  if (!runDir) return { ok: false, error: `run not found: ${id ?? "(none)"}` };
  if (!existsSync(join(runDir, "final.mp4"))) return { ok: false, error: "final.mp4 missing in run (compose first)" };
  const from = Math.max(0, Math.round(Number(fromMs) || 0));
  const to = Math.round(Number(toMs) || 0);
  if (!(to > from)) return { ok: false, error: "to must be greater than from (ms)" };
  if (to - from > 10 * 60_000) return { ok: false, error: "clip longer than 10 minutes" };
  const ffmpegBin = await resolveBin("ffmpeg");
  if (!ffmpegBin) return { ok: false, error: "ffmpeg not found" };
  const name = `clip-${from}-${to}.${format}`;
  const duration = ((to - from) / 1000).toFixed(3);
  // `-ss` before the input resets output timestamps; `-to` would then be an absolute
  // output timestamp (wrong). Use `-t <duration>` for the clip length.
  const args = format === "gif"
    ? ["-y", "-v", "error", "-ss", (from / 1000).toFixed(3), "-t", duration, "-i", "final.mp4",
       "-vf", "fps=12,scale=720:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160[p];[b][p]paletteuse=dither=sierra2_4a", "-loop", "0", name]
    : ["-y", "-v", "error", "-ss", (from / 1000).toFixed(3), "-t", duration, "-i", "final.mp4",
       "-c:v", "libx264", "-preset", "medium", "-crf", String(crf), "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", name];
  const r = await spawnP(ffmpegBin, args, { cwd: runDir, timeoutMs: 10 * 60_000 });
  if (r.code !== 0) return { ok: false, error: r.stderr.slice(-600) };
  return { ok: true, file: name };
}

/** Start the record pipeline for every project (Argo `pipeline --all` equivalent). */
export function startAll(compose: boolean, mode: "record" | "check" = "record", workspaceId?: string, sessionId?: string): Array<{ projectId: string; ok: boolean; queued?: boolean; runId?: string; error?: string }> {
  if (!CFG) return [{ projectId: "*", ok: false, error: "jobs not initialized" }];
  const projects = workspaceId ? listProjectsInWorkspace(workspaceId) : listAllProjects();
  const out: Array<{ projectId: string; ok: boolean; queued?: boolean; skipped?: boolean; runId?: string; error?: string }> = [];
  for (const p of projects) {
    if (hasRunningJob(p.id)) { out.push({ projectId: p.id, ok: true, skipped: true }); continue; }
    if (queue.some((q) => q.projectId === p.id)) { out.push({ projectId: p.id, ok: true, queued: true }); continue; }
    const opts = { compose, mode, ...(sessionId ? { sessionId } : {}) };
    const r = startRecord(p.id, opts);
    if (r.ok) out.push({ projectId: p.id, ok: true, runId: r.runId });
    else if (/already has a running job|too many running jobs/.test(r.error)) {
      queue.push({ projectId: p.id, opts });
      out.push({ projectId: p.id, ok: true, queued: true });
    } else out.push({ projectId: p.id, ok: false, error: r.error });
  }
  pumpQueue();
  return out;
}

/** Move the in-memory job entry after a project id rename (no running job allowed). */
export function moveJob(oldId: string, newId: string): boolean {
  const job = jobs.get(oldId);
  if (!job) return false;
  if (job.state !== "done" && job.state !== "error") return false;
  jobs.delete(oldId);
  job.projectId = newId;
  jobs.set(newId, job);
  for (const q of queue) if (q.projectId === oldId) q.projectId = newId;
  return true;
}

export function hasRunningJob(projectId: string): boolean {
  const j = jobs.get(projectId);
  return !!j && j.state !== "done" && j.state !== "error";
}

export function cancelJob(projectId: string): boolean {
  const job = jobs.get(projectId);
  if (!job || job.state === "done" || job.state === "error") return false;
  genAborts.get(projectId)?.abort();
  killers.get(projectId)?.("user");
  if (job.mode === "compose") {
    job.cancelled = true;
    setPhase(job, "error", "cancelled by user");
    pumpQueue(); // compose has no child-close callback to advance the queue
  }
  return true;
}

/** Best-effort cancellation of every running job (extension shutdown/reload). */
export function cancelAll(): void {
  for (const id of Array.from(jobs.keys())) {
    try { cancelJob(id); } catch { /* keep going */ }
  }
  killers.clear();
}
