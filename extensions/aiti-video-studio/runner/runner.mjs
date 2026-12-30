/**
 * runner.mjs — aiti-video-studio replay executor (spawned child process).
 *
 * Contract with the extension server:
 *   - launched as `node runner.mjs --job <jobFile>`; job JSON on disk (scene snapshot, paths, pacing)
 *   - stdout = JSONL event stream ONLY (progress/timeline/errors); diagnostics go to stderr
 *   - stdin  = JSONL answers ({kind:"decision",id,value} / {kind:"fix",i,patch}) — the server
 *     owns AI calls (ctx.invokeAI) and the ask-human channel; the runner stays AI-free
 *   - zero AI, zero extension imports: pure deterministic replay of scene.json
 *
 * Timeline: all tStart/tEnd are relative to the runner origin (measured right after the
 * browser context/page is up). For jpeg-stitch capture the first CDP frame's arrival is
 * used to derive leadMs (the pre-roll between origin and the first painted frame), which
 * the server adds to narration/subtitle times. Screenshots are taken AFTER the pacing wait
 * so they show what the viewer sees at step end.
 *
 * Capture modes:
 *   - jpeg-stitch (default): CDP Page.startScreencast → per-frame JPEGs + paint timestamps
 *     on disk; the server stitches them into a VFR video via the ffmpeg concat demuxer.
 *     Crisper than recordVideo (no ~1Mbps VP8 cap), no white lead-in, paint-time accurate.
 *   - video: Playwright recordVideo (VP8 webm), kept as a fallback.
 *
 * Modes: record (headless + capture), check (fast selector probe, no video/pacing/visuals),
 * live (headed main window + caption-bar window with SSE subtitles + audio playback;
 * optional record:true archives video while presenting).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { loadPlaywright, startCaptionServer, openCaptionWindow, captionUrl } from "./caption-server.mjs";
import { browserHeadlessFromEnv, ensureBrowserExecutable } from "./browser.mjs";
import { aiToolAllowed, cdpMethodError, toolNumber as toolNumberImpl, toolString as toolStringImpl, truncateResult } from "./ai-tools.mjs";
import { runEnvironmentSetup, cleanupEnvironment, runVerifyPass, evalVerifyEntry, formatVerifyFailures } from "./env-setup.mjs";
import { resolveRunnerScript, runPostCompleteScript } from "./post-complete.mjs";
import { resolveRunnerReadPath } from "./shared-path.mjs";
import { effectiveExpect, effectiveGuard, resolveChecksConfig, runChecks } from "./checks.mjs";
import {
  ANNOTATE_FN, atToBox, annotateCss, annotateMarkup, interpolateAnnotate, normalizeAnnotate,
  planAnnotateLayout, rectToBox, resolveAnnotateConfig,
} from "./annotate.mjs";

const jobPath = (() => {
  const i = process.argv.indexOf("--job");
  return i >= 0 ? process.argv[i + 1] : null;
})();

const emit = (obj) => { try { process.stdout.write(JSON.stringify(obj) + "\n"); } catch { /* pipe gone */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, "0");
// Live page handle for the ai-decide / ai-fix tool loop. Declared before the
// top-level main(job) call so main's synchronous prefix can assign it.
const aiTools = { ctx: null };
const runCmd = (cmd, args, timeoutMs = 60000) => new Promise((resolvePromise, reject) => {
  const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr?.on("data", (d) => { err = (err + d.toString()).slice(-2000); });
  const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } reject(new Error(`${cmd} timed out`)); }, timeoutMs);
  child.once("error", (e) => { clearTimeout(timer); reject(e); });
  child.once("close", (code) => {
    clearTimeout(timer);
    if (code === 0) resolvePromise();
    else reject(new Error(`${cmd} exited ${code}${err ? `: ${err.trim()}` : ""}`));
  });
});

// exportable helpers (unit tests import them); the run starts only when --job is passed
export { interpolate, evalWhen, lookupPath, overlayHtml, escapeHtml, stepHoldMs, buildRedactPlan, globalRedactRules, redactRulesForStep, isStepAlreadyExecuted, missingDependencies, REDACT_INIT };

if (!jobPath) {
  // imported as a module (unit tests): helpers only, nothing runs
} else {
  const job = JSON.parse(readFileSync(jobPath, "utf8"));
  main(job).catch((e) => {
    emit({ t: "fatal", error: String(e?.message || e) });
    process.exit(1);
  });
}

// ── expression helpers (kept in sync with server/scene.ts) ───────────────────

function lookupPath(path, scope) {
  let cur = scope;
  for (const part of String(path).split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function interpolate(tpl, scope) {
  const missing = [];
  const text = String(tpl).replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}\}/g, (_m, path) => {
    const v = lookupPath(path, scope);
    if (v === undefined || v === null || v === "") { missing.push(path); return ""; }
    return String(v);
  });
  return { text, missing };
}

/** Total on-screen budget for a step (exported for unit tests). */
function stepHoldMs({ preMs = 0, narrationDurMs = 0, holdScale = 1, postMs = 0, minStepMs = 0, elapsedMs = 0 } = {}) {
  const need = Math.max(minStepMs, preMs + narrationDurMs * holdScale + postMs);
  return Math.max(0, Math.round(need - elapsedMs));
}

function evalWhen(expr, vars) {
  const e = String(expr ?? "").trim();
  if (!e) return true;
  const neg = e.startsWith("!");
  const v = lookupPath(neg ? e.slice(1).trim() : e, { vars: vars ?? {} });
  return neg ? !v : !!v;
}

/** Depends-on ids/names that have not completed successfully in this run. */
function missingDependencies(dependsOn, doneIds) {
  if (!Array.isArray(dependsOn) || dependsOn.length === 0) return [];
  return dependsOn.map((dep) => String(dep)).filter((dep) => !doneIds.has(dep));
}

// ── overlay rendering (Node side: build escaped HTML, the page only attaches it) ─

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

const OVERLAY_THEME = {
  dark: { bg: "rgba(0,0,0,.82)", fg: "#fff", sub: "rgba(255,255,255,.85)", shadow: "0 8px 32px rgba(0,0,0,.4)", border: "1px solid rgba(255,255,255,.08)" },
  light: { bg: "rgba(255,255,255,.92)", fg: "#111", sub: "rgba(0,0,0,.7)", shadow: "0 8px 32px rgba(0,0,0,.16)", border: "1px solid rgba(0,0,0,.06)" },
};

const ARROW_PATHS = {
  "up": "M24 44 L24 8 M24 8 L12 20 M24 8 L36 20",
  "down": "M24 4 L24 40 M24 40 L12 28 M24 40 L36 28",
  "left": "M44 24 L8 24 M8 24 L20 12 M8 24 L20 36",
  "right": "M4 24 L40 24 M40 24 L28 12 M40 24 L28 36",
  "up-left": "M38 38 L10 10 M10 10 L10 24 M10 10 L24 10",
  "up-right": "M10 38 L38 10 M38 10 L24 10 M38 10 L38 24",
  "down-left": "M38 10 L10 38 M10 38 L24 38 M10 38 L10 24",
  "down-right": "M10 10 L38 38 M38 38 L24 38 M38 38 L38 24",
};

/** Curated demo blocks (Argo's overlay-block idea, lightweight HTML/CSS, escaped props). */
const BLOCK_NAMES = [
  "x-post", "macos-notification", "yt-lower-third", "data-chart", "spotify-card", "logo-outro",
  "instagram-follow", "tiktok-follow", "reddit-post", "flowchart", "app-showcase", "ui-3d-reveal",
  "custom",
];

function blockHtml(cue, theme) {
  const t = overlayThemeColors(theme);
  const p = (cue.props && typeof cue.props === "object") ? cue.props : {};
  const esc = escapeHtml;
  const card = { background: "rgba(15,18,28,.96)", color: "#f5f7fa", border: "1px solid rgba(255,255,255,.08)", borderRadius: "16px", boxShadow: "0 12px 40px rgba(0,0,0,.45)", padding: "18px 20px" };
  if (cue.block === "x-post") {
    const name = String(p.name || "Jane Doe");
    const handle = String(p.handle || "@jane");
    const body = String(p.body || "this is exactly what I needed");
    const time = String(p.timestamp || "2m");
    return {
      html: `<div style="display:flex;gap:12px;max-width:380px">
        <div style="flex:0 0 44px;height:44px;border-radius:50%;background:linear-gradient(135deg,#6366f1,#22d3ee);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:18px">${esc(name[0] || "J")}</div>
        <div style="min-width:0"><div style="font-size:14px"><b>${esc(name)}</b> <span style="color:#93a1c4">${esc(handle)} · ${esc(time)}</span></div>
        <div style="font-size:16px;line-height:1.45;margin-top:4px">${esc(body)}</div>
        <div style="margin-top:10px;font-size:12px;color:#93a1c4">♡ 128 · ↻ 24 · ↗ 6</div></div></div>`,
      styles: card,
    };
  }
  if (cue.block === "macos-notification") {
    return {
      html: `<div style="display:flex;gap:12px;max-width:360px;align-items:flex-start">
        <div style="flex:0 0 36px;height:36px;border-radius:9px;background:linear-gradient(135deg,#f97316,#ec4899);display:flex;align-items:center;justify-content:center;font-size:18px">🔔</div>
        <div><div style="font-size:13px;font-weight:700;letter-spacing:.02em;color:#e8eeff">${esc(String(p.title || "Video Studio"))}</div>
        <div style="font-size:13px;color:#c7d2e8;margin-top:2px">${esc(String(p.body || "Recording finished — final.mp4 is ready."))}</div></div></div>`,
      styles: { ...card, padding: "14px 16px", borderRadius: "14px", maxWidth: 360 },
    };
  }
  if (cue.block === "yt-lower-third") {
    return {
      html: `<div style="display:flex;align-items:stretch;gap:0;max-width:520px">
        <div style="width:6px;background:#ff0033;border-radius:3px"></div>
        <div style="background:linear-gradient(90deg,rgba(0,0,0,.92),rgba(0,0,0,.65));padding:14px 26px;border-radius:0 5px 5px 0">
        <div style="font-size:22px;font-weight:600">${esc(String(p.name || "Jane Doe"))}</div>
        <div style="font-size:13px;color:rgba(255,255,255,.75);margin-top:2px">${esc(String(p.title || "Host · Video Studio"))}</div></div></div>`,
      styles: { padding: 0 },
    };
  }
  if (cue.block === "data-chart") {
    const labels = Array.isArray(p.labels) && p.labels.length ? p.labels.map(String) : ["A", "B", "C", "D"];
    const values = Array.isArray(p.values) && p.values.length ? p.values.map((v) => Number(v) || 0) : [42, 68, 54, 90];
    const max = Math.max(1, ...values);
    const bars = labels.map((l, i) => {
      const v = values[i] ?? 0;
      const h = Math.max(6, Math.round((v / max) * 96));
      return `<div style="display:flex;flex-direction:column;align-items:center;gap:6px"><div style="font-size:11px;color:#93a1c4">${v}</div><div style="width:26px;height:${h}px;border-radius:6px 6px 3px 3px;background:linear-gradient(180deg,#5b8cff,#7c3aed)"></div><div style="font-size:11px;color:#93a1c4">${esc(l)}</div></div>`;
    }).join("");
    return {
      html: `<div><div style="font-size:13px;font-weight:600;color:#c7d2e8;margin-bottom:10px">${esc(String(p.title || "Weekly run time"))}</div><div style="display:flex;gap:16px;align-items:flex-end">${bars}</div></div>`,
      styles: { ...card, padding: "18px 22px" },
    };
  }
  if (cue.block === "spotify-card") {
    return {
      html: `<div style="display:flex;gap:14px;align-items:center;max-width:360px">
        <div style="flex:0 0 54px;height:54px;border-radius:10px;background:linear-gradient(135deg,#1db954,#0f766e);display:flex;align-items:center;justify-content:center;font-size:24px">🎵</div>
        <div style="min-width:0"><div style="font-size:12px;letter-spacing:.06em;color:#93a1c4">NOW PLAYING</div>
        <div style="font-size:16px;font-weight:600;margin-top:2px">${esc(String(p.title || "Video Studio Theme"))}</div>
        <div style="font-size:13px;color:#93a1c4">${esc(String(p.artist || "Ambient · 3:24"))}</div></div></div>`,
      styles: card,
    };
  }
  if (cue.block === "instagram-follow") {
    return {
      html: `<div style="display:flex;gap:14px;align-items:center;max-width:360px">
        <div style="flex:0 0 58px;height:58px;border-radius:50%;padding:3px;background:conic-gradient(#f58529,#dd2a7b,#8134af,#515bd4)"><div style="width:100%;height:100%;border-radius:50%;background:#111520;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:20px">J</div></div>
        <div style="min-width:0;flex:1"><div style="font-size:15px;font-weight:600">${esc(String(p.name || "jane.demos"))}</div>
        <div style="font-size:12px;color:#93a1c4">${esc(String(p.subtitle || "Video Studio · product videos"))}</div></div>
        <div style="background:#0095f6;color:#fff;border-radius:9px;padding:8px 16px;font-size:13px;font-weight:700;animation:demo-block-pulse 1.6s ease-in-out infinite">${esc(String(p.button || "Follow"))}</div></div>`,
      styles: card,
    };
  }
  if (cue.block === "tiktok-follow") {
    return {
      html: `<div style="display:flex;gap:14px;align-items:center;max-width:360px">
        <div style="flex:0 0 58px;height:58px;border-radius:50%;background:#05070d;border:2px solid #25f4ee;box-shadow:3px 0 0 #fe2c55,-3px 0 0 #25f4ee;display:flex;align-items:center;justify-content:center;font-size:24px;animation:demo-block-ring 2s ease-in-out infinite">🎵</div>
        <div style="min-width:0;flex:1"><div style="font-size:15px;font-weight:700">${esc(String(p.name || "@demo.studio"))}</div>
        <div style="font-size:12px;color:#93a1c4">${esc(String(p.subtitle || "Videos · 128"))}</div></div>
        <div style="background:#fe2c55;color:#fff;border-radius:9px;padding:8px 16px;font-size:13px;font-weight:700">${esc(String(p.button || "Follow"))}</div></div>`,
      styles: card,
    };
  }
  if (cue.block === "reddit-post") {
    return {
      html: `<div style="display:flex;gap:12px;max-width:420px">
        <div style="display:flex;flex-direction:column;align-items:center;gap:2px;color:#fb923c;font-size:12px"><div style="font-size:18px">▲</div><b>${esc(String(p.votes || "1.2k"))}</b></div>
        <div style="min-width:0"><div style="font-size:12px;color:#93a1c4">r/${esc(String(p.subreddit || "webdev"))} · ${esc(String(p.author || "u/demo"))}</div>
        <div style="font-size:16px;font-weight:600;line-height:1.35;margin-top:3px">${esc(String(p.title || "Recorded our whole demo pipeline in one afternoon"))}</div>
        <div style="font-size:12px;color:#93a1c4;margin-top:6px">💬 ${esc(String(p.comments || "84"))} comments · share · save</div></div></div>`,
      styles: card,
    };
  }
  if (cue.block === "flowchart") {
    const steps = Array.isArray(p.steps) && p.steps.length ? p.steps.map(String) : ["Author", "Record", "Export"];
    const nodes = steps.map((t, i) => `<div style="display:flex;align-items:center;gap:10px;animation:demo-block-stagger .45s ease-out ${i * 0.18}s both">
      <div style="background:linear-gradient(180deg,#1e2a4a,#141b31);border:1px solid #33446e;border-radius:10px;padding:10px 16px;font-size:14px;font-weight:600">${esc(t)}</div>
      ${i < steps.length - 1 ? '<div style="color:#5b8cff;font-size:18px">→</div>' : ""}</div>`).join("");
    return {
      html: `<div><div style="font-size:12px;letter-spacing:.08em;color:#93a1c4;margin-bottom:10px">${esc(String(p.title || "PIPELINE"))}</div><div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap">${nodes}</div></div>`,
      styles: { ...card, padding: "18px 22px" },
    };
  }
  if (cue.block === "app-showcase") {
    const icons = Array.isArray(p.apps) && p.apps.length ? p.apps.slice(0, 6) : ["🎬", "🎙️", "✂️", "📈", "🧩", "🚀"];
    return {
      html: `<div style="max-width:420px"><div style="display:flex;gap:10px;justify-content:center">${icons.map((e, i) => `<div style="width:54px;height:54px;border-radius:14px;background:linear-gradient(145deg,#1c2748,#10162a);border:1px solid #33446e;display:flex;align-items:center;justify-content:center;font-size:24px;animation:demo-block-pop .5s cubic-bezier(.2,.9,.3,1.2) ${i * 0.08}s both">${esc(String(e))}</div>`).join("")}</div>
        <div style="text-align:center;margin-top:14px;font-size:20px;font-weight:700">${esc(String(p.title || "One studio, every demo"))}</div>
        <div style="text-align:center;font-size:13px;color:#93a1c4;margin-top:4px">${esc(String(p.subtitle || "Script · Voice · Capture · Export"))}</div></div>`,
      styles: { ...card, padding: "22px 26px" },
    };
  }
  if (cue.block === "ui-3d-reveal") {
    return {
      html: `<div style="animation:demo-block-3d .7s cubic-bezier(.2,.8,.2,1) both;transform-origin:50% 60%"><div style="font-size:24px;font-weight:700">${esc(String(p.title || "AI-native demo videos"))}</div><div style="font-size:14px;color:#93a1c4;margin-top:6px">${esc(String(p.subtitle || "Deterministic replay · narration · polish"))}</div></div>`,
      styles: { ...card, padding: "24px 30px", transformStyle: "preserve-3d" },
    };
  }
  if (cue.block === "custom") {
    // server inlines the project-local HTML file (author-controlled, script tags do not
    // execute through innerHTML); styles stay neutral so the file owns its look
    return { html: String(cue.html || ""), styles: { padding: 0, background: "transparent", boxShadow: "none", border: "none" } };
  }
  // logo-outro
  return {
    html: `<div style="text-align:center;animation:demo-block-pop .5s cubic-bezier(.2,.9,.3,1.2) both">
      <div style="font-size:42px;font-weight:800;letter-spacing:-.01em">${esc(String(p.title || "Video Studio"))}</div>
      <div style="font-size:16px;color:${t.sub};margin-top:6px">${esc(String(p.subtitle || "Write the script once, re-record the video forever."))}</div></div>`,
    styles: { padding: "26px 40px", background: "radial-gradient(70% 70% at 50% 50%, rgba(8,10,18,.78), rgba(8,10,18,0))", boxShadow: "none" },
    extraCss: "@keyframes demo-block-pop{0%{transform:scale(.82);opacity:0}100%{transform:scale(1);opacity:1}}",
  };
}

function overlayThemeColors(theme) {
  return OVERLAY_THEME[theme === "light" ? "light" : "dark"];
}

