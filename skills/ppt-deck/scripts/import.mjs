#!/usr/bin/env node
/**
 * import.mjs - PPTX -> editable HTML deck (the reverse direction).
 *
 * Uses the existing renderer @jvmr/pptx-to-html (OOXML -> absolutely positioned
 * HTML with inline styles, text/tables/charts/images) with jsdom as the DOM
 * parser required in Node. No PPTX parsing is implemented here.
 *
 * The output is a normal deck for this toolkit: every slide is a `.slide`
 * element whose size is the PPTX native size in px (e.g. 960x540 for 10x5.625in
 * at 96dpi). export.mjs detects that size automatically, so a PPTX can go
 * PPTX -> HTML -> PPTX without touching the conversion pipeline.
 *
 * Usage:
 *   node scripts/import.mjs deck.pptx [-o deck.html] [--json]
 */
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { JSDOM } from "jsdom";
import JSZip from "jszip";
import { pptxToHtml } from "@jvmr/pptx-to-html";
// pptxtojson has no usable CJS/ESM root export (UMD exports nothing); its ESM build is the entry.
import { parse as parsePptxJson } from "pptxtojson/dist/index.js";
import { parseArgs, withExt, pptxFillToCss } from "./lib.mjs";
import { deckMarkerLine, deckAiHintBlock } from "./deck-header.mjs";
import { renderSlide, slideSupported, collectImageRefBoxes, slideHasFill } from "./render-slides.mjs";
import sharp from "sharp";

const __t0 = Date.now();
const __dbg = (label) => { if (process.env.PPT_DECK_DEBUG) console.error(`[ppt-deck] ${label}: ${Date.now() - __t0}ms`); };

const args = parseArgs(process.argv.slice(2), { booleans: ["json"], aliases: { o: "output" } });
const input = args._[0];
if (!input) {
  console.error("usage: node scripts/import.mjs <deck.pptx> [-o deck.html] [--json]");
  process.exit(2);
}

let pptxJson = null;
let ab = null;
let zip = null;
try {
  const buf = readFileSync(input);
  ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  // imageMode none keeps only media refs (no base64), so parsing a multi-page
  // deck no longer materializes every image in memory.
  try { pptxJson = await parsePptxJson(ab, { imageMode: "none" }); } catch { pptxJson = null; }
  try { zip = await JSZip.loadAsync(ab); } catch { zip = null; }
  __dbg("parsePptxJson");
} catch (e) {
  console.error(`import failed: ${(e && e.message) || e}`);
  process.exit(1);
}

/**
 * @jvmr/pptx-to-html drops table cell fills/borders/margins (header text ends up
 * white on transparent). pptxtojson already parses those fields, so re-apply
 * them by table order - no OOXML parsing of our own.
 */
function repairTables(fragment, pptx) {
  if (!pptx || !Array.isArray(pptx.slides)) return fragment;
  const dom = new JSDOM(`<body>${fragment}</body>`);
  const doc = dom.window.document;
  const baseW = Number(pptx.size?.width) || 720;
  const slideEls = [...doc.querySelectorAll(".slide")];
  slideEls.forEach((slideEl, i) => {
    const jsonTables = (pptx.slides[i]?.elements || []).filter((e) => e.type === "table");
    if (!jsonTables.length) return;
    const htmlTables = [...slideEl.querySelectorAll("table")];
    const htmlW = parseFloat(slideEl.style.width) || 960;
    const scale = htmlW / baseW;
    htmlTables.forEach((tableEl, ti) => {
      const jt = jsonTables[ti];
      if (!jt || !Array.isArray(jt.data)) return;
      tableEl.style.borderCollapse = "collapse";
      const rows = [...tableEl.querySelectorAll("tr")];
      jt.data.forEach((row, ri) => {
        const tr = rows[ri];
        if (!tr) return;
        const cells = [...tr.querySelectorAll("td,th")];
        row.forEach((cell, ci) => {
          const td = cells[ci];
          if (!td) return;
          if (cell.fillColor) td.style.backgroundColor = cell.fillColor;
          if (cell.vAlign) td.style.verticalAlign = cell.vAlign === "mid" ? "middle" : String(cell.vAlign);
          const m = cell.margins || {};
          td.style.padding = [m.t, m.r, m.b, m.l].map((v) => Math.round(Number(v || 0) * scale) + "px").join(" ");
          td.style.boxSizing = "border-box";
          for (const side of ["top", "right", "bottom", "left"]) {
            const b = (cell.borders || {})[side];
            const wPt = Number(b?.borderWidth) || 0;
            const prop = "border" + side[0].toUpperCase() + side.slice(1);
            td.style[prop] = wPt > 0
              ? `${Math.max(1, Math.round((wPt * 96) / 72))}px ${b.borderType || "solid"} ${b.borderColor || "#000"}`
              : "none";
          }
        });
      });
    });
  });
  return doc.body.innerHTML;
}

/**
 * @jvmr/pptx-to-html recomputes line boxes (~1.45em) instead of the PPTX
 * paragraph line spacing, which shifts every wrapped title line. pptxtojson
 * exposes the original `line-height: <n>pt` per paragraph, so copy it back
 * onto matching text leaves. pt -> px at 96dpi is exact for a 10in slide.
 */
