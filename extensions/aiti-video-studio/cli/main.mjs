#!/usr/bin/env node
/** Standalone CLI shell around the extension's existing server pipeline. */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, usage } from "./args.mjs";
import { makeInvokeAI } from "./ai.mjs";
import { planScene } from "./plan.mjs";
import { initWorkspaces, addWorkspace, listAllProjects, listWorkspaces, removeWorkspace, requireProject } from "../server/workspaces.ts";
import { acquireProjectLock } from "./lock.mjs";
import { initJobs, startRecord, startCompose, answerInteraction, answerDecision, cancelJob, getJob } from "../server/jobs.ts";
import { hasEncoder, probeEnvironment, resolveBin, setBinaryCacheRoot, execFileP, spawnP } from "../server/tools.ts";
import { listVoices, probeLocalTts } from "../server/tts.ts";
import { materializeGeneratedSteps, submitZhipuVideo, queryZhipuVideo, transcribeVideoSubtitles, resolveGenerationRuntime } from "../server/generation.ts";
import { listVaultAliases } from "../server/vault.ts";
import { readSceneFile, writeSceneFile, listRuns } from "../server/store.ts";
import { readRegistry, writeRegistry, registryStatus, listRegistryModels, registryCredentialRows, setProviderVaultAlias } from "../server/generation-registry.ts";
import { validateScene } from "../server/scene.ts";
import { listProjectScripts, scriptsTreeHash, setScriptTrust } from "../server/scripts.ts";
import { resolveSharedRoot } from "../server/shared-root.ts";
import { listAudioDevices } from "../runner/platform-capture.mjs";
import { stopLeftoverServices } from "../runner/env-setup.mjs";
import { analyzePace, attachPaceContext, parseSrtCues } from "../server/pace.ts";
import { verifyVideo } from "../server/verify.ts";
import { analyzeAttackCandidates, analyzeBeatGrid, beatsCsv } from "../server/beat.ts";
import { dataRoot as hostDataRoot } from "@aiti-ai/ext-shared/paths";

const EXT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let cliDataRootOverride = "";
let cliAuto = false;
let sigintInstalled = false;

function rootDir() {
  return process.env.AITI_VS_DATA_ROOT || cliDataRootOverride || join(hostDataRoot(), "aiti-video-studio");
}

function init() {
  const root = rootDir();
  const stateDir = join(root, "state");
  const configDir = join(root, "config");
  const cacheDir = join(root, "cache");
  setBinaryCacheRoot(process.env.AITI_FFMPEG_CACHE || join(cacheDir, "video-studio", "ffmpeg"));
  initWorkspaces({ configDir, stateDir });
  return { root, stateDir, configDir, cacheDir };
}

function projectTarget(arg) {
  if (!arg) throw new Error("project directory or project key required");
  const abs = resolve(arg);
  if (existsSync(abs) && statSync(abs).isDirectory() && existsSync(join(abs, "scene.json"))) {
    const parent = dirname(abs);
    // Reuse a registered workspace; otherwise add it pinned for the duration of
    // this CLI job (pinned rows do not consume the three-slot unpinned limit).
    let ws = listWorkspaces().find((w) => w.path === parent);
    if (!ws) {
      ws = addWorkspace(parent, basename(parent), true, true);
      globalThis.__vsCliWorkspaceCleanup = ws.id;
    }
    return `${ws.id}/${basename(abs)}`;
  }
  const row = listAllProjects().find((p) => p.id === arg);
  if (row) return row.id;
  const byName = listAllProjects().filter((p) => p.name === arg);
  if (byName.length === 1) return byName[0].id;
  throw new Error(`project not found: ${arg} (expected a directory containing scene.json or a project key)`);
}

function human(text) { process.stderr.write(`${text}\n`); }

/** Resolve a project (latest or --run) or a standalone video file for analysis commands. */
function resolveMediaTarget(target, runArg) {
  const abs = resolve(String(target || ""));
  if (existsSync(abs) && statSync(abs).isFile()) return { video: abs, runDir: null, projectDir: null, runId: null, isFile: true };
  let dir;
  if (existsSync(abs) && statSync(abs).isDirectory() && existsSync(join(abs, "scene.json"))) dir = abs;
  else {
    const rows = listAllProjects();
    const row = rows.find((p) => p.id === target) || (rows.filter((p) => p.name === target).length === 1 ? rows.filter((p) => p.name === target)[0] : null);
    if (!row) throw new Error(`project or video file not found: ${target}`);
    dir = requireProject(row.id).dir;
  }
  const runs = listRuns(dir);
  if (!runs.length) throw new Error(`no runs in ${dir}`);
  const runId = runArg && runArg !== "latest" ? String(runArg) : runs[0].runId;
  const runDir = join(dir, "runs", runId);
  if (!existsSync(runDir)) throw new Error(`run not found: ${runId}`);
  const video = ["final.mp4", "composite.mp4", "raw.mp4", "raw.webm"].map((f) => join(runDir, f)).find((f) => existsSync(f));
  if (!video) throw new Error(`no video artifact in run ${runId}`);
  return { video, runDir, projectDir: dir, runId, isFile: false };
}

function finiteNumberArg(args, key, fallback) {
  if (args[key] === undefined) return fallback;
  const n = Number(args[key]);
  if (!Number.isFinite(n)) throw new Error(`--${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} must be a finite number`);
  return n;
}

function parseSizeArg(value) {
  if (!value) return undefined;
  const m = /^(\d+)x(\d+)$/i.exec(String(value).trim());
  if (!m) throw new Error("--size must be WIDTHxHEIGHT (e.g. 1920x1080)");
  return [Number(m[1]), Number(m[2])];
}

/**
 * Feature switches for the CLI. pi-web stores these per extension; the CLI has no
 * UI, so read them from AITI_VS_FEATURES (JSON object) — e.g.
 *   AITI_VS_FEATURES='{"ai.tools.mutations":false}' vs record ./demo
 * Unknown keys fall through to undefined (extension defaults apply).
 */
const CLI_FEATURES = (() => {
  try {
    const raw = process.env.AITI_VS_FEATURES;
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
})();
function cliFeature(id) { return CLI_FEATURES[id]; }
function jsonOut(obj) { process.stdout.write(`${JSON.stringify(obj)}\n`); }

async function ask(question, fallback = "") {
  if (cliAuto || !process.stdin.isTTY) return fallback;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return (await rl.question(question)).trim(); } finally { rl.close(); }
}

function printJob(job) {
  const state = job.state || "?";
  human(`[${job.mode}] ${job.projectId} ${job.runId || ""} → ${state}${job.error ? ` (${job.error})` : ""}`);
}

