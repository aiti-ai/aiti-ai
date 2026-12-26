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

const args = parseArgs(process.argv.slice(2), { booleans: ["json"], aliases: { o: "output" } });
const input = args._[0];
if (!input) {
  console.error("usage: node scripts/import.mjs <deck.pptx> [-o deck.html] [--json]");
  process.exit(2);
}

let slides;
let pptxJson = null;
let ab = null;
try {
  const buf = readFileSync(input);
  ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  slides = await pptxToHtml(ab, { domParserFactory: () => new (new JSDOM()).window.DOMParser() });
  try { pptxJson = await parsePptxJson(ab); } catch { pptxJson = null; }
} catch (e) {
  console.error(`import failed: ${(e && e.message) || e}`);
  process.exit(1);
}
if (!slides || !slides.length) {
  console.error("import failed: no slides in output");
  process.exit(1);
}

const body = slides.join("\n");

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

/** Hidden slides live in `<p:sld show="0">`; @jvmr/pptx-to-html ignores that bit. Read the flags in presentation order. */
async function readHiddenSlides(buffer) {
  try {
    const zip = await JSZip.loadAsync(buffer);
    const presFile = zip.file("ppt/presentation.xml");
    const relsFile = zip.file("ppt/_rels/presentation.xml.rels");
    if (!presFile || !relsFile) return [];
    const parser = new (new JSDOM()).window.DOMParser();
    const pres = parser.parseFromString(await presFile.async("string"), "application/xml");
    const rels = parser.parseFromString(await relsFile.async("string"), "application/xml");
    const relMap = new Map();
    for (const rel of [...rels.getElementsByTagName("*")]) {
      const id = rel.getAttribute("Id");
      const target = rel.getAttribute("Target");
      if (id && target) relMap.set(id, target);
    }
    const flags = [];
    for (const sldId of [...pres.getElementsByTagNameNS("*", "sldId")]) {
      const rid = sldId.getAttribute("r:id") || sldId.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
      const target = (relMap.get(rid) || "").replace(/\\/g, "/");
      let part = target.startsWith("/") ? target.slice(1) : "ppt/" + target;
      let xmlStr = await zip.file(part)?.async("string");
      if (!xmlStr) xmlStr = await zip.file(part.replace(/^ppt\/ppt\//, "ppt/"))?.async("string");
      if (!xmlStr) { flags.push(false); continue; }
      const doc = parser.parseFromString(xmlStr, "application/xml");
      flags.push(doc.documentElement?.getAttribute("show") === "0");
    }
    return flags;
  } catch {
    return [];
  }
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
    for (const child of [...el.children]) {
      if (isRendererBgDiv(child)) child.remove();
    }
    for (const [prop, value] of Object.entries(css)) el.style[prop] = value;
    backgrounds++;
  });
  return { html: doc.body.innerHTML, backgrounds, hidden };
}

/** Share repeated url(data:...) values through CSS custom properties (keeps huge decks small). */
function dedupeDataUrls(html) {
  // jsdom serializes double quotes inside style attributes as &quot;.
  const re = /url\((?:&quot;|&apos;|['"]?)(data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)(?:&quot;|&apos;|['"]?)\)/g;
  const counts = new Map();
  for (const m of html.matchAll(re)) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  const vars = new Map();
  for (const [url, n] of counts) if (n > 1) vars.set(url, `--ppt-img-${vars.size + 1}`);
  if (!vars.size) return { html, style: "" };
  const deduped = html.replace(re, (all, url) => (vars.has(url) ? `var(${vars.get(url)})` : all));
  const decls = [...vars.entries()].map(([url, name]) => `${name}:url("${url}")`).join(";");
  return { html: deduped, style: `<style id="ppt-deck-image-vars">:root{${decls}}</style>` };
}

const repaired = repairLineHeights(repairTables(body, pptxJson), pptxJson);
const hiddenFlags = await readHiddenSlides(ab);
const decorated = decorateSlides(repaired, pptxJson, hiddenFlags);
const deduped = dedupeDataUrls(decorated.html);
const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${path.basename(input, path.extname(input))}</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #eef1f7; }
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

const sizeMatch = body.match(/width:\s*(\d+(?:\.\d+)?)px;\s*height:\s*(\d+(?:\.\d+)?)px/);
const summary = {
  ok: true,
  input: path.resolve(input),
  output: out,
  slides: slides.length,
  slideWidth: sizeMatch ? Number(sizeMatch[1]) : null,
  slideHeight: sizeMatch ? Number(sizeMatch[2]) : null,
  characters: body.replace(/<[^>]+>/g, "").replace(/</g, "").replace(/\s+/g, " ").trim().length,
  images: (body.match(/<img\b/g) || []).length,
  bytes: Buffer.byteLength(html),
  tableRepair: !!pptxJson,
  hiddenSlides: decorated.hidden,
  backgrounds: decorated.backgrounds,
};

if (args.json) {
  console.log(JSON.stringify(summary));
} else {
  console.log(`PPTX imported: ${out}`);
  console.log(`  slides ${summary.slides} - size ${summary.slideWidth ?? "?"}x${summary.slideHeight ?? "?"}px - text ${summary.characters} chars - images ${summary.images} - hidden ${summary.hiddenSlides} - backgrounds ${summary.backgrounds}`);
  console.log(`  next: node scripts/validate.mjs ${path.relative(process.cwd(), out)} && node scripts/export.mjs ${path.relative(process.cwd(), out)} -o round-trip.pptx`);
}
