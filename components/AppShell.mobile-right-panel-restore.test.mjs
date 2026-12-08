// Small-screen contract: the right panel is a full-screen overlay drawer, so nothing in the
// load path may pull it up (same rule the sidebar follows via `auto` gating). Three sources
// replay persisted state — the dock state machine's restorative re-dock, the sessionStorage
// workspace memory, and the editor's background tombstone restore — all have to stay gated.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const mobileHook = await readFile(new URL("../hooks/useIsMobile.ts", import.meta.url), "utf8");

test("restorative dock re-dock does not expand the small-screen right panel", () => {
  // Contract (2026-12-08): a restorative replay (auto) never opens the right panel on ANY
  // screen — its open state is persisted per tab, so a collapsed panel stays collapsed —
  // and it only fills an EMPTY dock tab slot instead of stealing the active tab.
  assert.match(source, /if \(detail\.auto\) \{\s*\n\s*setActiveFileTabId\(\(cur\) => cur \?\? `dock:\$\{detail\.key\}`\);\s*\n\s*return;\s*\n\s*\}/);
  // A user-initiated dock still expands the panel and activates the restored tab.
  assert.match(source, /setRightPanelOpen\(true\);\s*\n\s*revealFileTabOnOpen\(\);[\s\S]{0,200}?setActiveFileTabId\(`dock:\$\{detail\.key\}`\);/);
  // Restorative activation hands off without expanding anything either.
  assert.match(source, /if \(detail\.auto\) return;/);
  // the listener closure reads isMobile: it must be a dependency or the gate goes stale
  assert.match(source, /\}, \[fileTabs, terminalTabs, agentTabs, isMobile, revealFileTabOnOpen\]\);/);
});

test("workspace memory keeps the panel collapsed on a small-screen load", () => {
  assert.match(source, /setRightPanelOpen\(saved\.open && !isMobileViewport\(\)\)/);
  // mount effects run against the desktop hydration snapshot, so the query is read imperatively
  assert.match(mobileHook, /export function isMobileViewport\(\): boolean \{\s*return queryMatches\(MOBILE_QUERY\);\s*\}/);
});

test("background folder opens reach the dock state machine marked auto", () => {
  assert.match(source, /dockApi\.openFolderDocked\(folderPath, "right-panel", \{ auto: options\?\.select === false \}\)/);
});
