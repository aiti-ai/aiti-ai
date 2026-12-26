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
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import JSZip from "jszip";
import { pptxToHtml } from "@jvmr/pptx-to-html";
// pptxtojson has no usable CJS/ESM root export (UMD exports nothing); its ESM build is the entry.
import { parse as parsePptxJson } from "pptxtojson/dist/index.js";
import { parseArgs, withExt, pptxFillToCss } from "./lib.mjs";
import { renderDeck, collectImageBoxes, slideHasFill } from "./render-slides.mjs";
import sharp from "sharp";

const __t0 = Date.now();
const __dbg = (label) => { if (process.env.PPT_DECK_DEBUG) console.error(`[ppt-deck] ${label}: ${Date.now() - __t0}ms`); };

const args = parseArgs(process.argv.slice(2), { booleans: ["json"], aliases: { o: "output" } });
const input = args._[0];
if (!input) {
  console.error("usage: node scripts/import.mjs <deck.pptx> [-o deck.html] [--json]");
  process.exit(2);
}

let slides = null;
let pptxJson = null;
let ab = null;
try {
  const buf = readFileSync(input);
  ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  try { pptxJson = await parsePptxJson(ab); } catch { pptxJson = null; }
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
async function readSlideMeta(buffer, needTexts = null) {
  const meta = { hidden: [], texts: [], themes: [], posters: [] };
  const themeCache = new Map();
  try {
    const zip = await JSZip.loadAsync(buffer);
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

// Prefer our pptxtojson-based renderer (clrMap, custom geometry, gradients,
// inherited text styles, charts/SmartArt); only load the @jvmr renderer when a
// slide still needs the fallback (unsupported chart type, math without a cached picture).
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
const mathSlideIdx = new Set();
if (pptxJson?.slides) pptxJson.slides.forEach((s, i) => { if (hasMath(s)) mathSlideIdx.add(i); });
const meta = await readSlideMeta(ab, mathSlideIdx);
__dbg("readSlideMeta");
if (pptxJson?.slides) attachPosters(pptxJson, meta.posters);
let rendered = null;
let hiddenTexts = null;
if (pptxJson && Array.isArray(pptxJson.slides)) {
  hiddenTexts = buildHiddenTexts(pptxJson, meta.texts);
  rendered = renderDeck(pptxJson, { hiddenTexts, hiddenFlags: meta.hidden, themes: meta.themes });
}
__dbg("renderDeck");
const needsFallback = !rendered || rendered.some((x) => !x);
if (needsFallback) {
  try {
    slides = await pptxToHtml(ab, { domParserFactory: () => new (new JSDOM()).window.DOMParser() });
    if (rendered && slides.length !== rendered.length) rendered = null; // length mismatch: trust @jvmr
  } catch (e) {
    if (!rendered) {
      console.error(`import failed: ${(e && e.message) || e}`);
      process.exit(1);
    }
    rendered = renderDeck(pptxJson, { hiddenTexts: buildHiddenTexts(pptxJson, meta.texts), force: true, themes: meta.themes });
    slides = null;
  }
}
if (!rendered && (!slides || !slides.length)) {
  console.error("import failed: no slides in output");
  process.exit(1);
}
const slideCount = rendered ? rendered.length : slides.length;
const finalSlides = [];
for (let i = 0; i < slideCount; i++) {
  if (rendered?.[i]) { finalSlides.push(rendered[i]); continue; }
  const fallbackHtml = slides?.[i] || "";
  const slideJson = pptxJson?.slides?.[i] ?? null;
  if (!slideJson) { finalSlides.push(fallbackHtml); continue; }
  const mini = { ...pptxJson, slides: [slideJson] };
  finalSlides.push(repairLineHeights(repairTables(fallbackHtml, mini), mini));
}
const hiddenFlags = meta.hidden;
let backgrounds = 0;
// Fallback slides still need the old background/hidden DOM pass (per slide, so a
// fully-rendered deck skips JSDOM entirely - huge speedup for image-heavy decks).
let fallbackCount = 0;
for (let i = 0; i < finalSlides.length; i++) {
  if (rendered?.[i]) {
    if (pptxJson?.slides?.[i] && slideHasFill(pptxJson.slides[i])) backgrounds++;
    continue;
  }
  fallbackCount++;
  const slideJson = pptxJson?.slides?.[i] ?? null;
  if (!slideJson) continue;
  const mini = { ...pptxJson, slides: [slideJson] };
  const dec = decorateSlides(finalSlides[i], mini, [hiddenFlags[i]]);
  finalSlides[i] = dec.html;
  backgrounds += dec.backgrounds;
}
__dbg("decorateFallback");
const finalBody = finalSlides.join("\n");
__dbg("finalSlides");
// Downscale oversized bitmaps to 2x their on-slide display box before the DOM pass.
const imageBoxes = pptxJson ? collectImageBoxes(pptxJson) : new Map();
if (slides) for (let i = 0; i < slides.length; i++) if (!rendered?.[i]) collectHtmlImageBoxes(slides[i], imageBoxes);
const downscaled = await downscaleEmbeddedImages(finalBody, imageBoxes);
__dbg("downscale");
const divImages = convertInlineImagesToDivs(downscaled.html);
__dbg("imgToDiv");
const dedupedFirst = dedupeDataUrls(divImages, "ppt-img");
__dbg("dedupe1");
const deduped = dedupedFirst;
const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${path.basename(input, path.extname(input))}</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #eef1f7; }
  .slide p { margin: 0; }
</style>
${deduped.style}
</head>
<body>
${deduped.html}
</body>
</html>
`;

const out = withExt(path.resolve(args.output || input.replace(/\.[^.]+$/, "") + ".html"), ".html");
writeFileSync(out, html);

const sizeMatch = finalBody.match(/width:\s*(\d+(?:\.\d+)?)(?:px|pt);\s*height:\s*(\d+(?:\.\d+)?)(?:px|pt)/);
const sizeFromPptx = pptxJson?.size?.width && pptxJson?.size?.height
  ? { w: Math.round((Number(pptxJson.size.width) * 96) / 72), h: Math.round((Number(pptxJson.size.height) * 96) / 72) }
  : null;
const summary = {
  ok: true,
  input: path.resolve(input),
  output: out,
  slides: slideCount,
  slideWidth: sizeFromPptx ? sizeFromPptx.w : sizeMatch ? Number(sizeMatch[1]) : null,
  slideHeight: sizeFromPptx ? sizeFromPptx.h : sizeMatch ? Number(sizeMatch[2]) : null,
  characters: finalBody.replace(/<[^>]+>/g, "").replace(/</g, "").replace(/\s+/g, " ").trim().length,
  images: (finalBody.match(/<img\b/g) || []).length,
  bytes: Buffer.byteLength(html),
  tableRepair: !!pptxJson,
  hiddenSlides: hiddenFlags.filter(Boolean).length,
  backgrounds,
  pptxJsonSlides: rendered ? rendered.filter(Boolean).length : 0,
  fallbackSlides: rendered ? rendered.filter((x) => !x).length : slideCount,
  imagesDownscaled: downscaled.imagesDownscaled,
  imageBytesBefore: downscaled.imageBytesBefore,
  imageBytesAfter: downscaled.imageBytesAfter,
};

if (args.json) {
  console.log(JSON.stringify(summary));
} else {
  console.log(`PPTX imported: ${out}`);
  console.log(`  slides ${summary.slides} - size ${summary.slideWidth ?? "?"}x${summary.slideHeight ?? "?"}px - text ${summary.characters} chars - images ${summary.images} - hidden ${summary.hiddenSlides} - backgrounds ${summary.backgrounds}`);
  console.log(`  next: node scripts/validate.mjs ${path.relative(process.cwd(), out)} && node scripts/export.mjs ${path.relative(process.cwd(), out)} -o round-trip.pptx`);
}
