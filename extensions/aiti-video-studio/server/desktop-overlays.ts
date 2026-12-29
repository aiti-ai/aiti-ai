/**
 * desktop-overlays — burn simple text overlays onto a desktop recording.
 *
 * Browser surfaces get overlays from the page (and capture them as pixels). Desktop
 * steps have no DOM, so this pass renders the supported text overlay types with
 * ffmpeg drawtext after window/browser/media assembly and before final compose.
 *
 * Supported: lower-third/callout/badge/headline-card text, local image-card
 * images (optional alpha fade), arrow labels, and complex HTML blocks/custom frames
 * rendered through the same overlayHtml() templates as browser surfaces.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnP } from "./tools.ts";
import { resolveProjectReadPath } from "./shared-root.ts";
import { renderHtmlFrame, renderOverlayFrame, renderOverlayFrames, overlayFrameName } from "./overlay-render.ts";
import { annotatePageHtml, atToBox, normalizeAnnotate, planAnnotateLayout, rectToBox } from "../runner/annotate.mjs";

export interface DesktopOverlayArgs {
  ffmpegBin: string;
  runDir: string;
  videoFile: string;
  videoDurationMs: number;
  width: number;
  height: number;
  fps: number;
  timeline: {
    leadMs?: number;
    steps: Array<{ index: number; sourceIndex?: number; tStart?: number; tEnd?: number; action?: string }>;
  };
  sceneSteps: Array<Record<string, any>>;
  /** Project root for resolving local image-card assets. */
  projectDir?: string;
  /** Resolved job browser (executablePath) for HTML overlay frames. */
  browser?: { executablePath?: string };
  fontName?: string;
  onLog?: (msg: string) => void;
}

export interface DesktopOverlayResult { file: string; durationMs: number; count: number; supported: string[] }

const TEXT_TYPES = new Set(["lower-third", "callout", "badge", "headline-card", "arrow"]);
const IMAGE_TYPES = new Set(["image-card"]);
const BLOCK_TYPES = new Set(["block"]);

function escapeFilterPath(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

/** Commas/colons inside drawtext expressions are filtergraph separators unless escaped. */
function escapeExpr(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/,/g, "\\,").replace(/:/g, "\\:");
}

function overlayText(cue: Record<string, any>): string {
  if (cue.type === "arrow") {
    const glyph: Record<string, string> = { right: "→", left: "←", up: "↑", down: "↓", "up-right": "↗", "up-left": "↖", "down-right": "↘", "down-left": "↙" };
    return [glyph[String(cue.direction || "right")] || "→", cue.label].filter((x) => typeof x === "string" && x.trim()).join(" ");
  }
  if (cue.type === "headline-card") {
    return [cue.kicker, cue.title, cue.body].filter((x) => typeof x === "string" && x.trim()).join("\n");
  }
  return String(cue.text || cue.title || cue.body || "").trim();
}