/** Build {html, styles} for one typed overlay cue (theme = overlay-vs-page contrast). */
function overlayHtml(cue, theme) {
  const t = OVERLAY_THEME[theme === "light" ? "light" : "dark"];
  const type = String(cue.type || "callout");
  const shadow = t.shadow;
  if (type === "lower-third") {
    return {
      html: `<span>${escapeHtml(cue.text)}</span>`,
      styles: {
        background: t.bg, color: t.fg, padding: "14px 30px", borderRadius: "12px",
        fontSize: "28px", fontWeight: "500", textAlign: "center", maxWidth: "80vw",
        letterSpacing: "0.01em", lineHeight: "1.4", boxShadow: shadow, border: t.border,
      },
    };
  }
  if (type === "headline-card") {
    const parts = [];
    if (cue.kicker) parts.push(`<div style="font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${t.sub};margin-bottom:8px">${escapeHtml(cue.kicker)}</div>`);
    parts.push(`<div style="font-size:26px;font-weight:700;line-height:1.25;color:${t.fg}">${escapeHtml(cue.title)}</div>`);
    if (cue.body) parts.push(`<div style="font-size:16px;line-height:1.5;color:${t.sub};margin-top:8px">${escapeHtml(cue.body)}</div>`);
    return {
      html: parts.join(""),
      styles: {
        background: t.bg, backdropFilter: "blur(16px)", WebkitBackdropFilter: "blur(16px)",
        padding: "22px 26px", borderRadius: "16px", maxWidth: "420px", boxShadow: shadow, border: t.border,
      },
    };
  }
  if (type === "badge") {
    const color = String(cue.color || "#ef4444");
    return {
      html: `<span>${escapeHtml(cue.text)}</span>`,
      styles: {
        background: color, color: "#fff", padding: "6px 16px", borderRadius: "999px",
        fontSize: "18px", fontWeight: "600", letterSpacing: ".02em", boxShadow: shadow,
      },
    };
  }
  if (type === "arrow") {
    const dir = String(cue.direction || "down");
    const size = Math.max(16, Math.min(200, Number(cue.size) || 56));
    const color = String(cue.color || "#ef4444");
    const path = ARROW_PATHS[dir] || ARROW_PATHS["down"];
    const parts = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="${size}" height="${size}" style="display:block;filter:drop-shadow(0 2px 4px rgba(0,0,0,.3))"><path d="${path}" stroke="${escapeHtml(color)}" stroke-width="${Math.max(3, Math.round(size / 12))}" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`,
    ];
    if (cue.label) parts.push(`<div style="font-size:${Math.max(12, Math.round(size * 0.35))}px;font-weight:600;color:${t.fg};margin-top:6px;text-align:center;text-shadow:0 1px 4px rgba(0,0,0,.6)">${escapeHtml(cue.label)}</div>`);
    return { html: parts.join(""), styles: { display: "flex", flexDirection: "column", alignItems: "center", padding: "8px" } };
  }
  if (type === "block") return blockHtml(cue, theme);
  if (type === "image-card") {
    const parts = [`<img src="${escapeHtml(cue.src)}" style="max-width:100%;border-radius:8px;display:block" />`];
    if (cue.title) parts.push(`<div style="font-size:18px;font-weight:600;color:${t.fg};margin-top:12px">${escapeHtml(cue.title)}</div>`);
    if (cue.body) parts.push(`<div style="font-size:14px;color:${t.sub};margin-top:4px;line-height:1.4">${escapeHtml(cue.body)}</div>`);
    return {
      html: parts.join(""),
      styles: {
        background: t.bg, backdropFilter: "blur(12px)", WebkitBackdropFilter: "blur(12px)",
        padding: "16px", borderRadius: "14px", maxWidth: "360px", boxShadow: shadow, border: t.border,
      },
    };
  }
  // callout (default)
  return {
    html: `<span>${escapeHtml(cue.text)}</span>`,
    styles: {
      background: t.bg, color: t.fg, padding: "10px 18px", borderRadius: "20px",
      fontSize: "16px", fontWeight: "500", lineHeight: "1.3", maxWidth: "300px",
      boxShadow: shadow, border: t.border,
    },
  };
}

// ── stdin answer bridge (server → runner) ────────────────────────────────────

const pendingAnswers = new Map(); // "<kind>:<id>" → resolver(msg)

// Live presentation controls (pause/resume/skip/jump). The server writes
// {kind:"control",action,step} to stdin; every wait below is interruptible.
const control = { paused: false, skip: false, jumpTo: null, waiters: new Set() };
function controlWake() {
  for (const wake of control.waiters) wake();
  control.waiters.clear();
}
async function waitIfPaused() {
  while (control.paused) await new Promise((resolve) => control.waiters.add(resolve));
}
/** Event-driven sleep that wakes on pause/resume/skip/jump (never a polling loop). */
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

// ── AI tool bridge (ai-decide / ai-fix tool calling) ────────────────────────
// Policy (allowlist, CDP gates, clamps) lives in ./ai-tools.mjs so it is unit
// testable; this file only executes the tools against the live page.
function toolString(v, max = 2000) { return toolStringImpl(v, max); }
function toolNumber(v, dflt, min, max) { return toolNumberImpl(v, dflt, min, max); }

/**
 * Mask the text of privacy-redacted elements before the DOM goes to the model.
 * The scene's redact rules are installed as CSS classes on the page, so we ask the
 * page which elements currently match and replace their text/attribute values.
 */
async function maskRedactedHtml(page, html, selectors) {
  const list = (Array.isArray(selectors) ? selectors : []).filter((x) => typeof x === "string" && x.trim() && !/[{}]/.test(x));
  if (!list.length || !html) return { dom: html, masked: 0 };
  let masked = 0;
  let dom = html;
  for (const selector of list.slice(0, 40)) {
    try {
      const values = await page.evaluate((sel) => {
        const out = [];
        const nodes = Array.from(document.querySelectorAll(sel)).slice(0, 20);
        for (const n of nodes) {
          const text = (n.textContent || "").trim();
          if (text) out.push(text.slice(0, 200));
          for (const attr of ["value", "placeholder", "aria-label", "title", "alt"]) {
            const v = n.getAttribute?.(attr);
            if (v) out.push(v.slice(0, 200));
          }
        }
        return out;
      }, selector).catch(() => []);
      for (const v of values) {
        if (!v || v.length < 2) continue;
        if (!dom.includes(v)) continue;
        dom = dom.split(v).join("█".repeat(Math.min(24, Math.max(4, v.length))));
        masked++;
      }
    } catch { /* inert selector */ }
  }
  return { dom, masked };
}

/** Tail of the console ring at or above a level (warn ⊃ error). */
function consoleTail(ctx, minLevel, limit) {
  const order = { log: 0, info: 0, debug: 0, warning: 1, warn: 1, error: 2, pageerror: 3 };
  const floor = order[minLevel] ?? 0;
  return (ctx.consoleRing || []).filter((r) => (order[r.level] ?? 0) >= floor).slice(-limit);
}

/** Execute one tool request; always resolves to { ok, result, error }. */
async function runAiTool(name, args = {}, opts = {}) {
  const ctx = aiTools.ctx;
  if (!ctx?.page) return { ok: false, error: "no live page for tools" };
  if (!aiToolAllowed(name, { mutations: opts.mutations, surface: "browser" })) {
    return { ok: false, error: `tool not allowed: ${name}` };
  }
  const { page } = ctx;
  const shotsDir = ctx.shotsDir || ".";
  try {
    if (name === "page.info") {
      const title = await page.title().catch(() => "");
      const vp = ctx.viewport || page.viewportSize() || null;
      return { ok: true, result: { url: page.url(), title, viewport: vp } };
    }
    if (name === "page.snapshot") {
      const max = toolNumber(args.maxChars, 40000, 1000, 60000);
      const raw = await page.evaluate(DOM_SNAPSHOT_FN);
      const { dom, masked } = await maskRedactedHtml(page, String(raw || ""), ctx.redactSelectors || []);
      return { ok: true, result: { url: page.url(), dom: dom.slice(0, max), truncated: dom.length > max, ...(masked ? { redacted: masked } : {}) } };
    }
    if (name === "page.assert") {
      const selector = toolString(args.selector, 500);
      if (!selector) return { ok: false, error: "selector required" };
      const state = ["visible", "hidden", "attached", "detached", "text"].includes(String(args.state)) ? String(args.state) : "visible";
      const timeout = toolNumber(args.timeoutMs, 3000, 100, 10000);
      const loc = page.locator(selector).first();
      try {
        if (state === "visible" || state === "hidden" || state === "attached" || state === "detached") {
          await loc.waitFor({ state, timeout });
          return { ok: true, result: { selector, state, passed: true } };
        }
        const expected = toolString(args.text, 2000);
        if (!expected) return { ok: false, error: "state=text needs a text argument" };
        await loc.waitFor({ state: "attached", timeout });
        const actual = String((await loc.textContent({ timeout })) || "");
        const passed = actual.includes(expected);
        return {
          ok: true,
          result: { selector, state, expected, actual: actual.slice(0, 500), passed, ...(passed ? {} : { reason: `text does not contain "${expected}" (got "${actual.slice(0, 120)}")` }) },
        };
      } catch (e) {
        return { ok: true, result: { selector, state, passed: false, reason: toolString(e?.message || e, 300) } };
      }
    }
    if (name === "page.screenshot") {
      mkdirSync(join(shotsDir, "ai-tools"), { recursive: true });
      const stem = toolString(args.name || `shot-${Date.now()}`, 48).replace(/[^A-Za-z0-9_-]+/g, "-");
      const file = `ai-tools/${stem}.png`;
      await page.screenshot({ path: join(shotsDir, file) });
      return { ok: true, result: { file } };
    }
    if (name === "cdp.snapshot") {
      const cdp = await ctx.cdp();
      const metrics = await cdp.send("Page.getLayoutMetrics", {}).catch(() => null);
      const html = await page.evaluate(DOM_SNAPSHOT_FN);
      const text = String(html || "");
      const max = toolNumber(args.maxChars, 20000, 1000, 40000);
      return {
        ok: true,
        result: {
          url: page.url(),
          layout: metrics?.cssLayoutViewport || metrics?.layoutViewport || null,
          dom: text.slice(0, max),
          truncated: text.length > max,
          console: consoleTail(ctx, "warn", 10),
          network: (ctx.netRing || []).slice(-10),
        },
      };
    }
    if (name === "page.console") {
      const level = String(args.level || "all");
      const limit = toolNumber(args.limit, 30, 1, 100);
      const rows = (ctx.consoleRing || []).filter((r) => level === "all" || r.level === level);
      return { ok: true, result: { entries: rows.slice(-limit), total: ctx.consoleRing?.length || 0 } };
    }
    if (name === "page.network") {
      const limit = toolNumber(args.limit, 20, 1, 100);
      const includeOk = args.includeOk === true;
      const rows = (ctx.netRing || []).filter((r) => includeOk || r.status === undefined || r.status >= 400 || r.error);
      return { ok: true, result: { entries: rows.slice(-limit), total: ctx.netRing?.length || 0 } };
    }
    if (name === "cdp.send") {
      const method = String(args.method || "");
      const err = cdpMethodError(method, { allowAny: opts.allowAnyCdp === true });
      if (err) return { ok: false, error: err };
      const cdp = await ctx.cdp();
      const raw = await cdp.send(method, args.params && typeof args.params === "object" ? args.params : {});
      const t = truncateResult(raw ?? null, 20000);
      return { ok: true, result: { method, result: t.value, truncated: t.truncated } };
    }
    if (name === "page.click" || name === "page.dblclick" || name === "page.hover") {
      const selector = toolString(args.selector, 500);
      if (!selector) return { ok: false, error: "selector required" };
      const loc = page.locator(selector).first();
      const timeout = toolNumber(args.timeoutMs, 5000, 100, 10000);
      if (name === "page.hover") await loc.hover({ timeout });
      else if (name === "page.dblclick") await loc.dblclick({ timeout });
      else {
        await loc.click({
          timeout,
          button: ["left", "right", "middle"].includes(String(args.button)) ? args.button : "left",
          clickCount: toolNumber(args.clickCount, 1, 1, 3),
        });
      }
      return { ok: true, result: { selector, url: page.url() } };
    }
    if (name === "page.type") {
      const selector = toolString(args.selector, 500);
      if (!selector) return { ok: false, error: "selector required" };
      const text = toolString(args.text, 2000);
      const loc = page.locator(selector).first();
      const timeout = toolNumber(args.timeoutMs, 5000, 100, 10000);
      await loc.fill(text, { timeout });
      return { ok: true, result: { selector, length: text.length } };
    }
    if (name === "page.press") {
      const key = toolString(args.key, 60);
      if (!key) return { ok: false, error: "key required" };
      const selector = toolString(args.selector, 500);
      if (selector) await page.locator(selector).first().press(key, { timeout: toolNumber(args.timeoutMs, 5000, 100, 10000) });
      else await page.keyboard.press(key);
      return { ok: true, result: { key } };
    }
    if (name === "page.scroll") {
      const dy = toolNumber(args.dy, 300, -20000, 20000);
      const dx = toolNumber(args.dx, 0, -20000, 20000);
      const selector = toolString(args.selector, 500);
      if (selector) await page.locator(selector).first().evaluate((el, d) => el.scrollBy(d.dx, d.dy), { dx, dy });
      else await page.mouse.wheel(dx, dy);
      return { ok: true, result: { dy, dx } };
    }
    if (name === "page.waitFor") {
      const selector = toolString(args.selector, 500);
      if (!selector) return { ok: false, error: "selector required" };
      const state = ["visible", "hidden", "attached", "detached"].includes(String(args.state)) ? args.state : "visible";
      await page.locator(selector).first().waitFor({ state, timeout: toolNumber(args.timeoutMs, 5000, 100, 10000) });
      return { ok: true, result: { selector, state } };
    }
    return { ok: false, error: `unknown tool: ${name}` };
  } catch (e) {
    return { ok: false, error: toolString(e?.message || e, 400) };
  }
}

function startStdinReader() {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || !msg.kind) return;
    if (msg.kind === "control") {
      const action = String(msg.action || "");
      if (action === "pause") control.paused = true;
      else if (action === "resume") control.paused = false;
      else if (action === "skip") control.skip = true;
      else if (action === "jump") {
        const step = Number(msg.step);
        if (Number.isInteger(step) && step >= 0) { control.jumpTo = step; control.skip = true; }
      }
      emit({ t: "control-state", paused: control.paused, action });
      controlWake();
      return;
    }
    if (msg.kind === "tool") {
      const id = String(msg.id || "");
      const name = String(msg.name || "");
      // live presentation: while paused, refuse to drive the page (the presenter owns it)
      if (control.paused && aiToolAllowed(name, { mutations: msg.mutations !== false, surface: "browser" })
        && !/^(page\.(info|snapshot|screenshot)|cdp\.(snapshot|send))$/.test(name)) {
        emit({ t: "tool-result", id, name, ok: false, result: null, error: "runner paused (live control); resume before mutating the page" });
        return;
      }
      const opts = {
        mutations: msg.mutations !== false,
        allowAnyCdp: msg.allowAnyCdp === true,
      };
      void runAiTool(name, msg.args && typeof msg.args === "object" ? msg.args : {}, opts)
        .then((r) => emit({ t: "tool-result", id, name, ok: r.ok, result: r.result ?? null, error: r.error ?? null }))
        .catch((e) => emit({ t: "tool-result", id, name, ok: false, result: null, error: String(e?.message || e) }));
      return;
    }
    const key = `${msg.kind}:${msg.id ?? msg.i}`;
    const resolve = pendingAnswers.get(key);
    if (resolve) { pendingAnswers.delete(key); resolve(msg); }
  });
  rl.on("close", () => { /* server gone; timers will fire */ });
}

/** Send a request event and wait for the matching stdin answer (or timeout). */
function askServer(req, timeoutMs) {
  return new Promise((resolve) => {
    const key = `${req.t.replace("-request", "")}:${req.id ?? req.i}`;
    const timer = setTimeout(() => { pendingAnswers.delete(key); resolve({ kind: req.t.replace("-request", ""), id: req.id ?? req.i, timeout: true }); }, timeoutMs);
    pendingAnswers.set(key, (m) => { clearTimeout(timer); resolve(m); });
    emit(req);
  });
}

// ── CDP jpeg-stitch capture (paint-time frames + per-frame durations) ────────

/**
 * Start CDP Page.startScreencast. Frames land in `dir` as frame-NNNNNNN.jpg;
 * ack is fire-and-forget so I/O never stalls Chrome's next paint. Frames are
 * emitted on paint only — static stretches produce none, and the concat
 * durations hold the last frame, which is exactly what VFR stitching needs.
 */
async function startScreencast(page, opts) {
  const { dir, size, quality, fps } = opts;
  mkdirSync(dir, { recursive: true });
  let currentPage = page;
  let cdp = await page.context().newCDPSession(page);
  const frames = [];
  let writing = 0;
  let running = false;
  let pausedSec = 0;
  let pauseWallStart = 0;
  const startArgs = {
    format: "jpeg",
    quality: quality,
    maxWidth: size.width,
    maxHeight: size.height,
    everyNthFrame: 1,
  };
  const handler = ({ data, metadata, sessionId }) => {
    // ack first — Chrome holds the next paint until the frame is acknowledged
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => { /* stop race */ });
    let buf;
    try { buf = Buffer.from(data, "base64"); } catch { return; }
    const file = `frame-${String(frames.length).padStart(7, "0")}.jpg`;
    try { writeFileSync(join(dir, file), buf); } catch { return; }
    const ts = typeof metadata?.timestamp === "number" ? metadata.timestamp : Date.now() / 1000;
    frames.push({
      file,
      // pauses (human confirm waits) are removed from video time
      tsSec: ts - pausedSec,
      arrivalMs: Date.now(),
      bytes: buf.length,
    });
    writing++;
  };
  cdp.on("Page.screencastFrame", handler);
  try {
    await cdp.send("Page.startScreencast", startArgs);
    running = true;
  } catch (e) {
    cdp.off("Page.screencastFrame", handler);
    try { await cdp.detach(); } catch { /* best-effort */ }
    throw new Error(`CDP startScreencast failed: ${String(e?.message || e)} (set capture.mode:"video" to use recordVideo)`);
  }
  return {
    frameCount: () => frames.length,
    /** Move capture to another page without breaking the frame sequence or the final manifest. */
    async switchPage(nextPage) {
      if (!nextPage || nextPage === currentPage) return;
      const wasRunning = running;
      if (running) {
        try { await cdp.send("Page.stopScreencast"); } catch { /* page may be closed */ }
        running = false;
      }
      cdp.off("Page.screencastFrame", handler);
      try { await cdp.detach(); } catch { /* best-effort */ }
      currentPage = nextPage;
      cdp = await nextPage.context().newCDPSession(nextPage);
      cdp.on("Page.screencastFrame", handler);
      if (wasRunning) {
        await cdp.send("Page.startScreencast", startArgs);
        running = true;
      }
    },
    /** Stop capture while a human confirm is pending (record mode): the wall wait is cut. */
    async pause() {
      if (!running) return;
      running = false;
      try { await cdp.send("Page.stopScreencast"); } catch { /* page may be closed */ }
      pauseWallStart = Date.now();
    },
    async resume() {
      if (running) return;
      try {
        await cdp.send("Page.startScreencast", startArgs);
        running = true;
      } catch { /* page may be closed; next stop() still finalizes */ return; }
      pausedSec += Math.max(0, (Date.now() - pauseWallStart) / 1000);
    },
    async stop(wallOriginMs) {
      cdp.off("Page.screencastFrame", handler);
      if (running) {
        try { await cdp.send("Page.stopScreencast"); } catch { /* page may be closed */ }
        running = false;
      }
      try { await cdp.detach(); } catch { /* best-effort */ }
      const first = frames[0] ?? null;
      const last = frames[frames.length - 1] ?? null;
      const manifest = {
        fps,
        quality,
        size,
        frames,
        wallOriginMs,
        firstTsSec: first?.tsSec ?? null,
        lastTsSec: last?.tsSec ?? null,
        firstArrivalMs: first?.arrivalMs ?? null,
        leadMs: first ? Math.max(0, Math.round(first.arrivalMs - wallOriginMs)) : 0,
        paintSpanMs: first && last ? Math.round((last.tsSec - first.tsSec) * 1000) : 0,
      };
      writeFileSync(join(dir, "frames.json"), JSON.stringify(manifest, null, 2), "utf8");
      return manifest;
    },
  };
}

// ── in-page visual aids (real functions — string bodies are NOT called by evaluate) ──
// page.evaluate("<fn string>") evaluates the string as an *expression* and returns an
// uncalled function object, so every helper below must be a real function reference.

const TICK_FN = () => {
  if (window.__demoTick) return true;
  const d = document.createElement("div");
  d.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;pointer-events:none;z-index:2147483647;background:rgba(0,0,0,0.004)";
  document.documentElement.appendChild(d);
  let f = false;
  window.__demoTick = setInterval(() => { f = !f; d.style.background = f ? "rgba(0,0,0,0.004)" : "rgba(0,0,0,0.003)"; }, 200);
  return true;
};

const STOP_TICK_FN = () => {
  if (window.__demoTick) { clearInterval(window.__demoTick); window.__demoTick = null; }
  return true;
};

// highlight is fire-and-forget: blocking here would consume the step's narration
// window, so overlays/fx/pacing would all start after the voice already ended.
const HIGHLIGHT_FN = ({ x, y, w, h, color, ms }) => {
  document.querySelectorAll('[data-demo-highlight="1"]').forEach((n) => n.remove());
  const d = document.createElement("div");
  d.setAttribute("data-demo-highlight", "1");
  d.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;border:3px solid " + color + ";border-radius:6px;box-shadow:0 0 0 2000px rgba(0,0,0,0.06);transition:all .25s ease";
  d.style.left = (x - 6) + "px"; d.style.top = (y - 6) + "px";
  d.style.width = (w + 12) + "px"; d.style.height = (h + 12) + "px";
  document.documentElement.appendChild(d);
  setTimeout(() => d.remove(), ms);
  return true;
};

const DOM_SNAPSHOT_FN = () => (document.body ? document.body.outerHTML.slice(0, 80000) : "");

// cursor highlight: ring follows the mouse (Playwright dispatches real mouse events
// on click/hover), click ripple marks interactions. `mode: "click"` shows only brief
// locator circles. Generation guard prevents stacking after SPA navigations.
/** Fullscreen live media viewer: media assets are rendered in the visible browser
 *  instead of only being spliced by the compose prepass. */
const SHOW_LIVE_MEDIA_FN = ({ src, kind, fit, background, subtitle, audioVolume, trimStartMs }) => {
  document.querySelectorAll("[data-vs-live-media]").forEach((n) => n.remove());
  const wrap = document.createElement("div");
  wrap.setAttribute("data-vs-live-media", "1");
  wrap.style.cssText = `position:fixed;inset:0;z-index:900000;display:flex;align-items:center;justify-content:center;
    background:${background || "#000"};overflow:hidden;pointer-events:none`;
  const objectFit = fit === "cover" ? "cover" : "contain";
  const volume = audioVolume === undefined ? 1 : Math.max(0, Math.min(1, Number(audioVolume) || 0));
  const trim = Math.max(0, Number(trimStartMs) || 0) / 1000;
  if (kind === "image") {
    const img = document.createElement("img");
    img.src = src; img.alt = "";
    img.style.cssText = `width:100%;height:100%;object-fit:${objectFit};display:block`;
    wrap.appendChild(img);
  } else if (kind === "video") {
    const v = document.createElement("video");
    v.src = src; v.autoplay = true; v.loop = false; v.playsInline = true; v.controls = false;
    v.style.cssText = `width:100%;height:100%;object-fit:${objectFit};display:block;background:#000`;
    v.volume = volume;
    v.addEventListener("loadedmetadata", () => { if (trim > 0) { try { v.currentTime = trim; } catch { /* ignore */ } } });
    void v.play().catch(() => { /* autoplay policy: visual is still shown */ });
    wrap.appendChild(v);
  } else {
    const audio = document.createElement("audio");
    audio.src = src; audio.autoplay = true; audio.volume = volume;
    void audio.play().catch(() => { /* autoplay policy */ });
    const visual = document.createElement("div");
    visual.style.cssText = "color:#94a3b8;font:600 20px/1.4 system-ui,-apple-system,'Noto Sans CJK SC',sans-serif;text-align:center;display:flex;flex-direction:column;align-items:center;gap:12px";
    visual.innerHTML = '<div style="font-size:64px">🎵</div><div>Audio segment</div>';
    wrap.appendChild(visual);
    wrap.appendChild(audio);
  }
  // Multi-segment cues: when segments are present, cycle them on the media clock
  // (relative to the clip start) instead of showing one static line.
  const segs = Array.isArray(subtitle?.segments) ? subtitle.segments.filter((x) => x && x.text) : [];
  const top = String(subtitle?.position || "") === "top";
  const makeCap = () => {
    const cap = document.createElement("div");
    cap.setAttribute("data-vs-media-caption", "1");
    const vAnchor = top ? "top:6%" : "bottom:18%";
    cap.style.cssText = `position:fixed;z-index:900001;left:5%;right:5%;${vAnchor};text-align:center;color:#fff;background:rgba(0,0,0,.72);border-radius:12px;padding:10px 16px;font:500 22px/1.45 system-ui,-apple-system,'Noto Sans CJK SC',sans-serif;white-space:pre-wrap;box-sizing:border-box`;
    return cap;
  };
  const sub = String(subtitle?.text || "").trim();
  if (segs.length) {
    const cap = makeCap();
    wrap.appendChild(cap);
    const t0 = performance.now();
    const tick = () => {
      const t = performance.now() - t0;
      const cur = segs.find((x) => t >= Number(x.startMs || 0) && t < Number(x.endMs || 0));
      cap.textContent = cur ? String(cur.text) : "";
      cap.style.visibility = cur ? "visible" : "hidden";
    };
    tick();
    const timer = setInterval(tick, 100);
    wrap.addEventListener("data-vs-media-done", () => clearInterval(timer));
    setTimeout(() => clearInterval(timer), 1000 * 60 * 30);
  } else if (sub) {
    const cap = makeCap();
    cap.textContent = sub;
    wrap.appendChild(cap);
  }
  (document.body || document.documentElement).appendChild(wrap);
  return true;
};

