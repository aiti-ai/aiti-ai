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
import { pptxToHtml } from "@jvmr/pptx-to-html";
// pptxtojson has no usable CJS/ESM root export (UMD exports nothing); its ESM build is the entry.
import { parse as parsePptxJson } from "pptxtojson/dist/index.js";
import { parseArgs, withExt } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), { booleans: ["json"], aliases: { o: "output" } });
const input = args._[0];
if (!input) {
  console.error("usage: node scripts/import.mjs <deck.pptx> [-o deck.html] [--json]");
  process.exit(2);
}

let slides;
let pptxJson = null;
try {
  const buf = readFileSync(input);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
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

const repaired = repairLineHeights(repairTables(body, pptxJson), pptxJson);
const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${path.basename(input, path.extname(input))}</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #eef1f7; }
</style>
</head>
<body>
${repaired}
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
};

if (args.json) {
  console.log(JSON.stringify(summary));
} else {
  console.log(`PPTX imported: ${out}`);
  console.log(`  slides ${summary.slides} - size ${summary.slideWidth ?? "?"}x${summary.slideHeight ?? "?"}px - text ${summary.characters} chars - images ${summary.images}`);
  console.log(`  next: node scripts/validate.mjs ${path.relative(process.cwd(), out)} && node scripts/export.mjs ${path.relative(process.cwd(), out)} -o round-trip.pptx`);
}
