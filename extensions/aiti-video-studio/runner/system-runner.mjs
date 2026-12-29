#!/usr/bin/env node
/**
 * system-runner — deterministic desktop surface runner (Linux/X11 P1).
 *
 * Records the X display with ffmpeg x11grab and drives OS actions through
 * xdotool/wmctrl. It emits the same JSONL step events as runner.mjs, so jobs,
 * timeline, TTS and compose stay shared. Browser-only features (overlays,
 * selectors, jpeg-stitch) do not apply here.
 */
import { spawn } from "node:child_process";
import { spawnBin } from "./spawn-bin.mjs";
import { execFile, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPlaywright, startCaptionServer, openWidgetWindow, openChromeWindow, CAPTION_TITLE, captionUrl } from "./caption-server.mjs";
import { ensureBrowserExecutable } from "./browser.mjs";
import { startBrowserScreencast, stitchBrowserSegment } from "./screencast.mjs";
import { McpStdioClient } from "./mcp-client.mjs";
import { captureInput, screenshotArgs, supportedNativeActions, systemAudioArgs, listAudioDevices, resolveLoopbackDevice, parseAvfoundationScreenIndex } from "./platform-capture.mjs";
import { startDesktopCovers, stopDesktopCovers } from "./desktop-cover.mjs";
import { applyDesktopMosaic, mosaicRegions } from "./desktop-mosaic.mjs";
import { buildNativeInput, buildScreenBox, buildWindowBox, foregroundWindowCommand, runNativeInput, runNativeQuery } from "./platform-input.mjs";
import { aiToolAllowed, toolNumber as toolNumberImpl, toolString as toolStringImpl, truncateResult } from "./ai-tools.mjs";
import { runEnvironmentSetup, cleanupEnvironment, runVerifyPass, evalVerifyEntry, formatVerifyFailures } from "./env-setup.mjs";
import { runPostCompleteScript } from "./post-complete.mjs";
import { effectiveExpect, effectiveGuard, resolveChecksConfig, runChecks } from "./checks.mjs";
import { ANNOTATE_WINDOW_TITLE, annotatePageHtml, atToBox, normalizeAnnotate, planAnnotateLayout, rectToBox, resolveAnnotateConfig } from "./annotate.mjs";
// local aliases so the desktop executor reads like the browser one
const toolString = (v, max = 2000) => toolStringImpl(v, max);
const toolNumber = (v, dflt, min, max) => toolNumberImpl(v, dflt, min, max);
void truncateResult;

const jobFile = process.argv.includes("--job") ? process.argv[process.argv.indexOf("--job") + 1] : "";
if (!jobFile) { console.error("system-runner: --job required"); process.exit(2); }
const job = JSON.parse(readFileSync(jobFile, "utf8"));
const scene = job.scene || {};
const runDir = job.runDir;
const shotsDir = job.shotsDir || join(runDir, "shots");
mkdirSync(shotsDir, { recursive: true });

const display = process.env.DISPLAY || "";
const nativePlatform = process.platform;
const isLinux = nativePlatform === "linux";
const capture = scene.system?.capture || {};
const region = capture.region || {};
let width = Math.max(200, Number(region.width) || Number(job.viewport?.width) || 1280);
let height = Math.max(200, Number(region.height) || Number(job.viewport?.height) || 720);
let x = Math.max(0, Number(region.x) || 0);
let y = Math.max(0, Number(region.y) || 0);
const captureWindow = String(capture.window || "").trim();
const fps = Math.max(5, Math.min(60, Number(capture.fps) || 30));
let origin = performance.now();
const now = () => Math.round(performance.now() - origin);
const emit = (o) => { try { process.stdout.write(JSON.stringify(o) + "\n"); } catch { /* closed */ } };
const pad2 = (n) => String(n).padStart(2, "0");

// Live controls from the server (stdin JSONL), same semantics as runner.mjs.
const control = { paused: false, skip: false, jumpTo: null, waiters: new Set() };
function controlWake() { for (const wake of control.waiters) wake(); control.waiters.clear(); }
async function waitIfPaused() { while (control.paused) await new Promise((r) => control.waiters.add(r)); }
async function controlSleep(ms) {
  if (!(ms > 0)) return;
  await waitIfPaused();
  if (control.skip || control.jumpTo !== null) return;
  await new Promise((resolve) => {
    const done = () => { clearTimeout(timer); control.waiters.delete(done); resolve(); };
    const timer = setTimeout(done, ms);
    control.waiters.add(done);
  });
  await waitIfPaused();
}
// Variable scope for ai-decide outputs on the desktop surface (no templating today;
// ai-decide still writes here so later steps could read it in future revisions).
const varsScope = { ...(job.vars || {}) };

const pendingAnswers = new Map(); // "<kind>:<id>" → resolver(msg)
const desktopTools = { window: null, shotsDir: null, region: null };

// ── pre-launch environment (scene.setup) — same lifecycle as the browser runner ──
let envSetup = null;
let envCleaned = false;
/** Cleanup phase runs exactly once (success path or fatal handler). */
async function cleanupSetupEnv(opts = {}) {
  if (!envSetup || envCleaned) return null;
  envCleaned = true;
  return cleanupEnvironment(envSetup, { emit, ...opts });
}

/**
 * Pre-flight verify pass (setup.verify[]). Desktop recordings have no DOM, so page-based
 * asserts run in a throwaway headless browser (verification only, never recorded) while
 * status-only entries skip the browser entirely (node-side fetch).
 */
async function runPreflightVerify(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return;
  const needsPage = list.some((e) => e?.url || (Array.isArray(e?.asserts) ? e.asserts : []).some((a) => String(a?.kind || "") !== "status"));
  if (!needsPage) { await runVerifyPass(null, list, { emit }); return; }
  const { chromium } = await loadPlaywright();
  const executablePath = job.browser?.executablePath || ensureBrowserExecutable({ chromium, choice: job.browser?.choice || job.browserChoice, env: process.env, log: (m) => emit({ t: "warn", msg: `browser: ${m}` }) }).executablePath;
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
  } catch (e) {
    if (!/sandbox|SUID/i.test(String(e?.message || e))) throw e;
    emit({ t: "warn", msg: `verify browser launch failed (${String(e?.message || e).slice(0, 120)}), retrying with --no-sandbox` });
    browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
  }
  try {
    const vctx = await browser.newContext();
    const vpage = await vctx.newPage();
    await runVerifyPass(vpage, list, { emit, projectDir: job.projectDir, sharedRoot: job.sharedRoot, mode: job.mode === "live" ? "live" : "record" });
  } finally {
    await browser.close().catch(() => { /* gone */ });
  }
}

/** Ask the server for an answer (decision / fix) and wait for it. */
function askServer(req, timeoutMs) {
  return new Promise((resolve) => {
    const key = `${String(req.t).replace("-request", "")}:${req.id ?? req.i}`;
    const timer = setTimeout(() => { pendingAnswers.delete(key); resolve({ timeout: true }); }, timeoutMs);
    pendingAnswers.set(key, (m) => { clearTimeout(timer); resolve(m); });
    emit(req);
  });
}

/** Execute one desktop tool (system-runner has no DOM; evidence is windows + screenshot). */
async function runDesktopTool(name, args = {}, opts = {}) {
  if (!aiToolAllowed(name, { mutations: opts.mutations, surface: "desktop" })) {
    return { ok: false, error: `tool not allowed: ${name}` };
  }
  try {
    if (name === "desktop.windows") {
      const rows = await listDesktopWindowsSafe();
      return { ok: true, result: { windows: rows.slice(0, 60), region: desktopTools.region, display } };
    }
    if (name === "desktop.assert") {
      const title = toolString(args.title, 200);
      if (!title) return { ok: false, error: "title required" };
      const state = ["exists", "absent", "focused", "title"].includes(String(args.state)) ? String(args.state) : "exists";
      const timeout = toolNumber(args.timeoutMs, 3000, 100, 10000);
      const deadline = Date.now() + timeout;
      let rows = [];
      // Window state is polled by necessity: the desktop has no event stream for
      // "a window with this title appeared", and assertions are short-lived.
      do {
        rows = await listDesktopWindowsSafe();
        const hit = rows.find((w) => String(w.title || "").includes(title));
        const focused = await focusedWindowTitle();
        const passed = state === "exists" ? Boolean(hit)
          : state === "absent" ? !hit
          : state === "focused" ? String(focused || "").includes(title)
          : Boolean(hit) && String(hit.title || "").includes(toolString(args.text, 200));
        if (passed) return { ok: true, result: { title, state, passed: true, focused: focused || null } };
        if (Date.now() >= deadline) {
          return { ok: true, result: { title, state, passed: false, focused: focused || null, windows: rows.slice(0, 20), reason: `no window matching "${title}" satisfies ${state}` } };
        }
        await new Promise((r) => setTimeout(r, 200));
      } while (true);
    }
    if (name === "desktop.screenshot") {
      const dir = desktopTools.shotsDir || runDir;
      const stem = toolString(args.name || `shot-${Date.now()}`, 48).replace(/[^A-Za-z0-9_-]+/g, "-");
      const rel = `ai-tools/${stem}.png`;
      mkdirSync(join(dir, "ai-tools"), { recursive: true });
      const out = join(dir, rel);
      await runFile("ffmpeg", [...screenshotArgs(nativePlatform, { width, height, x: 0, y: 0, fps, display, outFile: out })], 20000);
      return { ok: true, result: { file: rel } };
    }
    if (name === "desktop.click" || name === "desktop.dblclick") {
      const x = toolNumber(args.x, NaN, 0, width);
      const y = toolNumber(args.y, NaN, 0, height);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: "x and y required" };
      const at = `${Math.round(x)},${Math.round(y)}`;
      const action = name === "desktop.dblclick" ? "os-dblclick" : "os-click";
      await doOs({ action, at, button: String(args.button || "left"), window: args.window });
      return { ok: true, result: { at } };
    }
    if (name === "desktop.type") {
      const text = toolString(args.text, 2000);
      if (!text) return { ok: false, error: "text required" };
      await doOs({ action: "os-type", text, delayMs: toolNumber(args.delayMs, 0, 0, 500) });
      return { ok: true, result: { length: text.length } };
    }
    if (name === "desktop.key") {
      const key = toolString(args.key, 60);
      if (!key) return { ok: false, error: "key required" };
      await doOs({ action: "os-key", key });
      return { ok: true, result: { key } };
    }
    if (name === "desktop.scroll") {
      const x = toolNumber(args.x, Math.round(width / 2), 0, width);
      const y = toolNumber(args.y, Math.round(height / 2), 0, height);
      await doOs({ action: "os-scroll", at: `${Math.round(x)},${Math.round(y)}`, dy: toolNumber(args.dy, 300, -20000, 20000), dx: toolNumber(args.dx, 0, -20000, 20000) });
      return { ok: true, result: { x: Math.round(x), y: Math.round(y) } };
    }
    if (name === "desktop.focus") {
      const title = toolString(args.title, 200);
      if (!title) return { ok: false, error: "title required" };
      await doOs({ action: "os-focus", title });
      return { ok: true, result: { title } };
    }
    if (name === "desktop.window") {
      const title = toolString(args.title, 200);
      if (!title) return { ok: false, error: "title required" };
      await doOs({ action: "os-window", title, x: args.x, y: args.y, width: args.width, height: args.height });
      return { ok: true, result: { title } };
    }
    return { ok: false, error: `unknown desktop tool: ${name}` };
  } catch (e) {
    return { ok: false, error: toolString(e?.message || e, 400) };
  }
}