function repairLineHeights(fragment, pptx) {
  if (!pptx || !Array.isArray(pptx.slides)) return fragment;
  const dom = new JSDOM(`<body>${fragment}</body>`);
  const doc = dom.window.document;
  [...doc.querySelectorAll(".slide")].forEach((slideEl, i) => {
    const byText = new Map();
    for (const sh of pptx.slides[i]?.elements || []) {
      if (!sh.content) continue;
      const sdom = new JSDOM(`<body>${sh.content}</body>`);
      for (const p of sdom.window.document.querySelectorAll("p")) {
        const text = (p.textContent || "").replace(/\s+/g, " ").trim();
        const m = /line-height:\s*([\d.]+)pt/.exec(p.getAttribute("style") || "");
        if (text && m) byText.set(text, Math.round((parseFloat(m[1]) * 96) / 72));
      }
    }
    if (!byText.size) return;
    for (const el of slideEl.querySelectorAll("*")) {
      if (el.children.length) continue;
      const key = (el.textContent || "").replace(/\s+/g, " ").trim();
      const px = byText.get(key);
      if (!px) continue;
      el.style.lineHeight = px + "px";
      // The font's content area can exceed line-height and grow the line box
      // (baseline alignment); pin the paragraph height to the PPTX line spacing.
      el.style.verticalAlign = "top";
      const parent = el.parentElement;
      if (parent) { parent.style.height = px + "px"; parent.style.overflow = "visible"; }
    }
  });
  return doc.body.innerHTML;
}

async function readRels(zip, part) {
  const relPath = `${path.posix.dirname(part)}/_rels/${path.posix.basename(part)}.rels`;
  const f = zip.file(relPath);
  if (!f) return [];
  const xml = await f.async("string");
  const out = [];
  for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[0])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(m[0])?.[1];
    const type = /\bType="([^"]+)"/.exec(m[0])?.[1] || "";
    if (id && target) out.push({ id, target, type });
  }
  return out;
}
function resolvePart(basePart, target) {
  if (target.startsWith("/")) return target.slice(1);
  return path.posix.normalize(path.posix.join(path.posix.dirname(basePart), target));
}
/** Accent colors (accent1..6) of the theme actually used by this slide (slide -> layout -> master -> theme). */
async function slideThemeAccents(zip, slidePart, cache) {
  try {
    let rels = await readRels(zip, slidePart);
    const layoutRel = rels.find((r) => r.type.endsWith("/slideLayout"));
    if (!layoutRel) return null;
    const layout = resolvePart(slidePart, layoutRel.target);
    rels = await readRels(zip, layout);
    const masterRel = rels.find((r) => r.type.endsWith("/slideMaster"));
    if (!masterRel) return null;
    const master = resolvePart(layout, masterRel.target);
    rels = await readRels(zip, master);
    const themeRel = rels.find((r) => r.type.endsWith("/theme"));
    if (!themeRel) return null;
    const theme = resolvePart(master, themeRel.target);
    if (cache.has(theme)) return cache.get(theme);
    const tx = await zip.file(theme)?.async("string");
    if (!tx) return null;
    const scheme = /<a:clrScheme\b[^>]*>([\s\S]*?)<\/a:clrScheme>/.exec(tx)?.[1] || "";
    const accents = [];
    for (let i = 1; i <= 6; i++) {
      const m = new RegExp(`<a:accent${i}\\b[^>]*>([\\s\\S]*?)</a:accent${i}>`).exec(scheme);
      const hex = m ? (/val="([0-9A-Fa-f]{6})"/.exec(m[1])?.[1] || /lastClr="([0-9A-Fa-f]{6})"/.exec(m[1])?.[1]) : null;
      if (hex) accents.push("#" + hex.toUpperCase());
    }
    const val = accents.length === 6 ? accents : null;
    cache.set(theme, val);
    return val;
  } catch { return null; }
}

/** Poster frames for video/audio shapes (the p:pic blip next to <a:videoFile>/<a:audioFile>). */
async function extractVideoPosters(zip, slidePart, xmlStr) {
  if (!/<a:(videoFile|audioFile)\b/.test(xmlStr)) return [];
  const rels = await readRels(zip, slidePart);
  const relMap = new Map(rels.map((r) => [r.id, r.target]));
  const out = [];
  for (const m of xmlStr.matchAll(/<p:pic\b[\s\S]*?<\/p:pic>/g)) {
    const seg = m[0];
    if (!/<a:(videoFile|audioFile)\b/.test(seg)) continue;
    const blip = /r:embed="([^"]+)"/.exec(seg)?.[1];
    if (!blip) continue;
    const target = relMap.get(blip);
    if (!target) continue;
    const mediaPart = resolvePart(slidePart, target);
    let dataUrl = null;
    try {
      const b = await zip.file(mediaPart)?.async("nodebuffer");
      if (b) {
        const ext = mediaPart.toLowerCase().split(".").pop();
        const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "gif" ? "image/gif" : "image/png";
        dataUrl = `data:${mime};base64,${b.toString("base64")}`;
      }
    } catch { /* ignore unreadable poster */ }
    if (!dataUrl) continue;
    const idAttr = /<p:cNvPr[^>]*\bid="([^"]+)"/.exec(seg)?.[1] || null;
    const xfrm = /<a:off x="(-?\d+)" y="(-?\d+)"\s*\/>\s*<a:ext cx="(\d+)" cy="(\d+)"\s*\/>/.exec(seg);
    out.push({
      id: idAttr,
      xfrm: xfrm ? { left: Number(xfrm[1]) / 12700, top: Number(xfrm[2]) / 12700, width: Number(xfrm[3]) / 12700, height: Number(xfrm[4]) / 12700 } : null,
      dataUrl,
    });
  }
  return out;
}

