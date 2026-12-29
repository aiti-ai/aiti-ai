/**
 * caption-server.mjs — shared live caption bar.
 *
 * A loopback HTTP server serves a frameless caption page and pushes subtitle frames
 * over SSE; a separate Chromium `--app` window shows them (best-effort always-on-top
 * via wmctrl on X11). Shared by:
 *   - runner.mjs       (browser live mode: main demo window + this caption window)
 *   - system-runner.mjs (desktop surface: `subtitle.mode:"overlay"` live captions)
 *
 * The caption bar paints its own translucent background, so it does NOT depend on the
 * toplevel window being truly transparent — it works on Xvfb/VNC without a compositor
 * (unlike the desktop-widget/GTK overlay paths).
 */
import { createRequire } from "node:module";
import { existsSync, statSync, createReadStream, readFileSync, mkdtempSync, rmSync, realpathSync } from "node:fs";
import { join, extname, sep } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { spawnBin } from "./spawn-bin.mjs";
import { resolveSystemBrowser } from "./browser.mjs";

export const CAPTION_TITLE = "aiti-video-studio captions";

export const CAPTION_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>${CAPTION_TITLE}</title>
<style>
  html,body{margin:0;padding:0;background:transparent;overflow:hidden;height:100%}
  #bar{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;
       background:var(--cap-bg,rgba(12,14,18,.92));color:var(--cap-color,#f5f7fa);
       font-family:"Noto Color Emoji","Noto Sans CJK SC","Noto Sans SC",sans-serif;
       font-size:var(--cap-fs,30px);font-weight:var(--cap-weight,700);line-height:1.3;
       letter-spacing:.01em;text-shadow:0 1px 3px rgba(0,0,0,.55);
       padding:0 28px;text-align:center;border-bottom:var(--cap-border,1px solid rgba(255,255,255,.08));user-select:none}
  #bar.status{font-size:calc(var(--cap-fs,30px) * .73);color:#cbd5e1}
  #bar .mark{margin-right:10px}
  audio{display:none}
  body.bubble #bar{position:absolute;inset:auto;left:50%;bottom:14px;transform:translateX(-50%);
       max-width:94%;box-sizing:border-box;border:var(--cap-border,1px solid rgba(255,255,255,.16));
       border-radius:var(--cap-radius,14px);
       padding:12px 26px;border-bottom:var(--cap-border,1px solid rgba(255,255,255,.16))}
  body.autosize.bubble #bar{width:100%;max-width:100%}