/** Title of the currently focused window (best effort per platform). */
async function focusedWindowTitle() {
  try {
    const { file, args } = foregroundWindowCommand(nativePlatform);
    return String(await runFile(file, args, 6000)).trim();
  } catch {
    // Some minimal X setups answer getactivewindow with a stale window id;
    // getwindowfocus still reports the input focus.
    if (isLinux) {
      try { return String(await runFile("xdotool", ["getwindowfocus", "getwindowname"], 6000)).trim(); } catch { /* no focus info */ }
    }
    return "";
  }
}

/** Focused window id as a number (X11); null when the platform cannot report it. */
async function focusedWindowId() {
  if (!isLinux) return null;
  for (const args of [["getactivewindow"], ["getwindowfocus"]]) {
    try {
      const raw = String(await runFile("xdotool", args, 6000)).trim();
      const n = Number.parseInt(raw, 10);
      if (Number.isFinite(n) && n > 0) return n;
    } catch { /* try the next probe */ }
  }
  return null;
}

async function listDesktopWindowsSafe() {
  try {
    if (isLinux) {
      // -x adds the WM_CLASS column (instance.class), which window checks can match.
      const out = await runFile("wmctrl", ["-lGx"], 8000).catch(() => "");
      return String(out).split("\n").filter(Boolean).slice(0, 60).map((line) => {
        // id desktop x y w h class host title — host is one token, the title is the rest
        // (a whitespace-splitting parser loses single-word titles).
        const m = /^(\S+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+\S+\s*(.*)$/.exec(line.trim());
        if (!m) return null;
        return { id: m[1], desktop: m[2], x: Number(m[3]), y: Number(m[4]), width: Number(m[5]), height: Number(m[6]), class: m[7] || "", title: m[8] || "" };
      }).filter(Boolean);
    }
    const box = await windowGeometry(captureWindow || "");
    return [{ title: captureWindow || "(capture region)", x: box.x, y: box.y, width: box.width, height: box.height }];
  } catch { return []; }
}

function startStdinReader() {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg && msg.kind === "tool") {
      const id = String(msg.id || "");
      const name = String(msg.name || "");
      // live controls: while paused, mutating desktop tools wait for resume (they would
      // otherwise move the mouse under the presenter's cursor).
      if (control.paused) {
        emit({ t: "tool-result", id, name, ok: false, result: null, error: "runner paused (live control); resume before driving the desktop" });
        return;
      }
      void runDesktopTool(name, msg.args && typeof msg.args === "object" ? msg.args : {}, { mutations: msg.mutations !== false })
        .then((r) => emit({ t: "tool-result", id, name, ok: r.ok, result: r.result ?? null, error: r.error ?? null }))
        .catch((e) => emit({ t: "tool-result", id, name, ok: false, result: null, error: String(e?.message || e) }));
      return;
    }
    if (msg && msg.kind && msg.kind !== "control") {
      const key = `${msg.kind}:${msg.id ?? msg.i}`;
      const resolve = pendingAnswers.get(key);
      if (resolve) { pendingAnswers.delete(key); resolve(msg); }
      return;
    }
    if (!msg || msg.kind !== "control") return;
    const action = String(msg.action || "");
    if (action === "pause") {
      control.paused = true;
      if (ttsProc) { try { ttsProc.kill("SIGSTOP"); } catch { /* gone */ } }
    } else if (action === "resume") {
      control.paused = false;
      if (ttsProc) { try { ttsProc.kill("SIGCONT"); } catch { /* gone */ } }
    } else if (action === "skip") {
      control.skip = true;
      stopTts();
    } else if (action === "jump") {
      const step = Number(msg.step);
      if (Number.isInteger(step) && step >= 0) { control.jumpTo = step; control.skip = true; stopTts(); }
    }
    controlWake();
    emit({ t: "control-state", paused: control.paused, action });
  });
}