/** Attach extracted posters to pptxJson video/audio elements (match by id, then geometry). */
function attachPosters(pptxJson, postersBySlide) {
  if (!pptxJson?.slides || !postersBySlide) return;
  pptxJson.slides.forEach((slide, i) => {
    const pool = (postersBySlide[i] || []).slice();
    if (!pool.length) return;
    const visit = (el) => {
      if (!el) return;
      if (el.type === "video" || el.type === "audio") {
        let idx = el.id ? pool.findIndex((p) => p.id && String(p.id) === String(el.id)) : -1;
        if (idx < 0) {
          idx = pool.findIndex((p) => p.xfrm && Math.abs(p.xfrm.left - (Number(el.left) || 0)) < 2 && Math.abs(p.xfrm.top - (Number(el.top) || 0)) < 2);
        }
        if (idx < 0) idx = 0;
        el.poster = pool[idx].dataUrl;
        pool.splice(idx, 1);
      }
      if (Array.isArray(el.elements)) el.elements.forEach(visit);
    };
    for (const el of [...(slide.layoutElements || []), ...(slide.elements || [])]) visit(el);
  });
}

const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";

/**
 * Read per-slide metadata in presentation order: hidden flags (`<p:sld show="0">`)
 * and the `<a:t>` text runs (used to keep equation paragraph text when the visual
 * comes from a cached math picture).
 */
async function readSlideMeta(zip, needTexts = null) {
  const meta = { hidden: [], texts: [], themes: [], posters: [] };
  const themeCache = new Map();
  try {
    if (!zip) return meta;
    const presFile = zip.file("ppt/presentation.xml");
    const relsFile = zip.file("ppt/_rels/presentation.xml.rels");
    if (!presFile || !relsFile) return meta;
    const presXml = await presFile.async("string");
    const relsXml = await relsFile.async("string");
    const relMap = new Map();
    for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
      const id = /\bId="([^"]+)"/.exec(m[0])?.[1];
      const target = /\bTarget="([^"]+)"/.exec(m[0])?.[1];
      if (id && target) relMap.set(id, target);
    }
    const decoder = (t) => String(t || "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    let idx = 0;
    for (const m of presXml.matchAll(/<p:sldId\b[^>]*>/g)) {
      const rid = /\br:id="([^"]+)"/.exec(m[0])?.[1];
      const target = (relMap.get(rid) || "").replace(/\\/g, "/");
      let part = target.startsWith("/") ? target.slice(1) : "ppt/" + target;
      let xmlStr = await zip.file(part)?.async("string");
      if (!xmlStr) xmlStr = await zip.file(part.replace(/^ppt\/ppt\//, "ppt/"))?.async("string");
      if (!xmlStr) { meta.hidden.push(false); meta.texts.push([]); meta.themes.push(null); meta.posters.push([]); idx++; continue; }
      const rootTag = /<p:sld\b[^>]*>/.exec(xmlStr)?.[0] || "";
      meta.hidden.push(/\bshow\s*=\s*"0"/.test(rootTag));
      meta.themes.push(await slideThemeAccents(zip, part, themeCache));
      meta.posters.push(await extractVideoPosters(zip, part, xmlStr));
      if (!needTexts || needTexts.has(idx)) {
        const texts = [];
        for (const t of xmlStr.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) texts.push(decoder(t[1]));
        meta.texts.push(texts);
      } else {
        meta.texts.push([]);
      }
      idx++;
    }
  } catch { /* keep what we have */ }
  return meta;
}

function normalizeText(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&")
    .replace(/\s+/g, "");
}

/** Missing `<a:t>` text per slide for slides whose equations render from a picture. */
function buildHiddenTexts(pptxJson, slideTexts) {
  const out = new Array(pptxJson.slides.length).fill(null);
  pptxJson.slides.forEach((slide, i) => {
    const poolParts = [];
    let hasMath = false;
    const visit = (el) => {
      if (!el) return;
      if (el.type === "math") hasMath = true;
      if (typeof el.content === "string" && el.content) poolParts.push(normalizeText(el.content.replace(/<[^>]+>/g, "")));
      if (Array.isArray(el.elements)) el.elements.forEach(visit);
    };
    for (const el of [...(slide.layoutElements || []), ...(slide.elements || [])]) visit(el);
    if (!hasMath) return;
    const pool = poolParts.join("");
    const missing = (slideTexts?.[i] || []).filter((t) => t && t.trim() && !pool.includes(normalizeText(t)));
    if (missing.length) out[i] = missing;
  });
  return out;
}