</style></head><body>
<div id="bar"><span class="mark">🎬</span><span id="text">字幕条就绪…</span></div>
<audio id="player"></audio>
<script>
  const q = new URLSearchParams(location.search);
  if (q.get("bubble") === "1") document.body.classList.add("bubble");
  // Caption style is applied through CSS custom properties (no HTML/CSS injection):
  // values are clamped numbers or short CSS color strings set via CSSOM.
  const root = document.documentElement;
  const num = (key, min, max, prop, unit = "px") => {
    const raw = q.get(key); if (raw === null) return;
    const n = Number(raw); if (!Number.isFinite(n)) return;
    root.style.setProperty(prop, String(Math.min(max, Math.max(min, Math.round(n)))) + unit);
  };
  num("fontSize", 10, 120, "--cap-fs");
  num("weight", 100, 900, "--cap-weight", "");
  num("radius", 0, 80, "--cap-radius");
  const color = q.get("color");
  if (color && color.length <= 64) root.style.setProperty("--cap-color", color);
  const bg = q.get("bg");
  if (bg && bg.length <= 64) {
    root.style.setProperty("--cap-bg", bg);
    if (bg === "transparent") root.style.setProperty("--cap-border", "none");
  }
  const bar = document.getElementById("bar");
  const text = document.getElementById("text");
  const player = document.getElementById("player");
  const mark = bar.querySelector(".mark");
  let curAudio = null;

  // When this page is hosted by aiti-desktop-widget, loopback page-control lets
  // the caption bubble resize around its center for each subtitle. Chromium --app
  // has no __TAURI__, so this stays dormant in the shared fallback path.
  const widgetTauri = (() => {
    try {
      const api = window.__TAURI__;
      const win = api && api.window && api.window.getCurrentWindow ? api.window.getCurrentWindow() : null;
      return api && api.dpi && win ? { win: win, dpi: api.dpi } : null;
    } catch { return null; }
  })();
  const autoSize = {
    enabled: false, maxWidth: 0, minWidth: 220,
    currentWidth: 0, currentHeight: 0, centerX: 0, centerY: 0,
    busy: false, queued: false, lastText: "",
  };
  function intrinsicTextWidth() {
    // The live span wraps in a narrow window, so measure an unwrapped clone with
    // the same computed font instead of reading its current line-box width.
    const probe = document.createElement("span");
    probe.textContent = text.textContent || "";
    const cs = getComputedStyle(text);
    probe.style.cssText = "position:absolute;left:-100000px;top:0;visibility:hidden;white-space:nowrap;"
      + "font-family:" + cs.fontFamily + ";font-size:" + cs.fontSize + ";font-weight:" + cs.fontWeight
      + ";letter-spacing:" + cs.letterSpacing + ";line-height:" + cs.lineHeight;
    bar.appendChild(probe);
    const width = Math.ceil(probe.getBoundingClientRect().width);
    probe.remove();
    return width;
  }
  function desiredWidth() {
    const barStyle = getComputedStyle(bar);
    const markStyle = getComputedStyle(mark);
    const textWidth = intrinsicTextWidth();
    const markWidth = mark.getBoundingClientRect().width + (parseFloat(markStyle.marginRight) || 0);
    const pad = (parseFloat(barStyle.paddingLeft) || 0) + (parseFloat(barStyle.paddingRight) || 0) +
      (parseFloat(barStyle.borderLeftWidth) || 0) + (parseFloat(barStyle.borderRightWidth) || 0);
    return Math.max(autoSize.minWidth, Math.min(autoSize.maxWidth, Math.ceil(pad + markWidth + textWidth + 8)));
  }
  async function fitCaption() {
    if (!autoSize.enabled || !widgetTauri) return;
    const label = text.textContent || "";
    if (!label) return;
    if (autoSize.busy) { autoSize.queued = true; return; }
    if (label === autoSize.lastText) return;
    autoSize.busy = true;
    autoSize.lastText = label;
    const win = widgetTauri.win;
    const dpi = widgetTauri.dpi;
    try {
      const target = desiredWidth();
      const logicalHeight = Math.max(1, Math.round(window.innerHeight));
      const targetSize = new dpi.LogicalSize(target, logicalHeight);
      const scale = await win.scaleFactor();
      const targetWidth = Math.round(target * scale);
      const targetHeight = Math.round(logicalHeight * scale);
      // outerSize/outerPosition can lag behind setSize on X11; keep our own center
      // and physical size so back-to-back subtitle updates do not jump sideways.
      if (Math.abs(targetWidth - autoSize.currentWidth) > 2) {
        await win.setMinSize(targetSize);
        await win.setMaxSize(targetSize);
        await win.setSize(targetSize);
        await win.setPosition(new dpi.PhysicalPosition(
          Math.round(autoSize.centerX - targetWidth / 2),
          Math.round(autoSize.centerY - targetHeight / 2),
        ));
        autoSize.currentWidth = targetWidth;
        autoSize.currentHeight = targetHeight;
      }
    } catch {
      autoSize.enabled = false;
    } finally {
      autoSize.busy = false;
      if (autoSize.queued) {
        autoSize.queued = false;
        requestAnimationFrame(function () { fitCaption(); });
      }
    }
  }
  function scheduleFit(force) {
    if (!autoSize.enabled || !widgetTauri) return;
    if (force) autoSize.lastText = "";
    requestAnimationFrame(function () { fitCaption(); });
  }
  async function initAutoSize() {
    if (!widgetTauri || q.get("autosize") === "0") return;
    document.body.classList.add("autosize");
    try {
      const win = widgetTauri.win;
      const position = await win.outerPosition();
      const size = await win.outerSize();
      autoSize.currentWidth = size.width;
      autoSize.currentHeight = size.height;
      autoSize.centerX = position.x + size.width / 2;
      autoSize.centerY = position.y + size.height / 2;
      autoSize.maxWidth = Math.max(autoSize.minWidth, Math.round(window.innerWidth));
      autoSize.enabled = true;
      try {
        await win.onMoved(function (event) {
          autoSize.centerX = event.payload.x + autoSize.currentWidth / 2;
          autoSize.centerY = event.payload.y + autoSize.currentHeight / 2;
        });
      } catch { /* event API unavailable; initial center is enough */ }
      scheduleFit(true);
    } catch { /* no page-control permission */ }
  }
  function play(src) {
    if (curAudio) { try { curAudio.pause(); } catch {} curAudio = null; }
    if (!src) return;
    player.src = src; player.currentTime = 0;
    player.play().catch(() => {}); curAudio = player;
  }
  const es = new EventSource("/events");
  es.onmessage = (e) => {
    let f; try { f = JSON.parse(e.data); } catch { return; }
    if (f.kind === "subtitle") {
      bar.classList.remove("status"); mark.textContent = "🎬";
      text.textContent = f.text || "";
      scheduleFit();
      play(f.audio);
    } else if (f.kind === "status") {
      bar.classList.add("status"); mark.textContent = f.mark || "ℹ️";
      text.textContent = f.text || "";
      scheduleFit();
      if (f.stopAudio) play(null);
    }
  };
  es.onerror = () => { /* EventSource auto-reconnects */ };
  void initAutoSize();
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () { scheduleFit(true); }).catch(function () {});
  }
