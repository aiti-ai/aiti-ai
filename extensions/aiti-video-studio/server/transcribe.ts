/**
 * External media transcription for aiti-video-studio.
 *
 * Turns any local audio/video file into subtitle artifacts (srt/vtt/transcript.md/
 * segments.json) by reusing the existing ASR layer (server/asr.ts): engine chain is
 * aiti-ai-input.asr service facade → local asr-venv (fsmn-vad + SenseVoiceSmall) →
 * cloud (glm-asr) → mock (explicit only). Videos get their audio track extracted
 * first (ffmpeg -vn); a video without an audio track is a hard error.
 *
 * Two entry styles share one queue (concurrency 1):
 *   - HTTP API (index.ts routes `transcribe/*`): background task, poll via GET.
 *   - `video_transcribe` agent tool: awaits the same task, returns the transcript.
 *
 * Path allowlist: files under a `/.pi-attachments/` directory (host attachment
 * drop-zone, git-invisible) or inside a video-studio workspace are allowed by
 * default; anything else requires the `transcribe.allowAnyPath` feature.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveBin } from "./tools.ts";
import { transcribeAudio, type AsrResult, type AsrServiceLike } from "./asr.ts";
import { buildSrt } from "./generation.ts";
import { listWorkspaces } from "./workspaces.ts";

/** Hard input limits (clear error past either). */
export const TRANSCRIBE_MAX_BYTES = 500 * 1024 * 1024;
export const TRANSCRIBE_MAX_DURATION_MS = 2 * 60 * 60 * 1000;
/** How long a single task may run before it is marked error (agent tool waits up to this too). */
export const TRANSCRIBE_TASK_TIMEOUT_MS = 10 * 60 * 1000;

// ---------- media probe ----------

export type MediaKind = "audio" | "video" | "unknown";

export interface MediaProbe {
  kind: MediaKind;
  hasAudio: boolean;
  durationMs: number;
  sizeBytes: number;
}

interface FfprobeStream { codec_type?: string }
interface FfprobeJson { streams?: FfprobeStream[]; format?: { duration?: string } }

function runP(bin: string, args: string[], timeoutMs = 120_000): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || ""), code: err ? ((err as { code?: number }).code ?? 1) : 0 });
    });
  });
}

/** Classify a local media file via ffprobe (container kind, audio presence, duration). */
export async function probeMedia(file: string): Promise<MediaProbe> {
  const ffprobe = (await resolveBin("ffprobe")) || "ffprobe";
  const r = await runP(ffprobe, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]);
  if (r.code !== 0) throw new Error(`cannot probe media file: ${file}${r.stderr ? ` (${r.stderr.slice(0, 200)})` : ""}`);
  let parsed: FfprobeJson = {};
  try { parsed = JSON.parse(r.stdout) as FfprobeJson; } catch { throw new Error(`cannot parse ffprobe output for: ${file}`); }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const hasVideo = streams.some((s) => s?.codec_type === "video" && !String((s as { disposition?: unknown }).disposition || "").includes("attached"));
  const hasAudio = streams.some((s) => s?.codec_type === "audio");
  const durationSec = Number(parsed.format?.duration);
  return {
    kind: hasVideo ? "video" : hasAudio ? "audio" : "unknown",
    hasAudio,
    durationMs: Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0,
    sizeBytes: statSync(file).size,
  };
}

/** Extract the first audio track of a video as 16k mono wav; throws when there is none. */
export async function extractAudioTrack(videoFile: string, outWav: string): Promise<void> {
  const ffmpeg = (await resolveBin("ffmpeg")) || "ffmpeg";
  const r = await runP(ffmpeg, ["-y", "-v", "error", "-i", videoFile, "-vn", "-ac", "1", "-ar", "16000", outWav]);
  if (r.code !== 0) {
    const probe = await probeMedia(videoFile).catch(() => null);
    if (probe && !probe.hasAudio) throw new Error(`video has no audio track: ${videoFile}`);
    throw new Error(`audio extraction failed: ${videoFile}${r.stderr ? ` (${r.stderr.slice(0, 200)})` : ""}`);
  }
}

// ---------- path allowlist ----------

/** True when the file lives under a `/.pi-attachments/` directory (host attachment drop-zone). */
export function isAttachmentsPath(file: string): boolean {
  return file.replace(/\\/g, "/").includes("/.pi-attachments/");
}