function runFile(file, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${file} failed: ${String(stderr || err.message).slice(-600)}`));
      else resolve(String(stdout || ""));
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Math.min(600000, Number(ms) || 0))));

async function windowGeometry(title) {
  if (!isLinux) {
    const out = await runNativeQuery(buildWindowBox(nativePlatform, title));
    const [gx, gy, gw, gh] = out.split(/[,\s]+/).map(Number);
    if (![gx, gy, gw, gh].every(Number.isFinite) || gw <= 0 || gh <= 0) throw new Error(`invalid ${nativePlatform} window geometry: ${out}`);
    return { x: Math.round(gx), y: Math.round(gy), width: Math.round(gw), height: Math.round(gh) };
  }
  // Resolve the client window, then ask xwininfo for its absolute position.
  // xdotool/wmctrl coordinates include the reparenting frame twice for some
  // clients (xmessage), so only their ids/titles are trusted here.
  const readXwininfo = async (id) => {
    const out = await runFile("xwininfo", ["-id", String(id)], 8000);
    const num = (re) => { const m = re.exec(out); return m ? Number(m[1]) : NaN; };
    const x = num(/Absolute upper-left X:\s*(-?\d+)/);
    const y = num(/Absolute upper-left Y:\s*(-?\d+)/);
    const width = num(/Width:\s*(\d+)/);
    const height = num(/Height:\s*(\d+)/);
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
    return { x, y, width, height };
  };
  // Prefer xdotool's client ids. wmctrl -lG returns the reparenting frame for
  // some clients, whose xwininfo position is the frame origin (the x11grab
  // region then includes the frame/titlebar and can miss the client pixels).
  try {
    const ids = (await runFile("xdotool", ["search", "--name", String(title)], 8000)).trim().split("\n").filter(Boolean);
    for (const id of ids.reverse()) {
      const box = await readXwininfo(id);
      if (box) return box;
    }
  } catch { /* fallback to wmctrl */ }
  try {
    const out = await runFile("wmctrl", ["-lG"], 8000);
    const re = new RegExp(String(title));
    for (const line of out.split("\n")) {
      const m = /^(\S+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+\s+(.*)$/.exec(line.trim());
      if (!m || !re.test(m[7] || "")) continue;
      const box = await readXwininfo(m[1]);
      if (box) return box;
    }
  } catch { /* optional */ }
  throw new Error(`window not found: ${title}`);
  throw new Error(`invalid window geometry: ${title}`);
}

/** at: {x,y} normalized 0..1, or {px, py} pixels; region or window-relative. */
function coord(at, win = null, fallback = { x: 0.5, y: 0.5 }) {
  const p = at && typeof at === "object" ? at : fallback;
  const w = win ? win.width : width;
  const h = win ? win.height : height;
  const px = p.px !== undefined ? Number(p.px) : p.x !== undefined ? Number(p.x) * w : Number(fallback.x) * w;
  const py = p.py !== undefined ? Number(p.py) : p.y !== undefined ? Number(p.y) * h : Number(fallback.y) * h;
  const baseX = win ? win.x : x;
  const baseY = win ? win.y : y;
  const cx = Math.round(baseX + Math.max(0, Math.min(w - 1, px)));
  const cy = Math.round(baseY + Math.max(0, Math.min(h - 1, py)));
  return { x: cx, y: cy };
}

async function windowClientId(title) {
  try {
    const out = await runFile("wmctrl", ["-lG"], 8000);
    const re = new RegExp(String(title));
    for (const line of out.split("\n")) {
      const m = /^(\S+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+\s+(.*)$/.exec(line.trim());
      if (m && re.test(m[7] || "")) return parseInt(m[1], 16);
    }
  } catch { /* fallback */ }
  const ids = (await runFile("xdotool", ["search", "--name", String(title)], 8000)).trim().split("\n").filter(Boolean);
  if (!ids.length) throw new Error(`window not found: ${title}`);
  return Number(ids[ids.length - 1]);
}

async function screenGeometry() {
  if (!isLinux) {
    const out = await runNativeQuery(buildScreenBox(nativePlatform));
    const [gx, gy, gw, gh] = out.split(/[,\s]+/).map(Number);
    if (![gx, gy, gw, gh].every(Number.isFinite) || gw <= 0 || gh <= 0) throw new Error(`invalid ${nativePlatform} screen geometry: ${out}`);
    return { x: Math.round(gx), y: Math.round(gy), width: Math.round(gw), height: Math.round(gh) };
  }
  const out = await runFile("xdpyinfo", [], 5000);
  const m = /dimensions:\s+(\d+)x(\d+)/.exec(out);
  if (!m) throw new Error("cannot read screen dimensions from xdpyinfo");
  return { width: Number(m[1]), height: Number(m[2]) };
}

async function monitorGeometry(spec) {
  const out = await runFile("xrandr", ["--listmonitors"], 8000);
  const monitors = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+):\s+([+*]*)(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    monitors.push({ index: Number(m[1]), name: m[3], output: (m[8] || m[3]).trim(), width: Number(m[4]), height: Number(m[5]), x: Number(m[6]), y: Number(m[7]), primary: m[2].includes("*") });
  }
  if (!monitors.length) throw new Error("xrandr reports no monitors");
  const wanted = String(spec || "").trim();
  const found = wanted === "primary" ? monitors.find((m) => m.primary) || monitors[0]
    : monitors.find((m) => m.name === wanted || m.output === wanted || String(m.index) === wanted);
  if (!found) throw new Error(`monitor not found: ${wanted} (available: ${monitors.map((m) => m.name).join(", ")})`);
  return { x: found.x, y: found.y, width: found.width, height: found.height, name: found.name };
}

async function focusWindow(title, klass) {
  if (!isLinux) {
    if (!title) throw new Error("window title is required for native focus");
    const desc = buildNativeInput(nativePlatform, "os-focus", { title }, { x: 0, y: 0 });
    if (!desc) throw new Error(`window focus is not implemented on ${nativePlatform}`);
    await runNativeInput(desc);
    return;
  }
  if (title) {
    try { await runFile("wmctrl", ["-a", String(title)], 8000); return; } catch { /* fallback */ }
    // xdotool search returns the WM frame and the client; activating the frame
    // can fail with _NET_WM_DESKTOP, so try every id (client last).
    const ids = (await runFile("xdotool", ["search", "--name", String(title)], 8000)).trim().split("\n").filter(Boolean);
    for (const id of ids.reverse()) {
      try { await runFile("xdotool", ["windowactivate", "--sync", id], 8000); return; } catch { /* next */ }
    }
  }
  if (klass) {
    const ids = (await runFile("xdotool", ["search", "--class", String(klass)], 8000)).trim().split("\n").filter(Boolean);
    for (const id of ids.reverse()) {
      try { await runFile("xdotool", ["windowactivate", "--sync", id], 8000); return; } catch { /* next */ }
    }
  }
  throw new Error(`window not found: ${title || klass || "(empty)"}`);
}

async function waitWindow(title, timeoutMs) {
  if (!isLinux) { await focusWindow(title); return; }
  const secs = Math.max(1, Math.ceil(Math.max(1000, Number(timeoutMs) || 10000) / 1000));
  await runFile("timeout", [String(secs), "xdotool", "search", "--sync", "--name", String(title)], (secs + 2) * 1000);
}

async function screenshot(name) {
  const file = `${String(name || `desktop-${now()}`).replace(/[^A-Za-z0-9._-]+/g, "-")}.png`;
  const out = join(shotsDir, file);
  if (isLinux && followById) {
    await runFile("ffmpeg", [
      "-y", "-f", "x11grab", "-window_id", String(captureWindowId), "-draw_mouse", "0",
      "-video_size", `${width}x${height}`, "-i", display,
      "-frames:v", "1", out,
    ], 20000);
  } else if (nativePlatform === "darwin") {
    await runFile("/usr/bin/caffeinate", ["-u", "-t", "2"], 5000).catch(() => {});
    const full = `${out}.full.png`;
    await runFile("/usr/sbin/screencapture", ["-x", "-t", "png", full], 20000);
    await runFile("ffmpeg", ["-y", "-loglevel", "error", "-i", full, "-vf", `crop=${Math.round(width)}:${Math.round(height)}:${Math.round(x)}:${Math.round(y)}`, "-frames:v", "1", out], 20000);
    try { rmSync(full, { force: true }); } catch { /* none */ }
  } else {
    await runFile("ffmpeg", screenshotArgs(nativePlatform, { width, height, x, y, fps, display, outFile: out }), 20000);
  }
  emit({ t: "shot", i: -1, file });
  return file;
}

async function ensureBrowser(step = {}) {
  if (browserPage) return browserPage;
  const bw = Math.max(400, Number(scene.browser?.width) || width);
  const bh = Math.max(300, Number(scene.browser?.height) || height);
  const url = String(step.url || scene.browser?.url || scene.target?.url || "about:blank");
  const appMode = scene.browser?.appMode === true || scene.browser?.kiosk === true;
  const mon = job.displayMonitor && Number(job.displayMonitor.w) > 0 ? job.displayMonitor : null;
  const args = [
    `--window-size=${bw},${bh}`, `--window-position=${Number(mon?.x) || 0},${Number(mon?.y) || 0}`,
    "--no-first-run", "--no-default-browser-check",
    ...(appMode ? [`--app=${url}`] : []),
    ...(scene.browser?.kiosk === true ? ["--kiosk"] : []),
    ...(Array.isArray(scene.browser?.args) ? scene.browser.args.map(String) : []),
  ];
  const { chromium } = await loadPlaywright();
  const executablePath = job.browser?.executablePath || ensureBrowserExecutable({ chromium, choice: job.browser?.choice || job.browserChoice, env: process.env, log: (m) => emit({ t: "warn", msg: `browser: ${m}` }) }).executablePath;
  if (appMode) {
    const profile = String(scene.browser?.profile || "").trim();
    const userDataDir = profile ? join(job.projectDir, profile) : join(runDir, ".browser-profile");
    // Persistent context is the reliable way to control a Chromium --app window:
    // Playwright exposes the app page directly (verified on Linux/X11).
    browserSession = await chromium.launchPersistentContext(userDataDir, {
      executablePath, headless: false, args, viewport: { width: bw, height: bh },
    });
    browserPage = browserSession.pages()[0] || await browserSession.newPage();
  } else {
    browserSession = await chromium.launch({ executablePath, headless: false, args });
    browserPage = await browserSession.newPage({ viewport: { width: bw, height: bh } });
  }
  if (browserPage.url() !== url) {
    await browserPage.goto(url, { waitUntil: String(step.waitUntil || "domcontentloaded"), timeout: Math.max(1000, Number(step.timeoutMs) || 30000) });
  }
  await browserPage.bringToFront().catch(() => {});
  return browserPage;
}

async function startMcp() {
  if (mcp || mcpDisabled) return;
  const configured = String(scene.system?.mcp?.command || process.env.AITI_COMPUTER_USE_CMD || "npx").trim();
  const args = Array.isArray(scene.system?.mcp?.args)
    ? scene.system.mcp.args.map(String)
    : (configured === "npx" ? ["--yes", "computer-use-mcp"] : []);
  mcp = new McpStdioClient({ command: configured, args, cwd: job.projectDir, env: process.env });
  await mcp.start();
}

async function mcpTry(action, args = {}) {
  if (!useMcp || mcpDisabled) return false;
  try {
    await startMcp();
    await mcp.callTool(mcpTool, { action, ...args });
    return true;
  } catch (e) {
    mcpDisabled = true;
    emit({ t: "warn", msg: `computer-use MCP failed; falling back to native input: ${String(e?.message || e)}` });
    try { await mcp?.close(); } catch { /* gone */ }
    mcp = null;
    return false;
  }
}

async function doBrowser(step) {
  const action = String(step.action || "");
  const page = await ensureBrowser(step);
  if (browserSegmentsEnabled && !browserSeg) {
    const dir = join(runDir, "browser-segments", `seg-${pad2(browserSegSeq++)}-frames`);
    const rec = await startBrowserScreencast(page, { dir, size: browserSegSize, quality: browserSegQuality, fps: browserSegFps });
    browserSeg = { rec, dir, wallStartMs: stepWallStart || Date.now() };
  }
  if (action === "browser-open") {
    if (step.url) await page.goto(String(step.url), { waitUntil: String(step.waitUntil || "domcontentloaded"), timeout: Math.max(1000, Number(step.timeoutMs) || 30000) });
    await page.bringToFront().catch(() => {});
    return;
  }
  if (action === "browser-goto") {
    await page.goto(String(step.url), { waitUntil: String(step.waitUntil || "domcontentloaded"), timeout: Math.max(1000, Number(step.timeoutMs) || 30000) });
    return;
  }
  if (action === "browser-click") {
    await page.click(String(step.selector), { button: String(step.button || "left"), clickCount: Math.max(1, Math.min(5, Number(step.clickCount) || 1)), timeout: Math.max(1000, Number(step.timeoutMs) || 30000) });
    return;
  }
  if (action === "browser-type") {
    const delay = Math.max(0, Math.min(500, Number(step.delayMs) || 25));
    await page.click(String(step.selector), { timeout: 30000 });
    await page.type(String(step.selector), String(step.text || ""), { delay });
    return;
  }
  if (action === "browser-key") {
    await page.keyboard.press(String(step.key || ""));
    return;
  }
  if (action === "browser-waitFor") {
    await page.locator(String(step.selector)).waitFor({ state: String(step.state || "visible"), timeout: Math.max(1000, Number(step.timeoutMs) || 30000) });
    return;
  }
  if (action === "browser-scroll") {
    const dy = Number(step.dy) || 0, dx = Number(step.dx) || 0;
    if (step.selector) await page.locator(String(step.selector)).scrollIntoViewIfNeeded({ timeout: Math.max(1000, Number(step.timeoutMs) || 30000) });
    else await page.mouse.wheel(dx, dy);
    return;
  }
  if (action === "browser-evaluate") {
    await page.evaluate(String(step.fn));
    return;
  }
  if (action === "browser-screenshot") {
    const name = `${String(step.name || `browser-${now()}`).replace(/[^A-Za-z0-9._-]+/g, "-")}.png`;
    await page.screenshot({ path: join(shotsDir, name) });
    emit({ t: "shot", i: -1, file: name });
    return name;
  }
  throw new Error(`unsupported browser action: ${action}`);
}

/** Geometry probe for `inspect` steps on the hybrid visible browser (no DOM on the desktop itself). */
async function doInspect(step, index) {
  if (!browserPage) throw new Error("inspect on the desktop surface needs an open visible browser (browser-open first)");
  const page = browserPage;
  const selectors = (Array.isArray(step.selectors) ? step.selectors : [step.selectors])
    .map((sel) => String(sel || "").trim()).filter(Boolean).slice(0, 20);
  if (!selectors.length) throw new Error("inspect: selectors required");
  const viewport = page.viewportSize() || { width: 0, height: 0 };
  const geo = await page.evaluate(() => ({ dpr: window.devicePixelRatio || 1, x: window.scrollX || 0, y: window.scrollY || 0 }))
    .catch(() => ({ dpr: 1, x: 0, y: 0 }));
  const items = [];
  for (const selector of selectors) {
    const loc = page.locator(selector);
    const count = await loc.count().catch(() => 0);
    const first = loc.first();
    const visible = count > 0 ? await first.isVisible().catch(() => false) : false;
    const box = count > 0 ? await first.boundingBox().catch(() => null) : null;
    let boxes;
    if (step.all === true && count > 0) {
      boxes = [];
      for (let k = 0; k < Math.min(count, 20); k++) {
        const b = await loc.nth(k).boundingBox().catch(() => null);
        if (b) boxes.push(b);
      }
    }
    items.push({ selector, count, visible, box, ...(boxes ? { boxes } : {}) });
  }
  const payload = {
    t: "inspect", i: index, kind: "action", name: String(step.name || ""), url: page.url(),
    viewport, dpr: geo.dpr, scroll: { x: geo.x, y: geo.y }, items,
  };
  emit(payload);
  try {
    const suffix = step.name ? `-${String(step.name).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40)}` : "";
    writeFileSync(join(shotsDir, `inspect-${pad2(index)}${suffix}.json`), JSON.stringify(payload, null, 2), "utf8");
  } catch { /* artifact is best effort */ }
}

async function stopBrowser() {
  if (!browserSession) return;
  const b = browserSession; browserSession = null; browserPage = null;
  try { await b.close(); } catch { /* gone */ }
}

/**
 * `verify` step action on the desktop surface: the assertions target the hybrid visible
 * browser window (desktop recordings have no DOM). `ensureBrowser` performs the optional
 * navigation, so the entry is evaluated without a second goto.
 */
async function doVerifyStep(step) {
  const page = await ensureBrowser(step);
  const { failures } = await evalVerifyEntry(page, { ...step, url: undefined }, { projectDir: job.projectDir, sharedRoot: job.sharedRoot });
  if (failures.length) throw new Error(formatVerifyFailures(failures, `verify${step.name ? ` "${step.name}"` : ""}`));
}

async function finishBrowserSegment(i, tStart, tEnd) {
  if (!browserSeg) return;
  const seg = browserSeg; browserSeg = null;
  try {
    let frames = await seg.rec.stop();
    if (!frames.length && browserPage) {
      const file = "frame-0000000.png";
      await browserPage.screenshot({ path: join(seg.dir, file) });
      frames = [{ file, tsSec: Date.now() / 1000, arrivalMs: Date.now() }];
    }
    if (!frames.length) return;
    const rel = `browser-segments/seg-${pad2(i)}.mp4`;
    mkdirSync(join(runDir, "browser-segments"), { recursive: true });
    const job = stitchBrowserSegment({
      frameDir: seg.dir, outFile: join(runDir, rel), frames,
      targetDurationMs: Math.max(1, tEnd - tStart), wallStartMs: seg.wallStartMs,
      fps: browserSegFps, size: browserSegSize, ffmpeg: "ffmpeg",
    }).then((res) => {
      if (res) emit({ t: "browser-segment", i, file: rel, durationMs: res.durationMs, frames: res.frames, leadMs: res.leadMs });
    }).catch((e) => emit({ t: "warn", i, msg: `browser segment stitch failed: ${String(e?.message || e)}` }));
    browserSegJobs.push(job);
  } catch (e) {
    emit({ t: "warn", i, msg: `browser segment capture failed: ${String(e?.message || e)}` });
  }
}

async function discardBrowserSegment() {
  if (!browserSeg) return;
  const seg = browserSeg; browserSeg = null;
  try { await seg.rec.stop(); } catch { /* page closed */ }
  try { const { rmSync } = await import("node:fs"); rmSync(seg.dir, { recursive: true, force: true }); } catch { /* leftover */ }
}

async function osLaunch(step) {
  const app = String(step.app || "");
  if (!/^[A-Za-z0-9._+-]+$/.test(app)) throw new Error(`invalid app ${JSON.stringify(app)}`);
  const allow = (process.env.AITI_OS_APPS || "xmessage,xterm,xclock,gnome-terminal,firefox,google-chrome,chromium,microsoft-edge").split(",").map((s) => s.trim()).filter(Boolean);
  if (!allow.includes(app)) throw new Error(`app not in AITI_OS_APPS whitelist: ${app}`);
  const child = spawn(app, Array.isArray(step.args) ? step.args.map(String) : [], { detached: true, stdio: "ignore" });
  // A missing binary emits 'error' asynchronously; without a listener the runner dies
  // (ai-fix could never recover a bad `app`).
  let spawnError = null;
  child.once("error", (e) => { spawnError = e; });
  child.unref();
  await new Promise((r) => setTimeout(r, 60));
  if (spawnError) throw new Error(`cannot launch ${app}: ${String(spawnError.message || spawnError).slice(0, 200)}`);
  if (step.waitForWindow) await waitWindow(String(step.waitForWindow), step.timeoutMs);
}

async function doOs(step, opts = {}) {
  const action = String(step.action || "");
  if (action.startsWith("browser-")) return doBrowser(step);
  if (action === "inspect") return doInspect(step, opts.index ?? 0);
  if (action === "verify") return doVerifyStep(step);
  const mcpInputActions = new Set(["os-click", "os-dblclick", "os-rightclick", "os-drag", "os-scroll", "os-type", "os-key"]);
  if (!isLinux && action !== "os-overlay" && !(useMcp && mcpInputActions.has(action)) && !supportedNativeActions(nativePlatform).includes(action)) {
    throw new Error(`${action} is not implemented on ${nativePlatform} yet${mcpInputActions.has(action) ? " (configure system.driver=mcp for computer-use input)" : ""}`);
  }
  if (action === "ai-decide") {
    const id = String(step.id || `decide-${opts.index ?? 0}`);
    const timeoutSec = Math.max(5, Number(step.timeout) || 60);
    const onTimeout = String(step.onTimeout || "ask-human");
    const prompt = String(step.prompt || "");
    const output = String(step.output || "");
    let shot = null;
    try {
      mkdirSync(join(runDir, "shots", "ai-tools"), { recursive: true });
      shot = `ai-tools/decision-${id}.png`;
      await runFile("ffmpeg", screenshotArgs(nativePlatform, { width, height, x: 0, y: 0, fps, display, outFile: join(runDir, "shots", shot) }), 20000);
    } catch { shot = null; }
    const windows = await listDesktopWindowsSafe();
    emit({ t: "evidence", i: opts.index ?? 0, shot, dom: null, windows });
    const totalWait = timeoutSec * 1000 + (onTimeout === "ask-human" ? 180_000 : 0);
    const answer = await askServer({
      t: "decision-request", id, i: opts.index ?? 0,
      prompt, output, schema: step.schema || null,
      until: step.until && typeof step.until === "object" ? step.until : null,
      shot, dom: null, surface: "desktop",
      windows, region: { x, y, width, height },
      vars: { ...(opts.vars || {}) }, timeoutSec, onTimeout,
    }, totalWait);
    if (answer.timeout) throw new Error(`ai-decide "${id}": no answer within ${Math.round(totalWait / 1000)}s (onTimeout=${onTimeout})`);
    if (answer.error) throw new Error(`ai-decide "${id}": ${answer.error}`);
    if (output.startsWith("var:") && opts.vars) opts.vars[output.slice(4)] = answer.value;
    emit({ t: "decision-resolved", id, via: answer.via || "ai" });
    return;
  }
  if (action === "os-overlay") {
    if (!scene.system?.overlayWindow) throw new Error("os-overlay requires system.overlayWindow");
    const cmd = String(step.cmd || "move");
    if (cmd === "show") { await startInteractiveOverlay(); return; }
    if (cmd === "hide" || cmd === "close") { await stopInteractiveOverlay(); return; }
    if (!interactiveOverlay?.proc?.stdin) throw new Error(`os-overlay ${cmd} requires an open overlay window`);
    const payload = { cmd };
    for (const key of ["x", "y", "width", "height", "url", "alwaysOnTop", "clickThrough", "zoom"]) {
      if (step[key] !== undefined) payload[key] = step[key];
    }
    try { interactiveOverlay.proc.stdin.write(JSON.stringify(payload) + "\n"); }
    catch (e) { throw new Error(`os-overlay ${cmd} failed: ${String(e?.message || e)}`); }
    await sleep(120);
    return;
  }
  if (action === "os-window") {
    const title = String(step.title || captureWindow || "");
    if (!title) throw new Error("os-window needs title");
    if (!isLinux) {
      const desc = buildNativeInput(nativePlatform, action, { ...step, title }, { x: 0, y: 0 });
      if (desc) { await runNativeInput(desc); return; }
    }
    const g = await windowGeometry(title);
    const nx = Number.isFinite(Number(step.x)) ? Math.round(Number(step.x)) : g.x;
    const ny = Number.isFinite(Number(step.y)) ? Math.round(Number(step.y)) : g.y;
    let nw = Number.isFinite(Number(step.width)) ? Math.max(100, Math.round(Number(step.width))) : g.width;
    let nh = Number.isFinite(Number(step.height)) ? Math.max(100, Math.round(Number(step.height))) : g.height;
    if (followById && (nw !== g.width || nh !== g.height)) {
      emit({ t: "warn", msg: "os-window resize is not supported while follow uses window_id; moving only (restart to change size)" });
      nw = g.width; nh = g.height;
    }
    const ids = (await runFile("xdotool", ["search", "--name", title], 8000)).trim().split("\n").filter(Boolean);
    if (!ids.length) throw new Error(`window not found: ${title}`);
    await runFile("wmctrl", ["-i", "-r", ids[ids.length - 1], "-e", `0,${nx},${ny},${nw},${nh}`], 8000);
    await sleep(180);
    return;
  }
  if (action === "os-wait") return controlSleep(step.ms);
  if (action === "os-launch") return osLaunch(step);
  if (action === "os-focus") {
    if (!isLinux) {
      const desc = buildNativeInput(nativePlatform, action, step, { x: 0, y: 0 });
      if (desc) { await runNativeInput(desc); return; }
      throw new Error(`os-focus is not implemented on ${nativePlatform} yet`);
    }
    try { await focusWindow(step.title, step.class); }
    catch (e) { emit({ t: "warn", msg: `os-focus skipped: ${String(e?.message || e)}` }); }
    return;
  }
  if (action === "os-waitFor") return waitWindow(step.title, step.timeoutMs);
  if (action === "os-screenshot") return screenshot(step.name);
  if (action === "os-click" || action === "os-dblclick" || action === "os-rightclick") {
    const win = step.window && isLinux ? await windowGeometry(step.window) : null;
    const p = coord(step.at, win);
    const button = String(step.button || (action === "os-rightclick" ? "3" : "1"));
    const count = action === "os-dblclick" ? 2 : Math.max(1, Math.min(5, Number(step.count) || 1));
    if (!isLinux) {
      const desc = buildNativeInput(nativePlatform, action, step, p);
      if (desc) { await runNativeInput(desc); return; }
    }
    if (await mcpTry(action === "os-rightclick" ? "right_click" : action === "os-dblclick" ? "double_click" : "left_click", { coordinate: [p.x, p.y] })) return;
    if (!isLinux) throw new Error(`${action} needs a working computer-use MCP on ${nativePlatform}`);
    await runFile("xdotool", ["mousemove", String(p.x), String(p.y), "click", "--repeat", String(count), "--delay", "80", button], 10000);
    return;
  }
  if (action === "os-drag") {
    const win = step.window && isLinux ? await windowGeometry(step.window) : null;
    const a = coord(step.from, win), b = coord(step.to, win);
    const button = String(step.button || "1");
    if (!isLinux) {
      const desc = buildNativeInput(nativePlatform, action, { ...step, fromPoint: a, toPoint: b }, a);
      if (desc) { await runNativeInput(desc); return; }
    }
    if (await mcpTry("mouse_move", { coordinate: [a.x, a.y] }) && await mcpTry("left_click_drag", { coordinate: [b.x, b.y] })) return;
    if (!isLinux) throw new Error(`os-drag needs a working computer-use MCP on ${nativePlatform}`);
    await runFile("xdotool", ["mousemove", String(a.x), String(a.y), "mousedown", button], 8000);
    await sleep(120);
    await runFile("xdotool", ["mousemove", String(b.x), String(b.y)], 8000);
    await sleep(120);
    await runFile("xdotool", ["mouseup", button], 8000);
    return;
  }
  if (action === "os-scroll") {
    const win = step.window && isLinux ? await windowGeometry(step.window) : null;
    const p = coord(step.at, win);
    const dy = Number(step.dy) || 0, dx = Number(step.dx) || 0;
    const direction = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? "up" : "down") : (dx < 0 ? "left" : "right");
    const amount = Math.max(1, Math.round(Math.abs(dy || dx || 120)));
    if (!isLinux) {
      const desc = buildNativeInput(nativePlatform, action, { ...step, dy }, p);
      if (desc) { await runNativeInput(desc); return; }
    }
    if (await mcpTry("scroll", { coordinate: [p.x, p.y], text: `${direction}:${amount}` })) return;
    if (!isLinux) throw new Error(`os-scroll needs a working computer-use MCP on ${nativePlatform}`);
    await runFile("xdotool", ["mousemove", String(p.x), String(p.y)], 8000);
    const button = dy < 0 || dx < 0 ? "4" : "5";
    // schema dy/dx are pixels, one wheel notch ~= 120px; cap at 30 notches.
    const n = Math.max(1, Math.min(30, Math.round(Math.abs(dy || dx || 1) / 120)));
    await runFile("xdotool", ["click", "--repeat", String(n), "--delay", "50", button], 15000);
    return;
  }
  if (action === "os-type") {
    const text = String(step.text || "");
    const useClipboard = step.ime === "clipboard" || /[^\x00-\x7F]/.test(text);
    if (!isLinux) {
      const desc = buildNativeInput(nativePlatform, action, step, { x: 0, y: 0 });
      if (desc) { await runNativeInput(desc); return; }
      if (await mcpTry("type", { text })) return;
      throw new Error(`os-type needs native input or a working computer-use MCP on ${nativePlatform}`);
    }
    if (!useClipboard && await mcpTry("type", { text })) return;
    if (useClipboard) {
      await new Promise((resolve, reject) => {
        const child = spawn("xclip", ["-selection", "clipboard", "-i"], { stdio: ["pipe", "ignore", "pipe"] });
        let err = "";
        child.stderr?.on("data", (d) => { err = (err + d.toString()).slice(-500); });
        child.on("error", reject);
        child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`xclip failed: ${err}`)));
        child.stdin?.end(text);
      });
      await runFile("xdotool", ["key", "--clearmodifiers", "ctrl+v"], 15000);
      await sleep(120);
    } else {
      const delay = Math.max(0, Math.min(500, Number(step.delayMs) || 25));
      await runFile("xdotool", ["type", "--delay", String(delay), "--", text], 120000);
    }
    return;
  }
  if (action === "os-key") {
    if (!isLinux) {
      const desc = buildNativeInput(nativePlatform, action, step, { x: 0, y: 0 });
      if (desc) { await runNativeInput(desc); return; }
      if (await mcpTry("key", { text: String(step.key || "") })) return;
      throw new Error(`os-key needs native input or a working computer-use MCP on ${nativePlatform}`);
    }
    if (await mcpTry("key", { text: String(step.key || "") })) return;
    if (!isLinux) throw new Error(`os-key needs a working computer-use MCP on ${nativePlatform}`);
    await runFile("xdotool", ["key", "--", String(step.key || "")], 15000);
    return;
  }
  throw new Error(`unsupported desktop action: ${action}`);
}

let ffmpeg = null;
let macRecorder = null;
let audioProc = null;
let overlayProc = null;
let ttsProc = null;
let ttsStopping = false;
let browserSession = null;
let browserPage = null;
const browserSegmentsEnabled = scene.browser?.captureSegments === true && job.mode !== "live";
const browserSegSize = { width: Math.max(320, Number(scene.browser?.width) || width), height: Math.max(240, Number(scene.browser?.height) || height) };
const browserSegFps = Math.max(10, Math.min(60, Number(scene.capture?.fps) || 30));
const browserSegQuality = Math.max(40, Math.min(100, Number(scene.capture?.quality) || 82));
let browserSeg = null;
let browserSegSeq = 0;
let stepWallStart = 0;
let followById = false;
let captureWindowId = null;
const browserSegJobs = [];
const useMcp = String(scene.system?.driver || "native") === "mcp";
const mcpTool = String(scene.system?.mcp?.tool || "computer");
let mcp = null;
let mcpDisabled = !useMcp;
let stderrTail = "";
// Active overlay: { kind: "sse", srv, browser } (shared caption bar) or { kind: "proc", proc }.
let overlay = null;
/** Optional real desktop-widget HTML window captured in the recording. */
let interactiveOverlay = null;

async function startInteractiveOverlay() {
  const cfg = scene.system?.overlayWindow;
  if (!cfg || interactiveOverlay) return;
  if (!job.projectDir) throw new Error("system.overlayWindow needs job.projectDir");
  const width = Math.max(100, Math.round(Number(cfg.width) || 640));
  const height = Math.max(100, Math.round(Number(cfg.height) || 360));
  const screen = await screenGeometry();
  const x = Math.round(Number.isFinite(Number(cfg.x)) ? Number(cfg.x) : Math.max(0, (screen.width - width) / 2));
  const y = Math.round(Number.isFinite(Number(cfg.y)) ? Number(cfg.y) : Math.max(0, (screen.height - height) / 2));
  const enter = cfg.enter && cfg.enter.type ? String(cfg.enter.type) : "";
  const exit = cfg.exit && cfg.exit.type ? String(cfg.exit.type) : "";
  const fade = enter === "fade" || exit === "fade";
  const openX = enter === "slide-left" ? x - width : enter === "slide-right" ? x + width : x;
  const openY = enter === "slide-up" ? y + height : enter === "slide-down" ? y - height : y;
  const srv = await startCaptionServer(runDir, { projectDir: job.projectDir, sharedRoot: job.sharedRoot });
  const src = String(cfg.src).split("/").map((part) => encodeURIComponent(part)).join("/");
  const baseUrl = `http://127.0.0.1:${srv.port}/${fade ? "overlay" : "project"}/${src}${fade ? `?in=${Number(cfg.enter?.durationMs) || 500}&out=${Number(cfg.exit?.durationMs) || 500}${enter === "fade" ? "&enter=1" : ""}` : ""}`;
  try {
    const cap = await openWidgetWindow(`${baseUrl}${fade ? "#idle" : ""}`, {
      width, height, x: openX, y: openY, title: cfg.title || "aiti-video-overlay",
      clickThrough: cfg.interactive === false,
      bin: String(scene.system?.caption?.desktopWidgetBin || "").trim() || undefined,
    });
    if (!cap) throw new Error("desktop-widget overlay window failed to start");
    interactiveOverlay = { srv, browser: cap.browser, proc: cap.proc, enter, enterMs: Number(cfg.enter?.durationMs) || 500, exit, exitMs: Number(cfg.exit?.durationMs) || 500, startX: openX, startY: openY, targetX: x, targetY: y, baseUrl };
    emit({ t: "warn", msg: `interactive overlay window ${width}x${height}+${x}+${y}${enter ? ` enter=${enter}` : ""}: ${cfg.src}` });
  } catch (e) {
    srv.close();
    throw e;
  }
}

