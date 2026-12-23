import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const root = process.cwd();
const source = readFileSync(path.join(root, "components/AppShell.tsx"), "utf8");
const menu = readFileSync(path.join(root, "components/FilePanelMoreMenu.tsx"), "utf8");
const shared = readFileSync(path.join(root, "lib/file-recents-shared.ts"), "utf8");
const client = readFileSync(path.join(root, "lib/file-recents-client.ts"), "utf8");

test("the right panel header ends with expand and the more menu", () => {
  const idxExpand = source.indexOf("file-panel-expand-button");
  const idxMore = source.indexOf("data-panel-more-button=\"1\"");
  assert.ok(idxExpand >= 0 && idxMore > idxExpand, "header order: expand < more");
  // Desktop relies on the top-bar toggle, so the header's own hide button only
  // renders on phones (the full-screen sheet covers that toggle); the folder
  // picker lives in the ⋯ menu.
  assert.equal((source.match(/right-panel-header-button/g) ?? []).length, 2);
  assert.match(source, /\{isMobile \? \([\s\S]{0,600}?data-mobile-panel-hide="1"/);
  assert.match(source, /onPickFolder={handlePickFolder}/);
  assert.match(source, /data-panel-more-vertical="1"/);
  assert.match(source, /<circle cx="12" cy="5"/, "the more icon is vertical, not horizontal");
  assert.match(menu, /role="menuitem"/);
  // The expand toggle must only render for a truncated section.
  assert.match(menu, /count > MENU_SECTION_LIMIT \? \(/);
});

test("blank state offers the working directory plus both recent lists", () => {
  assert.match(source, /onClick={handleOpenCurrentWorkspace}/);
  assert.match(source, /translate\(kind === "file" \? "files\.recentFiles" : "files\.recentFolders"\)/);
  assert.match(source, /<RecentList[\s\S]*?kind=\{kind\}/);
});

test("the host records explicit opens and consumes dock-face events", () => {
  assert.match(source, /recordRecent\(filePath, "file"\)/);
  assert.match(source, /recordRecent\(folderPath, "folder"\)/);
  assert.match(source, /"pi-web:file-recents-add"/);
  assert.match(client, /FILE_RECENTS_EVENT = "pi-web:file-recents-changed"/);
  assert.match(client, /method: "POST"/);
  assert.match(client, /method: "DELETE"/);
});

test("the tab right-click menu is the panel ⋯ menu, not a second item list", () => {
  assert.match(source, /onTabContextMenu=\{handleTabContextMenu\}/);
  assert.match(source, /guardedSelectFileTab\(tab\.id\)\.then\(\(selected\) => \{/);
});

test("the menu keeps the close family and a guarded clear action", () => {
  for (const action of ["left", "self", "right", "all"]) {
    assert.ok(menu.includes(`[\"${action}\",`), `close action ${action}`);
  }
  assert.match(menu, /files\.clearRecentsConfirm/);
  assert.match(menu, /data-panel-more-button/);
  assert.match(shared, /FILE_RECENTS_CAP = 40/);
});

test("the close family addresses every right-dock tab", () => {
  // Dock-level action: walk panelTabs in strip order through the per-kind close
  // path (file/folder/terminal/dock panel/agent/long-lived UI) instead of
  // delegating to the editor, which only knows its own file tabs.
  assert.match(source, /const handlePanelMoreClose = useCallback/);
  assert.match(source, /panelTabs\.filter\(\(item\) => !item\.closing\)/);
  assert.match(source, /await closePanelTab\(item\.id\)/);
  assert.match(source, /item\.pinned/);
  assert.match(source, /remainingAgentTabs/);
  assert.doesNotMatch(source, /panelCloseSupports/);
  // Wording names tabs, not files (the dock also holds folders/terminals/panels).
  assert.match(menu, /\["all", "tabbar\.closeAll"/);
  assert.match(menu, /\["self", "tabbar\.close"/);
  assert.match(source, /"aiti-folder\.pick"/);
  const route = readFileSync(path.join(root, "app/api/file-recents/route.ts"), "utf8");
  assert.match(route, /MAX_BODY_BYTES/);
});

test("all three locales define the new keys", () => {
  const keys = ["files.panelMore", "files.recentFiles", "files.recentFolders", "files.noRecentEntries",
    "files.viewAll", "files.showLess", "files.removeRecent", "files.clearRecents",
    "files.clearRecentsConfirm", "files.clearYes", "files.closeGroup", "files.closeLeft",
    "files.closeSelf", "files.closeRight", "files.closeAll"];
  for (const locale of ["en", "zh-CN", "zh-TW"]) {
    const messages = readFileSync(path.join(root, `lib/i18n/messages/${locale}.ts`), "utf8");
    for (const key of keys) {
      assert.ok(messages.includes(`\"${key}\"`), `${locale} misses ${key}`);
    }
  }
});
