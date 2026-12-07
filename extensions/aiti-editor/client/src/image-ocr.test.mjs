/**
 * aiti-editor · OCR text layer (client) tests.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-editor/client/src/image-ocr.test.mjs
 *
 * The layer's value is entirely in two things that are easy to break silently:
 *   1) geometry — every word span sits at the OCR pixel box, inside a container that
 *      carries the image's own transform (so zoom/rotate need no re-measurement);
 *   2) clipboard text — separators (Latin↔Latin, Latin↔CJK yes; CJK↔CJK no) and one
 *      <br> per line, otherwise a drag copies "HelloWorld" and merges lines.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { groupLines, wordsToText, needsSpace } = await import("./image-ocr-text.ts");

const layerSrc = await readFile(new URL("./image-ocr.tsx", import.meta.url), "utf8");
const viewerSrc = await readFile(new URL("./image-viewer.tsx", import.meta.url), "utf8");

const W = (text, left, top, width = 40, height = 26) => ({ text, left, top, width, height, conf: 90 });

test("groupLines: same baseline joins, a new top starts a line", () => {
  const lines = groupLines([W("a", 0, 10), W("b", 50, 12), W("c", 0, 60), W("d", 50, 61)]);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].map((w) => w.text), ["a", "b"]);
  assert.deepEqual(lines[1].map((w) => w.text), ["c", "d"]);
});

test("needsSpace: only CJK↔CJK skips the separator", () => {
  assert.equal(needsSpace("Hello", "World"), true);
  assert.equal(needsSpace("World", "你"), true);
  assert.equal(needsSpace("你", "好"), false);
  assert.equal(needsSpace("世界", "Second"), true);
});

test("wordsToText: Latin words get spaces, CJK neighbours do not, lines split", () => {
  const words = [W("Hello", 0, 0), W("World", 60, 0), W("你", 140, 0), W("好", 170, 0), W("世界", 200, 0), W("Second", 0, 50), W("line", 70, 50)];
  assert.equal(wordsToText(words), "Hello World 你好世界\nSecond line");
});

test("layer: spans are absolute in image pixels and the container carries the image transform", () => {
  assert.match(layerSrc, /left: w\.left,/);
  assert.match(layerSrc, /top: w\.top,/);
  assert.match(layerSrc, /width: w\.width \+ Math\.max\(2, w\.width \* 0\.04\)/);
  // same transform string as the <img> in the viewer → alignment at any zoom/rotation
  assert.match(layerSrc, /translate\(-50%,-50%\) translate\(\$\{pos\.x\}px,\$\{pos\.y\}px\) rotate\(\$\{rot\}deg\) scale\(\$\{scale\}\)/);
  assert.match(viewerSrc, /translate\(-50%,-50%\) translate\(\$\{pos\.x\}px,\$\{pos\.y\}px\) rotate\(\$\{rot\}deg\) scale\(\$\{scale\}\)/);
});

test("layer: transparent text that stays selectable, and a <br> per line for multi-line copy", () => {
  assert.match(layerSrc, /color: "transparent"/);
  assert.match(layerSrc, /whiteSpace: "pre"/);
  assert.match(layerSrc, /children\.push\(<br key=\{"br" \+ li\} \/>\)/);
  // pan mode must not steal pointer events from the drag-to-pan gesture
  assert.match(layerSrc, /pointerEvents: interactive \? "auto" : "none"/);
  assert.match(layerSrc, /userSelect: interactive \? "text" : "none"/);
});

test("viewer: recognition is on demand, resets per image, and can be cancelled", () => {
  // the toolbar button only appears when the server can OCR
  assert.match(viewerSrc, /ocrStatus\(\)\.then/);
  assert.match(viewerSrc, /ocrAvailable \? tbtn\(/);
  // src change aborts the in-flight request and clears the previous result
  assert.match(viewerSrc, /ocrAbortRef\.current\?\.abort\(\)/);
  assert.match(viewerSrc, /setOcrState\("idle"\); setOcrWords\(\[\]\)/);
  // re-run ignores the cache (the ↻ button)
  assert.match(viewerSrc, /runOcr\(true\)/);
  // text-only providers (MCP) fall back to a copyable panel instead of a layer
  assert.match(viewerSrc, /if \(r\.plain\)/);
});