async function animateInteractiveOverlay() {
  const o = interactiveOverlay;
  if (!o?.enter || !o.proc?.stdin) return;
  if (o.enter === "fade") {
    try { o.proc.stdin.write(JSON.stringify({ cmd: "navigate", url: `${o.baseUrl}#in` }) + "\n"); } catch { return; }
    await sleep(Math.max(100, Math.min(3000, Number(o.enterMs) || 500)));
    return;
  }
  const duration = Math.max(100, Math.min(3000, Number(o.enterMs) || 500));
  const steps = Math.max(2, Math.min(30, Math.round(duration / 30)));
  for (let i = 1; i <= steps; i++) {
    if (interactiveOverlay !== o) return;
    const n = i / steps;
    const x = Math.round(o.startX + (o.targetX - o.startX) * n);
    const y = Math.round(o.startY + (o.targetY - o.startY) * n);
    try { o.proc.stdin.write(JSON.stringify({ cmd: "move", x, y }) + "\n"); } catch { return; }
    await sleep(duration / steps);
  }
}

async function animateInteractiveOverlayExit() {
  const o = interactiveOverlay;
  if (!o?.exit || !o.proc?.stdin) return;
  if (o.exit === "fade") {
    try { o.proc.stdin.write(JSON.stringify({ cmd: "navigate", url: `${o.baseUrl}#out` }) + "\n"); } catch { return; }
    await sleep(Math.max(100, Math.min(3000, Number(o.exitMs) || 500)));
    return;
  }
  const duration = Math.max(100, Math.min(3000, Number(o.exitMs) || 500));
  const steps = Math.max(2, Math.min(30, Math.round(duration / 30)));
  const endX = o.exit === "slide-left" ? o.targetX - 1000 : o.exit === "slide-right" ? o.targetX + 1000 : o.targetX;
  const endY = o.exit === "slide-up" ? o.targetY - 1000 : o.exit === "slide-down" ? o.targetY + 1000 : o.targetY;
  for (let i = 1; i <= steps; i++) {
    if (interactiveOverlay !== o) return;
    const n = i / steps;
    const x = Math.round(o.targetX + (endX - o.targetX) * n);
    const y = Math.round(o.targetY + (endY - o.targetY) * n);
    try { o.proc.stdin.write(JSON.stringify({ cmd: "move", x, y }) + "\n"); } catch { return; }
    await sleep(duration / steps);
  }
}

