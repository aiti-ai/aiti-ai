#!/usr/bin/env node
/**
 * smoke.mjs - end-to-end self test for the ppt-deck toolkit.
 *
 * Runs the same entry points a user would:
 *   validate -> editable export -> image export
 * and asserts the outputs are non-empty and structurally sane.
 *
 * Usage: node scripts/smoke.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pptxFillToCss, patchDomToPptxBundleSource } from "./lib.mjs";
import JSZip from "jszip";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEMO = path.join(ROOT, "demo", "slides.html");
const dir = mkdtempSync(path.join(os.tmpdir(), "ppt-deck-smoke-"));

function run(script, args) {
  const stdout = execFileSync(process.execPath, [path.join(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return JSON.parse(stdout);
}

let failed = false;
function check(name, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
  if (!cond) failed = true;
}

try {
  const solid = pptxFillToCss({ type: "color", value: "#123456" });
  check("fill->css: solid", solid?.backgroundColor === "#123456", JSON.stringify(solid));
  const grad = pptxFillToCss({ type: "gradient", value: { rot: 217, path: "line", colors: [{ pos: "0%", color: "#000000" }, { pos: "100%", color: "#ffffff" }] } });
  check("fill->css: gradient angle", /^linear-gradient\(307deg,/.test(grad?.backgroundImage || ""), grad?.backgroundImage);
  const imgFill = pptxFillToCss({ type: "image", value: { base64: "data:image/png;base64,AAAA" } });
  check("fill->css: image", /url\("data:image\/png;base64,AAAA"\)/.test(imgFill?.backgroundImage || ""), imgFill?.backgroundImage);

  const demoSource = readFileSync(DEMO, "utf8");
  check("demo: deck marker + AI hint header", demoSource.startsWith("<!-- aiti-ppt-deck:1 -->\n<!DOCTYPE html>\n<!-- aiti-ppt-deck-ai:2"));

  const v = run("validate.mjs", [DEMO, "--json"]);
  check("validate: demo passes", v.ok && v.slides === 4, `${v.slides} slides, ${v.errors} errors, ${v.warnings} warnings`);

  const editable = run("export.mjs", [DEMO, "--json", "-o", path.join(dir, "editable.pptx")]);
  check("export editable: slide count", editable.slides === 4, String(editable.slides));
  check("export editable: native text", editable.textRuns > 0, `${editable.textRuns} text runs`);
  check("export editable: table preserved", editable.tables >= 1, `${editable.tables} table(s)`);

  // Round trip: PPTX -> HTML (existing @jvmr/pptx-to-html renderer) -> PPTX again.
  const importedHtml = path.join(dir, "imported.html");
  const imported = run("import.mjs", [path.join(dir, "editable.pptx"), "--json", "-o", importedHtml]);
  check("import PPTX: slide count", imported.slides === 4, String(imported.slides));
  check("import PPTX: text present", imported.characters > 50, `${imported.characters} chars`);
  check("import PPTX: background injected", imported.backgrounds >= 1, `${imported.backgrounds} slide(s)`);
  const importedHtmlText = readFileSync(importedHtml, "utf8");
  check("import PPTX: slide background style", /class="slide"[^>]*background-(color|image)/.test(importedHtmlText));
  check("import PPTX: deck marker + AI hint header", importedHtmlText.startsWith("<!-- aiti-ppt-deck:1 -->\n<!DOCTYPE html>\n<!-- aiti-ppt-deck-ai:2"));
  check("import PPTX: AI hint links the full spec", importedHtmlText.includes("https://aiti.pw/guide/ppt-html-spec.html"));
  const roundTrip = run("export.mjs", [importedHtml, "--json", "-o", path.join(dir, "round-trip.pptx")]);
  check("round trip: slide count", roundTrip.slides === 4, String(roundTrip.slides));
  check("round trip: text preserved", roundTrip.textRuns > 0, `${roundTrip.textRuns} text runs`);

  // Hidden slides: data-pptx-hidden on a .slide survives export -> import -> export.
  const demoHtml = readFileSync(DEMO, "utf8");
  const tag = '<section class="slide">';
  const first = demoHtml.indexOf(tag);
  const second = demoHtml.indexOf(tag, first + 1);
  if (second < 0) throw new Error("demo has fewer than 2 plain slides");
  const hiddenTail = demoHtml.slice(second + tag.length - 1);
  const hiddenHtmlText = demoHtml.slice(0, second) + '<section class="slide" data-pptx-hidden="1">' + hiddenTail;
  const hiddenHtml = path.join(dir, "hidden.html");
  writeFileSync(hiddenHtml, hiddenHtmlText);
  const hiddenExport = run("export.mjs", [hiddenHtml, "--json", "-o", path.join(dir, "hidden.pptx")]);
  check("hidden: export marks one slide", hiddenExport.hiddenSlides === 1, String(hiddenExport.hiddenSlides));
  const hiddenImported = run("import.mjs", [path.join(dir, "hidden.pptx"), "--json", "-o", path.join(dir, "hidden-imported.html")]);
  check("hidden: import reads flag", hiddenImported.hiddenSlides === 1, String(hiddenImported.hiddenSlides));
  const hiddenImportedText = readFileSync(path.join(dir, "hidden-imported.html"), "utf8");
  check("hidden: data-pptx-hidden in html", hiddenImportedText.includes('data-pptx-hidden="1"'));
  const hiddenRoundTrip = run("export.mjs", [path.join(dir, "hidden-imported.html"), "--json", "-o", path.join(dir, "hidden-rt.pptx")]);
  check("hidden: round trip keeps flag", hiddenRoundTrip.hiddenSlides === 1, String(hiddenRoundTrip.hiddenSlides));
  const hiddenImage = run("export.mjs", [hiddenHtml, "--image", "--json", "-o", path.join(dir, "hidden-image.pptx")]);
  check("hidden: image export skips hidden slide", hiddenImage.slides === 3 && hiddenImage.hiddenSkipped === 1, `${hiddenImage.slides} slides, skipped ${hiddenImage.hiddenSkipped}`);

  const image = run("export.mjs", [DEMO, "--image", "--json", "-o", path.join(dir, "image.pptx")]);
  check("export image: slide count", image.slides === 4, String(image.slides));
  check("export image: full-slide pictures", image.pictures === 4, `${image.pictures} picture(s)`);

  const pdfFormatted = run("export-pdf.mjs", [DEMO, "-o", path.join(dir, "demo-formatted.pdf"), "--json"]);
  check("pdf formatted: pages", pdfFormatted.ok && pdfFormatted.mode === "formatted" && pdfFormatted.pages === 4, `${pdfFormatted.pages} pages`);
  check("pdf formatted: selectable text fonts", /\/Type\s*\/Font\b/.test(readFileSync(pdfFormatted.output, "latin1")));
  const pdfImage = run("export-pdf.mjs", [DEMO, "--image", "-o", path.join(dir, "demo-image.pdf"), "--json"]);
  check("pdf image: pages", pdfImage.ok && pdfImage.mode === "image" && pdfImage.pages === 4, `${pdfImage.pages} pages`);
  check("pdf image: raster pages", !/\/Type\s*\/Font\b/.test(readFileSync(pdfImage.output, "latin1")));

  // dom-to-pptx bundle patch: keep an unmodified data-URL image at its source size
  const bundlePath = path.join(ROOT, "vendor", "dom-to-pptx.bundle.js");
  const patched = patchDomToPptxBundleSource(readFileSync(bundlePath, "utf8"));
  check("bundle patch applies", patched.patched, `scale=${patched.scalePatched} fastPath=${patched.fastPathPatched}`);

  const PNG_40x20 = "iVBORw0KGgoAAAANSUhEUgAAACgAAAAUCAIAAABwJOjsAAAAJ0lEQVR4nGPUCDjBMBCAaUBsHbV41OJRi0ctHrV41OJRi0ctHhAAAJUYAWiONc+2AAAAAElFTkSuQmCC";
  const imgHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>.slide p{margin:0}</style></head><body>
<div class="slide" style="position:relative;width:960px;height:540px;overflow:hidden;background-color:#fff;">
  <div style="position:absolute;left:50px;top:50px;width:200px;height:100px;background-image:url('data:image/png;base64,${PNG_40x20}');background-size:100% 100%;"></div>
  <div style="position:absolute;left:300px;top:50px;font-family:Arial;font-size:14px;color:#000;">label</div>
</div></body></html>`;
  const imgHtmlFile = path.join(dir, "img-passthrough.html");
  writeFileSync(imgHtmlFile, imgHtml);
  const ip = run("export.mjs", [imgHtmlFile, "--json", "-o", path.join(dir, "img-passthrough.pptx")]);
  const zip = await JSZip.loadAsync(readFileSync(ip.output));
  const media = Object.keys(zip.files).filter((n) => n.startsWith("ppt/media/") && !zip.files[n].dir);
  let dims = null;
  for (const m of media) {
    const b = await zip.file(m).async("nodebuffer");
    if (b[0] === 0x89 && b[1] === 0x50) dims = [b.readUInt32BE(16), b.readUInt32BE(20)];
  }
  check("export: image stays original (no 2x raster)", dims && dims[0] === 40 && dims[1] === 20, dims ? `${dims[0]}x${dims[1]}` : "no png");
} catch (e) {
  console.error(e.stdout || e.message);
  failed = true;
} finally {
  if (failed) console.error(`artifacts kept for inspection: ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
