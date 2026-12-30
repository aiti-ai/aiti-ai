/**
 * aiti-video-studio · demo-video production pipeline (server entry)
 *
 * A pi-web extension that turns scene.json scripts into demo videos:
 *   AI-authored scene (deterministic, zero-AI runtime) → Playwright recording with
 *   per-step timeline capture → edge-tts narration (pre-generated, duration-aware
 *   pacing) → ffmpeg mix + hard-burned subtitles → final.mp4 + final.srt.
 *
 * API (paths under /api/extensions/aiti-video-studio):
 *   GET  health                    binaries + running jobs overview
 *   GET  cli-info                    CLI path + registered command (self-describing, for skills)
 *   GET  projects                  list demo projects
 *   POST projects {name}           create project (default scene template)
 *   GET  scene?project=            read scene.json
 *   POST scene {project,scene}     validate + save scene.json
 *   POST scene/import-argo         merge an Argo scenes manifest into the current scene
 *   GET  scene/export-argo         export the scene as an Argo scenes manifest
 *   GET  scene/export-sheet        export the steps as a description sheet (xlsx|csv)
 *   POST scene/import-sheet        upload a sheet; AI converts rows into scene steps
 *   GET  projects/bundle           portable project zip (scene/scripts/assets/blocks)
 *   POST projects/bundle-import    import a project zip as a new project
 *   POST record {project,compose?} start record pipeline (tts→record→timeline→compose; async job)
 *   POST dryrun {project}          start a check-mode run (no video/tts; selector probe; async job)
 *   POST compose {project,run?}    compose an existing run (async job)
 *   POST cancel {project}          cancel the running job
 *   GET  status?project=           job snapshot + runs list
 *   GET  runs?project=             runs list
 *   GET  desktop/windows           list X11 windows (host display)
 *   GET  desktop/capture-preview   one x11grab PNG for a window/region
 *   GET  ffmpeg/status             resolved ffmpeg source + portable cache status
 *   GET  ffmpeg/install-status     async portable install state
 *   POST ffmpeg/install            start the portable suite download via justget (202)
 *   GET  artifact?project&run&file stream an artifact (whitelisted names only)
 *   GET  tts-voices                edge-tts voice table (dynamic)
 *   POST tts-probe {text,voice?,rate?,pitch?}  synth one segment → duration ms (cache-aware)
 *   GET  scene/map?project=        step line spans over the on-disk scene.json (for @ scene refs)
 *   POST scene/watch {project}     watch scene.json for external edits (frames on topic aiti-video-studio:scene)
 *   POST scene/unwatch {project}   drop the watch reference
 *   GET/POST scene/session-pin     the project's pinned chat session for @ asks (set / unpin / stale)
 *
 * Events: job frames on topic "aiti-video-studio:jobs" via aiti-event-bus publish-local.
 * Data:   scene/runs → stateDir (irreplaceable); tts cache → cacheDir (rm-able).
 */
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { basename, join, dirname } from "node:path";
import {
  createProjectAt, createProjectFromTemplateAt, readSceneFile, writeSceneFile, listRuns, resolveRunDir,
  renameProjectAt, duplicateProjectAt, deleteProjectAt, deleteRunAt, cleanupRunsAt, cleanupTempAt, isValidProjectId,
} from "./server/store.ts";
import {
  initWorkspaces, listWorkspaces, addWorkspace, updateWorkspace, removeWorkspace, ensureCurrentWorkspace, findWorkspaceByPath,
  isBroadWorkspaceRoot, listAllProjects, listProjectsInWorkspace, requireProject, getWorkspace, MAX_UNPINNED, type ProjectInfo,
} from "./server/workspaces.ts";
import { TEMPLATES } from "./server/templates.ts";
import { validateScene, defaultScene, type DemoScene } from "./server/scene.ts";
import {
  normalizeSceneInput, mergeArgoManifest, sceneToArgoManifest, argoConfigPatch, isArgoManifest,
} from "./server/argo-compat.ts";
import {
  sceneToSheetRows, rowsToCsv, writeSheetXlsx, parseSheetXlsx, parseSheetCsv, sniffSheetFormat,
  buildSheetAiPrompt, extractStepsFromAiText, applySheetSteps, SHEET_MAX_BYTES, SHEET_MAX_ROWS,
} from "./server/step-sheet.ts";
import { initJobs, startRecord, startCompose, startAll, clipRun, cancelJob, cancelAll, getJob, getQueue, clearQueue, forgetJob, hasRunningJob, moveJob, answerDecision, answerInteraction, listPendingInteractions, controlJob, JOBS_TOPIC } from "./server/jobs.ts";
import { initSceneWatch, sceneWatchProject, sceneUnwatchProject, shutdownSceneWatch } from "./server/scene-watch.ts";
import { getPin, setPin, markPinStale, unpin, readPins } from "./server/session-pins.ts";
import { stepLineSpans } from "./shared/scene-map.ts";
import { probeEnvironment, resolveBin, setBinaryCacheRoot } from "./server/tools.ts";
import { cachedFfmpeg, ensureFfmpeg, ffmpegAssetName, ffmpegSources, removeCachedFfmpeg } from "./server/ffmpeg-bootstrap.ts";
import { listVoices, synthNarration, probeLocalTts, setTtsServiceRegistry, LOCAL_DEFAULT_BASE } from "./server/tts.ts";
import { normalizePacingPreset } from "./shared/pacing.ts";
import { getScriptTrust, listProjectScripts, setScriptTrust, readProjectScript, writeProjectScript } from "./server/scripts.ts";
import { extractUnifiedPatch, applyScriptPatch } from "./server/script-patch.ts";
import { translateSegmentsWithAi } from "./server/subtitle-align.ts";
import { setTranscribeRuntime, startTranscribeTask, waitForTranscribeTask, getTranscribeTask, listTranscribeTasks, probeMedia, buildTranscribeService } from "./server/transcribe.ts";
import { applyResolvedToScene } from "./server/plan.ts";
import { materializeGeneratedSteps, submitZhipuVideo, queryZhipuVideo, listGenerationModels, generateImagesAsData, resolveGenerationRuntime, setCoreImageApi, listCoreImageModels, coreImageAvailable, generatedStepsStatus, evaluateGeneratedStep, buildContactSheet, recoverPendingVideoTasks } from "./server/generation.ts";
import { listVaultAliases } from "./server/vault.ts";
import { readRegistry, writeRegistry, registryStatus, registryCredentialRows, GENERATION_ADAPTERS, type GenerationRegistry } from "./server/generation-registry.ts";
import {
  ASSET_MAX_BYTES, resolveProjectAssetRead, saveProjectAsset, replaceProjectAsset, listProjectAssets,
  assetUsageByStep, deleteProjectAsset, trimProjectAsset, renderAssetThumb,
} from "./server/assets.ts";
import { importProjectBundle, writeProjectBundle, BUNDLE_MAX_BYTES } from "./server/bundle.ts";
import { DEFAULT_BASE_LANGUAGE, isLanguageId, normalizeLanguage } from "./shared/languages.ts";
import { resolveDesktopEnv, listDesktopWindows, listDesktopMonitors, monitorBox, windowBox, clampBox, captureDesktopPng, desktopScreen } from "./server/desktop-probe.ts";
import { parseDisplayMode, type DisplayMode } from "./server/ui-env.ts";
import { errorCodeFor } from "./server/error-codes.ts";

let servicesCtx: { get?: (n: string) => { publish?: (t: string, d?: Record<string, unknown>) => void } | undefined } | null = null;
let stateDir = "";
let cacheDir = "";
/** Host config root: the generation provider registry lives here. */
let extConfigDir = "";

/**
 * Config root for the current request. `ctx.configDir` is authoritative (per
 * dispatch); the module-level copy is only a fallback because turbopack can
 * duplicate this module across route graphs, so a startup-time assignment is
 * not guaranteed to be visible from every handler.
 */
function cfgDir(ctx?: { configDir?: string } | null): string {
  return String(ctx?.configDir || extConfigDir || "");
}
let ffmpegRoot = "";
let ffmpegInstall: { running: boolean; startedAt: number; phase: string; message: string; error?: string; result?: unknown } | null = null;
const FFMPEG_TOPIC = "aiti-video-studio:ffmpeg";
let extDir = "";
/** Host services registry captured at startup (cross-extension lookups). */
let hostServices: { get?: (name: string) => unknown } | null = null;
let featureGet: (fid: string) => boolean | string | undefined = () => undefined;
let invokeAI: ((params: { provider?: string; modelId?: string; system?: string; messages: Array<{ role: "system" | "user" | "assistant"; content: string }>; maxTokens?: number; temperature?: number; reasoning?: string; caller?: string }) => Promise<{ text: string; provider?: string; model?: string; usage?: unknown }>) | null = null;

function publish(type: string, data: Record<string, unknown>): void {
  try {
    const svc = servicesCtx?.get?.("aiti-event-bus.publish-local") ?? servicesCtx?.get?.("aiti-event-bus.publish");
    svc?.publish?.(type, data);
  } catch { /* event bus missing — pipeline still works */ }
}

function emitFfmpeg(state: string, message: string, extra: Record<string, unknown> = {}): void {
  publish(FFMPEG_TOPIC, { kind: "ffmpeg", state, message, ts: Date.now(), ...extra });
}

function json(data: unknown, status = 200): Response {
  // Attach a stable code to human-readable API errors so the client can localize
  // without parsing English/Chinese strings.
  let payload = data;
  if (payload && typeof payload === "object" && !Array.isArray(payload) && "error" in payload) {
    const rec = payload as Record<string, unknown>;
    const code = errorCodeFor(rec.error);
    if (code && !rec.code) payload = { ...rec, code };
  }
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try { return (await req.json()) as Record<string, unknown>; } catch { return {}; }
}

// Every project-facing route accepts a workspace-scoped project key
// ("<workspace-id>/<dir>" for external folders, legacy "<dir>" for managed).
function projectDirOf(key: string): string {
  return requireProject(key).dir;
}
function projectRows(workspaceId?: string): ProjectInfo[] {
  return workspaceId ? listProjectsInWorkspace(workspaceId) : listAllProjects();
}
function workspaceListPayload() {
  return listWorkspaces().map((w) => ({ ...w }));
}

// P2-C: same-workspace pinned-session suggestion for a project without its own
// pin — an explicit "reuse" card in the picker, never a silent inherit.
function pinSuggestFor(configDir: string, projectKey: string): { sessionId: string; name?: string; from: string; pinnedAt: number } | null {
  let wsId: string | null = null;
  try { wsId = requireProject(projectKey).workspace.id; } catch { return null; }
  const pins = readPins(configDir);
  let bestKey = "";
  let bestAt = -1;
  for (const [key, pin] of Object.entries(pins)) {
    if (key === projectKey || !pin?.sessionId || pin.stale) continue;
    let otherWs: string | null = null;
    try { otherWs = requireProject(key).workspace.id; } catch { continue; } // pin for a deleted project
    if (!wsId || otherWs !== wsId) continue;
    const at = pin.pinnedAt || 0;
    if (at > bestAt) { bestAt = at; bestKey = key; }
  }
  if (!bestKey) return null;
  const pin = pins[bestKey];
  const from = projectRows().find((p) => p.id === bestKey)?.name || bestKey;
  return { sessionId: pin.sessionId, ...(pin.name ? { name: pin.name } : {}), from, pinnedAt: pin.pinnedAt || 0 };
}

/** The extension's pi-standard skills (<extDir>/skills/<name>/SKILL.md), with
 *  absolute paths so an agent can read them straight from the @ ask message.
 *  Frontmatter fields are best-effort (title / summary, en variants kept). */
function skillIndex(): Array<{ name: string; path: string; title?: string; titleEn?: string; summary?: string; summaryEn?: string }> {
  if (!extDir) return [];
  const idxPath = join(extDir, "skills", "index.json");
  let names: string[] = [];
  try { names = JSON.parse(readFileSync(idxPath, "utf8")) as string[]; } catch { return []; }
  const out: Array<{ name: string; path: string; title?: string; titleEn?: string; summary?: string; summaryEn?: string }> = [];
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== "string" || !/^[A-Za-z0-9._-]+$/.test(name)) continue;
    const path = join(extDir, "skills", name, "SKILL.md");
    let raw = "";
    try { raw = readFileSync(path, "utf8"); } catch { continue; }
    const m = /^---\n([\s\S]*?)\n---/.exec(raw);
    const fm = m ? m[1] : "";
    const pick = (field: string): string | undefined => {
      const line = fm.split("\n").find((l) => l.startsWith(field + ":"));
      if (!line) return undefined;
      return line.slice(field.length + 1).trim().replace(/^"|"$/g, "") || undefined;
    };
    out.push({ name, path, title: pick("title"), titleEn: pick("title.en"), summary: pick("summary"), summaryEn: pick("summary.en") });
  }
  return out;
}

// ── artifact serving (whitelisted names, no traversal) ───────────────────────