async function stopInteractiveOverlay() {
  if (!interactiveOverlay) return;
  const o = interactiveOverlay; interactiveOverlay = null;
  await o.browser?.close().catch(() => {});
  o.srv?.close();
}

// ── live annotation widget (aiti-desktop-widget) ───────────────────────────
// The widget is a real frameless/transparent/always-on-top click-through window
// over the capture region, so marks are visible while presenting (and captured
// when recording). Deterministic record mode without an explicit surface uses
// the post-burn pass instead.

let annotationOverlay = null;
const widgetAnnotateSteps = new Set();

/** auto = widget while presenting live, burn-in for deterministic recording. */
function annotateSurface(raw, liveMode) {
  const s = raw && !Array.isArray(raw) && typeof raw === "object" && raw.surface !== undefined ? String(raw.surface) : "auto";
  if (s === "burn" || s === "widget") return s;
  return liveMode ? "widget" : "burn";
}

async function startAnnotationOverlay(box) {
  if (annotationOverlay) return annotationOverlay;
  const srv = await startCaptionServer(runDir, { projectDir: job.projectDir, sharedRoot: job.sharedRoot });
  writeFileSync(join(runDir, "annotate-widget-blank.html"), "<!doctype html><html><head><meta charset=\"utf-8\"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}</style></head><body></body></html>");
  const cap = await openWidgetWindow(`http://127.0.0.1:${srv.port}/run/annotate-widget-blank.html`, {
    width: box.width, height: box.height, x: box.x, y: box.y,
    title: ANNOTATE_WINDOW_TITLE, clickThrough: true,
    bin: String(scene.system?.caption?.desktopWidgetBin || "").trim() || undefined,
  });
  if (!cap) {
    srv.close();
    emit({ t: "warn", msg: "annotate widget unavailable (aiti-desktop-widget not found); using post burn" });
    return null;
  }
  annotationOverlay = {
    srv, browser: cap.browser, proc: cap.proc,
    baseUrl: `http://127.0.0.1:${srv.port}/run/`,
    blankUrl: `http://127.0.0.1:${srv.port}/run/annotate-widget-blank.html`,
    timer: null,
  };
  emit({ t: "warn", msg: `annotate widget open at ${box.x},${box.y} ${box.width}x${box.height} (transparency needs a compositor)` });
  return annotationOverlay;
}

async function showAnnotationWidget(step, index, box, holdMs) {
  const resolved = resolveAnnotateConfig(step.annotate, varsScope);
  if (annotateSurface(resolved, job.mode === "live") !== "widget") return false;
  const norm = normalizeAnnotate(resolved);
  for (const w of norm.warnings) emit({ t: "warn", i: index, msg: `annotate: ${w}` });
  for (const e of norm.errors) emit({ t: "warn", i: index, msg: `annotate: ${e}` });
  const marks = [];
  for (const m of norm.config.marks) {
    const b = m.rect ? rectToBox(m.rect) : m.at ? atToBox(m.at, { width: box.width, height: box.height }) : null;
    if (!b) { emit({ t: "warn", i: index, msg: `annotate mark ${m.n}: widget needs rect/at (selector has no DOM on the desktop)` }); continue; }
    marks.push({ ...m, box: b, label: m.label });
  }
  if (!marks.length) return false;
  const layout = planAnnotateLayout({
    marks, viewport: { width: box.width, height: box.height },
    legend: norm.config.legend, summary: norm.config.summary, style: norm.config.style,
  });
  for (const w of layout.warnings) emit({ t: "warn", i: index, msg: `annotate: ${w}` });
  const file = `annotate-widget-${index}.html`;
  writeFileSync(join(runDir, file), annotatePageHtml({ layout, style: norm.config.style, width: box.width, height: box.height }));
  const o = await startAnnotationOverlay(box);
  if (!o) return false;
  try {
    o.proc.stdin.write(JSON.stringify({ cmd: "move", x: box.x, y: box.y }) + "\n");
    o.proc.stdin.write(JSON.stringify({ cmd: "resize", width: box.width, height: box.height }) + "\n");
    o.proc.stdin.write(JSON.stringify({ cmd: "navigate", url: o.baseUrl + file }) + "\n");
  } catch (e) {
    emit({ t: "warn", i: index, msg: `annotate widget navigate failed: ${String(e?.message || e)}` });
    return false;
  }
  if (o.timer) { clearTimeout(o.timer); o.timer = null; }
  const ms = Math.max(1500, Number(norm.config.ms) || 0, Number(holdMs) || 0);
  if (ms > 0) {
    o.timer = setTimeout(() => {
      o.timer = null;
      try { o.proc.stdin.write(JSON.stringify({ cmd: "navigate", url: o.blankUrl }) + "\n"); } catch { /* widget gone */ }
    }, ms);
  }
  widgetAnnotateSteps.add(index);
  try { writeFileSync(join(runDir, "annotate-widget.json"), JSON.stringify({ steps: [...widgetAnnotateSteps] }, null, 2)); } catch { /* best effort */ }
  await sleep(180);
  return true;
}

async function stopAnnotationOverlay() {
  if (!annotationOverlay) return;
  const o = annotationOverlay; annotationOverlay = null;
  if (o.timer) clearTimeout(o.timer);
  await o.browser?.close().catch(() => {});
  o.srv?.close();
}

