import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const mobileHookSource = await readFile(new URL("../hooks/useIsMobile.ts", import.meta.url), "utf8");

// This fork's AppShell top bar is a custom-drawn implementation
// (renderTopbarItem / ⋯ overflow collapse / extension button slots); the
// upstream mobile-toolbar structure (renderChatToolbarActions /
// data-mobile-toolbar / covered focus management) does not exist in the local
// implementation — pure upstream structure assertions are skipped under the
// local implementation (upstream test text is kept as-is, assertions not
// rewritten).
// Skip does not mean lost coverage: upstream intent → fork-equivalent pin
// mapping (the [fork] block at the end of this file runs unconditionally):
//   #1/#2 two-tier action presentation → [fork] inline + width-measured overflow collapse
//   #3 covered mis-touch protection    → [fork] covered remnants must stay gone (retired)
//   #4 layer stays open after use      → [fork] keepMobileToolbarOpen/setMobileToolbarMoreOpen
//                                        must stay gone (retired; single overflow = the
//                                        vertical-••• more menu on every width)
//   #5 theme/language entries          → [fork] dual entry coexistence (top bar + upstream #772 settings panel)
//   #6 stats degradation               → AppShell.stat-fallback.test.mjs (4 pins)
//   #7 trust warnings/file toggle      → AppShell.topbar-dedup.test.mjs + AppShell.mobile-topbar-toggle.test.mjs
const upstreamStructSkip = source.includes("renderChatToolbarActions(")
  ? false
  : (source.includes("renderTopbarItem(")
    ? "local AppShell implements its own top bar (renderTopbarItem); upstream mobile-toolbar source structure does not apply (intent pinned by the [fork] block at the end of this file and the equivalents in stat-fallback/topbar-dedup/mobile-topbar-toggle)"
    : false);



