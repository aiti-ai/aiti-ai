#!/usr/bin/env node
/**
 * export.mjs - HTML deck -> PPTX, the single conversion entry point.
 *
 * Two modes:
 *   editable (default)  native text boxes / shapes / tables via dom-to-pptx
 *   image (--image)     one full-slide screenshot per slide via Puppeteer + PptxGenJS
 *
 * After conversion the PPTX is reopened and inspected (slide count, text runs,
 * pictures, media size) so a silent empty export fails loudly.
 *
 * Usage:
 *   node scripts/export.mjs deck.html [-o out.pptx] [--image] [--selector .slide]
 *        [--width 10] [--height 5.625] [--browser-width 1920] [--browser-height 1080]
 *        [--template corp.pptx] [--base-layout "Title Slide"] [--lang zh-CN]
 *        [--no-pseudo] [--title T] [--author A] [--json]
 *
 * Dimensions --width/--height are in inches (default 10 x 5.625 = 16:9).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import puppeteer from "puppeteer";
import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";
import { openDeck, parseArgs, num, fmtBytes, withExt } from "./lib.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const args = parseArgs(process.argv.slice(2), {
  booleans: ["image", "json", "no-pseudo"],
  aliases: { o: "output", s: "selector" },
});
const html = args._[0];
if (!html) {
  console.error("usage: node scripts/export.mjs <deck.html> [-o out.pptx] [--image]");
  process.exit(2);
}
if (!existsSync(html)) {
  console.error(`input not found: ${html}`);
  process.exit(2);
}

const out = withExt(path.resolve(args.output || html.replace(/\.[^.]+$/, "") + ".pptx"), ".pptx");
const selector = args.selector || ".slide";
const started = Date.now();

/** Measure the first slide (imported decks keep their native size) and read hidden flags. */
async function detectSlideInfo() {
  const { browser, page } = await openDeck(html, { width: 1920, height: 1080 });
  try {
    return await page.evaluate((sel) => {
      const els = [...document.querySelectorAll(sel)];
      const el = els[0];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        w: Math.round(r.width),
        h: Math.round(r.height),
        hidden: els.map((e) => e.getAttribute("data-pptx-hidden") === "1"),
      };
    }, selector);
  } finally {
    await browser.close();
  }
}

const slideInfo = await detectSlideInfo();
const box = slideInfo;
if (!box || !box.w || !box.h) {
  console.error(`no slide matched selector ${selector}`);
  process.exit(1);
}
const hiddenFlags = slideInfo.hidden || [];
const browserWidth = num(args["browser-width"], box.w);
const browserHeight = num(args["browser-height"], box.h);
const widthIn = num(args.width, 10);
const heightIn = num(args.height, (widthIn * box.h) / box.w);

const D2P_BUNDLE = path.join(ROOT, "node_modules", "dom-to-pptx", "dist", "dom-to-pptx.bundle.js");

/**
 * Patch the injected dom-to-pptx bundle copy (never the installed package):
 *  - keep the original image data URL when no mask/filter/opacity/crop is needed
 *    (its canvas path always re-encodes at 2x as PNG, turning a 100 KB background
 *    photo into a 4 MB raster per slide),
 *  - otherwise rasterize at 1x instead of 2x.
 */
function patchedDomToPptxBundle() {
  if (!existsSync(D2P_BUNDLE)) throw new Error(`dom-to-pptx is not installed (${D2P_BUNDLE}); run npm install in ${ROOT}`);
  let src = readFileSync(D2P_BUNDLE, "utf8");
  const needle = "      img.onload = () => {\n        const canvas = document.createElement('canvas');\n        const scale = 2; // Double resolution";
  if (!src.includes(needle)) {
    // Upstream bundle changed shape: fall back to the naive 2x scale patch if possible.
    if (src.includes("const scale = 2; // Double resolution")) {
      src = src.replace("const scale = 2; // Double resolution", "const scale = 1; // ppt-deck: 1x raster");
      return src;
    }
    return src;
  }
  const fastPath = `      img.onload = () => {
        // ppt-deck: reuse the original image when no mask/filter/opacity/crop is needed.
        try {
          const zeroRadius = typeof radius === 'number' ? radius <= 0 : (!radius || ((radius.tl || 0) <= 0 && (radius.tr || 0) <= 0 && (radius.br || 0) <= 0 && (radius.bl || 0) <= 0));
          const fitOk = objectFit === 'fill' || objectFit === '100% 100%';
          const fillExact = objectFit === '100% 100%';
          const posOk = fillExact || !objectPosition || objectPosition === '50% 50%' || objectPosition === 'center' || objectPosition === 'center center';
          if (zeroRadius && filter === 'none' && opacity === 1 && fitOk && posOk && typeof img.src === 'string' && img.src.startsWith('data:')) {
            const sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height;
            if (sw > 0 && sh > 0 && Math.abs((sw / sh) - (targetW / targetH)) < 0.02) { resolve(img.src); return; }
          }
        } catch (e) {}
        const canvas = document.createElement('canvas');
        const scale = 1; // ppt-deck: 1x raster`;
  src = src.replace(needle, fastPath);
  return src;
}