const ARTIFACT_RE = /^(final\.mp4|final\.srt|final\.vtt|final-9x16\.mp4|final-1x1\.mp4|final\.gif|raw\.mp4|raw\.webm|timeline\.json|meta\.json|status\.json|runner-job\.json|report\.md|chapters\.txt|waveform\.png|clip-\d+-\d+\.(mp4|gif)|shots\/[A-Za-z0-9._-]+\.(png|dom\.html)|shots\/[A-Za-z0-9._-]+\.png|narration-\d+\.mp3)$/;
const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
  ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".srt": "text/plain; charset=utf-8", ".vtt": "text/vtt; charset=utf-8", ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".json": "application/json; charset=utf-8", ".zip": "application/zip",
  ".csv": "text/csv; charset=utf-8", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

function serveFile(abs: string, req?: Request): Response {
  const st = statSync(abs);
  const ext = abs.slice(abs.lastIndexOf(".")).toLowerCase();
  const baseHeaders = (): Record<string, string> => ({
    "content-type": MIME[ext] || "application/octet-stream",
    "accept-ranges": "bytes",
    "cache-control": "no-store",
  });
  // HTTP Range support (206) so browser media players can seek: without it the
  // media engine treats the stream as non-seekable outside the buffered window,
  // and buffering itself can stall when the host proxy strips content-length.
  const m = req ? /^bytes=(\d*)-(\d*)$/.exec((req.headers.get("range") || "").trim()) : null;
  if (m && (m[1] || m[2])) {
    let start: number;
    let end: number;
    if (m[1]) {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(parseInt(m[2], 10), st.size - 1) : st.size - 1;
    } else {
      start = Math.max(0, st.size - parseInt(m[2]!, 10));
      end = st.size - 1;
    }
    if (start <= end && start < st.size) {
      const stream = Readable.toWeb(createReadStream(abs, { start, end })) as unknown as ReadableStream;
      return new Response(stream, {
        status: 206,
        headers: {
          ...baseHeaders(),
          "content-length": String(end - start + 1),
          "content-range": `bytes ${start}-${end}/${st.size}`,
        },
      });
    }
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${st.size}` } });
  }
  const stream = Readable.toWeb(createReadStream(abs)) as unknown as ReadableStream;
  return new Response(stream, {
    headers: { ...baseHeaders(), "content-length": String(st.size) },
  });
}

// ── API router ───────────────────────────────────────────────────────────────

function parseDisplay(raw: unknown): DisplayMode | null {
  return parseDisplayMode(raw);
}

function parseSetupCleanup(raw: unknown): "default" | "always" | "never" | null {
  if (raw === undefined || raw === null || raw === "") return null;
  return raw === "default" || raw === "always" || raw === "never" ? raw : null;
}

/** Runtime check-gate exception: on (default) | off. */
function parseChecksMode(raw: unknown): "on" | "off" | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (raw === false || raw === "off") return "off";
  if (raw === true || raw === "on") return "on";
  return null;
}

function parseViewport(raw: unknown): { width: number; height: number; deviceScaleFactor?: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const w = Math.round(Number(v.width));
  const h = Math.round(Number(v.height));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 200 || w > 3840 || h < 200 || h > 2160) return null;
  const d = v.deviceScaleFactor === undefined ? undefined : Number(v.deviceScaleFactor);
  if (d !== undefined && !(d >= 1 && d <= 4)) return null;
  return { width: w, height: h, ...(d ? { deviceScaleFactor: d } : {}) };
}

async function handleApi(
  req: Request,
  path: string[],
  q: URLSearchParams,
  /** Host config root for this dispatch (see cfgDir). */
  configDir = extConfigDir,
): Promise<Response> {
  // host passes the segments after the extension id; subpaths must be matched exactly
  const route = path.join("/");
  const p = route;
  try {
    if (route === "cli-info" && req.method === "GET") {
      const cli = join(extDir, "cli", "aiti-video-studio.mjs");
      const available = existsSync(cli);
      return json({
        ok: true,
        cli,
        available,
        command: "pi-web vs",
        direct: available ? `node ${cli}` : null,
      });
    }
    if (route === "health" && req.method === "GET") {
      const env = await probeEnvironment(extDir || undefined);
      const cached = ffmpegRoot ? cachedFfmpeg(ffmpegRoot) : null;
      const ffmpegSource = cached ? "cache" : env.ffmpeg ? "path" : "missing";
      const running: Array<Record<string, unknown>> = [];
      for (const proj of projectRows()) {
        const job = getJob(proj.id);
        if (job && job.state !== "done" && job.state !== "error") running.push({ projectId: proj.id, runId: job.runId, state: job.state, mode: job.mode });
      }
      return json({ ok: true, ...env, ffmpegSource, ffmpegCacheDir: ffmpegRoot || null, running, queue: getQueue(), stateDir, cacheDir, extDir, workspaces: workspaceListPayload() });
    }

    if (route === "ffmpeg/status" && req.method === "GET") {
      if (!ffmpegRoot) return json({ ok: false, error: "cacheDir not configured" }, 500);
      const cached = cachedFfmpeg(ffmpegRoot);
      const pathBin = await resolveBin("ffmpeg", undefined, { bootstrap: false });
      const asset = ffmpegAssetName();
      const sources = asset ? ffmpegSources(asset) : { url: "", mirrors: [] };
      return json({
        ok: true,
        found: Boolean(cached || pathBin),
        source: cached ? "cache" : pathBin ? "path" : "missing",
        ffmpeg: cached?.ffmpeg || pathBin || null,
        cacheDir: ffmpegRoot,
        platform: process.platform,
        arch: process.arch,
        primary: sources.url,
        mirrors: sources.mirrors,
      });
    }
    if (route === "ffmpeg/install-status" && req.method === "GET") {
      return json({ ok: true, ffmpegRoot: ffmpegRoot || null, install: ffmpegInstall });
    }
    if (route === "ffmpeg/install" && req.method === "POST") {
      if (!ffmpegRoot) return json({ ok: false, error: "cacheDir not configured" }, 500);
      if (ffmpegInstall?.running) return json({ ok: true, started: false, running: true, install: ffmpegInstall }, 202);
      const body = await readBody(req);
      const force = body.force === true;
      if (force) removeCachedFfmpeg(ffmpegRoot);
      ffmpegInstall = { running: true, startedAt: Date.now(), phase: "download", message: "starting portable ffmpeg download" };
      emitFfmpeg("running", ffmpegInstall.message);
      void ensureFfmpeg(ffmpegRoot, {
        force,
        onLog: (message) => {
          if (!ffmpegInstall?.running) return;
          ffmpegInstall = { ...ffmpegInstall, message };
          emitFfmpeg("progress", message);
        },
      }).then((suite) => {
        ffmpegInstall = { running: false, startedAt: ffmpegInstall?.startedAt || Date.now(), phase: "done", message: "portable ffmpeg is ready", result: suite };
        emitFfmpeg("done", ffmpegInstall.message, { source: suite.source, ffmpeg: suite.ffmpeg });
      }).catch((e) => {
        ffmpegInstall = { running: false, startedAt: ffmpegInstall?.startedAt || Date.now(), phase: "error", message: "ffmpeg download failed", error: String((e as Error)?.message || e) };
        emitFfmpeg("error", ffmpegInstall.message, { error: ffmpegInstall.error });
      });
      return json({ ok: true, started: true, running: true, install: ffmpegInstall }, 202);
    }

    if (route === "ai/chat/completions" && req.method === "POST") {
      if (!invokeAI) return json({ ok: false, error: "pi-web invokeAI is not available in this host" }, 503);
      const body = await readBody(req);
      // Accept plain text or OpenAI-style multimodal part lists (text + image_url/inline data)
      const normalizeContent = (content: any): any => {
        if (typeof content === "string") return content;
        if (!Array.isArray(content)) return null;
        const parts: any[] = [];
        for (const p of content) {
          if (!p || typeof p !== "object") continue;
          if (p.type === "text" && typeof p.text === "string") { parts.push({ type: "text", text: p.text }); continue; }
          if (p.type === "image") {
            const data = typeof p.data === "string" ? p.data : "";
            const mimeType = typeof p.mimeType === "string" ? p.mimeType : "image/png";
            if (data) parts.push({ type: "image", data: data.replace(/^data:[^;]+;base64,/, ""), mimeType });
            continue;
          }
          if (p.type === "image_url" && p.image_url) {
            const url = String(p.image_url.url || p.image_url);
            const m = /^data:([^;]+);base64,(.*)$/.exec(url);
            if (m) parts.push({ type: "image", data: m[2], mimeType: m[1] });
          }
        }
        return parts.length ? parts : null;
      };
      const messages = Array.isArray(body.messages)
        ? body.messages
          .filter((m: any) => m && ["system", "user", "assistant"].includes(String(m.role)))
          .map((m: any) => ({ role: m.role, content: normalizeContent(m.content) }))
          .filter((m: any) => m.content !== null)
        : [];
      if (!messages.length) return json({ ok: false, error: "messages required" }, 400);
      const rawModel = String(body.model || "").trim();
      const slash = rawModel.indexOf("/");
      const provider = slash > 0 ? rawModel.slice(0, slash) : undefined;
      const modelId = slash > 0 ? rawModel.slice(slash + 1) : rawModel || undefined;
      try {
        const call = () => invokeAI({
          ...(provider ? { provider } : {}),
          ...(modelId ? { modelId } : {}),
          system: typeof body.system === "string" ? body.system : undefined,
          messages,
          maxTokens: Number(body.max_tokens || body.maxTokens) || undefined,
          temperature: body.temperature === undefined ? undefined : Number(body.temperature),
          caller: "aiti-video-studio/ai-api",
        });
        // Upstream providers occasionally return an empty completion (observed with
        // reasoning models); one retry keeps the exported endpoint deterministic.
        let r = await call();
        if (!String(r?.text || "").trim()) r = await call();
        return json({
          id: `chatcmpl-${Date.now().toString(36)}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: r.model || rawModel || "default",
          choices: [{ index: 0, message: { role: "assistant", content: r.text }, finish_reason: "stop" }],
          usage: r.usage || undefined,
        });
      } catch (e) {
        return json({ ok: false, error: String((e as Error)?.message || e) }, 502);
      }
    }
    if (route === "workspaces" && req.method === "GET") {
      // cwd here is the compatibility form; new clients post it (below) so the absolute
      // path stays out of URLs/access logs.
      const ensured = ensureCurrentWorkspace(q.get("cwd"));
      return json({ ok: true, workspaces: workspaceListPayload(), projects: projectRows(), currentWorkspaceId: ensured.workspace?.id || null, notice: ensured.notice || null });
    }
    if (route === "workspaces" && req.method === "POST") {
      // One body read serves both meanings: { path, name? } adds a workspace (the original
      // POST), { cwd } reads the list for that folder (replaces GET ?cwd=).
      const body = await readBody(req);
      if (body.path === undefined) {
        const ensured = ensureCurrentWorkspace(typeof body.cwd === "string" ? body.cwd : (q.get("cwd") ?? null));
        return json({ ok: true, workspaces: workspaceListPayload(), projects: projectRows(), currentWorkspaceId: ensured.workspace?.id || null, notice: ensured.notice || null });
      }
      try {
        const w = addWorkspace(String(body.path || ""), body.name ? String(body.name) : undefined, body.pinned === true);
        return json({ ok: true, workspace: w, workspaces: workspaceListPayload() });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "workspaces" && req.method === "PATCH") {
      const body = await readBody(req);
      try {
        const w = updateWorkspace(String(body.id || ""), { pinned: body.pinned === undefined ? undefined : body.pinned === true, name: body.name === undefined ? undefined : String(body.name) });
        return json({ ok: true, workspace: w, workspaces: workspaceListPayload() });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "workspaces" && req.method === "DELETE") {
      const body = await readBody(req);
      try {
        const r = removeWorkspace(String(body.id || ""));
        return json({ ok: true, ...r, workspaces: workspaceListPayload() });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "open-file" && req.method === "POST") {
      // Resolve an arbitrary scene.json path (file-panel editor stub): the project is its
      // directory and the workspace is that directory's parent (one-level project scan).
      // Adds the workspace when missing, so the panel can open the project by its key.
      const body = await readBody(req);
      const raw = String(body.filePath || "").trim();
      if (!raw) return json({ ok: false, error: "filePath required" }, 400);
      let file: string;
      let fst;
      try { file = realpathSync(raw); fst = statSync(file); } catch { return json({ ok: false, error: `file not found: ${raw}` }, 400); }
      if (!fst.isFile()) return json({ ok: false, error: "not a file" }, 400);
      if (basename(file) !== "scene.json") return json({ ok: false, error: "not a scene.json file" }, 400);
      let valid = true;
      let errors: string[] = [];
      try {
        const v = validateScene(JSON.parse(readFileSync(file, "utf8")));
        valid = v.ok;
        errors = v.errors || [];
      } catch (e) {
        valid = false;
        errors = [String((e as Error)?.message || e)];
      }
      const projectDir = dirname(file);
      const workspaceDir = dirname(projectDir);
      const dirId = basename(projectDir);
      const allowBroadWorkspace = body.allowBroadWorkspace === true;
      let ws = findWorkspaceByPath(workspaceDir);
      let added = false;
      if (!ws) {
        // r6: home / its ancestors / filesystem roots are too broad to register
        // automatically; the editor stub asks the user explicitly and retries
        // with allowBroadWorkspace:true. Nothing is written on refusal.
        if (!allowBroadWorkspace && isBroadWorkspaceRoot(workspaceDir)) {
          return json({
            ok: false,
            code: "WORKSPACE_BROAD",
            workspaceDir,
            error: `workspace directory is too broad to register automatically (${workspaceDir}); confirm with allowBroadWorkspace:true`,
          }, 409);
        }
        try {
          // Explicit file-open must not be blocked by the unpinned-workspace quota:
          // add unpinned while there is room, otherwise pin the new workspace (pin bypasses the limit).
          const unpinned = listWorkspaces().filter((w) => !w.system && !w.pinned).length;
          ws = addWorkspace(workspaceDir, basename(workspaceDir), unpinned >= MAX_UNPINNED, false);
          added = true;
        } catch (e) {
          return json({ ok: false, error: String((e as Error).message || e), code: "WORKSPACE_LIMIT" }, 400);
        }
      }
      const id = ws.id === "managed" ? dirId : `${ws.id}/${dirId}`;
      try { requireProject(id); } catch (e) {
        return json({ ok: false, error: String((e as Error).message || e) }, 400);
      }
      return json({
        ok: true, id, projectId: dirId, workspaceId: ws.id, workspaceName: ws.name, workspacePath: ws.path,
        dirId, scenePath: file, added, valid, errors, workspaces: workspaceListPayload(),
      });
    }
    if (route === "desktop/windows" && req.method === "GET") {
      try {
        const display = parseDisplayMode(String(q.get("display") || "host")) ?? "host";
        const env = await resolveDesktopEnv(display);
        return json({ ok: true, display: env.DISPLAY, windows: await listDesktopWindows(env) });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 503); }
    }
    if (route === "desktop/screen" && req.method === "GET") {
      try {
        const display = parseDisplayMode(String(q.get("display") || "host")) ?? "host";
        const env = await resolveDesktopEnv(display);
        return json({ ok: true, ...(await desktopScreen(env)), display: env.DISPLAY });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 503); }
    }
    if (route === "desktop/monitors" && req.method === "GET") {
      try {
        const display = parseDisplayMode(String(q.get("display") || "host")) ?? "host";
        const env = await resolveDesktopEnv(display);
        return json({ ok: true, display: env.DISPLAY, ...(await desktopScreen(env)), monitors: await listDesktopMonitors(env) });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 503); }
    }
    if (route === "desktop/capture-preview" && req.method === "GET") {
      try {
        const display = parseDisplayMode(String(q.get("display") || "host")) ?? "host";
        const env = await resolveDesktopEnv(display);
        const win = String(q.get("window") || "").trim();
        const full = String(q.get("full") || "") === "1";
        const mon = String(q.get("monitor") || "").trim();
        const monBox = mon ? await monitorBox(env, mon) : null;
        const size = full ? (monBox ? { width: monBox.width, height: monBox.height } : await desktopScreen(env)) : null;
        const box = win ? await windowBox(env, win) : clampBox(
          monBox
            ? (full
              ? monBox
              : { x: monBox.x + Number(q.get("x") || 0), y: monBox.y + Number(q.get("y") || 0), width: Number(q.get("width") || 0) || monBox.width, height: Number(q.get("height") || 0) || monBox.height })
            : (size
              ? { x: 0, y: 0, width: size.width, height: size.height }
              : { x: Number(q.get("x") || 0), y: Number(q.get("y") || 0), width: Number(q.get("width") || 0), height: Number(q.get("height") || 0) }),
        );
        const png = await captureDesktopPng(env, box);
        return new Response(png as unknown as BodyInit, {
          status: 200,
          headers: { "content-type": "image/png", "cache-control": "no-store", "x-capture-box": `${box.x},${box.y},${box.width},${box.height}` },
        });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 503); }
    }
    if (route === "projects" && req.method === "GET") {
      const ws = String(q.get("workspace") || "");
      return json({ ok: true, projects: projectRows(ws || undefined), workspaces: workspaceListPayload() });
    }
    if (route === "projects" && req.method === "POST") {
      const body = await readBody(req);
      const name = String(body.name || "").trim();
      if (!name) return json({ ok: false, error: "name required" }, 400);
      const template = String(body.template || "blank");
      const targetUrl = body.targetUrl ? String(body.targetUrl) : undefined;
      if (!TEMPLATES.some((t) => t.id === template)) return json({ ok: false, error: `unknown template: ${template}` }, 400);
      const rawPacing = body.pacingPreset;
      if (rawPacing !== undefined && !["natural", "relaxed", "compact", "normal", "tight"].includes(String(rawPacing))) {
        return json({ ok: false, error: "pacingPreset must be natural|relaxed|compact" }, 400);
      }
      const pacingPreset = normalizePacingPreset(rawPacing);
      if (body.language !== undefined && !isLanguageId(body.language)) return json({ ok: false, error: "language must be a BCP-47 tag (e.g. en-US)" }, 400);
      const language = normalizeLanguage(body.language, DEFAULT_BASE_LANGUAGE);
      const wsId = String(body.workspace || "managed");
      const ws = getWorkspace(wsId);
      if (!ws) return json({ ok: false, error: `unknown workspace: ${wsId}` }, 400);
      if (!ws.available) return json({ ok: false, error: `workspace path unavailable: ${ws.path}` }, 400);
      const r = template === "blank"
        ? createProjectAt(ws.path, name, pacingPreset, language)
        : createProjectFromTemplateAt(ws.path, name, template, targetUrl, pacingPreset, language);
      const key = ws.id === "managed" ? r.id : `${ws.id}/${r.id}`;
      return json({ ok: true, id: key, projectId: r.id, workspaceId: ws.id, projects: projectRows() });
    }
    if (route === "projects/bundle" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const ref = requireProject(id);
        const zipPath = await writeProjectBundle(ref.dir, cacheDir, ref.dirId);
        const res = serveFile(zipPath, req);
        res.headers.set("content-disposition", `attachment; filename="${ref.dirId}.zip"`);
        setTimeout(() => { try { unlinkSync(zipPath); } catch { /* cache */ } }, 60_000);
        return res;
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/bundle-import" && req.method === "POST") {
      const name = String(q.get("name") || "imported-project").trim();
      const wsId = String(q.get("workspace") || "managed");
      const ws = getWorkspace(wsId);
      if (!ws || !ws.available) return json({ ok: false, error: "workspace required/available" }, 400);
      const buf = Buffer.from(await req.arrayBuffer());
      if (!buf.length) return json({ ok: false, error: "empty zip" }, 400);
      if (buf.length > BUNDLE_MAX_BYTES) return json({ ok: false, error: "bundle exceeds size limit" }, 413);
      const dir = join(cacheDir, "bundles");
      mkdirSync(dir, { recursive: true });
      const tmp = join(dir, `import-${Date.now()}.zip`);
      try {
        writeFileSync(tmp, buf);
        const r = await importProjectBundle(ws.path, tmp, name);
        return json({ ok: true, id: ws.id === "managed" ? r.id : `${ws.id}/${r.id}`, projectId: r.id, workspaceId: ws.id, projects: projectRows() });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
      finally { try { unlinkSync(tmp); } catch { /* best-effort */ } }
    }
    if (route === "projects/script/patch" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const path = String(body.path || "");
      const instruction = String(body.instruction || "").trim();
      const providedPatch = String(body.patch || "");
      if (!id || !path || (!instruction && !providedPatch)) return json({ ok: false, error: "project/path/instruction or patch required" }, 400);
      if (!providedPatch && !invokeAI) return json({ ok: false, error: "AI channel unavailable (host core too old)" }, 503);
      try {
        const dir = projectDirOf(id);
        const file = readProjectScript(dir, path);
        const patch = providedPatch
          ? extractUnifiedPatch(providedPatch)
          : extractUnifiedPatch((await invokeAI!({
            system: "You patch project-local Playwright/JavaScript modules. Return ONLY a unified diff (---/+++/@@) that applies to the current file; no prose, no markdown explanation.",
            messages: [{ role: "user", content: `File: ${path}\nInstruction: ${instruction}\n\nCurrent content:\n${file.content}\n\nReturn only the unified diff.` }],
            maxTokens: 4000, temperature: 0.1, caller: "aiti-video-studio/script-patch",
          })).text || "");
        const next = applyScriptPatch(file.content, patch);
        const apply = body.apply === true;
        if (apply) writeProjectScript(dir, path, next);
        return json({ ok: true, path, patch, content: next, applied: apply, trust: getScriptTrust(dir) });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/script" && req.method === "GET") {
      const id = String(q.get("project") || "");
      const path = String(q.get("path") || "");
      if (!id || !path) return json({ ok: false, error: "project/path required" }, 400);
      try {
        const dir = projectDirOf(id);
        const file = readProjectScript(dir, path);
        return json({ ok: true, project: id, ...file });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/script" && req.method === "PUT") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const path = String(body.path || "");
      if (!id || !path || !("content" in body)) return json({ ok: false, error: "project/path/content required" }, 400);
      try {
        const dir = projectDirOf(id);
        const r = writeProjectScript(dir, path, String(body.content ?? ""));
        const trust = getScriptTrust(dir);
        return json({ ok: true, project: id, ...r, trust });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/scripts" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      let dir: string;
      try { dir = projectDirOf(id); } catch (e) { return json({ ok: false, error: String((e as Error).message) }, 400); }
      if (!existsSync(join(dir, "scene.json"))) return json({ ok: false, error: "project not found" }, 404);
      const trust = getScriptTrust(dir);
      return json({ ok: true, project: id, dir, scripts: listProjectScripts(dir), trust });
    }
    if (route === "projects/trust" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      let dir: string;
      try { dir = projectDirOf(id); } catch (e) { return json({ ok: false, error: String((e as Error).message) }, 400); }
      if (!existsSync(join(dir, "scene.json"))) return json({ ok: false, error: "project not found" }, 404);
      const trust = setScriptTrust(dir, body.trusted === true);
      return json({ ok: true, project: id, trust });
    }
    if (route === "projects" && req.method === "PATCH") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const newId = body.newId === undefined ? undefined : String(body.newId).trim();
      const name = body.name === undefined ? undefined : String(body.name).trim();
      if (newId === undefined && name === undefined) return json({ ok: false, error: "name or newId required" }, 400);
      if (newId !== undefined && newId !== id) {
        if (!isValidProjectId(newId)) return json({ ok: false, error: "newId must match [a-z0-9][a-z0-9-]{0,39}" }, 400);
        if (hasRunningJob(id)) return json({ ok: false, error: "project has a running job — stop it before changing the id" }, 409);
      }
      try {
        const ref = requireProject(id);
        const r = renameProjectAt(ref.workspace.path, ref.dirId, { name, newId });
        const nextKey = ref.workspace.id === "managed" ? r.id : `${ref.workspace.id}/${r.id}`;
        if (nextKey !== id) moveJob(id, nextKey);
        return json({ ok: true, id: nextKey, projectId: r.id, workspaceId: ref.workspace.id, name: r.name, projects: projectRows() });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/duplicate" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const ref = requireProject(id);
        const r = duplicateProjectAt(ref.workspace.path, ref.dirId, body.name ? String(body.name) : undefined);
        const key = ref.workspace.id === "managed" ? r.id : `${ref.workspace.id}/${r.id}`;
        return json({ ok: true, id: key, projectId: r.id, workspaceId: ref.workspace.id, name: r.name, projects: projectRows() });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/delete" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      if (hasRunningJob(id)) return json({ ok: false, error: "project has a running job — cancel it first" }, 409);
      const ref = requireProject(id);
      const r = deleteProjectAt(ref.workspace.path, ref.dirId);
      if (r.ok) forgetJob(id);
      return json(r.ok ? { ok: true, path: r.path, projects: projectRows() } : r, r.ok ? 200 : 400);
    }
    if (route === "projects/export" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const scene = readSceneFile(projectDirOf(id));
        return json({ ok: true, project: id, scene });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 404); }
    }
    if (route === "projects/import" && req.method === "POST") {
      const body = await readBody(req);
      const name = String(body.name || "").trim();
      if (!name) return json({ ok: false, error: "name required" }, 400);
      if (!("scene" in body)) return json({ ok: false, error: "scene required" }, 400);
      const conv = normalizeSceneInput(body.scene, { name });
      const v = validateScene(conv.scene);
      if (!v.ok) return json({ ok: false, error: v.errors.join("; "), errors: v.errors }, 400);
      const wsId = String(body.workspace || "managed");
      const ws = getWorkspace(wsId);
      if (!ws || !ws.available) return json({ ok: false, error: "workspace required/available" }, 400);
      const { id, dir } = createProjectAt(ws.path, name);
      const saved = writeSceneFile(dir, conv.scene);
      return json({ ok: true, id: ws.id === "managed" ? id : `${ws.id}/${id}`, projectId: id, workspaceId: ws.id, warnings: saved.warnings, projects: projectRows() });
    }
    if (route === "ai/models" && req.method === "GET") {
      const kindRaw = String(q.get("kind") || "").trim();
      const kind = kindRaw === "image" || kindRaw === "video" ? kindRaw : undefined;
      try {
        const registryModels = listGenerationModels(configDir, kind);
        const registryRefs = new Set(registryModels.map((m) => m.ref));
        // Host image models the registry does not shadow (pi built-ins + other
        // extensions' registrations), so one panel shows every usable model.
        const hostModels = kind === "video" || !coreImageAvailable()
          ? []
          : (await listCoreImageModels())
            .filter((m) => !registryRefs.has(m.ref))
            .map((m) => ({ source: "core" as const, ref: m.ref, provider: m.provider, modelId: m.modelId, kind: "image" as const, adapter: "core", name: m.name, available: m.available }));
        return json({
          ok: true,
          kind: kind || null,
          models: [...registryModels, ...hostModels],
          ...(coreImageAvailable() ? { hostImage: true } : {}),
        });
      } catch (e) { return json({ ok: false, error: String((e as Error)?.message || e) }, 400); }
    }
    if (route === "ai/images/generations" && req.method === "POST") {
      const body = await readBody(req);
      const prompt = String(body.prompt || "").trim();
      if (!prompt) return json({ ok: false, error: "prompt required" }, 400);
      const modelRef = String(body.model || "").trim();
      const count = Math.max(1, Math.min(8, Math.round(Number(body.n || body.count) || 1)));
      // Build a throwaway scene so the adapters see the same shape as a record run.
      const scene = {
        name: "ai/images/generations",
        generation: { ...(modelRef ? { model: modelRef } : {}) },
        target: { url: "http://127.0.0.1/", viewport: { width: 1024, height: 1024 } },
        steps: [],
      } as unknown as Parameters<typeof generateImagesAsData>[0]["scene"];
      const step = {
        action: "ai-gen-image",
        id: String(body.id || "api"),
        prompt,
        count,
        ...(body.size ? { size: String(body.size) } : {}),
        ...(body.seed !== undefined ? { seed: body.seed } : {}),
      };
      // OpenAI-style reference images: { images: [{ b64_json | data, mime_type | mimeType }] }
      const rawImages = Array.isArray(body.images) ? body.images : [];
      const inlineImages = rawImages
        .map((img: any) => ({
          mimeType: String(img?.mime_type || img?.mimeType || "image/png"),
          data: String(img?.b64_json || img?.data || ""),
        }))
        .filter((img: { data: string }) => img.data.length > 0)
        .slice(0, 4);
      const r = await generateImagesAsData({
        scene,
        step: step as never,
        projectDir: configDir || process.cwd(),
        configDir,
        invokeAI: invokeAI || undefined,
        ...(inlineImages.length ? { images: inlineImages } : {}),
      });
      if (!r.ok) return json({ ok: false, error: r.error || "generation failed", warnings: r.warnings }, 502);
      return json({
        ok: true,
        created: Math.floor(Date.now() / 1000),
        model: r.model,
        data: r.images.map((img) => ({ b64_json: img.data, mime_type: img.mimeType })),
        warnings: r.warnings,
      });
    }
    if (route === "ai/videos/generations" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const genId = String(body.id || "").trim();
      if (!id || !genId) return json({ ok: false, error: "project and id required (video tasks are project-scoped)" }, 400);
      try {
        const ref = requireProject(id);
        const v = validateScene(readSceneFile(ref.dir));
        if (!v.ok) return json({ ok: false, error: v.errors.join("; "), errors: v.errors }, 400);
        const scene = v.scene!;
        const step = (scene.steps || []).find((x: any) => x && x.id === genId && x.action === "ai-gen-video");
        if (!step) return json({ ok: false, error: `ai-gen-video step not found: ${genId}` }, 404);
        const meta = await submitZhipuVideo(scene, step as never, ref.dir, { configDir: configDir });
        return json({ ok: true, id: genId, meta });
      } catch (e) { return json({ ok: false, error: String((e as Error)?.message || e) }, 400); }
    }
    if (route === "ai/videos/status" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const genId = String(body.id || "").trim();
      if (!id || !genId) return json({ ok: false, error: "project and id required" }, 400);
      try {
        const ref = requireProject(id);
        const v = validateScene(readSceneFile(ref.dir));
        if (!v.ok) return json({ ok: false, error: v.errors.join("; "), errors: v.errors }, 400);
        const step = (v.scene!.steps || []).find((x: any) => x && x.id === genId && x.action === "ai-gen-video");
        if (!step) return json({ ok: false, error: `ai-gen-video step not found: ${genId}` }, 404);
        const meta = await queryZhipuVideo(v.scene!, step as never, ref.dir, { configDir: configDir });
        return json({ ok: true, id: genId, meta });
      } catch (e) { return json({ ok: false, error: String((e as Error)?.message || e) }, 400); }
    }
    if (route === "ai/providers" && req.method === "GET") {
      try {
        return json({ ok: true, status: registryStatus(configDir), registry: readRegistry(configDir), adapters: [...GENERATION_ADAPTERS] });
      } catch (e) { return json({ ok: false, error: String((e as Error)?.message || e) }, 400); }
    }
    if (route === "ai/vault-aliases" && req.method === "GET") {
      // Alias names only: the panel offers them as suggestions so a typo cannot
      // silently produce a dangling credential reference.
      try {
        const aliases = await listVaultAliases({ cwd: configDir || process.cwd() });
        return json({ ok: true, aliases: aliases.map((a) => ({ alias: a.alias, scope: a.scope })) });
      } catch (e) {
        return json({ ok: true, aliases: [], vaultError: String((e as Error)?.message || e) });
      }
    }
    if (route === "ai/providers/check" && req.method === "GET") {
      // Credential readiness only: alias names + booleans, never a value.
      let vaultAliases: string[] | undefined;
      let vaultError: string | undefined;
      try { vaultAliases = (await listVaultAliases({ cwd: configDir || process.cwd() })).map((a) => a.alias); }
      catch (e) { vaultError = String((e as Error)?.message || e); }
      try {
        const credentials = registryCredentialRows(configDir, vaultAliases ? { vaultAliases } : {});
        return json({ ok: true, ...(vaultError ? { vaultError } : {}), credentials, ready: credentials.every((r) => r.ready) });
      } catch (e) { return json({ ok: false, error: String((e as Error)?.message || e) }, 400); }
    }
    if (route === "ai/providers" && req.method === "POST") {
      if (!configDir) return json({ ok: false, error: "configDir unavailable" }, 500);
      const body = await readBody(req);
      if (!body || typeof body !== "object" || !body.providers || typeof body.providers !== "object") {
        return json({ ok: false, error: "providers object required" }, 400);
      }
      try {
        writeRegistry(configDir, { version: 1, providers: body.providers } as GenerationRegistry);
        // Readiness after the write (dangling vault alias / unset env), so the
        // panel can flag a provider that was just configured but cannot run.
        let vaultAliases: string[] | undefined;
        try { vaultAliases = (await listVaultAliases({ cwd: configDir })).map((a) => a.alias); }
        catch { /* vault unavailable: readiness reported as unverifiable */ }
        const credentials = registryCredentialRows(configDir, vaultAliases ? { vaultAliases } : {});
        const warnings = credentials
          .filter((c) => !c.ready)
          .map((c) => `${c.provider}: ${c.notes[0] || "not ready"}`);
        return json({
          ok: true,
          status: registryStatus(configDir),
          registry: readRegistry(configDir),
          credentials,
          warnings,
        });
      } catch (e) { return json({ ok: false, error: String((e as Error)?.message || e) }, 400); }
    }
    if (route === "asr/status" && req.method === "GET") {
      let provider = null, error = "";
      try {
        const svc = hostServices?.get?.("aiti-ai-input.asr") as { provider?: () => unknown; transcribe?: unknown } | undefined;
        provider = svc?.provider?.() || null;
        if (!svc) error = "aiti-ai-input.asr service not available (is aiti-ai-input enabled?)";
        else if (typeof svc.transcribe !== "function") error = "aiti-ai-input.asr has no transcribe()";
      } catch (e) { error = String((e as Error)?.message || e); }
      return json({ ok: true, service: provider ? { ...provider, usable: typeof provider?.ready === "boolean" ? provider.ready : null } : null, error: error || null });
    }
    if (route === "transcribe/start" && req.method === "POST") {
      const body = await readBody(req);
      const started = startTranscribeTask({
        file: String(body.file || ""),
        language: body.language === undefined ? undefined : String(body.language),
        context: body.context === undefined ? undefined : String(body.context),
        engine: body.engine === undefined ? undefined : (body.engine as never),
        outDir: body.outDir === undefined ? undefined : String(body.outDir),
      });
      if (!started.ok) return json({ ...started }, 400);
      return json(started);
    }
    if (route === "transcribe/task" && req.method === "GET") {
      const id = String(q.get("id") || "");
      const task = getTranscribeTask(id);
      if (!task) return json({ ok: false, error: `unknown transcribe task: ${id}` }, 404);
      const { artifactResult, ...wire } = task;
      return json({ ok: true, task: wire });
    }
    if (route === "transcribe/tasks" && req.method === "GET") {
      return json({ ok: true, tasks: listTranscribeTasks().map(({ artifactResult, ...rest }) => rest) });
    }
    if (route === "transcribe/probe" && req.method === "POST") {
      const body = await readBody(req);
      const file = String(body.file || "");
      try { return json({ ok: true, probe: await probeMedia(file) }); }
      catch (e) { return json({ ok: false, error: String((e as Error)?.message || e) }, 400); }
    }
    if (route === "gen/candidates" && req.method === "GET") {
      const id = String(q.get("project") || "");
      const genId = String(q.get("id") || "").trim();
      if (!id || !genId) return json({ ok: false, error: "project and id required" }, 400);
      try {
        const ref = requireProject(id);
        const scene = readSceneFile(ref.dir) as DemoScene;
        const step = (scene.steps || []).find((x: any) => x && x.id === genId && (x.action === "ai-gen-image" || x.action === "ai-gen-video"));
        const status = step ? evaluateGeneratedStep(ref.dir, scene, step as never) : null;
        const metaPath = join(ref.dir, "assets", "gen", genId, "meta.json");
        if (!existsSync(metaPath)) return json({ ok: true, id: genId, candidates: [], meta: null, status });
        return json({ ok: true, id: genId, meta: JSON.parse(readFileSync(metaPath, "utf8")), status });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "gen/run" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const genId = String(body.id || "").trim();
      if (!id || !genId) return json({ ok: false, error: "project and id required" }, 400);
      try {
        const ref = requireProject(id);
        const raw = readSceneFile(ref.dir);
        const v = validateScene(raw);
        if (!v.ok) return json({ ok: false, error: v.errors.join("; "), errors: v.errors }, 400);
        const scene = v.scene!;
        const genStep = (scene.steps || []).find((x: any) => x && x.id === genId && (x.action === "ai-gen-image" || x.action === "ai-gen-video"));
        if (!genStep) return json({ ok: false, error: `ai-gen step not found: ${genId}` }, 404);
        const resolvedGen = resolveGenerationRuntime(scene, genStep as never, configDir, genStep.action === "ai-gen-video" ? "video" : "image");
        if (genStep.action === "ai-gen-video" && resolvedGen.adapter === "zhipu") {
          const metaPath = join(ref.dir, "assets", "gen", genId, "meta.json");
          if (existsSync(metaPath)) {
            const existing = JSON.parse(readFileSync(metaPath, "utf8"));
            if (existing?.taskId && (existing.status === "PROCESSING" || existing.status === "SUCCESS")) return json({ ok: true, id: genId, meta: existing, existing: true });
          }
          const meta = await submitZhipuVideo(scene, genStep as any, ref.dir, { configDir: configDir });
          return json({ ok: true, id: genId, meta });
        }
        const concurrency = body.concurrency === undefined ? undefined : Math.max(1, Math.min(4, Number(body.concurrency) || 1));
        if (body.concurrency !== undefined && !Number.isFinite(Number(body.concurrency))) return json({ ok: false, error: "concurrency must be 1..4" }, 400);
        await materializeGeneratedSteps(scene, ref.dir, { configDir: configDir, ...(concurrency ? { concurrency } : {}) });
        const metaPath = join(ref.dir, "assets", "gen", genId, "meta.json");
        if (!existsSync(metaPath)) {
          const ids = (v.scene?.steps || []).map((x: any) => `${x?.action}:${x?.id || ""}`).slice(0, 8).join(", ");
          return json({ ok: false, error: `generation produced no candidates for "${genId}" (surface=${v.scene?.surface || "browser"}, steps=${ids || "none"}; explicit src steps only write meta during record)` }, 400);
        }
        return json({ ok: true, id: genId, meta: JSON.parse(readFileSync(metaPath, "utf8")) });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "gen/video/status" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const genId = String(body.id || "").trim();
      if (!id || !genId) return json({ ok: false, error: "project and id required" }, 400);
      try {
        const ref = requireProject(id);
        const raw = readSceneFile(ref.dir);
        const v = validateScene(raw);
        if (!v.ok) return json({ ok: false, error: v.errors.join("; "), errors: v.errors }, 400);
        const genStep = (v.scene!.steps || []).find((x: any) => x && x.id === genId && x.action === "ai-gen-video");
        if (!genStep) return json({ ok: false, error: `ai-gen-video step not found: ${genId}` }, 404);
        const meta = await queryZhipuVideo(v.scene!, genStep as any, ref.dir, { configDir: configDir });
        return json({ ok: true, id: genId, meta });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "gen/pick" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const genId = String(body.id || "").trim();
      const candidate = String(body.candidate || "").trim();
      if (!id || !genId || !/^(auto|c[1-8])$/i.test(candidate)) return json({ ok: false, error: "project, id, candidate (auto|c1..c8) required" }, 400);
      try {
        const ref = requireProject(id);
        const raw = readSceneFile(ref.dir) as Record<string, any>;
        const steps = Array.isArray(raw.steps) ? raw.steps : [];
        const step = steps.find((s: any) => s && s.id === genId && (s.action === "ai-gen-image" || s.action === "ai-gen-video"));
        if (!step) return json({ ok: false, error: `ai-gen step not found: ${genId}` }, 404);
        step.pick = candidate;
        const saved = writeSceneFile(ref.dir, raw);
        if (saved.errors.length) return json({ ok: false, error: saved.errors.join("; "), errors: saved.errors }, 400);
        const metaPath = join(ref.dir, "assets", "gen", genId, "meta.json");
        if (existsSync(metaPath)) {
          try {
            const meta = JSON.parse(readFileSync(metaPath, "utf8"));
            meta.pick = candidate;
            const n = /^c(\d+)$/i.exec(candidate)?.[1];
            if (n && Array.isArray(meta.candidates) && meta.candidates[Number(n) - 1]) meta.file = meta.candidates[Number(n) - 1];
            writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
          } catch { /* metadata is best effort */ }
        }
        return json({ ok: true, id: genId, pick: candidate, warnings: saved.warnings });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "gen/preflight" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const ref = requireProject(id);
        const scene = readSceneFile(ref.dir) as DemoScene;
        const rows = generatedStepsStatus(ref.dir, scene);
        const warnings = rows.flatMap((r) => r.warnings.map((w) => `ai-gen "${r.id}": ${w}`));
        return json({ ok: true, steps: rows, warnings });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "gen/cancel" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const okCancel = cancelJob(id);
      return json({ ok: okCancel }, okCancel ? 200 : 409);
    }
    if (route === "gen/contact-sheet" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const genId = String(body.id || "").trim();
      if (!id || !genId) return json({ ok: false, error: "project and id required" }, 400);
      try {
        const ref = requireProject(id);
        const scene = readSceneFile(ref.dir) as DemoScene;
        const r = await buildContactSheet(ref.dir, scene, genId, {
          ffmpeg: (await resolveBin("ffmpeg", undefined, {})) || undefined,
          thumbWidth: body.thumbWidth === undefined ? undefined : Number(body.thumbWidth),
          columns: body.columns === undefined ? undefined : Number(body.columns),
        });
        return json(r, r.ok ? 200 : 400);
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "gen/recover" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const ref = requireProject(id);
        const scene = readSceneFile(ref.dir) as DemoScene;
        const warnings: string[] = [];
        const r = await recoverPendingVideoTasks(ref.dir, scene, { configDir, onWarning: (m) => warnings.push(m) });
        return json({ ok: true, ...r, warnings });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/templates" && req.method === "GET") {
      return json({ ok: true, templates: TEMPLATES });
    }
    if (route === "runs/delete" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const run = String(body.run || "");
      if (!id || !run) return json({ ok: false, error: "project/run required" }, 400);
      if (hasRunningJob(id)) return json({ ok: false, error: "project has a running job — cancel it first" }, 409);
      const ref = requireProject(id);
      const r = deleteRunAt(ref.dir, run);
      return json(r.ok ? { ok: true, path: r.path } : r, r.ok ? 200 : 400);
    }
    if (route === "runs/cleanup" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      if (hasRunningJob(id)) return json({ ok: false, error: "project has a running job — cancel it first" }, 409);
      const keep = Math.max(0, Math.min(1000, Math.round(Number(body.keep ?? 5))));
      return json({ ok: true, ...cleanupRunsAt(requireProject(id).dir, keep) });
    }
    if (route === "runs/cleanup-temp" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      if (hasRunningJob(id)) return json({ ok: false, error: "project has a running job — cancel it first" }, 409);
      const run = body.run ? String(body.run) : undefined;
      return json({ ok: true, ...cleanupTempAt(requireProject(id).dir, run, body.shots !== false) });
    }
    if (route === "subtitle/translate" && req.method === "POST") {
      const body = await readBody(req);
      const language = String(body.language || "").trim();
      if (!language) return json({ ok: false, error: "language required (BCP-47)" }, 400);
      const segments = Array.isArray(body.segments) ? body.segments : [];
      if (!segments.length) return json({ ok: false, error: "segments required" }, 400);
      if (segments.length > 200) return json({ ok: false, error: "too many segments (max 200 per request)" }, 400);
      if (typeof invokeAI !== "function") return json({ ok: false, error: "AI channel unavailable" }, 503);
      try {
        const r = await translateSegmentsWithAi(segments.map((row: any) => ({ text: String(row?.text || "") })), language, invokeAI);
        return json({ ok: true, ...r });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "scene/validate" && req.method === "POST") {
      const body = await readBody(req);
      if (!("scene" in body)) return json({ ok: false, error: "scene required" }, 400);
      const conv = normalizeSceneInput(body.scene);
      const v = validateScene(conv.scene);
      return json({ ok: v.ok, converted: conv.converted, scene: conv.scene, errors: v.errors, warnings: [...conv.warnings, ...v.warnings] });
    }

    if (route === "scene" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const dir = projectDirOf(id);
      let raw = readSceneFile(dir);
      let converted = false;
      const conv = normalizeSceneInput(raw);
      if (conv.converted) { raw = conv.scene; converted = true; }
      const v = validateScene(raw);
      return json({ ok: true, scene: raw, converted, valid: v.ok, errors: v.errors, warnings: [...conv.warnings, ...v.warnings] });
    }
    if (route === "scene" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      if (!("scene" in body)) return json({ ok: false, error: "scene required (use null-schema scene template from GET projects?template=1)" }, 400);
      const conv = normalizeSceneInput(body.scene);
      const v = validateScene(conv.scene);
      if (!v.ok) return json({ ok: false, error: v.errors.join("; "), errors: v.errors, warnings: [...conv.warnings, ...v.warnings] }, 400);
      const dir = projectDirOf(id);
      const saved = writeSceneFile(dir, conv.scene);
      return json({ ok: true, converted: conv.converted, warnings: [...conv.warnings, ...saved.warnings], errors: [] });
    }
    if (route === "scene/map" && req.method === "GET") {
      // Step line spans over the DISK text — the consumer is an agent reading
      // scene.json from disk, so line numbers are disk lines (the editor pane may
      // display a re-serialized copy whose formatting differs). Callers pick a
      // span by step index, never by matching client text.
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const dir = projectDirOf(id);
        const scenePath = join(dir, "scene.json");
        let raw = "";
        try { raw = readFileSync(scenePath, "utf8"); } catch { return json({ ok: false, error: "scene.json not found" }, 404); }
        let parsed: any = null;
        let parseError = false;
        try { parsed = JSON.parse(raw); } catch { parseError = true; }
        const steps: any[] = Array.isArray(parsed?.steps) ? parsed.steps : [];
        const spans = stepLineSpans(raw);
        const stepsPayload = spans.map((s) => {
          const st = steps[s.index] || {};
          return {
            index: s.index,
            action: String(st.action || ""),
            ...(st.id ? { id: String(st.id) } : {}),
            ...(st.narration ? { narration: String(st.narration).slice(0, 80) } : {}),
            lineStart: s.lineStart,
            lineEnd: s.lineEnd,
          };
        });
        return json({
          ok: true, project: id, dir, scenePath,
          name: typeof parsed?.name === "string" ? parsed.name : id,
          targetUrl: typeof parsed?.target?.url === "string" ? parsed.target.url : null,
          stepCount: steps.length,
          parseError,
          steps: stepsPayload,
          skills: skillIndex(),
        });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "scene/watch" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const dir = projectDirOf(id);
        const r = sceneWatchProject(id, dir);
        return json(r.ok ? { ok: true } : { ok: false, error: r.error }, r.ok ? 200 : 400);
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "scene/unwatch" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try { sceneUnwatchProject(id, projectDirOf(id)); } catch { /* unknown project: nothing to unwatch */ }
      return json({ ok: true });
    }
    if (route === "scene/session-pin" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      if (!configDir) return json({ ok: false, error: "configDir unavailable" }, 500);
      return json({ ok: true, pin: getPin(configDir, id), suggest: pinSuggestFor(configDir, id) });
    }
    if (route === "scene/session-pin" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      if (!configDir) return json({ ok: false, error: "configDir unavailable" }, 500);
      try {
        if (body.unpin === true) { unpin(configDir, id); return json({ ok: true, pin: null }); }
        if (body.stale === true) { return json({ ok: true, pin: markPinStale(configDir, id) }); }
        const sid = String(body.sessionId || "");
        if (!sid) return json({ ok: false, error: "sessionId required" }, 400);
        const pin = setPin(configDir, id, {
          sessionId: sid,
          ...(typeof body.name === "string" && body.name ? { name: body.name } : {}),
          ...(typeof body.cwd === "string" && body.cwd ? { cwd: body.cwd } : {}),
        });
        return json({ ok: true, pin });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "scene/import-argo" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const rawManifest = "manifest" in body ? body.manifest : body.scenes;
      if (!isArgoManifest(rawManifest)) return json({ ok: false, error: "manifest must be an Argo scenes array (or {scenes:[...]})" }, 400);
      const mode = body.mode === "append" ? "append" : body.mode === "replace" ? "replace" : "merge";
      let scene: DemoScene;
      try {
        const raw = normalizeSceneInput(readSceneFile(projectDirOf(id)));
        scene = raw.scene as DemoScene;
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 404); }
      const cfg = argoConfigPatch(body.config && typeof body.config === "object" ? body.config as Record<string, any> : null);
      if (Object.keys(cfg.patch).length) {
        const merged = { ...scene } as Record<string, any>;
        for (const [k, v] of Object.entries(cfg.patch)) {
          merged[k] = k === "target" || k === "capture" || k === "tts" || k === "overlays" || k === "output"
            ? { ...(merged[k] || {}), ...(v as object) }
            : v;
        }
        scene = merged as DemoScene;
      }
      const result = mergeArgoManifest(scene, rawManifest, mode);
      const v = validateScene(result.scene);
      if (!v.ok) return json({ ok: false, error: v.errors.join("; "), errors: v.errors, warnings: [...cfg.warnings, ...result.warnings] }, 400);
      if (body.save !== false) writeSceneFile(projectDirOf(id), result.scene);
      return json({
        ok: true, saved: body.save !== false, mode,
        applied: result.applied, appended: result.appended,
        warnings: [...cfg.warnings, ...result.warnings],
        scene: result.scene,
      });
    }
    if (route === "scene/export-argo" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const scene = readSceneFile(projectDirOf(id)) as DemoScene;
        const conv = normalizeSceneInput(scene);
        const { manifest, warnings } = sceneToArgoManifest((conv.converted ? conv.scene : scene) as DemoScene);
        return json({ ok: true, scenes: manifest, count: manifest.length, warnings: [...conv.warnings, ...warnings] });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 404); }
    }
    if (route === "scene/export-sheet" && req.method === "GET") {
      const id = String(q.get("project") || "");
      const format = String(q.get("format") || "xlsx") === "csv" ? "csv" : "xlsx";
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const ref = requireProject(id);
        const raw = readSceneFile(ref.dir);
        const conv = normalizeSceneInput(raw);
        const rows = sceneToSheetRows((conv.converted ? conv.scene : raw) as DemoScene);
        const base = ref.dirId || id.replace(/[\\/]/g, "_");
        if (format === "csv") {
          // BOM so Excel opens UTF-8 Chinese headers correctly
          return new Response("\ufeff" + rowsToCsv(rows), {
            status: 200,
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "cache-control": "no-store",
              "content-disposition": `attachment; filename="${encodeURIComponent(base)}.steps.csv"`,
            },
          });
        }
        const outDir = join(cacheDir, "sheets");
        mkdirSync(outDir, { recursive: true });
        const safe = String(base).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80) || "scene";
        const xlsxPath = await writeSheetXlsx(rows, join(outDir, `${safe}-steps-${Date.now()}.xlsx`));
        const res = serveFile(xlsxPath, req);
        res.headers.set("content-disposition", `attachment; filename="${safe}.steps.xlsx"`);
        setTimeout(() => { try { unlinkSync(xlsxPath); } catch { /* cache */ } }, 60_000);
        return res;
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 404); }
    }
    if (route === "scene/import-sheet" && req.method === "POST") {
      const id = String(q.get("project") || "");
      const modeRaw = String(q.get("mode") || "merge");
      const mode = modeRaw === "append" ? "append" : modeRaw === "replace" ? "replace" : "merge";
      if (!id) return json({ ok: false, error: "project required" }, 400);
      if (typeof invokeAI !== "function") return json({ ok: false, error: "AI channel unavailable (host core too old)" }, 503);
      const buf = Buffer.from(await req.arrayBuffer());
      if (!buf.length) return json({ ok: false, error: "empty upload" }, 400);
      if (buf.length > SHEET_MAX_BYTES) return json({ ok: false, error: "sheet exceeds size limit" }, 413);
      let rows: string[][];
      try {
        rows = sniffSheetFormat(buf) === "xlsx"
          ? await parseSheetXlsx(buf)
          : parseSheetCsv(buf.toString("utf8"));
      } catch (e) { return json({ ok: false, error: `cannot parse spreadsheet: ${String((e as Error).message || e)}` }, 400); }
      rows = rows.filter((r) => r.some((c) => String(c ?? "").trim() !== ""));
      if (rows.length < 2) return json({ ok: false, error: "sheet needs a header row plus at least one step row" }, 400);
      if (rows.length > SHEET_MAX_ROWS + 1) return json({ ok: false, error: `too many rows (max ${SHEET_MAX_ROWS})` }, 400);
      let scene: DemoScene;
      try {
        scene = normalizeSceneInput(readSceneFile(projectDirOf(id))).scene as DemoScene;
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 404); }
      const prompt = buildSheetAiPrompt(rows, scene, mode);
      let answer: { text?: string };
      try {
        answer = await invokeAI({
          system: prompt.system,
          messages: [{ role: "user", content: prompt.user }],
          maxTokens: 16000,
          temperature: 0.2,
          caller: "aiti-video-studio/sheet-import",
        });
      } catch (e) { return json({ ok: false, error: `AI call failed: ${String((e as Error).message || e)}` }, 502); }
      const parsed = extractStepsFromAiText(answer?.text || "");
      if (!parsed) {
        return json({ ok: false, error: "AI did not return usable steps JSON", aiSnippet: String(answer?.text || "").slice(0, 400) }, 502);
      }
      const next = applySheetSteps(scene, parsed.steps);
      const v = validateScene(next);
      if (!v.ok) {
        return json({ ok: false, error: `AI steps failed validation: ${v.errors.slice(0, 6).join("; ")}`, errors: v.errors }, 502);
      }
      const save = String(q.get("save") || "1") !== "0";
      let saved = { errors: [] as string[], warnings: [] as string[] };
      if (save) {
        saved = writeSceneFile(projectDirOf(id), next);
        if (saved.errors.length) return json({ ok: false, error: saved.errors.join("; "), errors: saved.errors }, 400);
      }
      return json({
        ok: true, mode, steps: next.steps.length, rows: rows.length - 1,
        saved, warnings: v.warnings, scene: next,
      });
    }
    if (route === "scene-template" && req.method === "GET") {
      return json({ ok: true, scene: defaultScene(String(q.get("name") || "demo")) });
    }

    if (route === "record" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const composeDefault = featureGet("record.composeOnFinish") !== false;
      const viewport = parseViewport(body.viewport);
      if (body.viewport !== undefined && !viewport) return json({ ok: false, error: "viewport must be {width:200..3840,height:200..2160,deviceScaleFactor?:1..4}" }, 400);
      const display = parseDisplay(body.display);
      if (body.display !== undefined && body.display !== "" && !display) return json({ ok: false, error: "display must be host|vnc|vnc:<number>" }, 400);
      if (body.language !== undefined && !isLanguageId(body.language)) return json({ ok: false, error: "language must be a BCP-47 tag (e.g. en-US)" }, 400);
      const language = body.language === undefined ? undefined : normalizeLanguage(body.language);
      const genConcurrency = body.genConcurrency === undefined ? undefined : Math.max(1, Math.min(4, Number(body.genConcurrency) || 1));
      if (body.genConcurrency !== undefined && !Number.isFinite(Number(body.genConcurrency))) return json({ ok: false, error: "genConcurrency must be 1..4" }, 400);
      const setupCleanup = parseSetupCleanup(body.setupCleanup);
      if (body.setupCleanup !== undefined && body.setupCleanup !== "" && !setupCleanup) return json({ ok: false, error: "setupCleanup must be default|always|never" }, 400);
      const checks = parseChecksMode(body.checks);
      if (body.checks !== undefined && body.checks !== "" && checks === null) return json({ ok: false, error: "checks must be on|off" }, 400);
      // variant scene file (any *.json inside the project dir; resolveSceneFile validates downstream)
      const sceneFile = typeof body.sceneFile === "string" && body.sceneFile ? body.sceneFile : undefined;
      const r = startRecord(id, { compose: body.compose === undefined ? composeDefault : body.compose === true, mode: "record", viewport: viewport || undefined, display: display || undefined, language, setupCleanup: setupCleanup || undefined, checks: checks || undefined, genConcurrency, ...(sceneFile ? { sceneFile } : {}), ...(sessionId ? { sessionId } : {}) });
      return json(r, r.ok ? 202 : 400);
    }
    if (route === "live" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      // live: headed main window + caption-bar window; compose=true additionally archives video
      const viewport = parseViewport(body.viewport);
      if (body.viewport !== undefined && !viewport) return json({ ok: false, error: "viewport must be {width:200..3840,height:200..2160,deviceScaleFactor?:1..4}" }, 400);
      const display = parseDisplay(body.display);
      if (body.display !== undefined && body.display !== "" && !display) return json({ ok: false, error: "display must be host|vnc|vnc:<number>" }, 400);
      if (body.language !== undefined && !isLanguageId(body.language)) return json({ ok: false, error: "language must be a BCP-47 tag (e.g. en-US)" }, 400);
      const language = body.language === undefined ? undefined : normalizeLanguage(body.language);
      const setupCleanupLive = parseSetupCleanup(body.setupCleanup);
      if (body.setupCleanup !== undefined && body.setupCleanup !== "" && !setupCleanupLive) return json({ ok: false, error: "setupCleanup must be default|always|never" }, 400);
      const checksLive = parseChecksMode(body.checks);
      if (body.checks !== undefined && body.checks !== "" && checksLive === null) return json({ ok: false, error: "checks must be on|off" }, 400);
      const sceneFileLive = typeof body.sceneFile === "string" && body.sceneFile ? body.sceneFile : undefined;
      const r = startRecord(id, { compose: body.compose === true, mode: "live", viewport: viewport || undefined, display: display || undefined, language, setupCleanup: setupCleanupLive || undefined, checks: checksLive || undefined, ...(sceneFileLive ? { sceneFile: sceneFileLive } : {}), ...(sessionId ? { sessionId } : {}) });
      return json(r, r.ok ? 202 : 400);
    }
    if (route === "dryrun" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const until = body.until === undefined ? undefined : Math.max(0, Math.round(Number(body.until)));
      const viewport = parseViewport(body.viewport);
      if (body.viewport !== undefined && !viewport) return json({ ok: false, error: "viewport must be {width:200..3840,height:200..2160,deviceScaleFactor?:1..4}" }, 400);
      const display = parseDisplay(body.display);
      if (body.display !== undefined && body.display !== "" && !display) return json({ ok: false, error: "display must be host|vnc|vnc:<number>" }, 400);
      if (body.language !== undefined && !isLanguageId(body.language)) return json({ ok: false, error: "language must be a BCP-47 tag (e.g. en-US)" }, 400);
      const language = body.language === undefined ? undefined : normalizeLanguage(body.language);
      const setupCleanupCheck = parseSetupCleanup(body.setupCleanup);
      if (body.setupCleanup !== undefined && body.setupCleanup !== "" && !setupCleanupCheck) return json({ ok: false, error: "setupCleanup must be default|always|never" }, 400);
      const checksCheck = parseChecksMode(body.checks);
      if (body.checks !== undefined && body.checks !== "" && checksCheck === null) return json({ ok: false, error: "checks must be on|off" }, 400);
      const sceneFileCheck = typeof body.sceneFile === "string" && body.sceneFile ? body.sceneFile : undefined;
      const r = startRecord(id, { compose: false, mode: "check", until, viewport: viewport || undefined, display: display || undefined, language, setupCleanup: setupCleanupCheck || undefined, checks: checksCheck || undefined, ...(sceneFileCheck ? { sceneFile: sceneFileCheck } : {}), ...(sessionId ? { sessionId } : {}) });
      return json(r, r.ok ? 202 : 400);
    }
    if (route === "decide-answer" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      if (!("value" in body)) return json({ ok: false, error: "value required" }, 400);
      const okAns = answerDecision(id, body.value);
      return json({ ok: okAns }, okAns ? 200 : 409);
    }
    if (route === "compose" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const r = startCompose(id, body.run ? String(body.run) : undefined, { resynth: body.resynth === true, ...(sessionId ? { sessionId } : {}) });
      return json(r, r.ok ? 202 : 400);
    }
    if (route === "clip" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      if (hasRunningJob(id)) return json({ ok: false, error: "project has a running job — wait for it to finish" }, 409);
      const format = body.format === "gif" ? "gif" : "mp4";
      const r = await clipRun(id, body.run ? String(body.run) : undefined, Number(body.from) || 0, Number(body.to) || 0, format, Number(body.crf) || 21);
      return json(r, r.ok ? 200 : 400);
    }
    if (route === "record-all" && req.method === "POST") {
      const body = await readBody(req);
      const composeDefault = featureGet("record.composeOnFinish") !== false;
      const mode = body.mode === "check" ? "check" : "record";
      const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const results = startAll(body.compose === undefined ? (mode === "record" && composeDefault) : body.compose === true, mode, body.workspace ? String(body.workspace) : undefined, sessionId);
      return json({ ok: results.some((r) => r.ok), results }, 202);
    }
    if (route === "interaction-answer" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const r = answerInteraction(id, {
        id: body.id ? String(body.id) : undefined,
        approved: body.approved !== false,
        value: body.value,
      });
      return json(r, r.ok ? 200 : 409);
    }
    if (route === "interactions/pending" && req.method === "GET") {
      return json({ ok: true, pending: listPendingInteractions() });
    }
    if (route === "queue/clear" && req.method === "POST") {
      const body = await readBody(req);
      const removed = clearQueue(body.project ? String(body.project) : undefined);
      return json({ ok: true, removed, queue: getQueue() });
    }
    if (route === "cancel" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      return json({ ok: cancelJob(id) });
    }
    if (route === "control" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const step = body.step === undefined ? undefined : Number(body.step);
      const r = controlJob(id, String(body.action || ""), step);
      return json(r, r.ok ? 200 : 409);
    }

    if (route === "status" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const job = getJob(id);
      return json({ ok: true, job, runs: listRuns(projectDirOf(id)), queue: getQueue() });
    }
    if (route === "runs" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      return json({ ok: true, runs: listRuns(projectDirOf(id)) });
    }

    if (route === "projects/assets" && req.method === "POST") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const declared = Number(req.headers.get("content-length") || 0);
      if (declared > ASSET_MAX_BYTES) return json({ ok: false, error: "asset exceeds 250MB" }, 413);
      const buf = Buffer.from(await req.arrayBuffer());
      try { return json({ ok: true, ...saveProjectAsset(projectDirOf(id), String(q.get("name") || "asset"), buf) }); }
      catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/assets" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      try {
        const dir = projectDirOf(id);
        let scene: unknown = null;
        try { scene = readSceneFile(dir); } catch { /* no scene yet */ }
        return json({ ok: true, assets: listProjectAssets(dir, scene) });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/asset" && req.method === "GET") {
      const id = String(q.get("project") || "");
      const rel = String(q.get("path") || "");
      if (!id || !rel) return json({ ok: false, error: "project/path required" }, 400);
      const abs = resolveProjectAssetRead(projectDirOf(id), rel);
      if (!abs) return json({ ok: false, error: "asset not found" }, 404);
      return serveFile(abs, req);
    }
    if (route === "projects/asset-thumb" && req.method === "GET") {
      const id = String(q.get("project") || "");
      const rel = String(q.get("path") || "");
      if (!id || !rel) return json({ ok: false, error: "project/path required" }, 400);
      try {
        const abs = await renderAssetThumb(projectDirOf(id), rel, cacheDir, Number(q.get("w") || 320));
        return serveFile(abs, req);
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 404); }
    }
    if (route === "projects/assets/replace" && req.method === "POST") {
      const id = String(q.get("project") || "");
      const rel = String(q.get("path") || "");
      if (!id || !rel) return json({ ok: false, error: "project/path required" }, 400);
      const declared = Number(req.headers.get("content-length") || 0);
      if (declared > ASSET_MAX_BYTES) return json({ ok: false, error: "asset exceeds 250MB" }, 413);
      const buf = Buffer.from(await req.arrayBuffer());
      try { return json({ ok: true, ...replaceProjectAsset(projectDirOf(id), rel, buf) }); }
      catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/assets/trim" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const rel = String(body.path || "");
      if (!id || !rel) return json({ ok: false, error: "project/path required" }, 400);
      try {
        const out = await trimProjectAsset(projectDirOf(id), rel, Number(body.startMs || 0), Number(body.endMs || 0), body.name ? String(body.name) : undefined);
        return json({ ok: true, ...out });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/assets/delete" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      const rel = String(body.path || "");
      if (!id || !rel) return json({ ok: false, error: "project/path required" }, 400);
      try {
        const dir = projectDirOf(id);
        const scene = body.scene && typeof body.scene === "object" ? body.scene : (() => { try { return readSceneFile(dir); } catch { return null; } })();
        const refs = assetUsageByStep(scene).get(String(rel).replace(/\\/g, "/")) || [];
        if (refs.length && body.force !== true) {
          return json({ ok: false, error: `asset is referenced by step ${refs.map((i) => i + 1).join(", ")}`, refs }, 409);
        }
        return json({ ok: true, ...(await deleteProjectAsset(dir, rel)) });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/resolved/apply" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.project || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const projectDir = projectDirOf(id);
      const run = String(body.run || "") || (listRuns(projectDir)[0]?.runId || "");
      const runDir = run ? resolveRunDir(projectDir, run) : null;
      if (!runDir) return json({ ok: false, error: "run not found" }, 404);
      const planFile = join(runDir, "plan-resolved.json");
      const file = existsSync(planFile) ? planFile : join(runDir, "resolved-steps.json");
      if (!existsSync(file)) return json({ ok: false, error: "resolved-steps.json missing" }, 404);
      try {
        const resolved = JSON.parse(readFileSync(file, "utf8"));
        const next = applyResolvedToScene(readSceneFile(projectDir) as DemoScene, resolved);
        const saved = writeSceneFile(projectDir, next);
        return json({ ok: true, run, scene: readSceneFile(projectDir), warnings: saved.warnings });
      } catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "projects/resolved" && req.method === "GET") {
      const id = String(q.get("project") || "");
      if (!id) return json({ ok: false, error: "project required" }, 400);
      const projectDir = projectDirOf(id);
      const run = String(q.get("run") || "") || (listRuns(projectDir)[0]?.runId || "");
      const runDir = run ? resolveRunDir(projectDir, run) : null;
      if (!runDir) return json({ ok: false, error: "run not found" }, 404);
      const planFile = join(runDir, "plan-resolved.json");
      const file = existsSync(planFile) ? planFile : join(runDir, "resolved-steps.json");
      if (!existsSync(file)) return json({ ok: false, error: "resolved-steps.json missing" }, 404);
      try { return json({ ok: true, run, source: existsSync(planFile) ? "plan" : "runtime", resolved: JSON.parse(readFileSync(file, "utf8")) }); }
      catch (e) { return json({ ok: false, error: String((e as Error).message || e) }, 400); }
    }
    if (route === "artifact" && req.method === "GET") {
      const id = String(q.get("project") || "");
      const run = String(q.get("run") || "");
      const file = String(q.get("file") || "");
      if (!id || !run || !file) return json({ ok: false, error: "project/run/file required" }, 400);
      if (!ARTIFACT_RE.test(file)) return json({ ok: false, error: `file not whitelisted: ${file}` }, 400);
      const runDir = resolveRunDir(projectDirOf(id), run);
      if (!runDir) return json({ ok: false, error: "run not found" }, 404);
      const abs = join(runDir, file);
      if (!existsSync(abs)) return json({ ok: false, error: "artifact not found" }, 404);
      return serveFile(abs, req);
    }

    if (route === "tts-voices" && req.method === "GET") {
      const bin = (featureGet("tts.bin") as string) || undefined;
      let engine = String(q.get("engine") || "").trim() || undefined;
      let baseUrl = String(q.get("baseUrl") || "").trim() || undefined;
      let model = String(q.get("model") || "").trim() || undefined;
      const project = String(q.get("project") || "");
      if (project) {
        try {
          const scene = readSceneFile(projectDirOf(project)) as { tts?: { engine?: string; baseUrl?: string; model?: string; voices?: string[] } };
          engine = engine || scene.tts?.engine;
          baseUrl = baseUrl || scene.tts?.baseUrl;
          model = model || scene.tts?.model;
          const voices = await listVoices({ engine, baseUrl, model, voices: scene.tts?.voices, edgeBin: bin });
          return json({ ok: true, voices, engine: engine || "edge" });
        } catch { /* fall through to query params only */ }
      }
      const voices = await listVoices({ engine, baseUrl, model, edgeBin: bin });
      return json({ ok: true, voices, engine: engine || "edge" });
    }
    if (route === "tts/local-status" && req.method === "GET") {
      const baseUrl = String(q.get("baseUrl") || "").trim() || LOCAL_DEFAULT_BASE;
      return json({ ok: true, baseUrl, ...(await probeLocalTts(baseUrl)) });
    }
    if (route === "tts-probe" && req.method === "POST") {
      const body = await readBody(req);
      const text = String(body.text || "").trim();
      if (!text) return json({ ok: false, error: "text required" }, 400);
      const bin = (featureGet("tts.bin") as string) || undefined;
      const r = await synthNarration(text, {
        cacheDir: join(cacheDir, "video-studio", "tts"),
        outPath: join(cacheDir, "video-studio", "tts", "probe-latest.mp3"),
        voice: String(body.voice || "zh-CN-XiaoxiaoNeural"),
        rate: String(body.rate || "+0%"),
        pitch: String(body.pitch || "+0Hz"),
        engine: String(body.engine || "edge"),
        lang: body.lang ? String(body.lang) : undefined,
        baseUrl: body.baseUrl ? String(body.baseUrl) : undefined,
        model: body.model ? String(body.model) : undefined,
        apiKeyEnv: body.apiKeyEnv ? String(body.apiKeyEnv) : undefined,
        edgeBin: bin,
      });
      return json({ ok: true, durMs: r.durMs, cached: r.cached, bytes: r.bytes, engine: r.engine });
    }

    return json({ ok: false, error: "not found" }, 404);
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message || e) }, 400);
  }
}