/** True when the file lives inside a registered video-studio workspace subtree. */
export function isWorkspacePath(file: string): boolean {
  const norm = file.replace(/\\/g, "/");
  try {
    return listWorkspaces().some((ws) => {
      const base = ws.path.replace(/\\/g, "/").replace(/\/+$/, "");
      return base && (norm === base || norm.startsWith(`${base}/`));
    });
  } catch {
    return false;
  }
}

/** Default allowlist (attachments dirs + workspace subtrees); `allowAny` lifts it. */
export function isTranscribeAllowedPath(file: string, allowAny = false): boolean {
  if (allowAny) return true;
  return isAttachmentsPath(file) || isWorkspacePath(file);
}

// ---------- artifacts ----------

/** Build a WebVTT file from segments (same cues as SRT, VTT timestamp style). */
export function buildVtt(segments: Array<{ text: string; startMs: number; endMs: number }>): string {
  const fmt = (ms: number) => {
    const t = Math.max(0, Math.round(ms));
    const h = Math.floor(t / 3600000); const m = Math.floor((t % 3600000) / 60000);
    const s = Math.floor((t % 60000) / 1000); const mm = t % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(mm).padStart(3, "0")}`;
  };
  return `WEBVTT\n\n${segments.map((x) => `${fmt(x.startMs)} --> ${fmt(x.endMs)}\n${x.text}\n`).join("\n")}`;
}

function fmtClock(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  const m = Math.floor(t / 60000); const s = Math.floor((t % 60000) / 1000);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Human-readable markdown transcript: plain text first, timestamped cues after. */
export function buildTranscriptMd(sourceFile: string, probe: MediaProbe, result: AsrResult): string {
  const name = basename(sourceFile);
  const text = result.segments.map((s) => s.text).join("\n");
  const cues = result.segments.map((s) => `| ${s.id} | ${fmtClock(s.startMs)} | ${fmtClock(s.endMs)} | ${s.text.replace(/\|/g, "\\|")} |`).join("\n");
  return [
    `# Transcript — ${name}`,
    "",
    `- Source: \`${sourceFile}\` (${probe.kind}, ${fmtClock(probe.durationMs)})`,
    `- Engine: ${result.engine} · ${result.segmentsCount} segment(s)${result.mock ? " · MOCK (not real speech)" : ""}`,
    result.warnings?.length ? `- Warnings: ${result.warnings.join("; ")}` : "",
    "",
    "## Text",
    "",
    text || "(no speech recognized)",
    "",
    "## Cues",
    "",
    "| # | Start | End | Text |",
    "|---|---|---|---|",
    cues,
    "",
  ].filter((line) => line !== "").join("\n");
}

export interface TranscribeArtifacts { transcriptMd: string; srt: string; vtt: string; segmentsJson: string }

/** Sidecar artifact paths next to the source file (or in an explicit outDir). */
export function artifactPaths(sourceFile: string, outDir?: string): TranscribeArtifacts {
  const dir = outDir || dirname(sourceFile);
  const stem = basename(sourceFile).replace(/\.[^./]+$/, "");
  return {
    transcriptMd: join(dir, `${stem}.transcript.md`),
    srt: join(dir, `${stem}.srt`),
    vtt: join(dir, `${stem}.vtt`),
    segmentsJson: join(dir, `${stem}.segments.json`),
  };
}

export interface WrittenArtifacts extends TranscribeArtifacts { bytes: number }

/** Write all sidecar artifacts; returns the artifact paths and total bytes written. */
export function writeArtifacts(paths: TranscribeArtifacts, sourceFile: string, probe: MediaProbe, result: AsrResult): WrittenArtifacts {
  mkdirSync(dirname(paths.transcriptMd), { recursive: true });
  const segments = result.segments.map((s) => ({ id: s.id, startMs: s.startMs, endMs: s.endMs, text: s.text, source: s.source }));
  const payload: Array<[string, string]> = [
    [paths.transcriptMd, buildTranscriptMd(sourceFile, probe, result)],
    [paths.srt, buildSrt(result.segments)],
    [paths.vtt, buildVtt(result.segments)],
    [paths.segmentsJson, JSON.stringify({ source: sourceFile, engine: result.engine, mock: result.mock, durationMs: result.durationMs, segments }, null, 2)],
  ];
  let bytes = 0;
  for (const [file, content] of payload) {
    writeFileSync(file, content, "utf8");
    bytes += Buffer.byteLength(content, "utf8");
  }
  return { ...paths, bytes };
}