async function startCaptionOverlay() {
  const overlayW = Math.min(900, Math.max(240, width - 80));
  const overlayH = 110;
  const ox = Math.round(x + (width - overlayW) / 2);
  const oy = Math.round(y + height - overlayH - 40);
  const args = ["--x", String(ox), "--y", String(oy), "--width", String(overlayW), "--height", String(overlayH)];

  const backend = String(scene.system?.caption?.backend || "auto");
  const desktopWidgetBinCfg = String(scene.system?.caption?.desktopWidgetBin || "").trim();
  const captionStyle = scene.system?.caption?.style || {};
  const startGtk = async () => {
    const pyPath = new URL("./caption-overlay.py", import.meta.url).pathname;
    const proc = spawn("python3", [pyPath, ...args], { env: { ...process.env, PYTHONUNBUFFERED: "1" }, stdio: ["pipe", "ignore", "pipe"] });
    proc.stderr?.on("data", (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
    await sleep(350);
    if (proc.exitCode !== null) throw new Error("desktop caption overlay failed to start (GTK3/Python GI required)");
    overlayProc = proc;
    overlay = { kind: "proc", proc };
  };
  const startWidget = async () => {
    const srv = await startCaptionServer(runDir);
    try {
      const cap = await openWidgetWindow(captionUrl(`http://127.0.0.1:${srv.port}/caption-bar.html`, { bubble: true, style: captionStyle }), {
        width: overlayW, height: overlayH, x: ox, y: oy, clickThrough: true,
        bin: desktopWidgetBinCfg || undefined,
      });
      if (!cap) throw new Error("aiti-desktop-widget binary not found or failed to start");
      overlay = { kind: "sse", srv, browser: cap.browser };
      srv.broadcast({ kind: "status", text: "字幕条已就绪", mark: "🎬" });
    } catch (e) {
      srv.close();
      throw e;
    }
  };
  const startShared = async () => {
    const srv = await startCaptionServer(runDir);
    try {
      // A Chromium --app window is opaque; force the default bar background so a
      // transparent style (meant for the widget shell) does not become a white box.
      const sharedStyle = { ...captionStyle, background: undefined };
      const cap = await openChromeWindow(await loadPlaywright().then((m) => m.chromium), captionUrl(`http://127.0.0.1:${srv.port}/caption-bar.html`, { style: sharedStyle }), {
        width: overlayW, height: overlayH, x: ox, y: oy, onTop: true, ...(job.browser?.executablePath ? { bin: job.browser.executablePath } : {}),
      });
      overlay = { kind: "sse", srv, browser: cap.browser };
      srv.broadcast({ kind: "status", text: "字幕条已就绪", mark: "🎬" });
    } catch (e) {
      srv.close();
      throw e;
    }
  };

  if (backend === "widget") { await startWidget(); return; }
  if (backend === "gtk") { await startGtk(); return; }
  if (backend === "shared") { await startShared(); return; }

  try { await startWidget(); return; }
  catch (e) { stderrTail = (stderrTail + `\naiti-desktop-widget unavailable (${String(e?.message || e)});`).slice(-4000); }
  try { await startGtk(); return; }
  catch (e) { stderrTail = (stderrTail + `\nGTK caption unavailable (${String(e?.message || e)});`).slice(-4000); }
  await startShared();
}

function caption(text) {
  const t = String(text || "");
  if (!overlay) return;
  if (overlay.kind === "sse") {
    try { overlay.srv.broadcast({ kind: "subtitle", text: t }); } catch { /* overlay gone */ }
    // Firefox is raised by os-focus; keep the caption bar above it.
    try { execFile("wmctrl", ["-r", CAPTION_TITLE, "-b", "add,above"], { windowsHide: true }, () => {}); } catch { /* optional */ }
    return;
  }
  try { overlay.proc.stdin?.write(JSON.stringify({ text: t }) + "\n"); } catch { /* overlay gone */ }
}
async function stopOverlay() {
  if (!overlay) return;
  const o = overlay; overlay = null;
  overlayProc = null;
  if (o.kind === "sse") {
    await o.browser?.close().catch(() => {});
    o.srv?.close();
    return;
  }
  await new Promise((resolve) => {
    const child = o.proc;
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } resolve(); }, 3000);
    child.once("close", () => { clearTimeout(timer); resolve(); });
    try { child.stdin?.end(); child.kill("SIGTERM"); } catch { clearTimeout(timer); resolve(); }
  });
}

function stopTts() {
  if (!ttsProc) return;
  ttsStopping = true;
  const child = ttsProc; ttsProc = null;
  try { child.kill("SIGTERM"); } catch { /* gone */ }
}