const CLEAR_LIVE_MEDIA_FN = () => {
  document.querySelectorAll("[data-vs-live-media]").forEach((n) => n.remove());
  return true;
};

/** Normalize an element-relative mask region (0..1); null means the whole element. */
function redactRegion(r) {
  const reg = r && typeof r.region === "object" && r.region ? r.region : null;
  if (!reg) return null;
  const num = (v, def) => Math.max(0, Math.min(1, Number(v ?? def) || 0));
  const x = num(reg.x, 0), y = num(reg.y, 0);
  const width = Math.max(0.001, Math.min(1 - x, Number(reg.width ?? 1) || 1));
  const height = Math.max(0.001, Math.min(1 - y, Number(reg.height ?? 1) || 1));
  const padding = Math.max(0, Math.min(200, Number(reg.padding) || 0));
  return { x, y, width, height, padding };
}

/** Build CSS + canvas/overlay plans for scene.redact rules. */
function buildRedactPlan(rules) {
  const list = (Array.isArray(rules) ? rules : []).filter((r) => r && typeof r.selector === "string" && r.selector.trim());
  const css = [];
  const canvas = [];
  const overlay = [];
  for (const [i, r] of list.entries()) {
    const selector = r.selector.trim();
    if (/[{}]/.test(selector)) continue;
    const mode = String(r.mode || "mosaic");
    const region = redactRegion(r);
    const blur = Math.max(0, Math.min(60, Number(r.blur) || 16));
    const color = r.color || "#111111";
    if (!region) {
      // Whole element: CSS filter is applied directly; mosaic additionally gets a canvas.
      if (mode === "blur") css.push(`${selector}{filter:blur(${blur}px) !important;}`);
      else if (mode === "cover") css.push(`${selector}{filter:blur(${Math.max(12, blur)}px) grayscale(1) brightness(.12) !important;}`);
      else {
        css.push(`${selector}{filter:blur(${Math.max(8, Math.round(blur / 2))}px) saturate(.45) contrast(1.15) !important;}`);
        canvas.push({ selector, region: null, blocks: Math.max(4, Math.min(64, Number(r.blocks) || 12)), color, id: `m${i}` });
      }
    } else {
      // Partial region: never blur the whole element. A fixed overlay masks the region;
      // mosaic img/video additionally gets a pixelated canvas above the overlay.
      // Full-element blur covers the first paint before the fixed region mask attaches.
      // Once the overlay/canvas is ready, clear the fallback so only the region is masked.
      css.push(`:is(${selector}){filter:blur(${Math.max(8, Math.round(blur / 2))}px) !important;}`);
      css.push(`:is(${selector})[data-vs-redact-ready]{filter:none !important;}`);
      overlay.push({ selector, region, mode, blur, color, id: `o${i}` });
      if (mode === "mosaic") canvas.push({ selector, region, blocks: Math.max(4, Math.min(64, Number(r.blocks) || 12)), color, id: `m${i}` });
    }
  }
  return { css: css.join("\n"), canvas, overlay };
}

/** Eager dynamic results are already executed in this demo; never doStep them again. */
function isStepAlreadyExecuted(step) {
  return step?.executedDuringDemo === true || step?.replay === "skip";
}

/** Scene-level rules with no step filter are global. */
function globalRedactRules(scene) {
  return (Array.isArray(scene?.redact) ? scene.redact : []).filter((r) => r && !Array.isArray(r.steps));
}

/**
 * Active rules for a step:
 *   - global scene rules (no `steps`)
 *   - scene rules whose `steps` contains this step's name or id
 *   - step.redact (only while this step runs)
 */
function redactRulesForStep(scene, step) {
  const all = Array.isArray(scene?.redact) ? scene.redact : [];
  const names = new Set([step?.name, step?.id].filter((v) => typeof v === "string" && v.trim()).map((v) => String(v)));
  const scoped = names.size ? all.filter((r) => Array.isArray(r.steps) && r.steps.some((n) => names.has(String(n)))) : [];
  const own = Array.isArray(step?.redact) ? step.redact : [];
  return [...globalRedactRules(scene), ...scoped, ...own];
}

/** Runs at document start on every navigation. */
const REDACT_INIT = (initialPlan) => {
  let cleanup = null;
  // Latest requested plan. A step switch can reach a frame before its DOM exists;
  // the DOMContentLoaded hook then installs this instead of the initial plan.
  let desiredPlan = initialPlan;

  const apply = (nextPlan) => {
    const plan = nextPlan && typeof nextPlan === "object" ? nextPlan : { css: "", canvas: [], overlay: [] };
    desiredPlan = plan;
    try { cleanup?.(); } catch { /* ignore */ }
    cleanup = null;
    const root = document.documentElement;
    if (!root) return;

    // Remove any stale masks/style before installing the new active plan.
    document.querySelectorAll("[data-vs-redact]").forEach((el) => { try { el.remove(); } catch { /* ignore */ } });
    document.querySelectorAll("[data-vs-redact-ready]").forEach((el) => { try { el.removeAttribute("data-vs-redact-ready"); } catch { /* ignore */ } });
    document.getElementById("__vs-redact-style")?.remove();

    const style = document.createElement("style");
    style.id = "__vs-redact-style";
    style.textContent = plan.css || "";
    (document.head || root).appendChild(style);

    if ((!plan.canvas || !plan.canvas.length) && (!plan.overlay || !plan.overlay.length)) {
      cleanup = () => { try { style.remove(); } catch { /* ignore */ } };
      return;
    }

    const attachedCanvas = new WeakSet();
    const attachedOverlay = new WeakSet();
    const masks = [];
    let ticking = false;
    let raf = 0;
    const ac = new AbortController();
    const areaOf = (el, region) => {
      const r = el.getBoundingClientRect();
      if (!region) return { left: r.left, top: r.top, width: r.width, height: r.height };
      const pad = region.padding || 0;
      return {
        left: r.left + r.width * region.x - pad,
        top: r.top + r.height * region.y - pad,
        width: r.width * region.width + pad * 2,
        height: r.height * region.height + pad * 2,
      };
    };
    const scan = () => {
      for (const rule of plan.overlay || []) {
        let els = [];
        try { els = [...document.querySelectorAll(rule.selector)]; } catch { continue; }
        for (const el of els) {
          if (attachedOverlay.has(el)) continue;
          attachedOverlay.add(el);
          el.setAttribute("data-vs-redact-ready", "1");
          const box = document.createElement("div");
          box.setAttribute("data-vs-redact", rule.id);
          Object.assign(box.style, {
            position: "fixed", pointerEvents: "none", zIndex: "2147483645",
            background: rule.mode === "cover" ? rule.color : "rgba(17,17,17,.28)",
            backdropFilter: rule.mode === "cover" ? "none" : `blur(${Math.max(8, Math.round(rule.blur / 2))}px)`,
            WebkitBackdropFilter: rule.mode === "cover" ? "none" : `blur(${Math.max(8, Math.round(rule.blur / 2))}px)`,
            display: "none",
          });
          root.appendChild(box);
          masks.push({ kind: "overlay", el, c: box, rule, lastW: 0, lastH: 0 });
        }
      }
      for (const rule of plan.canvas || []) {
        let els = [];
        try { els = [...document.querySelectorAll(rule.selector)]; } catch { continue; }
        for (const el of els) {
          const targets = [];
          if (el instanceof HTMLImageElement || el instanceof HTMLVideoElement) targets.push(el);
          else if (!rule.region) {
            try { targets.push(...el.querySelectorAll("img, video")); } catch { /* ignore */ }
          }
          for (const target of targets) {
            if (attachedCanvas.has(target)) continue;
            attachedCanvas.add(target);
            target.setAttribute("data-vs-redact-ready", "1");
            const c = document.createElement("canvas");
            c.setAttribute("data-vs-redact", rule.id);
            Object.assign(c.style, {
              position: "fixed", pointerEvents: "none", zIndex: "2147483646",
              imageRendering: "pixelated", background: rule.color, display: "none",
            });
            root.appendChild(c);
            const ctx = c.getContext("2d");
            masks.push({ kind: "canvas", el: target, c, ctx, rule, lastW: 0, lastH: 0 });
          }
        }
      }
    };
    const sync = () => {
      for (const m of masks) {
        const rect = areaOf(m.el, m.rule.region);
        const cs = getComputedStyle(m.el);
        const visible = rect.width > 1 && rect.height > 1 && cs.visibility !== "hidden" && cs.display !== "none" && !m.el.closest("[hidden]");
        if (!visible) { m.c.style.display = "none"; continue; }
        m.c.style.display = "block";
        m.c.style.left = `${rect.left}px`;
        m.c.style.top = `${rect.top}px`;
        m.c.style.width = `${rect.width}px`;
        m.c.style.height = `${rect.height}px`;
        if (m.kind !== "canvas") continue;
        const w = Math.max(2, Math.min(512, Math.round(rect.width / m.rule.blocks)));
        const h = Math.max(2, Math.min(512, Math.round(rect.height / m.rule.blocks)));
        if (m.lastW !== w || m.lastH !== h) { m.c.width = w; m.c.height = h; m.lastW = w; m.lastH = h; }
        m.ctx.imageSmoothingEnabled = false;
        m.ctx.fillStyle = m.rule.color;
        m.ctx.fillRect(0, 0, w, h);
        try {
          const intrinsicW = m.el instanceof HTMLVideoElement ? m.el.videoWidth : m.el.naturalWidth;
          const intrinsicH = m.el instanceof HTMLVideoElement ? m.el.videoHeight : m.el.naturalHeight;
          if (m.el instanceof HTMLVideoElement && m.el.readyState < 2) continue;
          if (!intrinsicW || !intrinsicH) continue;
          const reg = m.rule.region || { x: 0, y: 0, width: 1, height: 1 };
          m.ctx.drawImage(m.el,
            intrinsicW * reg.x, intrinsicH * reg.y, intrinsicW * reg.width, intrinsicH * reg.height,
            0, 0, w, h);
        } catch { /* tainted/cross-origin: opaque color fallback already painted */ }
      }
    };
    const tick = () => { sync(); raf = requestAnimationFrame(tick); };
    const ensureTick = () => {
      if (ticking || !masks.length) return;
      ticking = true;
      raf = requestAnimationFrame(tick);
    };
    const scanAndStart = () => { scan(); ensureTick(); };
    const observer = new MutationObserver(scanAndStart);
    observer.observe(root, { childList: true, subtree: true });
    addEventListener("resize", sync, { passive: true, signal: ac.signal });
    addEventListener("scroll", sync, { capture: true, passive: true, signal: ac.signal });
    scanAndStart();
    cleanup = () => {
      try { observer.disconnect(); } catch { /* ignore */ }
      try { ac.abort(); } catch { /* ignore */ }
      if (raf) { try { cancelAnimationFrame(raf); } catch { /* ignore */ } }
      document.querySelectorAll("[data-vs-redact]").forEach((el) => { try { el.remove(); } catch { /* ignore */ } });
      document.querySelectorAll("[data-vs-redact-ready]").forEach((el) => { try { el.removeAttribute("data-vs-redact-ready"); } catch { /* ignore */ } });
      try { style.remove(); } catch { /* ignore */ }
    };
  };

  // The runner can switch step-scoped rules at runtime through this hook.
  window.__vsRedactApply = apply;
  window.__vsRedactCleanup = () => { try { cleanup?.(); } catch { /* ignore */ } cleanup = null; };
  if (document.documentElement) apply(initialPlan);
  else document.addEventListener("DOMContentLoaded", () => apply(desiredPlan), { once: true });
};

const CURSOR_FN = ({ color, radius, pulse, clickRipple, opacity, mode, skipIfPresent }) => {
  const w = window;
  // same-document (SPA) navigations fire framenavigated too — never rebuild a live ring
  if (skipIfPresent && (document.getElementById("demo-cursor-ring") || w.__demoCursorPending)) return true;
  const gen = (w.__demoCursorGen = (w.__demoCursorGen || 0) + 1);
  const install = () => {
    if (w.__demoCursorGen !== gen) return;
    const prev = document.getElementById("demo-cursor-ring");
    if (prev) { try { prev.__cleanup?.(); } catch { /* ignore */ } prev.remove(); }
    document.querySelectorAll("[data-demo-cursor]").forEach((el) => el.remove());
    if (!document.getElementById("demo-cursor-style")) {
      const st = document.createElement("style");
      st.id = "demo-cursor-style";
      st.textContent = `
        @keyframes demo-cursor-pulse {
          0%,100% { box-shadow: 0 0 0 2px ${color}${Math.round(opacity * 255).toString(16).padStart(2, "0")}, 0 0 ${radius * 0.6}px ${color}33; }
          50% { box-shadow: 0 0 0 3px ${color}${Math.round(opacity * 255 * 0.8).toString(16).padStart(2, "0")}, 0 0 ${radius}px ${color}55; }
        }
        @keyframes demo-cursor-ripple {
          0% { transform: translate(-50%,-50%) scale(1); opacity: ${opacity}; }
          100% { transform: translate(-50%,-50%) scale(3); opacity: 0; }
        }
        @keyframes demo-cursor-locate {
          0% { transform: translate(-50%,-50%) scale(2.4); opacity: 0; }
          15%,70% { opacity: ${opacity}; }
          100% { transform: translate(-50%,-50%) scale(.2); opacity: 0; }
        }`;
      (document.head ?? document.documentElement).appendChild(st);
    }
    const dot = document.createElement("div");
    dot.id = "demo-cursor-ring";
    dot.setAttribute("data-demo-cursor", "ring");
    dot.style.cssText = `position:fixed;z-index:${mode === "click" ? 2147483646 : 99998};pointer-events:none;
      width:${radius * 2}px;height:${radius * 2}px;border-radius:50%;border:2px solid #fff;
      opacity:${opacity};visibility:${mode === "click" ? "hidden" : "visible"};
      transform:translate(-50%,-50%);left:-100px;top:-100px;
      transition:left .05s ease-out, top .05s ease-out;
      ${pulse ? "animation: demo-cursor-pulse 1.5s ease-in-out infinite;" : `box-shadow: 0 0 0 3px ${color}${Math.round(opacity * 255).toString(16).padStart(2, "0")}, 0 0 ${radius * 0.6}px ${color}33;`}`;
    (document.body ?? document.documentElement).appendChild(dot);
    let last = null;
    let locateTimer = null;
    const locate = (x, y) => {
      clearTimeout(locateTimer);
      document.querySelectorAll('[data-demo-cursor="ripple"]').forEach((el) => el.remove());
      const c = document.createElement("div");
      c.setAttribute("data-demo-cursor", "ripple");
      c.style.cssText = `position:fixed;z-index:2147483645;pointer-events:none;
        width:${radius * 2}px;height:${radius * 2}px;border-radius:50%;border:2px solid #fff;
        box-shadow:0 0 0 2px ${color},inset 0 0 0 1px ${color};left:${x}px;top:${y}px;
        animation: demo-cursor-locate .7s ease-out both;`;
      document.body.appendChild(c);
      locateTimer = setTimeout(() => c.remove(), 700);
    };
    const onMove = (e) => {
      dot.style.left = e.clientX + "px";
      dot.style.top = e.clientY + "px";
      if (mode === "click" && !last) locate(e.clientX, e.clientY);
      last = { x: e.clientX, y: e.clientY };
    };
    document.addEventListener("mousemove", onMove, true);
    let onClick = null;
    if (clickRipple || mode === "click") {
      onClick = (e) => {
        if (mode === "click") { locate(e.clientX, e.clientY); return; }
        const r = document.createElement("div");
        r.setAttribute("data-demo-cursor", "ripple");
        r.style.cssText = `position:fixed;z-index:99997;pointer-events:none;width:${radius * 2}px;height:${radius * 2}px;
          border-radius:50%;border:2px solid ${color};left:${e.clientX}px;top:${e.clientY}px;
          transform:translate(-50%,-50%);animation:demo-cursor-ripple .4s ease-out forwards;`;
        document.body.appendChild(r);
        setTimeout(() => r.remove(), 400);
      };
      document.addEventListener("click", onClick, true);
    }
    dot.__cleanup = () => {
      document.removeEventListener("mousemove", onMove, true);
      if (onClick) document.removeEventListener("click", onClick, true);
      clearTimeout(locateTimer);
    };
  };
  if (document.body) install();
  else {
    w.__demoCursorPending = true;
    document.addEventListener("DOMContentLoaded", install, { once: true });
  }
  return true;
};

const CLEAR_CURSOR_FN = () => {
  const w = window;
  w.__demoCursorGen = (w.__demoCursorGen || 0) + 1;
  const dot = document.getElementById("demo-cursor-ring");
  try { dot?.__cleanup?.(); } catch { /* ignore */ }
  dot?.remove();
  document.querySelectorAll("[data-demo-cursor]").forEach((el) => el.remove());
  document.getElementById("demo-cursor-style")?.remove();
  return true;
};