/** Remove sidecar artifacts (used by tests). */
export function removeArtifacts(paths: TranscribeArtifacts): void {
  for (const file of [paths.transcriptMd, paths.srt, paths.vtt, paths.segmentsJson]) {
    try { unlinkSync(file); } catch { /* absent */ }
  }
}

// ---------- core transcribe ----------

export type TranscribeEngine = "service" | "local" | "cloud" | "mock";

export interface TranscribeMediaOptions {
  file: string;
  /** BCP-47 hint for the ASR engine (e.g. "zh-CN"). */
  language?: string;
  /** Expected-content hint fed as hotwords/script context. */
  context?: string;
  /** service (default) | local | cloud | mock. */
  engine?: TranscribeEngine;
  /** Directory for artifacts (default: next to the source file). */
  outDir?: string;
}

export interface TranscribeMediaResult {
  probe: MediaProbe;
  result: AsrResult;
  artifacts: WrittenArtifacts;
}

export interface TranscribeRuntime {
  /** Cross-extension ASR facade getter (`aiti-ai-input.asr`); null/absent → local venv. */
  asrService?: (() => AsrServiceLike | null) | null;
  /** Lift the path allowlist (feature `transcribe.allowAnyPath`); lazy getter or static flag. */
  allowAnyPath?: boolean | (() => boolean | undefined | null);
  /** Event-bus publisher (aiti-event-bus publish-local); used for done/error frames on the jobs topic. */
  publish?: (topic: string, data: Record<string, unknown>) => void;
}

let runtime: TranscribeRuntime = { asrService: null, allowAnyPath: false };

function allowAnyPathFlag(): boolean {
  const v = runtime.allowAnyPath;
  if (typeof v === "function") { try { return v() === true; } catch { return false; } }
  return v === true;
}

/** Wire the runtime (asr facade getter / allowlist flag) from index.ts startup. */
export function setTranscribeRuntime(patch: TranscribeRuntime): void {
  runtime = { ...runtime, ...patch };
}

/**
 * Transcribe one media file into sidecar artifacts. Videos are stripped to their
 * audio track first. `mock` only runs when explicitly requested (tests).
 */
export async function transcribeMediaFile(opts: TranscribeMediaOptions): Promise<TranscribeMediaResult> {
  const file = String(opts.file || "").trim();
  if (!file || !existsSync(file)) throw new Error(`file not found: ${file}`);
  const st = statSync(file);
  if (st.size > TRANSCRIBE_MAX_BYTES) throw new Error(`file too large (${Math.round(st.size / 1024 / 1024)}MB > ${TRANSCRIBE_MAX_BYTES / 1024 / 1024}MB limit): ${file}`);

  const probe = await probeMedia(file);
  if (probe.kind === "unknown") throw new Error(`not a media file (no audio/video streams): ${file}`);
  if (probe.durationMs > TRANSCRIBE_MAX_DURATION_MS) throw new Error(`media too long (${fmtClock(probe.durationMs)} > 2h limit): ${file}`);
  if (probe.kind === "video" && !probe.hasAudio) throw new Error(`video has no audio track (nothing to transcribe): ${file}`);

  const engine: TranscribeEngine = opts.engine === "local" || opts.engine === "cloud" || opts.engine === "mock" ? opts.engine : "service";
  // mock produces fake text only (no audio leaves the machine) — tests rely on it with tmpdir samples.
  if (engine !== "mock" && !isTranscribeAllowedPath(file, allowAnyPathFlag())) {
    throw new Error(`path not allowed for transcription (must be under a .pi-attachments directory or a video-studio workspace): ${file}`);
  }
  const workFile = probe.kind === "video"
    ? join((opts.outDir || dirname(file)), `.vs-transcribe-audio-${Date.now()}.wav`)
    : file;
  try {
    if (workFile !== file) await extractAudioTrack(file, workFile);
    const result = await transcribeAudio({
      audioFile: workFile,
      prompt: opts.context,
      language: opts.language,
      mode: engine === "service" ? "local" : engine,
      service: engine === "service" ? (runtime.asrService?.() || null) : null,
    });
    if (!result.segments.length) throw new Error(`no speech recognized in: ${file}`);
    const paths = artifactPaths(file, opts.outDir);
    const artifacts = writeArtifacts(paths, file, probe, result);
    return { probe, result, artifacts };
  } finally {
    if (workFile !== file) { try { unlinkSync(workFile); } catch { /* absent */ } }
  }
}