</script>
</body></html>`;

const clampInt = (value, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(max, Math.max(min, n)));
};

/**
 * Query string for the caption page style. Numbers are clamped; color/background are
 * short CSS values (applied via CSSOM on the page, so they cannot inject markup).
 * style: { fontSize?, fontWeight?, color?, background?, radius? }
 */
export function captionStyleQuery(style = {}) {
  const params = new URLSearchParams();
  for (const [param, key, min, max] of [
    ["fontSize", "fontSize", 10, 120],
    ["weight", "fontWeight", 100, 900],
    ["radius", "radius", 0, 80],
  ]) {
    const n = clampInt(style[key], min, max);
    if (n !== null) params.set(String(param), String(n));
  }
  for (const [param, key] of [["color", "color"], ["bg", "background"]]) {
    const value = style[key];
    if (typeof value === "string" && value.trim() && value.length <= 64) params.set(param, value.trim());
  }
  return params.toString();
}

/** Build a caption page URL, optionally in bubble mode and with scene-driven styling. */
export function captionUrl(base, { bubble = false, style = {} } = {}) {
  const params = new URLSearchParams(captionStyleQuery(style));
  if (bubble) params.set("bubble", "1");
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolve Playwright from this package, falling back to explicit module dirs. */
export async function loadPlaywright() {
  try { return await import("playwright"); } catch { /* fall through to explicit dirs */ }
  const dirs = String(process.env.VIDEO_STUDIO_MODULE_DIRS || process.env.DEMO_STUDIO_MODULE_DIRS || "").split(":").filter(Boolean);
  const req = createRequire(import.meta.url);
  for (const d of dirs) {
    try { return { chromium: req(join(d, "playwright")).chromium }; } catch { /* next */ }
  }
  throw new Error("playwright not resolvable from runner (install into the shared webRoot node_modules or set VIDEO_STUDIO_MODULE_DIRS)");
}


/** Wrap a project HTML page in a transparent shell so enter/exit fade can be animated without reloading it. */
function overlayShell(src, inMs, outMs) {
  const frameSrc = `/project/${src}`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden}
    iframe{display:block;width:100%;height:100%;border:0;background:transparent;opacity:1}
  </style></head><body><iframe id="frame" src="${frameSrc}"></iframe><script>
    const frame=document.getElementById("frame");
    const q=new URLSearchParams(location.search);
    const inMs=Math.max(100,Math.min(3000,Number(q.get("in"))||${inMs}));
    const outMs=Math.max(100,Math.min(3000,Number(q.get("out"))||${outMs}));
    const enterFade=q.get("enter")==="1";
    let current=enterFade?0:1;
    frame.style.opacity=String(current);
    function fadeTo(target, ms){
      const from = target === 1 ? 0 : current;
      frame.style.transition="none";
      frame.style.opacity=String(from);
      void frame.offsetWidth;
      frame.style.transition="opacity "+ms+"ms ease";
      frame.style.opacity=String(target);
      current=target;
    }
    function apply(){
      const mode=location.hash.slice(1);
      if(mode==="in") fadeTo(1,inMs);
      else if(mode==="out") fadeTo(0,outMs);
    }
    addEventListener("hashchange",apply);
    apply();
  </script></body></html>`;
}

