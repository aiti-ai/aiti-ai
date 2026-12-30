#!/usr/bin/env node
/**
 * validate.mjs - structural lint for an HTML slide deck before PPTX export.
 *
 * Checks every slide selected by --selector (default `.slide`):
 *   - fixed slide size (default 1920x1080)
 *   - content overflow (scroll size vs client size)
 *   - children extending outside the slide box
 *   - empty slides / too-small text
 *   - elements that cannot convert cleanly (video/audio/canvas/iframe/form controls)
 *   - position: fixed/sticky elements
 *
 * Usage:
 *   node scripts/validate.mjs deck.html [--selector .slide] [--width 1920] [--height 1080]
 *        [--min-font 24] [--strict] [--json]
 *
 * Exit code: 0 = no errors, 1 = errors (or warnings with --strict).
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { openDeck, parseArgs, num, prepareSyncedDeck } from "./lib.mjs";
import { readNarrationElements } from "./ppt-elements.mjs";

const args = parseArgs(process.argv.slice(2), {
  booleans: ["json", "strict"],
  aliases: { s: "selector" },
});
const html = args._[0];
if (!html) {
  console.error("usage: node scripts/validate.mjs <deck.html> [--selector .slide] [--strict] [--json]");
  process.exit(2);
}

const selector = args.selector || ".slide";

const syncedDeck = prepareSyncedDeck(html);
const renderHtml = syncedDeck.path;
process.on("exit", () => syncedDeck.cleanup());
const { browser, page } = await openDeck(renderHtml, { width: 1920, height: 1080 });
let slides;
let width;
let height;
try {
  // Imported decks may be smaller than 1920x1080 (native PPTX size, e.g. 960x540).
  // Measure the first slide unless the caller pinned the size explicitly.
  const box = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  }, selector);
  width = num(args.width, box?.w || 1920);
  height = num(args.height, box?.h || 1080);
  // 24px on a 1080px-tall slide = readable 10pt in PowerPoint; scale with the slide.
  const minFont = num(args["min-font"], Math.max(8, Math.round((height * 24) / 1080)));
  slides = await page.evaluate(
    ({ selector, width, height, minFont }) => {
      const nodes = [...document.querySelectorAll(selector)];
      const UNSUPPORTED = {
        video: "unsupported-media",
        audio: "unsupported-media",
        canvas: "canvas-fallback",
        iframe: "nested-iframe",
        input: "form-control",
        textarea: "form-control",
        select: "form-control",
      };
      return nodes.map((slide, index) => {
        const issues = [];
        const sr = slide.getBoundingClientRect();
        if (Math.abs(sr.width - width) > 1 || Math.abs(sr.height - height) > 1) {
          issues.push({
            level: "warn",
            code: "slide-size",
            message: `slide box is ${Math.round(sr.width)}x${Math.round(sr.height)}, expected ${width}x${height}`,
          });
        }
        if (slide.scrollWidth > slide.clientWidth + 1 || slide.scrollHeight > slide.clientHeight + 1) {
          issues.push({
            level: "error",
            code: "overflow",
            message: `content overflows: scroll ${slide.scrollWidth}x${slide.scrollHeight} > client ${slide.clientWidth}x${slide.clientHeight}`,
          });
        }
        let outOfBounds = 0;
        let fixed = 0;
        let smallText = 0;
        const tinySamples = [];
        for (const el of slide.querySelectorAll("*")) {
          if (el.closest("ppt-header, ppt-footer, ppt-page-number, ppt-background, ppt-narration")) continue;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            if (r.left < sr.left - 2 || r.top < sr.top - 2 || r.right > sr.right + 2 || r.bottom > sr.bottom + 2) outOfBounds++;
          }
          const cs = getComputedStyle(el);
          if (cs.position === "fixed" || cs.position === "sticky") fixed++;
          const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
          if (hasText) {
            const fs = parseFloat(cs.fontSize);
            if (fs < minFont) {
              smallText++;
              if (tinySamples.length < 3) tinySamples.push(`${el.tagName.toLowerCase()} ${fs.toFixed(1)}px`);
            }
          }
        }
        if (outOfBounds) {
          issues.push({ level: "warn", code: "out-of-bounds", message: `${outOfBounds} element(s) extend beyond the slide box` });
        }
        if (fixed) {
          issues.push({ level: "warn", code: "fixed-position", message: `${fixed} fixed/sticky element(s) may repeat or overlay on every slide` });
        }
        if (smallText) {
          issues.push({ level: "warn", code: "small-text", message: `${smallText} text element(s) below ${minFont}px (${tinySamples.join(", ")})` });
        }
        if (!(slide.innerText || "").trim()) {
          issues.push({ level: "warn", code: "empty-slide", message: "slide has no text content" });
        }
        for (const [tag, code] of Object.entries(UNSUPPORTED)) {
          const n = slide.querySelectorAll(tag).length;
          if (n) issues.push({ level: "warn", code, message: `${n} <${tag}> element(s) may not convert cleanly` });
        }
        return { index: index + 1, issues };
      });
    },
    { selector, width, height, minFont },
  );
} finally {
  await browser.close();
}

// Narration elements: recorded/attached clips must exist inside the deck directory.
const deckDir = path.dirname(path.resolve(html));
for (const [i, n] of readNarrationElements(html).entries()) {
  if (!n || !slides[i]) continue;
  if ((n.source === "record" || n.source === "upload") && !n.src) {
    slides[i].issues.push({ level: "warn", code: "narration-src-missing", message: `<ppt-narration source="${n.source}"> has no src` });
  }
  if (n.src) {
    const abs = path.resolve(deckDir, n.src);
    if (!abs.startsWith(deckDir + path.sep) || !existsSync(abs) || !statSync(abs).isFile()) {
      slides[i].issues.push({ level: "warn", code: "narration-file-missing", message: `narration audio not found: ${n.src}` });
    }
  }
}

const errors = slides.reduce((n, s) => n + s.issues.filter((i) => i.level === "error").length, 0);
const warnings = slides.reduce((n, s) => n + s.issues.filter((i) => i.level === "warn").length, 0);
const staleElements = !!syncedDeck.stale;
const report = { ok: errors === 0 && (!args.strict || warnings === 0), slides: slides.length, errors, warnings, selector, staleElements, details: slides };

if (args.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`PPT deck validation: ${html}`);
  console.log(`  selector ${selector} - ${slides.length} slide(s) ${width}x${height}`);
  if (staleElements) console.log("  note: ppt-* custom elements were stale - synced on a temp copy (run `ppt-elements.mjs sync <deck>` to update the file)");
  for (const s of slides) {
    if (!s.issues.length) { console.log(`  slide ${s.index}: ok`); continue; }
    for (const i of s.issues) console.log(`  slide ${s.index}: [${i.level}] ${i.code} - ${i.message}`);
  }
  console.log(`  => ${report.ok ? "PASS" : "FAIL"} (${errors} error(s), ${warnings} warning(s))`);
}
process.exit(report.ok ? 0 : 1);