// ── extension definition ─────────────────────────────────────────────────────

const ext = {
  id: "aiti-video-studio",
  name: "Video Studio",
  icon: "icon.svg",
  client: "dist/aiti-video-studio-client.mjs",
  ai: {
    manage: true,
    intro: "Video Studio: AI-authored scene.json scripts → deterministic Playwright replay with CDP jpeg-stitch capture (cursor ring, typed overlays/blocks, spotlight/focus-ring/confetti, camera moves, transitions, speed ramp, frame polish) → edge-tts or OpenAI-compatible narration → ffmpeg mix + burned subtitles + chapters + extra formats (9:16/1:1/GIF). Zero AI at runtime; dryrun probes selectors; compose re-renders export settings without re-recording.",
    skills: "skills",
  },
  features: [
    { id: "panel.toolbar", label: "Toolbar button", type: "boolean", default: true, description: "Show the Video Studio toolbar button (refresh the page after toggling)" },
    { id: "tts.bin", label: "edge-tts binary path", type: "string", default: "", description: "Custom edge-tts executable (empty = auto-probe PATH / ~/.local/bin / pipx)" },
    { id: "record.composeOnFinish", label: "Compose after record", type: "boolean", default: true, description: "Automatically compose final.mp4 after a successful recording" },
    { id: "jobs.maxConcurrent", label: "Max concurrent jobs", type: "string", value: "2", description: "How many record/compose jobs may run at once (1..4). Extra record-all projects stay queued." },
    { id: "ai.model", label: "AI decision model chain", type: "string", value: "opencode-go/hy4-flash-free,deepseek/deepseek-flash,ark-agent-cn/deepseek-v4-pro-ga-260813", placeholder: "provider/modelId, provider/modelId, …", description: "Decision/fix model fallback chain — comma-separated provider/modelId tried in order (first that answers wins); empty = host default model" },
    { id: "ai.tools.enabled", label: "AI tools in decision/fix", type: "boolean", default: true, description: "Let ai-decide / ai-fix call tools (read the page, drive Playwright/CDP, desktop input) before answering" },
    { id: "ai.tools.mutations", label: "AI tools may change the page", type: "boolean", default: true, description: "Allow mutating tools (click/type/press/scroll, desktop input). Off = read-only diagnostics" },
    { id: "ai.tools.maxCalls", label: "AI tool call limit", type: "string", value: "8", description: "Maximum tool rounds per decision/fix (1..16). The loop also stops after 90s or 2 consecutive tool errors." },
    { id: "ai.tools.allowAnyCdp", label: "AI may call any CDP method", type: "boolean", default: false, description: "Risky: lift the cdp.send allowlist. Browser/Target/Network domains stay blocked." },
    { id: "ai.tools.vision", label: "Send screenshots to the AI", type: "boolean", default: false, description: "Attach the decision/repair screenshot (and any page.screenshot the model takes) as an image part. Needs a vision-capable model." },
    { id: "ai.diagnostics", label: "Include console/network diagnostics", type: "boolean", default: true, description: "Attach the console/pageerror tail and failed requests to the decision/repair evidence. Turn off for very noisy pages." },
    { id: "ai.sceneAsk.mode", label: "@ scene ask send mode", type: "string", value: "send", placeholder: "send|draft", description: "send = send the quoted scene context straight to the pinned session; draft = fill the composer instead (never auto-send)" },
    { id: "ai.sceneAsk.pinned", label: "@ scene asks target the pinned session", type: "boolean", default: true, description: "Per-project pinned chat session for @ scene asks (first use pins one: pick or create). Off = legacy behavior: send to the currently open session." },
    { id: "ai.sceneAsk.steer", label: "@ scene asks steer the running turn", type: "boolean", default: false, description: "When the pinned session is mid-turn, inject the @ ask immediately (steer) instead of queueing it as a follow-up. Risky: it can cut the previous scene-edit task short." },
    { id: "transcribe.notify", label: "Toast on attachment transcription", type: "boolean", default: true, description: "Show a toast when an audio/video chat attachment has been auto-transcribed (sidecar .transcript.md/.srt next to the file)" },
    { id: "transcribe.allowAnyPath", label: "Transcribe any path (risky)", type: "boolean", default: false, description: "Lift the transcription path allowlist (.pi-attachments dirs + video-studio workspaces) and accept any readable file path" },
  ],
  ui: {
    pages: [],
    rightFileDock: [],
    sidebarExplorerDock: [],
    toolbar: [{ id: "aiti-video-studio-open", label: "i18n:vs.app.label", title: "i18n:vs.app.title", icon: "icons/film.svg" }],
    i18n: {
      en: {
        "ext.displayName": "Video Studio",
        "feat.panel.toolbar": "Toolbar button",
        "vs.app.label": "Video Studio",
        "vs.app.title": "Video Studio — scene → record → narrate → compose",
        "vs.newProject": "New project name:",
        "vs.save": "Save",
        "vs.transcribe.toast.done": "Transcribed {name} → {out}",
        "vs.transcribe.toast.failed": "Transcription failed for {name}: {error}",
        "vs.transcribe.toast.started": "Transcribing {name}…",
      },
      "zh-CN": {
        "ext.displayName": "视频工作室",
        "feat.panel.toolbar": "工具条按钮",
        "vs.app.label": "视频工作室",
        "vs.app.title": "视频工作室 — 场景 → 录制 → 旁白 → 合成",
        "vs.newProject": "新工程名称：",
        "vs.save": "保存",
        "vs.transcribe.toast.done": "已转写 {name} → {out}",
        "vs.transcribe.toast.failed": "{name} 转写失败：{error}",
        "vs.transcribe.toast.started": "正在转写 {name}…",
      },
    },
  },
  server: {
    startup(ctx: any) {
      servicesCtx = ctx?.services ?? null;
      setTtsServiceRegistry(ctx?.services);
      // Host image generation (pi-web L1). Absent on older hosts → registry only.
      setCoreImageApi(ctx?.core?.generateImages
        ? { listImageModels: ctx.core.listImageModels?.bind(ctx.core), generateImages: ctx.core.generateImages.bind(ctx.core) }
        : null);
      stateDir = (ctx?.stateDir as string) || (ctx?.configDir ? join(ctx.configDir, "state") : "");
      extConfigDir = String(ctx?.configDir || "");
      cacheDir = (ctx?.cacheDir as string) || (ctx?.configDir ? join(ctx.configDir, "cache") : "");
      extDir = (ctx?.dir as string) || "";
      ffmpegRoot = process.env.AITI_FFMPEG_CACHE || (cacheDir ? join(cacheDir, "video-studio", "ffmpeg") : "");
      if (ffmpegRoot) setBinaryCacheRoot(ffmpegRoot);
      featureGet = (fid: string) => {
        try { return ctx?.features?.get?.(fid); } catch { return undefined; }
      };
      invokeAI = typeof ctx?.invokeAI === "function"
        ? (params) => ctx.invokeAI({ ...params, caller: params.caller || "aiti-video-studio/script-patch" })
        : null;
      if (!stateDir) console.warn("[aiti-video-studio] no stateDir resolved — projects API will fail");
      try { initWorkspaces({ configDir: String(ctx?.configDir || join(stateDir, "..")), stateDir }); }
      catch (e) { console.warn("[aiti-video-studio] initWorkspaces failed:", e); }
      // Cross-extension ASR facade: aiti-ai-input owns the engine/credentials; we only
      // segment audio against the video timeline. Absent → local venv fallback.
      // Lazy lookup: aiti-ai-input may start after this extension.
      hostServices = ctx?.services ?? null;
      const asrService = () => {
        try { return hostServices?.get?.("aiti-ai-input.asr") || null; } catch { return null; }
      };
      // External-media transcription (server/transcribe.ts): same ASR facade + a
      // path allowlist lifted only by the transcribe.allowAnyPath feature.
      setTranscribeRuntime({
        asrService,
        publish,
        allowAnyPath: () => {
          try { return featureGet("transcribe.allowAnyPath") === true; } catch { return false; }
        },
      });
      // Cross-extension service: bridge MCP face (aiti-devtools maps these tools into
      // the bridge's extraTools; any agent connected to the bridge can call them).
      // Re-provide covers reload; absent services host → tools simply never appear.
      try {
        const svc = buildTranscribeService();
        ctx?.services?.provide?.("aiti-video-studio.transcribe", {
          version: svc.version,
          tools: () => svc.tools(),
          call: (name: string, args: Record<string, unknown>) => svc.call(name, args),
        });
      } catch (e) { console.warn("[aiti-video-studio] provide transcribe service failed:", (e as Error)?.message || e); }
      initJobs({
        stateDir,
        cacheDir,
        extDir,
        configDir: extConfigDir,
        // cross-extension user polyphone mappings (speek owns the editing UI):
        // extConfigDir = <dataRoot>/aiti-video-studio/config → dataRoot is two levels up
        sharedPolyphoneRulesFile: extConfigDir
          ? join(dirname(dirname(extConfigDir)), "aiti-ai-speek", "config", "polyphone-rules.json")
          : undefined,
        // shared narration cache with aiti-ai-speek (speek owns GC: 30d TTL + 1GB LRU)
        speekCacheDir: extConfigDir
          ? join(dirname(dirname(extConfigDir)), "aiti-ai-speek", "cache", "tts-cache")
          : undefined,
        asrService,
        publish,
        feature: featureGet,
        invokeAI: ctx?.invokeAI
          ? (params) => ctx.invokeAI({ ...params, caller: params.caller || "aiti-video-studio" })
          : undefined,
      });
      let asrSvcProbe = "unavailable";
      try {
        const probe = ctx?.services?.get?.("aiti-ai-input.asr");
        asrSvcProbe = probe ? `yes(${typeof probe?.transcribe === "function" ? "transcribe" : "no-transcribe"})` : "missing";
      } catch (e) { asrSvcProbe = `error:${String((e as Error)?.message || e).slice(0, 40)}`; }
      // scene.json external-edit watch (event frames on "aiti-video-studio:scene")
      initSceneWatch({ publish: (topic, frame) => publish(topic, frame as unknown as Record<string, unknown>) });
      console.log(`[aiti-video-studio] ready · stateDir=${stateDir} · invokeAI=${ctx?.invokeAI ? "yes" : "no"} · asrService=${asrSvcProbe} · imageApi=${typeof (ctx?.core as { generateImages?: unknown })?.generateImages === "function" ? "yes" : "no"}`);
    },
    shutdown() {
      cancelAll();
      shutdownSceneWatch();
      servicesCtx = null;
    },
    api(req: Request, ctx: any) {
      return handleApi(req, ctx?.path || [], ctx?.searchParams || new URLSearchParams(), cfgDir(ctx));
    },

    agent: {
      // AI-side tool surface (plan §4.6): authoring + pipeline control + decision fallback.
      agentTools(info: { sessionId?: string; cwd?: string }) {
        const sessionId = info?.sessionId;
        const t = (name: string, description: string, properties: Record<string, unknown>, execute: (params: any) => Promise<string>) => ({
          name, label: name, description,
          parameters: { type: "object", properties },
          async execute(_id: string, params: any) {
            try {
              return { content: [{ type: "text", text: await execute(params || {}) }] };
            } catch (e) {
              return { content: [{ type: "text", text: `error: ${String((e as Error)?.message || e)}` }], isError: true };
            }
          },
        });
        const prj = (p: unknown) => String(p || "");
        return [
          t("video_project_list", "List aiti-video-studio workspaces/projects and environment health (binaries, running jobs). No params.", {},
            async () => JSON.stringify({ projects: projectRows(), running: (() => { const out: any[] = []; for (const p of projectRows()) { const j = getJob(p.id); if (j && j.state !== "done" && j.state !== "error") out.push({ projectId: p.id, runId: j.runId, state: j.state, mode: j.mode }); } return out; })() })),
          t("video_project_create", "Create a demo project (writes a default scene template to edit). Params name, workspace? (workspace id; default managed), pacingPreset? (natural|relaxed|compact), language? (BCP-47, e.g. en-US).", { name: { type: "string" }, workspace: { type: "string" }, pacingPreset: { type: "string" }, language: { type: "string" } },
            async (p) => { const name = prj(p.name); if (!name) return "error: name required"; const raw = (p as any).pacingPreset; if (raw !== undefined && !["natural", "relaxed", "compact", "normal", "tight"].includes(String(raw))) return "error: pacingPreset must be natural|relaxed|compact"; const lang = (p as any).language; if (lang !== undefined && !isLanguageId(lang)) return "error: language must be BCP-47"; const ws = getWorkspace(prj(p.workspace) || "managed"); if (!ws || !ws.available) return "error: workspace not available"; const r = createProjectAt(ws.path, name, normalizePacingPreset(raw), normalizeLanguage(lang, DEFAULT_BASE_LANGUAGE)); return JSON.stringify({ ok: true, id: ws.id === "managed" ? r.id : `${ws.id}/${r.id}`, projectId: r.id, workspaceId: ws.id }); }),
          t("video_scene_get", "Read a project's scene.json with validation result. Params project.", { project: { type: "string" } },
            async (p) => { const id = prj(p.project); const raw = readSceneFile(projectDirOf(id)); const v = validateScene(raw); return JSON.stringify({ scene: raw, valid: v.ok, errors: v.errors, warnings: v.warnings }); }),
          t("video_scene_save", "Validate + save a project's scene.json (full scene object required; see the video-authoring skill for schema). Params project, scene.", { project: { type: "string" }, scene: { type: "object" } },
            async (p) => { const id = prj(p.project); const saved = writeSceneFile(projectDirOf(id), p.scene); return JSON.stringify({ ok: true, warnings: saved.warnings }); }),
          t("video_dryrun", "Start a check-mode run (no video/narration; probes every step incl. selectors). Params project, display? (host|vnc), language? (BCP-47). Watch progress with video_status.", { project: { type: "string" }, display: { type: "string" }, language: { type: "string" } },
            async (p) => { const display = parseDisplay(p.display); if (p.display !== undefined && !display) return "error: invalid display"; const lang = (p as any).language; if (lang !== undefined && !isLanguageId(lang)) return "error: invalid language"; const r = startRecord(prj(p.project), { compose: false, mode: "check", display: display || undefined, language: lang === undefined ? undefined : normalizeLanguage(lang), ...(sessionId ? { sessionId } : {}) }); return JSON.stringify(r); }),
          t("video_record", "Start the full pipeline: tts → Playwright replay (jpeg-stitch capture, cursor/overlays/fx) → stitch → compose (final.mp4 + srt/vtt/report + extra formats). Params project, compose? (default true), viewport? ({width,height}), display? (host|vnc), language? (BCP-47).", { project: { type: "string" }, compose: { type: "boolean" }, viewport: { type: "object" }, display: { type: "string" }, language: { type: "string" } },
            async (p) => { const composeDefault = featureGet("record.composeOnFinish") !== false; const vp = parseViewport(p.viewport); if (p.viewport !== undefined && !vp) return "error: invalid viewport"; const display = parseDisplay(p.display); if (p.display !== undefined && !display) return "error: invalid display"; const lang = (p as any).language; if (lang !== undefined && !isLanguageId(lang)) return "error: invalid language"; const r = startRecord(prj(p.project), { compose: p.compose === undefined ? composeDefault : p.compose === true, mode: "record", viewport: vp || undefined, display: display || undefined, language: lang === undefined ? undefined : normalizeLanguage(lang), ...(sessionId ? { sessionId } : {}) }); return JSON.stringify(r); }),
          t("video_record_all", "Start the record pipeline for every project (batch). Param compose? (default true).", { compose: { type: "boolean" } },
            async (p) => JSON.stringify(startAll(p.compose === undefined ? true : p.compose === true, "record", undefined, sessionId))),
          t("video_compose", "Re-compose an existing run's final.mp4/srt from its timeline. Params project, run? (default latest), resynth? (true = regenerate narration from the current scene text, keep the recording).", { project: { type: "string" }, run: { type: "string" }, resynth: { type: "boolean" } },
            async (p) => JSON.stringify(startCompose(prj(p.project), p.run ? String(p.run) : undefined, { resynth: p.resynth === true, ...(sessionId ? { sessionId } : {}) }))),
          t("video_clip", "Cut a clip or GIF from a composed run (final.mp4). Params project, run?, from (ms), to (ms), format (mp4|gif).", { project: { type: "string" }, run: { type: "string" }, from: { type: "number" }, to: { type: "number" }, format: { type: "string" } },
            async (p) => JSON.stringify(await clipRun(prj(p.project), p.run ? String(p.run) : undefined, Number(p.from) || 0, Number(p.to) || 0, p.format === "gif" ? "gif" : "mp4"))),
          t("video_status", "Job snapshot (state/steps/warnings/pendingDecision) + runs list for a project. Params project.", { project: { type: "string" } },
            async (p) => { const id = prj(p.project); return JSON.stringify({ job: getJob(id), runs: listRuns(projectDirOf(id)) }); }),
          t("video_artifacts", "Read a run artifact as text (timeline.json/meta.json/status.json/runner-job.json/final.srt/final.vtt/report.md/chapters.txt) or list runs when file omitted. Params project, run?, file?.", { project: { type: "string" }, run: { type: "string" }, file: { type: "string" } },
            async (p) => {
              const id = prj(p.project);
              const runDir = resolveRunDir(projectDirOf(id), String(p.run || "")) || resolveRunDir(projectDirOf(id), listRuns(projectDirOf(id))[0]?.runId || "");
              if (!runDir) return "error: run not found";
              const file = String(p.file || "");
              if (!file) return JSON.stringify(listRuns(projectDirOf(id)));
              if (!/^(final\.srt|final\.vtt|report\.md|chapters\.txt|timeline\.json|meta\.json|status\.json|runner-job\.json)$/.test(file)) return `error: file not readable as text: ${file}`;
              return readFileSync(join(runDir, file), "utf8");
            }),
          t("video_transcribe", "Transcribe an audio/video file into subtitles + text (chat attachments like @.pi-attachments/*.mp3|wav|mp4|mov cannot be read by `read` — use this). Writes sidecar artifacts (.transcript.md/.srt/.vtt/.segments.json next to the source) and returns the full transcript. Params file (absolute path), language? (BC-47 hint), context? (expected-content hint/hotwords), engine? (service=aiti-ai-input facade | local=offline venv | cloud=glm-asr | mock), outDir?.", { file: { type: "string" }, language: { type: "string" }, context: { type: "string" }, engine: { type: "string" }, outDir: { type: "string" } },
            async (p) => {
              const started = startTranscribeTask({
                file: String(p.file || ""),
                language: p.language === undefined ? undefined : String(p.language),
                context: p.context === undefined ? undefined : String(p.context),
                engine: p.engine === undefined ? undefined : (p.engine as never),
                outDir: p.outDir === undefined ? undefined : String(p.outDir),
              });
              if (!started.ok) return `error: ${started.error}`;
              let task;
              try { task = await waitForTranscribeTask(started.taskId); }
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
            }),
          t("video_decide_answer", "Answer a pending ai-decide decision point for a project (ask-human fallback; check video_status pendingDecision first). Params project, value.", { project: { type: "string" }, value: { type: ["string", "number", "boolean", "object"] } },
            async (p) => { const okAns = answerDecision(prj(p.project), p.value); return JSON.stringify({ ok: okAns }); }),
          t("video_script_patch", "Ask AI for a unified diff to a project-local script. Params project, path, instruction, apply? (default false; true writes and invalidates trust).", { project: { type: "string" }, path: { type: "string" }, instruction: { type: "string" }, apply: { type: "boolean" } },
            async (p) => { if (!invokeAI) return "error: AI channel unavailable"; const dir = projectDirOf(prj(p.project)); const file = readProjectScript(dir, prj(p.path)); const answer = await invokeAI({ system: "You patch project-local Playwright/JavaScript modules. Return ONLY a unified diff (---/+++/@@).", messages: [{ role: "user", content: `File: ${prj(p.path)}\nInstruction: ${prj(p.instruction)}\n\n${file.content}\n\nReturn only the unified diff.` }], maxTokens: 4000, temperature: 0.1, caller: "aiti-video-studio/script-patch" }); const patch = extractUnifiedPatch(answer.text || ""); const next = applyScriptPatch(file.content, patch); if (p.apply === true) writeProjectScript(dir, prj(p.path), next); return JSON.stringify({ ok: true, path: prj(p.path), patch, applied: p.apply === true, trust: getScriptTrust(dir) }); }),
          t("video_control", "Control a running LIVE presentation: action=pause|resume|skip|jump; step (0-based) for jump. Record mode is deterministic and does not accept these controls. Params project, action, step?.", { project: { type: "string" }, action: { type: "string" }, step: { type: "number" } },
            async (p) => { const id = prj(p.project); const action = String(p.action || ""); const step = p.step === undefined ? undefined : Number(p.step); if (!Number.isInteger(step as number) && step !== undefined) return "error: step must be an integer"; const r = controlJob(id, action, step as number | undefined); return JSON.stringify(r); }),
          t("video_answer_interaction", "Answer a pending user-confirm interaction (human click in the demo): approved? (false = cancel) and value? for input/choose kinds. Params project, approved?, value?.", { project: { type: "string" }, approved: { type: "boolean" }, value: { type: ["string", "number", "boolean", "object"] } },
            async (p) => JSON.stringify(answerInteraction(prj(p.project), { approved: p.approved !== false, value: p.value }))),
        ];
      },
    },
  },
} as any;

export default ext;
