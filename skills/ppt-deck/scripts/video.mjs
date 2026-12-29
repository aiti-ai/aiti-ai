#!/usr/bin/env node
/**
 * video.mjs - render a *.ppt.html deck to MP4 through Video Studio.
 *
 * Video Studio is the only backend (user decision): this script prepares a VS
 * project (slide PNGs + narration), writes a media-only scene and runs its CLI.
 * It never re-implements video rendering.
 *
 * Flow:
 *   1. preview.mjs renders every slide to PNG
 *   2. POST <vs-api>/projects creates a VS project
 *   3. scene.json = one `media` image step per slide (+ narration / recorded audio)
 *   4. `node <vs-cli> record <project-key> --auto --json` (direct CLI js execution;
 *      the registered pi-web extension command is equivalent: `pi-web vs record ...`)
 *   5. the final.mp4 path from the CLI is copied to --out
 *
 * Usage:
 *   node scripts/video.mjs deck.ppt.html [--out deck.mp4] [--vs-api URL] [--vs-cli PATH]
 *        [--project-name N] [--voice zh-CN-XiaoxiaoNeural] [--json]
 *
 * --vs-api defaults to http://127.0.0.1:30142/dev/api/extensions/aiti-video-studio
 * --vs-cli is auto-detected from AITI_VIDEO_STUDIO_CLI or the running extension's /cli-info endpoint
 * (which also reports the registered `pi-web vs` command and the direct node command).
 */
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib.mjs";
import { JSDOM } from "jsdom";
import { readNarration, autoNarration, normalizeNarration, pauseMs, stripPauses } from "./narration.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const args = parseArgs(process.argv.slice(2), { booleans: ["json"], aliases: { o: "output", out: "output" } });
const deck = args._[0];
if (!deck || !existsSync(deck)) {
  console.error("usage: node scripts/video.mjs <deck.ppt.html> [--out deck.mp4] [--vs-api URL] [--vs-cli PATH]");
  process.exit(2);
}
const deckAbs = path.resolve(deck);
const deckDir = path.dirname(deckAbs);
const out = path.resolve(args.output || path.join(deckDir, path.basename(deck).replace(/\.ppt\.html$/i, "") + ".mp4"));
const vsApi = String(args["vs-api"] || "http://127.0.0.1:30142/dev/api/extensions/aiti-video-studio").replace(/\/$/, "");
const voice = String(args.voice || "");
const projectName = String(args["project-name"] || `ppt-${path.basename(deck).replace(/\.ppt\.html$/i, "")}-${Date.now()}`);

async function resolveVsCli(vsApi) {
  if (process.env.AITI_VIDEO_STUDIO_CLI) return process.env.AITI_VIDEO_STUDIO_CLI;
  // The running Video Studio extension self-describes its CLI (works wherever it is deployed).
  try {
    const res = await fetch(vsApi.replace(/\/+$/, "") + "/cli-info", { cache: "no-store" });
    const data = await res.json().catch(() => null);
    if (data && data.ok && data.cli && existsSync(data.cli)) return data.cli;
  } catch {
    // api unreachable → reported by the caller
  }
  return "";
}
const vsCli = String(args["vs-cli"] || await resolveVsCli(vsApi) || "");
if (!vsCli || !existsSync(vsCli)) {
  console.error("Video Studio CLI not found. Start the aiti-video-studio extension (its /cli-info endpoint locates the CLI), set AITI_VIDEO_STUDIO_CLI / --vs-cli <aiti-video-studio.mjs>, or run `pi-web vs record <project-key> --auto --json` directly.");
  process.exit(2);
}

const run = (cmd, argv, opts = {}) => new Promise((resolve) => {
  const child = spawn(cmd, argv, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += String(d); if (opts.echo) process.stderr.write(d); });
  child.stderr.on("data", (d) => { stderr += String(d); if (opts.echo) process.stderr.write(d); });
  child.on("error", (e) => resolve({ code: -1, stdout, stderr: stderr + String(e) }));
  child.on("close", (code) => resolve({ code, stdout, stderr }));
});

