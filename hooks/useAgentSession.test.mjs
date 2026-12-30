import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const jitiSource = async (url) => (await readFile(url, "utf8")).replace(/\r\n/g, "\n");
const source = await jitiSource(new URL("./useAgentSession.ts", import.meta.url));
// The event-stream/lease/grace orchestration lives in useSessionEventStream: its pins follow it there.
const streamSource = await jitiSource(new URL("./useSessionEventStream.ts", import.meta.url));
// Extension dialogs/custom panels and web cards live in useExtensionUi: their pins follow it there.
const extensionUiSource = await jitiSource(new URL("./useExtensionUi.ts", import.meta.url));
// The model system lives in useSessionModels: its pins follow it there.
const modelsSource = await jitiSource(new URL("./useSessionModels.ts", import.meta.url));
const chatWindowSource = await jitiSource(new URL("../components/ChatWindow.tsx", import.meta.url));
const phaseLabelSource = await jitiSource(new URL("../lib/chat-phase-label.ts", import.meta.url));
const chatInputSource = await jitiSource(new URL("../components/ChatInput.tsx", import.meta.url));
const messageViewSource = await jitiSource(new URL("../components/MessageView.tsx", import.meta.url));
const appShellSource = await jitiSource(new URL("../components/AppShell.tsx", import.meta.url));
const toolbarFeedSource = await jitiSource(new URL("../lib/chat-toolbar-feed.ts", import.meta.url));
const chatLazyLoadSource = await jitiSource(new URL("../lib/chat-lazy-load.ts", import.meta.url));
const requestBuilderSource = await jitiSource(new URL("../lib/new-session-request.ts", import.meta.url));