/** Export the deck in-process with dom-to-pptx so we control the bundle patch and blob transfer. */
async function runEditable() {
  const bundle = patchedDomToPptxBundle();
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ppt-deck-d2p-"));
  const bundleFile = path.join(tmpDir, "bundle.js");
  writeFileSync(bundleFile, bundle);
  const browser = await puppeteer.launch({ headless: true, protocolTimeout: 900000 });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: browserWidth, height: browserHeight });
    await page.goto(pathToFileURL(path.resolve(html)).href, { waitUntil: "networkidle0", timeout: 300000 });
    await page.addScriptTag({ path: bundleFile });
    const hasLib = await page.evaluate(() => typeof window.domToPptx !== "undefined");
    if (!hasLib) throw new Error("dom-to-pptx bundle failed to load in the page");
    const pptxOpts = {
      ...(args.title ? { title: String(args.title) } : {}),
      ...(args.author ? { author: String(args.author) } : {}),
      ...(args.lang ? { lang: String(args.lang) } : {}),
      ...(args["base-layout"] ? { defaultBaseLayout: String(args["base-layout"]) } : {}),
      ...(args.template ? { template: readFileSync(path.resolve(args.template)).toString("base64"), _templateEncoding: "base64" } : {}),
      width: widthIn,
      height: heightIn,
      includePseudoElements: !args["no-pseudo"],
    };
    await page.evaluate(async (sel, opts) => {
      let o = opts;
      if (o && o._templateEncoding === "base64" && typeof o.template === "string") {
        const binary = atob(o.template);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        o = { ...o, template: bytes };
        delete o._templateEncoding;
      }
      const targets = Array.from(document.querySelectorAll(sel));
      if (!targets.length) throw new Error(`no elements matched selector ${sel}`);
      const blob = await window.domToPptx.exportToPptx(targets, { ...o, skipDownload: true });
      window.__pptDeckBlob = blob;
      return blob.size;
    }, selector, pptxOpts);
    const size = await page.evaluate(() => window.__pptDeckBlob.size);
    const CHUNK = 6 * 1024 * 1024;
    const parts = [];
    for (let offset = 0; offset < size; offset += CHUNK) {
      const b64 = await page.evaluate(async (off, len) => {
        const buf = new Uint8Array(await window.__pptDeckBlob.slice(off, off + len).arrayBuffer());
        let bin = "";
        const step = 0x8000;
        for (let i = 0; i < buf.length; i += step) bin += String.fromCharCode.apply(null, buf.subarray(i, i + step));
        return btoa(bin);
      }, offset, CHUNK);
      parts.push(Buffer.from(b64, "base64"));
    }
    writeFileSync(out, Buffer.concat(parts));
    return { stdout: "", stderr: "" };
  } finally {
    await browser.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Screenshot each slide and place it full-bleed on a PPTX slide. */
async function runImage() {
  const pptx = new PptxGenJS();
  const layoutName = "PPT_DECK_CUSTOM";
  pptx.defineLayout({ name: layoutName, width: widthIn, height: heightIn });
  pptx.layout = layoutName;
  const { browser, page } = await openDeck(html, { width: browserWidth, height: browserHeight });
  try {
    const slides = await page.$$(selector);
    if (!slides.length) throw new Error(`no elements matched ${selector}`);
    for (const el of slides) {
      if (await el.evaluate((n) => n.getAttribute("data-pptx-hidden") === "1")) continue;
      const png = await el.screenshot({ type: "png" });
      const slide = pptx.addSlide();
      slide.addImage({ data: "image/png;base64," + png.toString("base64"), x: 0, y: 0, w: widthIn, h: heightIn });
    }
  } finally {
    await browser.close();
  }
  await pptx.writeFile({ fileName: out });
}

/** Resolve slide order → part paths from presentation.xml + rels. */
async function slidePartOrder(zip) {
  const presFile = zip.file("ppt/presentation.xml");
  const relsFile = zip.file("ppt/_rels/presentation.xml.rels");
  if (!presFile || !relsFile) return [];
  const pres = await presFile.async("string");
  const rels = await relsFile.async("string");
  const relMap = new Map();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = m[0];
    const id = /\bId="([^"]+)"/.exec(tag)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(tag)?.[1];
    const type = /\bType="([^"]+)"/.exec(tag)?.[1] || "";
    if (id && target && type.endsWith("/slide")) relMap.set(id, target);
  }
  const order = [];
  for (const m of pres.matchAll(/<p:sldId\b[^>]*>/g)) {
    const rid = /\br:id="([^"]+)"/.exec(m[0])?.[1];
    const target = rid ? relMap.get(rid) : null;
    if (!target) continue;
    const norm = target.replace(/\\/g, "/").replace(/^\/+/, "");
    order.push(norm.startsWith("ppt/") ? norm : "ppt/" + norm.replace(/^\.\//, ""));
  }
  return order;
}

