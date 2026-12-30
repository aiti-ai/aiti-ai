#!/usr/bin/env node
/**
 * preview.mjs - render every slide of an HTML deck to a PNG for visual review.
 *
 * Usage:
 *   node scripts/preview.mjs deck.html [--out DIR] [--selector .slide] [--width 1920] [--height 1080] [--skip-hidden]
 *
 * Prints one absolute PNG path per slide. The images are exactly what the
 * image-fidelity PPTX export embeds, so they double as its visual baseline.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openDeck, parseArgs, num, prepareSyncedDeck } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), { aliases: { s: "selector" }, booleans: ["skip-hidden"] });
const html = args._[0];
if (!html) {
  console.error("usage: node scripts/preview.mjs <deck.html> [--out DIR] [--selector .slide]");
  process.exit(2);
}
const selector = args.selector || ".slide";
const width = num(args.width, 1920);
const height = num(args.height, 1080);
const outDir = path.resolve(args.out || "preview");
const syncedDeck = prepareSyncedDeck(html);
const renderHtml = syncedDeck.path;
process.on("exit", () => syncedDeck.cleanup());
mkdirSync(outDir, { recursive: true });

const base = path.basename(html).replace(/\.[^.]+$/, "");
const { browser, page } = await openDeck(renderHtml, { width, height });
try {
  const all = await page.$$(selector);
  if (!all.length) {
    console.error(`no elements matched ${selector}`);
    process.exit(1);
  }
  const skipHidden = args["skip-hidden"] === true;
  const slides = [];
  for (const handle of all) {
    if (skipHidden) {
      const hidden = await handle.evaluate((el) => el.getAttribute("data-pptx-hidden") === "1");
      if (hidden) continue;
    }
    slides.push(handle);
  }
  if (!slides.length) {
    console.error(`no visible elements matched ${selector} (all hidden)`);
    process.exit(1);
  }
  for (let i = 0; i < slides.length; i++) {
    const file = path.join(outDir, `${base}-${i + 1}.png`);
    const buf = await slides[i].screenshot({ type: "png" });
    writeFileSync(file, buf);
    console.log(file);
  }
} finally {
  await browser.close();
}