function isRendererBgDiv(el) {
  if (el.tagName !== "DIV" || el.children.length) return false;
  const s = el.style;
  return s.position === "absolute" && s.zIndex === "-1" && s.left === "0px" && s.top === "0px"
    && Boolean(s.backgroundImage || s.backgroundColor);
}

/** Apply pptxtojson-resolved backgrounds + hidden flags onto each `.slide`. */
function decorateSlides(fragment, pptx, hiddenFlags) {
  const dom = new JSDOM(`<body>${fragment}</body>`);
  const doc = dom.window.document;
  const slideEls = [...doc.querySelectorAll(".slide")];
  let backgrounds = 0;
  let hidden = 0;
  slideEls.forEach((el, i) => {
    if (hiddenFlags[i]) { el.setAttribute("data-pptx-hidden", "1"); hidden++; }
    const fill = pptx?.slides?.[i]?.fill;
    const css = fill ? pptxFillToCss(fill) : null;
    if (!css) return;
    const hasBgImage = Boolean(el.style.backgroundImage && el.style.backgroundImage !== "none");
    const bgColor = el.style.backgroundColor || "";
    const hasBgColor = Boolean(bgColor && !/^(transparent|#fff|#ffffff|rgb\(255, 255, 255\)|rgba\(0, 0, 0, 0\))$/i.test(bgColor));
    for (const child of [...el.children]) {
      if (isRendererBgDiv(child)) child.remove();
    }
    if (!hasBgImage && !hasBgColor) {
      for (const [prop, value] of Object.entries(css)) el.style[prop] = value;
    }
    backgrounds++;
  });
  return { html: doc.body.innerHTML, backgrounds, hidden };
}

/** Share repeated url(data:...) values through CSS custom properties (keeps huge decks small). */
function dedupeDataUrls(html, prefix = "ppt-img") {
  // jsdom serializes double quotes inside style attributes as &quot;.
  const re = /url\((?:&quot;|&apos;|['"]?)(data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)(?:&quot;|&apos;|['"]?)\)/g;
  const counts = new Map();
  for (const m of html.matchAll(re)) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  const vars = new Map();
  for (const [url, n] of counts) if (n > 1) vars.set(url, `--${prefix}-${vars.size + 1}`);
  if (!vars.size) return { html, style: "" };
  const deduped = html.replace(re, (all, url) => (vars.has(url) ? `var(${vars.get(url)})` : all));
  const decls = [...vars.entries()].map(([url, name]) => `${name}:url("${url}")`).join(";");
  return { html: deduped, style: `<style id="ppt-deck-image-vars-${prefix}">:root{${decls}}</style>` };
}

/** Display boxes (px) for images in a @jvmr-rendered slide (fallback slides). */
function collectHtmlImageBoxes(html, map) {
  const add = (url, w, h) => {
    if (!url || !url.startsWith("data:image")) return;
    const bw = Number(w), bh = Number(h);
    if (!(bw > 0 && bh > 0)) return;
    const cur = map.get(url);
    if (!cur || bw * bh > cur.w * cur.h) map.set(url, { w: bw, h: bh });
  };
  for (const m of html.matchAll(/<div style="([^"]*)"[^>]*>\s*<img[^>]*\bsrc="(data:image\/[^"]+)"/g)) {
    const w = /width:\s*([\d.]+)px/.exec(m[1])?.[1];
    const h = /height:\s*([\d.]+)px/.exec(m[1])?.[1];
    if (w && h) add(m[2], w, h);
  }
  for (const m of html.matchAll(/<div style="([^"]*background-image:\s*url\(['"]?(data:image\/[^)'"]+)['"]?\)[^"]*)"/g)) {
    const w = /width:\s*([\d.]+)px/.exec(m[1])?.[1];
    const h = /height:\s*([\d.]+)px/.exec(m[1])?.[1];
    if (w && h) add(m[2], w, h);
  }
}

/**
 * Downscale oversized embedded images to at most 2x their on-slide display box.
 * Keeps the HTML self-contained while making huge PPTX bitmaps (e.g. a 25 MB
 * 2500x2500 PNG shown at 519 px) practical to convert and export.
 */
async function downscaleEmbeddedImages(html, boxes, { maxScale = 2 } = {}) {
  let out = html;
  const stats = { imagesDownscaled: 0, imageBytesBefore: 0, imageBytesAfter: 0 };
  if (!boxes || !boxes.size) return { html: out, ...stats };
  for (const [url, box] of boxes) {
    if (!url.startsWith("data:image") || !out.includes(url)) continue;
    const comma = url.indexOf(",");
    if (comma < 0) continue;
    let buf;
    try { buf = Buffer.from(url.slice(comma + 1), "base64"); } catch { continue; }
    if (buf.length < 150 * 1024) continue;
    let meta;
    try { meta = await sharp(buf, { failOn: "none" }).metadata(); } catch { continue; }
    if (!meta.width || !meta.height) continue;
    const tw = Math.max(1, Math.ceil(box.w * maxScale));
    const th = Math.max(1, Math.ceil(box.h * maxScale));
    if (meta.width <= tw * 1.05 && meta.height <= th * 1.05) continue;
    try {
      const pipe = sharp(buf, { failOn: "none" }).rotate().resize({ width: tw, height: th, fit: "inside", withoutEnlargement: true });
      let outBuf;
      let mime;
      if (meta.hasAlpha) {
        outBuf = await pipe.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
        mime = "png";
      } else {
        outBuf = await pipe.jpeg({ quality: 85 }).toBuffer();
        mime = "jpeg";
      }
      if (outBuf.length >= buf.length) continue;
      const nextUrl = `data:image/${mime};base64,${outBuf.toString("base64")}`;
      out = out.split(url).join(nextUrl);
      stats.imagesDownscaled++;
      stats.imageBytesBefore += url.length;
      stats.imageBytesAfter += nextUrl.length;
    } catch { /* keep the original image on any codec issue */ }
  }
  return { html: out, ...stats };
}


/**
 * Turn inline `<img src="data:...">` tags into background-image divs so repeated
 * images can share one CSS custom-property data URL (no script needed).
 */
function convertInlineImagesToDivs(html) {
  return html.replace(/<img\b([^>]*?)\bsrc="(data:image\/[^"]+)"([^>]*)>/g, (all, before, url, after) => {
    const attrs = `${before} ${after}`;
    const styleMatch = /\bstyle="([^"]*)"/.exec(attrs);
    const style = styleMatch ? styleMatch[1] : "";
    const hasBox = /(?:^|;)\s*(?:width|left)\s*:/.test(style) && /(?:^|;)\s*(?:height|top)\s*:/.test(style);
    if (!hasBox) return all;
    // Only convert plain full-box images: dom-to-pptx clips cropped <img> elements
    // (percentage offsets inside an overflow-hidden wrapper), which it cannot do
    // for a background-image div. Keep cropped images as <img>.
    if (!/width\s*:\s*100%/.test(style) || !/height\s*:\s*100%/.test(style)) return all;
    const extra = `;background-image:url('${url}');background-repeat:no-repeat;background-size:100% 100%;`;
    const rest = attrs
      .replace(/\bstyle="[^"]*"/g, "")
      .replace(/\balt="[^"]*"/g, "")
      .replace(/\bdraggable="[^"]*"/g, "")
      .trim();
    const cls = /\bclass="[^"]*"/.exec(rest)?.[0] || "";
    return `<div ${cls ? cls + " " : ""}style="${style}${extra}"></div>`;
  });
}

