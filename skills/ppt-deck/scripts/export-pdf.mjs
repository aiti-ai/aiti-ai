#!/usr/bin/env node
/**
 * export-pdf.mjs - HTML deck -> PDF, two modes:
 *
 *   formatted (default)  Chromium print-to-PDF: keeps selectable text, vector shapes and links.
 *   image (--image)      one full-slide PNG per slide placed full-bleed in the PDF: highest
 *                        fidelity, text is not selectable.
 *
 * Both modes write one page per visible slide (slides with data-pptx-hidden="1" are skipped)
 * at the slide's native size (e.g. 1920x1080 px -> 20 x 11.25 in / 1440 x 810 pt).
 *
 * Usage:
 *   node scripts/export-pdf.mjs deck.ppt.html [-o deck.pdf] [--mode formatted|image] [--image]
 *        [--selector .slide] [--json]
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openDeck, parseArgs, withExt, prepareSyncedDeck } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), { booleans: ["image", "json"], aliases: { o: "output", s: "selector" } });
const html = args._[0];
if (!html || !existsSync(html)) {
  console.error("usage: node scripts/export-pdf.mjs <deck.ppt.html> [-o out.pdf] [--mode formatted|image] [--image] [--selector .slide] [--json]");
  process.exit(2);
}
// Sync ppt-* custom elements on a temp copy so PDF output never carries stale values.
const syncedDeck = prepareSyncedDeck(html);
const renderHtml = syncedDeck.path;
process.on("exit", () => syncedDeck.cleanup());
const mode = typeof args.mode === "string" ? args.mode : (args.image ? "image" : "formatted");
if (mode !== "formatted" && mode !== "image") {
  console.error(`invalid --mode: ${mode} (expected formatted or image)`);
  process.exit(2);
}
const selector = args.selector || ".slide";
const deckTitle = path.basename(html).replace(/\.ppt\.html$/i, "").replace(/\.[^.]+$/, "");
const defaultOut = html.replace(/\.ppt\.html$/i, "").replace(/\.[^.]+$/, "") + ".pdf";
const out = withExt(path.resolve(args.output || defaultOut), ".pdf");
const started = Date.now();

const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function measure(page) {
  return page.evaluate((sel) => {
    const els = [...document.querySelectorAll(sel)];
    if (!els.length) return null;
    const r = els[0].getBoundingClientRect();
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      count: els.length,
      hidden: els.map((e) => e.getAttribute("data-pptx-hidden") === "1"),
    };
  }, selector);
}

/** Chromium print-to-PDF: text, vectors and links stay live; CSS backgrounds print. */
async function runFormatted() {
  const { browser, page } = await openDeck(renderHtml, { width: 1920, height: 1080 });
  try {
    const meta = await measure(page);
    if (!meta || !meta.w || !meta.h) throw new Error(`no slide matched selector ${selector}`);
    const visibleCount = meta.hidden.filter((h) => !h).length;
    if (!visibleCount) throw new Error("no visible slides to export");
    await page.setViewportSize({ width: meta.w, height: meta.h });
    await page.evaluate((sel) => {
      const all = [...document.querySelectorAll(sel)];
      const visible = all.filter((el) => el.getAttribute("data-pptx-hidden") !== "1");
      // Hide everything outside the visible slides (title/player/narration/extra content) without moving slides.
      for (const slide of visible) {
        let node = slide;
        while (node && node !== document.body) {
          const parent = node.parentElement;
          if (!parent) break;
          for (const child of parent.children) {
            if (child === node) continue;
            if (!visible.some((v) => child === v || child.contains(v))) child.style.setProperty("display", "none", "important");
          }
          node = parent;
        }
      }
      for (const el of all) {
        if (!visible.includes(el)) { el.style.setProperty("display", "none", "important"); continue; }
        el.style.setProperty("margin", "0", "important");
      }
      visible.forEach((el, i) => {
        el.style.setProperty("break-after", i === visible.length - 1 ? "auto" : "page", "important");
        el.style.setProperty("page-break-after", i === visible.length - 1 ? "auto" : "always", "important");
      });
    }, selector);
    await page.evaluate((t) => { document.title = t; }, deckTitle);
    await page.addStyleTag({
      content: `@page { size: ${meta.w}px ${meta.h}px; margin: 0; }
@media print {
  html, body { margin: 0 !important; padding: 0 !important; }
  *, *::before, *::after { animation: none !important; transition: none !important; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
  [data-aiti-player] { display: none !important; }
}`,
    });
    const buf = await page.pdf({
      width: `${meta.w / 96}in`,
      height: `${meta.h / 96}in`,
      margin: { top: "0", right: "0", bottom: "0", left: "0" },
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: false,
    });
    return { meta, visibleCount, buf };
  } finally {
    await browser.close();
  }
}