// ---------- task table (concurrency 1) ----------

export interface TranscribeTask {
  id: string;
  state: "queued" | "running" | "done" | "error";
  file: string;
  engine?: TranscribeEngine;
  error?: string;
  files?: string[];
  artifactResult?: TranscribeMediaResult;
  warnings?: string[];
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
}

const tasks = new Map<string, TranscribeTask>();
const waiters = new Map<string, Array<(t: TranscribeTask) => void>>();
const taskOrder: string[] = [];
let activeTaskId: string | null = null;

/** Task list is process-local state; keep the newest N entries only. */
const TASK_HISTORY_MAX = 40;

function settleTask(task: TranscribeTask): void {
  for (const w of waiters.get(task.id) || []) { try { w(task); } catch { /* waiter gone */ } }
  waiters.delete(task.id);
}

/** Event-bus topic shared with the record/compose job frames (clients filter by kind). */
export const TRANSCRIBE_TOPIC = "aiti-video-studio:jobs";

function publishFrame(data: Record<string, unknown>): void {
  try { runtime.publish?.(TRANSCRIBE_TOPIC, data); } catch { /* bus absent */ }
}

async function pumpQueue(): Promise<void> {
  if (activeTaskId) return;
  const nextId = taskOrder.find((id) => tasks.get(id)?.state === "queued");
  if (!nextId) return;
  const task = tasks.get(nextId)!;
  activeTaskId = task.id;
  task.state = "running";
  task.startedAt = Date.now();
  try {
    const r = await transcribeMediaFile({ file: task.file, language: taskLang(task), context: taskCtx(task), engine: task.engine, outDir: taskOutDir(task) });
    task.state = "done";
    task.files = [r.artifacts.transcriptMd, r.artifacts.srt, r.artifacts.vtt, r.artifacts.segmentsJson];
    task.artifactResult = r;
    task.warnings = r.result.warnings;
  } catch (e) {
    task.state = "error";
    task.error = String((e as Error)?.message || e).slice(0, 500);
  } finally {
    task.endedAt = Date.now();
    activeTaskId = null;
    settleTask(task);
    publishFrame({
      kind: "transcribe",
      taskId: task.id,
      file: task.file,
      name: basename(task.file),
      state: task.state,
      ...(task.files ? { files: task.files } : {}),
      ...(task.error ? { error: task.error } : {}),
      ts: Date.now(),
    });
    while (taskOrder.length > TASK_HISTORY_MAX) {
      const dropId = taskOrder.shift();
      if (dropId && dropId !== task.id) {
        const drop = tasks.get(dropId);
        if (drop && drop.state !== "queued" && drop.state !== "running") tasks.delete(dropId);
        else if (drop) taskOrder.unshift(dropId); // still active: keep it, stop trimming
      }
    }
    void pumpQueue();
  }
}

// Per-task original options (language/context/outDir), kept out of the wire format.
const taskOpts = new Map<string, { language?: string; context?: string; outDir?: string }>();
const taskLang = (t: TranscribeTask) => taskOpts.get(t.id)?.language;
const taskCtx = (t: TranscribeTask) => taskOpts.get(t.id)?.context;
const taskOutDir = (t: TranscribeTask) => taskOpts.get(t.id)?.outDir;

export interface StartTranscribeInput {
  file: string;
  language?: string;
  context?: string;
  engine?: TranscribeEngine;
  outDir?: string;
}

export interface StartTranscribeOutcome {
  ok: boolean;
  taskId?: string;
  cached?: boolean;
  files?: string[];
  error?: string;
}

/**
 * Enqueue a transcription task. When the sidecar transcript already exists and is
 * newer than the source, returns `cached` with the artifact paths (no re-run).
 */
