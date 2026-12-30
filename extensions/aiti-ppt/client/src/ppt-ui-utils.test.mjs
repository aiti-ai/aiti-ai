import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeLeftPanel, slideTitleFromPath, workspaceNameFromPath, thumbVisibleRange,
  aiScopeLabel, buildAiInstructionMessage, buildWebEditorAiMessage, formatDeckTime, detectImportKind,
} from "./ppt-ui-utils.ts";

test("normalizeLeftPanel accepts only known values", () => {
  assert.equal(normalizeLeftPanel("source"), "source");
  assert.equal(normalizeLeftPanel("hidden"), "hidden");
  assert.equal(normalizeLeftPanel("bogus"), "thumbs");
  assert.equal(normalizeLeftPanel(null, "hidden"), "hidden");
});

test("slideTitleFromPath strips directory and .ppt.html suffix", () => {
  assert.equal(slideTitleFromPath("/tmp/decks/客户提案.ppt.html"), "客户提案");
  assert.equal(slideTitleFromPath("C:\\decks\\sample.ppt.html"), "sample");
  assert.equal(slideTitleFromPath(""), "未命名演示");
});

test("workspaceNameFromPath returns last segment", () => {
  assert.equal(workspaceNameFromPath("/tmp/ws/产品部/"), "产品部");
  assert.equal(workspaceNameFromPath(""), "工作区");
});

test("thumbVisibleRange clamps rows and overscans", () => {
  assert.deepEqual(thumbVisibleRange(12, 0, 400, 108, 2), { start: 0, end: 5 });
  assert.deepEqual(thumbVisibleRange(12, 432, 400, 108, 1), { start: 3, end: 8 });
  assert.deepEqual(thumbVisibleRange(3, 9999, 400, 108, 2), { start: 2, end: 2 });
  assert.deepEqual(thumbVisibleRange(0, 0, 400, 108), { start: 0, end: -1 });
});

test("ai scope label differs for page vs deck", () => {
  assert.match(aiScopeLabel("page", 2, 12), /仅第 3 页/);
  assert.match(aiScopeLabel("deck", 2, 12), /整份演示/);
  const msg = buildAiInstructionMessage({ scope: "page", current: 2, total: 12, instruction: "精简本页", filePath: "/tmp/decks/b.ppt.html" });
  assert.match(msg, /文件：\/tmp\/decks\/b\.ppt\.html/);
  assert.match(msg, /仅第 3 页/);
  assert.match(msg, /要求：精简本页/);
  const inline = buildAiInstructionMessage({ scope: "deck", current: 0, total: 2, instruction: "换主题", html: "<html></html>" });
  assert.match(inline, /HTML：/);
});

test("web editor AI message includes path, scope and save instruction", () => {
  const pageMsg = buildWebEditorAiMessage({ scope: "page", current: 1, total: 5, instruction: "标题加大", filePath: "/tmp/d.ppt.html" });
  assert.match(pageMsg, /\[aiti-ppt\] 网页编辑调整/);
  assert.match(pageMsg, /文件：\/tmp\/d\.ppt\.html/);
  assert.match(pageMsg, /仅第 2 页/);
  assert.match(pageMsg, /要求：标题加大/);
  assert.match(pageMsg, /直接编辑并保存该文件/);
  const inline = buildWebEditorAiMessage({ scope: "deck", current: 0, total: 2, instruction: "换主题", html: "<section class=\"slide\"></section>" });
  assert.match(inline, /HTML：/);
  assert.match(inline, /整份演示/);
});

test("formatDeckTime handles invalid/valid input", () => {
  assert.equal(formatDeckTime("bad"), "");
  assert.match(formatDeckTime(Date.now()), /今天/);
});

test("detectImportKind recognizes pptx and html names/paths/URLs", () => {
  assert.equal(detectImportKind("Deck.PPTX"), "pptx");
  assert.equal(detectImportKind("/tmp/my deck.pptx?download=1"), "pptx");
  assert.equal(detectImportKind("https://example.com/slides/deck.html#2"), "html");
  assert.equal(detectImportKind("template.htm"), "html");
  assert.equal(detectImportKind("notes.md"), null);
  assert.equal(detectImportKind(""), null);
});