export async function buildDesktopOverlayProgram(args: DesktopOverlayArgs): Promise<DesktopOverlayResult | null> {
  const lead = Number(args.timeline.leadMs) || 0;
  const rows = args.timeline.steps || [];
  // Steps already rendered in real time by the annotation widget must not be burned again.
  const widgetSteps = new Set<number>();
  try {
    const j = JSON.parse(readFileSync(join(args.runDir, "annotate-widget.json"), "utf8"));
    if (Array.isArray(j?.steps)) for (const n of j.steps) if (Number.isInteger(Number(n))) widgetSteps.add(Number(n));
  } catch { /* no widget annotations in this run */ }
  const cues: Array<{ st: number; en: number; text?: string; image?: string; frame?: string; frames?: string[]; frameSpanMs?: number; type: string; cue: Record<string, any>; i: number }> = [];
  const unsupported: string[] = [];
  for (const row of rows) {
    if (String(row.action || "").startsWith("browser-")) continue;
    const src = Number.isInteger(row.sourceIndex) ? Number(row.sourceIndex) : Number(row.index);
    const step = args.sceneSteps[src] || {};
    const rowSt = Math.max(0, (Number(row.tStart) || 0) + lead) / 1000;
    const rowEn = Math.max(rowSt + 0.1, (Number(row.tEnd) || 0) + lead) / 1000;
    // Annotation layer: desktop has no DOM, so only rect/at anchors are drawable.
    // The frame is a transparent full-frame PNG rendered from the shared HTML.
    if (step.annotate && step.action !== "media" && !widgetSteps.has(src)) {
      const ann = normalizeAnnotate(step.annotate);
      for (const w of ann.warnings) args.onLog?.(`desktop annotate: ${w}`);
      for (const e of ann.errors) args.onLog?.(`desktop annotate: ${e}`);
      const marks: Array<Record<string, any>> = [];
      for (const m of ann.config.marks) {
        const box = m.rect ? rectToBox(m.rect) : m.at ? atToBox(m.at, { width: args.width, height: args.height }) : null;
        if (!box) { args.onLog?.(`desktop annotate: mark ${m.n} skipped (selector needs a DOM; use rect/at)`); continue; }
        marks.push({ ...m, box, label: m.label });
      }
      if (marks.length) {
        const layout = planAnnotateLayout({
          marks, viewport: { width: args.width, height: args.height },
          legend: ann.config.legend, summary: ann.config.summary, style: ann.config.style,
        });
        for (const w of layout.warnings) args.onLog?.(`desktop annotate: ${w}`);
        const html = annotatePageHtml({ layout, style: ann.config.style, width: args.width, height: args.height });
        const frame = join(args.runDir, `desktop-annotate-${cues.length}.png`);
        const ok = await renderHtmlFrame({ html, width: args.width, height: args.height, outFile: frame, waitMs: 80, executablePath: args.browser?.executablePath });
        if (ok) {
          const en = Math.max(rowEn, rowSt + (Number(ann.config.ms) || 0) / 1000);
          const fade = Math.max(0, Number(ann.config.style.fadeInMs) || 0);
          cues.push({ st: rowSt, en, frame, type: "annotation", cue: { animate: fade > 0, animationMs: fade }, i: cues.length });
        } else unsupported.push("annotate:render failed");
      }
    }
    const cue = step.overlay && typeof step.overlay === "object" ? step.overlay as Record<string, any> : null;
    if (!cue) continue;
    const type = String(cue.type || "");
    if (IMAGE_TYPES.has(type)) {
      const src = String(cue.src || "").trim();
      if (!src) { unsupported.push(`${type}:missing src`); continue; }
      let image = src.startsWith("/") ? src : (resolveProjectReadPath(args.projectDir || "", src) ?? join(args.projectDir || args.runDir, src));
      if (/^https?:/i.test(src)) {
        // Remote image-card: fetch into the run dir (disposable) with a hard size cap.
        try {
          const r = await fetch(src, { signal: AbortSignal.timeout(20_000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > 20 * 1024 * 1024) throw new Error(`oversize ${buf.length}`);
          const ext = (src.match(/\.[A-Za-z0-9]{2,5}(?:[?#]|$)/)?.[0] || ".img").replace(/[?#].*$/, "");
          image = join(args.runDir, `desktop-overlay-remote-${cues.length}${ext}`);
          writeFileSync(image, buf);
        } catch (e) {
          unsupported.push(`${type}:remote ${String((e as Error).message || e)}`);
          continue;
        }
      }
      if (!existsSync(image)) { unsupported.push(`${type}:missing ${src}`); continue; }
      const st = Math.max(0, (Number(row.tStart) || 0) + lead) / 1000;
      const en = Math.max(st + 0.1, (Number(row.tEnd) || 0) + lead) / 1000;
      cues.push({ st, en, image, type, cue, i: cues.length });
      continue;
    }
    if (BLOCK_TYPES.has(type)) {
      const st = Math.max(0, (Number(row.tStart) || 0) + lead) / 1000;
      const en = Math.max(st + 0.1, (Number(row.tEnd) || 0) + lead) / 1000;
      if (cue.animate === true) {
        const span = Math.max(100, Math.min(5000, Number(cue.animationMs) || 900));
        const frames = await renderOverlayFrames({
          cue, width: args.width, height: args.height, outDir: args.runDir,
          prefix: `desktop-overlay-anim-${cues.length}`,
          durationMs: span, fps: Number(cue.animationFps) || 10,
          placement: String(cue.placement || "bottom-center"),
          executablePath: args.browser?.executablePath,
        });
        if (!frames.length) { unsupported.push(`${type}:animation failed`); continue; }
        cues.push({ st, en, frames, frameSpanMs: span, type, cue, i: cues.length });
        continue;
      }
      const frame = overlayFrameName(args.runDir, cues.length);
      const ok = await renderOverlayFrame({
        cue, width: args.width, height: args.height, outFile: frame,
        placement: String(cue.placement || "bottom-center"),
        theme: cue.theme === "light" ? "light" : "dark",
        executablePath: args.browser?.executablePath,
      });
      if (!ok) { unsupported.push(`${type}:render failed`); continue; }
      cues.push({ st, en, frame, type, cue, i: cues.length });
      continue;
    }
    if (!TEXT_TYPES.has(type)) { unsupported.push(type || "unknown"); continue; }
    const text = overlayText(cue);
    if (!text) continue;
    const st = Math.max(0, (Number(row.tStart) || 0) + lead) / 1000;
    const en = Math.max(st + 0.1, (Number(row.tEnd) || 0) + lead) / 1000;
    cues.push({ st, en, text, type, cue, i: cues.length });
  }
  // A long annotation (annotate.ms) may span steps; a later annotation takes over.
  const annCues = cues.filter((c) => c.type === "annotation").sort((a, b) => a.st - b.st);
  for (let k = 1; k < annCues.length; k++) {
    if (annCues[k - 1].en > annCues[k].st) annCues[k - 1].en = annCues[k].st;
  }
  if (!cues.length) {
    if (unsupported.length) args.onLog?.(`desktop overlays: skipped unsupported ${[...new Set(unsupported)].join(", ")}`);
    return null;
  }
  const inputs: string[] = ["-i", join(args.runDir, args.videoFile)];
  const filters: string[] = [];
  let base = "0:v";
  let inputIndex = 1;
  for (const c of cues) {
    const label = `v${inputIndex}`;
    if (c.frames?.length) {
      // Animated block/custom HTML: one transparent PNG frame at a time; the
      // final frame holds until the step ends.
      const step = Math.max(0.04, (Number(c.frameSpanMs) || 900) / 1000 / c.frames.length);
      for (let fi = 0; fi < c.frames.length; fi++) {
        const fs = c.st + fi * step;
        const fe = fi === c.frames.length - 1 ? c.en : fs + step;
        const flabel = `anim${inputIndex}`;
        inputs.push("-loop", "1", "-i", join(args.runDir, c.frames[fi]));
        filters.push(`[${inputIndex}:v]format=rgba[${flabel}]`);
        const outLabel = fi === c.frames.length - 1 ? label : `tmp${inputIndex}`;
        filters.push(`[${base}][${flabel}]overlay=0:0:enable='between(t,${fs.toFixed(3)},${fe.toFixed(3)})'[${outLabel}]`);
        base = outLabel;
        inputIndex++;
      }
      continue;
    }
    if (c.image || c.frame) {
      const src = c.image || c.frame!;
      inputs.push("-loop", "1", "-i", src);
      const d = Math.max(0.05, Math.min(2, (Number(c.cue.animationMs) || 300) / 1000));
      const animate = c.cue.animate === true;
      const imgFilters = c.frame ? [`[${inputIndex}:v]format=rgba`] : [`[${inputIndex}:v]scale=480:-1:force_original_aspect_ratio=decrease`, "format=rgba"];
      if (animate) imgFilters.push(`setpts=PTS-STARTPTS+${c.st.toFixed(3)}/TB`, `fade=t=in:st=${c.st.toFixed(3)}:d=${d.toFixed(3)}:alpha=1`, `fade=t=out:st=${Math.max(c.st, c.en - d).toFixed(3)}:d=${d.toFixed(3)}:alpha=1`);
      filters.push(`${imgFilters.join(",")}[img${inputIndex}]`);
      filters.push(`[${base}][img${inputIndex}]overlay=x=${c.frame ? 0 : "W-w-40"}:y=${c.frame ? 0 : "H-h-40"}:enable='between(t,${c.st.toFixed(3)},${c.en.toFixed(3)})'[${label}]`);
    } else {
      const file = join(args.runDir, `desktop-overlay-${c.i}.txt`);
      writeFileSync(file, c.text || "", "utf8");
      const d = Math.max(0.05, Math.min(2, (Number(c.cue.animationMs) || 300) / 1000));
      const animate = c.cue.animate === true;
      const size = Math.max(16, Math.min(200, Number(c.cue.size) || (c.type === "headline-card" ? 42 : c.type === "badge" ? 22 : c.type === "arrow" ? 72 : 28)));
      const pos: Record<string, [string, string]> = {
        "lower-third": ["64", `h-text_h-${Math.round(args.height * 0.12)}`],
        callout: [`w-tw-${Math.round(args.width * 0.06)}`, String(Math.round(args.height * 0.1))],
        badge: [String(Math.round(args.width * 0.03)), String(Math.round(args.height * 0.04))],
        "headline-card": ["(w-tw)/2", "(h-th)/2"],
        arrow: ["(w-tw)/2", "(h-th)/2"],
      };
      let [x, y] = pos[c.type] || pos["lower-third"];
      if (animate && (c.type === "lower-third" || c.type === "callout" || c.type === "badge")) {
        y = `${y}+if(lt(t,${c.st.toFixed(3)}+${d.toFixed(3)}), (1-(t-${c.st.toFixed(3)})/${d.toFixed(3)})*24, 0)`;
      }
      const alpha = animate
        ? `if(lt(t,${c.st.toFixed(3)}+${d.toFixed(3)}),(t-${c.st.toFixed(3)})/${d.toFixed(3)},if(gt(t,${c.en.toFixed(3)}-${d.toFixed(3)}),(${c.en.toFixed(3)}-t)/${d.toFixed(3)},1))`
        : "1";
      const alphaExpr = `clip(${alpha},0,1)`;
      const font = args.fontName || "Noto Sans CJK SC";
      filters.push(`[${base}]drawtext=textfile='${escapeFilterPath(file)}':font='${font.replace(/'/g, "\\'")}':fontsize=${size}:fontcolor=white:box=1:boxcolor=black@0.58:boxborderw=12:x=${escapeExpr(x)}:y=${escapeExpr(y)}:alpha='${escapeExpr(alphaExpr)}':enable='between(t,${c.st.toFixed(3)},${c.en.toFixed(3)})'[${label}]`);
    }
    base = label;
    inputIndex++;
  }
  filters.push(`[${base}]null[vout]`);
  const out = "desktop-overlay.mp4";
  args.onLog?.(`desktop overlays: ${cues.length} cue(s)${unsupported.length ? `, skipped ${[...new Set(unsupported)].join(", ")}` : ""}`);
  const r = await spawnP(args.ffmpegBin, [
    "-y", "-loglevel", "error", ...inputs, "-filter_complex", filters.join(";"), "-map", "[vout]",
    "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-t", (args.videoDurationMs / 1000).toFixed(3), out,
  ], { cwd: args.runDir, timeoutMs: 30 * 60_000 });
  if (r.code !== 0) throw new Error(`desktop overlay program failed (code ${r.code}): ${r.stderr.slice(-2000)}`);
  if (!existsSync(join(args.runDir, out))) throw new Error("desktop overlay program produced no output");
  return { file: out, durationMs: args.videoDurationMs, count: cues.length, supported: [...new Set(cues.map((c) => c.type))] };
}
