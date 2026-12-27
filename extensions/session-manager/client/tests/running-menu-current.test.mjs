/**
 * session-manager · current-session marker in the running-sessions dropdown.
 *
 * Source pins: the menu reads the host session state service (pi-web.session),
 * pins the open session above both segments (exempt from the batch limit), and
 * marks its row (aria-current + data-sm-current + a "current" chip). The i18n
 * key exists in both locales.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Reads happen before test() registration (same reason as the sibling files:
// test() after a top-level await is dropped by node --test).
const menu = await readFile(new URL("../src/entries.tsx", import.meta.url), "utf8");
const manifest = await readFile(new URL("../../index.ts", import.meta.url), "utf8");

test("菜单：当前会话来自宿主 pi-web.session 快照（订阅跟随切换）", () => {
  assert.match(menu, /currentSessionId, isCurrentSession,/);
  assert.match(menu, /getExtService<\{[^}]*\}>\("pi-web\.session"\)/s);
  assert.match(menu, /svc\.subscribe\(apply\)/);
  assert.match(menu, /currentSessionId\(snap as \{ phase\?: string; sessionId\?: string \| null \}\)/);
});

test("菜单：当前行置顶并豁免批次上限（长列表也可见）", () => {
  assert.match(menu, /const currentRow = currentId/);
  assert.match(menu, /const restAll = currentRow \? sessionsAll\.filter/);
  assert.match(menu, /const offset = currentRow \? 1 : 0;/);
  assert.match(menu, /const list = currentRow \? \[currentRow, \.\.\.runningShown, \.\.\.completedShown\]/);
  assert.match(menu, /i === runningShown\.length \+ offset/);
  assert.match(menu, /const runningTotal = running\.length \+ \(currentRow && s\.running\.has\(currentRow\.id\) \? 1 : 0\);/);
});

test("菜单：当前行有语义与视觉标记，hover 不覆盖", () => {
  assert.match(menu, /aria-current=\{isCurrentRow \? "true" : undefined\}/);
  assert.match(menu, /data-sm-current=\{isCurrentRow \? "1" : undefined\}/);
  assert.match(menu, /data-sm-current-chip="1"/);
  assert.match(menu, /boxShadow: "inset 3px 0 0 var\(--accent\)"/);
  assert.match(menu, /if \(!isCurrentRow\) e\.currentTarget\.style\.background = "var\(--bg-hover\)"/);
});

test("i18n：sm.current 两套 locale 都有", () => {
  const hits = manifest.match(/"sm\.current":/g) ?? [];
  assert.equal(hits.length, 2);
  assert.match(manifest, /"sm\.current": "Current"/);
  assert.match(manifest, /"sm\.current": "当前"/);
});
