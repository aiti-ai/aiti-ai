import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panelSource = await readFile(new URL("./ToolDefinitionsPanel.tsx", import.meta.url), "utf8");
// The panels' inline CSS moved into app/system-panels.css (upstream 0.21.0, a5e8d32dc-style
// extraction); the layout assertions below read the stylesheet instead of the TSX.
const panelCssSource = await readFile(new URL("../app/system-panels.css", import.meta.url), "utf8");
const systemSource = await readFile(new URL("./SystemPromptPanel.tsx", import.meta.url), "utf8");
const debugSource = await readFile(new URL("./DebugPanel.tsx", import.meta.url), "utf8");
const appShellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("keeps System and Tools in separate adjacent toolbar actions", () => {
  // 2026-11-15 (d3d11cc7): the mobile horizontal More-controls tier retired — its
  // `handleSystemInfoToggle(…, mobile)` call sites went with it. The top bar now pins
  // the fork's own buttons: system is a plain panel toggle, tools routes through the
  // lazy system-info loader.
  assert.match(appShellSource, /toggleTopPanel\("system"\)[\s\S]*?handleSystemInfoToggle\("tools"\)/);
  assert.match(appShellSource, /activeTopPanel === "system"[\s\S]*?<SystemPromptPanel/);
  assert.match(appShellSource, /activeTopPanel === "tools"[\s\S]*?<ToolDefinitionsPanel/);
  assert.doesNotMatch(systemSource, /ToolEntry|tools/);
  assert.doesNotMatch(systemSource, /system-prompt-heading/);
  assert.doesNotMatch(panelSource, /tool-definitions-heading/);
});

test("header bar carries a title and a top-right close button (session-info parity)", () => {
  assert.match(panelSource, /className="tool-definitions-header"/);
  assert.match(panelSource, /className="tool-definitions-title"/);
  assert.match(panelSource, /\{translate\("tools\.title"\)\}/);
  assert.match(panelSource, /onClick=\{onClose\}/);
  assert.match(panelSource, /translate\("i18n\.close"\)/);
  assert.match(appShellSource, /<ToolDefinitionsPanel[\s\S]*?onClose=\{\(\) => setActiveTopPanel\(null\)\}/);
  // System prompt panel: same header bar + close, wired through AppShell.
  assert.match(systemSource, /className="system-prompt-header"/);
  assert.match(systemSource, /\{translate\("system\.prompt"\)\}/);
  assert.match(systemSource, /onClick=\{onClose\}/);
  assert.match(appShellSource, /<SystemPromptPanel[\s\S]*?onClose=\{\(\) => setActiveTopPanel\(null\)\}/);
  // Debug panel: the header keeps its copy button and the same close button. The Escape
  // path is the top bar's shared dismiss rules now (upstream #2203/#2205), so the header's
  // button rides the shell-provided onCloseRequest instead of the panel's own listener.
  assert.match(debugSource, /class[N]ame="debug-panel-close"/);
  assert.match(debugSource, /onClose=\{\(\) => onCloseRequest\?\.\(\)\}/);
  assert.match(debugSource, /onClick=\{onClose\} title=\{t\("i18n\.close"\)\}/);
});

test("renders declared tool definitions in a selectable master-detail layout", () => {
  assert.match(panelSource, /tools\?\.filter\(\(tool\) => tool\.active && !tool\.declarationHidden\)/);
  assert.match(panelSource, /setSelectedToolName\(tool\.name\)/);
  assert.match(panelSource, /declaredTools\?\.some\(\(tool\) => tool\.name === current\)/);
  assert.match(panelSource, /className="tool-definitions-sidebar"/);
  assert.match(panelSource, /className="tool-definition-detail"/);
  assert.match(panelCssSource, /\.tool-definitions-panel \{[\s\S]*?grid-template-columns: clamp\(112px, 26%, 220px\) minmax\(0, 1fr\)/);
  assert.match(panelCssSource, /grid-template-rows: auto minmax\(0, 1fr\)/);
});

test("shows schema fields and metadata in the detail form", () => {
  assert.match(panelSource, /parameters\.properties/);
  assert.match(panelSource, /parameters\.required/);
  assert.match(panelSource, /field\.allowedValues/);
  assert.match(panelSource, /field\.defaultValue/);
  assert.match(panelSource, /selectedTool\.promptGuidelines/);
});

test("preserves the two-column layout on narrow screens", () => {
  assert.match(
    panelCssSource,
    /@media \(max-width: 640px\)[\s\S]*?\.tool-definitions-panel \{[\s\S]*?grid-template-columns: 112px minmax\(0, 1fr\)/,
  );
  assert.doesNotMatch(panelCssSource, /@media \(max-width: 640px\)[\s\S]*?\.tool-definitions-panel \{[\s\S]*?display: block/);
});