// overlay zones (six placements, same names as Argo)
const OVERLAY_ZONE_POS = {
  "bottom-center": { position: "fixed", bottom: "60px", left: "50%", transform: "translateX(-50%)" },
  "top-left": { position: "fixed", top: "40px", left: "40px" },
  "top-right": { position: "fixed", top: "40px", right: "40px" },
  "bottom-left": { position: "fixed", bottom: "60px", left: "40px" },
  "bottom-right": { position: "fixed", bottom: "60px", right: "40px" },
  "center": { position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)" },
};

const OVERLAY_FN = ({ zone, pos, html, styles, motion, ms, key }) => {
  if (!document.getElementById("demo-overlay-style")) {
    const st = document.createElement("style");
    st.id = "demo-overlay-style";
    st.textContent = [
      "@keyframes demo-block-pop{0%{transform:scale(.82);opacity:0}100%{transform:scale(1);opacity:1}}",
      "@keyframes demo-block-stagger{0%{transform:translateY(10px);opacity:0}100%{transform:translateY(0);opacity:1}}",
      "@keyframes demo-block-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.06)}}",
      "@keyframes demo-block-ring{0%,100%{box-shadow:3px 0 0 #fe2c55,-3px 0 0 #25f4ee}50%{box-shadow:5px 0 0 #fe2c55,-5px 0 0 #25f4ee}}",
      "@keyframes demo-block-3d{0%{transform:perspective(900px) rotateX(18deg) scale(.95);opacity:.35}100%{transform:perspective(900px) rotateX(0) scale(1);opacity:1}}",
    ].join("");
    (document.head ?? document.documentElement).appendChild(st);
  }
  const id = "demo-overlay-" + zone;
  const zid = zone;
  const timers = (window.__demoOverlayTimers = window.__demoOverlayTimers || {});
  clearTimeout(timers[zid]);
  document.getElementById(id)?.remove();
  const el = document.createElement("div");
  el.id = id;
  el.setAttribute("data-demo-overlay", zone);
  el.dataset.demoOverlayKey = key || "";
  el.innerHTML = html;
  Object.assign(el.style, {
    ...pos,
    zIndex: "999999",
    pointerEvents: "none",
    fontFamily: 'system-ui, -apple-system, "Noto Sans CJK SC", "Noto Sans SC", sans-serif',
    ...styles,
  });
  if (motion === "fade-in" || motion === "slide-in") {
    el.style.opacity = "0";
    el.style.transition = "opacity .35s ease, transform .35s ease";
    el.style.transform = (el.style.transform || "") + (motion === "slide-in" ? " translateY(14px)" : "");
    requestAnimationFrame(() => {
      el.style.opacity = "1";
      el.style.transform = (el.style.transform || "").replace(" translateY(14px)", "");
    });
  }
  (document.body ?? document.documentElement).appendChild(el);
  const hide = () => {
    el.style.opacity = "0";
    setTimeout(() => el.remove(), 250);
  };
  timers[zid] = setTimeout(hide, Math.max(100, ms));
  return true;
};

const CLEAR_OVERLAYS_FN = () => {
  document.querySelectorAll("[data-demo-overlay]").forEach((el) => el.remove());
  return true;
};

// DOM effects: spotlight / focus-ring / dim-around / confetti
const FX_FN = ({ type, box, color, dim, padding, emoji, spread, ms }) => {
  document.querySelectorAll("[data-demo-fx]").forEach((el) => el.remove());
  const cleanupTimers = (window.__demoFxTimers = window.__demoFxTimers || []);
  while (cleanupTimers.length) clearTimeout(cleanupTimers.pop());
  const pad = Math.max(0, padding || 0);
  const x = box ? box.x - pad : 0;
  const y = box ? box.y - pad : 0;
  const w = box ? box.width + pad * 2 : 0;
  const h = box ? box.height + pad * 2 : 0;
  if (type === "spotlight" || (type === "dim-around" && !box)) {
    if (!box) return false;
    const el = document.createElement("div");
    el.setAttribute("data-demo-fx", "spotlight");
    el.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:10px;
      pointer-events:none;z-index:2147483640;box-shadow:0 0 0 4000px rgba(0,0,0,${Math.min(0.95, dim ?? 0.55)});`;
    document.body.appendChild(el);
  } else if (type === "focus-ring") {
    if (!box) return false;
    const st = document.getElementById("demo-fx-style");
    if (!st) {
      const s = document.createElement("style");
      s.id = "demo-fx-style";
      s.textContent = `@keyframes demo-fx-pulse { 0%,100% { box-shadow: 0 0 0 3px ${color}, 0 0 18px ${color}88; } 50% { box-shadow: 0 0 0 5px ${color}, 0 0 34px ${color}cc; } }`;
      document.head.appendChild(s);
    }
    const el = document.createElement("div");
    el.setAttribute("data-demo-fx", "focus-ring");
    el.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:10px;
      pointer-events:none;z-index:2147483641;animation:demo-fx-pulse 1.2s ease-in-out infinite;`;
    document.body.appendChild(el);
  } else if (type === "dim-around") {
    const sel = box?.selector;
    const target = sel ? document.querySelector(sel) : null;
    if (!target || !target.parentElement) return false;
    const parent = target.parentElement;
    const changed = [];
    for (const sib of parent.children) {
      if (sib === target) continue;
      const prev = sib.style.opacity;
      sib.style.transition = "opacity .3s ease";
      sib.style.opacity = String(1 - (dim ?? 0.75));
      changed.push([sib, prev]);
    }
    cleanupTimers.push(setTimeout(() => { for (const [el, prev] of changed) { el.style.opacity = prev; el.style.transition = ""; } }, Math.max(100, ms)));
    return true;
  } else if (type === "confetti") {
    const pool = Array.isArray(emoji) && emoji.length ? emoji : [emoji || "🎉"];
    const n = spread === "rain" ? 60 : 42;
    const container = document.createElement("div");
    container.setAttribute("data-demo-fx", "confetti");
    container.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483642;overflow:hidden";
    const st = document.createElement("style");
    st.id = "demo-fx-anim";
    st.textContent = `@keyframes demo-confetti-burst { 0% { transform: translate(0,0) rotate(0); opacity: 1 } 100% { transform: translate(var(--dx), var(--dy)) rotate(var(--rot)); opacity: 0 } }
      @keyframes demo-confetti-rain { 0% { transform: translateY(-10vh) rotate(0); opacity: 1 } 100% { transform: translateY(110vh) rotate(var(--rot)); opacity: 0 } }`;
    if (!document.getElementById("demo-fx-anim")) (document.head ?? document.documentElement).appendChild(st);
    for (let i = 0; i < n; i++) {
      const s = document.createElement("span");
      s.textContent = pool[i % pool.length];
      const size = 14 + Math.random() * 22;
      const cx = spread === "rain" ? Math.random() * 100 : 40 + Math.random() * 20;
      s.style.cssText = `position:absolute;left:${spread === "rain" ? cx : 50}vw;top:${spread === "rain" ? 0 : 45}vh;
        font-size:${size}px;--dx:${(Math.random() * 2 - 1) * 40}vw;--dy:${spread === "rain" ? 60 : -20 + Math.random() * 60}vh;
        --rot:${Math.random() * 720 - 360}deg;animation:${spread === "rain" ? "demo-confetti-rain" : "demo-confetti-burst"} ${1.6 + Math.random() * 1.6}s ease-out forwards;
        animation-delay:${Math.random() * 0.3}s;`;
      container.appendChild(s);
    }
    document.body.appendChild(container);
  } else return false;
  cleanupTimers.push(setTimeout(() => document.querySelectorAll("[data-demo-fx]").forEach((el) => el.remove()), Math.max(100, ms || 1600)));
  return true;
};

const CLEAR_FX_FN = () => {
  document.querySelectorAll("[data-demo-fx]").forEach((el) => el.remove());
  return true;
};

// background theme at a zone (for overlay contrast): sample the page below the overlay,
// skipping fixed/sticky chrome; fall back to the OS color scheme.
const THEME_FN = (zone) => {
  const zones = {
    "bottom-center": [0.5, 0.82], "top-left": [0.06, 0.12], "top-right": [0.94, 0.12],
    "bottom-left": [0.06, 0.88], "bottom-right": [0.94, 0.88], "center": [0.5, 0.5],
  };
  const [fx, fy] = zones[zone] || zones["bottom-center"];
  const x = Math.round(window.innerWidth * fx);
  const y = Math.round(window.innerHeight * fy);
  for (const el of document.elementsFromPoint(x, y)) {
    const cs = getComputedStyle(el);
    if (cs.position === "fixed" || cs.position === "sticky") continue;
    const m = cs.backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!m) continue;
    const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
    if (a < 0.1) continue;
    const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
    return lum < 128 ? "dark" : "light";
  }
  const body = getComputedStyle(document.body).backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (body) {
    const lum = 0.299 * Number(body[1]) + 0.587 * Number(body[2]) + 0.114 * Number(body[3]);
    return lum < 128 ? "dark" : "light";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

// in-page instruction banner for kept waits / teaching mode (recorded on purpose)
const INSTRUCTION_FN = ({ prompt, detail }) => {
  document.querySelectorAll('[data-demo-instruction="1"]').forEach((n) => n.remove());
  if (!document.getElementById("demo-instruction-style")) {
    const st = document.createElement("style");
    st.id = "demo-instruction-style";
    st.textContent = "@keyframes demo-instruction-pulse{0%,100%{opacity:.55}50%{opacity:1}}";
    (document.head ?? document.documentElement).appendChild(st);
  }
  const box = document.createElement("div");
  box.setAttribute("data-demo-instruction", "1");
  box.style.cssText = "position:fixed;top:18px;left:50%;transform:translateX(-50%);z-index:2147483646;pointer-events:none;max-width:82vw;background:rgba(15,18,28,.94);color:#f5f7fa;border:1px solid rgba(99,102,241,.55);border-radius:14px;padding:12px 20px;box-shadow:0 12px 40px rgba(0,0,0,.45);font-family:system-ui,-apple-system,'Noto Sans CJK SC',sans-serif;text-align:center";
  const title = document.createElement("div");
  title.style.cssText = "font-size:16px;font-weight:600;line-height:1.45;white-space:pre-wrap";
  title.textContent = prompt;
  box.appendChild(title);
  if (detail) {
    const d = document.createElement("div");
    d.style.cssText = "font-size:12.5px;color:#b9c4dc;margin-top:4px;line-height:1.5;white-space:pre-wrap";
    d.textContent = detail;
    box.appendChild(d);
  }
  const hint = document.createElement("div");
  hint.style.cssText = "font-size:11px;color:#818cf8;margin-top:6px;animation:demo-instruction-pulse 1.6s ease-in-out infinite";
  hint.textContent = "⏸ 等待操作，完成后在 pi-web 浮窗点「继续」";
  box.appendChild(hint);
  (document.body ?? document.documentElement).appendChild(box);
  return true;
};

const CLEAR_INSTRUCTION_FN = () => {
  document.querySelectorAll('[data-demo-instruction="1"]').forEach((n) => n.remove());
  return true;
};

// ── project-local scripts (P0: trust checked on the server before spawn) ─────

function interpolateDeep(value, scope) {
  if (typeof value === "string") {
    const r = interpolate(value, scope);
    if (r.missing.length) throw new Error(`template vars missing in script args: ${r.missing.join(", ")}`);
    return r.text;
  }
  if (Array.isArray(value)) return value.map((v) => interpolateDeep(v, scope));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolateDeep(v, scope);
    return out;
  }
  return value;
}

function safeShotName(name, index) {
  const base = String(name || `script-${pad2(index)}`).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return base || `script-${pad2(index)}`;
}

async function runScriptStep(step, page, scope, opts) {
  const projectDir = opts.projectDir;
  const file = resolveRunnerScript(projectDir, step.module, opts.sharedRoot);
  const url = pathToFileURL(file).href + `?v=${Math.round(statSync(file).mtimeMs)}`;
  const mod = await import(url);
  const entry = step.entry ? String(step.entry) : "default";
  const fn = typeof mod[entry] === "function" ? mod[entry] : (entry === "default" && typeof mod.run === "function" ? mod.run : null);
  if (!fn) throw new Error(`script export not found: ${step.module}${entry === "default" ? " (default/run)" : `#${entry}`}`);

  const args = interpolateDeep(step.args || {}, scope);
  const timeoutMs = Math.max(1000, Math.min(600000, Number(step.timeoutMs) || 120000));
  const ac = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { ac.abort(); reject(new Error(`script timeout after ${timeoutMs}ms: ${step.module}`)); }, timeoutMs);
  });
  const ctx = {
    apiVersion: 1,
    mode: opts.mode,
    page,
    context: page.context(),
    args,
    vars: { ...(scope.vars || {}) },
    getVar: (key) => scope.vars?.[key],
    setVar: (key, value) => { if (scope.vars) scope.vars[key] = value; },
    log: (message, level = "warn") => emit({ t: "warn", i: opts.index, msg: `[script] ${String(message)}`, level }),
    sleep: (ms) => controlSleep(Math.max(0, Math.min(60000, Number(ms) || 0))),
    screenshot: async (name) => {
      const file = `${safeShotName(name, opts.index)}.png`;
      await page.screenshot({ path: join(opts.shotsDir, file) });
      emit({ t: "shot", i: opts.index, file });
      return file;
    },
    signal: ac.signal,
    frame: opts.frame || null,
    switchPage: opts.switchPage
      ? async (target) => opts.switchPage(typeof target === "object" && target ? target : { to: String(target) })
      : undefined,
    step: { ...step },
    scene: { ...(opts.scene || {}) },
  };
  let result;
  try {
    result = await Promise.race([fn(ctx), timeout]);
  } finally {
    clearTimeout(timer);
  }
  if (result && typeof result === "object" && result.vars && typeof result.vars === "object") {
    for (const [k, v] of Object.entries(result.vars)) scope.vars[k] = v;
  }
  if (result && typeof result === "object" && result.screenshot) {
    const file = `${safeShotName(result.screenshot, opts.index)}.png`;
    await page.screenshot({ path: join(opts.shotsDir, file) });
    emit({ t: "shot", i: opts.index, file });
  }
}

/** Resolve step.frame to a Playwright Frame (one iframe level) for frame-scoped actions. */
async function resolveStepFrame(page, frameSelector, timeoutMs = 15000) {
  const handle = await page.waitForSelector(frameSelector, { timeout: timeoutMs });
  const frame = await handle.contentFrame();
  if (!frame) throw new Error(`frame: could not enter ${frameSelector}`);
  return frame;
}

// ── step.guard / step.expect: pre/post gates (runner/checks.mjs engine)
// guard runs before the action (not ready → do not act), expect right after it
// (effect not reached → do not finish the step). Both share one vocabulary:
// text | selector | gone | count | attribute | title | url | fn | idle | script.
// onFail: abort | ai-fix | skip-step | skip-segment | mark | retry.
async function runStepChecks(page, step, phase, scope, index, shotsDir, opts = {}) {
  const cfg = opts.cfg || {};
  const items = (phase === "pre" ? effectiveGuard(step, cfg, "browser") : effectiveExpect(step, cfg, "browser"))
    .map((it) => ({ ...it, timeoutMs: it.timeoutMs ?? cfg.maxWaitMs }));
  if (!items.length) return { status: "ok" };
  let target = page;
  if (step.frame !== undefined) {
    const frameSel = interpolate(String(step.frame), scope);
    if (!frameSel.missing.length) target = await resolveStepFrame(page, frameSel.text).catch(() => page);
  }
  const run = async () => {
    const ctx = {
      surface: "browser", page, target, frame: target !== page ? target : null,
      vars: scope.vars, step, phase, index,
      projectDir: opts.projectDir, sharedRoot: opts.sharedRoot, mode: opts.mode, shotsDir, emit,
      interpolate: (tpl) => interpolate(tpl, scope),
      screenshot: async (name) => {
        const file = `${safeShotName(name, index)}.png`;
        await page.screenshot({ path: join(shotsDir, file) });
        emit({ t: "shot", i: index, file });
        return file;
      },
    };
    return runChecks(ctx, items, { defaultOnFail: cfg.onFail || "abort" });
  };
  const res = opts.withPause ? await opts.withPause(`${phase}-check`, run) : await run();
  if (!res.fail) return { status: "ok" };
  if (res.onFail === "mark") return { status: "ok" };
  if (res.onFail === "skip-step" || res.onFail === "skip-segment") {
    if (res.onFail === "skip-segment") {
      const seg = String(res.item?.segment || step.id || `step${index}`);
      scope.vars.expectFailed = scope.vars.expectFailed || {};
      scope.vars.expectFailed[seg] = true;
    }
    emit({ t: "step-skip", i: index, action: step.action, control: false, reason: `check: ${res.message}` });
    return { status: "skip" };
  }
  const err = new Error(res.message);
  err.checkPhase = phase;
  err.checkResult = res;
  throw err;
}

const DYNAMIC_ALLOWED_ACTIONS = new Set([
  "goto", "click", "dblclick", "hover", "type", "press", "scroll", "wait", "waitFor",
  "highlight", "evaluate", "screenshot", "ai-decide", "user-confirm", "script", "media",
]);

/** Run a project-local resolver and return its generated steps (P1a: no eager ctx.step). */
async function runDynamicResolver(step, page, scope, opts, executeStep) {
  const file = resolveRunnerScript(opts.projectDir, step.module, opts.sharedRoot);
  const url = pathToFileURL(file).href + `?v=${Math.round(statSync(file).mtimeMs)}`;
  const mod = await import(url);
  const entry = step.entry ? String(step.entry) : "run";
  const fn = typeof mod[entry] === "function" ? mod[entry] : (entry === "run" && typeof mod.default === "function" ? mod.default : null);
  if (!fn) throw new Error(`dynamic resolver export not found: ${step.module} (${entry})`);

  const args = interpolateDeep(step.args || {}, scope);
  const timeoutMs = Math.max(1000, Math.min(600000, Number(step.timeoutMs) || 120000));
  const maxSteps = Math.max(1, Math.min(50, Number(step.maxSteps) || 20));
  const ac = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { ac.abort(); reject(new Error(`dynamic resolver timeout after ${timeoutMs}ms: ${step.module}`)); }, timeoutMs);
  });
  const ctx = {
    apiVersion: 1,
    mode: opts.mode,
    page,
    context: page.context(),
    args,
    vars: { ...(scope.vars || {}) },
    getVar: (key) => scope.vars?.[key],
    setVar: (key, value) => { if (scope.vars) scope.vars[key] = value; },
    log: (message, level = "warn") => emit({ t: "warn", i: opts.index, msg: `[dynamic] ${String(message)}`, level }),
    sleep: (ms) => controlSleep(Math.max(0, Math.min(60000, Number(ms) || 0))),
    signal: ac.signal,
    currentStep: { ...step },
    scene: { ...(opts.scene || {}) },
    /** Eager execution: the runner executes immediately and returns StepResult. */
    step: async (s) => {
      if (!executeStep) throw new Error("ctx.step is unavailable in this run");
      return executeStep(s);
    },
  };
  ctx.steps = async (list) => {
    if (!Array.isArray(list)) throw new Error("ctx.steps expects Step[]");
    const out = [];
    for (const item of list) out.push(await ctx.step(item));
    return out;
  };
  let result;
  try { result = await Promise.race([fn(ctx), timeout]); }
  finally { clearTimeout(timer); }
  if (result && typeof result === "object" && !Array.isArray(result) && result.vars && typeof result.vars === "object") {
    for (const [k, v] of Object.entries(result.vars)) scope.vars[k] = v;
  }
  const rawSteps = Array.isArray(result) ? result : result?.steps;
  if (!Array.isArray(rawSteps)) throw new Error(`dynamic resolver must return Step[] or {steps:Step[]}: ${step.module}`);
  if (rawSteps.length > maxSteps) throw new Error(`dynamic resolver returned ${rawSteps.length} steps (max ${maxSteps})`);
  const out = [];
  for (const [j, raw] of rawSteps.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`dynamic step ${j}: object required`);
    const action = String(raw.action || "");
    if (!DYNAMIC_ALLOWED_ACTIONS.has(action)) throw new Error(`dynamic step ${j}: unsupported action ${JSON.stringify(action)} (nested dynamic is P1b)`);
    const generated = { ...raw, action, origin: "dynamic" };
    if (generated.narration && opts.mode !== "check") emit({ t: "warn", i: opts.index, msg: `dynamic step ${j}: narration is not TTS-synthesized in P1a; text kept but no audio` });
    out.push(generated);
  }
  return out;
}

// ── step execution ───────────────────────────────────────────────────────────

function actTimeout(step, def) {
  const n = Number(step.timeoutMs);
  return Number.isFinite(n) && n > 0 ? n : def;
}

const FIXABLE_KEYS = new Set(["selector", "text", "url", "key", "fn", "state", "ms", "dy", "dx", "timeoutMs", "delayMs", "waitUntil", "color", "button", "clickCount", "value", "name", "guard", "expect"]);

