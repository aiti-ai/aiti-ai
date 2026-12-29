/**
 * film-runner.mjs — deterministic frame renderer for `surface: "film"` scenes.
 *
 * Contract with the extension server (same JSONL protocol as runner.mjs):
 *   launched as `node film-runner.mjs --job <jobFile>`; stdout = JSONL events only.
 *
 * A film scene points at a project-local HTML entry (`film.src`) that exposes a seek
 * function — by default `window.__seek(tSeconds, frameIndex)` (override with `film.seek`).
 * The runner serves the project over a loopback HTTP server (so relative assets, ES
 * modules and fetch work), opens it in headless Chromium, then for every output frame
 * i = 0..totalFrames-1 calls seek(i / fps), waits two animation frames and screenshots
 * the viewport to PNG. The PNG sequence is encoded to raw.mp4 (H.264, BT.709) which the
 * server feeds into the normal compose pipeline (TTS narrations from film.cues,
 * subtitles, background music/ducking/loudnorm, formats, verify/pace, chapters).
 *
 * The film must be a pure function of t/frame: no Date.now / Math.random /
 * performance.now / CSS animations or transitions. `window.__FILM_META` is installed
 * before page scripts and carries { width, height, fps, durationMs, totalFrames }.
 */
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, resolve, sep } from "node:path";
import { loadPlaywright } from "./caption-server.mjs";
import { ensureBrowserExecutable } from "./browser.mjs";
import { normalizeSharedRoot, resolveRunnerReadPath } from "./shared-path.mjs";

const jobPath = (() => {
  const i = process.argv.indexOf("--job");
  return i >= 0 ? process.argv[i + 1] : null;
})();

const emit = (obj) => { try { process.stdout.write(JSON.stringify(obj) + "\n"); } catch { /* pipe gone */ } };

let activeBrowser = null;
let activeServer = null;
async function shutdown(code) {
  try { await activeBrowser?.close(); } catch { /* already gone */ }
  activeBrowser = null;
  try { activeServer?.closeAllConnections?.(); activeServer?.close(); } catch { /* already gone */ }
  activeServer = null;
  process.exit(code);
}
process.once("SIGTERM", () => { void shutdown(143); });
process.once("SIGINT", () => { void shutdown(130); });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

/** Serve the project directory read-only over 127.0.0.1 (loopback, random port); shared root is a read fallback. */
function startStaticServer(rootDirs) {
  const roots = (Array.isArray(rootDirs) ? rootDirs : [rootDirs]).filter(Boolean).map((d) => resolve(d));
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      let abs = null;
      for (const root of roots) {
        const cand = resolve(root, rel);
        if (!(cand === root || cand.startsWith(root + sep))) continue;
        if (existsSync(cand) && statSync(cand).isFile()) { abs = cand; break; }
      }
      if (!abs) { res.writeHead(404); res.end("not found"); return; }
      const type = MIME[extname(abs).toLowerCase()] || "application/octet-stream";
      res.writeHead(200, { "content-type": type, "cache-control": "no-store", "access-control-allow-origin": "*" });
      const stream = createReadStream(abs);
      stream.on("error", () => { try { res.destroy(); } catch { /* ignore */ } });
      stream.pipe(res);
    } catch (e) {
      try { res.writeHead(500); res.end(String(e?.message || e)); } catch { /* ignore */ }
    }
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise({ server, port: server.address().port }));
  });
}

