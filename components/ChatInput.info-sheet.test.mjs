import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const source = await read("./ChatInput.tsx");
const extSlots = await read("./ExtSlots.tsx");
const extensionWidgets = await read("./ExtensionWidgets.tsx");
const css = await read("../app/globals.css");

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
}

test("InfoSheet uses a fixed header, a separately scrolling body and a non-overlapping action footer", () => {
  assert.match(source, /className="info-sheet"/);
  assert.match(source, /className="info-sheet-header"/);
  assert.match(source, /className="info-sheet-body-wrap"/);
  assert.match(source, /className="info-sheet-body"/);
  assert.match(source, /className="info-sheet-actions"/);
  // The sheet shell is a flex column that clips its own overflow...
  const sheetBlock = source.slice(source.indexOf("className=\"info-sheet\""), source.indexOf("className=\"info-sheet-header\""));
  assert.match(sheetBlock, /display: "flex"/);
  assert.match(sheetBlock, /flexDirection: "column"/);
  assert.match(sheetBlock, /overflow: "hidden"/);
  // ...the body owns the scrolling...
  const bodyBlock = source.slice(source.indexOf("className=\"info-sheet-body\""), source.indexOf("className=\"info-sheet-body\"") + 400);
  assert.match(bodyBlock, /overflowY: "auto"/);
  assert.match(bodyBlock, /onScroll=\{updateInfoSheetScrollCue\}/);
  // ...and the action grid is a flex footer, not a sticky overlay covering the body.
  const actionsBlock = source.slice(source.indexOf("className=\"info-sheet-actions\""), source.indexOf("className=\"info-sheet-actions\"") + 400);
  assert.match(actionsBlock, /flexShrink: 0/);
  assert.doesNotMatch(source, /position: "sticky", bottom: 0/);
});

test("InfoSheet scroll fades are driven by scroll and ResizeObserver, not polling", () => {
  assert.match(source, /infoSheetScrollCue/);
  assert.match(source, /new ResizeObserver\(update\)/);
  assert.match(source, /info-sheet-fade-top/);
  assert.match(source, /info-sheet-fade-bottom/);
  assert.match(source, /infoSheetScrollCue\.up \? " is-visible" : ""/);
  assert.match(source, /infoSheetScrollCue\.down \? " is-visible" : ""/);
  assert.doesNotMatch(source, /setInterval\([^)]*(?:scrollCue|InfoSheet)/);
  const bodyRule = rule(".info-sheet-body");
  assert.match(bodyRule, /scrollbar-gutter:\s*stable/);
  assert.match(rule(".info-sheet-body::-webkit-scrollbar"), /width:\s*6px/);
  assert.match(rule(".info-sheet-body::-webkit-scrollbar-thumb"), /background-color:\s*color-mix/);
  assert.match(rule(".info-sheet-fade-bottom"), /linear-gradient\(to top/);
  assert.match(rule(".info-sheet-fade.is-visible"), /opacity:\s*1/);
});

test("InfoSheet extension panel shows the widget key summary and uses the sheet card variant", () => {
  assert.match(source, /<ExtensionWidgets variant="sheet" widgets=\{extensionWidgets\} \/>/);
  assert.match(source, /summary=\{extensionWidgets\.length === 1/);
  assert.match(source, /extensionWidgets\[0\]\.key/);
  assert.match(extensionWidgets, /variant\?: "shelf" \| "sheet"/);
  assert.match(extensionWidgets, /extension-widget-sheet-cards/);
  assert.match(extensionWidgets, /extension-widget-sheet-card/);
  assert.match(extensionWidgets, /extension-widget-sheet-head/);
  assert.match(extensionWidgets, /minFontSize=\{11\}/);
});

test("InfoSheet action grid keeps its 4 columns and compresses chip height to free scroll space", () => {
  const actionsBlock = source.slice(source.indexOf("className=\"info-sheet-actions\""));
  assert.match(actionsBlock, /gridTemplateColumns: "repeat\(4, minmax\(0, 1fr\)\)"/);
  assert.match(actionsBlock, /gap: 6/);
  assert.match(actionsBlock, /padding: "8px 14px"/);
  assert.match(extSlots, /export const SHEET_ACTION_CHIP_STYLE: CSSProperties = \{[\s\S]*?gap: 3,[\s\S]*?height: 44,/);
  assert.match(extSlots, /className="sheet-chip-icon"/);
  assert.match(extSlots, /flexShrink: 0, maxWidth: "100%"/);
  assert.match(rule(".sheet-chip-icon"), /width:\s*24px;[\s\S]*height:\s*24px/);
  assert.match(rule(".sheet-chip-icon > *,\n.sheet-chip-icon button,\n.sheet-chip-icon span"), /max-height:\s*24px/);
});

test("sheet widget cards style the terminal body and update pulse", () => {
  assert.match(rule(".extension-widget-sheet-card"), /border-radius:\s*10px/);
  assert.match(rule(".extension-widget-sheet-head"), /min-height:\s*36px/);
  assert.match(rule(".extension-widget-sheet-key"), /font-weight:\s*650/);
  assert.match(rule(".extension-widget-sheet-card .extension-widget-content"), /padding:\s*0/);
  assert.match(css, /\.extension-widget-sheet-head\.is-updating \.extension-widget-update-pulse::before\s*\{[^}]*animation:\s*extension-widget-update-pulse/);
});