// ---------------------------------------------------------------------------
// Streaming import: pptxtojson (imageMode none) + lazy image store (zip refs,
// on-demand downscale, CSS var declarations -> temp file) + per-slide output.
// ---------------------------------------------------------------------------

/** Split a RGB(A) PNG/JPEG buffer into a downscaled version (2x display box, >150KB only). */
async function downscaleBuffer(buf, box, mimeIn) {
  if (!box || !(box.w > 0) || !(box.h > 0) || buf.length < 150 * 1024) return { buf, mime: mimeIn, downscaled: false };
  try {
    const meta = await sharp(buf, { failOn: "none" }).metadata();
    if (!meta.width || !meta.height) return { buf, mime: mimeIn, downscaled: false };
    const tw = Math.max(1, Math.ceil(box.w * 2));
    const th = Math.max(1, Math.ceil(box.h * 2));
    if (meta.width <= tw * 1.05 && meta.height <= th * 1.05) return { buf, mime: mimeIn, downscaled: false };
    const pipe = sharp(buf, { failOn: "none" }).rotate().resize({ width: tw, height: th, fit: "inside", withoutEnlargement: true });
    let outBuf;
    let mime;
    if (meta.hasAlpha) {
      outBuf = await pipe.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
      mime = "image/png";
    } else {
      outBuf = await pipe.jpeg({ quality: 85 }).toBuffer();
      mime = "image/jpeg";
    }
    if (outBuf.length >= buf.length) return { buf, mime: mimeIn, downscaled: false };
    return { buf: outBuf, mime, downscaled: true };
  } catch {
    return { buf, mime: mimeIn, downscaled: false };
  }
}

// Chrome drops CSS custom-property values above ~2 MB; keep larger images inline.
const CSS_VAR_MAX_URL = 1_500_000;

function mimeForRef(ref) {
  const ext = String(ref || "").toLowerCase().split(".").pop();
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "gif") return "image/gif";
  if (ext === "svg") return "image/svg+xml";
  if (ext === "webp") return "image/webp";
  if (ext === "bmp") return "image/bmp";
  return "image/png";
}