/** Loopback server: caption page + narration audio + SSE push. */
export function startCaptionServer(runDir, opts = {}) {
  const clients = new Set();
  const projectDir = opts.projectDir ? String(opts.projectDir) : "";
  const sharedRoot = opts.sharedRoot ? String(opts.sharedRoot) : "";
  // Replay the latest frame to late-connecting pages (the overlay may open after the
  // first caption is pushed, e.g. the first step's narration).
  let lastFrame = null;
  const MIME = {
    ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8", ".png": "image/png",
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
    ".svg": "image/svg+xml", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".webm": "video/webm",
  };
  /** Find a readable file under the first matching root (project dir first, shared root fallback). */
  const findInRoots = (rootDirs, rel) => {
    for (const dir of Array.isArray(rootDirs) ? rootDirs : [rootDirs]) {
      if (!dir) continue;
      try {
        const root = realpathSync(dir);
        const file = realpathSync(join(root, rel));
        if (file.startsWith(root + sep) && statSync(file).isFile()) return file;
      } catch { /* try next root */ }
    }
    return null;
  };
  /** Serve a file under the given roots with a realpath containment check (no traversal/symlinks out). */
  const serveStatic = (res, rootDirs, encodedRel) => {
    try {
      const rel = decodeURIComponent(encodedRel);
      if (!rel || rel.includes("\0")) throw new Error("invalid path");
      const file = findInRoots(rootDirs, rel);
      if (!file) throw new Error("outside root");
      res.writeHead(200, { "content-type": MIME[extname(file).toLowerCase()] || "application/octet-stream", "cache-control": "no-store" });
      createReadStream(file).pipe(res);
    } catch { res.writeHead(404); res.end(); }
  };
  const server = createServer((req, res) => {
    const rawUrl = req.url || "/";
    const url = rawUrl.split("?")[0];
    if (url === "/caption-bar.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(CAPTION_HTML);
    } else if (url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify({ kind: "status", text: "已连接字幕条", mark: "🎬" })}\n\n`);
      if (lastFrame) res.write(`data: ${JSON.stringify(lastFrame)}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
    } else if (/^\/narration-[A-Za-z0-9_.-]+\.mp3$/.test(url) && runDir) {
      const file = join(runDir, url.slice(1));
      if (existsSync(file)) {
        res.writeHead(200, { "content-type": "audio/mpeg" });
        createReadStream(file).pipe(res);
      } else { res.writeHead(404); res.end(); }
    } else if (url.startsWith("/overlay/") && projectDir) {
      // Fade shell around a project HTML page. The iframe keeps the page alive
      // across hash changes, so fade-in/out does not reload its state.
      try {
        const rel = decodeURIComponent(url.slice("/overlay/".length));
        if (!rel || rel.includes("\0")) throw new Error("invalid path");
        const file = findInRoots([projectDir, sharedRoot], rel);
        if (!file) throw new Error("outside root");
        const q = new URL(rawUrl, "http://127.0.0.1").searchParams;
        const inMs = Math.max(100, Math.min(3000, Number(q.get("in")) || 500));
        const outMs = Math.max(100, Math.min(3000, Number(q.get("out")) || 500));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(overlayShell(rel.split("/").map((part) => encodeURIComponent(part)).join("/"), inMs, outMs));
      } catch { res.writeHead(404); res.end(); }
    } else if (url.startsWith("/project/") && projectDir) {
      // Interactive overlay-window assets (project directory first, shared root fallback).
      serveStatic(res, [projectDir, sharedRoot], url.slice("/project/".length));
    } else if (url.startsWith("/run/") && runDir) {
      // Run-local generated pages (annotation widget frames, previews).
      serveStatic(res, runDir, url.slice("/run/".length));
    } else if (/^\/media\/\d+$/.test(url) && runDir) {
      // Live media viewer: serve the prepared asset by its scene step index.
      const index = Number(url.split("/").pop());
      try {
        const manifestPath = join(runDir, "media-assets.json");
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        const asset = (manifest.assets || []).find((a) => Number(a.index) === index);
        const file = asset?.file;
        if (!file || !existsSync(file)) { res.writeHead(404); res.end(); return; }
        const ext = String(file).slice(String(file).lastIndexOf(".")).toLowerCase();
        const mime = ext === ".mp4" || ext === ".m4a" ? "video/mp4"
          : ext === ".webm" ? "video/webm"
          : ext === ".mov" ? "video/quicktime"
          : ext === ".png" ? "image/png"
          : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
          : ext === ".webp" ? "image/webp"
          : ext === ".gif" ? "image/gif"
          : ext === ".mp3" ? "audio/mpeg"
          : ext === ".wav" ? "audio/wav"
          : ext === ".ogg" ? "audio/ogg"
          : "application/octet-stream";
        const st = statSync(file);
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(String(range));
          if (m) {
            const start = m[1] ? Number(m[1]) : 0;
            const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
            if (start <= end && start < st.size) {
              res.writeHead(206, {
                "content-type": mime, "content-length": String(end - start + 1),
                "content-range": `bytes ${start}-${end}/${st.size}`, "accept-ranges": "bytes",
              });
              createReadStream(file, { start, end }).pipe(res);
              return;
            }
          }
        }
        res.writeHead(200, { "content-type": mime, "content-length": String(st.size), "accept-ranges": "bytes" });
        createReadStream(file).pipe(res);
      } catch { res.writeHead(404); res.end(); }
    } else { res.writeHead(404); res.end(); }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      port: /** @type {any} */ (server.address()).port,
      broadcast(frame) {
        lastFrame = frame;
        const data = `data: ${JSON.stringify(frame)}\n\n`;
        for (const c of clients) { try { c.write(data); } catch { /* dropped client */ } }
      },
      close: () => { try { server.close(); } catch { /* raced exit */ } },
    }));
  });
}

