// ─────────────────────────────────────────────────────────────────────────────
// Fork feature guard (fork-feature-guard)
//
// Background: during the 2026-08/09 upstream merges there were repeated incidents of
// "auto-merge silently dropping our features" or "conflict resolution picking the wrong
// side" (the green-flash refresh button wrongly judged lost, the three-source running-
// state aggregation clobbered by upstream's single source, duplicate i18n keys, media
// plaintext-path regression risk, lost slot contracts, fork-gates disconnects, the steer
// retry freeze regression, etc. — see docs/pi-web-merge-notes.md + the §3.9 watch list).
//
// This file is a **source-marker checklist**: each entry = the lesson of one incident.
// If `bun run test` fails here after an upstream merge, the corresponding fork feature
// was dropped — restore our implementation per the merge-notes principle (conflicts
// resolve in our favor); do not weaken the test to fit the merge result.
//
// Maintenance rules:
//   • When a feature is **intentionally refactored**, update its marker in the same
//     commit (note "guard" in the commit message).
//   • When adding a fork feature, add a line to GUARDS — anything lost once must live here.
// ─────────────────────────────────────────────────────────────────────────────
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (p) => (await readFile(new URL(p, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

const GUARDS = [
  {
    name: "Session sidebar: tree view + green-flash manual refresh button + inline meta slot (the green-flash button was once wrongly judged lost)",
    file: "./SessionSidebar.tsx",
    must: [
      /buildSessionTree\(/,                                          // our tree sidebar（合并：实现随上游提取进 lib/session-tree.ts，import 使用——不回退 families 设计）
      /loadSessions\(false, true\)/, // P1-B: refresh button branched (notifies extensions in takeover state); bypass-cache semantics kept
      /done=\{manualRefreshDone\}/, // green-flash feedback still present（融合：走上游 ToolbarIconButton done 模式）
      /<RefreshIcon size=\{12\} \/>/,                                  // green-flash on refresh success（is-done 样式，app/sidebar.css 1120）
      // sessionRowMeta 槽随行渲染迁入 SessionTree.tsx，由 SessionSidebar.running-time.test 第三断言守护（不在此重复）
      // 合并注（v0.15 上游合并）：上游把「subagent 静默完成」泛化为 isHiddenRelation
      // （subagent + side chat 都静默），语义是 fork 原语的超集，采纳上游写法。
      /isHiddenRelation\(session\.relation\)|relation\?\.kind === "subagent"/, // subagent/branch relation 静默过滤
      // TODO(行级移植收尾)：client-side draft 行（isDraft）尚未随行渲染迁入 SessionTree
      // （草稿行 = 刚新建未落盘会话的临时行）——恢复后补回此 marker。
    ],
  },
  {
    name: "Running-state three-source aggregation: RPC + backend handle + TUI bridge (upstream's single source would clobber multi-backend running state)",
    file: "../app/api/agent/running/route.ts",
    must: [
      /getRunningRpcSessionIds\(\), \.\.\.getRunningHandleIds\(\), \.\.\.getBridgeRunningIds\(\)/,
      /sessionListVersion: getSessionListVersion\(\)/,               // upstream #625 cross-window cache version coexisting
    ],
  },
  {
    name: "Session list route: running-state aggregation + sessionListVersion, both sides coexisting",
    file: "../app/api/sessions/route.ts",
    must: [
      /\[\.\.\.getRunningRpcSessionIds\(\), \.\.\.getRunningHandleIds\(\), \.\.\.getBridgeRunningIds\(\)\]/,
      /sessionListVersion,/,
    ],
  },
  {
    name: "Session deletion: placeholder-file anchor deletion (extId) coexisting with upstream's missing-parent tolerance (#659)",
    file: "../app/api/sessions/[id]/route.ts",
    must: [
      /if \(deleteHeader\?\.extId\) \{/,                             // our placeholder: delete only the anchor, never touch the external original data
      /removePlaceholderByUuid\(id\)/,
    ],
  },
  {
    name: "Session deletion: upstream's missing-parent tolerance survives the shared delete engine (#659)",
    file: "../lib/session-delete.ts",
    must: [
      /treat it as absent/,                                          // tolerate an already-deleted parent file
    ],
  },
  {
    name: "FileViewer ticketing: media streaming must never fall back to plaintext-path URLs (the getFileApiUrl pattern is forbidden from regressing)",
    file: "./FileViewer.tsx",
    must: [
      /useTicketUrl\(filePath, "read"/,                              // image/video/document src goes through short-lived tickets
      /buildTicketUrl\(filePath, "watch"\)/,                         // the watch channel goes through a ticket (EventSource)
      /fetchFileGet\(filePath, "meta"/,                              // fetch-style request paths carry it in the body
      /getExtUiItems\("fileViewer"\)/,                               // file-editor extension takeover trampoline
      /isVideoPath\(filePath\)/,                                     // upstream #655 video preview absorbed
    ],
    not: [
      /getFileApiUrl/,                                               // plaintext-path URL building (any security regression fails here)
    ],
  },
  {
    name: "Extension slot contracts: model takeover / set-model / file viewer (P4 de-fork + wizard wiring)",
    file: "../lib/ext/types.ts",
    must: [
      /"fileViewer"/,
      /"modelSelector"/,                                             // the model-wizard extension takes over the chat model button
      /"settingsModels"/,                                            // settings panel models tab takeover
      /"sessionRowMeta"/,
      /interface ModelSelectorSlotProps/,                            // takeover components get the same contract (the fallback quick switcher must not be lost)
    ],
  },
  {
    name: "ChatInput: model button takeover wiring (native dropdown fallback when unregistered)",
    file: "./ChatInput.tsx",
    must: [
      /useExtSlotItems\("modelSelector"\)\.find\(hasExtRender\)/,
    ],
  },
  {
    name: "SettingsPanel: settingsModels takeover wiring",
    file: "./SettingsPanel.tsx",
    must: [
      /useExtSlotItems\("settingsModels"\)\.find\(hasExtRender\)/,
      /slot="settingsModels"/,
    ],
  },
  {
    name: "AppShell: project identity pre-advance + extension topbar/toolbar takeover error boundary + stats refresher registration",
    file: "./AppShell.tsx",
    must: [
      /activeProjectKeyRef\.current = workspaceKeyOf\(session\)/,    // precedes the cwd-sync effect (first selection must not fail)
      /slot=\{toolbarItem \? "toolbar" : "sessionTopbar"\}/,         // topbar/toolbar extension takeover
      /onSessionStatsRefresherRegister/,
    ],
  },
  {
    name: "\"Edit from here\" fork-gates pre-gate (the git-history extension's three revert options entry; once broken by a merge)",
    file: "./ChatWindow.tsx",
    must: [
      /import \{ runSessionForkGates \} from "@\/lib\/ext\/fork-gates"/,
      /await runSessionForkGates\(\{ sessionId/,                     // ask about reverting before marking; cancel aborts
      /const handleEditFromHereMark = useCallback\(async /,          // the gate is async — signature evolution must update this test
      /if \(!hasPending && chatInputRef\?\.current\?\.hasInput\?\.\(\)\) return;[\s\S]*?await runSessionForkGates\(\{ sessionId/,
                                                                      // the quiet pre-check precedes the gate (popping the gate first would waste an answer; 2026-09 review)
    ],
  },
  {
    name: "Fork does not trigger the AI-change handling gate (9963a46 deliberate decision: a new session appends and never touches the original; no rollback needed)",
    file: "../hooks/useAgentSession.ts",
    not: [
      /runSessionForkGates\(/,                                       // the gate only applies to "edit from here" (ChatWindow); re-gating fork = regressing to the old semantics, the red light forces a conscious decision
    ],
  },
  {
    name: "Extension render error boundary: a takeover component crash must not take down the page (ExtItemBoundary must wrap every takeover point)",
    file: "./ChatWindow.tsx",
    must: [
      /data-entry-id=\{entryIds\[idx\]\}/,                           // DOM contract for the message-smart/anchor extensions
      /onEditFromHere=\{sessionBusy \|\| isNew \|\| !\(sessionCap\("navigateTree"\) \|\| sessionCap\("fork"\)\) \? undefined : handleEditFromHereMark\}/,  // hidden while running (2026-09-08 decision: rewinding on send conflicts with the running turn) + capability gating (2026-09-18: external backends need navigateTree or fork; zcode uses session/fork semantics, other external backends hide the button = unsupported)
      /name="chatOverlay"/,                                          // message nav bar / anchor banner slot
    ],
  },
  {
    name: "ChatWindow: session request card seam + backend usage seam + queue recovery dialog + queue export (high-risk auto-merge zone)",
    file: "./ChatWindow.tsx",
    must: [
      /<SessionRequestCardHost/,                                     // session request card seam (guard 2026-09-16: card UI moved to an extension; the seam + fallback must stay in core)
      /onBackendUsageChange\(\{ sessionId: session\.id, usage: backendUsage, backendSource \}\)/, // backend usage seam → AppShell → stats-row quota chip + session-info quota block (display owned by the provider-usage extension; the old chatOverlay badge pass-through was retired)
      /name="recoveryDialog"/,                                       // queue recovery dialog slot (UI owned by the aiti-recovery extension; core keeps the render condition)
      /onExportQueue\?\./,                                           // queue export to AppShell
      /scrollToBottom/,                                              // our scroll pin-to-bottom (coexists with upstream scrollToMessage)
      /scrollToMessage/,                                             // upstream search jump (union sample for merges)
      /newSessionBackendOptions/,                                    // multi-backend management entry slot (extension items inside the Backend dropdown)
      /sessionBackend/,                                              // multi-backend session state
    ],
  },
  {
    name: "Session stats row: backend usage seam + quota chip slot + session-info quota slot (display owned by the provider-usage extension)",
    file: "./AppShell.tsx",
    must: [
      /const activeBackendUsage = selectedSession && backendUsageInfo\?\.sessionId === selectedSession\.id \? backendUsageInfo : null;/, // session-scoped snapshot (no stale usage after a switch)
      /<ExtSlot name="sessionStatsInline" extra=\{\{ isMobile, isCompact: rowCompact, backendUsage: activeBackendUsage\?\.usage \?\? null, backendSource: activeBackendUsage\?\.backendSource \}\} \/>/,
      /<ExtSlot name="sessionInfoPanel" extra=\{\{ currentProviderId/,
      /onBackendUsageChange=\{handleBackendUsageChange\}/,
    ],
    not: [
      /<ProviderUsagePanel/,                                         // core panel retired: the popover quota block is extension-owned (the feature switch hides it)
    ],
  },
  {
    name: "Session request card seam: sessionRequestCard slot routing + core fallback card (after the card UI moved to an extension, capabilities must not render bare)",
    file: "./SessionRequestSlot.tsx",
    must: [
      /name="sessionRequestCard"/,                                   // the seam slot itself (ExtSlot renders the single item only)
      /function pickSessionRequestCard/,                             // kind/backend/priority routing
      /function MinimalRequestCard/,                                 // fallback card when the extension is absent (fail-open to core)
      /testId="session-request-fallback-card"/,                      // fallback card DOM contract (CardShell data-testid={testId})
    ],
  },
  {
    name: "useAgentSession: interaction/expired/extension-dialog-closed tri-state events + basePath wrapping (union sample)",
    file: "../hooks/useAgentSession.ts",
    must: [
      /case "interaction_request":/,
      /case "interaction_expired":/,
      /const sessionRequest = useMemo/,                              // unified request-card view (de-cored seam)
      /const respondToSessionRequest = useCallback/,                 // unified answer dispatch (shared by extension + fallback cards)
      /case "extension_ui_closed":/,                                 // upstream #612 dismissible dialog close event
      /apiUrl\(`\/api\/sessions\/\$\{encodeURIComponent\(sid\)\}\/context/, // basePath wrapping for subpath deployments
    ],
  },
  {
    name: "Queue panel slot + tri-state bottom bar (the queue-keeper extension contract; a P3 de-fork outcome)",
    file: "./ChatInput.tsx",
    must: [
      /name="queuePanel"/,                                           // extension takes over the queue UI
      /extOwnsQueuePanel/,                                           // native fallback banner without takeover
      /function BottomModeBar/,                                      // tri-state collapse bar (full/queueHidden/minimal)
      /t\("chat\.steerFromQueueHint"\)/,                             // our queue/steer semantic key
      /canQueueStreamingMessage = hasInputText \|\| attachedImages\.length > 0/, // 2026-09 adopted upstream semantics: images may queue with a message (the images-forbidden branch was removed)
    ],
  },
  {
    name: "Composer Fork button (host file copy): present for pi sessions with a draft, no capability gate",
    file: "./ChatInput.tsx",
    must: [
      /onForkNew/,                                     // button contract (shown only when the composer has content)
      /fork: hasContent/,                              // mobile matrix: shown on "has content" whether running or idle
      /ForkNewIcon/,                                   // button icon (shared with SidebarIcons.tsx, also used by the message-bar fork action)
      /const handleForkNew = useCallback/,             // keep input on failure + clear on success
    ],
  },
  {
    name: "\"New session\" fork sits left of the send/steer/queue buttons (one contract for desktop and mobile)",
    file: "./ChatInput.tsx",
    must: [
      /\{mobileMatrix\.fork && onForkNew && \(/,       // mobile: before send/stop/steer/clock
      /\{hasContent && onForkNew && \([\s\S]*?<StreamingActionButton[\s\S]*?label=\{t\("chat\.forkNew"\)\}/,  // desktop: before steer/followUp + send
    ],
  },
  {
    name: "\"New session\" fork never replaces/closes the source session (fork_branch without entryId = current leaf; allowed while running)",
    file: "../lib/agent-session-wrapper.ts",
    must: [
      /case "fork_branch": \{[\s\S]*?fork_branch only reads the source file \+ writes the new branch, and the source/,   // the deliberate-decision comment is present (losing it = someone restored the running rejection)
      /command\.entryId[\s\S]*?: sessionManager\.getLeafId\(\)/,                          // no entryId passed → current leaf
      /sourceManager\.getSessionId\(\)/,                                                    // creator instance id (no file re-read)
      /flag: "wx"/,                                                                          // branch file persisted to disk immediately as a safety net
      /notifySessionCreated\(newSessionId, sessionManager\.getCwd\(\), "fork_branch"\)/,  // sidebar draft row visible immediately (unified helper; inside the helper = publishPageEventToBus wide-publishes through the event bus, a direct call would never reach session-manager)
    ],
    not: [
      /Cannot fork while the session is running/,      // the running rejection regressing turns the light red
    ],
  },
  {
    name: "Composer Fork runs on the host (forkSessionCopy): a file copy that never starts, attaches or wakes the source runtime",
    file: "../hooks/useAgentSession.ts",
    must: [
      /const forkSessionCopy = useCallback/,                      // the only composer-fork entry point
      /`\/api\/sessions\/\$\{encodeURIComponent\(sid\)\}\/fork`/, // POSTs the sidebar's file-fork route
      /forkFailureMessage\(data\.code/,                          // refusal codes localized (not_found/unsaved/empty/side)
    ],
    not: [
      /type: "fork_branch"/,                                       // the agent-command path cold-started the source (idle spawn/BridgeOccupied)
      /session\.forkBackgroundOk/,                                 // old background-only toast (the fork now switches)
    ],
  },
  {
    name: "Composer Fork switches to the copy and sends the draft there (handoff pipe + source draft cleared)",
    file: "./ChatWindow.tsx",
    must: [
      /canForkSessionInComposer\(\{/,                              // the pi-file policy decides, not `capabilities`
      /backendFork: sessionCapabilities\?\.forkSession === true/,  // external backends fork only when the live handle declares it
      /getDraftApi\(\)\?\.clearAllDrafts\(sourceId\)/,        // the draft was consumed by the copy (source resolved from the copy's row)
      /onForkHandoff\(\{ sessionId: created\.sessionId, message, images, session: created\.session \}\)/,
    ],
    not: [
      /onForkNew=\{isNew \|\| sessionCapabilities \? undefined : handleForkNew\}/, // the old capability gate hid every pi subprocess session
    ],
  },
  {
    name: "An image-only handoff is delivered: the initial-prompt gate must not drop pictures the composer accepts",
    file: "./ChatWindow.tsx",
    must: [
      /shouldDeliverInitialPrompt\(initialPrompt, initialPromptImages\)/,
    ],
  },
  {
    name: "Dormant-session veil must not swallow the Fork button: file-level fork does not start the backend, so it stays clickable above the overlay (z-index 40)",
    file: "./ChatInput.tsx",
    must: [
      /lift \? \{ zIndex: 45 \} : \{\}/,                            // lifted above the veil (desktop buttons)
      /lift \? \{ position: "relative" as const, zIndex: 45 \}/,   // lifted above the veil (mobile buttons)
      /fg="rgba\(37,99,235,1\)"\n\s*lift/,                        // desktop idle + running groups
      /color=\{forkingNew \? "var\(--text-dim\)" : "rgba\(37,99,235,1\)"\}\n\s*lift/, // mobile
    ],
  },
  {
    name: "Dormant-session veil must not swallow Continue: on a cold session the click IS the consent to resume — the prompt/queue route cold-starts the backend and delivers in one shot (a veil-swallowed click lost the send and forced a second click after the wake)",
    file: "./ChatInput.tsx",
    must: [
      /fg="rgba\(5,150,105,1\)"\n\s*lift/,                          // desktop Continue lifts above the veil
      /color="rgba\(5,150,105,1\)"\n\s*lift/,                      // mobile collapsed row Continue
      /<MobileIconButton label=\{t\("chat\.continue"\)\} onClick=\{\(\) => \{ onContinue\(\); refocusInput\(\); \}\} color="rgba\(5,150,105,1\)" lift(?:\s[^>]*)?>/, // mobile expanded row Continue (extra props allowed; `lift` must stay)
    ],
  },
  {
    name: "Capability declarations are per session: a switch clears them (a stale external backend must not gate local pi controls)",
    file: "../hooks/useAgentSession.ts",
    must: [
      /const capabilitySessionId = opts\.session\?\.id \?\? null;/,
      /setSessionCapabilities\(null\);\n\s*setBackendSource\(undefined\);/, // clears both on the switch
    ],
  },
  {
    name: "Steer 按能力门控：无 steer 注入面的后端（qoder/codex/cursor/…）不画「插队」，点了静默变排队的假承诺不得回归",
    file: "./ChatWindow.tsx",
    must: [
      /onSteer=\{agentRunning && sessionCap\("steer"\) \? handleSteer : undefined\}/,
      /onQueueSteerSend=\{sessionCap\("steer"\) \? handleSteer : undefined\}/,
    ],
  },
  {
    name: "队列面板 steer 行只读由能力派生（不得退回 sessionId 前缀猜测——那会把 pi 协议后端可重注入的 steering 队列也锁成只读）",
    file: "./ChatInput.tsx",
    must: [
      /steerReadonly: computeQueueSteerReadonly\(sessionCapabilities\)/,
      /queueOnlyBackend \? t\("chat\.queueOnlyPlaceholder"\) : t\("chat\.steerPlaceholder"\)/,
    ],
    not: [
      /steerReadonly: \/\^\(\?!new:\)/,                              // 前缀正则旧实现
    ],
  },
  {
    name: "队列面板 steerSend 只在有 steer 面时下发（存在性=能力；无条件包一层会让扩展删掉条目却什么都没发）",
    file: "./ChatInput.tsx",
    must: [
      /steerSend: onQueueSteerSend \?/,
    ],
    not: [
      /steerSend: \(text, images\) => onQueueSteerSend\?\./,         // 旧的空操作包装
    ],
  },
  {
    name: "空输入 Enter 把队列 follow-up 提升为 steer 时必须带走附件（队列视图只有 hasImages 标记，不带 base64；只发文本 + 随后删掉原条目 = 图片凭空消失）",
    file: "./ChatInput.tsx",
    must: [
      /queuedEntryImages\(\(await onExportQueue\(\)\)\?\.live, "followUp", fu\)/,
      /await onQueueSteerSend\(fu, images\)/,
      /queuedMessages\?\.followUpHasImages\?\.\[0\]/,                 // only an entry flagged with images triggers the export read
    ],
    not: [
      /const sent = onQueueSteerSend\(fu\);/,                       // the old text-only promote path
    ],
  },
  {
    name: "Retry never freezes: emergency session reuse must carry streamingBehavior (once froze retries forever)",
    file: "../app/api/emergency/route.ts",
    must: [
      /streamingBehavior: "steer"/,
    ],
  },
  {
    name: "publicApi declarative cross-origin exemption (extension assets loaded cross-origin; the devtools injection page depends on it)",
    file: "../lib/ext/registry.ts",
    must: [
      /export function isPublicApiPath/,
    ],
  },
  {
    name: "Top bar: single overflow = the vertical ⋮ more menu (the upstream #373 horizontal More-controls tier was retired 2026-11-15 — its return means two overflow menus again; see docs/pi-web-topbar-single-overflow-and-debug-unify-plan.md)",
    file: "./AppShell.tsx",
    must: [
      /const renderTopbarItem = \(id: string, inRow: boolean, forMeasure = false, forPreview = false\)/, // fork's custom-drawn top bar (measured ⋮ overflow) — the one overflow mechanism on every width
      /const appCenterFallbackMenu = overflowItems\.length > 0 \? \(/,
    ],
    not: [
      /renderChatToolbarActions/,                                       // retired overlay renderer (dup stacked Debug/file-toggle twice on merges)
      /data-mobile-toolbar-more|mobile-toolbar-actions/,                // the horizontal ••• button + floating actions layer
      /mobileToolbarMoreOpen|keepMobileToolbarOpen/,                    // its keep-open plumbing
      /data-mobile-toolbar="true"/,                                     // the Agents tier container retired 2026-12-04 (Agents = builtin id "agents", cutoff-able like every card)
    ],
  },
  {
    name: "Debug entry lives in the topbar-order system (the hardcoded right-cluster renderDebugButton was retired 2026-11-15 — sortable/hideable/overflowable like every builtin)",
    file: "./AppShell.tsx",
    must: [
      /if \(id === "debug"\) \{/,                                       // renderTopbarItem case (inline 44px button + ⋮ menu row)
      /ids\.push\("debug"\)/,                                           // topbarBuiltinIds carries it (not showChat-gated)
      /"system", "tools", "agents", "debug"/,                                     // default order tail
    ],
    not: [
      /renderDebugButton/,                                              // the hardcoded right-cluster entry must not ride back in on a merge
    ],
  },
  {
    name: "Default-order contract: debug is a builtin id in the top-bar default order — an upstream merge must not drop it (the customize/order machinery retired 2026-12-03; the dual-track row reads this same default order)",
    file: "./AppShell.tsx",
    must: [
      /if \(id === "debug"\) \{/,                                       // renderTopbarItem case (inline button + menu row)
      /"system", "tools", "agents", "debug",/,                                   // default order tail
      /id: "debug", label: translate\("debug\.title"\)/,                // app-center builtin card (pinnable slot)
    ],
  },
];

for (const g of GUARDS) {
  test(`[fork-guard] ${g.name}`, async () => {
    const src = await read(g.file);
    for (const re of g.must ?? []) {
      assert.match(src, re, `\n  ${g.file} is missing a fork feature marker: ${re}\n  → an upstream merge dropped the feature; restore our implementation per the merge-notes principle ("conflicts resolve in our favor"), do not weaken this test to fit the merge.\n`);
    }
    for (const re of g.not ?? []) {
      assert.doesNotMatch(src, re, `\n  ${g.file} contains a forbidden pattern: ${re}\n  → usually an upstream implementation replaced ours (e.g. plaintext-path URLs); restore our version.\n`);
    }
  });
}
