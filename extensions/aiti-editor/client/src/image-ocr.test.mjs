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

test("install stream: force status refresh + NDJSON parsing", () => {
  // After an install the page-lifetime status cache must be dropped.
  assert.match(layerSrc, /export function ocrStatus\(force = false\)/);
  assert.match(layerSrc, /if \(force\) statusPromise = null/);
  // The install is a streamed POST (no polling) that resolves with the terminal event.
  assert.match(layerSrc, /export async function installOcr\(/);
  assert.match(layerSrc, /confirm: true/);
  assert.match(layerSrc, /res\.body\.getReader\(\)/);
  assert.match(layerSrc, /JSON\.parse\(line\) as OcrInstallEvent/);
  assert.match(layerSrc, /if \(ev\.type === "done"\) terminal = ev/);
});

test("layer: drag selection works on a phone (word hit-testing, not native text selection)", () => {
  // A layer scaled down with the image leaves words a few pixels tall; native selection needs a
  // long-press + handle drag there, so the layer drags a range itself. Every move hits the
  // nearest word within a finger-sized tolerance and paints the range.
  assert.match(layerSrc, /const hitWord = \(clientX: number, clientY: number, tolPx = 18\)/);
  assert.match(layerSrc, /const tol = tolPx \/ Math\.max\(scale, 0\.01\)/);
  assert.match(layerSrc, /const i = hitWord\(e\.clientX, e\.clientY\)/);
  assert.match(layerSrc, /const a = Math\.min\(anchorRef\.current, i\), b = Math\.max\(anchorRef\.current, i\)/);
  assert.match(layerSrc, /onSelectionChange\?\.\(\{ a, b \}\)/);
  assert.match(layerSrc, /data-ocr-selected=\{selected \? "1" : undefined\}/);
  assert.match(layerSrc, /background: selected \? "rgba\(59,130,246,0\.35\)" : undefined/);
  // the layer sets pointer capture so the drag survives leaving the word/image
  assert.match(layerSrc, /setPointerCapture\?\.\(e\.pointerId\)/);
  // tap on empty area clears the selection
  assert.match(layerSrc, /if \(i == null\) \{ anchorRef\.current = null; onSelectionChange\?\.\(null\); return; \}/);
});

test("viewer: screen→image inverse mapping feeds the layer hit-test", () => {
  // The layer receives image-pixel points; the viewer owns the inverse of its own
  // translate/rotate/scale transform.
  assert.match(viewerSrc, /const toLocalPoint = useCallback\(\(clientX: number, clientY: number\) => \{/);
  assert.match(viewerSrc, /const rad = \(-rotRef\.current \* Math\.PI\) \/ 180;/);
  assert.match(viewerSrc, /x: dx \* cos - dy \* sin \+ box\.w \/ 2/);
  assert.match(viewerSrc, /toLocal=\{toLocalPoint\} selection=\{ocrSel\} onSelectionChange=\{setOcrSel\}/);
  // copy button copies the selection when there is one, the whole text otherwise
  assert.match(viewerSrc, /selText \? t\("复制所选"\) : t\("复制全文"\)/);
  assert.match(viewerSrc, /copyText\(selText \|\| ocrPlain \|\| wordsToText\(ocrWords\)\)/);
  // desktop Ctrl+C copies the dragged selection
  assert.match(viewerSrc, /e\.key\.toLowerCase\(\) === "c" && textMode && selText/);
});

test("viewer: recognition is on demand, resets per image, and can be cancelled", () => {
  // the toolbar button is always offered; without an engine the click opens the install card
  assert.match(viewerSrc, /ocrStatus\(\)\.then/);
  assert.doesNotMatch(viewerSrc, /ocrAvailable \? tbtn\(/);
  assert.match(viewerSrc, /!ocrAvailable \? t\(/);
  // src change aborts the in-flight request and clears the previous result
  assert.match(viewerSrc, /ocrAbortRef\.current\?\.abort\(\)/);
  assert.match(viewerSrc, /setOcrState\("idle"\); setOcrWords\(\[\]\)/);
  // re-run ignores the cache (the ↻ button)
  assert.match(viewerSrc, /runOcr\(true\)/);
  // text-only providers (MCP) fall back to a copyable panel instead of a layer
  assert.match(viewerSrc, /if \(r\.plain\)/);
});
