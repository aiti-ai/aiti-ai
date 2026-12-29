/**
 * aiti-ppt PDF export API: formatted (selectable text/vector) and image (per-slide PNG) modes.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.AITI_PPT_SKILL_DIR = path.resolve(HERE, "../../skills/ppt-deck");

const ext = (await import("./index.ts")).default;
const TMP = mkdtempSync(path.join(tmpdir(), "aiti-ppt-pdf-test-"));
const WORK = path.join(TMP, "workspace");
mkdirSync(WORK, { recursive: true });

const HTML = `<!-- aiti-ppt-deck:1 -->
<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>PDF Test</title>
<style>
.slide { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: #ffffff; color: #111111; font-family: Arial, sans-serif; }
.slide h1 { font-size: 96px; margin: 120px; }
</style></head><body>
<section class="slide"><h1>First slide</h1></section>
<section class="slide" data-pptx-hidden="1"><h1>Hidden slide</h1></section>
<section class="slide"><h1>Second slide</h1></section>
</body></html>
`;

function ctx() {
  return {
    path: ["export-pdf"],
    searchParams: new URLSearchParams(),
    cacheDir: WORK,
    stateDir: WORK,
    configDir: WORK,
  };
}

const post = (body) => new Request("http://127.0.0.1/api/extensions/aiti-ppt/export-pdf", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("POST /export-pdf writes formatted and image PDFs, skipping hidden slides", async () => {
  const deckPath = path.join(WORK, "pdf deck.ppt.html");
  writeFileSync(deckPath, HTML);
  const expectedOut = path.join(WORK, "pdf deck.pdf");

  const formattedRes = await ext.server.api(post({ deckPath, mode: "formatted" }), ctx());
  assert.equal(formattedRes.status, 200);
  const formatted = await formattedRes.json();
  assert.equal(formatted.ok, true);
  assert.equal(formatted.mode, "formatted");
  assert.equal(formatted.path, expectedOut);
  assert.equal(formatted.output, expectedOut);
  assert.equal(formatted.summary.pages, 2);
  assert.equal(formatted.summary.slides, 2);
  assert.equal(formatted.summary.hiddenSkipped, 1);
  assert.equal(formatted.summary.slideWidth, 1920);
  assert.equal(formatted.summary.slideHeight, 1080);
  const formattedBytes = readFileSync(expectedOut);
  assert.ok(formattedBytes.subarray(0, 5).equals(Buffer.from("%PDF-")));
  assert.match(formattedBytes.toString("latin1"), /\/Type\s*\/Font\b/, "formatted PDF keeps selectable text fonts");
  assert.equal(readFileSync(deckPath, "utf8"), HTML, "PDF export must not modify the deck");

  const imageRes = await ext.server.api(post({ deckPath, mode: "image" }), ctx());
  assert.equal(imageRes.status, 200);
  const image = await imageRes.json();
  assert.equal(image.ok, true);
  assert.equal(image.mode, "image");
  assert.equal(image.path, expectedOut);
  assert.equal(image.summary.pages, 2);
  assert.equal(image.summary.hiddenSkipped, 1);
  const imageBytes = readFileSync(expectedOut);
  assert.ok(imageBytes.subarray(0, 5).equals(Buffer.from("%PDF-")));
  assert.doesNotMatch(imageBytes.toString("latin1"), /\/Type\s*\/Font\b/, "image PDF is raster-only");
  assert.equal(readFileSync(deckPath, "utf8"), HTML);
});

test("POST /export-pdf validates the deck path", async () => {
  const bad = await ext.server.api(post({ deckPath: path.join(WORK, "nope.ppt.html") }), ctx());
  assert.equal(bad.status, 400);
  const wrongExt = path.join(WORK, "deck.html");
  writeFileSync(wrongExt, HTML);
  const bad2 = await ext.server.api(post({ deckPath: wrongExt }), ctx());
  assert.equal(bad2.status, 400);
});

test.after(() => {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});