export function startTranscribeTask(input: StartTranscribeInput): StartTranscribeOutcome {
  const file = String(input.file || "").trim();
  if (!file || !existsSync(file)) return { ok: false, error: `file not found: ${file}` };
  const engine: TranscribeEngine = input.engine === "local" || input.engine === "cloud" || input.engine === "mock" ? input.engine : "service";
  // mock produces fake text only (no audio leaves the machine) — tests rely on it with tmpdir samples.
  if (engine !== "mock" && !isTranscribeAllowedPath(file, allowAnyPathFlag())) {
    return { ok: false, error: `path not allowed for transcription (must be under a .pi-attachments directory or a video-studio workspace): ${file}` };
  }
  const paths = artifactPaths(file, input.outDir);
  if (engine !== "mock" && existsSync(paths.transcriptMd) && statSync(paths.transcriptMd).mtimeMs >= statSync(file).mtimeMs) {
    const id = `cached-${Date.now().toString(36)}`;
    tasks.set(id, { id, state: "done", file, engine, files: [paths.transcriptMd, paths.srt, paths.vtt, paths.segmentsJson], queuedAt: Date.now(), startedAt: Date.now(), endedAt: Date.now() });
    taskOrder.push(id);
    return { ok: true, taskId: id, cached: true, files: tasks.get(id)!.files! };
  }
  const id = `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  tasks.set(id, { id, state: "queued", file, engine, queuedAt: Date.now() });
  taskOrder.push(id);
  taskOpts.set(id, { language: input.language, context: input.context, outDir: input.outDir });
  void pumpQueue();
  return { ok: true, taskId: id, cached: false };
}

export function getTranscribeTask(id: string): TranscribeTask | null {
  return tasks.get(String(id || "")) || null;
}

/** Wait until the task settles (or the timeout hits); returns the final task. */
export function waitForTranscribeTask(id: string, timeoutMs = TRANSCRIBE_TASK_TIMEOUT_MS): Promise<TranscribeTask> {
  const task = getTranscribeTask(id);
  if (!task) return Promise.reject(new Error(`unknown transcribe task: ${id}`));
  if (task.state === "done" || task.state === "error") return Promise.resolve(task);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const list = waiters.get(task.id) || [];
      waiters.set(task.id, list.filter((w) => w !== onSettle));
      reject(new Error(`transcribe task timed out after ${Math.round(timeoutMs / 1000)}s (state: ${task.state}); check GET transcribe/task?id=${task.id}`));
    }, Math.max(1000, timeoutMs));
    const onSettle = (t: TranscribeTask) => { clearTimeout(timer); resolve(t); };
    const list = waiters.get(task.id) || [];
    list.push(onSettle);
    waiters.set(task.id, list);
  });
}

export function listTranscribeTasks(): TranscribeTask[] {
  return taskOrder.map((id) => tasks.get(id)).filter((t): t is TranscribeTask => Boolean(t)).slice(-20).reverse();
}

/** Drop finished tasks from memory (tests / housekeeping). */
export function forgetTranscribeTasks(): void {
  for (const [id, t] of tasks) {
    if (t.state === "done" || t.state === "error") {
      tasks.delete(id);
      taskOpts.delete(id);
      const i = taskOrder.indexOf(id);
      if (i >= 0) taskOrder.splice(i, 1);
    }
  }
}

/** Wait for a started task and render the shared text result (agentTools + bridge service face). */
export async function formatTranscribeOutcome(
  started: StartTranscribeOutcome,
  timeoutMs = TRANSCRIBE_TASK_TIMEOUT_MS,
): Promise<string> {
  let task: TranscribeTask;
  try { task = await waitForTranscribeTask(started.taskId, timeoutMs); }
  catch (e) { return `error: ${String((e as Error)?.message || e)}`; }
  if (task.state === "error") return `error: ${task.error}`;
  const files = task.files || [];
  if (!task.artifactResult) {
    let text = "";
    try { text = readFileSync(files[0] || "", "utf8"); } catch { /* unreadable */ }
    return JSON.stringify({ ok: true, cached: started.cached === true, files, transcriptMd: text.slice(0, 20000) });
  }
  const r = task.artifactResult;
  return JSON.stringify({
    ok: true,
    engine: r.result.engine,
    mock: r.result.mock,
    durationMs: r.result.durationMs,
    segments: r.result.segmentsCount,
    warnings: r.result.warnings || [],
    files,
    text: r.result.segments.map((s) => s.text).join("\n").slice(0, 20000),
  });
}

// ---------- cross-extension service (bridge MCP face; consumed by aiti-devtools) ----------

export interface TranscribeService {
  version: 1;
  tools(): TranscribeServiceToolDef[];
  call(name: string, args: Record<string, unknown>): Promise<string> | string;
}

const SERVICE_TOOL_DEFS: TranscribeServiceToolDef[] = [
  {
    name: "aiti_video_transcribe",
    risk: "write",
    description: "Transcribe a local audio/video file into text + subtitles (engine chain: self-hosted FunASR/xfyun/cloud, offline venv fallback). Videos are stripped to their audio track automatically. Writes sidecar artifacts (.transcript.md/.srt/.vtt/.segments.json) next to the source and returns the full transcript. `file` must be an ABSOLUTE path under a .pi-attachments directory or a video-studio workspace (allowlist; others are rejected).",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Absolute path of the audio/video file" },
        language: { type: "string", description: "BCP-47 hint, e.g. zh-CN / en-US" },
        context: { type: "string", description: "Expected-content hint fed as ASR hotwords" },
        engine: { type: "string", enum: ["service", "local", "cloud", "mock"], description: "service (default) = configured facade; local = offline venv; cloud = glm-asr; mock = tests only" },
        outDir: { type: "string", description: "Artifact directory (default: next to the source file)" },
      },
      required: ["file"],
    },
  },
  {
    name: "aiti_transcribe_status",
    risk: "readonly",
    description: "Query a background transcription task started via aiti_video_transcribe or the transcribe/start HTTP API.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Task id returned by the start call" } }, required: ["id"] },
  },
];

/** Build the `aiti-video-studio.transcribe` cross-extension service (bridge MCP face). */
export function buildTranscribeService(): TranscribeService {
  return {
    version: 1,
    tools: () => SERVICE_TOOL_DEFS,
    call(name: string, args: Record<string, unknown>): Promise<string> | string {
      if (name === "aiti_video_transcribe") {
        const started = startTranscribeTask({
          file: String(args.file || ""),
          language: args.language === undefined ? undefined : String(args.language),
          context: args.context === undefined ? undefined : String(args.context),
          engine: args.engine === undefined ? undefined : (args.engine as TranscribeEngine),
          outDir: args.outDir === undefined ? undefined : String(args.outDir),
        });
        if (!started.ok) return `error: ${started.error}`;
        return formatTranscribeOutcome(started);
      }
      if (name === "aiti_transcribe_status") {
        const task = getTranscribeTask(String(args.id || ""));
        if (!task) return `error: unknown transcribe task: ${String(args.id || "")}`;
        const { artifactResult, ...wire } = task;
        return JSON.stringify({ ok: true, task: wire });
      }
      return `error: unknown tool: ${name}`;
    },
  };
}

export interface TranscribeServiceToolDef { name: string; description: string; inputSchema: Record<string, unknown>; risk: "readonly" | "write" }

// ---------- chat-attachment reference parsing (client mirror lives in transcribe-watch.ts) ----------

export const TRANSCRIBE_AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "oga", "opus", "m4a", "aac", "flac", "weba"]);
export const TRANSCRIBE_VIDEO_EXTS = new Set(["mp4", "m4v", "webm", "mov", "ogv"]);

export interface MediaReference { name: string; rel: string; kind: "audio" | "video" }

/** Extract `.pi-attachments/<name>` audio/video references from a chat message. */
export function extractAttachmentMediaRefs(text: string): MediaReference[] {
  const out = new Map<string, MediaReference>();
  const re = /(?:^|[\s(`["'@])((?:@)?\.pi-attachments\/([A-Za-z0-9._\- /\\]+\.[A-Za-z0-9]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(text || "")))) {
    const rel = m[1].replace(/^@/, "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/[)\]"'`,.;]+$/, "");
    const name = rel.split("/").pop() || "";
    const ext = (name.split(".").pop() || "").toLowerCase();
    const kind = TRANSCRIBE_AUDIO_EXTS.has(ext) ? "audio" : TRANSCRIBE_VIDEO_EXTS.has(ext) ? "video" : null;
    if (!name || !kind) continue;
    if (!out.has(rel)) out.set(rel, { name, rel, kind });
  }
  return [...out.values()];
}
