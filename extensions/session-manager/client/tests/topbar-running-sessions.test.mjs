/**
 * session-manager · small-screen top-bar running-sessions button (topbar-running-sessions).
 *
 * Source pins: the twin of the topbar new-session button renders unconditionally on the
 * mobile-only slot, reuses the shared SidebarSessionsMenu dropdown (own trigger attribute
 * so the drawer twin's menu closes instead of stacking), counts only list-visible running
 * sessions, and is declared in the extension manifest next to new-session.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Reads happen before test() registration: when run directly with node --test, test()
// calls placed after a top-level await are dropped as "file already finished" (measured:
// only the synchronous pair ran).
const component = await readFile(new URL("../src/topbar-running-sessions.tsx", import.meta.url), "utf8");
const menu = await readFile(new URL("../src/entries.tsx", import.meta.url), "utf8");
const entry = await readFile(new URL("../src/entry.tsx", import.meta.url), "utf8");
const manifest = await readFile(new URL("../../index.ts", import.meta.url), "utf8");

test("组件：共享下拉 + 独立 trigger 属性 + 只计列表可见的运行中会话", () => {
  assert.match(component, /import \{ SidebarSessionsMenu \} from "\.\/entries"/);
  assert.match(component, /triggerSelector="\[data-topbar-sessions-trigger\]"/);
  assert.match(component, /data-topbar-sessions-trigger="1"/);
  assert.match(component, /runningSessionById\.has\(String\(id\)\)/);
  // No second feed: state comes from the page-level store, the mount hook only aligns the snapshot.
  assert.doesNotMatch(component, /subscribeRunningFrames/);
  assert.match(component, /alignRunningSnapshotOnce/);
});

test("菜单：外部点击豁免选择器可注入（默认行为不变）", () => {
  assert.match(menu, /export function SidebarSessionsMenu/);
  assert.match(menu, /props\.triggerSelector \?\? "\[data-sidebar-sessions-trigger\]"/);
});

test("注册：slot 数组在 new-session 之后（渲染在「+」右边），manifest 同步声明", () => {
  const slot = entry.indexOf('ctx.registerItems?.("topbarMobileLeading"');
  assert.notEqual(slot, -1);
  const afterNew = entry.indexOf('id: "running-sessions"', slot);
  assert.notEqual(afterNew, -1, "running-sessions must be registered in the slot");
  assert.ok(afterNew > entry.indexOf('id: "new-session"', slot), "must render right of the + button");
  assert.match(manifest, /\{ id: "running-sessions", label: "i18n:sm\.runningSessions" \}/);
});