/** Lazy image store: one image at a time from the source zip, var decls streamed to a temp file. */
class ImageStore {
  constructor(zip, boxes) {
    this.zip = zip;
    this.boxes = boxes || new Map();
    this.refInfo = new Map(); // ref -> { name, cssUrl, dataUrl? }
    this.hashVar = new Map(); // sha1(dataUrl) -> var name
    this.count = 0;
    this.stats = { imagesDownscaled: 0, imageBytesBefore: 0, imageBytesAfter: 0 };
    this.tmpDir = mkdtempSync(path.join(os.tmpdir(), "ppt-deck-import-"));
    this.varsPath = path.join(this.tmpDir, "vars.css");
    this.varsFd = openSync(this.varsPath, "w");
  }
  _writeDecl(name, dataUrl) {
    writeSync(this.varsFd, `--${name}:url("${dataUrl}");`);
  }
  _registerDataUrl(dataUrl) {
    const hash = createHash("sha1").update(dataUrl).digest("hex");
    let name = this.hashVar.get(hash);
    if (!name) {
      name = `ppt-img-${++this.count}`;
      this.hashVar.set(hash, name);
      this._writeDecl(name, dataUrl);
    }
    return name;
  }
  /** Register an already encoded data URL (posters, fallback slide images). */
  registerRaw(dataUrl) {
    if (!dataUrl || !dataUrl.startsWith("data:image")) return null;
    if (dataUrl.length > CSS_VAR_MAX_URL) return { name: null, cssUrl: `url('${dataUrl}')`, dataUrl, inline: true };
    const name = this._registerDataUrl(dataUrl);
    return { name, cssUrl: `var(--${name})`, dataUrl };
  }
  async _computeDataUrl(ref) {
    let buf;
    try { buf = await this.zip?.file(ref)?.async("nodebuffer"); } catch { buf = null; }
    if (!buf) return null;
    const mimeIn = mimeForRef(ref);
    const box = this.boxes.get(ref);
    const r = await downscaleBuffer(buf, box, mimeIn);
    const dataUrl = `data:${r.mime};base64,${r.buf.toString("base64")}`;
    if (r.downscaled) {
      this.stats.imagesDownscaled++;
      this.stats.imageBytesBefore += `data:${mimeIn};base64,`.length + Math.ceil(buf.length / 3) * 4;
      this.stats.imageBytesAfter += dataUrl.length;
    }
    return dataUrl;
  }
  async ensureRef(ref, opts = {}) {
    if (!ref || !this.zip) return null;
    const wantDataUrl = Boolean(opts.dataUrl);
    const wantCss = Boolean(opts.cssUrl);
    let info = this.refInfo.get(ref);
    if (info && (!wantDataUrl || info.dataUrl) && (!wantCss || info.cssUrl)) return info;
    let dataUrl = info?.dataUrl || null;
    if (!dataUrl) {
      dataUrl = await this._computeDataUrl(ref);
      if (!dataUrl) return null;
    }
    if (!info) info = { name: null, cssUrl: null, dataUrl: null };
    if (wantCss && !info.cssUrl) {
      if (dataUrl.length > CSS_VAR_MAX_URL) {
        info.cssUrl = `url('${dataUrl}')`;
      } else {
        const name = this._registerDataUrl(dataUrl);
        info.name = name;
        info.cssUrl = `var(--${name})`;
      }
    }
    if (wantDataUrl) info.dataUrl = dataUrl;
    this.refInfo.set(ref, info);
    return info;
  }
  /** Downscale an inline data URL (fallback slides); returns the new URL or the input. */
  async shrinkDataUrl(url, box) {
    const comma = url.indexOf(",");
    if (comma < 0 || !box) return url;
    let buf;
    try { buf = Buffer.from(url.slice(comma + 1), "base64"); } catch { return url; }
    if (buf.length < 150 * 1024) return url;
    const mimeIn = url.slice(5, url.indexOf(";")) || "image/png";
    const r = await downscaleBuffer(buf, box, mimeIn);
    if (!r.downscaled) return url;
    const newUrl = `data:${r.mime};base64,${r.buf.toString("base64")}`;
    this.stats.imagesDownscaled++;
    this.stats.imageBytesBefore += url.length;
    this.stats.imageBytesAfter += newUrl.length;
    return newUrl;
  }
  closeVars() {
    try { closeSync(this.varsFd); } catch { /* ignore */ }
  }
  cleanup() {
    try { rmSync(this.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function hasMath(slide) {
  let found = false;
  const visit = (el) => {
    if (!el || found) return;
    if (el.type === "math") { found = true; return; }
    if (Array.isArray(el.elements)) el.elements.forEach(visit);
  };
  for (const el of [...(slide?.layoutElements || []), ...(slide?.elements || [])]) visit(el);
  return found;
}

/** Collect media refs needed by one slide (refs for CSS vars, cropped ones need the raw data URL). */
function collectSlideRefs(slide) {
  const cssRefs = new Set(); // refs rendered through a CSS variable (non-cropped images, math, fills)
  const croppedRefs = new Set(); // refs needing the raw data URL (<img> crop)
  const rawPosters = new Set();
  let imageEls = 0;
  const addFill = (fill) => {
    if (fill?.type === "image" && fill.value?.ref) cssRefs.add(fill.value.ref);
  };
  const visit = (el) => {
    if (!el) return;
    if (el.type === "image") {
      if (el.ref) {
        imageEls++;
        const r = el.rect || {};
        if ((Number(r.l) || 0) || (Number(r.t) || 0) || (Number(r.r) || 0) || (Number(r.b) || 0)) croppedRefs.add(el.ref);
        else cssRefs.add(el.ref);
      }
    } else if (el.type === "math") {
      if (el.picRef) { imageEls++; cssRefs.add(el.picRef); }
    } else if (el.type === "video" || el.type === "audio") {
      if (el.poster) { imageEls++; rawPosters.add(el.poster); }
    } else if (el.fill) {
      addFill(el.fill);
    }
    if (Array.isArray(el.elements)) el.elements.forEach(visit);
  };
  for (const el of [...(slide.layoutElements || []), ...(slide.elements || [])]) visit(el);
  addFill(slide.fill);
  return { cssRefs, croppedRefs, rawPosters, imageEls };
}

/** Render one fallback (@jvmr) slide HTML through the same image store (downscale + var-ise). */
async function processFallbackSlide(rawHtml, slideJson, pptxJson, hiddenFlag, imgStore) {
  let html = rawHtml || "";
  if (slideJson) {
    const mini = { ...pptxJson, slides: [slideJson] };
    html = repairLineHeights(repairTables(html, mini), mini);
    const dec = decorateSlides(html, mini, [hiddenFlag]);
    html = dec.html;
  }
  const boxes = new Map();
  collectHtmlImageBoxes(html, boxes);
  html = convertInlineImagesToDivs(html);
  const urlRe = /url\((?:&quot;|&apos;|['"]?)(data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)(?:&quot;|&apos;|['"]?)\)/g;
  const replacements = new Map();
  for (const m of html.matchAll(urlRe)) {
    const url = m[1];
    if (replacements.has(url)) continue;
    const shrunk = await imgStore.shrinkDataUrl(url, boxes.get(url));
    const reg = imgStore.registerRaw(shrunk);
    replacements.set(url, reg ? reg.cssUrl : `url('${shrunk}')`);
  }
  if (replacements.size) html = html.replace(urlRe, (all, url) => replacements.get(url) || all);
  // Cropped <img src="data:..."> cannot use var(); downscale in place.
  const srcRe = /\bsrc="(data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)"/g;
  const srcMap = new Map();
  for (const m of html.matchAll(srcRe)) {
    const url = m[1];
    if (srcMap.has(url)) continue;
    srcMap.set(url, await imgStore.shrinkDataUrl(url, boxes.get(url)));
  }
  if (srcMap.size) html = html.replace(srcRe, (all, url) => `src="${srcMap.get(url) || url}"`);
  return html;
}

function stripTextLength(html) {
  return html.replace(/<[^>]+>/g, "").replace(/</g, "").replace(/\s+/g, " ").trim().length;
}

// Determine which slides our renderer supports; only load @jvmr when needed.
const supported = pptxJson && Array.isArray(pptxJson.slides) ? pptxJson.slides.map((sl) => slideSupported(sl)) : null;
const needJvmr = !pptxJson || !supported || supported.some((v) => !v);
let jvmrSlides = null;
if (needJvmr) {
  try {
    jvmrSlides = await pptxToHtml(ab, { domParserFactory: () => new (new JSDOM()).window.DOMParser() });
    __dbg("pptxToHtml");
    if (supported && jvmrSlides.length !== supported.length) {
      // length mismatch: trust @jvmr for the whole deck
      supported.length = 0;
    }
  } catch (e) {
    if (!supported) {
      console.error(`import failed: ${(e && e.message) || e}`);
      process.exit(1);
    }
    // our renderer exists: force-render unsupported slides as a best effort
    for (let i = 0; i < supported.length; i++) supported[i] = true;
    jvmrSlides = null;
  }
}
const slideCount = supported && supported.length ? supported.length : (jvmrSlides ? jvmrSlides.length : 0);
if (!slideCount) {
  console.error("import failed: no slides in output");
  process.exit(1);
}

const useOwn = Boolean(supported && supported.length);
const mathSlideIdx = new Set();
if (pptxJson?.slides) pptxJson.slides.forEach((s, i) => { if (hasMath(s)) mathSlideIdx.add(i); });
const meta = await readSlideMeta(zip, mathSlideIdx);
__dbg("readSlideMeta");
if (pptxJson?.slides) attachPosters(pptxJson, meta.posters);
const hiddenFlags = meta.hidden.length === slideCount ? meta.hidden : [];
const hiddenTexts = pptxJson?.slides ? buildHiddenTexts(pptxJson, meta.texts) : null;

const imgStore = new ImageStore(zip, pptxJson ? collectImageRefBoxes(pptxJson) : new Map());
const outPath = withExt(path.resolve(args.output || input.replace(/\.[^.]+$/, "") + ".html"), ".html");
const tmpOut = `${outPath}.tmp-${process.pid}`;
const outFd = openSync(tmpOut, "w");
let outBytes = 0;
const writeStr = (str) => {
  if (!str) return;
  const b = Buffer.from(str);
  let off = 0;
  while (off < b.length) off += writeSync(outFd, b, off, b.length - off);
  outBytes += b.length;
};

writeStr(`${deckMarkerLine()}
<!DOCTYPE html>
${deckAiHintBlock()}
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${path.basename(input, path.extname(input))}</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #eef1f7; }
  .slide p { margin: 0; }
</style>
</head>
<body>
`);

let characters = 0;
let imageCount = 0;
let backgrounds = 0;
let ownRendered = 0;
let fallbackCount = 0;
let sizeMatch = null;
for (let i = 0; i < slideCount; i++) {
  let slideHtml = "";
  if (useOwn && supported[i] && pptxJson?.slides?.[i]) {
    const slide = pptxJson.slides[i];
    const { cssRefs, croppedRefs, rawPosters, imageEls } = collectSlideRefs(slide);
    const allRefs = new Set([...cssRefs, ...croppedRefs]);
    for (const ref of allRefs) await imgStore.ensureRef(ref, { cssUrl: cssRefs.has(ref), dataUrl: croppedRefs.has(ref) });
    const posterInfo = new Map();
    for (const p of rawPosters) posterInfo.set(p, imgStore.registerRaw(p));
    const ctx = {
      resolveImage: (el) => {
        if (el.type === "video" || el.type === "audio") return el.poster ? posterInfo.get(el.poster) || null : null;
        const ref = el.type === "math" ? el.picRef : el.ref;
        if (ref) {
          const info = imgStore.refInfo.get(ref);
          return info ? { cssUrl: info.cssUrl, dataUrl: info.dataUrl || undefined } : null;
        }
        const du = el.base64 || el.picBase64;
        return du ? imgStore.registerRaw(du) : null;
      },
      fillUrl: (v) => {
        if (!v) return null;
        if (v.ref) return imgStore.refInfo.get(v.ref)?.cssUrl || null;
        const du = v.base64 || v.blob;
        return du ? imgStore.registerRaw(du)?.cssUrl || null : null;
      },
    };
    slideHtml = renderSlide(slide, pptxJson.size, hiddenTexts ? hiddenTexts[i] : null, false, Boolean(hiddenFlags[i]), meta.themes?.[i] || null, ctx) || "";
    ownRendered++;
    imageCount += imageEls;
    if (slideHasFill(slide)) backgrounds++;
  } else {
    const raw = jvmrSlides?.[i] || "";
    const slideJson = pptxJson?.slides?.[i] ?? null;
    slideHtml = await processFallbackSlide(raw, slideJson, pptxJson, Boolean(hiddenFlags[i]), imgStore);
    fallbackCount++;
    imageCount += (raw.match(/<img\b/g) || []).length;
  }
  if (i === 0 && !sizeMatch) {
    sizeMatch = slideHtml.match(/width:\s*(\d+(?:\.\d+)?)(?:px|pt);\s*height:\s*(\d+(?:\.\d+)?)(?:px|pt)/);
  }
  characters += stripTextLength(slideHtml);
  if (i > 0) writeStr("\n");
  writeStr(slideHtml);
  __dbg(`slide ${i + 1}/${slideCount}`);
}
imgStore.closeVars();
__dbg("slides written");
writeStr(`\n<style id="ppt-deck-image-vars-ppt-img">:root{`);
{
  const vfd = openSync(imgStore.varsPath, "r");
  const chunk = Buffer.allocUnsafe(1 << 20);
  let n;
  while ((n = readSync(vfd, chunk, 0, chunk.length, null)) > 0) {
    let off = 0;
    while (off < n) off += writeSync(outFd, chunk, off, n - off);
    outBytes += n;
  }
  closeSync(vfd);
}
writeStr(`}</style>
</body>
</html>
`);
closeSync(outFd);
renameSync(tmpOut, outPath);
imgStore.cleanup();
__dbg("written");

const sizeFromPptx = pptxJson?.size?.width && pptxJson?.size?.height
  ? { w: Math.round((Number(pptxJson.size.width) * 96) / 72), h: Math.round((Number(pptxJson.size.height) * 96) / 72) }
  : null;
const summary = {
  ok: true,
  input: path.resolve(input),
  output: outPath,
  slides: slideCount,
  slideWidth: sizeFromPptx ? sizeFromPptx.w : sizeMatch ? Number(sizeMatch[1]) : null,
  slideHeight: sizeFromPptx ? sizeFromPptx.h : sizeMatch ? Number(sizeMatch[2]) : null,
  characters,
  images: imageCount,
  bytes: outBytes,
  tableRepair: !!pptxJson,
  hiddenSlides: hiddenFlags.filter(Boolean).length,
  backgrounds,
  pptxJsonSlides: ownRendered,
  fallbackSlides: fallbackCount,
  imagesDownscaled: imgStore.stats.imagesDownscaled,
  imageBytesBefore: imgStore.stats.imageBytesBefore,
  imageBytesAfter: imgStore.stats.imageBytesAfter,
};

if (args.json) {
  console.log(JSON.stringify(summary));
} else {
  console.log(`PPTX imported: ${outPath}`);
  console.log(`  slides ${summary.slides} - size ${summary.slideWidth ?? "?"}x${summary.slideHeight ?? "?"}px - text ${summary.characters} chars - images ${summary.images} - hidden ${summary.hiddenSlides} - backgrounds ${summary.backgrounds}`);
  console.log(`  next: node scripts/validate.mjs ${path.relative(process.cwd(), outPath)} && node scripts/export.mjs ${path.relative(process.cwd(), outPath)} -o round-trip.pptx`);
}