function run(cmd, args, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${cmd} exited ${code}${stderr ? `: ${stderr.slice(-1200)}` : ""}`));
    });
  });
}

async function main(job) {
  const mode = job.mode === "check" ? "check" : job.mode === "still" ? "still" : "record";
  const scene = job.scene || {};
  const film = job.film || scene.film;
  if (!film || typeof film !== "object") throw new Error("film-runner: job has no film config");
  const vp = job.viewport || {};
  const width = Math.max(2, Math.round(Number(vp.width) || 1280));
  const height = Math.max(2, Math.round(Number(vp.height) || 720));
  const fps = Math.max(5, Math.min(60, Math.round(Number(film.fps) || 30)));
  const durationMs = Math.max(100, Math.round(Number(film.durationMs) || 1000));
  const totalFrames = Math.max(1, Math.round((durationMs / 1000) * fps));
  const seekName = String(film.seek || "__seek");
  const background = String(film.background || "#000000");
  const projectDir = resolve(String(job.projectDir || ""));
  const runDir = String(job.runDir || "");
  if (!runDir) throw new Error("film-runner: job.runDir missing");
  mkdirSync(runDir, { recursive: true });
  if (job.shotsDir) mkdirSync(job.shotsDir, { recursive: true });
  const filmSrc = String(film.src || "");
  const sharedRoot = normalizeSharedRoot(job.sharedRoot);
  const entry = resolveRunnerReadPath(projectDir, sharedRoot, filmSrc);
  if (!entry) {
    throw new Error(`film: src not found in project or shared root: ${filmSrc}`);
  }
  const narrMap = new Map((job.narrations || []).map((n) => [Number(n.index), n]));

  emit({ t: "run-start", mode, viewport: { width, height }, capture: "frames", videoOrigin: "context" });
  const { server, port } = await startStaticServer([projectDir, sharedRoot]);
  activeServer = server;
  let browser = null;
  let fatal = null;
  try {
    const { chromium } = await loadPlaywright();
    const executablePath = job.browser?.executablePath || ensureBrowserExecutable({
      chromium,
      choice: job.browser?.choice || job.browserChoice,
      env: process.env,
      log: (m) => {
        try { process.stderr.write(`[browser] ${m}\n`); } catch { /* ignore */ }
        emit({ t: "warn", msg: `browser: ${m}` });
      },
    }).executablePath;
    const launchArgs = [
      "--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars", "--force-color-profile=srgb",
      "--autoplay-policy=no-user-gesture-required",
      ...(job.locale ? [`--lang=${String(job.locale)}`] : []),
    ];
    browser = await chromium.launch({ executablePath, headless: true, args: launchArgs });
    activeBrowser = browser;
    const context = await browser.newContext({
      viewport: { width, height }, deviceScaleFactor: 1,
      ...(job.locale ? { locale: String(job.locale) } : {}),
    });
    await context.addInitScript(({ meta }) => {
      try { window.__FILM_META = meta; } catch { /* ignore */ }
    }, { meta: { width, height, fps, durationMs, totalFrames } });
    const page = await context.newPage();
    let warnCount = 0;
    page.on("pageerror", (err) => {
      if (warnCount < 5) { warnCount++; emit({ t: "warn", msg: `film pageerror: ${String(err?.message || err).slice(0, 300)}` }); }
    });
    page.on("console", (msg) => {
      if (msg.type() === "error" && warnCount < 5) { warnCount++; emit({ t: "warn", msg: `film console error: ${String(msg.text() || "").slice(0, 300)}` }); }
    });
    const url = `http://127.0.0.1:${port}/${filmSrc.split(/[\\/]/).map(encodeURIComponent).join("/")}`;
    const resp = await page.goto(url, { waitUntil: "load", timeout: 120_000 });
    if (resp && !resp.ok()) throw new Error(`film page HTTP ${resp.status()} for ${filmSrc} (check film.src)`);
    await page.addStyleTag({ content: `html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${background};}` });
    const seekTimeoutMs = Math.max(500, Math.min(120_000, Math.round(Number(film.seekTimeoutMs) || 15_000)));
    try {
      await page.waitForFunction((path) => {
        let cur = window;
        for (const part of String(path).split(".")) {
          if (cur === null || cur === undefined) return false;
          cur = cur[part];
        }
        return typeof cur === "function";
      }, seekName, { timeout: seekTimeoutMs });
    } catch {
      throw new Error(`film seek function "${seekName}" (window.${seekName}) not found within ${seekTimeoutMs}ms — define it in ${filmSrc} or change film.seek`);
    }
    await page.evaluate(async () => {
      try { if (document.fonts && document.fonts.ready) await document.fonts.ready; } catch { /* ignore */ }
    });

    const callSeek = (t, i) => page.evaluate(({ path, t, i }) => {
      const parts = String(path).split(".");
      let cur = window;
      for (let k = 0; k < parts.length - 1; k++) cur = cur?.[parts[k]];
      const fn = cur?.[parts[parts.length - 1]];
      if (typeof fn !== "function") throw new Error(`film seek function missing: ${path}`);
      return Promise.resolve(fn.call(cur, t, i));
    }, { path: seekName, t, i });

    if (mode === "check") {
      await callSeek(0, 0);
      emit({ t: "run-end", totalMs: 0, fatal: null });
      emit({ t: "done" });
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      browser = null;
      activeBrowser = null;
      return;
    }

    if (mode === "still") {
      // Look-dev mode: render only the requested times to PNG (no video encode).
      const stills = Array.isArray(job.stills) ? job.stills : [];
      if (!stills.length) throw new Error("film-runner: still mode requires job.stills");
      const lastT = (totalFrames - 1) / fps;
      for (const s of stills) {
        const outFile = String(s?.file || "");
        if (!outFile) throw new Error("film-runner: still entry missing file");
        const rawT = Number(s?.t);
        const t = Math.max(0, Math.min(lastT, Number.isFinite(rawT) ? rawT : 0));
        const frame = Math.min(totalFrames - 1, Math.max(0, Math.round(t * fps)));
        mkdirSync(dirname(outFile), { recursive: true });
        try {
          await callSeek(t, frame);
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
          await page.screenshot({ path: outFile, type: "png" });
        } catch (e) {
          throw new Error(`film still render failed at t=${t.toFixed(3)}s: ${String(e?.message || e)}`);
        }
        emit({ t: "still", at: t, frame, file: outFile });
      }
      emit({ t: "run-end", totalMs: 0, fatal: null });
      emit({ t: "done" });
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      browser = null;
      activeBrowser = null;
      return;
    }

    const framesDir = `${runDir}/film-frames`;
    try { rmSync(framesDir, { recursive: true, force: true }); } catch { /* best effort */ }
    mkdirSync(framesDir, { recursive: true });
    for (let i = 0; i < totalFrames; i++) {
      const t = i / fps;
      try {
        await callSeek(t, i);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
        await page.screenshot({ path: `${framesDir}/frame-${String(i + 1).padStart(6, "0")}.png`, type: "png" });
      } catch (e) {
        throw new Error(`film seek/render failed at frame ${i} (t=${t.toFixed(3)}s): ${String(e?.message || e)}`);
      }
      if (i === 0 || i === totalFrames - 1 || (i + 1) % Math.max(1, Math.round(fps)) === 0) {
        emit({ t: "film-progress", frame: i + 1, total: totalFrames });
      }
    }

    // Timeline cue events (film time == video time; leadMs stays 0).
    const cues = Array.isArray(film.cues) ? film.cues : [];
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i] || {};
      const narr = narrMap.get(i);
      const dur = Number(narr?.durMs) || 0;
      const hold = Math.max(Number(cue.ms) || 0, dur);
      const tStart = Math.max(0, Math.round(Number(cue.at) || 0));
      const tEnd = Math.max(tStart, Math.min(durationMs, tStart + Math.round(hold)));
      emit({ t: "step-start", i, action: "film", origin: "scene" });
      emit({
        t: "step-end", i, action: "film", origin: "scene", sourceIndex: i, tStart, tEnd,
        narration: String(cue.text || ""),
        narrationAudio: narr ? `narration-${String(i).padStart(2, "0")}.mp3` : undefined,
        narrationDur: narr ? dur : undefined,
      });
    }

    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    browser = null;
    activeBrowser = null;

    const ffmpeg = process.env.AITI_FFMPEG_BIN || "ffmpeg";
    await run(ffmpeg, [
      "-y", "-v", "error", "-framerate", String(fps), "-start_number", "1",
      "-i", "film-frames/frame-%06d.png",
      "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p",
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
      "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709",
      "-movflags", "+faststart", "raw.mp4",
    ], { cwd: runDir });
    try { rmSync(framesDir, { recursive: true, force: true }); } catch { /* best effort */ }
    emit({ t: "run-end", totalMs: durationMs, fatal: null });
    emit({ t: "video", file: "raw.mp4" });
    emit({ t: "done" });
  } catch (e) {
    fatal = String(e?.message || e);
    emit({ t: "fatal", error: fatal });
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    activeBrowser = null;
    try { server.closeAllConnections?.(); server.close(); } catch { /* ignore */ }
    activeServer = null;
  }
  if (fatal) process.exit(1);
}

if (jobPath) {
  const job = JSON.parse(readFileSync(jobPath, "utf8"));
  main(job).catch((e) => {
    emit({ t: "fatal", error: String(e?.message || e) });
    process.exit(1);
  });
}
