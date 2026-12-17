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
import { parseArgs, withExt } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), { booleans: ["json"], aliases: { o: "output" } });
const input = args._[0];
if (!input) {
  console.error("usage: node scripts/import.mjs <deck.pptx> [-o deck.html] [--json]");
  process.exit(2);
}

let slides;
try {
  const buf = readFileSync(input);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  slides = await pptxToHtml(ab, { domParserFactory: () => new (new JSDOM()).window.DOMParser() });
} catch (e) {
  console.error(`import failed: ${(e && e.message) || e}`);
  process.exit(1);
}
if (!slides || !slides.length) {
  console.error("import failed: no slides in output");
  process.exit(1);
}

const body = slides.join("\n");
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
${body}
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
  characters: body.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().length,
  images: (body.match(/<img\b/g) || []).length,
  bytes: Buffer.byteLength(html),
};

if (args.json) {
  console.log(JSON.stringify(summary));
} else {
  console.log(`PPTX imported: ${out}`);
  console.log(`  slides ${summary.slides} - size ${summary.slideWidth ?? "?"}x${summary.slideHeight ?? "?"}px - text ${summary.characters} chars - images ${summary.images}`);
  console.log(`  next: node scripts/validate.mjs ${path.relative(process.cwd(), out)} && node scripts/export.mjs ${path.relative(process.cwd(), out)} -o round-trip.pptx`);
}