/** Locate the aiti-desktop-widget shell: explicit env → ~/.pi/bin → PATH (with Windows shims). */
export function desktopWidgetBin() {
  const fromEnv = String(process.env.AITI_DESKTOP_WIDGET_BIN || "").trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const find = (dir, name) => {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
    return "";
  };
  if (home) {
    const installed = find(join(home, ".pi", "bin"), "aiti-desktop-widget");
    if (installed) return installed;
  }
  for (const dir of String(process.env.PATH || "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    const candidate = find(dir, "aiti-desktop-widget");
    if (candidate) return candidate;
  }
  return "";
}

/**
 * Open the page in aiti-desktop-widget (frameless Tauri shell).
 *
 * Returns null when the binary is missing or exits during startup, so callers can
 * fall back to Chrome/GTK. opts: { width, height, x, y, title, clickThrough = true,
 * resizable = false, bin, args }.
 */
export async function openWidgetWindow(url, opts = {}) {
  const bin = String(opts.bin || desktopWidgetBin()).trim();
  if (!bin) return null;
  const width = Math.max(120, Math.round(Number(opts.width) || 1280));
  const height = Math.max(40, Math.round(Number(opts.height) || 88));
  const x = Math.round(Number(opts.x) || 0);
  const y = Math.round(Number(opts.y) || 0);
  const title = String(opts.title || CAPTION_TITLE);
  const args = [
    "--url", url,
    "--width", String(width),
    "--height", String(height),
    "--x", String(x),
    "--y", String(y),
    "--title", title,
    "--click-through", opts.clickThrough === false ? "false" : "true",
    "--resizable", opts.resizable === true ? "true" : "false",
    ...(Array.isArray(opts.args) ? opts.args : []),
  ];
  const child = spawnBin(bin, args, { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-2000); });
  // Fixed settle delay: the window maps and loads the page; a startup failure shows as an exit.
  await sleep(2500);
  if (child.exitCode !== null) {
    console.error(`aiti-desktop-widget exited during startup (${child.exitCode}): ${stderr.trim()}`);
    return null;
  }
  const close = async () => {
    try { child.stdin?.write(JSON.stringify({ cmd: "close" }) + "\n"); } catch { /* gone */ }
    const closed = await Promise.race([
      new Promise((resolve) => child.once("close", () => resolve(true))),
      sleep(1200).then(() => false),
    ]);
    if (!closed && child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      await Promise.race([
        new Promise((resolve) => child.once("close", resolve)),
        sleep(2000),
      ]);
      if (child.exitCode === null) { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    }
  };
  return { browser: { close }, proc: child, kind: "widget", bin };
}

/**
 * Chromium `--app` fallback. Keeps the WM titlebar (Chrome requests system decorations),
 * so it is only used when aiti-desktop-widget is unavailable.
 * opts: { width, height, x, y, onTop = true, title = CAPTION_TITLE, args = [], bin }
 *
 * The browser binary is spawned directly (Playwright only locates it): Playwright
 * launches Chromium with `--no-startup-window`, so `chromium.launch()` alone creates
 * no window at all, and its `--app` window is not reliably sized/titled. A dedicated
 * `--user-data-dir` keeps the overlay independent of any running Chrome profile.
 */
export async function openChromeWindow(chromium, url, opts = {}) {
  const width = Math.max(120, Math.round(Number(opts.width) || 1280));
  const height = Math.max(40, Math.round(Number(opts.height) || 88));
  const x = Math.round(Number(opts.x) || 0);
  const y = Math.round(Number(opts.y) || 0);
  const title = String(opts.title || CAPTION_TITLE);
  const userDataDir = mkdtempSync(join(tmpdir(), "aiti-caption-"));
  let bin = String(opts.bin || process.env.AITI_CAPTION_CHROME || "").trim();
  if (!bin) bin = resolveSystemBrowser()?.path || "";
  if (!bin) { try { bin = chromium?.executablePath?.() || ""; } catch { bin = ""; } }
  if (!bin) bin = "google-chrome";
  const args = [
    `--app=${url}`,
    `--window-size=${width},${height}`,
    `--window-position=${x},${y}`,
    `--user-data-dir=${userDataDir}`,
    "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-dev-shm-usage",
    // Suppress the "Chrome for Testing is only for automated testing" infobar
    // (and the unsupported-flag warning on stable Chrome).
    "--disable-infobars",
    ...(Array.isArray(opts.args) ? opts.args : []),
  ];
  const child = spawnBin(bin, args, { stdio: "ignore" });
  let exited = false;
  child.once("close", () => { exited = true; });
  const cleanupDir = () => { try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* best-effort */ } };
  // Fixed settle delay: the app window maps, loads the page and adopts its <title>.
  await sleep(2500);
  // best-effort always-on-top via wmctrl (X11 only; silently skipped elsewhere)
  if (opts.onTop !== false) {
    try { execFile("wmctrl", ["-r", title, "-b", "add,above"], { windowsHide: true }, () => {}); } catch { /* optional tool */ }
  }
  const close = async () => {
    if (!exited) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } resolve(); }, 3000);
        child.once("close", () => { clearTimeout(timer); resolve(); });
        try { child.kill("SIGTERM"); } catch { clearTimeout(timer); resolve(); }
      });
    }
    cleanupDir();
  };
  return { browser: { close }, proc: child, userDataDir, bin };
}

/** Widget-first, Chromium fallback. `opts.widget === false` forces Chromium. */
export async function openCaptionWindow(chromium, url, opts = {}) {
  if (opts.widget !== false) {
    const widget = await openWidgetWindow(url, opts);
    if (widget) return widget;
  }
  return openChromeWindow(chromium, url, opts);
}