function applyPatch(step, patch) {
  const applied = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (FIXABLE_KEYS.has(k) && v !== null && v !== undefined && v !== "") { step[k] = v; applied[k] = v; }
  }
  return applied;
}

async function captureEvidence(page, shotsDir, base) {
  let shot = null, dom = null;
  try { shot = `${base}.png`; await page.screenshot({ path: join(shotsDir, shot) }); } catch { /* best-effort */ }
  try {
    const html = await page.evaluate(DOM_SNAPSHOT_FN);
    if (html) {
      // Evidence goes to the model: mask every scene-redacted element first.
      const masked = await maskRedactedHtml(page, String(html), aiTools.ctx?.redactSelectors || []);
      dom = `${base}.dom.html`;
      writeFileSync(join(shotsDir, dom), masked.dom, "utf8");
    }
  } catch { /* best-effort */ }
  return { shot, dom };
}

async function doStep(step, page, scope, opts) {
  const { shotsDir, index, caption } = opts;
  const sel = step.selector !== undefined ? interpolate(step.selector, scope) : null;
  if (sel && sel.missing.length) throw new Error(`template vars missing in selector: ${sel.missing.join(", ")} (declare them in vars or let ai-decide fill them)`);
  const selector = sel ? sel.text : undefined;
  const frameSel = step.frame !== undefined ? interpolate(String(step.frame), scope) : null;
  if (frameSel && frameSel.missing.length) throw new Error(`template vars missing in frame: ${frameSel.missing.join(", ")}`);
  const frame = frameSel ? await resolveStepFrame(page, frameSel.text, actTimeout(step, 15000)) : null;
  const target = frame || page;
  const shot = async (name) => {
    try {
      const file = join(shotsDir, `${name}.png`);
      await page.screenshot({ path: file });
      emit({ t: "shot", i: index, file: `${name}.png` });
    } catch (e) { emit({ t: "warn", i: index, msg: `screenshot failed: ${e?.message || e}` }); }
  };

  switch (step.action) {
    case "goto": {
      const u = interpolate(step.url, scope);
      if (u.missing.length) throw new Error(`template vars missing in url: ${u.missing.join(", ")}`);
      await target.goto(u.text, { waitUntil: step.waitUntil || "load", timeout: actTimeout(step, 30000) });
      break;
    }
    case "click":
      await target.click(selector, {
        timeout: actTimeout(step, 15000),
        ...(step.button ? { button: String(step.button) } : {}),
        ...(step.clickCount ? { clickCount: Number(step.clickCount) } : {}),
      });
      break;
    case "dblclick":
      await target.dblclick(selector, { timeout: actTimeout(step, 15000) });
      break;
    case "hover":
      await target.hover(selector, { timeout: actTimeout(step, 15000) });
      break;
    case "type": {
      const tx = interpolate(step.text, scope);
      if (tx.missing.length) throw new Error(`template vars missing in text: ${tx.missing.join(", ")}`);
      const loc = target.locator(selector);
      await loc.click({ timeout: actTimeout(step, 15000) });
      const delay = step.delayMs !== undefined ? Number(step.delayMs) || 0 : (Number(opts.defaultTypingDelay) || 0);
      await loc.pressSequentially(tx.text, { delay, timeout: actTimeout(step, 60000) });
      break;
    }
    case "press":
      if (step.selector) await target.locator(selector).press(step.key, { timeout: actTimeout(step, 15000) });
      else if (frame) await frame.press("body", step.key);
      else await page.keyboard.press(step.key);
      break;
    case "scroll": {
      const dy = Number(step.dy) || 0;
      const dx = Number(step.dx) || 0;
      if (step.selector) {
        await target.locator(selector).evaluate((el, d) => { el.scrollBy(d.dx, d.dy); }, { dx, dy });
      } else if (frame) {
        await frame.evaluate(([x, y]) => window.scrollBy(x, y), [dx, dy]);
      } else {
        await page.mouse.wheel(dx, dy);
      }
      await page.waitForTimeout(150); // let smooth scroll settle into a frame
      break;
    }
    case "wait":
      await sleep(Math.max(0, Number(step.ms) || 0));
      break;
    case "waitFor":
      await target.waitForSelector(selector, { state: step.state || "visible", timeout: actTimeout(step, 15000) });
      break;
    case "select": {
      const val = interpolate(step.value, scope);
      if (val.missing.length) throw new Error(`template vars missing in value: ${val.missing.join(", ")}`);
      await target.selectOption(selector, String(val.text), { timeout: actTimeout(step, 15000) });
      break;
    }
    case "verify": {
      // scene.verify entry shares the assertion engine with the pre-flight setup.verify pass;
      // the step url uses the standard {{}} scene templates (goto-like).
      const { failures } = await evalVerifyEntry(page, step, {
        projectDir: opts.projectDir, sharedRoot: opts.sharedRoot, mode: opts.mode,
        interpolate: (u) => {
          const r = interpolate(u, scope);
          if (r.missing.length) throw new Error(`template vars missing in verify url: ${r.missing.join(", ")}`);
          return r.text;
        },
      });
      if (failures.length) throw new Error(formatVerifyFailures(failures, `verify${step.name ? ` "${step.name}"` : ""}`));
      break;
    }
    case "highlight": {
      const loc = target.locator(selector).first();
      await loc.waitFor({ state: "visible", timeout: actTimeout(step, 15000) });
      const box = await loc.boundingBox();
      if (!box) throw new Error(`highlight: no bounding box for ${selector}`);
      const color = String(step.color || "#f59e0b");
      // keep the box on screen for the whole narration stretch (not just step.ms):
      // the demo point is "look at this while I talk about it"
      const base = Math.max(200, Number(step.ms) || 1200);
      const ms = opts.paceMs ? Math.max(base, opts.paceMs - (performance.now() - opts.stepStart)) : base;
      await page.evaluate(HIGHLIGHT_FN, { x: box.x, y: box.y, w: box.width, h: box.height, color, ms });
      break;
    }
    case "evaluate": {
      const fn = interpolate(step.fn, scope);
      if (fn.missing.length) throw new Error(`template vars missing in fn: ${fn.missing.join(", ")}`);
      const r = await target.evaluate(fn.text);
      if (!r) throw new Error(`evaluate returned falsy (${JSON.stringify(r)}) — readiness assertion failed`);
      break;
    }
    case "screenshot":
      await shot(String(step.name || `shot-${pad2(index)}`));
      break;
    case "inspect": {
      const raw = Array.isArray(step.selectors) ? step.selectors : [step.selectors];
      const selectors = raw.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 20);
      if (!selectors.length) throw new Error("inspect: selectors required");
      const viewport = page.viewportSize() || { width: 0, height: 0 };
      const geo = await page.evaluate(() => ({ dpr: window.devicePixelRatio || 1, scrollX: window.scrollX || 0, scrollY: window.scrollY || 0 }))
        .catch(() => ({ dpr: 1, scrollX: 0, scrollY: 0 }));
      const items = [];
      for (const selector of selectors) {
        const loc = target.locator(selector);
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
        viewport, dpr: geo.dpr, scroll: { x: geo.scrollX, y: geo.scrollY }, items,
      };
      emit(payload);
      try {
        const suffix = step.name ? `-${String(step.name).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40)}` : "";
        writeFileSync(join(shotsDir, `inspect-${pad2(index)}${suffix}.json`), JSON.stringify(payload, null, 2), "utf8");
      } catch { /* artifact is best effort */ }
      break;
    }
    case "switch-page":
      await opts.switchPage(step);
      break;
    case "ai-decide": {
      const id = String(step.id || `decide-${index}`);
      const timeoutSec = Math.max(5, Number(step.timeout) || 60);
      const onTimeout = String(step.onTimeout || "ask-human");
      const ctxArr = Array.isArray(step.context) ? step.context.map(String) : ["screenshot"];
      const evidence = ctxArr.includes("screenshot") || ctxArr.includes("dom")
        ? await captureEvidence(page, shotsDir, `decision-${id}`)
        : { shot: null, dom: null };
      caption?.({ kind: "status", text: `🤔 ${interpolate(step.prompt, scope).text}`, mark: "🤔", stopAudio: true });
      emit({ t: "evidence", i: index, shot: evidence.shot, dom: evidence.dom });
      // AI resolves in seconds; ask-human extends the wait with a grace window
      const totalWait = timeoutSec * 1000 + (onTimeout === "ask-human" ? 180_000 : 0);
      const answer = await askServer({
        t: "decision-request", id, i: index,
        prompt: interpolate(step.prompt, scope).text,
        output: String(step.output), schema: step.schema || null,
        until: step.until && typeof step.until === "object" ? step.until : null,
        console: consoleTail(aiTools.ctx || {}, "warn", 12),
        network: (aiTools.ctx?.netRing || []).slice(-8),
        shot: evidence.shot, dom: evidence.dom,
        viewport: page.viewportSize() || null,
        scroll: await page.evaluate(() => ({ x: window.scrollX || 0, y: window.scrollY || 0 })).catch(() => null),
        dpr: await page.evaluate(() => window.devicePixelRatio || 1).catch(() => 1),
        vars: { ...scope.vars }, timeoutSec, onTimeout,
      }, totalWait);
      caption?.({ kind: "status", text: "▶ 继续", mark: "▶", stopAudio: false });
      if (answer.timeout) throw new Error(`ai-decide "${id}": no answer within ${Math.round(totalWait / 1000)}s (onTimeout=${onTimeout})`);
      if (answer.error) throw new Error(`ai-decide "${id}": ${answer.error}`);
      scope.vars[String(step.output).slice(4)] = answer.value;
      // Echo the resolved value so a run is auditable after the fact (vars alone are
      // not persisted anywhere the operator can read).
      emit({
        t: "decision-resolved", id, via: answer.via || "ai",
        value: typeof answer.value === "string" ? answer.value.slice(0, 200) : answer.value,
      });
      break;
    }
    case "script": {
      await runScriptStep(step, page, scope, { ...opts, frame });
      break;
    }
    case "media": {
      // Record: compose prepass splices the segment unless the step carries a scene
      // overlay (or is runtime-dynamic), in which case the browser overlay is captured.
      // Live: render the prepared asset in the visible browser.
      const dynamicMedia = step.__mediaIndex !== undefined;
      const overlayType = String(step.overlay?.type || "");
      const imageCardSrc = overlayType === "image-card" ? String(step.overlay?.src || "") : "";
      const imageCardLocal = imageCardSrc.startsWith("assets/") && !imageCardSrc.split("/").some((p) => p === "..") && !!resolveRunnerReadPath(opts.projectDir, opts.sharedRoot, imageCardSrc);
      const burnable = ["lower-third", "callout", "headline-card", "badge", "arrow"].includes(overlayType) || imageCardLocal;
      const complexOverlay = step.overlay !== undefined && !burnable;
      // Text/image-card/arrow overlays burn in the prepass; complex HTML overlays
      // are rasterized from the page into a transparent PNG. Only capture:true
      // records the whole media view in the browser.
      const needsRecordOverlay = opts.mode === "record" && step.capture === true;
      const needsOverlaySnapshot = opts.mode === "record" && complexOverlay;
      if (needsOverlaySnapshot) step.__mediaOverlaySnapshot = true;
      const assetIndex = Number(step.__mediaIndex ?? index);
      const asset = (opts.mediaAssets || []).find((a) => Number(a.index) === assetIndex);
      if (opts.mode === "live" && opts.liveMediaCapture) {
        if (!asset?.file) {
          emit({ t: "warn", i: opts.index, msg: `media asset missing for step ${index}` });
        } else {
          const mediaUrl = `${opts.mediaBaseUrl}/media/${assetIndex}`;
          await page.evaluate(SHOW_LIVE_MEDIA_FN, {
            src: mediaUrl,
            kind: asset.kind === "video" ? "video" : asset.kind === "audio" ? "audio" : "image",
            fit: step.fit || "contain",
            background: step.background || "#000",
            subtitle: step.subtitle || null,
            audioVolume: step.audioVolume,
            trimStartMs: step.trimStartMs,
          });
          step.__mediaCaptured = true;
          emit({ t: "live-media", i: opts.index, kind: asset.kind, file: asset.file, subtitle: step.subtitle?.text || null });
        }
      } else if (needsRecordOverlay) {
        if (!asset?.file) {
          emit({ t: "warn", i: opts.index, msg: `media asset missing for step ${index}` });
        } else {
          const mediaUrl = `${opts.mediaBaseUrl}/media/${assetIndex}`;
          await page.evaluate(SHOW_LIVE_MEDIA_FN, {
            src: mediaUrl,
            kind: asset.kind === "video" ? "video" : asset.kind === "audio" ? "audio" : "image",
            fit: step.fit || "contain",
            background: step.background || "#000",
            subtitle: step.subtitle || null,
            audioVolume: step.audioVolume,
            trimStartMs: step.trimStartMs,
          });
          step.__mediaCaptured = true;
          emit({ t: "live-media", i: opts.index, kind: asset.kind, file: asset.file, subtitle: step.subtitle?.text || null });
        }
      } else if (opts.mode === "live") {
        emit({ t: "warn", i: opts.index, msg: "media steps render in live mode when archive/compose is off; this live run archives the page instead" });
      } // record media without complex overlay/capture is spliced by the compose prepass.
      break;
    }
    case "user-confirm": {
      if (!opts.pace) {
        emit({ t: "warn", i: index, msg: "user-confirm skipped in check mode (dryrun)" });
        break;
      }
      const id = String(step.id || `confirm-${index}`);
      const kind = ["confirm", "choose", "input"].includes(String(step.kind)) ? String(step.kind) : "confirm";
      const prompt = interpolate(step.prompt, scope);
      if (prompt.missing.length) throw new Error(`template vars missing in prompt: ${prompt.missing.join(", ")}`);
      const detail = step.detail ? interpolate(step.detail, scope).text : "";
      const options = Array.isArray(step.options) ? step.options.map((o) => interpolate(String(o), scope).text) : [];
      const timeoutSec = step.timeout === 0 ? 0 : Math.max(5, Number(step.timeout) || 300);
      const onTimeout = String(step.onTimeout || "abort");
      const onCancel = String(step.onCancel || "abort");
      const defaults = opts.interactionDefaults || {};
      // pauseCapture=true (default): cut the wait out of the video; false: keep it
      // (manual operations / teaching mode). showInPage defaults to true when keeping.
      const cutWait = step.pauseCapture !== undefined ? step.pauseCapture !== false : defaults.pauseCapture !== false;
      const showInPage = step.showInPage !== undefined
        ? step.showInPage === true
        : (defaults.showInPage !== undefined ? defaults.showInPage === true : !cutWait);
      caption?.({ kind: "status", text: `⏸ ${prompt.text}`, mark: "⏸", stopAudio: true });
      emit({ t: "evidence", i: index, shot: null, dom: null });
      if (showInPage) {
        try {
          await page.evaluate(INSTRUCTION_FN, { prompt: prompt.text, detail });
          emit({ t: "interaction-instruction", i: index, showInPage: true });
        } catch (e) {
          emit({ t: "warn", i: index, msg: `instruction banner failed: ${String(e?.message || e).slice(0, 160)}` });
        }
      }
      if (!cutWait && opts.mode === "record" && opts.headless) {
        emit({ t: "warn", i: index, msg: "user-confirm keeps the wait but the record browser is headless — set target.headless:false if the user must operate the page (otherwise use pauseCapture:true)" });
      }
      let pausedAt = null;
      if (cutWait && opts.interaction?.canPause) {
        pausedAt = await opts.interaction.pause();
      } else if (cutWait && opts.interaction?.warnUnpausable) {
        emit({ t: "warn", i: index, msg: "user-confirm wait will be recorded as a static frame (capture mode cannot pause)" });
      }
      let answer;
      try {
        answer = await askServer({
          t: "interaction-request", id, i: index,
          prompt: prompt.text, detail, kind, options,
          timeoutSec, onTimeout, onCancel,
          output: step.output ? String(step.output) : null,
          vars: { ...scope.vars },
        }, (timeoutSec > 0 ? timeoutSec * 1000 : 24 * 3600 * 1000) + 5000);
      } finally {
        if (showInPage) await page.evaluate(CLEAR_INSTRUCTION_FN).catch(() => {});
        if (pausedAt !== null) await opts.interaction.resume(pausedAt);
      }
      caption?.({ kind: "status", text: "▶ 继续", mark: "▶", stopAudio: false });
      if (answer.timeout) {
        if (onTimeout === "continue") {
          emit({ t: "interaction-resolved", id, via: "timeout", value: null });
          break;
        }
        emit({ t: "interaction-resolved", id, via: "timeout", value: null });
        throw new Error(`user-confirm "${id}": no answer within ${timeoutSec || "∞"}s (onTimeout=abort)`);
      }
      if (answer.error) throw new Error(`user-confirm "${id}": ${answer.error}`);
      if (answer.approved === false) {
        if (onCancel === "continue") {
          emit({ t: "interaction-resolved", id, via: "cancel", value: null });
          break;
        }
        emit({ t: "interaction-resolved", id, via: "cancel", value: null });
        throw new Error(`user-confirm "${id}": cancelled by user`);
      }
      let value = answer.value ?? true;
      if (kind === "confirm") value = answer.value === undefined ? true : answer.value;
      if (step.output && /^var:[A-Za-z_][A-Za-z0-9_]*$/.test(String(step.output))) {
        scope.vars[String(step.output).slice(4)] = value;
      }
      emit({ t: "interaction-resolved", id, via: "human", value });
      break;
    }
    default:
      throw new Error(`unknown action "${step.action}"`);
  }
}

// ── presentation layer (overlay / effects / camera) ─────────────────────────

function cueTheme(scene, cue) {
  const explicit = String(cue?.theme || "");
  if (explicit === "dark" || explicit === "light") return explicit;
  const wanted = String(scene.overlays?.theme || "auto");
  if (wanted === "dark" || wanted === "light") return wanted;
  // Argo's autoBackground:false means "use the default dark card, do not sample"
  if (cue?.autoBackground === false || scene.overlays?.autoBackground === false) return "dark";
  return null; // resolve per zone via THEME_FN
}

async function showOverlay(page, cue, scene, scope, remainingMs, subtitleSafe) {
  const zone = String(cue.placement || scene.overlays?.defaultPlacement || "bottom-center");
  let theme = cueTheme(scene, cue);
  if (!theme) {
    try { theme = await page.evaluate(THEME_FN, zone); } catch { theme = "dark"; }
  }
  // interpolate every text field so ai-decide vars can flow into overlay copy
  const interpolated = { ...cue };
  for (const k of ["text", "title", "kicker", "body", "label", "src", "html"]) {
    if (typeof interpolated[k] === "string") interpolated[k] = interpolate(interpolated[k], scope).text;
  }
  if (interpolated.props && typeof interpolated.props === "object" && !Array.isArray(interpolated.props)) {
    const props = {};
    for (const [k, v] of Object.entries(interpolated.props)) props[k] = typeof v === "string" ? interpolate(v, scope).text : v;
    interpolated.props = props;
  }
  const { html, styles } = overlayHtml(interpolated, theme);
  const ms = Math.max(Number(cue.ms) || 1200, remainingMs);
  const basePos = OVERLAY_ZONE_POS[zone] || OVERLAY_ZONE_POS["bottom-center"];
  // burned subtitles sit at the bottom edge; lift bottom-anchored overlays above them
  const pos = subtitleSafe && zone.startsWith("bottom") ? { ...basePos, bottom: "118px" } : basePos;
  await page.evaluate(OVERLAY_FN, { zone: OVERLAY_ZONE_POS[zone] ? zone : "bottom-center", pos, html, styles, motion: String(cue.motion || "fade-in"), ms: Math.round(ms), key: cue.type });
}

async function applyFx(page, fx, scope, remainingMs) {
  const sel = fx.selector ? interpolate(fx.selector, scope) : null;
  if (sel && sel.missing.length) { emit({ t: "warn", msg: `fx ${fx.type}: selector template missing ${sel.missing.join(", ")}` }); return; }
  const selector = sel ? sel.text : null;
  const loc = selector ? page.locator(selector).first() : null;
  let box = null;
  if (loc) {
    await loc.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
    const b = await loc.boundingBox().catch(() => null);
    if (b) box = { ...b, selector };
  }
  const ms = Math.max(Number(fx.ms) || 1500, remainingMs);
  const ok = await page.evaluate(FX_FN, {
    type: String(fx.type),
    box,
    color: String(fx.color || "#f59e0b"),
    dim: fx.dim === undefined ? 0.55 : Number(fx.dim),
    padding: Number(fx.padding) || 0,
    emoji: fx.emoji ?? "🎉",
    spread: String(fx.spread || "burst"),
    ms: Math.round(ms),
  }).catch(() => false);
  if (!ok) emit({ t: "warn", msg: `fx ${fx.type} could not be applied${selector ? ` (selector ${selector})` : ""}` });
}

