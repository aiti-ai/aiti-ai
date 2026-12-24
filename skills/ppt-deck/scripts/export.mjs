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
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

/** Measure the first slide so imported decks (e.g. 960x540) keep their native size. */
async function detectSlideBox() {
  const { browser, page } = await openDeck(html, { width: 1920, height: 1080 });
  try {
    return await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    }, selector);
  } finally {
    await browser.close();
  }
}

const box = await detectSlideBox();
if (!box || !box.w || !box.h) {
  console.error(`no slide matched selector ${selector}`);
  process.exit(1);
}
const browserWidth = num(args["browser-width"], box.w);
const browserHeight = num(args["browser-height"], box.h);
const widthIn = num(args.width, 10);
const heightIn = num(args.height, (widthIn * box.h) / box.w);

/** Run the dom-to-pptx CLI from this skill's own node_modules. */
function runEditable() {
  const bin = path.join(ROOT, "node_modules", "dom-to-pptx", "bin", "cli-main.js");
  if (!existsSync(bin)) throw new Error(`dom-to-pptx is not installed (${bin}); run npm install in ${ROOT}`);
  const cliArgs = ["export", path.resolve(html), "-o", out, "--selector", selector, "--width", String(widthIn), "--height", String(heightIn), "--browser-width", String(browserWidth), "--browser-height", String(browserHeight)];
  if (args.template) cliArgs.push("--template", path.resolve(args.template));
  if (args["base-layout"]) cliArgs.push("--base-layout", String(args["base-layout"]));
  if (args.lang) cliArgs.push("--lang", String(args.lang));
  if (args["no-pseudo"]) cliArgs.push("--no-pseudo");
  if (args.title) cliArgs.push("--title", String(args.title));
  if (args.author) cliArgs.push("--author", String(args.author));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...cliArgs], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`dom-to-pptx exited ${code}\n${stderr || stdout}`));
    });
  });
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
      const png = await el.screenshot({ type: "png" });
      const slide = pptx.addSlide();
      slide.addImage({ data: "image/png;base64," + png.toString("base64"), x: 0, y: 0, w: widthIn, h: heightIn });
    }
  } finally {
    await browser.close();
  }
  await pptx.writeFile({ fileName: out });
}

/** Reopen the PPTX and report what actually landed inside. */
async function inspect() {
  const zip = await JSZip.loadAsync(readFileSync(out));
  const slideNames = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  let textRuns = 0;
  let pictures = 0;
  let tables = 0;
  for (const name of slideNames) {
    const xml = await zip.file(name).async("string");
    textRuns += (xml.match(/<a:t>/g) || []).length;
    pictures += (xml.match(/<p:pic>/g) || []).length;
    tables += (xml.match(/<a:tbl>/g) || []).length;
  }
  let mediaBytes = 0;
  let mediaFiles = 0;
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir || !name.startsWith("ppt/media/")) continue;
    mediaFiles++;
    mediaBytes += (await entry.async("nodebuffer")).length;
  }
  return { slides: slideNames.length, textRuns, pictures, tables, mediaFiles, mediaBytes };
}

const mode = args.image ? "image" : "editable";
let stdout = "";
try {
  if (args.image) await runImage();
  else ({ stdout } = await runEditable());
} catch (e) {
  console.error(`export failed: ${e.message}`);
  process.exit(1);
}
if (!existsSync(out)) {
  console.error(`export finished but output is missing: ${out}`);
  process.exit(1);
}
const info = await inspect();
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
  console.log(`  slides ${info.slides} - text runs ${info.textRuns} - pictures ${info.pictures} - tables ${info.tables}`);
  console.log(`  media ${info.mediaFiles} file(s) ${fmtBytes(info.mediaBytes)} - total ${fmtBytes(size)} - ${durationMs} ms`);
  if (stdout.trim()) console.log(stdout.trim().split("\n").map((l) => "  " + l).join("\n"));
  if (problems.length) for (const p of problems) console.error(`  PROBLEM: ${p}`);
  else console.log("  => OK");
}
process.exit(summary.ok ? 0 : 1);