/** dom-to-pptx has no hidden-slide API: mark the exported slides `<p:sld show="0">`. */
async function applyHiddenSlides(pptxPath, flags) {
  const hiddenIdx = flags.map((h, i) => (h ? i : -1)).filter((i) => i >= 0);
  if (!hiddenIdx.length) return 0;
  const zip = await JSZip.loadAsync(readFileSync(pptxPath));
  const order = await slidePartOrder(zip);
  let applied = 0;
  for (const idx of hiddenIdx) {
    const part = order[idx];
    if (!part) continue;
    const file = zip.file(part);
    if (!file) continue;
    const xml = await file.async("string");
    const m = /<p:sld\b([^>]*)>/.exec(xml);
    if (!m) continue;
    const attrs = m[1];
    const next = /\bshow\s*=\s*"[^"]*"/.test(attrs)
      ? attrs.replace(/\bshow\s*=\s*"[^"]*"/, 'show="0"')
      : attrs + ' show="0"';
    zip.file(part, xml.slice(0, m.index) + `<p:sld${next}>` + xml.slice(m.index + m[0].length));
    applied++;
  }
  if (applied) {
    const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    writeFileSync(pptxPath, buf);
  }
  return applied;
}

/** Reopen the PPTX and report what actually landed inside. */
async function inspect() {
  const zip = await JSZip.loadAsync(readFileSync(out));
  const slideNames = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  let textRuns = 0;
  let pictures = 0;
  let tables = 0;
  let hiddenSlides = 0;
  for (const name of slideNames) {
    const xml = await zip.file(name).async("string");
    textRuns += (xml.match(/<a:t>/g) || []).length;
    pictures += (xml.match(/<p:pic>/g) || []).length;
    tables += (xml.match(/<a:tbl>/g) || []).length;
    if (/<p:sld\b[^>]*\bshow\s*=\s*"0"/.test(xml)) hiddenSlides++;
  }
  let mediaBytes = 0;
  let mediaFiles = 0;
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir || !name.startsWith("ppt/media/")) continue;
    mediaFiles++;
    mediaBytes += (await entry.async("nodebuffer")).length;
  }
  return { slides: slideNames.length, textRuns, pictures, tables, hiddenSlides, mediaFiles, mediaBytes };
}

const mode = args.image ? "image" : "editable";
const htmlBytes = statSync(html).size;
const BIG_HTML_BYTES = 32 * 1024 * 1024;
let stdout = "";
try {
  if (args.image) await runImage();
  else ({ stdout } = await runEditable());
} catch (e) {
  console.error(`export failed: ${e.message}`);
  if (htmlBytes > BIG_HTML_BYTES) {
    console.error(`hint: ${html} is ${fmtBytes(htmlBytes)} (> 32 MB); very large decks can fail inside dom-to-pptx — consider --image or splitting the deck.`);
  }
  process.exit(1);
}
if (!existsSync(out)) {
  console.error(`export finished but output is missing: ${out}`);
  process.exit(1);
}
if (mode === "editable") await applyHiddenSlides(out, hiddenFlags);
const info = await inspect();
if (mode === "image") info.hiddenSkipped = hiddenFlags.filter(Boolean).length;
const size = statSync(out).size;
const durationMs = Date.now() - started;
const problems = [];
if (!info.slides) problems.push("no slides in output");
if (mode === "editable" && info.textRuns === 0) problems.push("editable export produced no text runs (slides became images?)");
const summary = { ok: problems.length === 0, mode, output: out, size, durationMs, browserWidth, browserHeight, ...info, problems };

if (args.json) {
  console.log(JSON.stringify(summary));
} else {
  console.log(`PPTX export (${mode}): ${out}`);
  console.log(`  slides ${info.slides} - text runs ${info.textRuns} - pictures ${info.pictures} - tables ${info.tables} - hidden ${info.hiddenSlides}`);
  console.log(`  media ${info.mediaFiles} file(s) ${fmtBytes(info.mediaBytes)} - total ${fmtBytes(size)} - ${durationMs} ms`);
  if (stdout.trim()) console.log(stdout.trim().split("\n").map((l) => "  " + l).join("\n"));
  if (problems.length) for (const p of problems) console.error(`  PROBLEM: ${p}`);
  else console.log("  => OK");
}
process.exit(summary.ok ? 0 : 1);
