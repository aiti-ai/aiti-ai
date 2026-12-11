/**
 * session-manager · "Running sessions" dropdown: ended external-agent sessions join
 * "Recently completed"; a row click reuses the host's onSelectSession (takeover first,
 * pi-web:session-unopenable falls back to the read-only viewer); the list loads more on scroll.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const menu = await readFile(new URL("../src/entries.tsx", import.meta.url), "utf8");

test("完成段不再按 agent 过滤：外部会话按 modified 计入最近完成", () => {
  assert.match(
    menu,
    /const completed = sessionsAll[\s\S]*?\.filter\(\(x\) => !s\.running\.has\(x\.id\) && !x\.archived\)/,
  );
  assert.doesNotMatch(menu, /x\.agent === "pi"\)\s*\)\s*\.sort\(byRecent\)/);
});

test("点击走宿主 pi-web.ui.onSelectSession，保留旧宿主事件回退", () => {
  assert.match(menu, /getExtService<\{ get: \(name: string\) => unknown \}>\("pi-web\.ui"\)/);
  assert.match(menu, /get\?\.\("onSelectSession"\)/);
  assert.match(menu, /if \(select\) \{ select\(row\); return; \}/);
  assert.match(menu, /pi-web:open-session/);
  assert.match(menu, /onClick=\{\(\) => pick\(x\)\}/);
});

test("列表内滚动加载：初始 12 条、滚动到底追加、高度小幅增加", () => {
  assert.match(menu, /const INITIAL_LIST_LIMIT = 12;/);
  assert.match(menu, /const LIST_LOAD_STEP = 12;/);
  assert.match(menu, /onScroll=\{onListScroll\}/);
  assert.match(menu, /el\.scrollHeight - el\.scrollTop - el\.clientHeight < 48/);
  assert.match(menu, /setLimit\(\(n\) => n \+ LIST_LOAD_STEP\)/);
  assert.match(menu, /maxHeight: "min\(76vh, 560px\)"/);
});

test("滚动后显示悬浮回到顶部按钮，点击平滑回顶", () => {
  assert.match(menu, /setShowBackToTop\(el\.scrollTop > 120\)/);
  assert.match(menu, /ref=\{listRef\}/);
  assert.match(menu, /sm\.backToTop/);
  assert.match(menu, /scrollTo\(\{ top: 0, behavior: "smooth" \}\)/);
});
