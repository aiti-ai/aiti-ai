import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const chatWindow = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const minimap = await readFile(new URL("./ChatMinimap.tsx", import.meta.url), "utf8");
const minimapCss = await readFile(new URL("./ChatMinimap.module.css", import.meta.url), "utf8");
const panel = await readFile(new URL("./MobileMinimap.tsx", import.meta.url), "utf8");
const panelCss = await readFile(new URL("./MobileMinimap.module.css", import.meta.url), "utf8");

test("the phone minimap toggle is a managed top-bar item and disables without turns", () => {
  // It joins the unified topbar-order set on a phone (app center card included), rather
  // than a hardcoded cluster button.
  assert.match(shell, /if \(isMobile\) ids\.push\("minimap"\)/);
  assert.match(shell, /id: "minimap", label: translate\("chatMinimap\.open"\)/);
  const start = shell.indexOf('if (id === "minimap") {');
  const end = shell.indexOf('if (id === "tools") {', start);
  const button = shell.slice(start, end);
  assert.match(button, /data-mobile-toolbar-minimap="true"/);
  assert.match(button, /aria-controls="chat-minimap-panel"/);
  assert.match(button, /aria-expanded=\{active\}/);
  assert.match(button, /const unavailable = !showChat \|\| !hasTurns;/);
});

test("the phone minimap is a full-screen panel like the file panel", () => {
  assert.match(chatWindow, /\{isMobile && !panel && \(\s*<MobileMinimap/);
  assert.match(shell, /mobileMinimapOpen=\{mobileMinimapOpen\}/);
  assert.match(chatWindow, /mobileMinimapOpen = false/);
  assert.match(chatWindow, /<MobileMinimap\s+open=\{mobileMinimapOpen\}/);
  assert.match(panel, /id="chat-minimap-panel"/);
  assert.match(panel, /focusModalPanel\(document, panelRef\.current, \{ restoreTextEntry: false \}\)/);
  assert.match(panel, /listenForStackedDialogEscape\(document, onClose\)/);
  assert.match(panel, /import \{ ChatMinimapTurnsList \} from "\.\/ChatMinimap(?:\.tsx?)?";/);
  assert.match(panel, /<ChatMinimapTurnsList[\s\S]*?\btouch\b/);
  assert.doesNotMatch(panel, /<AssistantOutline|getUserPreview|chatMinimap\.locateAssistant|data-minimap-preview|data-turn-active|className=\{styles\.(earlier|turn|number|toolBadge|user|userText|assistant|assistantJump|heading|paragraph)\}/);
  const panelRule = panelCss.slice(panelCss.indexOf(".panel {"), panelCss.indexOf("}", panelCss.indexOf(".panel {")));
  assert.match(panelRule, /position: fixed;/);
  assert.match(panelRule, /right: env\(safe-area-inset-right\);/);
  assert.match(panelRule, /height: var\(--app-viewport-height, 100dvh\);/);
  assert.doesNotMatch(panelCss, /\.(earlier|turn|number|toolBadge|userText|assistantJump|empty)\b/);
});

test("the desktop preview and phone panel share ChatMinimapTurnsList and its styles", () => {
  assert.match(minimap, /export const ChatMinimapTurnsList = memo/);
  // The fork's desktop rail is its own hover preview (refs, not the shared list): the
  // shared list serves the phone panel, and the rail keeps the same data-* hooks.
  assert.match(minimap, /previewItemRefs\.current\.get\(nearestNodeIndex\)/);
  assert.match(panel, /<ChatMinimapTurnsList[\s\S]*?activeIndex=\{activeIndex\}/);
  assert.match(minimap, /data-minimap-preview-index=/);
  assert.match(minimap, /data-minimap-preview-earlier=/);
  assert.match(minimap, /data-minimap-preview-user=/);
  assert.match(minimap, /data-minimap-preview-assistant=/);
  assert.match(minimap, /data-turn-active=/);
  assert.match(minimap, /aria-current=\{touch && isActive \? "location"/);
  assert.match(minimap, /data-turn-assistant=/);
  assert.match(minimap, /chatMinimap\.locateAssistant/);
  assert.match(minimap, /<AssistantOutline/);
  assert.match(minimapCss, /\.turn\[data-located="true"\]/);
  assert.match(minimapCss, /\.list\[data-touch="true"\] \.turn/);
  assert.match(minimapCss, /\.list\[data-touch="true"\] \.heading/);
});