async function api(p, init) {
  const r = await fetch(vsApi + p, { cache: "no-store", ...init });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d || d.ok === false) throw new Error(`Video Studio ${p}: HTTP ${r.status} ${(d && d.error) || ""}`.trim());
  return d;
}

/** Duration of an audio file in ms (0 when ffprobe is unavailable/fails). */
function probeAudioMs(file) {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], { encoding: "utf8" }).trim();
    const sec = Number(out);
    return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;
  } catch {
    return 0;
  }
}

// 1) slide PNGs
const shotDir = mkdtempSync(path.join(os.tmpdir(), "ppt-video-"));
const shots = await run(process.execPath, [path.join(ROOT, "scripts", "preview.mjs"), deckAbs, "--out", shotDir, "--skip-hidden"], { cwd: ROOT });
if (shots.code !== 0) {
  console.error("slide rendering failed:\n" + (shots.stderr || shots.stdout));
  process.exit(1);
}
const shotFiles = readdirSync(shotDir).filter((f) => f.endsWith(".png")).sort((a, b) => Number(a.match(/(\d+)\.png$/)?.[1] || 0) - Number(b.match(/(\d+)\.png$/)?.[1] || 0));
if (!shotFiles.length) {
  console.error("no visible slide images rendered (all slides may be hidden)");
  process.exit(1);
}
// Hidden slides are skipped; align narration entries with the visible shots.
const raw = readFileSync(deckAbs, "utf8");
const dom = new JSDOM(raw);
const allSlideEls = [...dom.window.document.querySelectorAll(".slide")];
const visibleIdx = allSlideEls.map((el, i) => (el.getAttribute("data-pptx-hidden") === "1" ? -1 : i)).filter((i) => i >= 0);
const hiddenSkipped = allSlideEls.length - visibleIdx.length;
if (visibleIdx.length !== shotFiles.length) {
  console.error(`slide render count mismatch: ${shotFiles.length} images for ${visibleIdx.length} visible slides`);
  process.exit(1);
}

// 2) VS project + dir (the workspace registry can need one warm-up call after a cold start)
let created;
try {
  created = await api("/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: projectName, template: "blank", workspace: "managed" }),
  });
} catch (e) {
  if (!/not initialized/i.test(String(e))) throw e;
  await api("/projects");
  created = await api("/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: projectName, template: "blank", workspace: "managed" }),
  });
}
const projectKey = String(created.id || created.projectId || projectName);
const projects = await api("/projects");
const row = (projects.projects || []).find((p) => p.id === projectKey || p.projectId === projectKey);
if (!row || !row.dir) throw new Error(`Video Studio project dir not found for ${projectKey}`);
const projectDir = String(row.dir);
const assetsDir = path.join(projectDir, "assets");

// slide images + optional recorded narration audio
shotFiles.forEach((f, i) => copyFileSync(path.join(shotDir, f), path.join(assetsDir, `slide-${i + 1}.png`)));
const rawNarration = readNarration(raw);
const origNarrationSlides = rawNarration && Array.isArray(rawNarration.slides) ? rawNarration.slides : [];
// Hidden slides are skipped: reuse the narration entries of the visible slides only.
let narration = { ...(rawNarration || {}), slides: visibleIdx.map((orig) => origNarrationSlides[orig] || {}) };
const hasSpeech = narration.slides.some((s) => s && (String(s.text || "").trim() || s.audio));
if (!hasSpeech) {
  // No narration block (or only silent timing data): draft one from each slide's
  // visible text so the video still gets TTS voice + burned subtitles.
  const auto = autoNarration(raw);
  const autoSlides = Array.isArray(auto.slides) ? auto.slides : [];
  const merged = visibleIdx.map((orig) => ({
    ...(origNarrationSlides[orig] || {}),
    text: autoSlides[orig]?.text ?? autoSlides[visibleIdx.indexOf(orig)]?.text ?? "",
  }));
  narration = normalizeNarration({ ...(narration || {}), slides: merged }, merged.length);
} else {
  narration = normalizeNarration(narration, narration.slides.length);
}
const audioFiles = new Map();
for (let i = 0; i < narration.slides.length; i++) {
  const a = narration.slides[i]?.audio;
  if (!a) continue;
  const src = path.resolve(deckDir, a);
  if (!existsSync(src)) continue;
  const ext = path.extname(src) || ".mp3";
  const name = `slide-${i + 1}${ext}`;
  copyFileSync(src, path.join(assetsDir, name));
  audioFiles.set(i, name);
}

