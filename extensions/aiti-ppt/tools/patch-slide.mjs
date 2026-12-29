#!/usr/bin/env node
/**
 * patch-slide.mjs — replace one slide's HTML inside a `.ppt.html` deck.
 *
 * Used by the AI conflict-resolution flow (merge base/local/remote snapshots
 * into a file, then write it back without touching other pages):
 *
 *   node tools/patch-slide.mjs --deck /path/deck.ppt.html --index 2 --html /path/merged.html
 *
 * Prints a JSON line: { ok, deck, index, hash, slideCount, mtimeMs, bytes }.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { indexDeckFile, patchDeckSlide, slideHtmlHash } from "../deck-index.ts";

function argOf(name) {
  const args = process.argv.slice(2);
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function fail(msg, code = 1) {
  console.error("[patch-slide] " + msg);
  process.exit(code);
}

const deck = argOf("--deck");
const indexRaw = argOf("--index");
const htmlFile = argOf("--html");
if (!deck || !htmlFile || indexRaw === undefined) {
  fail("usage: node tools/patch-slide.mjs --deck <path.ppt.html> --index <n> --html <file>", 2);
}
const index = Number(indexRaw);
if (!Number.isInteger(index) || index < 0) fail("--index must be a non-negative integer", 2);
if (!existsSync(deck)) fail("deck not found: " + deck);
if (!existsSync(htmlFile)) fail("html file not found: " + htmlFile);

let html;
try { html = readFileSync(htmlFile, "utf8"); } catch (e) { fail("cannot read html file: " + e.message); }
if (!html.trim()) fail("html file is empty");
if (html.includes("<script")) fail("html file must not contain <script> tags; refusing to patch", 1);

const cacheDir = path.join(os.tmpdir(), "aiti-ppt-patch-cache");
try { mkdirSync(cacheDir, { recursive: true }); } catch { /* ignore */ }

try {
  const manifest = await indexDeckFile(deck, cacheDir);
  if (index >= manifest.slideCount) fail(`index ${index} out of range (slideCount ${manifest.slideCount})`, 1);
  patchDeckSlide(deck, manifest, index, html);
  const next = await indexDeckFile(deck, cacheDir);
  const out = {
    ok: true,
    deck,
    index,
    hash: slideHtmlHash(html),
    slideCount: next.slideCount,
    mtimeMs: next.mtimeMs,
    bytes: next.bytes,
  };
  if (process.argv.includes("--print")) out.html = html;
  console.log(JSON.stringify(out));
} catch (e) {
  fail((e && e.message) || String(e));
}