function playTts(index) {
  stopTts();
  ttsStopping = false;
  const file = join(runDir, `narration-${String(index).padStart(2, "0")}.mp3`);
  if (!existsSync(file)) return;
  let err = "";
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  // service env often lacks XDG_RUNTIME_DIR; Pulse/SDL then cannot open the default sink.
  const audioEnv = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}` };
  ttsProc = spawn("ffplay", ["-nodisp", "-autoexit", "-loglevel", "error", file], { cwd: runDir, env: audioEnv, stdio: ["ignore", "ignore", "pipe"] });
  ttsProc.stderr?.on("data", (d) => { err = (err + d.toString()).slice(-500); });
  ttsProc.once("error", (e) => { ttsProc = null; emit({ t: "warn", msg: `live TTS player failed: ${String(e.message || e)}` }); });
  ttsProc.once("close", (code) => {
    ttsProc = null;
    if (code && code !== 0 && !ttsStopping) emit({ t: "warn", msg: `live TTS playback failed (${code})${err ? `: ${err.trim()}` : ""}` });
  });
}
async function startSystemAudio(monitor) {
  // Linux uses Pulse/PipeWire; Windows uses a DirectShow device; macOS uses
  // AVFoundation. Non-Linux devices are explicit (system.audio.device).
  if (!isLinux) {
    const args = systemAudioArgs(nativePlatform, monitor, "system-audio.wav");
    audioProc = spawn("ffmpeg", args, { cwd: runDir, stdio: ["ignore", "ignore", "pipe"] });
    audioProc.stderr?.on("data", (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
    audioProc.once("exit", (code) => { if (code !== 0 && code !== null) stderrTail += `\nsystem audio ffmpeg exited ${code}`; });
    await sleep(350);
    return;
  }
  // Some ffmpeg builds ship without the pulse input; parec is the reliable
  // PulseAudio/PipeWire-native WAV recorder. Fall back to ffmpeg otherwise.
  const useParec = (() => { try { execFileSync("parec", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
  const cmd = useParec ? "parec" : "ffmpeg";
  const args = useParec
    ? ["--format=s16le", "--rate=48000", "--channels=2", "--device", monitor, "--file-format=wav", "system-audio.wav"]
    : ["-y", "-loglevel", "error", "-f", "pulse", "-i", monitor, "-ac", "2", "-ar", "48000", "system-audio.wav"];
  audioProc = spawn(cmd, args, { cwd: runDir, stdio: ["ignore", "ignore", "pipe"] });
  audioProc.stderr?.on("data", (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
  audioProc.once("exit", (code) => { if (code !== 0 && code !== null) stderrTail += `\nsystem audio ${cmd} exited ${code}`; });
  await sleep(350);
}
function pngCount(dir) {
  try { return readdirSync(dir).filter((f) => /^f-\d{5}\.png$/.test(f)).length; } catch { return 0; }
}

/** Detect the AVFoundation screen device index (null when unavailable/denied). */
function macScreenDeviceIndex() {
  return new Promise((resolve) => {
    try {
      execFile("ffmpeg", ["-f", "avfoundation", "-list_devices", "true", "-i", ""], { timeout: 15000 }, (_err, stdout, stderr) => {
        resolve(parseAvfoundationScreenIndex(`${stdout || ""}\n${stderr || ""}`));
      });
    } catch { resolve(null); }
  });
}

/**
 * Real-time AVFoundation screen capture (macOS 10.15+ with Screen Recording granted).
 *
 * Records the screen device continuously at a fixed frame rate, cropped to the
 * capture region, and finalizes raw.mp4 on SIGINT. Returns false so the caller can
 * fall back to the screencapture frame loop (older macOS / denied permission /
 * device busy).
 */
async function startMacAvfoundationRecorder(screenIndex) {
  const raw = join(runDir, "raw.mp4");
  const filter = `crop=${Math.round(width)}:${Math.round(height)}:${Math.round(x)}:${Math.round(y)},setsar=1`;
  let err = "";
  const child = spawn("ffmpeg", [
    "-y", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
    "-f", "avfoundation", "-pixel_format", "nv12", "-framerate", String(fps),
    "-i", `${screenIndex}:none`,
    "-r", String(fps), "-fps_mode", "cfr",
    "-vf", filter,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", raw,
  ], { cwd: runDir, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr?.on("data", (d) => { err = (err + d.toString()).slice(-3000); });
  child.once("error", (e) => { err = `${err}\nspawn: ${String(e?.message || e)}`; });
  // Wait for the first encoded frame (wall clock), not a fixed sleep: the runner
  // shifts its timeline origin back to that moment so captions stay in sync even
  // though ffmpeg needs a few hundred ms to open the device.
  let firstFrameWall = 0;
  let progressBuf = "";
  child.stdout?.on("data", (d) => {
    progressBuf += d.toString();
    for (;;) {
      const cut = progressBuf.indexOf("\n");
      if (cut < 0) break;
      const line = progressBuf.slice(0, cut).trim();
      progressBuf = progressBuf.slice(cut + 1);
      if (!firstFrameWall && /^frame=\d+/.test(line) && !/^frame=0\b/.test(line)) firstFrameWall = Date.now();
    }
  });
  const deadline = Date.now() + 8000;
  while (!firstFrameWall && child.exitCode === null && Date.now() < deadline) await sleep(100);
  if (!firstFrameWall || child.exitCode !== null) {
    try { child.kill("SIGKILL"); } catch { /* gone */ }
    // Do not leave a half-written raw.mp4 behind: the fallback encoder writes it.
    try { rmSync(raw, { force: true }); } catch { /* none */ }
    stderrTail = (stderrTail + `\navfoundation screen capture failed (${child.exitCode ?? "no frame"}): ${err}`).slice(-4000);
    return false;
  }
  macRecorder = {
    recordStartWall: firstFrameWall,
    setStartedAt: () => { /* avfoundation timestamps are real-time */ },
    stop: async () => {
      await new Promise((resolve) => {
        const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } resolve(); }, 8000);
        child.once("close", () => { clearTimeout(timer); resolve(); });
        try { child.kill("SIGINT"); } catch { clearTimeout(timer); resolve(); }
      });
      const size = (() => { try { return statSync(raw).size; } catch { return 0; } })();
      if (size < 1024) throw new Error(`macOS avfoundation capture produced no video (${err.trim().slice(-500) || "empty raw.mp4"})`);
      emit({ t: "warn", msg: `macOS capture via avfoundation screen ${screenIndex} (${(size / 1048576).toFixed(1)} MiB)` });
    },
  };
  return true;
}

/** Frame-loop fallback: PNG frames via screencapture, encoded at stop. */
async function startMacFrameRecorder() {
  const dir = join(runDir, "mac-frames");
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* none */ }
  mkdirSync(dir, { recursive: true });
  await runFile("/usr/bin/caffeinate", ["-u", "-t", "2"], 5000).catch(() => {});
  let startedAt = Date.now();
  let stopping = false;
  let seq = 0;
  const loop = (async () => {
    while (!stopping) {
      const started = Date.now();
      const file = join(dir, `f-${String(seq).padStart(5, "0")}.png`);
      try {
        await runFile("/usr/sbin/screencapture", ["-x", "-t", "png", file], 8000);
        if (existsSync(file)) seq++;
      } catch (e) {
        stderrTail = (stderrTail + `\nscreencapture: ${String(e?.message || e)}`).slice(-4000);
      }
      const wait = Math.max(0, Math.round(1000 / fps) - (Date.now() - started));
      if (wait > 0) await sleep(wait);
    }
  })();
  macRecorder = {
    dir,
    setStartedAt: (t) => { startedAt = t; },
    stop: async () => {
      const stoppedAt = Date.now();
      stopping = true;
      await loop;
      const count = pngCount(dir);
      if (!count) throw new Error("macOS screencapture produced no frames");
      const elapsedSec = Math.max(0.1, (stoppedAt - startedAt) / 1000);
      const frameSec = count / fps;
      const padSec = Math.max(0, elapsedSec - frameSec);
      await new Promise((resolve, reject) => {
        const child = spawn("ffmpeg", [
          "-y", "-loglevel", "error", "-framerate", String(fps), "-i", join(dir, "f-%05d.png"),
          "-vf", `crop=${Math.round(width)}:${Math.round(height)}:${Math.round(x)}:${Math.round(y)},tpad=stop_mode=clone:stop_duration=${padSec.toFixed(3)}`,
          "-t", elapsedSec.toFixed(3),
          "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p",
          "-movflags", "+faststart", join(runDir, "raw.mp4"),
        ], { cwd: runDir, stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr?.on("data", (d) => { err = (err + d.toString()).slice(-1500); });
        child.once("error", reject);
        child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`mac frame encode failed (${code}): ${err}`)));
      });
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* none */ }
      emit({ t: "warn", msg: `macOS capture encoded ${count} PNG frame(s) via screencapture` });
    },
  };
}

/**
 * macOS recorder entry: AVFoundation screen device first (real-time, needs Screen
 * Recording permission), screencapture frame loop as the fallback.
 */
async function startMacRecorder() {
  await runFile("/usr/bin/caffeinate", ["-u", "-t", "2"], 5000).catch(() => {});
  // AITI_MAC_CAPTURE=screencapture forces the frame-loop fallback (diagnostics/tests
  // on hosts where the AVFoundation screen device is unavailable).
  if (String(process.env.AITI_MAC_CAPTURE || "").toLowerCase() === "screencapture") {
    await startMacFrameRecorder();
    return;
  }
  const screenIndex = await macScreenDeviceIndex();
  if (screenIndex !== null && await startMacAvfoundationRecorder(screenIndex)) return;
  if (screenIndex === null) {
    stderrTail = (stderrTail + "\navfoundation screen device not listed (permission/device); using screencapture frames").slice(-4000);
  }
  await startMacFrameRecorder();
}

function stopRecorder() {
  if (macRecorder) {
    const r = macRecorder;
    macRecorder = null;
    return r.stop().catch((e) => { throw e; });
  }
  return new Promise((resolve) => {
    if (!ffmpeg) return resolve();
    const child = ffmpeg;
    ffmpeg = null;
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } resolve(); }, 8000);
    child.once("close", () => { clearTimeout(timer); resolve(); });
    // ffmpeg on Windows does not finalize mp4 reliably on SIGINT/SIGTERM. Ask it
    // to quit via stdin so the moov atom is written; POSIX exits on SIGINT.
    if (nativePlatform === "win32") {
      try { child.stdin?.write("q\n"); } catch { /* fall through to kill */ }
      setTimeout(() => { if (child.exitCode === null) { try { child.kill("SIGINT"); } catch { /* gone */ } } }, 3000);
    } else {
      try { child.kill("SIGINT"); } catch { /* gone */ }
    }
  });
}

function stopAudio() {
  return new Promise((resolve) => {
    if (!audioProc) return resolve();
    const child = audioProc;
    audioProc = null;
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } resolve(); }, 5000);
    child.once("close", () => { clearTimeout(timer); resolve(); });
    try { child.kill("SIGINT"); } catch { clearTimeout(timer); resolve(); }
  });
}

async function pulseMonitor() {
  try {
    const sink = (await runFile("pactl", ["get-default-sink"], 8000)).trim();
    if (sink && !sink.includes("@")) return `${sink}.monitor`;
  } catch { /* fall through */ }
  // PipeWire/PA may return "@DEFAULT_SINK@" — resolve a concrete sink instead.
  try {
    const sinks = await runFile("pactl", ["list", "short", "sinks"], 8000);
    const first = sinks.split("\n").find((l) => l.trim());
    if (first) return `${first.split(/\s+/)[1]}.monitor`;
  } catch { /* fall through */ }
  const out = await runFile("pactl", ["list", "short", "sources"], 8000);
  const line = out.split("\n").find((l) => /\.monitor\b/.test(l));
  if (!line) throw new Error("PulseAudio monitor source not found (needed by system.audio.system)");
  return line.split("\t")[1] || line.split(/\s+/)[1];
}

async function main() {
  if (scene.surface !== "desktop") throw new Error("system-runner requires surface=desktop");
  if (!["linux", "win32", "darwin"].includes(nativePlatform)) throw new Error(`unsupported desktop platform: ${nativePlatform}`);
  if (isLinux && !display) throw new Error("DISPLAY is not set (desktop surface needs X11/VNC)");
  // ── pre-launch environment (scene.setup): services start before any window wait /
  // capture so os-launch/capture.window can rely on them; preflight verify runs after
  // every service is ready. Failure is fatal (setup stops what it started before throwing).
  if (scene.setup?.launch?.length || scene.setup?.verify?.length || scene.setup?.postComplete) {
    envSetup = await runEnvironmentSetup(scene.setup, job, { emit, mode: job.mode || "record", setupCleanup: job.setupCleanup });
    envSetup.runPostComplete = (ctx) => runPostCompleteScript(scene.setup.postComplete, job, ctx);
    await runPreflightVerify(scene.setup.verify);
  }
  const followWindow = capture.follow === true && !!captureWindow;
  followById = isLinux && followWindow;
  // A monitor rectangle handed over by aiti-ui-env (Windows) is authoritative: the
  // platform has no xrandr, and the extension already resolved the virtual screen.
  const providedMonitor = job.displayMonitor && Number(job.displayMonitor.w) > 0
    ? { index: 0, name: String(job.displayMonitor.name || "monitor"), output: "", width: Number(job.displayMonitor.w), height: Number(job.displayMonitor.h), x: Number(job.displayMonitor.x) || 0, y: Number(job.displayMonitor.y) || 0, primary: false }
    : null;
  if (!isLinux && capture.monitor && !providedMonitor) emit({ t: "warn", msg: `${nativePlatform} monitor selection is not implemented; using the full desktop` });
  const monitorSpec = isLinux ? String(capture.monitor || "").trim() : "";
  const monitor = monitorSpec ? await monitorGeometry(monitorSpec) : providedMonitor;
  if (monitor) emit({ t: "warn", msg: `desktop capture monitor ${monitor.name} at ${monitor.width}x${monitor.height}+${monitor.x}+${monitor.y}` });
  if (captureWindow) {
    await waitWindow(captureWindow, 15000);
    try { await focusWindow(captureWindow); }
    catch (e) { emit({ t: "warn", msg: `window focus skipped: ${String(e?.message || e)}` }); }
    const g0 = await windowGeometry(captureWindow);
    if (!followWindow) {
      width = g0.width; height = g0.height; x = g0.x; y = g0.y;
      emit({ t: "warn", msg: `desktop capture locked to window ${captureWindow} at ${g0.width}x${g0.height}+${g0.x}+${g0.y}` });
    } else {
      // x11grab -window_id keeps the captured pixel size fixed. A scene that
      // resizes the window must use the full-screen + per-step crop fallback so
      // resize steps are actually visible.
      const resize = (Array.isArray(scene.steps) ? scene.steps : []).find((st) =>
        String(st?.action || "") === "os-window"
        && ((Number.isFinite(Number(st.width)) && Math.round(Number(st.width)) !== g0.width)
          || (Number.isFinite(Number(st.height)) && Math.round(Number(st.height)) !== g0.height)));
      if (resize) {
        followById = false;
        emit({ t: "warn", msg: `window resize step detected (${g0.width}x${g0.height} → ${resize.width ?? g0.width}x${resize.height ?? g0.height}); using full-screen capture + per-step crop instead of window_id` });
      }
    }
  }
  if (!followWindow && !captureWindow && monitor) {
    const r = capture.region || {};
    x = monitor.x + Math.max(0, Number(r.x) || 0);
    y = monitor.y + Math.max(0, Number(r.y) || 0);
    width = Math.max(200, Number(r.width) || monitor.width);
    height = Math.max(200, Number(r.height) || monitor.height);
  }
  if (followById) {
    // X11 x11grab can capture the client window pixmap directly: moving the
    // window no longer moves the picture, and occluding windows are ignored.
    const g = await windowGeometry(captureWindow);
    captureWindowId = await windowClientId(captureWindow);
    width = g.width; height = g.height; x = g.x; y = g.y;
    emit({ t: "warn", msg: `desktop capture follows window ${captureWindow} via window_id=${captureWindowId} (${width}x${height})` });
    if (monitor) emit({ t: "warn", msg: "system.capture.monitor is ignored when capture.window + follow use window_id" });
  } else if (followWindow) {
    if (monitor) {
      width = monitor.width; height = monitor.height; x = monitor.x; y = monitor.y;
      emit({ t: "warn", msg: `desktop capture follows ${captureWindow} on ${monitor.name} (${width}x${height})` });
    } else {
      const screen = await screenGeometry();
      width = screen.width; height = screen.height; x = 0; y = 0;
      emit({ t: "warn", msg: `desktop capture follows ${captureWindow}; recording full screen ${width}x${height} and cropping per step` });
    }
  }
  const live = job.mode === "live";
  const shouldRecord = !live || job.record === true;
  let subtitleMode = scene.subtitle?.mode || (live ? "overlay" : "post");
  if (browserSegmentsEnabled && subtitleMode === "overlay") {
    subtitleMode = "post";
    emit({ t: "warn", msg: "browser.captureSegments: subtitle.mode=overlay cannot be embedded in page segments; using burned post subtitles" });
  }
  if (followWindow && subtitleMode === "overlay") {
    subtitleMode = "post";
    emit({ t: "warn", msg: "system.capture.follow: subtitle.mode=overlay is outside the cropped window; using burned post subtitles" });
  }
  if (subtitleMode === "overlay") await startCaptionOverlay();
  await startInteractiveOverlay();
  const raw = "raw.mp4";
  const cap = followById
    ? { input: ["-f", "x11grab", "-framerate", String(fps), "-window_id", String(captureWindowId), "-draw_mouse", "0", "-video_size", `${width}x${height}`, "-i", display], filter: null }
    : captureInput(nativePlatform, { width, height, x, y, fps, display });
  const ffArgs = [
    "-y", "-loglevel", "error", ...cap.input,
    ...(cap.filter ? ["-vf", cap.filter] : []),
    "-fps_mode", "cfr", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", raw,
  ];
  startStdinReader();
  emit({ t: "run-start", mode: live ? "live" : "record", surface: "desktop", viewport: { width, height }, capture: shouldRecord ? "video" : "none", display });
  if (shouldRecord) {
    // Privacy covers go up before the first frame: being captured is how they hide pixels.
    const coversUp = await startDesktopCovers({ scene, capture: { x, y, width, height }, emit });
    if (coversUp && (followWindow || followById)) {
      emit({ t: "warn", msg: "desktop covers do not follow a moving capture window; use mode: mosaic for window-follow recordings" });
    }
    if (nativePlatform === "darwin") {
      await startMacRecorder();
    } else {
      ffmpeg = spawn("ffmpeg", ffArgs, { cwd: runDir, stdio: ["pipe", "ignore", "pipe"] });
      ffmpeg.stderr?.on("data", (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
    }
    await sleep(350);
  }
  // Reset the timeline origin to the first recorded frame. Caption/browser setup
  // happens before x11grab starts; counting it made raw.mp4 shorter than timeline.
  // macOS avfoundation reports the wall clock of its first frame, so the origin is
  // pulled back by the encoder's startup lag (otherwise every cue drifts late).
  origin = performance.now();
  macRecorder?.setStartedAt?.(Date.now());
  if (macRecorder?.recordStartWall) {
    const headMs = Math.max(0, Date.now() - macRecorder.recordStartWall);
    origin -= headMs; // timeline t=0 == first recorded frame
  }
  emit({ t: "video-origin", leadMs: 0, wallOriginMs: Date.now() });
  await animateInteractiveOverlay();
  if (scene.system?.audio?.system === true) {
    let configured = String(scene.system.audio.device || "").trim();
    if (configured.toLowerCase() === "auto") {
      const discovered = await listAudioDevices(nativePlatform);
      configured = resolveLoopbackDevice(nativePlatform, discovered.devices);
      if (!configured) {
        emit({ t: "warn", msg: `${nativePlatform} system audio skipped: no loopback device found (set system.audio.device; see CLI audio-devices)` });
      }
    }
    if (!configured && !isLinux) {
      emit({ t: "warn", msg: `${nativePlatform} system audio skipped: set system.audio.device` });
    } else {
      const monitor = configured || (scene.system.audio.monitor && scene.system.audio.monitor !== "auto" ? String(scene.system.audio.monitor) : await pulseMonitor());
      await startSystemAudio(monitor);
      await sleep(1200);
      if (!existsSync(join(runDir, "system-audio.wav"))) throw new Error(`system audio capture did not start (${monitor})`);
      emit({ t: "warn", msg: `desktop system audio capture enabled: ${monitor}` });
    }
  }
  if (shouldRecord) emit({ t: "capture-start", kind: "video", size: { width, height } });
  writeFileSync(join(runDir, "timeline-source.json"), JSON.stringify({ surface: "desktop", width, height, fps, display: "host", monitor: monitor?.name || null, follow: followWindow, followMode: followById ? "window_id" : (followWindow ? "screen-crop" : null), windowId: captureWindowId, region: { x, y, width, height } }, null, 2));
  const steps = Array.isArray(scene.steps) ? scene.steps : [];
  let fixesUsed = 0;
  const narrationDur = new Map((job.narrations || []).map((n) => [Number(n.index), Number(n.durMs) || 0]));
  const post = Math.max(0, Number(scene.pacing?.postStepMs) || 0);

  // ── check gates (guard / expect) ──────────────────────────────────────────
  // The desktop capture is a continuous ffmpeg stream: it cannot be paused
  // without splitting the recording. Waits are logged as logical pauses
  // (capture-gaps.json) so the editor can deduct them; the timeline is not shifted.
  const checksMode = String(job.checksMode || "on");
  const captureGaps = [];
  // Logical pauses stay in the recording (compose cuts them) but must not
  // consume the narration hold of the step.
  let logicalPausedMs = 0;
  const CAPTURE_GAPS_NOTE = "Desktop capture cannot pause without splitting the recording; these windows are logical pauses. Deduct them when editing.";
  const writeCaptureGaps = () => {
    try {
      writeFileSync(join(runDir, "capture-gaps.json"), JSON.stringify({ version: 1, note: CAPTURE_GAPS_NOTE, gaps: captureGaps }, null, 2), "utf8");
    } catch { /* diagnostics only */ }
  };
  const markGap = (phase, index, reason, startMs, endMs) => {
    if (!shouldRecord || endMs - startMs < 200) return;
    const gap = { phase, step: index, reason, startVideoMs: startMs, endVideoMs: endMs, deduct: true };
    captureGaps.push(gap);
    logicalPausedMs += endMs - startMs;
    emit({ t: "capture-gap", ...gap });
    // Write incrementally: a fatal step later in the run must not lose the markers.
    writeCaptureGaps();
  };
  const desktopCheckCtx = (step, phase, index) => ({
    surface: "desktop", vars: varsScope, step, phase, index,
    projectDir: job.projectDir, sharedRoot: job.sharedRoot, mode: live ? "live" : "record", emit,
    interpolate: (tpl) => {
      const missing = [];
      const text = String(tpl ?? "").replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}\}/g, (_m, path) => {
        let cur = { vars: varsScope };
        for (const part of String(path).split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        if (cur === undefined || cur === null || cur === "") { missing.push(path); return ""; }
        return String(cur);
      });
      return { text, missing };
    },
    screenshot: async (name) => {
      const file = `ai-tools/${String(name).replace(/[^A-Za-z0-9._-]+/g, "-")}.png`;
      mkdirSync(join(runDir, "shots", "ai-tools"), { recursive: true });
      await runFile("ffmpeg", screenshotArgs(nativePlatform, { width, height, x: 0, y: 0, fps, display, outFile: join(runDir, "shots", file) }), 20000);
      return file;
    },
    desktop: { windows: () => listDesktopWindowsSafe(), focusedTitle: () => focusedWindowTitle(), focusedWindowId: () => focusedWindowId() },
  });
  const runDesktopChecks = async (step, phase, index) => {
    const cfg = resolveChecksConfig(scene.checks, step, checksMode);
    const items = (phase === "pre" ? effectiveGuard(step, cfg, "desktop") : effectiveExpect(step, cfg, "desktop"))
      .map((it) => ({ ...it, timeoutMs: it.timeoutMs ?? cfg.maxWaitMs }));
    if (!items.length) return { status: "ok" };
    const t0 = now();
    const res = await runChecks(desktopCheckCtx(step, phase, index), items, { defaultOnFail: cfg.onFail || "abort" });
    markGap(phase, index, `${phase}-check`, t0, now());
    if (!res.fail) return { status: "ok" };
    if (res.onFail === "mark") return { status: "ok" };
    if (res.onFail === "skip-step" || res.onFail === "skip-segment") {
      if (res.onFail === "skip-segment") {
        const seg = String(res.item?.segment || step.id || `step${index}`);
        varsScope.expectFailed = varsScope.expectFailed || {};
        varsScope.expectFailed[seg] = true;
      }
      emit({ t: "step-skip", i: index, action: step.action, control: false, reason: `check: ${res.message}` });
      return { status: "skip" };
    }
    const err = new Error(res.message);
    err.checkPhase = phase;
    err.checkResult = res;
    throw err;
  };
  for (let i = 0; i < steps.length; i++) {
    await waitIfPaused();
    if (control.jumpTo !== null) {
      const target = control.jumpTo;
      control.jumpTo = null; control.skip = false;
      i = Math.max(-1, target - 1);
      continue;
    }
    if (control.skip) { control.skip = false; emit({ t: "step-skip", i, action: steps[i]?.action || "?", control: true }); continue; }
    const step = steps[i];
    const task = step;
    const tStart = now();
    const logicalAtStepStart = logicalPausedMs;
    stepWallStart = Date.now();
    let captureBox = null;
    if (followWindow && !followById) {
      try {
        const g = await windowGeometry(captureWindow);
        const bx = Math.max(0, Math.min(width - 2, g.x - x));
        const by = Math.max(0, Math.min(height - 2, g.y - y));
        captureBox = { x: bx, y: by, width: Math.min(g.width, width - bx), height: Math.min(g.height, height - by) };
      } catch (e) {
        emit({ t: "warn", i, msg: `captureBox lookup failed: ${String(e?.message || e)}` });
      }
    }
    // Keep the previous caption on steps without narration; clearing it makes
    // the overlay disappear during focus/wait steps and looks like missing subtitles.
    if (subtitleMode === "overlay" && step.narration) caption(step.narration);
    if (live) playTts(i);
    emit({ t: "step-start", i, action: step.action });
    let phase = "pre";
    let stepSkipped = false;
    let shot = null;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          if (phase === "pre") {
            const pre = await runDesktopChecks(step, "pre", i);
            if (pre.status === "skip") { stepSkipped = true; break; }
            phase = "action";
          }
          if (phase === "action") {
            shot = await doOs(step, { index: i, vars: varsScope });
            phase = "post";
          }
          if (phase === "post") {
            const postCheck = await runDesktopChecks(step, "post", i);
            if (postCheck.status === "skip") stepSkipped = true;
            break;
          }
        } catch (e) {
          const failedPhase = e?.checkPhase || null;
          const cfg = resolveChecksConfig(scene.checks, step, checksMode);
          const maxFixes = Math.max(0, Number(scene.heal?.maxFixes ?? 3));
          const canFix = (String(scene.onError || "abort") === "ai-fix" || (failedPhase && cfg.aiFix)) && attempt < maxFixes;
          if (!canFix) throw e;
          fixesUsed++;
          const msg = String(e?.message || e);
          emit({ t: "step-error", i, action: step.action, error: msg, tStart: now(), phase: failedPhase || undefined });
          let fixShot = null;
          try {
            mkdirSync(join(runDir, "shots", "ai-tools"), { recursive: true });
            fixShot = `ai-tools/fix-${i}.png`;
            await runFile("ffmpeg", screenshotArgs(nativePlatform, { width, height, x: 0, y: 0, fps, display, outFile: join(runDir, "shots", fixShot) }), 20000);
          } catch { fixShot = null; }
          const windows = await listDesktopWindowsSafe();
          const fixT0 = now();
          const answer = await askServer({
            t: "fix-request", i, id: `fix-${i}-${fixesUsed}`,
            action: task.action, error: msg, step: { ...step },
            check: failedPhase ? { phase: failedPhase, item: e.checkResult?.item || null, results: e.checkResult?.results || [], message: msg } : null,
            shot: fixShot, dom: null, surface: "desktop", windows,
            region: { x, y, width, height }, vars: { ...varsScope }, attempt: fixesUsed,
          }, 120_000);
          markGap("fix", i, "ai-fix", fixT0, now());
          if (answer.patch && typeof answer.patch === "object" && Object.keys(answer.patch).length) {
            Object.assign(step, answer.patch);
            emit({ t: "fix-applied", i, patch: answer.patch, attempt: fixesUsed, phase: failedPhase });
            phase = failedPhase === "post" ? "post" : "pre";
            continue;
          }
          emit({ t: "warn", i, msg: `ai-fix failed: ${answer.timeout ? "timeout" : answer.error || "no usable patch"}` });
          throw e;
        }
      }
      if (stepSkipped) {
        await discardBrowserSegment();
        continue;
      }
      // Desktop recordings have no per-step narration scheduler; hold the frame
      // so TTS narration is not cut by the next action.
      const hold = Math.max(0, (narrationDur.get(i) || 0) + post - ((now() - tStart) - (logicalPausedMs - logicalAtStepStart)));
      if (step.annotate) {
        const box = captureBox || { x, y, width, height };
        await showAnnotationWidget(step, i, box, hold).catch((e) => emit({ t: "warn", i, msg: `annotate widget failed: ${String(e?.message || e)}` }));
      }
      if (hold > 0) await controlSleep(hold);
      const tEnd = now();
      await finishBrowserSegment(i, tStart, tEnd);
      emit({ t: "step-end", i, action: step.action, tStart, tEnd, shot: shot || undefined, ...(captureBox ? { captureBox } : {}) });
    } catch (e) {
      await discardBrowserSegment();
      const msg = String(e?.message || e);
      emit({ t: "step-error", i, action: step.action, error: msg, tStart: now() });
      throw e;
    }
  }
  if (captureGaps.length) writeCaptureGaps();
  await animateInteractiveOverlayExit();
  emit({ t: "run-end", totalMs: now(), captureGaps: captureGaps.length || undefined });
  stopTts();
  await stopBrowser();
  await stopRecorder();
  await stopDesktopCovers();
  if (shouldRecord) {
    const regions = mosaicRegions(scene, { width, height });
    if (regions.length) await applyDesktopMosaic({ videoPath: join(runDir, raw), regions, emit });
  }
  await stopAudio();
  await stopOverlay();
  await stopInteractiveOverlay();
  await stopAnnotationOverlay();
  await Promise.allSettled(browserSegJobs);
  try { await mcp?.close(); } catch { /* gone */ }
  mcp = null;
  // ── cleanup phase (scene.setup): postComplete → stop services → delete junk files.
  // Runs after the capture is finalized so stopped services cannot hold the video file.
  await cleanupSetupEnv();
  if (shouldRecord && (!existsSync(join(runDir, raw)) || statSync(join(runDir, raw)).size < 1024)) throw new Error(`recording missing/invalid: ${raw}${stderrTail ? ` (${stderrTail.trim().slice(-800)})` : ""}`);
  process.exit(0);
}

main().catch(async (e) => {
  emit({ t: "fatal", error: String(e?.message || e) });
  stopTts();
  await stopBrowser();
  await stopRecorder();
  await stopDesktopCovers();
  await stopAudio();
  await stopOverlay();
  await stopInteractiveOverlay();
  await stopAnnotationOverlay();
  await cleanupSetupEnv();
  try { await mcp?.close(); } catch { /* gone */ }
  if (stderrTail) console.error(stderrTail);
  process.exit(1);
});