test("keeps action icons inline in medium mobile sidebars", { skip: upstreamStructSkip }, () => {
  assert.match(mobileHookSource, /NARROW_MOBILE_QUERY = "\(max-width: 480px\)"/);
  assert.match(source, /const isNarrowMobile = useIsNarrowMobile\(\);/);
  // 合并修正（2026-11）：上游 medium 行内平铺组（renderChatToolbarActions/
  // renderDebugButton/renderMainFileToggle for !isNarrowMobile）已删——fork 自绘
  // 顶栏（renderTopbarItem + 测量溢出）覆盖所有宽度档，重复渲染曾把 Debug/文件
  // 面板开关在桌面/medium 堆叠两次（同 topbar-dedup.test 防的 auto-merge 双堆
  // 叠）。窄屏 Agents+More 组保留。
  assert.doesNotMatch(source, /\{!isNarrowMobile && renderChatToolbarActions\(true\)\}/);
  assert.doesNotMatch(source, /\{renderMainFileToggle\(true\)\}/);
  assert.match(source, /\{isNarrowMobile && \([\s\S]*?data-mobile-toolbar-more="true"/);
});

test("uses a compact narrow-mobile toolbar with a floating action layer", { skip: upstreamStructSkip }, () => {
  assert.match(source, /data-mobile-toolbar="true"[\s\S]*?flex: 1,[\s\S]*?minWidth: 0/);
  // 合并注：窄屏布局 = Agents 按钮 + More 按钮并排，浮动层从两者之后开始。
  assert.match(
    source,
    /data-mobile-toolbar-actions="true"[\s\S]*?position: "absolute"[\s\S]*?right: 0,[\s\S]*?left: `calc\(2 \* \$\{TOP_BAR_ICON_BUTTON_SIZE\}\)`/,
  );

  for (const action of ["history", "name", "agents", "branches", "system", "tools"]) {
    assert.match(source, new RegExp(`data-mobile-toolbar-action=(?:\\{mobile \\? )?"${action}"`));
  }
});

test("only renders the Agents switcher when the active session family has subagents", () => {
  // 窄屏 tier 的 Agents 按钮走 renderAgentsButton：session-family 门控落在 disabled/opacity
  // 上（activeSessionFamily），badge 仅在有 running subagent 时渲染（2026-11-15 起
  // renderChatToolbarActions 退役，upstream 行内 "agents" 按钮随之消失，该门控收拢于此）。
  assert.match(source, /cursor: activeSessionFamily \? "pointer" : "not-allowed", opacity: activeSessionFamily \? 1 : 0\.45/);
  assert.match(source, /\{agentsBadge && agentsBadge\.count > 0 && renderAgentsBadge\(agentsBadge, mobile\)\}/);
  assert.match(source, /activeTopPanel === "agents" && activeSessionFamily && selectedSession/);
});

test("keeps the Agents panel open while switching sessions and positions it at the left", () => {
  assert.match(source, /const AGENT_PANEL_WIDTH = 420/);
  assert.match(
    source,
    /if \(activeTopPanel === "agents"\)[\s\S]*?left: topBarRect\.left[\s\S]*?width: Math\.min\(AGENT_PANEL_WIDTH, topBarRect\.width\)/,
  );
  assert.match(source, /<AgentSessionPanel[\s\S]*?onSelectSession=\{handleSelectSession\}/);
});

test("only renders branch toolbar controls for sessions with branches", () => {
  assert.match(source, /const sessionHasBranches = hasSessionBranches\(branchTree\)/);
  // 2026-11-15：上游 overlay 里的 mobile 行内分支按钮随 renderChatToolbarActions 退役；
  // 移动端分支入口 = fork 顶栏 branch 项（renderTopbarItem）+ 此处 isMobile BranchNavigator。
  assert.doesNotMatch(source, /\{sessionHasBranches && \(mobile \? \(/);
  assert.match(source, /\{isMobile && sessionHasBranches && \(/);
  assert.match(source, /panel === "branches" \? null : panel/);
});

test("keeps covered statistics and file controls out of interaction and focus", { skip: upstreamStructSkip }, () => {
  assert.match(source, /const covered = mobile && isNarrowMobile && mobileToolbarMoreOpen;/);
  // 合并注：merged renderMainFileToggle 的禁用条件是 covered（fork 顶栏项自定义体系自管 showChat 门控）。
  assert.match(source, /disabled=\{covered\}[\s\S]*?tabIndex=\{covered \? -1 : undefined\}/);
  assert.match(source, /data-mobile-toolbar-file=\{mobile \? "true" : undefined\}[\s\S]*?visibility: covered \? "hidden" : "visible"/);
  assert.match(source, /aria-hidden=\{covered \? true : undefined\}/);
});

test("the mobile action layer machinery stays retired (single overflow = the vertical ••• more menu)", () => {
  // 2026-11-15 retirement: the horizontal-••• "More controls" button, its floating
  // overlay, the keep-open plumbing and the pointer/Escape layer-closer are all gone.
  // Any of these coming back (auto-merge) means a second overflow menu again — keep them out.
  assert.doesNotMatch(source, /data-mobile-toolbar-more|mobile-toolbar-actions|handleMobileToolbarMoreToggle|mobileToolbarMoreOpen|mobileToolbarRef/);
  assert.doesNotMatch(source, /renderChatToolbarActions/);
});

test("keeps the mobile action layer open after using an expanded action", { skip: upstreamStructSkip }, () => {
  const toggleTopPanel = source.match(/const toggleTopPanel = useCallback\([\s\S]*?\n  \}, \[isMobile, isNarrowMobile\]\);/)?.[0];
  const historyHandler = source.match(/onClick=\{\(\) => \{[\s\S]*?handleViewFullHistory\(\);[\s\S]*?\n          \}\}/)?.[0];
  const autoNameHandler = source.match(/onClick=\{\(\) => \{[\s\S]*?void handleAutoName\(\);[\s\S]*?\n              \}\}/)?.[0];

  for (const handler of [toggleTopPanel, historyHandler, autoNameHandler]) {
    assert.ok(handler);
    assert.doesNotMatch(handler, /setMobileToolbarMoreOpen\(false\)/);
    assert.match(handler, /setMobileToolbarMoreOpen\(true\)/);
  }

  assert.match(source, /toggleTopPanel\("branches", true\)/);
  assert.match(source, /handleSystemInfoToggle\("system", mobile\)/);
  assert.match(source, /handleSystemInfoToggle\("tools", mobile\)/);
  // 合并注：merged 的 session 面板按钮在打开时顺带刷新统计（toggleTopPanel("session") 在块内）。
  assert.match(source, /toggleTopPanel\("session"\);/);
});

test("keeps theme and language in settings instead of the chat toolbar", { skip: "upstream assertion contradicts the fork decision (fork top bar keeps theme/language entries instead of settings-panel-only); fork intent positively pinned by the [fork] dual-entry test at the end of this file" }, () => {
  assert.doesNotMatch(source, /renderThemeButton/);
  assert.doesNotMatch(source, /renderLanguageButton/);
  assert.doesNotMatch(source, /toggleTopPanel\("language"/);
  assert.doesNotMatch(source, /data-mobile-toolbar-action=\{mobile \? "theme"/);
  assert.doesNotMatch(source, /data-mobile-toolbar-action=\{mobile \? "language"/);
  assert.match(source, /import \{ useTheme \} from "@\/hooks\/useTheme"/);
  assert.match(source, /useTheme\(\);/);
});

test("prioritizes context and cost when the mobile statistics area narrows", { skip: "[fork] .mobile-session-stats 容器查询样式在 fork 顶栏自定义体系里从未落地（main 上该断言一直被 upstreamStructSkip 跳过）；fork 的统计降级由 AppShell.stat-fallback.test.mjs 四条钉住" }, () => {
  assert.match(source, /\.mobile-session-stats \{[\s\S]*?container-type: inline-size/);
});

test("places trust warnings below the mobile toolbar and the file toggle in toolbar flow", { skip: "[fork] fork 的移动端信任横幅（data-mobile-trust-banner）与 renderProjectTrustWarning 在 fork 顶栏自定义体系里从未落地（main 上一直被 upstreamStructSkip 跳过）；fork 的信任警告钉在 AppShell.topbar-dedup.test 的内联 IIFE 断言" }, () => {
  assert.match(source, /projectTrust\?\.requiresTrust/);
  assert.match(source, /data-mobile-trust-banner=\{mobileBanner \? "true" : undefined\}/);
  assert.doesNotMatch(source, /File panel toggle — always visible at top-right/);
  assert.doesNotMatch(source, /position: "fixed", top: "env\(safe-area-inset-top\)"/);
});

// ═══════════════════════════════════════════════════════════════════════════════
// [fork] intent pins (run unconditionally) — the upstream structure assertions
// above are skipped wholesale under this fork's custom-drawn top bar, but the
// UX intents they guard must have equivalent pins on the fork implementation,
// so skips do not accumulate into an unsupervised black hole with each merge.
// Convention: upstream test text keeps its skip and is not rewritten; the same
// file must have matching [fork] pins at the end, or the mapping table at the
// top of this file must note which fork test file already covers it.
// ═══════════════════════════════════════════════════════════════════════════════

const settingsPanelSource = await readFile(new URL("./SettingsPanel.tsx", import.meta.url), "utf8");

test("[fork] top-bar actions in two tiers: inline renderTopbarItem(item,true) + width-measured overflow layer (item,false) collapse (maps to upstream #1/#2)", () => {
  assert.match(source, /renderTopbarItem\(item, true\)/);
  assert.match(source, /const appCenterFallbackMenu = overflowItems\.length > 0 \? \(/);
  assert.match(source, /renderTopbarItem\(item, false\)/);
  // collapse decision uses measured width (forMeasure probe render) rather than a fixed breakpoint — one mechanism across both narrow/medium tiers
  assert.match(source, /const renderTopbarItem = \(id: string, inRow: boolean, forMeasure = false, forPreview = false\)/);
});

test("[fork] no covered remnants in the file toggle (maps to upstream #3; the ⋯ layer it guarded against is retired)", () => {
  // The covered five-piece set existed to keep the file toggle untouchable while the
  // retired horizontal-••• layer was open. With the layer gone, any `covered` remnant
  // in renderMainFileToggle is dead code riding back in on a merge — keep it out.
  assert.doesNotMatch(source, /const covered = mobile && isNarrowMobile/);
  assert.doesNotMatch(source, /visibility: covered \? "hidden" : "visible"/);
  assert.doesNotMatch(source, /pointerEvents: covered \? "none" : "auto"/);
});

test("[fork] keep-open plumbing stays retired (maps to upstream #4; there is no second layer to keep open)", () => {
  // toggleTopPanel/handleSystemInfoToggle are back to single-argument panel toggles;
  // keepMobileToolbarOpen / setMobileToolbarMoreOpen / the history-autoName reopen
  // dance all belonged to the retired horizontal-••• layer. Coming back = merge damage.
  assert.doesNotMatch(source, /keepMobileToolbarOpen/);
  assert.doesNotMatch(source, /setMobileToolbarMoreOpen/);
  assert.match(source, /onClick=\{\(\) => toggleTopPanel\("agents"\)\}/);
  assert.match(source, /onClick=\{\(\) => toggleTopPanel\("theme"\)\}/);
  assert.match(source, /onClick=\{\(\) => toggleTopPanel\("language"\)\}/);
  assert.match(source, /act\(\(\) => toggleTopPanel\("debug"\)\)\(menu\)/);
});

test("[fork] theme/language dual entries coexist: kept in the top bar (fork decision) + settings panel takes effect (upstream #772)", () => {
  // top bar (fork's custom renderer + the corresponding dropdown panel items)
  assert.match(source, /const renderThemeButton = \(mobile: boolean\) => \(/);
  assert.match(source, /const renderLanguageButton = \(mobile: boolean\) => \(/);
  assert.match(source, /setThemePreference\(option\.id\)/);
  assert.match(source, /setLocale\(plugin\.id as typeof locale\)/);
  // settings panel (introduced by upstream #772, takes effect automatically on merge) — both entries write the same state; neither side may be removed
  assert.match(settingsPanelSource, /setThemePreference\(option\.id\)/);
  assert.match(settingsPanelSource, /setLocale\(plugin\.id as typeof locale\)/);
});

test("closes top-bar dropdowns when the file panel expands to full width", () => {
  assert.match(
    source,
    /const handleRightPanelExpandToggle = useCallback\(\(\) => \{\s*setActiveTopPanel\(null\);\s*if \(rightPanelSizeMode === "wide"\) \{\s*setRightPanelSizeMode\("full"\);/,
  );
  assert.match(source, /onClick=\{handleRightPanelExpandToggle\}/);
  assert.match(source, /if \(rightPanelFullWidth\) setActiveTopPanel\(null\);/);
});

test("[fork] tri-state right-panel expand: wide snapshot + two-step width + restore-on-exit", () => {
  // dock → wide: collapse the sidebar and queue the absorbed width (two-step).
  assert.match(source, /wideSnapshotRef\.current = \{ sidebarOpen: true, rightWidth: rightPanelWidthRef\.current \};/);
  assert.match(source, /widePendingWidthRef\.current = sidebarWidthRef\.current \+ rightPanelWidthRef\.current;/);
  // Step two applies the width only after the sidebarOpen=false commit (same-batch
  // would clamp against the stale open-sidebar max and change the chat width).
  assert.match(source, /if \(rightPanelSizeMode !== "wide" \|\| widePendingWidthRef\.current === null\) return;/);
  // Leaving wide restores the user's width over any wide width stored meanwhile.
  assert.match(source, /rightPanelResizer\.setWidth\(snapshot\.rightWidth, \{ persist: true, forcePersist: true \}\);/);
  // Sidebar re-opened while wide → back to dock (user wants the three columns).
  assert.match(source, /if \(rightPanelSizeMode !== "wide" \|\| !sidebarOpen\) return;/);
  // Panel closed / mobile band while wide → restore snapshot, fall back to dock.
  assert.match(source, /exitRightPanelWide\(true\);\s*\}, \[exitRightPanelWide, isMobile, rightPanelOpen\]\);/);
  // Shrinking below the split band while wide restores immediately (window resize
  // listener — the event path the panel resizer itself uses).
  assert.match(source, /if \(window\.innerWidth < SPLIT_PANEL_MIN_WIDTH\) exitRightPanelWide\(true\);/);
});

test("a sidebar pick closes the phone's drawer unless it asks to stay open (the sidebar's Fork)", () => {
  assert.match(source, /const handleSelectSession = useCallback\(\(session: SessionInfo, isRestore = false, entryId\?: string, blockIndex\?: number, options\?: SelectSessionOptions\) => \{/);
  assert.match(source, /if \(isMobile && !isRestore && !options\?\.keepSidebarOpen\) setSidebarOpen\(false\);/);
});