test("keeps the session event stream open through the idle grace window", () => {
  const finishSource = source.slice(
    source.indexOf("const finishPromptWithoutStream"),
    source.indexOf("const waitForPromptSettlement"),
  );
  const graceSource = streamSource.slice(
    streamSource.indexOf("const scheduleEventStreamClose"),
    streamSource.indexOf("const withSessionStartStream"),
  );
  const graceCheckSource = source.slice(
    source.indexOf("checkGraceEnd: async"),
    source.indexOf("onLeaseActivity:"),
  );
  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );
  const agentStartSource = source.slice(
    source.indexOf('case "agent_start"'),
    source.indexOf('case "agent_end"'),
  );
  const agentSettledSource = source.slice(
    source.indexOf('case "agent_settled"'),
    source.indexOf('case "prompt_done"'),
  );
  const promptDoneSource = source.slice(
    source.indexOf('case "prompt_done"'),
    source.indexOf('case "prompt_error"'),
  );
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );

  assert.match(streamSource, /const EVENT_STREAM_IDLE_GRACE_MS = 30_000/);
  assert.match(graceSource, /checkAfter\(EVENT_STREAM_IDLE_GRACE_MS\)/);
  // The idle probe may go through apiUrl() (basePath support) or be a bare fetch.
  // 合并适配：status 读取统一走 agentStatusUrl()（?systemPrompt=0，上游 #1302 + basePath 包装）。
  // 2026-12-18: the grace decision callback stays in useAgentSession (checkGraceEnd); the scheduling is in the hook.
  assert.match(graceCheckSource, /fetch\(agentStatusUrl\(sid\)\)/);
  assert.match(graceSource, /closeEvents\(/);
  assert.match(finishSource, /scheduleEventStreamClose\(sid\)/);
  assert.doesNotMatch(finishSource, /closeEvents\(/);
  assert.doesNotMatch(agentEndSource, /closeEvents\(/);
  assert.match(agentStartSource, /cancelEventStreamGrace\(\)/);
  assert.match(agentSettledSource, /scheduleEventStreamClose\(sid\)/);
  // A stopped run ends quietly: the event says so (pi 1.1's agent_settled.aborted, carried on prompt_done).
  // A stopped run ends quietly: the event says so (pi 1.1's agent_settled.aborted).
  // 合并适配：fork 在此处附加 subagentsActive 标记。
  assert.match(agentSettledSource, /onAgentEnd\?\.\(agentEndInfo\(event\)\)/);
  assert.match(promptDoneSource, /notifyPromptStage\(runId, agentEndInfo\(event\)\)/);
  assert.match(promptDoneSource, /scheduleEventStreamClose\(sid\)/);
  assert.match(sendSource, /if \(!definitivelyRejected && sentSessionId\) \{[\s\S]*?waitForPromptSettlement/);
  assert.match(sendSource, /if \(!definitivelyRejected && sentSessionId\) \{[\s\S]*?closeEvents\(/);
});

test("a rejected submission preserves a different run reported by the server", () => {
  const reconcileSource = source.slice(
    source.indexOf("  const reconcileAgentState = useCallback"),
    source.indexOf("  // Recovery net for missed SSE events"),
  );

  assert.match(reconcileSource, /sessionIdRef\.current !== sid/);
  assert.match(reconcileSource, /if \(busy\) \{[\s\S]*?sdkAgentActiveRef\.current = Boolean\(state\.isStreaming\)/);
  assert.match(reconcileSource, /rpcPromptPendingRef\.current = Boolean\(state\.isPromptRunning\)/);
  assert.match(reconcileSource, /if \(!agentRunningRef\.current\) return;[\s\S]*?finishPromptWithoutStream/);
});

test("opening Tools lazily starts a dormant session without sending a prompt (system is a plain panel toggle since d3d11cc7)", () => {
  const loadSystemInfoSource = source.slice(
    source.indexOf("  const loadSystemInfo = useCallback"),
    source.indexOf("  const loadSlashCommands = useCallback"),
  );
  const loaderEffectSource = source.slice(
    source.indexOf("  useEffect(() => {\n    onSystemInfoLoaderChange"),
    source.indexOf("  useEffect(() => {\n    if (!onBranchDataChange) return;"),
  );

  assert.match(loadSystemInfoSource, /sessionIdRef\.current \?\? await ensureNewSession\(\)/);
  assert.doesNotMatch(loadSystemInfoSource, /promoteNewSession\(\)/);
  assert.match(loadSystemInfoSource, /sendAgentCommand<AgentStateResponse>\(sid, \{ type: "get_state" \}\)/);
  assert.match(loadSystemInfoSource, /loadTools\(sid\)/);
  assert.doesNotMatch(loadSystemInfoSource, /type: "prompt"/);
  assert.match(loadSystemInfoSource, /setSystemPrompt\(state\.systemPrompt \?\? ""\)/);
  assert.match(loaderEffectSource, /onSystemInfoLoaderChange\?\.\(loadSystemInfo\)/);
  assert.match(loaderEffectSource, /onSystemInfoLoaderChange\?\.\(null\)/);
  // 2026-11-15 (d3d11cc7): mobile tier gone — the system button is a plain toggle,
  // tools keeps the loader path (same topbar act()(menu) form for both).
  assert.match(appShellSource, /onClick=\{act\(\(\) => toggleTopPanel\("system"\)\)\(menu\)\}/);
  assert.match(appShellSource, /onClick=\{act\(\(\) => handleSystemInfoToggle\("tools"\)\)\(menu\)\}/);
  // 合并适配（上游 v0.21.0）：加载与防并发改走 toolbar feed——面板打开才调 feed 动作
  // （hook 的 loadSystemInfo 经 ChatWindow shim 注册为 feed action），旧的 loader-ref/load-id
  // 状态随之退役；load-id 守卫（新 loader 抵达即作废在途加载）迁入 lib/chat-toolbar-feed.ts。
  assert.doesNotMatch(appShellSource, /systemInfoLoaderRef|systemInfoLoadIdRef/);
  assert.match(
    appShellSource,
    /const opening = activeTopPanel !== panel;[\s\S]*?toggleTopPanel\(panel\);[\s\S]*?if \(!opening\) return;[\s\S]*?toolbarFeedRef\.current\?\.loadSystemInfo\(\)/,
  );
  assert.match(toolbarFeedSource, /const loadId = \+\+systemInfoLoadId;/);
  assert.match(toolbarFeedSource, /systemInfoLoadId === loadId/);
  assert.match(
    toolbarFeedSource,
    /setActions\(next\) \{[\s\S]*?systemInfoLoadId \+= 1;[\s\S]*?update\(\{ systemInfoLoading: false \}\)/,
  );
  assert.doesNotMatch(appShellSource, /systemPrompt !== null \|\| systemInfoLoading/);
});

test("new-session promotion clears the provisional draft via intent before publishing the real session", () => {
  const promoteSource = source.slice(
    source.indexOf("  const promoteNewSession = useCallback"),
    source.indexOf("  const ensureNewSession = useCallback"),
  );

  // v2 contract: promote only sends the intent; the provisional draft is voided by the
  // keeper state machine. No more rekey migration (migrating would drag already-sent
  // messages into the sid slot)
  assert.match(promoteSource, /applyDraftIntent\(\{ type: "sessionCreated", provisionalKey: provisionalDraftKey, sessionId: sid \}\)/);
  assert.doesNotMatch(promoteSource, /rekeyDraft/);
  assert.ok(
    promoteSource.indexOf('applyDraftIntent({ type: "sessionCreated"')
      < promoteSource.indexOf("onSessionCreated?.({"),
  );
  assert.match(promoteSource, /}, provisionalDraftKey\)/);
  // After the merge, ChatWindow extracts this expression into const draftKey and passes it down
  assert.match(chatWindowSource, /const draftKey = session\?\.id \?\? newSessionDraftKey \?\? undefined;/);
  assert.match(chatWindowSource, /draftKey=\{draftKey\}/);
});

test("a refused new session reports the server's reason, not a bare status (#1061)", () => {
  const ensureSource = source.slice(
    source.indexOf("  const ensureNewSession = useCallback"),
    source.indexOf("  const loadSystemInfo = useCallback"),
  );

  assert.match(
    ensureSource,
    /if \(!res\.ok\) \{[\s\S]*?await res\.json\(\)\.catch\(\(\) => null\)[\s\S]*?typeof body\?\.error === "string" \? body\.error : `HTTP \$\{res\.status\}`/,
  );
  assert.doesNotMatch(ensureSource, /if \(!res\.ok\) throw new Error\(`HTTP \$\{res\.status\}`\)/);
});

test("fresh sessions use the preference while persisted and live sessions restore their selection", () => {
  const preferenceSource = source.slice(
    source.indexOf("  const setToolPresetState"),
    source.indexOf("  const scrollToBottom"),
  );
  const loadToolsSource = source.slice(
    source.indexOf("  const loadTools = useCallback"),
    source.indexOf("  const promoteNewSession"),
  );
  const changeSource = source.slice(
    source.indexOf("  const handleToolPresetChange = useCallback"),
    source.indexOf("  const scrollUserMsgToTop"),
  );

  assert.match(
    preferenceSource,
    /const presetProjectKey = opts\.projectKey \?\? \(session \? workspaceKeyOf\(session\) : newSessionCwd\);[\s\S]*?useLayoutEffect\(\(\) => \{\s*presetProjectKeyRef\.current = presetProjectKey;\s*if \(!existingSessionId && \(!isNew \|\| sessionIdRef\.current\)\) return;[\s\S]*?setToolPresetState\(getPreferredToolPreset\(presetProjectKey\)\)/,
  );
  // A draft-pad handoff carries the tool preset once; later fresh composers use the preference.
  assert.match(preferenceSource, /const carried = initialToolPresetRef\.current;/);
  // Opening/restoring a session no longer auto-fetches get_tools (2026-09-15 laziness:
  // viewing alone must not spin up the runtime); the tool list is fetched via
  // loadSystemInfo when the user opens the system/tools panel.
  assert.doesNotMatch(source, /if \(agentState\?\.running\) \{\s*loadTools\(session\.id\)/);
  assert.match(source, /const loadSystemInfo = useCallback\(async \(\) => \{[\s\S]*?loadTools\(sid\)/);
  assert.match(source, /d\.toolNames !== undefined \? getPresetFromToolNames\(d\.toolNames\) : CONFIGURED_TOOL_PRESET/);
  assert.match(changeSource, /setPreferredToolPreset\(presetProjectKeyRef\.current, preset\)/);
  assert.match(changeSource, /type: "set_tools",\s*\.\.\.\(toolNames !== undefined \? \{ toolNames \} : \{\}\),/);
  assert.match(changeSource, /activeSessionId !== sid \|\| result\?\.recreated/);
  assert.match(changeSource, /result\?\.recreated[\s\S]*?maintainEventsConnected\(activeSessionId\)/);
  assert.match(changeSource, /sessionIdRef\.current = activeSessionId/);
  assert.doesNotMatch(loadToolsSource, /setPreferredToolPreset/);
});

test("a fresh composer starts from carried model picks and reports its own", () => {
  assert.match(source, /const initialChoices = isNew \? opts\.initialNewSessionChoices \?\? null : null;/);
  assert.match(modelsSource, /useState<SelectedModel \| null>\(\(\) => initialChoices\?\.model \?\? null\)/);
  assert.match(modelsSource, /useState<ConcreteThinkingLevel \| null>\(\(\) => initialChoices\?\.thinkingLevel \?\? null\)/);
  // What ensureNewSession sends is the same carried pick, not just what the selector shows.
  assert.match(modelsSource, /const newSessionModelOverrideRef = useRef<SelectedModel \| null>\(initialChoices\?\.model \?\? null\);/);
  assert.match(modelsSource, /const thinkingLevelOverrideRef = useRef<ConcreteThinkingLevel \| null>\(initialChoices\?\.thinkingLevel \?\? null\);/);
  assert.match(modelsSource, /useEffect\(\(\) => \{\s*if \(isNew\) onNewSessionChoicesChange\?\.\(\{ model: newSessionModel, thinkingLevel: newSessionThinkingLevel \}\);\s*\}, \[isNew, newSessionModel, newSessionThinkingLevel, onNewSessionChoicesChange\]\);/);
  assert.match(chatWindowSource, /newSessionDraftKey, initialNewSessionChoices, onNewSessionChoicesChange, initialToolPreset: initialNewSessionToolPreset, onAgentEnd: wrappedOnAgentEnd,/);
  // The tool preset is carried once too, then falls back to the pick stored for the project
  // (upstream #2204): the fresh composer's key is the staged workspace until the session exists.
  assert.match(source, /const carried = initialToolPresetRef\.current;/);
  assert.match(source, /setToolPresetState\(getPreferredToolPreset\(presetProjectKey\)\)/);
  assert.match(source, /const presetProjectKey = opts\.projectKey \?\? \(session \? workspaceKeyOf\(session\) : newSessionCwd\);/);
  assert.match(source, /if \(presetProjectKey\) setPreferredToolPreset\(presetProjectKey, carried\);/);
  assert.match(chatWindowSource, /projectKey/);
});

test("sessions the user never overrode follow pi's configured defaultTools (#700)", () => {
  const ensureSource = source.slice(
    source.indexOf("  const ensureNewSession = useCallback"),
    source.indexOf("  const loadSystemInfo = useCallback"),
  );
  const loadToolsSource = source.slice(
    source.indexOf("  const loadTools = useCallback"),
    source.indexOf("  const promoteNewSession"),
  );

  // A new session must omit toolNames entirely rather than pin pi-web's own preset.
  // The field assembly lives in the shared request builder (the background send uses it too).
  assert.match(ensureSource, /const request = buildNewSessionRequest\(\{/);
  assert.match(ensureSource, /body: JSON\.stringify\(\{ type: "ensure_session", \.\.\.request \}\)/);
  assert.match(requestBuilderSource, /\.\.\.\(toolNames !== undefined \? \{ toolNames \} : \{\}\)/);
  assert.doesNotMatch(ensureSource, /^ +toolNames,$/m);
  assert.match(ensureSource, /sessionToolsPinnedRef\.current = toolNames !== undefined/);

  // An unpinned session keeps saying "configured" instead of borrowing whichever
  // preset its resolved tools happen to match.
  assert.match(
    loadToolsSource,
    /setToolPresetState\(sessionToolsPinnedRef\.current \? getPresetFromTools\(tools\) : CONFIGURED_TOOL_PRESET\)/,
  );
});

test("only the session-mount load probes disk for external appends", () => {
  const loadSessionSource = source.slice(
    source.indexOf("  const loadSession = useCallback"),
    source.indexOf("  const loadContext = useCallback"),
  );
  const mountSource = source.slice(
    source.indexOf("// Load session on mount"),
    source.indexOf("sessionHookMountedRef.current = false"),
  );
  assert.match(loadSessionSource, /options\?: \{ force\?: boolean; fresh\?: boolean \}/);
  // The read URL goes through sessionViewReadUrl(force, tail, known); the ?fresh=1 branch spells force out in its params.
  assert.match(loadSessionSource, /sessionViewReadUrl\(sid, options\?\.force, tail, known\?\.revision\)/);
  assert.match(loadSessionSource, /options\.force \? \{ force: "1" \}/);
  assert.match(loadSessionSource, /d\.wrapperRebuilt[\s\S]*?closeEvents\("rebuilt"\)[\s\S]*?maintainEventsConnected\(sid\)/);
  // 合并适配（上游 v0.21.0 useLayoutEffect 预绘制恢复）：缓存命中与否由 restoredFromCacheRef
  // 记载（layout effect 种子），mount 据此决定是否强探磁盘。
  assert.match(mountSource, /loadSession\((?:session\.id|sid), !restoredFromCacheRef\.current, true, \{ force: true \}\)/);
  assert.match(source, /await loadSession\(sid\)/);
  // fork: the count is narrowed to the loadSession call shape —
  // scrollToBottom("instant", { force: true }) is a lookalike literal in the fork
  // scroll code and outside this "probe disk only on mount" guard's scope.
  // 2026-11-12 merge: upstream's idle-message read forces a disk probe after a
  // run ends (to see entries written beyond the window), so the legitimate
  // sites are now two: the session mount and that run-end read.
  // Session-load recovery adds the third: the retry entry re-runs a failed read
  // with force so it observes post-restart reality instead of joining an old flight.
  assert.equal([...source.matchAll(/loadSession\([^)]*\{ force: true \}\)/g)].length, 3);
});

test("forking stays available during a run while in-session branch switches wait for it", () => {
  const forkSource = source.slice(
    source.indexOf("  const handleFork = useCallback"),
    source.indexOf("  const handleNavigate = useCallback"),
  );
  const leafChangeSource = source.slice(
    source.indexOf("  const handleLeafChange = useCallback"),
    source.indexOf("  const handleModelChange = useCallback"),
  );

  // Fork copies into a new file, so nothing about a running turn blocks it:
  // the bashRunning gate retired (2026-11-17 — the button stays visible while
  // a bash command runs, forkBashRunning drives its busy display); the
  // in-session edit still waits because pi refuses navigate_tree mid-run.
  // Local capability gate (sessionCap("fork")); 2026-11-12 merge: handler is
  // forkFromMessage (upstream #1539 prefills the composer with the forked
  // message).
  assert.match(chatWindowSource, /onFork=\{isNew \|\| !sessionCap\("fork"\) \? undefined : forkFromMessage\}/);
  assert.match(chatWindowSource, /forkBashRunning=\{bashRunning\}/);
  assert.match(chatWindowSource, /onEditContent=\{sessionBusy \? undefined : handleEditContent\}/);
  assert.match(forkSource, /addNotice\(\{ type: "error", message:/);

  assert.match(leafChangeSource, /if \(bashRunningRef\.current \|\| agentRunningRef\.current \|\| isCompacting\) return;/);
  assert.match(source, /const branchSwitchLocked = agentRunning \|\| bashRunning \|\| isCompacting;/);
  assert.match(source, /onBranchDataChange\(data\?\.tree \?\? \[\], activeLeafId, handleLeafChange, branchSwitchLocked(?:, data\?\.labels)?\)/);
  // 合并适配（上游 v0.21.0）：锁值改走 toolbar feed——hook 仍经 onBranchDataChange 上报
  // （上方断言），ChatWindow shim 写入 feed，AppShell 订阅后只传给 BranchNavigator。
  assert.match(appShellSource, /branchTree, branchActiveLeafId, (?:branchLabels, )?branchSwitchLocked,/);
  // 2026-11-15 (d3d11cc7): the mobile overlay's BranchNavigator (the second
  // locked={branchSwitchLocked} site) retired with the horizontal tier — one pin left.
  assert.equal((appShellSource.match(/locked=\{branchSwitchLocked\}/g) ?? []).length, 1);
});

test("first user messages expose both branch actions and edit before their own entry", () => {
  const navigateSource = source.slice(
    source.indexOf("  const handleNavigate = useCallback"),
    source.indexOf("  const handleLeafChange = useCallback"),
  );

  // fork decision (a4aaff0): forking while running / on the first message are both
  // legal — onFork carries no sessionBusy gating (the upstream sessionBusy || isNew
  // variant is forbidden by the ChatWindow edit-from-here red test).
  // 2026-09-18: added the fork capability gate (local sessions without caps unchanged;
  // external backends without fork support hide the button).
  // 2026-11-17: the upstream bashRunning gate retired — the button stays visible
  // while a bash command runs (forkBashRunning drives the busy display).
  // Same call site; handler is forkFromMessage (upstream #1539 composer prefill).
  assert.match(chatWindowSource, /onFork=\{isNew \|\| !sessionCap\("fork"\) \? undefined : forkFromMessage\}/);
  assert.match(chatWindowSource, /forkBashRunning=\{bashRunning\}/);
  assert.doesNotMatch(chatWindowSource, /idx === 0 && msg\.role === "user" \? undefined : handleFork/);
  // Edit-from-here for fork relies on prevAssistantEntryId to locate the branch point (upstream has no such mechanism, so the old doesNotMatch no longer applies).
  assert.match(navigateSource, /type: "navigate_tree",\s*targetId: entryId/);
  assert.match(navigateSource, /await loadSession\(sid\)/);
});

test("edit-from-here rewinds onto the edited entry, not an adjacency-derived branch point", () => {
  const editSendSource = source.slice(
    source.indexOf("  const handleEditFromStartSend = useCallback"),
    source.indexOf("  const handleLeafChange = useCallback"),
  );

  // The pi tree path targets the edited user message itself: pi resolves a user target
  // to its parent, exactly what editing means. A separately computed previous-assistant
  // id (messages[idx-1] ↔ entryIds[idx-1]) can point at an abandoned branch when the two
  // arrays drift, which is how a second edit pulled the old tail back into context.
  assert.match(editSendSource, /type: "navigate_tree",\s*targetId: editEntryId/);
  assert.doesNotMatch(editSendSource, /type: "navigate_tree",\s*targetId \}/);
  // The mark-time leaf guess is not trusted after the rewind; the server reports the leaf.
  assert.match(editSendSource, /setActiveLeafId\(null\);\s*await loadContext\(sid, null\);/);
});

test("history edits move the branch only when sent, so cancel or reload keeps it", () => {
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );

  // 合并适配：上游本版移除了 MessageView 的 onNavigate（历史编辑全部走 onEditContent）。
  // 本地 fork 的 edit-from-here 三件套（onEditFromHere/editingFromStart/onCancelEditFromStart）
  // 仍需要 onNavigate（点击只标记、发送才回退），由 MessageView.edit-from-here 守护测试看护。
  // 这里保留上游意图：历史编辑接线必须走 onEditContent，而非 onNavigate。
  assert.match(chatWindowSource, /onEditContent=\{sessionBusy \? undefined : handleEditContent\}/);
  assert.match(source, /opts\.chatInputRef\?\.current\?\.replaceMessage\(message\);\s*setEdit\(entryId\)/);
  assert.match(messageViewSource, /onClick=\{onCancelEdit\}/);
  assert.match(source, /const cancelEdit = useCallback\(\(\) => setEdit\(null\)/);
  assert.match(sendSource, /setEdit\(null\);\s*if \(!\(await handleNavigateRef\.current\?\.\(branchFrom\)\)\) \{\s*setEdit\(branchFrom\);\s*restoreSubmission\(/);
});

test("an empty persisted session displays the model it will use on first send", () => {
  assert.match(
    modelsSource,
    /currentModel \?\? \(context\?\.messageCount === 0 \? newSessionDefaultModel : null\)/,
  );
  assert.match(modelsSource, /setNewSessionDefaultModel\(displayDefaultModel/);
});

test("the selector prefers the live wrapper model over persisted response metadata", () => {
  assert.match(modelsSource, /model\?: \{ provider: string; id: string \}/);
  assert.match(modelsSource, /const currentModel = currentModelOverride \?\? liveModel \?\? context\?\.model \?\? pendingModel \?\? null/);
  assert.match(source, /syncLiveModel\(liveState\)/);
  assert.match(source, /syncLiveModel\(state\);[\s\S]*?const busy = data\.running/);
});

test("existing-session prompts rely on the persisted tool selection", () => {
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );
  const existingSessionPrompt = sendSource.slice(sendSource.indexOf("} else if (session)"));

  assert.match(existingSessionPrompt, /type: "prompt",\s*message,/);
  assert.doesNotMatch(existingSessionPrompt, /toolNames:/);
  assert.doesNotMatch(sendSource, /restoreSubmission, toolPreset\]\);/);
});

test("submission recovery goes through the rejected intent (keeper writes the box)", () => {
  // v2 contract: core no longer writes the box/slot itself; the rejected intent goes to the keeper
  const restoreSource = source.slice(
    source.indexOf("  const restoreSubmission = useCallback"),
    source.indexOf("  const sessionStats = useMemo"),
  );
  assert.match(restoreSource, /const intentKey = targetDraftKey \?\? composerDraftKey;/);
  assert.match(restoreSource, /if \(!intentKey\) return;/);
  assert.match(restoreSource, /applyDraftIntent\(\{ type: "rejected", key: intentKey, text, images: draftImages \}\)/);
  assert.match(chatInputSource, /const clearInput = useCallback\(\(\) => \{[\s\S]*?The only path that clears the draft/);
  assert.doesNotMatch(chatInputSource, /getDraftApi\(\)\?\.clearDraft/);
});

test("stale fresh-session completion cannot replace the active composer", () => {
  const cwdChangeSource = appShellSource.slice(
    appShellSource.indexOf("  const handleCwdChange = useCallback"),
    appShellSource.indexOf("  const handleSelectSession = useCallback"),
  );
  const newSessionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleNewSession = useCallback"),
    appShellSource.indexOf("  // Global keyboard shortcuts"),
  );
  const createdSource = appShellSource.slice(
    appShellSource.indexOf("  const handleSessionCreated = useCallback"),
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
  );

  // 合并适配：draft key 统一走 newSessionDraftKeyFor（上游 #2258）。
  assert.match(newSessionSource, /const draftKey = newSessionDraftKeyFor\(sessionId, cwd\)/);
  assert.match(newSessionSource, /activeNewSessionDraftKeyRef\.current = draftKey/);
  assert.match(createdSource, /activeNewSessionDraftKeyRef\.current !== sourceDraftKey/);
  assert.match(cwdChangeSource, /const currentFreshCwd = newSessionCwd \?\? activeCwd/);
  assert.match(
    cwdChangeSource,
    /currentProject === newProject\s*&& \(selectedSession !== null \|\| currentFreshCwd === cwd\)/,
  );
  // 合并适配：本地 isUserProjectSwitch 守卫 + 上游 #1107 changeFileWorkspace 驻留动作（双方在 v0.11 殊途同归）
  assert.match(cwdChangeSource, /if \(isUserProjectSwitch\) \{[\s\S]*?changeFileWorkspace\(currentProject, newProject\)/);
  assert.match(
    appShellSource,
    /useLayoutEffect\(\(\) => \{\s*activeNewSessionDraftKeyRef\.current = newSessionDraftKey;/,
  );
  assert.ok(
    createdSource.indexOf("activeNewSessionDraftKeyRef.current !== sourceDraftKey")
      < createdSource.indexOf("setSelectedSession(session)"),
  );
});

test("abandoned fresh-session drafts survive unmount (keeper owns the lifecycle); late rejection still guarded", () => {
  // v2 contract: unmount does not clear "abandoned" new-session drafts — switching away
  // and back in the SPA restores them via the keeper scan; the sole lifecycle owner is
  // the keeper state machine
  const mountSource = source.slice(
    source.indexOf("  // Load session on mount"),
    source.indexOf("  useEffect(() => {\n    onSystemPromptChange"),
  );
  const restoreSource = source.slice(
    source.indexOf("  const restoreSubmission = useCallback"),
    source.indexOf("  const sessionStats = useMemo"),
  );

  assert.doesNotMatch(mountSource, /abandonedDraftKey/);
  assert.doesNotMatch(mountSource, /clearDraft/);
  assert.match(restoreSource, /!sessionHookMountedRef\.current[\s\S]*?!newSessionPromotedRef\.current/);
  assert.match(restoreSource, /type: "rejected"/);
});

test("streaming submissions cannot be stranded in an idle direct queue", () => {
  const queueSource = source.slice(
    source.indexOf("  // Let AgentSession.prompt decide atomically"),
    source.indexOf("  const handleAbortCompaction"),
  );

  assert.match(queueSource, /type: "prompt"/);
  assert.match(queueSource, /streamingBehavior: behavior/);
  // 合并适配：拒绝/歧义分流——拒绝给 error 文案，歧义给 unconfirmed warning（文本均已即时 restore）。
  assert.match(queueSource, /if \(isPromptRejectedError\(e\)\) \{/);
  assert.doesNotMatch(queueSource, /type: "steer"/);
  assert.doesNotMatch(queueSource, /type: "follow_up"/);
});

test("a steer/follow-up opens the event stream so its queue row is visible", () => {
  // Regression (2026-11-23): the plain prompt path required SSE before sending
  // (b985a922e), but the steer/follow-up path never did. A page whose stream was
  // released while idle / starved / reconnecting queued the message invisibly:
  // the backend's queue_update had no channel, and the row only appeared after a
  // reload. Opening the stream is fire-and-forget so an interrupt is not stalled
  // on the readiness handshake.
  const queueSource = source.slice(
    source.indexOf("  // Let AgentSession.prompt decide atomically"),
    source.indexOf("  const handleAbortCompaction"),
  );
  assert.match(queueSource, /void ensureEventsConnected\(sid\)\.catch\(/);
  assert.match(queueSource, /\[addNotice, composerDraftKey, editEntryId, ensureEventsConnected, restoreSubmission, sessionCapabilities, t\]/);
});

test("built-in clone switches to the independent child session", () => {
  const builtinSource = source.slice(
    source.indexOf("  const handleBuiltinSlashCommand"),
    source.indexOf("  // Let AgentSession.prompt decide atomically"),
  );

  assert.match(builtinSource, /case "clone"/);
  // 2026-11-12 merge: upstream's idle-message-aware leaf pick — when the clone's
  // leaf is the appended-leaf view, clone that leaf so the copy matches what the
  // view shows; otherwise the branch point stays activeLeafId (fork's old shape).
  assert.match(builtinSource, /type: "clone",\s+leafId: appended\?\.base === activeLeafId/);
  assert.match(builtinSource, /agentRunningRef\.current \|\| bashRunningRef\.current/);
  assert.match(builtinSource, /onSessionForked\?\.\(result\.newSessionId\)/);
});

test("post-accept prompt errors do not duplicate the user submission", () => {
  const promptErrorSource = source.slice(
    source.indexOf('case "prompt_error"'),
    source.indexOf('case "extension_error"'),
  );

  assert.match(promptErrorSource, /addNotice/);
  assert.doesNotMatch(promptErrorSource, /restoreSubmission/);
});

test("delegates event stream readiness and hides an empty agent phase", () => {
  const ensureSource = streamSource.slice(
    streamSource.indexOf("const ensureEventsConnected"),
    streamSource.indexOf("const maintainEventsConnected"),
  );

  // SSE reuse now lives in AgentEventConnection (lib/agent-event-connection.ts,
  // covered by its own tests); the hook delegates via ensureEventsConnected.
  assert.match(streamSource, /new AgentEventConnection\(\{/);
  assert.match(streamSource, /shouldMaintain: shouldMaintainEventStream/);
  assert.match(streamSource, /sessionIdRef\.current === sid/);
  assert.match(ensureSource, /eventConnectionRef\.current!\.ensureConnected\(sid\)/);
  assert.match(streamSource, /eventConnectionRef\.current!\.maintain\(sid\)/);
  // 合并适配：上游把 isCompacting 并进同一占位（agentPhase || isCompacting）；
  // fork 另加 settling（agent_end 后未 settle 的“收尾中”非旋转芯片）。
  assert.match(chatWindowSource, /agentRunning && !hasStreamingContent && \(agentPhase \|\| isCompacting \|\| settling\)/);
  assert.match(chatWindowSource, /return null;/);
});

test("uses one absolute agent-readiness deadline instead of a five-second transport deadline", () => {
  assert.match(streamSource, /EVENT_STREAM_READY_TIMEOUT_MS = 60_000/);
  assert.doesNotMatch(streamSource, /EVENT_STREAM_OPEN_TIMEOUT_MS/);
});

test("uses server pagination state instead of guessing from rendered rows", () => {
  const loadContextSource = source.slice(
    source.indexOf("const loadContext = useCallback"),
    source.indexOf("const loadTools = useCallback"),
  );
  assert.match(source, /const \[hasEarlierMessages, setHasEarlierMessages\] = useState\(false\)/);
  // 合并适配：读到的视图经 view.context / page 落地（上游 #2258 阅读历史保留）。
  assert.match(source, /setHasEarlierMessages\(view\.context\.hasMore\)/);
  assert.match(source, /setHistoryCursor\(view\.context\.oldestEntryId\)/);
  assert.match(loadContextSource, /setData\(\(prev\) => \{[\s\S]*messages: \[\.\.\.page\.messages, \.\.\.prev\.context\.messages\]/);
  // 合并适配（上游 v0.21.0）：哨兵分页收敛进 lib/chat-lazy-load.ts 的 onHistorySentinel——
  // ChatWindow 只把服务器分页态（hasEarlierMessages/historyCursor）交给它，不再自算 oldestId。
  assert.match(chatWindowSource, /onHistorySentinel\(entries, \{[\s\S]*?hasEarlierMessages(?::[^,]*)?,\s*historyCursor,/);
  assert.doesNotMatch(chatWindowSource, /const oldestId = entryIds\[0\]/);
  // Nothing older on the server: the sentinel only widens the window over loaded rows.
  // 合并适配：该语义随 onHistorySentinel 迁入 lib/chat-lazy-load.ts，游标同样取服务器分页态。
  assert.match(chatLazyLoadSource, /if \(!state\.hasEarlierMessages\) \{[\s\S]*?setVisibleCount\(\(current\) => getNextVisibleCount\(current\)\);\s*return;\s*\}/);
  assert.match(chatLazyLoadSource, /const oldestId = state\.historyCursor;/);
  assert.match(chatWindowSource, /const hasMore = startIndex > 0 \|\| (?:\(!sideHistory\.collapsed && )?hasEarlierMessages/);
  assert.doesNotMatch(chatWindowSource, /rendered\.length >= visibleCount/);
});

test("keeps the selected session warm while idle and renews its lease", () => {
  assert.match(source, /sessionRunning\?: boolean/);
  assert.match(
    streamSource,
    /const sid = selectedSessionId;[\s\S]*?if \(!sid\) return;[\s\S]*?maintainEventsConnected\(sid\)/,
  );
  assert.match(streamSource, /sessionPropIdRef\.current === sid/);
  assert.match(streamSource, /SESSION_LEASE_RENEW_INTERVAL_MS = 30_000/);
  // 合并适配：lease URL 提为 sessionLeaseUrl()（holder 语义，上游 #1283）。
  assert.match(streamSource, /fetch\(sessionLeaseUrl\(sid\)/);
  // 合并适配：续约循环复用上游单飞 requestLease，且带完整上游语义——
  // 隐藏期 renew 时有活动即重开流（sessionLeaseShowsActivity → reattach）、
  // visible 回来立即 reattach + renew（上游 #1283 的重连一半）。
  assert.match(streamSource, /const renew = async \(\) => \{[\s\S]*?requestLease\(sid\)[\s\S]*?sessionLeaseShowsActivity\(reply\)[\s\S]*?reattachEventStream\(sid, "activity"\)/);
  assert.match(streamSource, /setInterval\(\(\) => void renew\(\), SESSION_LEASE_RENEW_INTERVAL_MS\)/);
  assert.match(streamSource, /if \(document\.visibilityState !== "visible"\) return;\s*reattachEventStream\(sid, "visible"\);/);
  assert.doesNotMatch(streamSource, /renewed === 0/);
  assert.match(streamSource, /cancelEventStreamGrace\(\);\s*if \(sessionPropIdRef\.current === sid\) return;/);
  assert.match(streamSource, /maintainEventsConnected\(sid\)/);
  assert.doesNotMatch(streamSource, /void connectEvents\(/);
  assert.match(chatWindowSource, /sessionRunning\?: boolean/);
  assert.match(chatWindowSource, /session, sessionRunning, newSessionCwd/);
  assert.match(appShellSource, /runningSessionIds\.has\(selectedSession\.id\)/);
  assert.match(appShellSource, /onRunningSessionIdsChange=\{handleRunningSessionIdsChange\}/);
});

test("opens the selected session's event stream even when Strict Mode re-runs effects", () => {
  // Strict Mode re-runs effects in declaration order after a simulated
  // unmount. The mount-only effect's cleanup flips sessionHookMountedRef to
  // false and only restores it when it re-runs, which happens after the
  // warm-session effect. That effect must therefore re-assert the ref itself
  // or shouldMaintain() refuses to open the stream on mount and on every
  // switch back to a running session.
  // Keep the selected session warm even while its agent is idle.
  const warmSource = streamSource.slice(
    streamSource.indexOf("  // Keep the selected session's stream open even while its agent is idle."),
    streamSource.indexOf("  // A session left mid-run"),
  );
  assert.match(warmSource, /sessionHookMountedRef\.current = true;\s*(releasedRef\.current = false;\s*)?maintainEventsConnected\(sid\);/);
  assert.ok(
    warmSource.indexOf("sessionHookMountedRef.current = true;")
      < warmSource.indexOf("maintainEventsConnected(sid);"),
  );
  const mountSource = source.slice(
    source.indexOf("  useEffect(() => {\n    sessionHookMountedRef.current = true;"),
    source.indexOf("  useEffect(() => {\n    onSystemPromptChange?.(systemPrompt);"),
  );
  assert.match(mountSource, /return \(\) => \{\s*(?:mounted = false;\s*)?sessionHookMountedRef\.current = false;/);
  assert.match(mountSource, /closeEvents\(\);\s*\};\s*\/\/ eslint-disable-next-line react-hooks\/exhaustive-deps\s*\}, \[\]\);/);
});

test("keeps one reducer-owned assistant partial and consumes Pi JSON deltas", () => {
  const connectedSource = source.slice(
    source.indexOf('case "connected"'),
    source.indexOf('case "agent_start"'),
  );
  const streamSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const messageEndSource = source.slice(
    source.indexOf('case "message_end"'),
    source.indexOf('case "tool_execution_start"'),
  );

  assert.match(source, /streamReducer,[\s\S]*type ClientAssistantMessageEvent/);
  assert.doesNotMatch(source, /streamingMessageRef/);
  assert.match(connectedSource, /dispatchStream\(\{ type: "end" \}\)/);
  assert.match(connectedSource, /event\.isStreaming === true/);
  assert.match(connectedSource, /agentRunningRef\.current = true/);
  assert.match(streamSource, /msg\?\.role === "assistant"[\s\S]*dispatchStream\(\{ type: "snapshot", message: msg \}\)/);
  assert.match(streamSource, /event\.assistantMessageEvent as ClientAssistantMessageEvent/);
  assert.match(streamSource, /enqueueDelta\(delta\)/);
  assert.match(source, /dispatch\(\{ type: "delta-batch", events: batch \}\)/);
  // setAgentPhase moved into flushPendingDeltas (once per frame): content events (not pure toolcall metadata) clear the waiting-for-model state
  assert.match(source, /all\.some\(\(d\) => d\.type !== "toolcall_start" && d\.type !== "toolcall_delta"\)[\s\S]*?setAgentPhase\(null\)/);
  assert.doesNotMatch(streamSource, /case "message_delta"/);
  // 合并适配（上游 v0.21.0 严格事件类型）：AgentWireEvent 联合下 message 就是 AgentMessage，
  // 旧 `as AgentMessage` 断言不再需要。
  assert.match(messageEndSource, /const completed = event\.message;/);
  // Transcript system messages (Pi >= 0.86 prompt and tool loadout) never enter the chat.
  assert.match(streamSource, /if \(isSystemMessageEvent\(event\)\) break;/);
  assert.match(messageEndSource, /if \(isSystemMessageEvent\(event\)\) break;/);
  assert.match(messageEndSource, /normalizeToolCalls\(completed\)/);
  assert.match(messageEndSource, /dispatchStream\(\{ type: "end" \}\)/);
  assert.doesNotMatch(messageEndSource, /streamState\.streamingMessage/);
});

test("does not double-append the first user message when the optimistic key was cleared early", () => {
  const messageEndSource = source.slice(
    source.indexOf('case "message_end"'),
    source.indexOf('case "tool_execution_start"'),
  );
  // Root cause of the duplicated first message (2026-09-16): on new-session connect the
  // SSE connected frame reaches the backend before the prompt, so the server reports
  // isRunning=false → the client's idle-correction settle branch clears
  // optimisticUserMessageKeyRef; agent_start then resumes, and when message_end(user)
  // arrives the optimisticKey is gone → blind append → the first user bubble renders
  // twice. Fix: add an idempotent fallback in the user branch — if the tail's last entry
  // is a user message with the same key, skip it outright, regardless of ref liveness.
  const dedicatedSource = messageEndSource.slice(
    messageEndSource.indexOf("const delivered = normalizeToolCalls(completed)"),
    messageEndSource.indexOf("dispatchStream({ type: \"end\" })"),
  );
  // The original dedup path is kept (it consumes the optimistic bubble while optimisticKey is alive).
  assert.match(dedicatedSource, /optimisticKey && last\?\.role === "user" && userMessageKey\(last\) === optimisticKey/);
  // Idempotent fallback: optimisticKey lost but the optimistic bubble still sits at the tail
  // → return prev to skip. Identity, not text: a steer sent later may repeat the same words
  // and is its own message (#1746).
  assert.match(dedicatedSource, /optimisticBubblePendingRef\.current && last !== undefined && last === optimisticBubble/);
  assert.match(dedicatedSource, /Idempotent backstop/);
  assert.ok(
    dedicatedSource.indexOf("last === optimisticBubble") > dedicatedSource.indexOf("userMessageKey(last) === optimisticKey"),
    "the idempotent fallback must come after the original optimisticKey dedup path",
  );
  assert.match(dedicatedSource, /if \(!optimisticKey && optimisticBubblePendingRef\.current && last !== undefined && last === optimisticBubble\) \{\s*optimisticBubblePendingRef\.current = false;\s*return prev;\s*\}/);
});

test("restoring a running session does not clear an SSE snapshot", () => {
  // 合并适配（上游 v0.21.0 SessionLoad）：mount 的 typed load（.status === "loaded" 解包）
  // 把运行态 adoption 委托给 applyLoadedAgentState；resume（保留流快照、而非 start 清空）随之移入。
  const mountSource = source.slice(
    source.indexOf("// Load session on mount"),
    source.indexOf("useEffect(() => {\n    onSystemPromptChange"),
  );

  assert.match(mountSource, /applyLoadedAgentState\((?:session\.id|sid), load\.status === "loaded" \? load\.agentState : null\)/);
  assert.doesNotMatch(mountSource, /dispatch\(\{ type: "start" \}\)/);
  const adoptSource = source.slice(
    source.indexOf("const applyLoadedAgentState = useCallback"),
    source.indexOf("// Load session on mount"),
  );
  assert.match(adoptSource, /dispatchStream\(\{ type: "resume" \}\)/);
  assert.doesNotMatch(adoptSource, /dispatch\(\{ type: "start" \}\)/);
});

test("shows the latest streamed tool execution progress in the running phase", () => {
  const updateSource = source.slice(
    source.indexOf('case "tool_execution_update"'),
    source.indexOf('case "tool_execution_end"'),
  );

  assert.match(updateSource, /getToolExecutionProgress\(event\.partialResult\)/);
  assert.match(updateSource, /tools: \[\.\.\.tools\.filter\([\s\S]*?, updated\]/);
  assert.match(phaseLabelSource, /if \(latest\?\.progress\)/);
  assert.match(phaseLabelSource, /chat\.runningNamedTool[\s\S]*latest\.progress/);
});

test("reconnects active shell output to its streaming tool call", () => {
  const updateSource = source.slice(
    source.indexOf('case "tool_execution_update"'),
    source.indexOf('case "tool_execution_end"'),
  );
  const endSource = source.slice(
    source.indexOf('case "tool_execution_end"'),
    source.indexOf('case "queue_update"'),
  );

  assert.match(updateSource, /name === "bash" \|\| name === "powershell" \|\| name === CODEMODE_TOOL_NAME/);
  assert.match(updateSource, /setActiveToolResults/);
  assert.match(updateSource, /content,/);
  assert.match(endSource, /setActiveToolResults[\s\S]*next\.delete\(id\)/);
  assert.match(chatWindowSource, /const map = new Map\(activeToolResults\)/);
  assert.match(chatWindowSource, /<MessageView message=\{streamState\.streamingMessage as AgentMessage\} toolResults=\{toolResultsMap\}/);
});

test("reports a running script's newest call as its progress", () => {
  const updateSource = source.slice(
    source.indexOf('case "tool_execution_update"'),
    source.indexOf('case "tool_execution_end"'),
  );
  // A codemode snapshot has no text content, so the generic progress would stay empty.
  assert.match(
    updateSource,
    /name === CODEMODE_TOOL_NAME\s*\? getCodemodeProgress\(event\.partialResult\)\s*: getToolExecutionProgress\(event\.partialResult\)/,
  );
});

test("keeps calls a tool made itself out of the running tools", () => {
  // A codemode script's nested calls would otherwise show as top-level running
  // tools beside the script that made them.
  for (const [from, to] of [
    ['case "tool_execution_start"', 'case "tool_execution_update"'],
    ['case "tool_execution_update"', 'case "tool_execution_end"'],
    ['case "tool_execution_end"', 'case "queue_update"'],
  ]) {
    const caseSource = source.slice(source.indexOf(from), source.indexOf(to));
    const guard = caseSource.indexOf("if (isNestedToolExecutionEvent(event)) break;");
    assert.notEqual(guard, -1, `${from} must skip nested tool events`);
    assert.ok(guard < caseSource.indexOf("const id = event.toolCallId"), `${from} must skip them before using the id`);
  }
  // 合并适配：AGENT_EVENT_HEARTBEAT_MS 与守卫同源导入（hidden-page stream 释放需要心跳周期）。
  assert.match(source, /import \{[^}]*isNestedToolExecutionEvent, isSystemMessageEvent[^}]*\} from "@\/lib\/agent-event-wire";/);
});

test("plays the enabled sound once when an extension dialog appears over an empty slot", () => {
  const soundSource = chatWindowSource.slice(
    chatWindowSource.indexOf("const surfaced = "),
    chatWindowSource.indexOf("}, [completionNotificationsEnabled, extensionDialog]);"),
  );
  assert.match(chatWindowSource, /extensionDialogShownRef = useRef\(false\)/);
  // A dialog queued behind another surfaces right after the user answers that one,
  // so only the transition from no dialog to a dialog sounds.
  assert.match(soundSource, /const surfaced = Boolean\(extensionDialog\) && !extensionDialogShownRef\.current;/);
  assert.match(soundSource, /extensionDialogShownRef\.current = Boolean\(extensionDialog\);\s+if \(!completionNotificationsEnabled \|\| !surfaced\) return;/);
  assert.match(soundSource, /playDoneSoundRef\.current\(\)/);
});

test("queues extension dialogs and custom panels by request id instead of sharing one slot", () => {
  const extensionRequestSource = extensionUiSource.slice(
    extensionUiSource.indexOf("  const handleExtensionUiRequest = useCallback"),
    extensionUiSource.indexOf("  const removeExtensionDialog = useCallback"),
  );
  const respondSource = source.slice(
    source.indexOf("  const respondToExtensionUi = useCallback"),
    // Merge adaptation (upstream v0.21.0): the helper block (sendExtensionCustomInput and
    // friends) moved into useExtensionUi; the respond slice ends at the next local declaration.
    source.indexOf("  const translateRef = useRef"),
  );
  const closedSource = source.slice(
    source.indexOf('      case "extension_ui_closed":'),
    source.indexOf("  handleAgentEventRef.current = handleAgentEvent;"),
  );
  // Merge adaptation (upstream v0.21.0): web cards (ADR 0008) are adopted inside useExtensionUi,
  // and isPanelWebCardRequest comes from the same module (the queue helpers sit between
  // removeExtensionDialog and applyExtensionDisplays).
  const uiQueueHelpersSource = extensionUiSource.slice(
    extensionUiSource.indexOf("const removeExtensionDialog = useCallback"),
    extensionUiSource.indexOf("const applyExtensionDisplays = useCallback"),
  );

  assert.match(
    extensionUiSource,
    /import \{\s+enqueueExtensionUiRequest,\s+(?:isPanelWebCardRequest,\s+)?removeExtensionUiRequest,\s+retainExtensionUiRequests,\s+upsertExtensionUiRequest,\s+\} from "@\/lib\/extension-ui-queue"/,
  );
  // A (re)connect drops what the server no longer holds; its replay follows.
  // 合并适配（上游 v0.21.0）：retain 语义收敛进 extensionUiConnected（含 web cards revision bump），
  // connected 帧只递服务器仍持有的请求 id 集合。
  const connectedSource = source.slice(source.indexOf('      case "connected": {'), source.indexOf('      case "agent_start":'));
  assert.match(connectedSource, /extensionUiConnected\(Array\.isArray\(event\.pendingExtensionUiIds\) \? event\.pendingExtensionUiIds : undefined\)/);
  assert.match(uiQueueHelpersSource, /const pending = new Set\(pendingIds\);/);
  assert.match(uiQueueHelpersSource, /setExtensionDialogs\(\(queue\) => retainExtensionUiRequests\(queue, pending\)\);/);
  assert.match(uiQueueHelpersSource, /setExtensionCustomUis\(\(queue\) => retainExtensionUiRequests\(queue, pending\)\);/);
  assert.match(extensionUiSource, /const \[extensionDialogs, setExtensionDialogs\] = useState<ExtensionUiDialogRequest\[\]>\(\[\]\)/);
  assert.match(extensionUiSource, /const \[extensionCustomUis, setExtensionCustomUis\] = useState<ExtensionUiCustomRequest\[\]>\(\[\]\)/);
  assert.doesNotMatch(extensionUiSource, /setExtensionDialog\(|setExtensionCustomUi\(/);
  assert.match(
    extensionRequestSource,
    /case "editor":\s+setExtensionDialogs\(\(queue\) => enqueueExtensionUiRequest\(queue, request\)\)/,
  );
  // A custom panel re-renders under its id: replace it where it stands, drop it on close.
  assert.match(
    extensionRequestSource,
    /case "custom":\s+setExtensionCustomUis\(\(queue\) => request\.closed\s+\? removeExtensionUiRequest\(queue, request\.id\)\s+: upsertExtensionUiRequest\(queue, request\)\)/,
  );
  // A closed card also leaves the running-tools phase: a state snapshot may have added it there
  // (get_state.runningTools counts pending cards), and only the close event can take it back out.
  // Merge adaptation (upstream v0.21.0): the phase cleanup is a fork extra. The handler lives in
  // useExtensionUi and the cleanup stays in the session hook (the onCustomUiClosed option).
  assert.match(extensionRequestSource, /if \(request\.closed\) onCustomUiClosed\?\.\(request\.id\);/);
  assert.match(
    source,
    /const onCustomUiClosed = useCallback\(\(id: string\) => \{[\s\S]*?prev\.tools\.filter\(\(tool\) => tool\.id !== id\)/,
  );
  // 合并适配：respond 路径与 extension_ui_closed 都收敛到 removeExtensionDialog（队列 helper）。
  assert.match(respondSource, /removeExtensionDialog\(request\.id\)/);
  assert.match(uiQueueHelpersSource, /setExtensionDialogs\(\(queue\) => removeExtensionUiRequest\(queue, id\)\)/);
  assert.match(closedSource, /removeExtensionDialog\(event\.id\)/);
  // The hook keeps exposing what is on screen under the old names, plus how many wait behind it.
  assert.match(extensionUiSource, /const extensionDialog = extensionDialogs\[0\] \?\? null;/);
  assert.match(extensionUiSource, /const waitingExtensionDialogCount = Math\.max\(0, extensionDialogs\.length - 1\);/);
  assert.match(extensionUiSource, /const extensionCustomUi = extensionCustomUis\[0\] \?\? null;/);
  assert.match(extensionUiSource, /const waitingExtensionCustomUiCount = Math\.max\(0, extensionCustomUis\.length - 1\);/);
  // The notice shelf's state comes from the shared useNoticeQueue hook (adopted 2026-12-18).
  assert.match(source, /notices: noticeItems, extensionDialog, waitingExtensionDialogCount, extensionCustomUi, waitingExtensionCustomUiCount,/);
  // 合并适配（上游 v0.21.0）：panel 页签场景下自定义面板并入 floatingCustomUis（waiting +
  // long-lived），extensionCustomUi/waitingExtensionCustomUiCount 由 ChatWindow 派生，不再从 hook 解构。
  assert.match(chatWindowSource, /notices, extensionDialog, waitingExtensionDialogCount,/);
  assert.match(chatWindowSource, /const extensionCustomUi = floatingCustomUis\[0\] \?\? null;/);
  assert.match(chatWindowSource, /const waitingExtensionCustomUiCount = Math\.max\(0, floatingCustomUis\.length - 1\);/);
});

test("drops queued extension UI when a tool change rebuilds the wrapper", () => {
  const setToolsSource = source.slice(
    source.indexOf("  const handleToolPresetChange = useCallback"),
    source.indexOf("  const scrollToMessage = useCallback"),
  );
  // The old wrapper closes its event stream before cancelling its pending requests,
  // so their extension_ui_closed events never reach this hook.
  // 合并适配（上游 v0.21.0 web cards 内联）：丢弃收敛到 dropExtensionUiRequests（dialog +
  // custom panel + web card fallback 一并作废），语义为旧两行 set 空的超集。
  assert.match(
    setToolsSource,
    /if \(activeSessionId !== sid \|\| result\?\.recreated\) \{[\s\S]*?closeEvents\("set_tools"\);[\s\S]*?dropExtensionUiRequests\(\);[\s\S]*?maintainEventsConnected\(activeSessionId\)/,
  );
  // A tool change that keeps the wrapper keeps its pending requests on screen.
  // （deps 数组里的 dropExtensionUiRequests 只是依赖登记，不算调用。）
  const unconditional = setToolsSource.slice(setToolsSource.indexOf("      clearSlashCommands();"));
  assert.doesNotMatch(unconditional, /dropExtensionUiRequests\(\)|setExtensionDialogs\(|setExtensionCustomUis\(/);
});

test("suppresses sounds and browser attention for the active subagent session", () => {
  const completionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
  );
  const attentionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
    appShellSource.indexOf("  const handleAutoName = useCallback"),
  );

  // 合并注：上游泛化到 side chat（isHiddenRelation 超集）。
  assert.match(chatWindowSource, /completionNotificationsEnabled = (?:session\?\.relation\?\.kind !== "subagent"|!isHiddenRelation\(session\?\.relation\))/);
  assert.match(chatWindowSource, /completionNotificationsEnabled && soundEnabledRef\.current/);
  assert.match(chatWindowSource, /!completionNotificationsEnabled \|\| !surfaced/);
  // 合并注：上游泛化后由 completionNotificationsEnabled 门控（isHiddenRelation 超集）。
  // Merge note: upstream #1484's completion gate IS isHiddenRelation (superset of the fork primitive).
  assert.match(completionSource, /(?:selectedSession\?\.relation\?\.kind === "subagent"|isHiddenRelation\(selectedSession\?\.relation\))\) return/);
    assert.match(attentionSource, /(?:isHiddenRelation\(session\?\.relation\)|isHiddenRelation\(selectedSession\?\.relation\))\) return/);
});

test("routes blocking extension requests through deduplicated browser attention notifications", () => {
  const completionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
  );
  const extensionRequestSource = extensionUiSource.slice(
    extensionUiSource.indexOf("  const handleExtensionUiRequest = useCallback"),
    extensionUiSource.indexOf("  const removeExtensionDialog = useCallback"),
  );
  const attentionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
    appShellSource.indexOf("  const handleAutoName = useCallback"),
  );

  assert.match(
    extensionRequestSource,
    /isBlockingExtensionUiRequest\(request\)[\s\S]*?onAttentionNeeded\?\.\(request\)/,
  );
  assert.match(chatWindowSource, /onAttentionNeeded, onSessionCreated/);
  assert.match(completionSource, /if \(!shouldShowBrowserNotification\(\)\) return/);
  assert.doesNotMatch(completionSource, /pushActive/);
  assert.match(completionSource, /tag: targetSession \? `pi-session-complete:\$\{targetSession\.id\}`/);
  assert.doesNotMatch(completionSource, /document\.visibilityState === "visible"/);
  assert.match(attentionSource, /shouldShowBrowserNotification\(\)/);
  assert.match(attentionSource, /claimExtensionAttentionNotification\(request, notifiedAttentionRequestIdsRef\.current\)/);
  assert.match(attentionSource, /tag: `pi-extension-ui:\$\{request\.id\}`/);
  assert.match(appShellSource, /onAttentionNeeded=\{handleAttentionNeeded\}/);
});

test("keeps live following cancellable when the user scrolls away from the tail", () => {
  const streamUpdateSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const scrollHandlerSource = source.slice(
    source.indexOf("const handleScrollPositionChange"),
    source.indexOf("// Load session on mount"),
  );

  assert.match(source, /const liveFollowFrameRef = useRef<number \| null>\(null\)/);
  // Step-follow is handled by useEffect [streamState] → scheduleFollowStep (a passive
  // effect; message_update no longer reads rect in rAF — React hasn't committed the DOM
  // → stale layout → step jitter). The RO callback only skips scheduleFollowStep when
  // sends/user scrolls are suppressed (pendingScrollToUserRef).
  assert.doesNotMatch(streamUpdateSource, /liveFollowFrameRef\.current === null/);
  assert.match(source, /useEffect\(\(\) => \{[\s\S]*?if \(pendingScrollToUserRef\.current\) return;[\s\S]*?if \(!agentRunningRef\.current\) return;[\s\S]*?scheduleFollowStep\(\);[\s\S]*?\}, \[streamState, messages, scheduleFollowStep\]\);/)
  assert.match(scrollHandlerSource, /cancelAnimationFrame\(liveFollowFrameRef\.current\)/);
});

test("restores an in-page session viewport without the default tail jump", () => {
  assert.match(source, /const initialScrollDoneRef = useRef\(Boolean\(opts\.deferInitialScroll\)\)/);
  assert.match(source, /const scrollToMessage = useCallback\(\(element: HTMLElement, viewportOffset = 16\)/);
  assert.match(source, /container\.scrollTop\s+- viewportOffset/);
  assert.match(chatWindowSource, /deferInitialScroll: Boolean\(pendingScrollRestore\)/);
  assert.match(chatWindowSource, /isScrollAtTail\(container\.scrollTop, container\.clientHeight, container\.scrollHeight\)/);
  assert.match(chatWindowSource, /findChatScrollAnchor\(/);
  assert.match(chatWindowSource, /while \(hasMore && before && !controller\.signal\.aborted\)/);
  assert.match(chatWindowSource, /context\.oldestEntryId === position\.oldestEntryId/);
  assert.match(chatWindowSource, /if \(!context\) \{\s*scrollToBottom\("instant"\);\s*setPendingScrollRestore\(null\);/);
  assert.match(chatWindowSource, /scrollToMessage\(element, position\.anchorOffset\)/);
  assert.match(chatWindowSource, /visibility: pendingScrollRestore \? "hidden" : undefined/);
});

test("keeps a newly sent user message at the top while its response starts", () => {
  const streamUpdateSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const userScrollSource = source.slice(
    source.indexOf("const scrollUserMsgToTop"),
    source.indexOf("const markUserScrollIntent"),
  );
  const scrollEffectSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Load model list"),
  );

  assert.doesNotMatch(streamUpdateSource, /!pendingScrollToUserRef\.current && isNearBottomRef\.current/);
  assert.match(source, /const \[promptAnchorActive, setPromptAnchorActive\] = useState\(false\)/);
  assert.match(source, /pendingScrollToUserRef\.current = true;\s*setPromptAnchorActive\(true\)/);
  assert.match(userScrollSource, /const targetTop = Math\.min\(Math\.max\(0, elAbsTop - 16\), maxScrollTop\)/);
  assert.match(userScrollSource, /cancelAnimationFrame\(liveFollowFrameRef\.current\)/);
  assert.match(userScrollSource, /isNearBottomRef\.current = targetTop >= maxScrollTop - SCROLL_BOTTOM_THRESHOLD/);
  assert.match(userScrollSource, /container\.scrollTo\(\{ top: targetTop, behavior: "smooth" \}\)/);
  assert.match(scrollEffectSource, /pendingScrollToUserRef\.current = false;[\s\S]*?scrollUserMsgToTop\(\)/);
  // The step-follow spacer was removed: promptAnchorSpacerHeight is no longer inflated
  // (it conflicted with smartFollowStep); scroll following is fully owned by
  // useAgentSession's smartFollowStep.
  assert.doesNotMatch(chatWindowSource, /maxScrollTopWithoutAnchor/);
  assert.doesNotMatch(chatWindowSource, /nextPromptAnchorSpacerHeight/);
  assert.match(chatWindowSource, /step-follow is fully owned by smartFollowStep/);
});

test("idle re-pin never yanks a history reader back to the tail", () => {
  // Bug report: while the user scrolls up reading history, an idle chat kept
  // snapping the viewport back to the bottom. Root cause: the messages/agentRunning
  // useLayoutEffect's idle re-pin branch gated on `completionScrollAllowedRef ||
  // isNearBottomRef` — completionScrollAllowedRef is never written false, so the
  // condition was always true, and every idle messages.length change (older-page
  // prepend during back-reading, background reconcile) or a background run's
  // agentRunning true→false edge fired scrollToBottom regardless of the walked-away
  // state. smartFollowStep already respects userScrolledAwayRef; the re-pin paths
  // must too. History readers stay put; users still at/near the tail keep the
  // smooth re-pin. Same guard applies to the composing-release catch-up scroll.
  const scrollEffectSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Step-follow trigger signals"),
  );
  const releaseSource = source.slice(
    source.indexOf("const release = () => {"),
    source.indexOf("const arm = (event: Event) => {"),
  );
  assert.match(
    scrollEffectSource,
    /!agentRunningRef\.current && !userPointerDownRef\.current && !userScrolledAwayRef\.current/,
  );
  assert.match(
    releaseSource,
    /!userPointerDownRef\.current && !userScrolledAwayRef\.current && isNearBottomRef\.current/,
  );
  assert.match(
    scrollEffectSource,
    /!userScrolledAwayRef\.current && isNearBottomRef\.current/,
  );
  // The re-pin guard must be POSITIONAL (isNearBottom, the upstream semantics):
  // while idle nothing grows the transcript, so "away from the bottom"
  // reliably means "the user scrolled up to read". The intent flag alone is
  // unseedable in an idle session — the scroll handler is gated by
  // agentRunning — so an intent-only guard never fires there. The old
  // always-true completionScrollAllowedRef condition yanked readers instead.
  assert.ok(!/completionScrollAllowedRef/.test(source), "the always-true completionScrollAllowedRef must stay deleted");
  assert.match(source, /addEventListener\("wheel", markUserScrollIntent/);
  // The streaming follow path already had the guard — keep it pinned by assertion.
  assert.match(source, /if \(userScrolledAwayRef\.current\) return;/);
  // The agentRunning running edge must NOT clear the walked-away state any more:
  // a spurious flip (reconcile adoption / SSE resume / another client starting a
  // run) used to re-arm follow here, and the next idle re-pin yanked a history
  // reader to the tail. Assert the edge effect mentions promptAnchor only.
  const edgeSource = source.slice(
    source.indexOf("if (!agentRunning) setPromptAnchorActive(false);"),
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
  );
  assert.ok(!/setUserScrolledAway/.test(edgeSource), "running edge must not touch userScrolledAway");
  // The composer-growth re-pin in ChatWindow (error banner / queue banner resizing
  // the composer while the view is tail-pinned) must respect the same walked-away
  // state, and must read the ref (stable identity) rather than the reactive
  // followPaused mirror, whose stale closure would defeat the check.
  const composerResizeSource = chatWindowSource.slice(
    chatWindowSource.indexOf("const updateBottomComposerHeight"),
    chatWindowSource.indexOf("const observer = typeof ResizeObserver"),
  );
  assert.match(composerResizeSource, /!userScrolledAwayRef\.current && distanceFromBottom <=/);
  assert.match(chatWindowSource, /sessionIdRef, messagesEndRef, scrollContainerRef, userScrolledAwayRef,/);
  assert.match(source, /scrollContainerRef, runStartedAtRef, lastAgentActivityRef, userScrolledAwayRef,/);
});

test("applies the running eye-room padding in the same commit as the send jump", () => {
  // Root cause (2026-08-28, surfaced after the upstream merge): bottomEyeRoom used to be
  // passive-effect + state, landing one beat after handleSend's optimistic commit
  // (agentRunning set synchronously + user message appended); the send jump
  // scrollUserMsgToTop reads maxScrollTop in that commit's layout phase → without the
  // padding → target clamps to the current position = no-op, the new message stays below
  // the viewport; the compensating step is then suppressed by the 2s press guard opened
  // by pointerdown → "nothing moves after sending; the reply grows out of view".
  // Fix: (1) derive eye-room during render (lands in the same commit as agentRunning);
  // (2) the jump clears the press guard.
  const userScrollSource = source.slice(
    source.indexOf("const scrollUserMsgToTop"),
    source.indexOf("const markUserScrollIntent"),
  );
  // (1) render-time derivation (do not regress to effect+state — that would reintroduce the race)
  assert.match(chatWindowSource, /const bottomEyeRoom = agentRunning && !awaitingUserInput\s*\?\s*Math\.max\(0, scrollViewportH - STEP_FOLLOW_TOP_OFFSET - bottomComposerHeight\)\s*:\s*0;/);
  // Both sides of the geometry read the one constant from lib/chat-lazy-load: a literal
  // on either side drifts and silently makes the step target unreachable.
  assert.match(source, /const target = Math\.max\(0, lastMsgAbs - STEP_FOLLOW_TOP_OFFSET\);/);
  assert.match(source, /STEP_FOLLOW_TOP_OFFSET,\n\} from "@\/lib\/chat-lazy-load";/);
  assert.match(chatWindowSource, /STEP_FOLLOW_TOP_OFFSET,\n  VISIBLE_PAGE_SIZE,/);
  assert.doesNotMatch(chatWindowSource, /setBottomEyeRoom/);
  assert.doesNotMatch(chatWindowSource, /\[agentRunning, scrollViewportH, scReady, bottomComposerHeight, loading, error\]/);
  // (2) the jump clears the press guard (before scrollTo), so the post-send compensating step is no longer silently skipped
  const clearIdx = userScrollSource.indexOf("userScrollIntentUntilRef.current = 0;");
  const scrollIdx = userScrollSource.indexOf('container.scrollTo({ top: targetTop, behavior: "smooth" })');
  assert.ok(clearIdx !== -1, "jump must clear the 2s user-scroll-intent window");
  assert.ok(scrollIdx !== -1 && clearIdx < scrollIdx, "intent clear must precede the jump scrollTo");
});

test("sizes the message tail from the rendered bottom composer", () => {
  assert.match(chatWindowSource, /const bottomComposerRef = useRef<HTMLDivElement \| null>\(null\)/);
  assert.match(chatWindowSource, /useLayoutEffect\(\(\) => \{/);
  assert.match(chatWindowSource, /updateBottomComposerHeight\(entry\.borderBoxSize\?\.\[0\]\?\.blockSize \?\? entry\.contentRect\.height\)/);
  assert.match(chatWindowSource, /bottomComposerScrollFrameRef = useRef<number \| null>\(null\)/);
  assert.match(chatWindowSource, /distanceFromBottom <= Math\.abs\(nextHeight - previousHeight\) \+ 1/);
  assert.match(chatWindowSource, /scrollToBottom\("auto"\)/);
  // 合并修正（2026-11）：上游 #1429 把底部 composer 容器改为可收缩 flex 列
  // （relative flex min-h-0 flex-col，与 fieldset/内层列同链）；曾保留的旧形态
  // relative shrink-0 是合并丢链的错误融合结果，不再接受（同
  // ChatWindow.extension-request 钉的 C 类纪律）。
  // 2026-11-15 (2223dd9d): the new-session page adds a conditional shrink-0 to the
  // same chain prefix (template literal) — chain intact, pin updated to the new form.
  assert.match(chatWindowSource, /<div ref=\{bottomComposerRef\} className=\{`relative flex min-h-0 flex-col/);
  assert.doesNotMatch(chatWindowSource, /bottomComposerRef\} className="relative shrink-0"/);
  assert.match(chatWindowSource, /height: bottomComposerHeight/);
});

test("freezes passive chat scrolling while composing on a small screen", () => {
  // Root cause: on small screens with the keyboard up, streaming step-follow / tail-pin
  // re-scrolls triggered by composer growth / final scroll-to-bottom all moved the body
  // under the user's thumb = breaking input. Fix: focused composer + small screen (or
  // touch-primary device) → freeze all passive scrolling; explicit jumps (send/first
  // paint) carry a force exception, and blur re-enables following via events.
  const freezeHelperSource = source.slice(
    source.indexOf("const CHAT_EDIT_FREEZE_QUERY"),
    source.indexOf("const PROMPT_SETTLE_INITIAL_DELAY_MS"),
  );
  const scrollToBottomSource = source.slice(
    source.indexOf("const scrollToBottom = useCallback"),
    source.indexOf("// Step-follow (always on)"),
  );
  const followStepSource = source.slice(
    source.indexOf("const smartFollowStep = useCallback"),
    source.indexOf("// T-5: rAF-coalesced step-follow"),
  );
  const composingGuardSource = source.slice(
    source.indexOf("// Composing guard (small screens / touch)"),
    source.indexOf("}, [scheduleFollowStep, scrollToBottom]);"),
  );
  const layoutScrollSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Step-follow trigger signals"),
  );

  // Freeze condition: editing + small screen/touch; desktop mouse windows keep stream following
  assert.match(freezeHelperSource, /const CHAT_EDIT_FREEZE_QUERY = "\(max-width: 959px\), \(pointer: coarse\)"/);
  assert.match(source, /const isChatScrollFrozen = useCallback\(\s*\(\) => isEditFreezeViewport\(\) && editingRef\.current && Date\.now\(\) < composingUntilRef\.current,/);
  // Freezing keys off a "recent edit event" time window, not "has focus": on phones the
  // keyboard stays up after sending and focus remains in the composer, so focus alone
  // would freeze following for the entire reply.
  assert.match(source, /const COMPOSING_ACTIVE_MS = 5_000/);
  assert.match(source, /const COMPOSING_EVENTS = \["beforeinput", "input", "keydown", "compositionstart"\]/);
  assert.match(followStepSource, /if \(isChatScrollFrozen\(\)\) return;/);
  assert.match(scrollToBottomSource, /if \(!opts\?\.force && isChatScrollFrozen\(\)\) return;/);
  assert.match(followStepSource, /\[awaitingUserInputRef, isChatScrollFrozen, opts\.promptAnchorSpacerHeightRef/);
  // Tail pinning uses in-container scrollTo, never scrollIntoView (that also scrolls html/body; with the keyboard up the whole page gets shoved away)
  assert.doesNotMatch(scrollToBottomSource, /scrollIntoView\(\{/);
  assert.match(scrollToBottomSource, /container\.scrollTo\(\{ top: Math\.max\(0, target - container\.clientHeight\), behavior \}\)/);
  // A pending request card freezes step-follow (the person is being asked; no output to follow).
  assert.match(followStepSource, /if \(awaitingUserInputRef\.current\) \{\s*if \(endTop > container\.clientHeight\) scrollToBottom\("auto"\);\s*return;\s*\}/);
  assert.match(source, /const awaitingUserInput = sessionRequest != null \|\| extensionDialog != null \|\| extensionCustomUi != null;/);
  assert.match(source, /awaitingUserInputRef\.current = awaitingUserInput;/);
  // First-paint tail snap is exempt from the freeze
  assert.match(layoutScrollSource, /scrollToBottom\("instant", \{ force: true \}\)/);
  // On blur, hand the view back: while running, schedule one step; when idle, scroll to bottom under the original settle conditions (event-driven, no polling)
  assert.match(composingGuardSource, /window\.addEventListener\(type, arm, \{ capture: true, passive: true \}\)/);
  assert.match(composingGuardSource, /window\.addEventListener\("focusout", onFocusOut, true\)/);
  assert.match(composingGuardSource, /if \(isEditableNode\(event\.relatedTarget\)\) return;/);
  assert.match(composingGuardSource, /if \(!isEditFreezeViewport\(\) \|\| !isEditableNode\(event\.target\)\) return;/);
  // Explicit jumps (send/navigation) release the freeze: this turn's reply must keep following as usual
  const userScrollSource = source.slice(
    source.indexOf("const scrollUserMsgToTop"),
    source.indexOf("const markUserScrollIntent"),
  );
  assert.match(userScrollSource, /composingUntilRef\.current = 0;\s*editingRef\.current = false;/);
  assert.match(composingGuardSource, /if \(agentRunningRef\.current\) \{\s*scheduleFollowStep\(\);/);
  assert.match(composingGuardSource, /releaseTimer = window\.setTimeout\(\(\) => \{[\s\S]*?release\(\);[\s\S]*?\}, COMPOSING_ACTIVE_MS\);/);
});

test("run elapsed badge recovers its start from the last prompt after page reopen", () => {
  // Root cause: on page reopen/reconnect the agent_start was missed, and the old
  // runStartedAtRef ??= Date.now() pinned the start to "the moment of opening" — the
  // elapsed badge restarted from zero on every open. Fix: recover from the latest user
  // message timestamp (when that prompt was issued); fall back to now only if the
  // messages carry no timestamp.
  const deriveSource = source.slice(
    source.indexOf("function deriveRunStartedAt"),
    source.indexOf("export function useAgentSession"),
  );
  assert.match(deriveSource, /for \(let i = messages\.length - 1; i >= 0; i--\)/);
  assert.match(deriveSource, /const promptTimestamp = messages\[userIndex\]\.timestamp/);
  assert.match(deriveSource, /typeof promptTimestamp === "number" && promptTimestamp > 0/);
  // User messages replayed by external backends (codebuddy etc.) may lack timestamps: fall back to the first timestamped message after it
  assert.match(deriveSource, /for \(let i = userIndex \+ 1; i < messages\.length; i\+\+\)/);

  const adoptSource = source.slice(
    source.indexOf("const adoptRunStartedAt = useCallback"),
    source.indexOf("const isChatScrollFrozen"),
  );
  assert.match(adoptSource, /if \(runStartedAtRef\.current !== null\) return/);
  // Server state.runStartedAt (the authoritative value on the external backend's handle side) wins; then message derivation/current time
  assert.match(adoptSource, /serverStartedAt\?: number/);
  assert.match(adoptSource, /typeof serverStartedAt === "number" && serverStartedAt > 0 \? serverStartedAt : null/);
  assert.match(adoptSource, /deriveRunStartedAt\(messagesRef\.current\)/);
  assert.match(source, /adoptRunStartedAt\(state\?\.runStartedAt\)/);
  assert.match(source, /adoptRunStartedAt\(st\.runStartedAt\)/);
  assert.match(source, /adoptRunStartedAt\(st\?\.runStartedAt\)/);
  // loadSession mirrors synchronously: a running adoption in the same flow must immediately read the just-loaded messages
  assert.match(source, /messagesRef\.current = view\.context\.messages/);

  // All remote adoption points (connected / agent_start / grace reconciliation /
  // adoptRemoteRun / mount) go through adoptRunStartedAt — "the moment of opening" must
  // never be the start again
  const connectedSource = source.slice(
    source.indexOf('case "connected"'),
    source.indexOf('case "session_backend_ready"'),
  );
  assert.match(connectedSource, /adoptRunStartedAt\(undefined, \{ soft: true \}\)/);
  assert.doesNotMatch(connectedSource, /runStartedAtRef\.current \?\?= Date\.now\(\)/);
  const graceSource = source.slice(
    source.indexOf("checkGraceEnd: async"),
    source.indexOf("onLeaseActivity:"),
  );
  assert.match(graceSource, /adoptRunStartedAt\(/);
  assert.doesNotMatch(graceSource, /runStartedAtRef\.current \?\?= Date\.now\(\)/);
  const remoteRunSource = source.slice(
    source.indexOf("const adoptRemoteRun = useCallback"),
    source.indexOf("const resolveRecovery"),
  );
  assert.match(remoteRunSource, /adoptRunStartedAt\(/);
  assert.doesNotMatch(remoteRunSource, /runStartedAtRef\.current \?\?= Date\.now\(\)/);
  const mountSource = source.slice(
    source.indexOf("// Load session on mount"),
    source.indexOf("onSystemPromptChange?.(systemPrompt)"),
  );
  // 合并适配（上游 v0.21.0 SessionLoad）：mount 的 typed load 把 adoption 委托给
  // applyLoadedAgentState（其内部 adoptRunStartedAt(st.runStartedAt) 由上方 source 级断言
  // pin 住）——"the moment of opening" 仍由下方计数断言守护。
  assert.match(mountSource, /applyLoadedAgentState\((?:session\.id|sid), load\.status === "loaded" \? load\.agentState : null\)/);
  assert.doesNotMatch(mountSource, /runStartedAtRef\.current \?\?= Date\.now\(\)/);

  // Only handleSend's optimistic send path keeps the Date.now start
  const fallbacks = source.match(/runStartedAtRef\.current \?\?= Date\.now\(\)/g) ?? [];
  assert.equal(fallbacks.length, 1);

  // Settlement uniformly clears the start (including settle paths without agent_settled); the next round starts fresh
  const settleSource = source.slice(
    source.indexOf("const settleUiStage = useCallback"),
    source.indexOf("const notifyPromptStage"),
  );
  assert.match(settleSource, /runStartedAtRef\.current = null/);
});

test("start-plan captcha bridge: event wiring, respond command, and sessionRequestCard seam (source contract)", async () => {
  // The hook consumes provider_runtime_headers_request → state + response + export (the protocol layer stays in core)
  assert.match(source, /case "provider_runtime_headers_request":/);
  assert.match(source, /setProviderHeadersRequest\(\{[\s\S]*?captchaConfig:/);
  assert.match(source, /case "provider_headers_expired":/);
  assert.match(source, /const respondToProviderHeaders = useCallback/);
  assert.match(source, /type: "respond_provider_headers"/);
  assert.match(source, /providerHeadersRequest, respondToProviderHeaders/);
  // Session request card seam (agent-capability UI moved out of core): the three families
  // derive one state + unified answer dispatch + a single mount point in ChatWindow;
  // the card UI itself lives in extensions (the session-cards extension / the zcode agent
  // client extension) — see SessionRequestSlot.test.mjs.
  assert.match(source, /const sessionRequest = useMemo<SessionRequestPayload \| null>/);
  assert.match(source, /kind: `interaction:\$\{interactionRequest\.kind\}`/);
  assert.match(source, /const respondToSessionRequest = useCallback/);
  assert.match(source, /sessionRequest, respondToSessionRequest,/);
  assert.match(chatWindowSource, /sessionRequest, respondToSessionRequest/);
  assert.match(chatWindowSource, /<SessionRequestCardHost/);
  assert.match(chatWindowSource, /import \{ SessionRequestCardHost \} from "\.\/SessionRequestSlot(?:\.tsx?)?"/);
});

test("busy-state adoption covers compaction windows (state / connected / events)", () => {
  // Root cause (observed 2026-09-14): manual compact aborts the current run first
  // (isStreaming=false) while the session is still busy (wrapper.isRunning includes
  // isCompacting) — the sidebar glowed "running" while the chat window showed idle.
  // Contract: busy-state determination always follows the server's authoritative
  // isRunning (delivered via get_state / connected frames); neither mount adoption nor
  // settlement may miss it.
  assert.match(source, /function stateIsActive\(state\?: AgentStateResponse \| null\): boolean/);
  assert.match(source, /state\.isRunning \|\| state\.isStreaming \|\| state\.isPromptRunning \|\| state\.isCompacting/);

  // Mount adoption: isRunning (compaction/queued continuation etc.) also counts as running.
  // 合并适配（上游 v0.21.0 SessionLoad）：mount 采用 typed load，adoption 委托给
  // applyLoadedAgentState；busy-state 判定与 compacting 阶段随之移入该函数。
  const mountSource = source.slice(
    source.indexOf("// Load session on mount"),
    source.indexOf("onSystemPromptChange?.(systemPrompt)"),
  );
  assert.match(mountSource, /applyLoadedAgentState\((?:session\.id|sid), load\.status === "loaded" \? load\.agentState : null\)/);
  const mountAdoptionSource = source.slice(
    source.indexOf("const applyLoadedAgentState = useCallback"),
    source.indexOf("// Load session on mount"),
  );
  assert.match(mountAdoptionSource, /if \(stateIsActive\(agentState\.state\)\)/);
  // Compaction keeps its own branch inside the phase updater; the rest goes through
  // runStatePhase, whose third parameter (the state's runningTools snapshot) repairs
  // a half-dead stream's phase without the SSE replay (fork).
  assert.match(mountAdoptionSource, /if \(st\.isCompacting\) return prev\?\.kind === "running_tools" && prev\.tools\.length > 0 \? prev : \{ kind: "compacting" \}/);
  assert.match(mountAdoptionSource, /runStatePhase\(prev, Boolean\(st\.isStreaming\), st\.runningTools\)/);

  // connected frame: server isRunning set; when the server is idle but local state still says running → fallback settle
  const connectedSource = source.slice(
    source.indexOf('case "connected"'),
    source.indexOf('case "session_backend_ready"'),
  );
  assert.match(connectedSource, /\.isRunning === true/);
  assert.match(connectedSource, /\.isRunning === false/);
  assert.match(connectedSource, /settleUiStage\(\)/);

  // Compaction start sets busy (manual compact's abort settles first); on end, settle when no active run remains
  const compactionSource = source.slice(
    source.indexOf('case "auto_compaction_start"'),
    source.indexOf('case "extension_ui_request"'),
  );
  assert.match(compactionSource, /agentRunningRef\.current = true/);
  assert.match(compactionSource, /setAgentPhase\(\{ kind: "compacting" \}\)/);
  assert.match(compactionSource, /if \(!sdkAgentActiveRef\.current && !rpcPromptPendingRef\.current\) \{\s*settleUiStage\(\);/);

  // Guardian polling / reconciliation / settlement polling share one busy-state definition
  assert.match(source, /if \(!data\.running \|\| !state \|\| !stateIsActive\(state\)\) \{/);
  assert.match(source, /const busy = data\.running && !!state && stateIsActive\(state\)/);
});

test("idle-correction on connected skips while a prompt is pending or optimistic bubble undigested", () => {
  // Root cause (2026-09-14): on a new session's first send the SSE connected frame
  // arrives before the prompt (server isRunning=false), and the old idle-correction
  // branch unconditionally ran settleUiStage, wrongly clearing agentRunning → the run
  // indicator stayed hidden long after sending; it also cleared
  // optimisticUserMessageKeyRef → message_end(user) appended twice (the first message
  // rendered twice). Fix: guard the correction branch — skip correction while a local
  // prompt is pending / an optimistic bubble is undigested.
  const connectedSource = source.slice(
    source.indexOf('case "connected"'),
    source.indexOf('case "session_backend_dead"'),
  );
  assert.match(connectedSource, /\.isRunning === false/);
  assert.match(connectedSource, /!rpcPromptPendingRef\.current/);
  assert.match(connectedSource, /!optimisticUserMessageKeyRef\.current/);
  // The guards must precede settleUiStage (within the same condition chain)
  assert.ok(
    connectedSource.indexOf("!rpcPromptPendingRef.current") < connectedSource.indexOf("settleUiStage()"),
    "the guards must appear before the settleUiStage() call",
  );
});

test("backend subprocess death settles the frontend running state", () => {
  // Root cause (2026-09-14): PCliSpawnHandle.markDead only emitted session_backend_dead
  // and the frontend had no case for it → agentRunning stuck forever (after the pi child
  // process exited, the UI kept showing "running" long after the server went idle).
  const deadSource = source.slice(
    source.indexOf('case "session_backend_dead"'),
    source.indexOf('case "session_backend_ready"'),
  );
  assert.match(deadSource, /const wasRunning = settleUiStage\(\)/);
  assert.match(deadSource, /void loadSession\(sid\)/);
  // 合并适配：上游 onAgentEnd 携带 AgentEndInfo；后端崩溃≠完成，aborted=true 抑制完成音（本地无参=响铃，融合后取不响）
  assert.match(deadSource, /if \(wasRunning\) onAgentEnd\?\.\(\{ aborted: true \}\)/);
});

test("agent_settled blocked by rpcPromptPending falls back to settling on server idle (spawn sends no prompt_done)", () => {
  // Root cause (2026-09-14): spawn backends (the pi child process) never send prompt_done
  // → rpcPromptPendingRef stays true, and agent_settled is a one-shot event; once the
  // guard blocks it, settlement never happens (a pi fork reply finished but the UI stayed
  // "running"; reproduced). Fix (1): when agent_end fetches state, align
  // rpcPromptPending with the server's isPromptRunning. Fix (2): before the agent_settled
  // guard breaks, double-check the server; if idle, clear the flag and settle late.
  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );
  assert.match(agentEndSource, /if \(d\.state\?\.isPromptRunning !== undefined\) \{\s*rpcPromptPendingRef\.current = Boolean\(d\.state\.isPromptRunning\);/);
  const settledSource = source.slice(
    source.indexOf('case "agent_settled"'),
    source.indexOf('case "prompt_done"'),
  );
  assert.match(settledSource, /\) \|\| rpcPromptPendingRef\.current\) \{/);
  assert.match(settledSource, /settledSid && rpcPromptPendingRef\.current && agentRunningRef\.current/);
  assert.match(settledSource, /if \(d\.state\?\.isPromptRunning\) return;/);
  assert.match(settledSource, /rpcPromptPendingRef\.current = false;/);
  assert.match(settledSource, /const wasRunning = settleUiStage\(\);/);
  assert.match(settledSource, /void loadSession\(settledSid\);/);
  // Every qoder/spawn turn settles here (no agent_start / prompt_done): a read started
  // before the run ended must not be joined or applied — it lacks the final messages.
  assert.match(settledSource, /invalidateSessionReads\(settledSid\);/);
  assert.ok(
    settledSource.indexOf("invalidateSessionReads(settledSid)") < settledSource.indexOf("void loadSession(settledSid)"),
    "the guard-branch settle read must invalidate pre-run-end reads first",
  );
  // 合并适配：同上
  assert.match(settledSource, /if \(wasRunning\) onAgentEnd\?\.\(\{ aborted: false \}\);/);
});

test("settle-time reads drop pre-run-end reads so a stale snapshot cannot replace the final reply", () => {
  // Root cause (2026-12-17): qoder turns emit no agent_start / prompt_done, so they always
  // settle through the agent_settled guard branch. Its loadSession joined an in-flight read
  // started before the run ended (hidden-page reattach, adoptRemoteRun's mid-run read) and
  // the stale snapshot replaced the final streamed reply until the session was reopened.
  // Every settle-time read must invalidate() first (commit 5c83bea8d contract).
  const settledSource = source.slice(
    source.indexOf('case "agent_settled"'),
    source.indexOf('case "prompt_done"'),
  );
  assert.ok(
    settledSource.indexOf("invalidateSessionReads(settledSid)") < settledSource.indexOf("void loadSession(settledSid)"),
    "agent_settled guard fallback invalidates before reading",
  );

  const deadSource = source.slice(
    source.indexOf('case "session_backend_dead"'),
    source.indexOf('case "session_backend_ready"'),
  );
  assert.ok(
    deadSource.indexOf("invalidateSessionReads(sid)") < deadSource.indexOf("void loadSession(sid)"),
    "session_backend_dead invalidates before reading",
  );

  const leaseSource = source.slice(
    source.indexOf("leaseCorrectionsRef.current = (reply"),
    source.indexOf("const notifyPromptStage = useCallback"),
  );
  assert.ok(
    leaseSource.indexOf("invalidateSessionReads(sid)") < leaseSource.indexOf("void loadSession(sid)"),
    "lease idle correction invalidates before reading",
  );

  const finishSource = source.slice(
    source.indexOf("const finishPromptWithoutStream = useCallback"),
    source.indexOf("const waitForPromptSettlement = useCallback"),
  );
  assert.ok(
    finishSource.indexOf("invalidateSessionReads(sid)") < finishSource.indexOf("await loadSession(sid)"),
    "finishPromptWithoutStream invalidates before reading",
  );
});

test("manual refresh cuts the stale SSE stream, reloads with ?fresh=1 and reconnects", () => {
  const loadSource = source.slice(
    source.indexOf("const loadSession = useCallback"),
    source.indexOf("const reloadCurrentSession = useCallback"),
  );
  assert.match(loadSource, /const loadSession = useCallback\(async \(sid: string, showLoading = false, includeState = false, options\?: \{ force\?: boolean; fresh\?: boolean \}\) => \{/);
  // ?fresh=1 selects its own URL branch with a literal fresh param.
  assert.match(loadSource, /options\?\.fresh[\s\S]{0,400}fresh: "1"/);

  // Refresh must cut the old stream before reconnecting: the server's ?fresh=1 recycles
  // the idle wrapper; the old EventSource is bound to the dead wrapper, and without
  // closing it the new wrapper's events would never arrive (sending showed no streaming).
  const reloadSource = source.slice(
    source.indexOf("const reloadCurrentSession = useCallback"),
    source.indexOf("const loadContext = useCallback"),
  );
  assert.match(reloadSource, /closeEvents\(\);/);
  assert.match(reloadSource, /await loadSession\(sid, false, true, \{ fresh: true \}\);/);
  assert.match(reloadSource, /maintainEventsConnected\(sid\);/);
});

test("queued continuation after stop never sticks on \"stopping\": aborting moves into the hook and resets on current-turn settlement", () => {
  // Root cause (observed 2026-09): after clicking stop, aborting only reset once
  // sessionBusy (agentRunning||bashRunning) went false, but abort only stops the current
  // turn — the next queued message immediately fires agent_start and keeps running →
  // agentRunning stays true → the UI stayed stuck on "stopping"; after a refresh you
  // could see the current message had stopped and the agent was processing the next
  // queue entry.
  // Fix: move aborting into useAgentSession and tie the reset to "current turn settled"
  // (agent_end / settleUiStage / bash completion) rather than "agent fully idle".
  assert.match(source, /const \[aborting, setAborting\] = useState\(false\);/);
  // The hook's return value must expose aborting (ChatWindow consumes the same-named prop)
  const retSource = source.slice(source.indexOf("    dispatch, setAgentRunning, setForkingEntryId,"));
  assert.match(retSource, /aborting,/);

  // Clicking stop → handleAbort sets it (before both the bash and agent paths).
  // 2026-11-12 merge: upstream refined the bash branch to
  // `bashRunningRef.current && !agentRunningRef.current` (Stop beside a run
  // aborts the run first) — match the branch by prefix, not the old literal.
  const abortSource = source.slice(
    source.indexOf("  const handleAbort = useCallback"),
    source.indexOf("  const handleFork = useCallback"),
  );
  assert.ok(
    abortSource.indexOf("setAborting(true);") < abortSource.indexOf("if (bashRunningRef.current"),
    "setAborting(true) must precede the bash/agent branches (both stop kinds enter the waiting state)",
  );

  // Reset point (1): agent_end (current turn ends, even if a queued turn follows immediately)
  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );
  assert.match(agentEndSource, /setAborting\(false\);/);

  // Reset point (2): settleUiStage (shared by agent_settled / prompt_done / session_backend_dead / reconnect idle-correction)
  const settleSource = source.slice(
    source.indexOf("  const settleUiStage = useCallback"),
    source.indexOf("  }, [dispatchStream]);"),
  );
  assert.match(settleSource, /setAborting\(false\);/);

  // Reset point (3): bash completion (both the executeBash finally and the waitForBashSettlement poll)
  const bashSettlementSource = source.slice(
    source.indexOf("  const waitForBashSettlement = useCallback"),
    source.indexOf("  // Reconcile client streaming state"),
  );
  assert.match(bashSettlementSource, /setBashRunning\(false\);\s*setAborting\(false\);/);
  const executeBashSource = source.slice(
    source.indexOf("  const executeBash = useCallback"),
    source.indexOf("  executeBashRef.current = executeBash;"),
  );
  assert.match(executeBashSource, /setBashRunning\(false\);\s*\/\/ After bash finishes \(including an abort via abort_bash\)/);

  // ChatWindow no longer holds a local aborting state / sessionBusy reset effect (old implementation)
  assert.doesNotMatch(chatWindowSource, /const \[aborting, setAborting\] = useState\(false\);/);
  assert.doesNotMatch(chatWindowSource, /if \(!sessionBusy\) setAborting\(false\);/);
  // ChatWindow destructures aborting from the hook and forwards it to ChatInput
  assert.match(chatWindowSource, /agentRunning, settling, bashRunning, pendingBash, aborting,/);
  assert.match(chatWindowSource, /aborting=\{aborting\}/);
  assert.doesNotMatch(chatWindowSource, /setAborting\(true\);/);
});

test("auto-compact slash command toggles session auto-compaction", () => {
  const commandSource = source.slice(
    source.indexOf('case "auto-compact"'),
    source.indexOf('case "reload"'),
  );
  assert.ok(commandSource.length > 0, "auto-compact case not found before reload case");
  assert.match(commandSource, /sendAgentCommand<AgentStateResponse>\(sid, \{\s*type: "get_state"\s*\}\)/);
  assert.match(commandSource, /!\(liveState\?\.autoCompactionEnabled \?\? true\)/);
  assert.match(commandSource, /sendAgentCommand\(sid, \{\s*type: "set_auto_compaction",\s*enabled: nextEnabled,\s*\}\)/);
  assert.match(commandSource, /setAutoCompactionEnabled\(nextEnabled\)/);
  assert.doesNotMatch(commandSource, /!autoCompactionEnabled/);
  // State mirrors the wrapper so the toggle reflects server-side changes too.
  assert.match(source, /setAutoCompactionEnabled\(state\?\.autoCompactionEnabled \?\? true\)/);
  assert.match(source, /setAutoCompactionEnabled\(liveState\.autoCompactionEnabled \?\? true\)/);
});

test("keeps the compaction control reachable while a turn is auto-compacting", () => {
  // Auto-compaction starts mid-turn, so `isStreaming` (sessionBusy) is already true. Hiding
  // the control behind `!isStreaming` left only the generic stop button, which aborts the
  // whole prompt instead of the compaction.
  // 合并适配：本地是三态单行（compacting→中止 / queued→取消 / idle→压缩），按钮仅在 onCompact 存在时渲染
  // ——比上游的 (!isStreaming || isCompacting) 门更强：任意状态下都可达，mid-compaction 点击即中止。
  const controlBlock = chatInputSource.slice(
    chatInputSource.indexOf("{/* Context-meter extension ratio bar: the slot just left of the compact button"),
    chatInputSource.indexOf('aria-label={isCompacting ? t("chat.stopCompaction")'),
  );

  assert.match(controlBlock, /\{onCompact && \(/);
  assert.doesNotMatch(controlBlock, /\{!isStreaming && onCompact && \(/);
  // 上游意图保留：auto-compaction 中点击走 onAbortCompaction（而非中止整个 prompt）
  assert.match(controlBlock, /if \(isCompacting\) onAbortCompaction\?\.\(\);/);
  assert.match(controlBlock, /cursor: "pointer"/);
});

test("a queued prompt ack drops the optimistic bubble (a plain prompt that raced a running agent)", () => {
  // The subprocess backend answers { queued: true } when the message waited in pi's
  // follow-up queue instead of starting a turn (#2026-11-23 race). Keeping the bubble
  // for it printed the same text twice: the sent bubble plus the queue row pi created.
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );
  assert.equal(sendSource.match(/if \(queuedAck\?\.queued\) dropOptimisticUserMessage\(\);/g)?.length, 2);
  const dropStart = sendSource.indexOf("const dropOptimisticUserMessage = () => {");
  // Bound the slice by the next const after the helper (the better one, the
  // compaction branch has its own earlier `piImages`).
  const dropSource = sendSource.slice(dropStart, sendSource.indexOf("const piImages", dropStart));
  // The dropped bubble leaves no ref behind: a later delivery of the same text must render.
  assert.match(dropSource, /optimisticUserMessageKeyRef\.current = null;/);
  assert.match(dropSource, /optimisticUserMessageRef\.current = null;/);
  assert.match(dropSource, /optimisticBubblePendingRef\.current = false;/);
});

test("an adopted backend's readiness agent_start does not claim a run (no stuck 'Waiting for model')", async () => {
  // qoder ACP adopt emits agent_start{resumed:true} when the wrapper replay ends. Treating it
  // as a real run start set the phase to waiting_model with nothing running — the chip stayed
  // for minutes (observed 1m01s, 2026-11-23). The handler must keep the stream and claim nothing.
  const { readFile } = await import("node:fs/promises");
  // The source blob is stored with CRLF (no .gitattributes); normalize so the
  // \n-based assertions below match on every platform's checkout.
  const source = (await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const branch = source.slice(source.indexOf('case "agent_start":'), source.indexOf('case "model_select":'));
  assert.match(branch, /resumed\?: unknown/);
  assert.match(branch, /if \(\(event as \{ resumed\?: unknown \}\)\.resumed === true\) \{\n\s+cancelEventStreamGrace\(\);\n\s+break;\n\s+\}/);
  const guardEnd = branch.indexOf("markPromptLanded();");
  assert.ok(guardEnd > 0, "the guard must precede the run-start bookkeeping");
  assert.ok(branch.indexOf("resumed") < guardEnd);
});

test("running reconciliation covers the idle→busy direction: frame-driven adoption, no idle polling", () => {
  // Root cause: reconcileAgentState quit on `!agentRunningRef.current`, so a view
  // that settled early (early agent_settled, a connected frame sampled in a
  // teardown gap, a queue/retry continuation) never adopted the server's real run.
  // The opposite direction must stay event-driven: no ticker may run while idle
  // (project rule: no polling for waiting/refresh).
  const reconcileFn = source.slice(
    source.indexOf("const reconcileAgentState = useCallback"),
    source.indexOf("// Recovery net for missed SSE events"),
  );
  assert.match(reconcileFn, /const locallyRunning = agentRunningRef\.current;/);
  assert.match(reconcileFn, /if \(!locallyRunning\) \{[\s\S]*?void maintainEventsConnected\(sid\);/);
  assert.match(reconcileFn, /if \(busy && state\)/);
  assert.match(reconcileFn, /agentRunningRef\.current = true;/);

  // The running→idle ticker still exists only while running.
  const effect = source.slice(
    source.indexOf("// Recovery net for missed SSE events"),
    source.indexOf("// The connection layer's onTrouble"),
  );
  assert.match(effect, /useEffect\(\(\) => \{\s*if \(!agentRunning\) return;/);
  assert.match(effect, /setInterval\(reconcile, AGENT_STATE_RECONCILE_MS\)/);

  // Idle→busy rides the server's running-set frame (authoritative, change-driven).
  assert.match(effect, /subscribeRunningEvents\(\(kind, data\) => \{/);
  assert.match(effect, /if \(!sid \|\| agentRunningRef\.current\) return;/);
  assert.match(effect, /data\.runningSessionIds\.includes\(sid\)/);
  assert.match(effect, /void reconcileAgentState\(sid\);/);
  assert.doesNotMatch(effect, /setInterval\([^)]*reconcileAgentState/);
});

test("dormant-session preference picks are held until a real start (no toolbar click spawns an agent)", () => {
  const slice = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
  const modelsSlice = (start, end) => modelsSource.slice(modelsSource.indexOf(start), modelsSource.indexOf(end));
  const modelSource = modelsSlice("const handleModelChange = useCallback", "const applyModelsResponse = useCallback");
  const thinkingSource = modelsSlice("const handleThinkingLevelChange = useCallback", "const handleSetDefaultThinkingLevel = useCallback");
  const toolsSource = slice("const handleToolPresetChange = useCallback", "const scrollToMessage = useCallback");
  const permissionSource = slice("const switchPermissionMode = useCallback", "switchPermissionModeRef.current = switchPermissionMode");
  const sendSource = slice("  const handleSend = useCallback", "  const executeBash = useCallback");

  // The deferral machinery: last command of a type wins, flush applies them in order.
  assert.match(source, /const deferControlCommand = useCallback/);
  assert.match(source, /const flushPendingControls = useCallback/);
  assert.match(source, /pendingControlsRef\.current\.get\(sid\)\?\.size/);

  // Every preference control checks the dormant state before it posts a command.
  assert.match(modelSource, /deferControlCommand\(sid, \{ type: "set_model"/);
  assert.match(thinkingSource, /deferControlCommand\(sid, \{ type: "set_thinking_level", level \}\)/);
  assert.match(toolsSource, /deferControlCommand\(sid, \{ type: "set_tools"/);
  assert.match(permissionSource, /deferControlCommand\(sid, \{ type: "set_permission_mode"/);

  // A model pick on the welcome page no longer creates a session just to store it
  // (ensuringNewSessionRef only awaits an in-flight creation).
  assert.doesNotMatch(modelSource, /await ensureNewSession\(/);

  // The real send applies held picks before the prompt, so the turn runs with them.
  assert.match(sendSource, /const activeSid = await flushPendingControls\(session\.id\);/);
  assert.match(sendSource, /const activeSid = await flushPendingControls\(sid\);/);
});
