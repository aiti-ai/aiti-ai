/**
 * Unit tests for the full-html web editor helpers (slide span scanner and page ops).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  slideSpans, slideHiddenFlags, extractSlideForEdit, replaceSlideHtml, insertSlideHtml,
  duplicateSlideHtml, deleteSlideHtml, setSlideHidden, blankSlideHtml,
  conflictPromptLang, buildConflictMergePrompt,
} from "./web-edit-utils.ts";

const DECK = `<!DOCTYPE html>
<html><head><style>.slide{width:1920px;height:1080px} h2{color:#123}</style></head>
<body>
<!-- <section class="slide">comment fake</section> -->
<section class="slide title" data-pptx-notes="a"><h2>A</h2><script>const x = "</section>";</script></section>
<div class="slide" data-pptx-hidden="1">
  <h2>B</h2>
  <div class="slide inner">nested slide is not split</div>
</div>
<SECTION class="slide foo"><h2>C</h2></SECTION>
</body></html>`;

test("slideSpans finds top-level slides, ignores comments/scripts/nested", () => {
  const spans = slideSpans(DECK);
  assert.equal(spans.length, 3);
  assert.equal(DECK.slice(spans[0].start, spans[0].end).startsWith('<section class="slide title"'), true);
  assert.equal(DECK.slice(spans[0].start, spans[0].end).endsWith("</section>"), true);
  assert.equal(DECK.slice(spans[1].start, spans[1].end).startsWith('<div class="slide" data-pptx-hidden="1">'), true);
  assert.equal(DECK.slice(spans[1].start, spans[1].end).endsWith("</div>"), true);
  assert.equal(DECK.slice(spans[2].start, spans[2].end).startsWith('<SECTION class="slide foo">'), true);
  assert.deepEqual(slideHiddenFlags(DECK), [false, true, false]);
});

test("extractSlideForEdit returns slide html + deck css", () => {
  const res = extractSlideForEdit(DECK, 0);
  assert.ok(res);
  assert.match(res.html, /<h2>A<\/h2>/);
  assert.match(res.css, /\.slide\{width:1920px/);
  assert.equal(res.slideCount, 3);
  assert.equal(extractSlideForEdit(DECK, 9), null);
});

test("replace/insert/duplicate/delete preserve surrounding markup", () => {
  const replaced = replaceSlideHtml(DECK, 2, '<section class="slide">NEW</section>');
  assert.match(replaced, /<section class="slide">NEW<\/section>/);
  assert.equal(slideSpans(replaced).length, 3);
  assert.match(replaced, /<h2>A<\/h2>/);

  const dup = duplicateSlideHtml(DECK, 0);
  assert.equal(slideSpans(dup).length, 4);
  assert.equal(slideSpans(dup)[1].start > slideSpans(dup)[0].end, true);
  assert.match(dup.slice(slideSpans(dup)[1].start, slideSpans(dup)[1].end), /<h2>A<\/h2>/);

  const inserted = insertSlideHtml(DECK, 1, blankSlideHtml());
  assert.equal(slideSpans(inserted).length, 4);
  assert.match(inserted.slice(slideSpans(inserted)[2].start, slideSpans(inserted)[2].end), /新的一页/);

  const deleted = deleteSlideHtml(DECK, 1);
  assert.equal(slideSpans(deleted).length, 2);
  assert.match(deleted, /<h2>A<\/h2>/);
  assert.match(deleted, /<h2>C<\/h2>/);

  const single = '<section class="slide">only</section>';
  assert.throws(() => deleteSlideHtml(single, 0), /at least one slide/);
});

test("setSlideHidden toggles data-pptx-hidden on the root tag only", () => {
  const hidden = setSlideHidden(DECK, 0, true);
  assert.equal(slideHiddenFlags(hidden)[0], true);
  assert.match(hidden.slice(slideSpans(hidden)[0].start, slideSpans(hidden)[0].start + 80), /data-pptx-hidden="1"/);
  const shown = setSlideHidden(hidden, 0, false);
  assert.equal(slideHiddenFlags(shown)[0], false);
  assert.equal(shown.includes('data-pptx-hidden="1" data-pptx'), false);
  const existing = setSlideHidden(DECK, 1, false);
  assert.equal(slideHiddenFlags(existing)[1], false);
  assert.equal(/data-pptx-hidden/.test(existing.slice(slideSpans(existing)[1].start, slideSpans(existing)[1].start + 80)), false);
});

test("conflict merge prompt language follows the UI locale and localizes both variants", () => {
  assert.equal(conflictPromptLang("zh-CN"), "zh");
  assert.equal(conflictPromptLang("zh-TW"), "zh");
  assert.equal(conflictPromptLang("zh"), "zh");
  assert.equal(conflictPromptLang("en"), "en");
  assert.equal(conflictPromptLang("en-US"), "en");
  assert.equal(conflictPromptLang(""), "en");
  const args = {
    path: "/tmp/deck.ppt.html",
    index: 2,
    basePath: "/h/base.html",
    localPath: "/h/local.html",
    remotePath: "/h/remote.html",
    patchTool: "/ext/tools/patch-slide.mjs",
  };
  const zh = buildConflictMergePrompt("zh", args);
  assert.match(zh, /网页编辑保存冲突/);
  assert.match(zh, /第 3 页（0-based index: 2）/);
  assert.match(zh, /node "\/ext\/tools\/patch-slide.mjs" --deck "\/tmp\/deck.ppt.html" --index 2/);
  assert.equal(/\[aiti-ppt\] Web editor save conflict/.test(zh), false);
  const en = buildConflictMergePrompt("en", args);
  assert.match(en, /\[aiti-ppt\] Web editor save conflict/);
  assert.match(en, /Page: page 3 \(0-based index: 2\)/);
  assert.match(en, /node "\/ext\/tools\/patch-slide.mjs" --deck "\/tmp\/deck.ppt.html" --index 2/);
  assert.match(en, /prefer the user's \(local\) change/);
  assert.equal(/网页编辑保存冲突/.test(en), false);
  const noBase = buildConflictMergePrompt("en", { path: "/tmp/x.ppt.html", index: 0 });
  assert.match(noBase, /snapshot not found/);
  assert.match(noBase, /page 1 \(0-based index: 0\)/);
});
