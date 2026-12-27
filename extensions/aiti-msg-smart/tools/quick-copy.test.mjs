/**
 * quick-copy helpers: first click copies, second click on the same target opens the
 * smart popover; path hit-testing keeps the raw token (Windows separators included).
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createQuickCopyTracker, pathAtOffset, pathRanges } from "../client/src/quick-copy.js";

const clientSrc = await readFile(new URL("../client/src/index.js", import.meta.url), "utf8");

test("tracker: first click copies, second click on the same target opens", () => {
  const t = createQuickCopyTracker(1000);
  assert.equal(t.hit("a", 100), "copy");
  assert.equal(t.hit("a", 500), "open");
  // The open click is consumed: the next click starts a fresh copy cycle.
  assert.equal(t.hit("a", 600), "copy");
});

test("tracker: window expiry and target switches copy instead of opening", () => {
  const t = createQuickCopyTracker(1000);
  assert.equal(t.hit("a", 100), "copy");
  assert.equal(t.hit("b", 200), "copy"); // another target replaces the memory
  assert.equal(t.hit("a", 300), "copy");
  assert.equal(t.hit("a", 1400), "copy"); // outside the 1000ms window
  assert.equal(t.hit("a", 1500), "open");
});

test("tracker: clear() drops the pending second click", () => {
  const t = createQuickCopyTracker(1000);
  t.hit("a", 100);
  t.clear();
  assert.equal(t.hit("a", 200), "copy");
});

test("pathAtOffset: offset inside a path returns the verbatim token", () => {
  const text = "see docs/plan.md for details";
  const hit = pathAtOffset(text, text.indexOf("plan"));
  assert.ok(hit);
  assert.equal(hit.path, "docs/plan.md");
});

test("pathAtOffset: Windows separator spelling is matched verbatim", () => {
  const text = "wrote D:\\workspace\\aiti-ai\\README.md ok";
  const hit = pathAtOffset(text, text.indexOf("README"));
  assert.ok(hit);
  assert.equal(hit.path, "D:\\workspace\\aiti-ai\\README.md");
});

test("pathAtOffset: longest candidate wins (bare name inside a dir path)", () => {
  const text = "open docs/x.md now";
  const hit = pathAtOffset(text, text.indexOf("x.md") + 1);
  assert.ok(hit);
  assert.equal(hit.path, "docs/x.md");
});

test("pathAtOffset: prose offset returns null", () => {
  assert.equal(pathAtOffset("just some words", 3), null);
});

test("pathAtOffset: CJK file names resolve", () => {
  const text = "见 docs/安装记录.md 说明";
  const hit = pathAtOffset(text, text.indexOf("安装"));
  assert.ok(hit);
  assert.equal(hit.path, "docs/安装记录.md");
});

test("pathRanges: separator-insensitive occurrences", () => {
  assert.deepEqual(pathRanges("a/b and a\\b", "a/b"), [{ start: 0, end: 3 }, { start: 8, end: 11 }]);
});

test("second stage wiring: the pill opens the smart popover, marked clicks are let through", () => {
  assert.match(clientSrc, /function openSmartFromQuick\(target, x, y\)/);
  assert.match(clientSrc, /ev\.__quickMore = true;/);
  assert.match(clientSrc, /pill\.addEventListener\("click", \(ev\) => \{ ev\.stopPropagation\(\); openSmartFromQuick\(target, x, y\); \}\)/);
  // Path clicks skip the copy stage for the marked click so the core paragraph broadcast opens.
  assert.match(clientSrc, /if \(e\.__quickMore\) return; \/\/ the pill asked for the smart popover/);
  // Code lines open the popover on the second click / pill click.
  assert.match(clientSrc, /!e\.__quickMore && quickAction\("quick"\)/);
  // One pending quick copy at a time: no per-row/offset keys (a streaming re-render
  // used to change the DOM-scoped key and copy again instead of opening).
  assert.doesNotMatch(clientSrc, /quickAction\(`(?:line|path|diff|code|para):/);
});

test("tool cards keep their original click behavior (no quick copy)", () => {
  assert.doesNotMatch(clientSrc, /headerKey/);
  assert.doesNotMatch(clientSrc, /fieldpath:/);
  // Tool-card clicks are excluded from the generic path quick-copy listener.
  assert.match(clientSrc, /\[data-tool-call\]"\)\) return;/);
});