/** Camera move mark: recorded here, applied post-export via ffmpeg zoompan (overlay-safe). */
async function cameraMark(page, step, scope, index, tStart, remainingMs) {
  const cam = step.camera;
  if (!cam) return null;
  const cfg = typeof cam === "object" ? cam : {};
  const scale = Math.max(1.02, Math.min(4, Number(cfg.scale) || 1.35));
  const durationMs = Math.max(100, Number(cfg.durationMs) || 900);
  const holdMs = Math.max(0, Number(cfg.holdMs) || 1200);
  let box = null;
  if (cfg.selector) {
    const sel = interpolate(cfg.selector, scope);
    if (sel.missing.length) { emit({ t: "warn", i: index, msg: `camera selector template missing: ${sel.missing.join(", ")}` }); return null; }
    const loc = page.locator(sel.text).first();
    await loc.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
    const b = await loc.boundingBox().catch(() => null);
    if (b) box = { x: b.x, y: b.y, width: b.width, height: b.height };
  }
  if (!box) {
    const vp = page.viewportSize() || { width: 1280, height: 720 };
    box = { x: 0, y: 0, width: vp.width, height: vp.height };
  }
  const total = durationMs * 2 + holdMs;
  const hold = Math.max(holdMs, remainingMs - durationMs * 2, 0);
  const mark = { index, tStart: Math.round(tStart), tEnd: Math.round(tStart + durationMs * 2 + hold), box, scale, durationMs, holdMs: Math.round(hold) };
  emit({ t: "camera", i: index, mark: { ...mark, tStart: mark.tStart, tEnd: mark.tEnd } });
  return mark;
}

// ── annotate layer (numbered marks / legend / summary) ─────────────────────

function annotateOverlap(a, b) {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return ix * iy;
}

/** Resolve every mark's anchor to a viewport box; invalid targets are dropped with a warning. */
async function resolveAnnotateMarks(page, config, scope, index, opts = {}) {
  const viewport = page.viewportSize() || { width: 1280, height: 720 };
  const timeout = opts.check ? 1500 : 5000;
  const marks = [];
  for (const m of config.marks) {
    let box = null;
    if (m.selector) {
      const sel = interpolate(m.selector, scope);
      if (sel.missing.length) { emit({ t: "warn", i: index, msg: `annotate mark ${m.n}: selector template missing ${sel.missing.join(", ")}` }); continue; }
      const loc = page.locator(sel.text).first();
      await loc.waitFor({ state: "visible", timeout }).catch(() => {});
      const b = await loc.boundingBox().catch(() => null);
      if (!b || b.width <= 0 || b.height <= 0) { emit({ t: "warn", i: index, msg: `annotate mark ${m.n}: selector not visible (${sel.text})` }); continue; }
      box = b;
    } else if (m.rect) {
      box = rectToBox(m.rect);
    } else if (m.at) {
      box = atToBox(m.at, viewport);
    }
    if (!box) { emit({ t: "warn", i: index, msg: `annotate mark ${m.n}: could not resolve its anchor` }); continue; }
    const label = interpolate(m.label || "", scope);
    marks.push({ ...m, box, label: label.text });
  }
  return { marks, viewport };
}

function annotateInput(step, scope) {
  return interpolateAnnotate(
    resolveAnnotateConfig(step.annotate, scope.vars),
    (tpl) => interpolate(tpl, scope).text,
  );
}

async function applyAnnotate(page, step, scope, index, remainingMs) {
  const norm = normalizeAnnotate(annotateInput(step, scope));
  for (const w of norm.warnings) emit({ t: "warn", i: index, msg: `annotate: ${w}` });
  for (const e of norm.errors) emit({ t: "warn", i: index, msg: `annotate: ${e}` });
  if (norm.config.strict && norm.errors.length) throw new Error(norm.errors[0]);
  if (!norm.config.marks.length) return;
  const { marks, viewport } = await resolveAnnotateMarks(page, norm.config, scope, index);
  if (!marks.length) return;
  // Marks over a redacted element are misleading: warn, never reveal anything.
  const redactSelectors = Array.isArray(aiTools.ctx?.redactSelectors) ? aiTools.ctx.redactSelectors.slice(0, 20) : [];
  for (const rs of redactSelectors) {
    let rb = null;
    try { rb = await page.locator(String(rs)).first().boundingBox(); } catch { continue; }
    if (!rb) continue;
    for (const m of marks) {
      if (annotateOverlap(m.box, rb) > 0.3 * Math.min(m.box.width * m.box.height, rb.width * rb.height)) {
        emit({ t: "warn", i: index, msg: `annotate mark ${m.n} overlaps a redacted region (${rs})` });
      }
    }
  }
  const layout = planAnnotateLayout({ marks, viewport, legend: norm.config.legend, summary: norm.config.summary, style: norm.config.style });
  for (const w of layout.warnings) emit({ t: "warn", i: index, msg: `annotate: ${w}` });
  if (!layout.marks.length) return;
  const scroll = await page.evaluate(() => ({ x: window.scrollX || 0, y: window.scrollY || 0 })).catch(() => ({ x: 0, y: 0 }));
  const ms = Math.max(Number(norm.config.ms) || 0, Math.max(0, remainingMs));
  await page.evaluate(ANNOTATE_FN, {
    html: annotateMarkup(layout, norm.config.style),
    css: annotateCss(norm.config.style),
    ms: Math.round(ms),
    scrollX: scroll.x,
    scrollY: scroll.y,
    fadeMs: norm.config.style.fadeInMs,
  });
}