function onPending(projectId, event, opts) {
  const kind = event.pending;
  void (async () => {
    try {
      // The decision pipeline emits an initial pending event before it calls AI;
      // that is not a human prompt. Only a follow-up via:"human" (or no AI) is.
      if (kind === "decision" && (!event.via || event.via === "ai")) return;
      // ai-fix is handled by the AI tool loop when an AI channel is configured.
      if (kind === "fix" && globalThis.__vsCliHasAi) return;
      if (!process.stdin.isTTY && !opts.auto) {
        throw new Error(`interactive ${kind} requested; rerun with --auto for a non-TTY session${event.error ? ` (${event.error})` : ""}`);
      }
      if (kind === "interaction") {
        const i = event.interactionKind;
        let value;
        if (i === "choose" && Array.isArray(event.options)) {
          human(`? ${event.prompt}`);
          event.options.forEach((o, n) => human(`  ${n + 1}. ${o}`));
          const answer = await ask(`choose [1-${event.options.length}]: `, "1");
          const index = Math.max(0, Math.min(event.options.length - 1, (Number(answer) || 1) - 1));
          value = { index, label: event.options[index] };
        } else if (i === "input") {
          value = { text: await ask(`? ${event.prompt}: `, "") };
        } else {
          const answer = await ask(`? ${event.prompt} [y/N]: `, opts.auto ? "y" : "n");
          value = { approved: /^y(es)?$/i.test(answer) };
        }
        const r = answerInteraction(projectId, { id: event.id, approved: value.approved !== false, value });
        if (!r.ok) throw new Error(r.error || "interaction answer failed");
      } else if (kind === "decision") {
        const text = await ask(`decision: ${event.prompt}\n> `, "");
        answerDecision(projectId, text);
      } else if (kind === "fix") {
        // ai-fix is resolved by the AI channel (tool loop + patch); it only needs a
        // human when no --ai-url is configured.
        if (globalThis.__vsCliHasAi) return;
        throw new Error(`ai-fix requested but no --ai-url configured: ${event.error || ""}`);
      }
    } catch (e) {
      human(`[error] ${e?.message || e}`);
      process.exitCode = 1;
      try { cancelJob(projectId); } catch { /* already gone */ }
    }
  })();
}