/** Per-slide PNG screenshots placed full-bleed in the PDF (highest fidelity, raster). */
async function runImage() {
  const { browser, page } = await openDeck(renderHtml, { width: 1920, height: 1080 });
  try {
    const meta = await measure(page);
    if (!meta || !meta.w || !meta.h) throw new Error(`no slide matched selector ${selector}`);
    await page.setViewportSize({ width: meta.w, height: meta.h });
    const handles = await page.$$(selector);
    const shots = [];
    for (let i = 0; i < handles.length; i++) {
      if (meta.hidden[i]) continue;
      const png = await handles[i].screenshot({ type: "png" });
      shots.push(png.toString("base64"));
    }
    if (!shots.length) throw new Error("no visible slides to export");
    const title = escapeHtml(deckTitle);
    const pageHtml = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>
@page { size: ${meta.w}px ${meta.h}px; margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; }
img { display: block; width: ${meta.w}px; height: ${meta.h}px; break-after: page; page-break-after: always; }
img:last-child { break-after: auto; page-break-after: auto; }
</style></head><body>
${shots.map((b64) => `<img src="data:image/png;base64,${b64}">`).join("\n")}
</body></html>`;
    const pdfContext = await browser.newContext({ viewport: { width: meta.w, height: meta.h }, deviceScaleFactor: 1 });
    const pdfPage = await pdfContext.newPage();
    await pdfPage.setContent(pageHtml, { waitUntil: "networkidle", timeout: 300000 });
    const buf = await pdfPage.pdf({
      width: `${meta.w / 96}in`,
      height: `${meta.h / 96}in`,
      margin: { top: "0", right: "0", bottom: "0", left: "0" },
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: false,
    });
    return { meta, visibleCount: shots.length, buf };
  } finally {
    await browser.close();
  }
}

let result;
try {
  result = mode === "image" ? await runImage() : await runFormatted();
  result.buf = Buffer.from(result.buf);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, result.buf);
} catch (e) {
  console.error(`pdf export failed: ${(e && e.message) || e}`);
  process.exit(1);
}

const size = statSync(out).size;
const pages = (result.buf.toString("latin1").match(/\/Type\s*\/Page\b/g) || []).length;
const hiddenSkipped = result.meta.hidden.filter(Boolean).length;
const problems = [];
if (!result.buf.subarray(0, 5).equals(Buffer.from("%PDF-"))) problems.push("output is not a PDF");
if (pages !== result.visibleCount) problems.push(`PDF page count ${pages} does not match visible slides ${result.visibleCount}`);
if (!size) problems.push("output is empty");
const durationMs = Date.now() - started;
const summary = {
  ok: problems.length === 0,
  mode,
  output: out,
  size,
  pages,
  slides: result.visibleCount,
  hiddenSkipped,
  slideWidth: result.meta.w,
  slideHeight: result.meta.h,
  durationMs,
  problems,
};

if (args.json) {
  console.log(JSON.stringify(summary));
} else {
  console.log(`PDF export (${mode}): ${out}`);
  console.log(`  slides ${result.visibleCount} (hidden skipped ${hiddenSkipped}) - pages ${pages} - ${result.meta.w}x${result.meta.h}px`);
  console.log(`  size ${(size / 1024).toFixed(1)} KB - ${durationMs} ms`);
  if (problems.length) for (const p of problems) console.error(`  PROBLEM: ${p}`);
  else console.log("  => OK");
}
process.exit(summary.ok ? 0 : 1);