/** check mode: resolve anchors and report geometry without drawing anything. */
async function probeAnnotate(page, step, scope, index) {
  const norm = normalizeAnnotate(annotateInput(step, scope));
  for (const w of norm.warnings) emit({ t: "warn", i: index, msg: `annotate: ${w}` });
  for (const e of norm.errors) emit({ t: "warn", i: index, msg: `annotate: ${e}` });
  if (!norm.config.marks.length) return;
  const { marks, viewport } = await resolveAnnotateMarks(page, norm.config, scope, index, { check: true });
  const geo = await page.evaluate(() => ({ x: window.scrollX || 0, y: window.scrollY || 0, dpr: window.devicePixelRatio || 1 })).catch(() => ({ x: 0, y: 0, dpr: 1 }));
  emit({
    t: "inspect", i: index, kind: "annotate", name: "annotate", url: page.url(),
    viewport, dpr: geo.dpr, scroll: { x: geo.x, y: geo.y },
    items: marks.map((m) => ({ selector: m.selector, label: m.label, box: m.box })),
  });
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main(job) {
  const mode = ["record", "check", "live"].includes(job.mode) ? job.mode : "record";
  const check = mode === "check";
  const pace = !check;              // pacing/screenshots on in record+live
  const archive = mode === "record" || (mode === "live" && job.record === true);
  const liveMediaCapture = mode === "live";
  // Record-mode dynamic media has no pre-recording segment to splice; render it in the
  // page overlay so the normal capture pipeline records it (capture-style fallback).
  const mediaOverlayCapture = liveMediaCapture || mode === "record";
  const scope = { target: job.target || {}, vars: { ...(job.vars || {}) } };
  const narr = new Map((job.narrations || []).map((n) => [Number(n.index), n]));
  const dynamicNarr = new Map();
  const scene = job.scene || {};
  const dynamicNarrationPolicy = scene.dynamic?.narrationPolicy === "continue" ? "continue" : "preempt";
  const pacingCfg = scene.pacing || {};
  // sensible defaults slow the base rhythm slightly (previous versions could cut action-only
  // steps instantly); set pacing.{minStepMs:0,settleMs:0,holdScale:1} to get the old behavior.
  // Keep these literals in sync with shared/pacing.ts (the runner also accepts jobs
  // produced by older servers without scene.pacing).
  const pacePre = Math.max(0, Number(pacingCfg.preStepMs ?? 250) || 0);
  const paceSettle = Math.max(0, Number(pacingCfg.settleMs ?? 300) || 0);
  const pacePost = Math.max(0, Number(pacingCfg.postStepMs ?? 400) || 0);
  const paceMin = Math.max(0, Number(pacingCfg.minStepMs ?? 1600) || 0);
  const paceScale = Math.max(0.5, Math.min(3, Number(pacingCfg.holdScale ?? 1.12) || 1.12));
  const paceTyping = Math.max(0, Number(pacingCfg.typingDelayMs ?? 40) || 0);
  const captureMode = String(scene.capture?.mode || "jpeg-stitch");
  const useStitch = archive && !check && mode !== "live" && captureMode === "jpeg-stitch";

  if (mode === "live" && !process.env.DISPLAY && process.platform === "linux") {
    emit({ t: "fatal", error: "live mode needs a visible desktop (env DISPLAY is empty). Either log into an X/Xwayland desktop session on this machine, set DISPLAY + XAUTHORITY (service: AITI_HOST_DISPLAY), or run on the aiti-ui-env virtual VNC display (target.display=vnc)." });
    return;
  }

  mkdirSync(job.runDir, { recursive: true });
  const shotsDir = job.shotsDir;
  if (aiTools.ctx) aiTools.ctx.shotsDir = shotsDir;
  const videoDir = job.videoDir;
  const framesDir = join(job.runDir, "frames");
  mkdirSync(shotsDir, { recursive: true });
  if (archive) mkdirSync(videoDir, { recursive: true });

  startStdinReader();

  // ── pre-launch environment (scene.setup): services start before the browser so the
  // recorded page can reach them. Failure is fatal (runEnvironmentSetup already stops
  // the services it did start before throwing).
  let envSetup = null;
  if (scene.setup?.launch?.length || scene.setup?.verify?.length || scene.setup?.postComplete) {
    try {
      envSetup = await runEnvironmentSetup(scene.setup, job, { emit, mode, setupCleanup: job.setupCleanup });
      envSetup.runPostComplete = (ctx) => runPostCompleteScript(scene.setup.postComplete, job, ctx);
    } catch (e) {
      emit({ t: "fatal", error: String(e?.message || e) });
      process.exit(1);
    }
  }

  const { chromium } = await loadPlaywright();
  const browserExe = job.browser?.executablePath || ensureBrowserExecutable({
    chromium,
    choice: job.browser?.choice || job.browserChoice,
    env: process.env,
    log: (m) => {
      try { process.stderr.write(`[browser] ${m}\n`); } catch { /* ignore */ }
      emit({ t: "warn", msg: `browser: ${m}` });
    },
  }).executablePath;

  // caption bar (live only): loopback server + independent frameless --app window.
  // The same loopback server serves prepared media assets for live media steps.
  let caption = null, captionBrowser = null, mediaBaseUrl = null;
  if (mode === "live" || mode === "record") {
    const srv = await startCaptionServer(job.runDir, { projectDir: job.projectDir, sharedRoot: job.sharedRoot });
    mediaBaseUrl = `http://127.0.0.1:${srv.port}`;
    if (mode === "live") {
      // Chromium fallback is opaque; keep the default bar when the style asks for a
      // transparent bubble (the widget shell is the transparent path).
      const liveStyle = { ...(scene.system?.caption?.style || {}), background: undefined };
      const cap = await openCaptionWindow(chromium, captionUrl(`http://127.0.0.1:${srv.port}/caption-bar.html`, { style: liveStyle }), { bin: browserExe });
      captionBrowser = cap.browser;
      caption = srv.broadcast;
      caption({ kind: "status", text: "字幕条已就绪", mark: "🎬" });
    }
  }
  // A virtual-VNC run is headed even in check mode (the user asked to see that display).
  const headless = mode === "live" ? false : (String(job.display || "").startsWith("vnc") ? false : (typeof job.headless === "boolean" ? job.headless : browserHeadlessFromEnv(process.env)));
  const dsf = Math.max(1, Math.min(4, Number(job.viewport?.deviceScaleFactor) || 1));
  const viewport = job.viewport && job.viewport.width ? { width: job.viewport.width, height: job.viewport.height } : undefined;
  // CDP screencast captures at the surface resolution; --force-device-scale-factor is the
  // only way to get 2x (supersampled) frames from a headless window (Argo same trick).
  const launchArgs = [
    ...(useStitch && dsf > 1 ? [`--force-device-scale-factor=${dsf}`] : []),
    ...(mode === "live" || mode === "record" ? ["--autoplay-policy=no-user-gesture-required"] : []),
    // Headed runs: size the OS window to the viewport so live viewing matches the
    // recorded frame (headless has no window; +110px covers the Chromium tab/URL bar).
    ...(!headless && viewport ? [`--window-size=${viewport.width},${viewport.height + 110}`] : []),
    // Windows virtual display: position the OS window on the bound monitor.
    ...(!headless && job.displayMonitor ? [`--window-position=${Number(job.displayMonitor.x) || 0},${Number(job.displayMonitor.y) || 0}`] : []),
    // Chromium UI language (menus, form controls, date pickers); the context locale
    // below only covers navigator.language and the Accept-Language header.
    ...(job.locale ? [`--lang=${String(job.locale)}`] : []),
  ];

  let browser;
  let persistentCtx = null;
  try {
    if (String(job.userDataDirAbs || "").trim()) {
      // Persistent profile: the browser keeps localStorage/service-worker/extension
      // state across runs — required for demos whose SPA behavior depends on
      // first-visit initialization (locale, onboarding wizards, extension client).
      persistentCtx = await chromium.launchPersistentContext(job.userDataDirAbs, {
        executablePath: browserExe,
        headless,
        args: launchArgs,
        viewport: viewport || undefined,
        ...(job.locale ? { locale: String(job.locale) } : {}),
      });
      browser = {
        newContext: async () => persistentCtx, // throwaway verify reuses it
        close: async () => { /* persistent: closed via ctx at run end */ },
      };
    } else {
    browser = await chromium.launch({ executablePath: browserExe, headless, args: launchArgs });
    }
  } catch (e) {
    // sandbox-less environments (containers): one retry with --no-sandbox
    if (/sandbox|SUID/i.test(String(e?.message || e))) {
      emit({ t: "warn", msg: `launch failed (${String(e?.message || e).slice(0, 120)}), retrying with --no-sandbox` });
      browser = await chromium.launch({ executablePath: browserExe, headless, args: [...launchArgs, "--no-sandbox"] });
    } else {
      if (envSetup) await cleanupEnvironment(envSetup, { emit, quiet: true });
      throw e;
    }
  }

  // ── pre-flight verification (setup.verify): throwaway context, nothing gets recorded.

  if (Array.isArray(scene.setup?.verify) && scene.setup.verify.length) {
    let pctx = null;
    try {
      pctx = await browser.newContext(viewport ? { viewport } : {});
      const ppage = await pctx.newPage();
      await runVerifyPass(ppage, scene.setup.verify, { emit, projectDir: job.projectDir, sharedRoot: job.sharedRoot, mode });
    } catch (e) {
      emit({ t: "fatal", error: String(e?.message || e) });
      await cleanupEnvironment(envSetup, { emit });
      await browser.close().catch(() => {});
      process.exit(1);
    } finally {
      if (pctx) await pctx.close().catch(() => {});
    }
  }
  const storageState = job.storageStateAbs && existsSync(job.storageStateAbs) ? job.storageStateAbs : undefined;
  if (job.storageStateAbs && !storageState) emit({ t: "warn", msg: `storageState not found: ${job.storageStateAbs} (continuing without login state)` });

  emit({ t: "run-start", mode, viewport: job.viewport || null, capture: useStitch ? "jpeg-stitch" : (archive ? "video" : "none"), videoOrigin: "context" });
  const ctxOpts = {
    viewport: viewport || undefined,
    deviceScaleFactor: dsf,
    // pin the browser UI language when the scene asks for it — headed windows inherit
    // the desktop locale (e.g. zh-CN) while headless defaults to en-US, which would
    // make locale-dependent selectors diverge between record and live runs
    ...(job.locale ? { locale: String(job.locale) } : {}),
    ...(job.isMobile ? { isMobile: true } : {}),
    ...(job.hasTouch ? { hasTouch: true } : {}),
    ...(archive && !useStitch ? { recordVideo: { dir: videoDir, size: viewport || { width: 1280, height: 720 } } } : {}),
    ...(storageState ? { storageState } : {}),
  };
  // Video t=0 == context creation (recordVideo) / first painted frame (jpeg-stitch).
  const ctxStart = performance.now();
  const context = await browser.newContext(ctxOpts);
  const leadMs = Math.round(performance.now() - ctxStart);
  let page = await context.newPage();
  const firstPage = page;
  try { await page.bringToFront(); } catch { /* headless no-op */ }
  let toolCdpSession = null;
  // Diagnostics the AI can read through tools. Bounded rings — a demo run can produce
  // thousands of console lines and we only ever show the tail.
  const consoleRing = [];
  const netRing = [];
  const CONSOLE_RING_MAX = 200;
  const NET_RING_MAX = 100;
  const pushRing = (ring, max, row) => { ring.push(row); if (ring.length > max) ring.splice(0, ring.length - max); };
  const diagnosticsPages = new WeakSet();
  const attachDiagnostics = (p) => {
    if (!p || diagnosticsPages.has(p)) return;
    diagnosticsPages.add(p);
    p.on("console", (msg) => {
      try {
        pushRing(consoleRing, CONSOLE_RING_MAX, { ts: Date.now(), level: String(msg.type() || "log"), text: String(msg.text() || "").slice(0, 500) });
      } catch { /* detached */ }
    });
    p.on("pageerror", (err) => {
      pushRing(consoleRing, CONSOLE_RING_MAX, { ts: Date.now(), level: "pageerror", text: String(err?.message || err).slice(0, 500) });
    });
    p.on("requestfailed", (req) => {
      pushRing(netRing, NET_RING_MAX, {
        ts: Date.now(), method: String(req.method() || "GET"), url: String(req.url() || "").slice(0, 300),
        error: String(req.failure()?.errorText || "failed").slice(0, 200),
      });
    });
    p.on("response", (res) => {
      const status = Number(res.status()) || 0;
      if (status < 400) return;
      pushRing(netRing, NET_RING_MAX, {
        ts: Date.now(), method: String(res.request().method() || "GET"), url: String(res.url() || "").slice(0, 300),
        status, error: `HTTP ${status}`,
      });
    });
  };
  attachDiagnostics(page);
  aiTools.ctx = {
    page,
    shotsDir: job.shotsDir || null, // tool screenshots land in the run's shots dir
    redactSelectors: [], // filled from the scene's redact rules below
    consoleRing,
    netRing,
    viewport: viewport || page.viewportSize() || null,
    cdp: async () => {
      if (!toolCdpSession) toolCdpSession = await page.context().newCDPSession(page);
      return toolCdpSession;
    },
  };
  const origin = performance.now();
  const wallOriginMs = Date.now();
  // Redaction is layered: global scene rules are always active; scene rules with
  // a `steps` name/id filter and step.redact rules are installed only around that
  // step. The page controller exposes window.__vsRedactApply for runtime switches.
  const sceneStepList = Array.isArray(scene.steps) ? scene.steps : [];
  const allRedactRules = [
    ...(Array.isArray(scene.redact) ? scene.redact : []),
    ...sceneStepList.flatMap((st) => Array.isArray(st?.redact) ? st.redact : []),
  ];
  const hasRedaction = allRedactRules.length > 0;
  if (aiTools.ctx) {
    aiTools.ctx.redactSelectors = allRedactRules.map((r) => String(r?.selector || "")).filter(Boolean);
  }
  const initialRedactPlan = buildRedactPlan(globalRedactRules(scene));
  let currentRedactPlan = initialRedactPlan;
  let redactFrameWarned = false;
  // A Page target fans out to every frame (main frame plus iframes); a Frame target
  // updates that frame alone.
  const redactFrameTargets = (target) => {
    if (!target) return [];
    if (typeof target.mainFrame === "function" && typeof target.frames === "function") {
      try { return target.frames(); } catch { return []; }
    }
    if (typeof target.childFrames === "function") {
      try { return [target, ...target.childFrames()]; } catch { return [target]; }
    }
    return [target];
  };
  const applyRedactPlanToTarget = async (plan, target) => {
    if (!hasRedaction || check) return;
    for (const frame of redactFrameTargets(target)) {
      try {
        if (typeof frame.isDetached === "function" && frame.isDetached()) continue;
        const installed = await frame.evaluate((p) => {
          const fn = window.__vsRedactApply;
          if (typeof fn !== "function") return false;
          fn(p);
          return true;
        }, plan);
        // Frames that predate addInitScript (e.g. an iframe already in the DOM when
        // the page was attached) install the controller here and apply the plan.
        if (!installed) await frame.evaluate(REDACT_INIT, plan);
      } catch (e) {
        // Detached frames are routine during navigation; skip quietly. A frame that
        // refuses evaluate (sandboxed/cross-origin) is skipped with one warning.
        if (typeof frame.isDetached === "function" && frame.isDetached()) continue;
        if (redactFrameWarned) continue;
        redactFrameWarned = true;
        let where = "";
        try { where = String(frame.url?.() || "").slice(0, 120); } catch { /* detached */ }
        emit({ t: "warn", msg: `redact apply skipped for frame${where ? ` ${where}` : ""}: ${String(e?.message || e)}` });
      }
    }
  };
  const applyRedactPlan = async (plan, target = page) => {
    currentRedactPlan = plan;
    if (aiTools.ctx) {
      // Plan shapes differ (canvas/overlay entries carry the selector); keep the union
      // so the tool-facing DOM never leaks a redacted value.
      const from = [
        ...(Array.isArray(plan?.canvas) ? plan.canvas : []),
        ...(Array.isArray(plan?.overlay) ? plan.overlay : []),
      ].map((r) => String(r?.selector || "")).filter(Boolean);
      aiTools.ctx.redactSelectors = [...new Set([...(aiTools.ctx.redactSelectors || []), ...from])];
    }
    await applyRedactPlanToTarget(plan, target);
  };
  const applyStepRedact = async (step) => applyRedactPlan(buildRedactPlan(redactRulesForStep(scene, step)));
  const applyGlobalRedact = async () => applyRedactPlan(initialRedactPlan);
  const redactionPages = new WeakSet();
  const attachRedaction = async (p, applyNow = false) => {
    if (!hasRedaction || check || !p || redactionPages.has(p)) return;
    redactionPages.add(p);
    try { await p.addInitScript(REDACT_INIT, initialRedactPlan); } catch (e) { emit({ t: "warn", msg: `redact injection failed: ${String(e?.message || e)}` }); }
    p.on("framenavigated", (frame) => {
      // addInitScript only seeds the initial global plan at document start; every frame
      // (main or same-origin iframe) picks up the currently active step plan here.
      const plan = currentRedactPlan;
      void applyRedactPlanToTarget(plan, frame);
    });
    if (applyNow) await applyRedactPlan(currentRedactPlan, p);
  };
  await attachRedaction(page);
  /** Video clock: excludes human-confirm pauses (the recording stops during them). */
  let videoPausedMs = 0;
  // Logical pauses (capture cannot stop): the video keeps the wait (compose cuts
  // it later and shifts the timeline), but the step's pacing budget must not be
  // consumed by it, or narration would overrun after the cut.
  let logicalPausedMs = 0;
  const toVideo = (perf) => Math.max(0, Math.round(perf - origin - videoPausedMs));
  const nowVideo = () => toVideo(performance.now());
  // ── check-gate capture policy ─────────────────────────────────────────────
  // Pausable capture (jpeg-stitch) is physically paused while guard/expect/AI
  // waits run, so the wait never reaches the video. Non-pausable capture keeps
  // recording: the wait is a logical pause, marked in capture-gaps.json as a
  // segment to deduct when editing (timeline itself is not shifted).
  const checksMode = String(job.checksMode || "on");
  const checksCfgFor = (st) => resolveChecksConfig(scene.checks, st, checksMode);
  const captureGaps = [];
  const withCheckPause = async (phase, st, index, reason, fn) => {
    if (check || !archive) return fn();
    const cfg = checksCfgFor(st);
    const startWall = Date.now();
    const startVideo = nowVideo();
    let paused = false;
    if (screencast && cfg.pauseCapture !== "never") {
      try { await screencast.pause(); paused = true; } catch { /* degrade to logical pause */ }
    }
    try {
      return await fn();
    } finally {
      const endWall = Date.now();
      const endVideo = nowVideo();
      if (paused) {
        try { await screencast.resume(); } catch { /* gone */ }
        videoPausedMs += endWall - startWall;
        emit({ t: "check-paused", i: index, phase, ms: endWall - startWall });
      } else {
        const gap = { phase, step: index, reason, startWallMs: startWall, endWallMs: endWall, startVideoMs: startVideo, endVideoMs: endVideo, deduct: true };
        captureGaps.push(gap);
        logicalPausedMs += endWall - startWall;
        emit({ t: "capture-gap", ...gap });
      }
    }
  };
  emit({ t: "video-origin", leadMs, wallOriginMs });

  // cursor / overlay / fx injection state
  const cursorCfg = scene.cursor === false ? null : {
    color: String(scene.cursor?.color || "#3b82f6"),
    radius: Math.max(4, Math.min(80, Number(scene.cursor?.radius) || 20)),
    pulse: scene.cursor?.pulse !== false,
    clickRipple: scene.cursor?.clickRipple !== false,
    opacity: scene.cursor?.opacity === undefined ? 0.5 : Math.max(0, Math.min(1, Number(scene.cursor.opacity))),
    mode: scene.cursor?.mode === "click" ? "click" : "continuous",
  };
  const ensureCursor = async (p = page) => {
    if (!cursorCfg || check) return;
    try { await p.evaluate(CURSOR_FN, { ...cursorCfg, skipIfPresent: true }); } catch { /* navigation in flight */ }
  };
  const cursorPages = new WeakSet();
  const attachCursor = (p) => {
    if (!cursorCfg || check || !p || cursorPages.has(p)) return;
    cursorPages.add(p);
    // re-inject after top-level (and SPA) navigations; the generation guard dedupes
    p.on("framenavigated", () => { void ensureCursor(p); });
  };
  if (cursorCfg && !check) {
    await ensureCursor(page);
    attachCursor(page);
  }

  // ── pre-capture page readiness (capture.readySelector) ──
  // Cold pages paint a blank white screen first; navigate and wait for the app's
  // ready selector BEFORE the screencast starts so the recording opens on real
  // content. target.url is opened here: a scene with a readySelector must not
  // repeat that goto as its first step.
  if (scene.capture?.readySelector) {
    const readySel = String(scene.capture.readySelector);
    const readyTimeout = Math.max(1000, Math.min(600000, Number(scene.capture.readyTimeoutMs) || 60000));
    const url = String(scene.target?.url || "");
    if (url) {
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: readyTimeout });
      } catch (e) {
        emit({ t: "warn", msg: `capture.readySelector: initial goto failed (${String(e?.message || e).slice(0, 160)})` });
      }
    }
    await page.waitForSelector(readySel, { timeout: readyTimeout });
    const settleMs = Math.max(0, Math.min(10000, Number(scene.capture.settleMs) || 0));
    if (settleMs) await page.waitForTimeout(settleMs);
  }

  // ── capture start (jpeg-stitch) ──
  let screencast = null;
  if (useStitch) {
    const scaleW = Math.round((viewport?.width || 1280) * dsf);
    const scaleH = Math.round((viewport?.height || 720) * dsf);
    screencast = await startScreencast(page, {
      dir: framesDir,
      size: { width: scaleW, height: scaleH },
      quality: Math.max(40, Math.min(100, Number(scene.capture?.quality) || 82)),
      fps: Math.max(10, Math.min(60, Number(scene.capture?.fps) || 30)),
    });
    emit({ t: "capture-start", kind: "jpeg-stitch", size: { width: scaleW, height: scaleH } });
  }

  // ── multi-page capture: follow popups and switch pages explicitly ──
  const resolveSwitchTarget = async (spec) => {
    const all = context.pages().filter((p) => !p.isClosed());
    let candidates = all;
    if (spec.to !== undefined) {
      const to = String(spec.to);
      if (to === "opener") {
        const op = page.opener ? await page.opener().catch(() => null) : null;
        candidates = op && !op.isClosed() ? [op] : [];
      } else if (to === "popup") {
        const kids = [];
        for (const p of all) {
          try { if (await p.opener() === page) kids.push(p); } catch { /* ignore */ }
        }
        candidates = kids;
      } else if (to === "last") {
        candidates = all.slice(-1);
      } else {
        throw new Error(`switch-page: unknown to "${to}" (opener|popup|last)`);
      }
    }
    if (spec.urlContains !== undefined) candidates = candidates.filter((p) => p.url().includes(String(spec.urlContains)));
    if (spec.titleContains !== undefined) {
      const needle = String(spec.titleContains);
      const kept = [];
      for (const p of candidates) { const title = await p.title().catch(() => ""); if (title.includes(needle)) kept.push(p); }
      candidates = kept;
    }
    if (spec.index !== undefined) {
      const picked = all[Number(spec.index)];
      candidates = picked ? candidates.filter((p) => p === picked) : [];
    }
    if (!candidates.length) {
      throw new Error(`switch-page: no page matched ${JSON.stringify(spec)}; open pages: ${all.map((p, i) => `${i}:${p.url()}`).join(", ") || "(none)"}`);
    }
    return candidates[0];
  };
  const switchActivePage = async (next, reason = "manual") => {
    if (!next || next === page) return page;
    if (next.isClosed && next.isClosed()) throw new Error("switch-page: target page is closed");
    const prev = page;
    page = next;
    try { await next.bringToFront(); } catch { /* headless no-op */ }
    try { await next.waitForLoadState("domcontentloaded", { timeout: 8000 }); } catch { /* already loaded or still navigating */ }
    try { const vs = await next.evaluate(() => document.visibilityState); if (vs !== "visible") emit({ t: "warn", msg: `switched page visibilityState=${vs}` }); } catch { /* page navigating */ }
    toolCdpSession = null;
    if (viewport) { try { await next.setViewportSize(viewport); } catch { /* ignore */ } }
    attachDiagnostics(next);
    attachCursor(next);
    await attachRedaction(next, true);
    if (screencast) await screencast.switchPage(next);
    if (aiTools.ctx) aiTools.ctx.page = next;
    watchPageClose(next);
    await ensureCursor(next);
    emit({ t: "page-switch", from: String(prev.url() || "").slice(0, 200), to: String(next.url() || "").slice(0, 200), reason });
    return next;
  };
  const switchPageTarget = async (spec) => {
    const next = await resolveSwitchTarget(spec);
    return switchActivePage(next, "switch-page");
  };
  const closeWatched = new WeakSet();
  let runFinalizing = false;
  const watchPageClose = (p) => {
    if (!p || closeWatched.has(p)) return;
    closeWatched.add(p);
    p.on("close", () => {
      if (p !== page || runFinalizing) return;
      const fallback = context.pages().filter((x) => !x.isClosed()).pop();
      if (fallback) void switchActivePage(fallback, "active-page-closed").catch((e) => emit({ t: "warn", msg: String(e?.message || e) }));
      else emit({ t: "warn", msg: "active page closed and no fallback page remains" });
    });
  };
  watchPageClose(page);

  const sourceIndex = new WeakMap();
  let steps = (Array.isArray(scene.steps) ? scene.steps : []).map((step, i) => { sourceIndex.set(step, i); return step; });
  const dynamicLog = [];
  let mediaAssets = [];
  try { mediaAssets = JSON.parse(readFileSync(join(job.runDir, "media-assets.json"), "utf8")).assets || []; } catch { /* no media */ }
  const clearLiveMedia = async () => {
    if (!mediaOverlayCapture) return;
    try { await page.evaluate(CLEAR_LIVE_MEDIA_FN); } catch { /* page navigating */ }
  };
  const snapshotOverlay = async (step, i) => {
    if (!step.__mediaOverlaySnapshot || check) return;
    try {
      const cue = step.overlay || {};
      const zone = String(cue.placement || scene.overlays?.defaultPlacement || "bottom-center");
      const el = page.locator(`[data-demo-overlay="${zone}"]`).first();
      await el.waitFor({ state: "visible", timeout: 5000 });
      const box = await el.boundingBox();
      if (!box) throw new Error("overlay has no bounding box");
      const x = Math.round(box.x), y = Math.round(box.y);
      const width = Math.max(2, Math.round(box.width)), height = Math.max(2, Math.round(box.height));
      if (cue.animate === true) {
        const ms = Math.max(100, Math.min(5000, Number(cue.animationMs) || 900));
        const fps = Math.max(2, Math.min(20, Number(cue.animationFps) || 10));
        const count = Math.max(2, Math.round((ms / 1000) * fps));
        const frameDir = join(shotsDir, `overlay-${pad2(i)}-frames-${Date.now()}`);
        mkdirSync(frameDir, { recursive: true });
        const started = Date.now();
        for (let n = 0; n < count; n++) {
          await el.screenshot({ path: join(frameDir, `f-${String(n).padStart(3, "0")}.png`), omitBackground: true });
          if (n < count - 1) await controlSleep(Math.max(10, Math.round(1000 / fps)));
        }
        const durationMs = Math.max(100, Date.now() - started);
        const webm = `overlay-${pad2(i)}-${Date.now()}.webm`;
        try {
          await runCmd("ffmpeg", [
            "-y", "-loglevel", "error", "-framerate", String(fps), "-i", join(frameDir, "f-%03d.png"),
            "-vf", `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p`,
            "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "32", "-an", join(shotsDir, webm),
          ], 90000);
          step.__mediaOverlay = { file: webm, x, y, width, height, animated: true, durationMs, fps, frames: count };
          rmSync(frameDir, { recursive: true, force: true });
        } catch (e) {
          const file = `overlay-${pad2(i)}-${Date.now()}.png`;
          copyFileSync(join(frameDir, "f-000.png"), join(shotsDir, file));
          rmSync(frameDir, { recursive: true, force: true });
          step.__mediaOverlay = { file, x, y, width, height };
          emit({ t: "warn", i, msg: `overlay animation encode failed, using first frame: ${String(e?.message || e)}` });
        }
        return;
      }
      const delay = Math.max(0, Math.min(5000, Number(cue.snapshotDelayMs) ?? 220));
      await controlSleep(delay);
      const file = `overlay-${pad2(i)}-${Date.now()}.png`;
      await el.screenshot({ path: join(shotsDir, file), omitBackground: true });
      step.__mediaOverlay = { file, x, y, width, height };
    } catch (e) {
      emit({ t: "warn", i, msg: `overlay snapshot failed: ${String(e?.message || e)}` });
    }
  };

  const until = Number.isInteger(job.until) ? Math.max(-1, Number(job.until)) : null;
  let fatal = null;
  let fixesUsed = 0;
  const maxFixes = Math.max(0, Number(scene.heal?.maxFixes ?? 3));
  const onErrorPolicy = () => String(scene.onError || "abort");

  const doCaption = (frame) => { if (caption) try { caption(frame); } catch { /* best-effort */ } };

  // Eager dynamic steps execute immediately from inside a resolver. They get a
  // synthetic high index so they cannot collide with the scene queue; timeline
  // rows are sorted by tStart, and the returned StepResult carries replay:"skip".
  let eagerSeq = 0;
  let currentDynamicIndex = -1;
  const eagerRecords = [];
  const executeEagerStep = async (rawStep) => {
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) throw new Error("ctx.step: object required");
    const action = String(rawStep.action || "");
    if (!action) throw new Error("ctx.step: action required");
    const index = 10000 + eagerSeq++;
    const step = { ...rawStep, action, origin: "dynamic", executedDuringDemo: true, replay: "skip" };
    let narration = null;
    if (!check && step.narration) {
      const answer = await askServer({ t: "tts-request", id: `eager-${index}`, text: String(step.narration), voice: step.voice }, 120000);
      if (answer.timeout) throw new Error(`ctx.step ${index}: TTS timeout`);
      if (answer.error) throw new Error(`ctx.step ${index}: ${answer.error}`);
      narration = { text: String(step.narration), audio: `/${String(answer.file || "").replace(/^\/+/, "")}`, durMs: Number(answer.durMs) || 0 };
      if (pace) doCaption({ kind: "subtitle", text: narration.text, audio: narration.audio });
    }
    if (!check && hasRedaction) {
      try { await applyRedactPlan(buildRedactPlan(redactRulesForStep(scene, step))); } catch { /* best-effort */ }
    }
    const t0 = nowVideo();
    emit({ t: "step-start", i: index, action, origin: "dynamic", eager: true, narration: narration?.text });
    // Eager steps are resolver-internal: gates are opt-in (`gates: true`) so a
    // resolver keeps full control unless it explicitly wants the check engine.
    const eagerGates = step.gates === true;
    const runEagerGate = (phase) => runStepChecks(page, step, phase, scope, index, shotsDir, {
      cfg: checksCfgFor(step), projectDir: job.projectDir, sharedRoot: job.sharedRoot, mode,
      withPause: (reason, fn) => withCheckPause(phase, step, index, reason, fn),
    });
    try {
      if (eagerGates) {
        const pre = await runEagerGate("pre");
        if (pre.status === "skip") { emit({ t: "step-skip", i: index, action, origin: "dynamic", eager: true, reason: "check" }); return { index, action, skipped: true }; }
      }
      await doStep(step, page, scope, {
        shotsDir, index, pace, paceMs: Math.max(paceMin, 300), defaultTypingDelay: paceTyping, stepStart: performance.now(),
        caption: caption ? doCaption : null,
        interaction: { canPause: !!(screencast && archive), pause: async () => { await screencast.pause(); return Date.now(); }, resume: async (t0) => { await screencast.resume(); videoPausedMs += Date.now() - t0; }, warnUnpausable: archive && !screencast && mode === "record" },
        interactionDefaults: scene.interaction || {}, projectDir: job.projectDir, sharedRoot: job.sharedRoot, switchPage: switchPageTarget, scene, headless, mode,
        liveMediaCapture, mediaBaseUrl, mediaAssets,
      });
      if (eagerGates) {
        const post = await runEagerGate("post");
        if (post.status === "skip") emit({ t: "step-skip", i: index, action, origin: "dynamic", eager: true, reason: "check" });
      }
      if (!check) await ensureCursor();
      const tStart = t0;
      const tEnd = nowVideo();
      let shotFile;
      if (step.action !== "media" && step.shot !== false) {
        shotFile = `eager-${pad2(eagerSeq)}.png`;
        try {
          await page.screenshot({ path: join(shotsDir, shotFile) });
          emit({ t: "shot", i: index, file: shotFile });
        } catch { shotFile = undefined; }
      }
      const rec = { index, sourceIndex: -1, action, tStart, tEnd, shot: shotFile, narration: narration?.text, narrationAudio: narration?.audio, narrationDur: narration?.durMs, resolverIndex: currentDynamicIndex, step: { ...rawStep } };
      eagerRecords.push(rec);
      emit({ t: "step-end", i: index, action, tStart, tEnd, waitMs: 0, shot: shotFile, origin: "dynamic", eager: true, narration: narration?.text, narrationAudio: narration?.audio, narrationDur: narration?.durMs });
      return { index, tStart, tEnd, action, shot: shotFile, narration, origin: "dynamic", executedDuringDemo: true, replay: "skip", step };
    } catch (e) {
      const msg = String(e?.message || e);
      emit({ t: "step-error", i: index, action, error: msg, tStart: nowVideo(), origin: "dynamic", eager: true });
      throw e;
    } finally {
      if (!check && hasRedaction) { try { await applyGlobalRedact(); } catch { /* ignored */ } }
    }
  };

  try {
    // Steps that completed successfully in this run, keyed by id/name. Only scene
    // (static) steps are recorded: dynamic/eager steps are not known at validate
    // time, so a dependency can never point at one.
    const doneIds = new Set();
    for (let i = 0; i < steps.length; i++) {
      await waitIfPaused();
      if (control.jumpTo !== null) {
        const target = Math.max(0, Math.min(steps.length - 1, Number(control.jumpTo)));
        control.jumpTo = null;
        control.skip = false;
        emit({ t: "warn", msg: `live control: jump to step ${target}` });
        i = target - 1;
        continue;
      }
      if (control.skip) {
        control.skip = false;
        emit({ t: "step-skip", i, action: steps[i]?.action || "?", control: true, reason: "control" });
        continue;
      }
      if (until !== null && i > until) {
        emit({ t: "warn", msg: `stopped after step ${until} (dryrun until)` });
        break;
      }
      const step = steps[i];
      // live-with-AI supervision (scene.ai.supervise): before each real step the AI
      // is told what is about to run and checks the page state — pass = fast ack,
      // problems = the AI drives the page via tools to fix, then the step proceeds.
      const superviseMode = String((scene.ai && scene.ai.supervise) || "");
      if (superviseMode && !["goto", "screenshot", "wait", "media", "user-confirm", "script", "ai-decide"].includes(step.action)) {
        try {
          const intent = `${step.action} ${step.selector || ""} ${step.narration || ""}`.trim().slice(0, 200);
          const answer = await askServer({
            t: "decision-request", id: `sup-${i}`, i,
            prompt: `Demo supervision (before step). The recording is about to: ${intent}. Check the CURRENT page state (snapshot provided). If the page is NOT ready for this step, use tools to fix it (close stray drawers/dialogs that block it, open dialogs needed, wait out loading). When ready, reply with exactly: ok`,
            output: "var:__supervise", timeout: 90, onTimeout: "continue",
          }, 150_000);
          const v = String(scope.vars.__supervise || "").toLowerCase();
          if (!v.includes("ok")) emit({ t: "warn", i, msg: `supervise: AI reported not-ready — ${v.slice(0, 120)}` });
        } catch (e) {
          emit({ t: "warn", i, msg: `supervise skipped: ${String(e?.message || e).slice(0, 90)}` });
        }
      }
      if (isStepAlreadyExecuted(step)) {
        emit({ t: "step-skip", i, action: step.action || "?", reason: "replay", origin: step.origin || "dynamic" });
        continue;
      }
      if (!evalWhen(step.when, scope.vars)) {
        emit({ t: "step-skip", i, when: step.when || "", sourceIndex: sourceIndex.get(step) ?? undefined });
        continue;
      }
      if (Array.isArray(step.dependsOn) && step.dependsOn.length > 0 && (sourceIndex.get(step) ?? -1) >= 0) {
        const missing = missingDependencies(step.dependsOn, doneIds);
        if (missing.length) {
          if (mode === "live") {
            emit({ t: "warn", i, msg: `dependency not met: ${missing.join(", ")} (live: continuing)` });
            const status = `⚠ 依赖未满足：${missing.join(", ")}`;
            try { caption?.({ kind: "status", text: status, mark: "⚠" }); } catch { /* caption is best-effort */ }
          } else {
            emit({ t: "step-skip", i, action: step.action, reason: "dependency", missing, sourceIndex: sourceIndex.get(step) ?? undefined });
            continue;
          }
        }
      }
      if (check && step.action === "script" && step.check === "skip") {
        emit({ t: "step-skip", i, action: "script", reason: "check-skip" });
        continue;
      }
      const sourceStepIndex = sourceIndex.get(step) ?? -1;
      if (step.action === "dynamic") {
        try {
          currentDynamicIndex = i;
          const generated = await runDynamicResolver(step, page, scope, {
            index: i, shotsDir, projectDir: job.projectDir, sharedRoot: job.sharedRoot, scene, mode,
          }, executeEagerStep);
          currentDynamicIndex = -1;
          if (!check) {
            for (const [j, g] of generated.entries()) {
              if (!g.narration) continue;
              const answer = await askServer({ t: "tts-request", id: `dyn-${i}-${j}`, text: String(g.narration), voice: g.voice }, 120000);
              if (answer.timeout) throw new Error(`dynamic step ${j}: TTS timeout`);
              if (answer.error) throw new Error(`dynamic step ${j}: ${answer.error}`);
              dynamicNarr.set(g, { text: String(g.narration), audio: `/${String(answer.file || "").replace(/^\/+/, "")}`, durMs: Number(answer.durMs) || 0 });
            }
          }
          if (!check && mode === "live" && dynamicNarrationPolicy === "preempt" && generated.some((g) => g.narration)) {
            // Stop the currently playing subtitle audio as soon as the resolver hands
            // back narrated steps; TTS runs next, then the first generated step speaks.
            caption?.({ kind: "status", text: "🧩 生成动态旁白…", mark: "🧩", stopAudio: true });
          }
          if (mediaOverlayCapture) {
            for (const [j, g] of generated.entries()) {
              if (g.action !== "media") continue;
              const assetIndex = 100000 + i * 100 + j;
              const answer = await askServer({ t: "media-request", id: `dyn-media-${i}-${j}`, index: assetIndex, step: g }, 120000);
              if (answer.timeout) { emit({ t: "warn", i, msg: `dynamic media ${j}: prefetch timeout` }); continue; }
              if (answer.error || !answer.asset?.file) { emit({ t: "warn", i, msg: `dynamic media ${j}: ${answer.error || "no asset"}` }); continue; }
              g.__mediaIndex = assetIndex;
              mediaAssets.push(answer.asset);
            }
          }
          steps.splice(i + 1, 0, ...generated);
          const planSteps = generated.map((g) => {
            const copy = { ...g };
            delete copy.__mediaIndex;
            delete copy.__mediaCaptured;
            return copy;
          });
          dynamicLog.push({ index: i, module: step.module, entry: step.entry || "run", count: generated.length, actions: generated.map((g) => g.action), steps: planSteps });
          emit({ t: "dynamic-steps", i, count: generated.length, actions: generated.map((g) => g.action) });
        } catch (e) {
          emit({ t: "step-error", i, action: "dynamic", error: String(e?.message || e), tStart: nowVideo() });
          if (onErrorPolicy() === "skip") { emit({ t: "warn", msg: `dynamic step ${i} failed, skipped` }); continue; }
          fatal = `dynamic step ${i} failed: ${String(e?.message || e)}`;
          break;
        }
        continue;
      }
      if (!check && mediaOverlayCapture) await clearLiveMedia();
      const narration = sourceStepIndex >= 0 ? narr.get(sourceStepIndex) : dynamicNarr.get(step);
      emit({ t: "step-start", i, action: step.action, sourceIndex: sourceStepIndex >= 0 ? sourceStepIndex : undefined, origin: sourceStepIndex >= 0 ? "scene" : "dynamic" });
      if (!check && hasRedaction) await applyStepRedact(step);
      const narrationAudio = narration?.audio || (narration && sourceStepIndex >= 0 ? `/narration-${pad2(sourceStepIndex)}.mp3` : null);
      if (pace) doCaption({ kind: "subtitle", text: narration?.text || "", audio: narrationAudio });
      const s = performance.now();
      // Pausable check gates inside this step advance videoPausedMs; tStart must use the
      // video time captured at the real step start (not recomputed after own pauses).
      const stepStartVideo = toVideo(s);
      const logicalAtStepStart = logicalPausedMs;
      // pre/post pace delays; the narration is overlaid from tStart, so the step must
      // stay on screen for at least narrationDur + postMs (strategy-A alignment)
      const preMs = pacePre + Math.max(0, Number(step.pace?.preMs) || 0);
      const postMs = pacePost + Math.max(0, Number(step.pace?.postMs) || 0);
      const narrationDur = narration?.durMs || 0;
      const mediaMs = step.action === "media" ? Math.max(0, Math.min(600000, Number(step.durationMs) || 0)) : 0;
      // total on-screen budget: minimum per step AND scaled narration + post holds + media duration
      const paceMs = pace ? Math.max(paceMin, preMs + narrationDur * paceScale + postMs, mediaMs) : 0;
      if (preMs) await controlSleep(preMs);
      if (control.skip || control.jumpTo !== null) {
        control.skip = false;
        emit({ t: "step-skip", i, action: step.action, control: true, reason: "control" });
        if (!check && hasRedaction) await applyGlobalRedact();
        continue;
      }
      // overlays are presentation-only and narration starts at step start → show before
      // the action (except goto: navigation would wipe the injected DOM). Effects and
      // camera need the post-action layout, so they stay after the action.
      if (!check && step.overlay && step.action !== "goto" && (step.action !== "media" || step.__mediaCaptured || step.__mediaOverlaySnapshot)) {
        await showOverlay(page, step.overlay, scene, scope, paceMs, narr.size > 0).catch((e) => emit({ t: "warn", i, msg: `overlay failed: ${e?.message || e}` }));
        if (step.__mediaOverlaySnapshot) await snapshotOverlay(step, i);
      }
      try {
        // Phase-aware retry loop: pre-gate → action → post-gate. A failure in any
        // phase may enter ai-fix; after a fix the loop resumes at the failed phase
        // (a post-gate failure never re-runs the action).
        let phase = "pre";
        let stepSkipped = false;
        for (let attempt = 0; ; attempt++) {
          try {
            if (phase === "pre") {
              const pre = await runStepChecks(page, step, "pre", scope, i, shotsDir, {
                cfg: checksCfgFor(step), projectDir: job.projectDir, sharedRoot: job.sharedRoot, mode,
                withPause: (reason, fn) => withCheckPause("pre", step, i, reason, fn),
              });
              if (pre.status === "skip") { stepSkipped = true; break; }
              phase = "action";
            }
            if (phase === "action") {
              const followPopup = step.action === "click" && (step.followPopup !== undefined ? !!step.followPopup : !!scene.capture?.followPopup);
              const popupWait = followPopup ? context.waitForEvent("page", { timeout: 3000 }).catch(() => null) : null;
              await doStep(step, page, scope, {
              shotsDir, index: i, pace, paceMs, defaultTypingDelay: paceTyping, stepStart: s,
              caption: caption ? doCaption : null,
              interaction: { canPause: !!(screencast && archive), pause: async () => { await screencast.pause(); return Date.now(); }, resume: async (t0) => { await screencast.resume(); videoPausedMs += Date.now() - t0; }, warnUnpausable: archive && !screencast && mode === "record" },
              interactionDefaults: scene.interaction || {},
              projectDir: job.projectDir,
              sharedRoot: job.sharedRoot,
              switchPage: switchPageTarget,
              scene,
              headless,
              mode,
              liveMediaCapture,
              mediaOverlayCapture,
              mediaBaseUrl,
              mediaAssets,
            });
              if (popupWait) {
                const popup = await Promise.race([popupWait, new Promise((r) => setTimeout(() => r(null), 1500))]);
                if (popup && !popup.isClosed()) await switchActivePage(popup, "popup");
              }
              if (!check && hasRedaction) await applyStepRedact(step);
              phase = "post";
            }
            if (phase === "post") {
              const post = await runStepChecks(page, step, "post", scope, i, shotsDir, {
                cfg: checksCfgFor(step), projectDir: job.projectDir, sharedRoot: job.sharedRoot, mode,
                withPause: (reason, fn) => withCheckPause("post", step, i, reason, fn),
              });
              if (post.status === "skip") { stepSkipped = true; break; }
              break;
            }
          } catch (e) {
            const msg = String(e?.message || e).split("\n")[0];
            const failedPhase = e?.checkPhase || null;
            const cfg = checksCfgFor(step);
            const canFix = (onErrorPolicy() === "ai-fix" || (failedPhase !== null && cfg.aiFix))
              && (failedPhase !== null || step.action !== "script") && attempt < maxFixes && job.scene;
            if (!canFix) throw e;
            fixesUsed++;
            doCaption({ kind: "status", text: `🛠 自愈中（第 ${fixesUsed}/${maxFixes} 次）…`, mark: "🛠" });
            const evidence = await captureEvidence(page, shotsDir, `fix-${pad2(i)}`);
            const answer = await withCheckPause("fix", step, i, "ai-fix", () => askServer({
              t: "fix-request", i, id: `fix-${i}-${attempt}`,
              action: step.action, error: msg, step: { ...step },
              check: failedPhase ? { phase: failedPhase, item: e.checkResult?.item || null, results: e.checkResult?.results || [], message: msg } : null,
              shot: evidence.shot, dom: evidence.dom,
              vars: { ...scope.vars }, attempt: fixesUsed,
            }, 120_000));
            if (answer.timeout || answer.error || !answer.patch || !Object.keys(answer.patch || {}).length) {
              throw new Error(`${msg} (ai-fix ${answer.timeout ? "timeout" : answer.error || "no usable patch"})`);
            }
            const applied = applyPatch(step, answer.patch);
            emit({ t: "fix-applied", i, patch: applied, attempt: fixesUsed, phase: failedPhase });
            doCaption({ kind: "status", text: "▶ 已修复，继续", mark: "▶" });
            // Resume at the failed phase: a post-gate fix must not repeat the action.
            phase = failedPhase === "post" ? "post" : "pre";
          }
        }
        if (stepSkipped) {
          if (!check && hasRedaction) await applyGlobalRedact();
          continue;
        }
        // global settle: let the UI animation land before the narration hold/presentation
        if (pace && paceSettle) await controlSleep(paceSettle);
        await waitIfPaused();
        if (control.skip || control.jumpTo !== null) {
          control.skip = false;
          emit({ t: "step-skip", i, action: step.action, control: true, reason: "control" });
          if (!check && hasRedaction) await applyGlobalRedact();
          continue;
        }
        // keep the compositor producing frames during static stretches (video capture;
        // jpeg-stitch holds the last frame via concat durations and needs no tick)
        if (!useStitch) await page.evaluate(TICK_FN).catch(() => {});
        if (!check) await ensureCursor();
        // presentation layer: overlay + effects appear with the step, sized to narration
        const remaining = () => Math.max(0, paceMs - Math.max(0, nowVideo() - stepStartVideo - (logicalPausedMs - logicalAtStepStart)));
        if (!check && step.overlay && (step.action !== "media" || step.__mediaCaptured || step.__mediaOverlaySnapshot)) {
          // goto always wipes the DOM; other actions may navigate too (link clicks) —
          // re-show only when the overlay actually disappeared
          const zone = String(step.overlay.placement || scene.overlays?.defaultPlacement || "bottom-center");
          const present = step.action === "goto" ? false : await page.evaluate((z) => !!document.querySelector(`[data-demo-overlay="${z}"]`), zone).catch(() => false);
          if (!present) {
            await showOverlay(page, step.overlay, scene, scope, remaining(), narr.size > 0).catch((e) => emit({ t: "warn", i, msg: `overlay failed: ${e?.message || e}` }));
          }
          if (step.__mediaOverlaySnapshot) await snapshotOverlay(step, i);
        }
        if (!check && step.action !== "media" && Array.isArray(step.fx)) {
          for (const fx of step.fx) await applyFx(page, fx, scope, remaining()).catch((e) => emit({ t: "warn", i, msg: `fx failed: ${e?.message || e}` }));
        }
        if (check && step.annotate && step.action !== "media") {
          await probeAnnotate(page, step, scope, i).catch((e) => emit({ t: "warn", i, msg: `annotate probe failed: ${e?.message || e}` }));
        }
        if (!check && step.action !== "media" && step.annotate) {
          await applyAnnotate(page, step, scope, i, remaining()).catch((e) => emit({ t: "warn", i, msg: `annotate failed: ${e?.message || e}` }));
        }
        if (!check && step.action !== "media" && step.camera) {
          await cameraMark(page, step, scope, i, stepStartVideo, remaining()).catch((e) => emit({ t: "warn", i, msg: `camera failed: ${e?.message || e}` }));
        }
      } catch (e) {
        const msg = String(e?.message || e).split("\n")[0];
        try {
          await page.screenshot({ path: join(shotsDir, `step-${pad2(i)}-err.png`) });
          emit({ t: "shot", i, file: `step-${pad2(i)}-err.png` });
        } catch { /* best-effort diagnostics */ }
        emit({ t: "step-error", i, action: step.action, error: msg, tStart: nowVideo() });
        if (!check && mediaOverlayCapture) await clearLiveMedia();
        const policy = onErrorPolicy();
        if (policy === "skip") {
          emit({ t: "warn", msg: `step ${i} failed, skipped (onError=skip)` });
          if (!check && hasRedaction) await applyGlobalRedact();
          continue;
        }
        fatal = `step ${i} (${step.action}) failed: ${msg}`;
        if (!check && hasRedaction) await applyGlobalRedact();
        break;
      }
      const acted = performance.now();
      // pacing: screen stays on the step for its whole budget (minimum + narration + post)
      let waitMs = 0;
      if (pace) {
        const elapsedVideo = Math.max(0, nowVideo() - stepStartVideo - (logicalPausedMs - logicalAtStepStart));
        waitMs = stepHoldMs({ preMs: 0, narrationDurMs: 0, postMs: 0, minStepMs: paceMs, elapsedMs: elapsedVideo });
        if (waitMs > 0) await controlSleep(waitMs);
        if (control.skip || control.jumpTo !== null) {
          control.skip = false;
          emit({ t: "step-skip", i, action: step.action, control: true, reason: "control" });
          if (!check && hasRedaction) await applyGlobalRedact();
          continue;
        }
      }
      void acted;
      const tStart = stepStartVideo;
      const tEnd = nowVideo();
      let shotFile;
      if (pace && step.action !== "media" && step.shot !== false) {
        const name = `step-${pad2(i)}`;
        try {
          await page.screenshot({ path: join(shotsDir, `${name}.png`) });
          shotFile = `${name}.png`;
          emit({ t: "shot", i, file: shotFile });
        } catch (e) { emit({ t: "warn", i, msg: `screenshot failed: ${e?.message || e}` }); }
      }
      emit({ t: "step-end", i, action: step.action, tStart, tEnd, waitMs, shot: shotFile, sourceIndex: sourceStepIndex >= 0 ? sourceStepIndex : undefined, origin: sourceStepIndex >= 0 ? "scene" : "dynamic", narration: narration?.text, narrationAudio: narration?.audio || (narration && sourceStepIndex >= 0 ? `narration-${pad2(sourceStepIndex)}.mp3` : undefined), narrationDur: narration?.durMs, mediaIndex: step.__mediaIndex, mediaVolume: step.audioVolume, mediaCaptured: step.__mediaCaptured === true, mediaOverlay: step.__mediaOverlay, mediaConfig: step.action === "media" ? { kind: step.kind || "image", fit: step.fit, background: step.background, loop: step.loop, trimStartMs: step.trimStartMs, audioVolume: step.audioVolume, subtitle: step.subtitle || null } : undefined });
      if (sourceStepIndex >= 0) {
        for (const key of [step.id, step.name]) {
          const ref = typeof key === "string" ? key.trim() : "";
          if (ref) doneIds.add(ref);
        }
      }
      if (!check && hasRedaction) await applyGlobalRedact();
      if (!check && mediaOverlayCapture) await clearLiveMedia();
    }
  } catch (e) {
    fatal = String(e?.message || e);
  }
  if (!check && mediaOverlayCapture) await clearLiveMedia();

  // stop the repaint tick: no frames during close → the video ends right after the
  // last screenshot instead of trailing ~1s past the timeline (drift warning source)
  await page.evaluate(STOP_TICK_FN).catch(() => {});
  const runEndMs = nowVideo();
  if (dynamicLog.length) {
    try { writeFileSync(join(job.runDir, "resolved-steps.json"), JSON.stringify({ version: 1, resolvers: dynamicLog, eager: eagerRecords, steps: steps.map((st) => { const copy = { ...st }; delete copy.__mediaIndex; delete copy.__mediaCaptured; return copy; }) }, null, 2), "utf8"); } catch { /* best-effort */ }
  }
  // Logical pauses (capture could not be paused): segments the editor should deduct.
  if (captureGaps.length) {
    try {
      writeFileSync(join(job.runDir, "capture-gaps.json"), JSON.stringify({
        version: 1,
        note: "Capture was not pausable during these windows (check/fix waits). Deduct them when editing; the timeline is intentionally not shifted.",
        gaps: captureGaps,
      }, null, 2), "utf8");
    } catch { /* diagnostics only */ }
  }
  emit({ t: "run-end", totalMs: runEndMs, fatal: fatal || null, fixesUsed, captureGaps: captureGaps.length || undefined });

  // ── capture stop + artifacts ──
  let videoFile = null;
  if (screencast) {
    try {
      const manifest = await screencast.stop(wallOriginMs);
      emit({ t: "frames", dir: "frames", count: manifest.frames.length, paintSpanMs: manifest.paintSpanMs, leadMs: manifest.leadMs, runEndMs });
      if (manifest.frames.length === 0) {
        if (!fatal) fatal = "jpeg-stitch captured 0 frames (page never painted?)";
        emit({ t: "fatal", error: fatal });
      }
    } catch (e) {
      if (!fatal) fatal = `screencast stop failed: ${e?.message || e}`;
      emit({ t: "warn", msg: String(e?.message || e) });
    }
  } else if (archive) {
    try {
      const v = firstPage.video();
      await context.close();
      const p = await v.path();
      if (p && existsSync(p)) {
        const dest = join(job.runDir, "raw.webm");
        renameSync(p, dest);
        videoFile = "raw.webm";
      } else {
        emit({ t: "warn", msg: "video file missing after context close" });
      }
    } catch (e) {
      emit({ t: "warn", msg: `video finalize failed: ${e?.message || e}` });
    }
  }
  runFinalizing = true;
  if (!screencast) await context.close().catch(() => {});
  else {
    // jpeg-stitch: the frames are already on disk; close the page but keep the dir
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
  emit({ t: "video", file: videoFile || (screencast ? "frames" : null) });
  await browser.close().catch(() => {});
  if (captionBrowser) { await captionBrowser.close().catch(() => {}); }
  // ── cleanup phase (scene.setup): postComplete script → stop services → delete junk files.
  // Runs after capture is finalized on both success and fatal paths; failures warn only.
  if (envSetup) await cleanupEnvironment(envSetup, { emit });
  if (fatal) { emit({ t: "fatal", error: fatal }); process.exitCode = 1; }
  emit({ t: "done" });
  // explicit exit: the stdin readline interface would otherwise hold the event loop
  // open forever, and the server would never see the close (pipeline never finishes)
  process.exit(fatal ? 1 : 0);
}