export async function runCli(argv = process.argv.slice(2), options = {}) {
  cliDataRootOverride = typeof options?.dataRoot === "string" ? options.dataRoot : "";
  if (!sigintInstalled) {
    sigintInstalled = true;
    process.on("SIGINT", () => {
      try { cancelJob(globalThis.__vsCliProject || ""); } catch { /* none */ }
      process.exit(130);
    });
  }
  const args = parseArgs(argv);
  cliAuto = args.auto === true;
  if (args.version) {
    const pkg = JSON.parse(await import("node:fs/promises").then((m) => m.readFile(join(EXT_DIR, "package.json"), "utf8")));
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }
  if (args.help || !args._.length) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  init();
  const command = args._[0];
  if (command === "plan") {
    const target = args._[1];
    const prompt = String(args.prompt || args._.slice(2).join(" ") || "").trim();
    if (!target) throw new Error("plan requires <project-dir>");
    if (!prompt) throw new Error("plan requires --prompt \"<goal>\"");
    if (!args.aiUrl) throw new Error("plan needs --ai-url (OpenAI-compatible chat completions)");
    const dir = resolve(args.out ? String(args.out) : target);
    const scenePath = join(dir, "scene.json");
    if (existsSync(scenePath) && args.force !== true) throw new Error(`${scenePath} already exists (pass --force to overwrite)`);
    const r = await planScene({
      description: prompt,
      url: args._[2] && /^https?:\/\//i.test(String(args._[2])) ? String(args._[2]) : undefined,
      language: args.language,
      name: basename(dir),
      invokeAI: makeInvokeAI({ url: args.aiUrl, model: args.aiModel || "gpt-4o-mini", key: args.aiKey || process.env.AITI_VS_AI_KEY || "", timeoutMs: 120_000 }),
    });
    if (!r.ok) throw new Error(`generated scene is invalid: ${r.errors.join("; ")}`);
    if (args.dryRun === true) {
      process.stdout.write(`${JSON.stringify({ ok: true, scenePath, scene: r.scene, warnings: r.warnings }, null, 2)}\n`);
      return 0;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(scenePath, `${JSON.stringify(r.scene, null, 2)}\n`, "utf8");
    if (args.json) jsonOut({ ok: true, scenePath, steps: r.scene.steps.length, warnings: r.warnings });
    else {
      human(`[plan] wrote ${scenePath} · ${r.scene.steps.length} step(s)`);
      for (const w of r.warnings) human(`[warn] ${w}`);
    }
    return 0;
  }
  if (command === "gen-transcribe") {
    const target = args._[1];
    const genId = String(args._[2] || "").trim();
    if (!target || !genId) throw new Error("gen-transcribe requires <project> <generation-id>");
    const projectId = projectTarget(target);
    try {
      const ref = requireProject(projectId);
      const v = validateScene(readSceneFile(ref.dir));
      if (!v.ok) throw new Error(v.errors.join("; "));
      const step = (v.scene.steps || []).find((x) => x && x.id === genId && (x.action === "ai-gen-image" || x.action === "ai-gen-video"));
      if (!step) throw new Error(`ai-gen step not found: ${genId}`);
      const t = await transcribeVideoSubtitles(v.scene, step, ref.dir, {
        invokeAI: args.aiUrl ? makeInvokeAI({ url: args.aiUrl, model: args.aiModel || "gpt-4o-mini", key: args.aiKey || process.env.AITI_VS_AI_KEY || "" }) : undefined,
      });
      const raw = readSceneFile(ref.dir);
      const sstep = (Array.isArray(raw.steps) ? raw.steps : []).find((x) => x && x.id === genId);
      if (!sstep) throw new Error(`ai-gen step not found: ${genId}`);
      sstep.subtitle = { ...(sstep.subtitle || {}), mode: "asr", segments: t.asr.segments, src: t.file };
      const saved = writeSceneFile(ref.dir, raw);
      if (saved.errors.length) throw new Error(saved.errors.join("; "));
      if (args.json) jsonOut({ ok: true, id: genId, asr: t.asr, srt: t.file });
      else process.stdout.write(JSON.stringify({ ok: true, id: genId, asr: t.asr, srt: t.file }, null, 2) + "\n");
      return 0;
    } finally {
      if (globalThis.__vsCliWorkspaceCleanup) { try { removeWorkspace(globalThis.__vsCliWorkspaceCleanup); } catch { /* best effort */ } }
    }
  }
  if (command === "gen-providers") {
    const configDir = join(rootDir(), "config");
    const sub = String(args._[1] || "list").trim();
    if (sub === "list") {
      const rows = listRegistryModels(configDir);
      if (args.json) jsonOut({ ok: true, status: registryStatus(configDir), models: rows });
      else {
        const st = registryStatus(configDir);
        human(`registry: ${st.path}${st.exists ? "" : " (missing)"} · ${st.providers} provider(s) / ${st.models} model(s)`);
        for (const r of rows) process.stdout.write(`${r.ref}\t${r.kind}\t${r.adapter}${r.baseUrl ? `\t${r.baseUrl}` : ""}${r.apiKeyVault ? `\tvault:${r.apiKeyVault}` : ""}${r.apiKeyEnv ? `\tenv:${r.apiKeyEnv}` : ""}\n`);
      }
      return rows.length ? 0 : 1;
    }
    if (sub === "path") {
      const st = registryStatus(configDir);
      if (args.json) jsonOut({ ok: true, ...st }); else process.stdout.write(`${st.path}\n`);
      return 0;
    }
    if (sub === "set") {
      // gen-providers set <file.json> — replace the whole registry from a file.
      const file = args._[2];
      if (!file) throw new Error("gen-providers set <file.json> requires a path");
      const data = JSON.parse(readFileSync(file, "utf8"));
      if (!data || typeof data !== "object" || typeof data.providers !== "object") throw new Error("registry file must contain a providers object");
      writeRegistry(configDir, { version: 1, providers: data.providers });
      const st = registryStatus(configDir);
      if (args.json) jsonOut({ ok: true, ...st }); else human(`registry written: ${st.path} · ${st.providers} provider(s) / ${st.models} model(s)`);
      return 0;
    }
    if (sub === "check") {
      let vaultAliases = [];
      let vaultError = "";
      try { vaultAliases = (await listVaultAliases({ cwd: process.cwd() })).map((a) => a.alias); }
      catch (e) { vaultError = String(e?.message || e); }
      const rows = registryCredentialRows(configDir, vaultAliases.length ? { vaultAliases } : {});
      if (args.json) jsonOut({ ok: true, ...(vaultError ? { vaultError } : {}), credentials: rows });
      else {
        if (vaultError) human(`[vault] ${vaultError} (alias presence not verified)`);
        for (const r of rows) {
          const cred = r.source === "none" ? "-" : `${r.source}:${r.vaultAlias || r.envName}`;
          const flag = r.ready ? "ready" : "NOT READY";
          process.stdout.write(`${r.provider}\t${flag}\t${cred}${r.notes.length ? "\t" + r.notes.join("; ") : ""}\n`);
        }
      }
      return rows.every((r) => r.ready) ? 0 : 1;
    }
    if (sub === "use-vault") {
      const provider = String(args._[2] || "").trim();
      const alias = String(args._[3] || "").trim();
      if (!provider || !alias) throw new Error("gen-providers use-vault <provider> <vault-alias>");
      let vaultAliases = [];
      try { vaultAliases = (await listVaultAliases({ cwd: process.cwd() })).map((a) => a.alias); }
      catch (e) { throw new Error(`cannot read the vault: ${String(e?.message || e)}`); }
      const r = setProviderVaultAlias(configDir, provider, alias, { vaultAliases });
      if (!r.ok) throw new Error(r.error);
      if (args.json) jsonOut({ ok: true, provider, alias, registry: r.registry });
      else human(`${provider} → vault:${alias.replace(/^vault:/i, "")} (apiKeyEnv removed)`);
      return 0;
    }
    throw new Error("gen-providers list|path|check|use-vault <provider> <alias>|set <file.json>");
  }
  if (command === "gen-run" || command === "gen-list" || command === "gen-pick" || command === "gen-video-status") {
    const target = args._[1];
    const genId = String(args._[2] || "").trim();
    if (!target || !genId) throw new Error(`${command} requires <project> <generation-id>${command === "gen-pick" ? " <candidate>" : ""}`);
    const projectId = projectTarget(target);
    try {
      const ref = requireProject(projectId);
      const dir = ref.dir;
      const metaPath = join(dir, "assets", "gen", genId, "meta.json");
      if (command === "gen-run") {
        const v = validateScene(readSceneFile(dir));
        if (!v.ok) throw new Error(v.errors.join("; "));
        const step = (v.scene.steps || []).find((x) => x && x.id === genId && (x.action === "ai-gen-image" || x.action === "ai-gen-video"));
        if (!step) throw new Error(`ai-gen step not found: ${genId}`);
        // The async video path is decided by the resolved adapter (registry
        // generation.model or the legacy provider field), not the raw field.
        const resolved = resolveGenerationRuntime(v.scene, step, join(rootDir(), "config"), step.action === "ai-gen-video" ? "video" : "image");
        for (const w of resolved.warnings) human(`[gen] ${w}`);
        if (step.action === "ai-gen-video" && resolved.adapter === "zhipu") {
          const existingPath = join(dir, "assets", "gen", genId, "meta.json");
          if (!existsSync(existingPath)) await submitZhipuVideo(v.scene, step, dir, { configDir: join(rootDir(), "config") });
        } else {
          await materializeGeneratedSteps(v.scene, dir, { configDir: join(rootDir(), "config"), onWarning: (m) => human(`[gen] ${m}`) });
        }
      } else if (command === "gen-video-status") {
        const v = validateScene(readSceneFile(dir));
        if (!v.ok) throw new Error(v.errors.join("; "));
        const step = (v.scene.steps || []).find((x) => x && x.id === genId && x.action === "ai-gen-video");
        if (!step) throw new Error(`ai-gen-video step not found: ${genId}`);
        await queryZhipuVideo(v.scene, step, dir, { configDir: join(rootDir(), "config") });
      } else if (command === "gen-pick") {
        const candidate = String(args._[3] || "").trim();
        if (!/^(auto|c[1-8])$/i.test(candidate)) throw new Error("candidate must be auto|c1..c8");
        const raw = readSceneFile(dir);
        const steps = Array.isArray(raw.steps) ? raw.steps : [];
        const step = steps.find((x) => x && x.id === genId && (x.action === "ai-gen-image" || x.action === "ai-gen-video"));
        if (!step) throw new Error(`ai-gen step not found: ${genId}`);
        step.pick = candidate;
        const saved = writeSceneFile(dir, raw);
        if (saved.errors.length) throw new Error(saved.errors.join("; "));
        if (existsSync(metaPath)) {
          try {
            const meta = JSON.parse(readFileSync(metaPath, "utf8"));
            meta.pick = candidate;
            const n = /^c(\d+)$/i.exec(candidate)?.[1];
            if (n && Array.isArray(meta.candidates) && meta.candidates[Number(n) - 1]) meta.file = meta.candidates[Number(n) - 1];
            writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
          } catch { /* best effort */ }
        }
      }
      if (!existsSync(metaPath)) {
        if (command === "gen-list" || command === "gen-pick") return 0;
        throw new Error(`no generated candidates for ${genId}`);
      }
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      if (args.json) jsonOut({ ok: true, id: genId, meta });
      else process.stdout.write(JSON.stringify(meta, null, 2) + "\n");
      return 0;
    } finally {
      if (globalThis.__vsCliWorkspaceCleanup) {
        try { removeWorkspace(globalThis.__vsCliWorkspaceCleanup); } catch { /* best effort */ }
      }
    }
  }
  if (command === "ffmpeg-status") {
    const report = await probeEnvironment(EXT_DIR);
    const out = { ...report, ffmpeg: await resolveBin("ffmpeg"), ffprobe: await resolveBin("ffprobe") };
    if (args.json) jsonOut(out); else process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }
  if (command === "tts-probe") {
    const out = await probeLocalTts();
    if (args.json) jsonOut(out); else process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return out.reachable ? 0 : 1;
  }
  if (command === "doctor") {
    const report = await probeEnvironment(EXT_DIR);
    let vaultAliases = [];
    try { vaultAliases = (await listVaultAliases({ cwd: process.cwd() })).map((a) => a.alias); } catch { /* optional */ }
    const [ffmpeg, ffprobe, audio, tts] = await Promise.all([
      resolveBin("ffmpeg"),
      resolveBin("ffprobe"),
      listAudioDevices(),
      probeLocalTts(),
    ]);
    // movText needs the resolved ffmpeg binary — a second round avoids the TDZ of
    // referencing `ffmpeg` inside its own destructuring declaration.
    const movText = ffmpeg ? await hasEncoder(ffmpeg, "mov_text") : false;
    const out = {
      version: (await import("node:fs/promises").then((m) => m.readFile(join(EXT_DIR, "package.json"), "utf8")).then((t) => JSON.parse(t).version)),
      dataRoot: rootDir(),
      ffmpeg,
      ffprobe,
      chromium: report.chromium,
      edgeTts: report.edgeTts,
      audioDevices: audio.devices,
      tts: { reachable: tts.reachable, error: tts.error || null },
      softSubtitles: movText ? "mov_text ok" : "mov_text missing",
      vault: { aliases: vaultAliases },
    };
    if (args.json) jsonOut(out);
    else {
      process.stdout.write(`version: ${out.version}\ndata:    ${out.dataRoot}\nffmpeg:  ${out.ffmpeg || "missing"}\nffprobe: ${out.ffprobe || "missing"}\nchromium:${out.chromium || "missing"}\nedge-tts:${out.edgeTts || "missing"}\nTTS:     ${out.tts.reachable ? "reachable" : `unavailable (${out.tts.error || "unknown"})`}\n`);
      process.stdout.write(`softSub: ${out.softSubtitles}\n`);
      for (const d of out.audioDevices) process.stdout.write(`audio:   ${d.id}${d.monitor ? " (monitor)" : ""}\n`);
      process.stdout.write(`vault:   ${out.vault.aliases.length} alias(es)${out.vault.aliases.length ? ` · ${out.vault.aliases.join(", ")}` : ""}\n`);
    }
    return out.ffmpeg && out.ffprobe && out.chromium ? 0 : 1;
  }
  if (command === "vault-list") {
    try {
      const aliases = await listVaultAliases({ cwd: process.cwd() });
      if (args.json) jsonOut({ ok: true, aliases });
      else for (const a of aliases) process.stdout.write(`${a.alias}\t${a.scope}\t${a.desc || ""}\n`);
      return 0;
    } catch (e) {
      human(`[vault] ${String(e?.message || e)}`);
      return 1;
    }
  }
  if (command === "audio-devices") {
    const out = await listAudioDevices();
    if (args.json) jsonOut(out); else for (const d of out.devices) process.stdout.write(`${d.id}\t${d.name}${d.monitor ? "\tmonitor" : ""}\n`);
    return out.devices.length ? 0 : 1;
  }
  if (command === "pace") {
    const target = args._[1];
    if (!target) throw new Error("pace requires <project-dir|project-key|video>");
    const src = resolveMediaTarget(target, args.run);
    const ffmpeg = await resolveBin("ffmpeg");
    const ffprobe = await resolveBin("ffprobe");
    if (!ffmpeg || !ffprobe) throw new Error("pace requires ffmpeg and ffprobe");
    const tail = finiteNumberArg(args, "tail", 1.2);
    const windowSec = finiteNumberArg(args, "window", 1.4);
    let summary = await analyzePace({ ffmpegBin: ffmpeg, ffprobeBin: ffprobe, file: src.video, tail, window: windowSec, includeSamples: !!args.samples });
    let cues = [];
    for (const cand of [join(dirname(src.video), "final.srt"), src.video.replace(/\.[^.]+$/, ".srt")]) {
      if (!existsSync(cand)) continue;
      try { cues = parseSrtCues(readFileSync(cand, "utf8")); } catch { cues = []; }
      if (cues.length) break;
    }
    if (cues.length) summary = attachPaceContext(summary, cues);
    const outFile = args.out ? resolve(String(args.out)) : (src.runDir ? join(src.runDir, "pace.json") : null);
    if (outFile) {
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, JSON.stringify(summary, null, 2), "utf8");
    }
    if (args.json) jsonOut(summary);
    else {
      human(`[pace] ${summary.file} · ${summary.seconds.toFixed(2)}s · ${summary.frames} frames · preview ${summary.preview[0]}x${summary.preview[1]}`);
      human(`  median changed area ${(summary.median_area * 100).toFixed(1)}% · under 1% in ${(summary.localized_fraction * 100).toFixed(1)}% · at least 8% in ${(summary.broad_fraction * 100).toFixed(1)}%`);
      const fmtSpan = (kind, s) => {
        const ctx = s.context?.length ? `  cues: ${s.context.join(" | ")}` : "";
        human(`  ${kind.padEnd(9)} ${s.start.toFixed(1)}-${s.end.toFixed(1)}s  frames ${s.first}-${s.last}  mean ${(s.mean_area * 100).toFixed(1)}%${ctx}`);
      };
      for (const s of summary.quiet_runs.slice(0, 3)) fmtSpan("quiet", s);
      for (const s of summary.inspect.slice(0, 2)) fmtSpan("inspect", s);
      if (summary.strongest) fmtSpan("compare", summary.strongest);
      human("  A cue to look, not a quality score.");
      if (outFile) human(`  wrote ${outFile}`);
    }
    return 0;
  }
  if (command === "verify") {
    const target = args._[1];
    if (!target) throw new Error("verify requires <project-dir|project-key|video>");
    const src = resolveMediaTarget(target, args.run);
    const ffmpeg = await resolveBin("ffmpeg");
    const ffprobe = await resolveBin("ffprobe");
    if (!ffmpeg || !ffprobe) throw new Error("verify requires ffmpeg and ffprobe");
    const fps = args.fps !== undefined ? finiteNumberArg(args, "fps", undefined) : undefined;
    const size = parseSizeArg(args.size);
    const minimum = args.minimum !== undefined ? finiteNumberArg(args, "minimum", undefined) : undefined;
    const maxPeak = args.maxPeak !== undefined ? finiteNumberArg(args, "maxPeak", 0) : 0;
    const outDir = args.out ? resolve(String(args.out)) : (src.runDir ? join(src.runDir, "verify") : src.video.replace(/\.[^.]+$/, "") + ".review");
    const report = await verifyVideo({
      file: src.video, ffmpegBin: ffmpeg, ffprobeBin: ffprobe, outDir,
      web: !!args.web, fps, size, minimum, maxPeak, silent: !!args.silent,
      sheet: !args.noSheet,
      sheetWidth: args.sheetWidth !== undefined ? finiteNumberArg(args, "sheetWidth", 288) : undefined,
    });
    writeFileSync(join(outDir, "verify.json"), JSON.stringify(report, null, 2), "utf8");
    if (args.json) jsonOut(report);
    else {
      human(`[verify] ${report.file} · ${report.dimensions[0]}x${report.dimensions[1]} @ ${report.fps.toFixed(3)}fps · ${report.frames} frames · ${report.seconds.toFixed(3)}s · ${report.video_codec}/${report.pixel_format}`);
      human(`  signal ${report.signal.color_primaries || "-"} / ${report.signal.color_space || "-"} / ${report.signal.color_range || "-"} / ${report.signal.field_order || "-"}`);
      if (report.audio) human(`  audio ${report.audio.codec} ${report.audio.channels}ch ${report.audio.rate} Hz · ${report.audio.integrated_lufs ?? "?"} LUFS · ${report.audio.true_peak_dbtp ?? "?"} dBTP · offset ${report.audio.offset_ms} ms`);
      human(`  cadence: ${report.inspect.irregular_timestamps.length} irregular pts · ${report.inspect.possible_doubled_frames.length} doubled window(s) · ${Object.keys(report.inspect.local_flashes_xy).length} flash(es) · ${report.inspect.isolated_spikes.length} spike(s)`);
      if (report.errors.length) for (const e of report.errors) human(`  issue: ${e}`);
      else human("  issues: none");
      human(`  wrote ${join(outDir, "verify.json")}${report.sheet ? " · overview.png" : ""}${report.deltaFile ? " · delta.csv" : ""}`);
    }
    return report.errors.length ? 1 : 0;
  }
  if (command === "beat") {
    const target = args._[1];
    if (!target) throw new Error("beat requires <project-dir|project-key|audio|video>");
    const abs = resolve(String(target));
    let file = null;
    let defaultOut = null;
    if (existsSync(abs) && statSync(abs).isFile()) file = abs;
    else {
      let dir;
      if (existsSync(abs) && statSync(abs).isDirectory() && existsSync(join(abs, "scene.json"))) dir = abs;
      else {
        const rows = listAllProjects();
        const row = rows.find((p) => p.id === target) || (rows.filter((p) => p.name === target).length === 1 ? rows.filter((p) => p.name === target)[0] : null);
        if (!row) throw new Error(`project or audio/video file not found: ${target}`);
        dir = requireProject(row.id).dir;
      }
      // Prefer the scene's background-music file for a beat grid; otherwise the run video.
      try {
        const scene = JSON.parse(readFileSync(join(dir, "scene.json"), "utf8"));
        const music = scene?.output?.audio?.music;
        if (typeof music === "string" && music.trim()) {
          const m = music.startsWith("/") ? music : join(dir, music);
          if (existsSync(m)) file = m;
        }
      } catch { /* fall through to run video */ }
      const runs = listRuns(dir);
      const runId = args.run && args.run !== "latest" ? String(args.run) : runs[0]?.runId;
      if (runId) {
        const rdir = join(dir, "runs", runId);
        if (existsSync(rdir)) defaultOut = rdir;
      }
      if (!file) {
        if (!runs.length) throw new Error(`beat: no audio source found in ${dir}`);
        file = resolveMediaTarget(target, args.run).video;
      }
    }
    const ffmpeg = await resolveBin("ffmpeg");
    const ffprobe = await resolveBin("ffprobe");
    if (!ffmpeg || !ffprobe) throw new Error("beat requires ffmpeg and ffprobe");
    const start = args.start !== undefined ? finiteNumberArg(args, "start", 0) : 0;
    const seconds = args.seconds !== undefined ? finiteNumberArg(args, "seconds", undefined) : undefined;
    const fps = args.fps !== undefined ? finiteNumberArg(args, "fps", 30) : 30;
    const outPath = args.out ? resolve(String(args.out)) : defaultOut;
    if (args.fx) {
      const frame = args.frame !== undefined ? finiteNumberArg(args, "frame", undefined) : undefined;
      if (frame !== undefined && (!Number.isInteger(frame) || frame < 0)) throw new Error("--frame must be a non-negative integer");
      const report = await analyzeAttackCandidates({ ffmpegBin: ffmpeg, ffprobeBin: ffprobe, file, start, seconds, fps, frame });
      if (outPath) {
        const asDir = !/\.json$/i.test(outPath);
        const dest = asDir ? join(outPath, "attacks.json") : outPath;
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, JSON.stringify(report, null, 2), "utf8");
      }
      if (args.json) jsonOut(report);
      else {
        human(`[beat --fx] ${report.file} · start ${start.toFixed(3)}s${seconds !== undefined ? ` · ${seconds.toFixed(3)}s` : ""} · ${fps}fps`);
        if (!report.candidates.length) human("  no transient candidates found");
        for (const c of report.candidates) {
          human(`  attack ${(start * 1000 + c.attack_ms).toFixed(2)} ms · peak ${(start * 1000 + c.peak_ms).toFixed(2)} ms · ${c.level_db.toFixed(1)} dBFS${c.place_s !== undefined ? ` · place trimmed take at ${c.place_s.toFixed(5)} s` : ""}`);
        }
        human("  Choose the candidate that matches the picture; confirm by ear before trimming.");
      }
      return 0;
    }
    const bpm = args.bpm !== undefined ? finiteNumberArg(args, "bpm", undefined) : undefined;
    const zero = args.zero !== undefined ? finiteNumberArg(args, "zero", undefined) : undefined;
    const report = await analyzeBeatGrid({ ffmpegBin: ffmpeg, ffprobeBin: ffprobe, file, start, seconds, bpm, zero, fps });
    if (outPath) {
      const asDir = !/\.json$/i.test(outPath);
      if (asDir) {
        mkdirSync(outPath, { recursive: true });
        writeFileSync(join(outPath, "beats.json"), JSON.stringify(report, null, 2), "utf8");
        writeFileSync(join(outPath, "timing.csv"), beatsCsv(report), "utf8");
      } else {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
      }
    }
    if (args.json) jsonOut(report);
    else {
      human(`[beat] ${report.file} · ${report.duration.toFixed(2)}s · ${report.fps}fps`);
      human(`  candidate tempos ${report.guesses.join(", ")} → using ${report.bpm} BPM (override with --bpm)`);
      human(`  beat zero ${report.zero.toFixed(4)}s in source · measured phase ${report.measured.toFixed(4)}s · alternative ${report.rival.toFixed(4)}s at ${Math.round(report.second * 100)}% strength`);
      human(`  first clear activity near ${report.activity.toFixed(3)}s — confirm the downbeat by ear and pass --zero`);
      for (const r of report.rows.filter((_, i) => i % 4 === 0)) {
        human(`  beat ${String(r.beat).padStart(4)}  frame ${String(r.frame).padStart(5)}  ${r.edit_s.toFixed(3)}s  attack ${r.attack.toFixed(2)}  rise ${String(r.rise_ms).padStart(4)}ms  ${r.rms_db.toFixed(1)} dBFS  bass ${r.bass_db_rel >= 0 ? "+" : ""}${r.bass_db_rel.toFixed(1)} dB`);
      }
      if (outPath) human(`  wrote ${outPath}`);
    }
    return 0;
  }
  if (command === "crop") {
    const input = args._[1];
    if (!input) throw new Error("crop requires <image>");
    const rect = String(args.rect || "").split(",").map((n) => Number(n.trim()));
    if (rect.length !== 4 || rect.some((n) => !Number.isFinite(n)) || rect[2] <= 0 || rect[3] <= 0) {
      throw new Error("crop: --rect x,y,w,h required (positive width/height)");
    }
    const scale = args.scale === undefined ? 1 : Number(args.scale);
    if (!(scale > 0) || scale > 8) throw new Error("crop: --scale must be >0 and <=8");
    const ffmpeg = await resolveBin("ffmpeg");
    const ffprobe = await resolveBin("ffprobe");
    if (!ffmpeg || !ffprobe) throw new Error("crop: ffmpeg/ffprobe not found");
    const size = String(await execFileP(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", input], 10000)).trim();
    const [iw, ih] = size.split("x").map(Number);
    if (!(iw > 0) || !(ih > 0)) throw new Error(`crop: cannot read image size of ${input}`);
    let [x, y, w, h] = rect.map((n) => Math.round(n));
    x = Math.max(0, Math.min(x, iw - 1));
    y = Math.max(0, Math.min(y, ih - 1));
    w = Math.max(1, Math.min(w, iw - x));
    h = Math.max(1, Math.min(h, ih - y));
    const out = String(args.out || input.replace(/\.[^.]+$/, "") + "-crop.png");
    const vf = `crop=${w}:${h}:${x}:${y}${scale !== 1 ? `,scale=iw*${scale}:ih*${scale}:flags=neighbor` : ""}`;
    await execFileP(ffmpeg, ["-y", "-loglevel", "error", "-i", input, "-vf", vf, "-frames:v", "1", out], 60000);
    if (args.json) jsonOut({ ok: true, input, output: out, source: { width: iw, height: ih }, rect: { x, y, width: w, height: h }, scale });
    else human(`[crop] ${input} ${iw}x${ih} @${x},${y} ${w}x${h} x${scale} -> ${out}`);
    return 0;
  }
  if (command === "still") {
    // surface=film look-dev: render selected seek(t) frames to PNG (+ sheet.jpg), no full render.
    const target = args._[1];
    if (!target) throw new Error("still requires <project-dir|project-key>");
    const abs = resolve(target);
    let dir;
    if (existsSync(abs) && statSync(abs).isDirectory() && existsSync(join(abs, "scene.json"))) dir = abs;
    else {
      const rows = listAllProjects();
      const row = rows.find((p) => p.id === target) || (rows.filter((p) => p.name === target).length === 1 ? rows.filter((p) => p.name === target)[0] : null);
      if (!row) throw new Error(`still: project not found: ${target}`);
      dir = requireProject(row.id).dir;
    }
    let scene;
    try { scene = JSON.parse(readFileSync(join(dir, "scene.json"), "utf8")); } catch (e) { throw new Error(`still: cannot read scene.json in ${dir}: ${e?.message || e}`); }
    if (scene?.surface !== "film") throw new Error("still: only surface=film projects are supported (browser scenes: use check/record + vs frame)");
    const v = validateScene(scene);
    if (!v.ok) throw new Error(`still: invalid scene.json: ${v.errors.slice(0, 3).join("; ")}`);
    const film = scene.film || {};
    const vp = scene.target?.viewport || {};
    let width = Math.max(2, Math.round(Number(vp.width) || 1280));
    let height = Math.max(2, Math.round(Number(vp.height) || 720));
    if (args.size !== undefined) { const [w, h] = parseSizeArg(args.size); width = w; height = h; }
    const fps = Math.max(5, Math.min(60, Math.round(Number(film.fps) || 30)));
    const durationMs = Math.max(100, Math.round(Number(film.durationMs) || 1000));
    const totalFrames = Math.max(1, Math.round((durationMs / 1000) * fps));
    const lastT = (totalFrames - 1) / fps;
    const parseTime = (value) => {
      const t = String(value ?? "").trim();
      if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
      const m = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(t);
      return m ? Number(m[1]) * 60 + Number(m[2]) : null;
    };
    let times;
    if (args.at !== undefined) {
      times = String(args.at).split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
        const t = parseTime(s);
        if (t === null || !Number.isFinite(t) || t < 0) throw new Error(`still: --at must be comma-separated seconds or mm:ss (got "${s}")`);
        return Math.min(lastT, t);
      });
    } else {
      const count = Math.max(1, Math.min(24, Math.round(Number(args.count) || 6)));
      times = Array.from({ length: count }, (_, i) => Math.round(((durationMs / 1000) * (i + 0.5) / count) * 1000) / 1000);
    }
    if (!times.length) throw new Error("still: no times to render");
    const outDir = resolve(String(args.out || join(tmpdir(), "aiti-video-stills", `${basename(dir).replace(/[^A-Za-z0-9._-]/g, "_")}-${createHash("sha1").update(dir).digest("hex").slice(0, 8)}`)));
    mkdirSync(outDir, { recursive: true });
    for (const name of readdirSync(outDir)) {
      if (/^still-\d+\.png$/.test(name) || name === "sheet.jpg" || name === "stills.json") { try { unlinkSync(join(outDir, name)); } catch { /* best effort */ } }
    }
    const stills = times.map((t, i) => ({ t, file: join(outDir, `still-${String(i + 1).padStart(2, "0")}.png`) }));
    const jobFile = join(outDir, "still-job.json");
    writeFileSync(jobFile, JSON.stringify({
      mode: "still", scene, film, projectDir: dir, sharedRoot: resolveSharedRoot(dir), runDir: outDir,
      viewport: { width, height },
      locale: scene.target?.browserLanguage || scene.language || null,
      stills,
    }, null, 2), "utf8");
    const runnerPath = join(EXT_DIR, "runner", "film-runner.mjs");
    // Generous timeout for stills rendering on slow disks/containers.
    const res = await spawnP(process.execPath, [runnerPath, "--job", jobFile], { timeoutMs: 1_200_000 });
    const events = res.stdout.split("\n").filter((l) => l.trim().startsWith("{")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const fatal = events.find((e) => e.t === "fatal");
    if (res.code !== 0 || fatal) {
      const tail = res.stderr.trim().split("\n").slice(-3).join(" | ");
      throw new Error(`still: film-runner failed: ${fatal?.error || tail || `exit ${res.code}`}`);
    }
    for (const w of events.filter((e) => e.t === "warn")) human(`[warn] ${w.msg}`);
    const rendered = events.filter((e) => e.t === "still").map((e) => ({ at: e.at, frame: e.frame, file: e.file }));
    let sheet = null;
    if (rendered.length >= 2 && !args.noSheet) {
      const ffmpeg = await resolveBin("ffmpeg");
      if (!ffmpeg) human("[still] ffmpeg not found — skipped sheet.jpg");
      else {
        const cols = Math.min(3, rendered.length);
        const rows = Math.ceil(rendered.length / cols);
        const sheetFile = join(outDir, "sheet.jpg");
        await execFileP(ffmpeg, ["-y", "-v", "error", "-framerate", "1", "-start_number", "1", "-i", join(outDir, "still-%02d.png"),
          "-vf", `scale=480:-2,tile=${cols}x${rows}:padding=4:color=gray`, "-frames:v", "1", "-q:v", "2", sheetFile], 60000);
        if (existsSync(sheetFile)) sheet = sheetFile;
      }
    }
    const manifest = { project: dir, width, height, fps, durationMs, stills: rendered, sheet };
    writeFileSync(join(outDir, "stills.json"), JSON.stringify(manifest, null, 2), "utf8");
    try { unlinkSync(jobFile); } catch { /* best effort */ }
    if (args.json) jsonOut({ ok: true, ...manifest, outDir });
    else {
      for (const s of rendered) human(`[still] t=${Number(s.at).toFixed(2)}s frame=${s.frame} -> ${s.file}`);
      if (sheet) human(`[sheet] ${sheet}`);
      human(`[still] ${rendered.length} still(s) in ${outDir}${sheet ? " (sheet.jpg)" : ""}`);
    }
    return 0;
  }
  if (command === "frame") {
    const target = args._[1];
    if (!target) throw new Error("frame requires <project-dir|project-key>");
    // Read-only: use a project directory as-is instead of registering a workspace.
    const abs = resolve(target);
    let dir;
    if (existsSync(abs) && statSync(abs).isDirectory() && existsSync(join(abs, "scene.json"))) dir = abs;
    else {
      const rows = listAllProjects();
      const row = rows.find((p) => p.id === target) || (rows.filter((p) => p.name === target).length === 1 ? rows.filter((p) => p.name === target)[0] : null);
      if (!row) throw new Error(`frame: project not found: ${target}`);
      dir = requireProject(row.id).dir;
    }
    const runs = listRuns(dir);
    if (!runs.length) throw new Error(`frame: no runs in ${dir}`);
    const runId = args.run && args.run !== "latest" ? String(args.run) : runs[0].runId;
    const runDir = join(dir, "runs", runId);
    if (!existsSync(runDir)) throw new Error(`frame: run not found: ${runId}`);
    const src = ["final.mp4", "composite.mp4", "raw.mp4", "raw.webm"].map((f) => join(runDir, f)).find((f) => existsSync(f));
    if (!src) throw new Error(`frame: no video artifact in run ${runId}`);
    const parseTime = (v) => {
      const t = String(v ?? "0").trim();
      if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
      const m = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(t);
      return m ? Number(m[1]) * 60 + Number(m[2]) : null;
    };
    const at = parseTime(args.at);
    if (at === null || at < 0) throw new Error(`frame: --at must be seconds or mm:ss (got ${args.at})`);
    const ffmpeg = await resolveBin("ffmpeg");
    if (!ffmpeg) throw new Error("frame: ffmpeg not found");
    const out = String(args.out || join(runDir, `frame-${at.toFixed(2).replace(/\./g, "_")}.png`));
    await execFileP(ffmpeg, ["-y", "-loglevel", "error", "-ss", String(at), "-i", src, "-frames:v", "1", out], 120000);
    if (!existsSync(out)) throw new Error(`frame: ffmpeg produced no output at ${at}s (video shorter?)`);
    if (args.json) jsonOut({ ok: true, project: dir, run: runId, source: src, at, output: out });
    else human(`[frame] ${dir} run ${runId} @${at}s -> ${out}`);
    return 0;
  }
  if (command === "setup-stop") {
    const target = args._[1];
    if (!target) throw new Error("setup-stop requires a project");
    const projectId = projectTarget(target);
    const dir = requireProject(projectId).dir;
    const runs = listRuns(dir);
    let setupLog = null;
    let setupRunId = null;
    for (const row of runs) {
      const f = join(dir, "runs", row.runId, "setup", "setup-log.json");
      if (existsSync(f)) { try { setupLog = JSON.parse(readFileSync(f, "utf8")); setupRunId = row.runId; break; } catch { /* try older runs */ } }
    }
    if (!setupLog) throw new Error(`no setup summary found in any run of ${projectId} (nothing was ever launched)`);
    const result = await stopLeftoverServices(setupLog);
    const keptNow = (setupLog.kept || []).filter((n) => !result.stopped.includes(String(n)));
    setupLog.stopped = [...new Set([...(setupLog.stopped || []), ...result.stopped])];
    setupLog.kept = keptNow;
    setupLog.manualStopAt = Date.now();
    if (setupRunId) {
      try { writeFileSync(join(dir, "runs", setupRunId, "setup", "setup-log.json"), JSON.stringify(setupLog, null, 2)); } catch { /* best effort */ }
    }
    const lines = [`run: ${setupRunId}`, `stopped: ${result.stopped.join(", ") || "(none)"}`, `failed: ${result.failed.join(", ") || "(none)"}`, `skipped (already stopped): ${result.skipped}`];
    if (args.json) lines.forEach((l) => jsonOut({ msg: l }));
    else lines.forEach((l) => process.stderr.write(`${l}\n`));
    return result.failed.length ? 1 : 0;
  }
  if (command === "trust") {
    const target = args._[1];
    if (!target) throw new Error("trust requires a project directory or project key");
    try {
      const projectId = projectTarget(target);
      const dir = requireProject(projectId).dir;
      const rows = listProjectScripts(dir);
      const hash = scriptsTreeHash(dir);
      const summary = { ok: true, projectId, dir, hash, scripts: rows.map((r) => ({ path: r.path, bytes: r.size, sha256: r.sha256, ...(r.readOnly ? { readOnly: true } : {}) })) };
      if (!args.json) {
        human(`[trust] project: ${projectId}`);
        for (const row of rows) human(`  ${row.path}${row.readOnly ? " (shared, read-only)" : ""} ${row.size}B ${String(row.sha256).slice(0, 12)}…`);
        human(`[trust] scripts hash: ${hash}`);
      }
      if (!args.yes && !args.auto) {
        const answer = await ask("Allow this project to run its scripts (setup.launch / script / dynamic / include)? [y/N]: ", "");
        if (!/^y(es)?$/i.test(answer.trim())) throw new Error("scripts trust cancelled");
      }
      const trust = setScriptTrust(dir, true);
      if (args.json) jsonOut({ ...summary, ...trust });
      else human(`[trust] enabled scripts trust for ${projectId} (${trust.currentHash})`);
      return 0;
    } finally {
      if (globalThis.__vsCliWorkspaceCleanup) {
        try { removeWorkspace(globalThis.__vsCliWorkspaceCleanup); } catch { /* best effort */ }
      }
    }
  }
  if (command === "voices") {
    const rows = await listVoices({});
    if (args.json) jsonOut({ voices: rows }); else rows.forEach((v) => process.stdout.write(`${v.name || v.id || v.shortName || "?"}\t${v.locale || v.language || ""}\n`));
    return 0;
  }
  if (!["record", "check", "compose"].includes(command)) throw new Error(`unknown command: ${command}`);
  const target = args._[1];
  if (!target) throw new Error(`${command} requires a project`);
  initJobs({
    stateDir: join(rootDir(), "state"),
    cacheDir: join(rootDir(), "cache"),
    extDir: EXT_DIR,
    configDir: join(rootDir(), "config"),
    publish: (topic, event) => { if (globalThis.__vsCliSink) globalThis.__vsCliSink(topic, event); },
    feature: cliFeature,
    invokeAI: args.aiUrl ? makeInvokeAI({ url: args.aiUrl, model: args.aiModel || "gpt-4o-mini", key: args.aiKey || process.env.AITI_VS_AI_KEY || "" }) : undefined,
  });
  globalThis.__vsCliHasAi = Boolean(args.aiUrl);
  globalThis.__vsCliSink = (topic, event) => {
    if (globalThis.__vsCliActive) globalThis.__vsCliActive(topic, event);
  };
  // Install the watcher before starting; its onEvent is exposed on the sink.
  const projectId = projectTarget(target);
  globalThis.__vsCliProject = projectId;
  const lock = acquireProjectLock(requireProject(projectId).dir, `cli ${process.pid}`);
  if (!lock.ok) throw new Error(lock.error);
  const opts = { json: args.json, auto: args.auto };
  const jobPromise = new Promise((resolvePromise, reject) => {
    globalThis.__vsCliActive = (topic, event) => {
      if (event.projectId !== projectId) return;
      if (opts.json) jsonOut(event);
      if (event.pending) onPending(projectId, event, opts);
      if (event.state === "done" || event.state === "error") {
        const job = getJob(projectId);
        if (event.state === "done") resolvePromise(job);
        else reject(new Error(event.error || "job failed"));
      }
    };
    const first = getJob(projectId);
    if (first && (first.state === "done" || first.state === "error")) {
      if (first.state === "done") resolvePromise(first); else reject(new Error(first.error || "job failed"));
    }
  });
  const common = {
    compose: command === "check" ? false : args.compose,
    mode: command === "check" ? "check" : "record",
    display: args.display,
    language: args.language,
    until: args.until ? Number(args.until) : undefined,
    ...(args["setup-cleanup"] ? (() => { const v = String(args["setup-cleanup"]); if (!/^(default|always|never)$/.test(v)) throw new Error(`--setup-cleanup must be default|always|never (got ${v})`); return { setupCleanup: v }; })() : {}),
    ...(args.noChecks ? { checks: "off" } : {}),
    ...(args.recordIncludes ? { recordIncludes: true } : {}),
    ...(args.genConcurrency ? { genConcurrency: Math.max(1, Math.min(4, Number(args.genConcurrency) || 1)) } : {}),
  };
  try {
    const started = command === "compose"
      ? startCompose(projectId, args.run, { resynth: args.resynth })
      : startRecord(projectId, common);
    if (!started.ok) throw new Error(started.error);
    human(`[${command}] ${projectId} → ${started.runId}`);
    const job = await jobPromise;
    const finalFile = job?.runDir ? join(job.runDir, "final.mp4") : "";
    if (finalFile && existsSync(finalFile)) human(`[done] ${finalFile}`);
    else if (job?.artifacts?.final) human(`[done] ${job.artifacts.final}`);
    return job?.state === "done" ? 0 : 1;
  } finally {
    try { lock.release?.(); } catch { /* best effort */ }
    if (globalThis.__vsCliWorkspaceCleanup) {
      try { removeWorkspace(globalThis.__vsCliWorkspaceCleanup); } catch { /* best effort */ }
    }
  }
}

// Direct execution (`node cli/main.mjs ...`); the bin shim and the pi-web
// extension entry import runCli instead.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; }).catch((e) => {
    human(`[error] ${e?.message || e}`);
    process.exitCode = 1;
  });
}