// 3) media-only scene
const scenePath = path.join(projectDir, "scene.json");
const scene = JSON.parse(readFileSync(scenePath, "utf8"));
if (voice) scene.tts = { ...(scene.tts || {}), voice };
scene.name = projectName;
// Mapping verified against Video Studio 0.3.x:
//   - media.durationMs is honoured with AND without narration (2 x 6s -> 12.07s)
//   - media audio + subtitle.text emits a real subtitle cue for the step span
//   - media image + narration lets VS synthesize the voice; subtitle.mode "tts" splits cues
//   - no explicit duration -> omit durationMs and let VS fit the narration
const mapping = shotFiles.map((_f, i) => {
  const n = narration.slides[i] || {};
  const text = stripPauses(n.text || "");
  const subtitle = String(n.subtitle || text || "").trim();
  const explicit = Number(n.durationMs) || 0;
  // Video Studio requires durationMs on every image/audio media step; when the
  // narration sets no budget, estimate the spoken length (~250ms per CJK char)
  // plus pauses and a tail, and let the user pin an exact duration when needed.
  const estimate = Math.max(3500, Math.round(text.length * 250 + pauseMs(n.text || "") + 1000));
  if (audioFiles.has(i)) {
    const audioMs = probeAudioMs(path.join(assetsDir, String(audioFiles.get(i))));
    const durationMs = explicit || (audioMs ? audioMs + 600 : estimate);
    return {
      action: "media", kind: "audio", src: `assets/${audioFiles.get(i)}`, poster: `assets/slide-${i + 1}.png`,
      durationMs,
      ...(subtitle ? { subtitle: { text: subtitle } } : {}),
      mode: "audio",
    };
  }
  return {
    action: "media", kind: "image", src: `assets/slide-${i + 1}.png`,
    durationMs: explicit || estimate,
    ...(text ? { narration: text } : {}),
    ...(text ? { subtitle: { mode: "tts" } } : {}),
    mode: text ? "tts" : "image",
  };
});
scene.steps = mapping.map(({ mode: _mode, ...step }) => step);
scene.output = { format: "mp4", crf: 23, preset: "veryfast", gpu: false, chapters: false };
writeFileSync(scenePath, JSON.stringify(scene, null, 2));

// 4) run Video Studio
const rec = await run(process.execPath, [vsCli, "record", projectKey, "--auto", "--json"], { cwd: path.dirname(vsCli) });
const doneLine = (rec.stdout + "\n" + rec.stderr).split("\n").find((l) => l.trim().startsWith("[done] "));
const videoPath = doneLine ? doneLine.trim().slice("[done] ".length).trim() : "";
if (rec.code !== 0 || !videoPath || !existsSync(videoPath)) {
  console.error("Video Studio run failed:\n" + (rec.stderr || rec.stdout).slice(-4000));
  process.exit(1);
}
copyFileSync(videoPath, out);
const summary = { ok: true, deck: deckAbs, project: projectKey, projectDir, video: out, source: videoPath, slides: shotFiles.length, hiddenSkipped, narrationSlides: narration.slides.length, mapping: mapping.map((s, i) => ({ slide: i + 1, mode: s.mode, durationMs: s.durationMs || null, subtitle: !!s.subtitle })) };
if (args.json) console.log(JSON.stringify(summary));
else {
  console.log(`video exported: ${out}`);
  console.log(`  project ${projectKey} (${projectDir})`);
  console.log(`  ${shotFiles.length} slide(s)${hiddenSkipped ? ` (${hiddenSkipped} hidden skipped)` : ""}, narration ${narration.slides.length} page(s)`);
}
