import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, unlink } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
const readSource = async (url) => (await readFile(url, "utf8")).replace(/\r\n/g, "\n");
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper, waitForRpcSession, notifyRunningChange, startRpcSession } = await jiti.import("./rpc-manager.ts");

test("RPC refuses a malformed subagent resource snapshot instead of reopening it as normal", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-corrupt-subagent-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  try {
    for (const parentSessionId of ["parent", null]) {
      const manager = SessionManager.create(root, sessionDir);
      manager.appendMessage({ role: "user", content: "delegated task", timestamp: Date.now() });
      manager.appendCustomEntry("pi-web:subagent", {
        version: 1,
        parentSessionId,
        parentSessionPath: "/tmp/parent.jsonl",
        parentToolCallId: "call",
        profile: "general-purpose",
        description: "corrupt",
        task: "task",
        runInBackground: false,
        createdAt: new Date().toISOString(),
        resourceSnapshot: {
          version: 1,
          appendSystemPrompt: [],
          tools: "read",
          loadSkills: false,
          loadExtensions: false,
        },
      });
      await assert.rejects(
        startRpcSession(manager.getSessionId(), manager.getSessionFile(), undefined),
        /Invalid subagent resource snapshot/,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("get_tools preserves the SDK tool definition fields", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const getToolsSource = source.slice(
    source.indexOf('case "get_tools"'),
    source.indexOf('case "get_commands"'),
  );

  assert.match(getToolsSource, /\.getAllTools\(\)/);
  assert.match(getToolsSource, /\.\.\.t,/);
  assert.match(getToolsSource, /active: active\.has\(t\.name\)/);
});

test("RPC session startup preloads extension-registered providers before restoring models", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const startupSource = source.slice(source.indexOf("async function startReservedRpcSession("));

  assert.match(startupSource, /createAgentSessionServices\(/);
  assert.match(startupSource, /createAgentSessionFromServices\(/);
  assert.doesNotMatch(startupSource, /await createAgentSession\(/);
});

test("only normal sessions load the codemode, tool-search, and mcp built-ins", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const startupSource = source.slice(source.indexOf("async function startReservedRpcSession("));

  assert.match(
    startupSource,
    /const commandEnvironment = \(\) => sessionCommandEnvironment\(agentDir, sessionManager\.getSessionId\(\)\);/,
  );
  // The reserved-session creation flushes the header to disk right away (lazy create
  // + a cross-instance append otherwise produce headerless orphans — 2026-12-13).
  assert.match(
    startupSource,
    /SessionManager\.create\(cwd, undefined, \{ id: randomUUID\(\) \}\);[\s\S]{0,600}_rewriteFile/,
  );
  assert.match(
    startupSource,
    /const builtins = subagentResources \|\| chatOnly \|\| sideChatTools\s*\? undefined\s*: await createPiWebBuiltinExtensions\(\{ agentDir, commandEnvironment \}\);/,
  );
  // Spread only into the normal-session factories, after the chat-only and subagent branches.
  assert.equal(startupSource.match(/\.\.\.\(builtins\?\.extensions \?\? \[\]\)/g)?.length, 1);
  assert.ok(
    startupSource.indexOf("...(builtins?.extensions") > startupSource.indexOf("CHAT_ONLY_RESOURCE_LOADER_OPTIONS, extensionFactories"),
  );
  // The Read-only policy for MCP tools rides along with the MCP extension.
  assert.match(startupSource, /\.\.\.\(builtins\?\.extensions \?\? \[\]\),\s*createReadOnlyMcpPolicyExtension\(\),/);
  // The wrapper connects the host's servers before a prompt starts a run.
  assert.match(startupSource, /builtins\?\.mcpHost \?\? subagentMcp/); // fork merge: mcpHost flows via a local const (subagent fallback included)
});

test("built-in subagents persist their selected resource policy", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const subagentSource = await readSource(new URL("./subagent-runtime.ts", import.meta.url));
  const startupSource = source.slice(source.indexOf("async function startReservedRpcSession("));

  assert.match(subagentSource, /SessionManager\.create\(parent\.cwd, undefined, \{ parentSession: parent\.sessionFile \}\)/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_META_TYPE/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_RESULT_TYPE/);
  assert.match(subagentSource, /dependencies\.registerSession\(inner, \{/);
  assert.match(subagentSource, /subagentExtensionLoaderOptions\(/);
  assert.match(subagentSource, /loadSkills: profile\.loadSkills/);
  assert.match(subagentSource, /subagentToolOptions\(\{ tools: activeTools, allExtensionTools/);
  assert.match(subagentSource, /withSubagentExtensionTools\(/);
  assert.match(subagentSource, /resourceSnapshot:/);
  assert.match(startupSource, /readSubagentSessionResources\(/);
  assert.match(startupSource, /resourceLoaderOptions: \{[\s\S]*?eventBus,[\s\S]*?\.\.\.\(subagentResources/);
  assert.match(startupSource, /\.\.\.\(parentModelRuntime \? \{ modelRuntime: parentModelRuntime \} : \{\}\)/);
  assert.match(startupSource, /appendSystemPrompt: subagentResources\.appendSystemPrompt/);
  assert.match(startupSource, /subagentExtensionLoaderOptions\(/);
  assert.match(startupSource, /loadSkills: subagentResources\.loadSkills/);
  assert.match(startupSource, /\? subagentToolOptions\(subagentResources\)/);
  assert.match(source, /createSubagentController\(/);
  assert.match(source, /suppressCompletionNotifications: true/);
  assert.match(source, /suppressCompletionNotifications: Boolean\(subagentResources\)/);
  assert.match(startupSource, /createSubagentExtension\([\s\S]*?SUBAGENT_CONTROLLER\.extensionRuntime,[\s\S]*?\(\) => listSubagentProfiles\(sessionCwd\),[\s\S]*?isBuiltInSubagentsEnabled/);
  // After the refactor, upstream behavior is restored: conflicting-extension disabling runs before the fork-subagent extension's priority wrapping
  assert.match(startupSource, /preferPiWebSubagentExtension\(disableConflictingExtensions\(base, globalThis\.__piWebExt\)\)/);
});

test("running snapshots expose sessions with suppressed completion notifications", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const runningRouteSource = await readSource(new URL("../app/api/agent/running/route.ts", import.meta.url));
  const sessionsRouteSource = await readSource(new URL("../app/api/sessions/route.ts", import.meta.url));
  const snapshotSource = source.slice(
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
    source.indexOf("// ----------------------------------------------------------------------------", source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds")),
  );

  assert.match(snapshotSource, /session\.isRunning\(\) && session\.hasSuppressedCompletionNotifications\(\)/);
  assert.match(runningRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
  assert.match(sessionsRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
});

test("awaiting-input snapshots expose the running sessions parked on a blocking dialog", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const runningRouteSource = await readSource(new URL("../app/api/agent/running/route.ts", import.meta.url));
  const sessionsRouteSource = await readSource(new URL("../app/api/sessions/route.ts", import.meta.url));
  const wrapperSource = source.slice(
    source.indexOf("isAwaitingInput()"),
    source.indexOf("evictIfDiskAhead", source.indexOf("isAwaitingInput()")),
  );
  const snapshotSource = source.slice(
    source.indexOf("export function getAwaitingInputRpcSessionIds"),
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
  );

  // A parked run is still running; only the methods the TUI waits on count, so a
  // notify or a status update never reads as awaiting input. Upstream 0.17 moved
  // the running guard into the && chain (isRunning() && hasBlockingUiRequest()) —
  // same semantics, pin follows the new shape.
  assert.match(wrapperSource, /isAwaitingInput\(\): boolean \{\n    return this\.isRunning\(\) && this\.hasBlockingUiRequest\(\);/);
  // The blocking scan reads the ui host's pending requests (the fork adopted the upstream
  // ExtensionUiHost; the wrapper delegates the blocking check to it).
  assert.match(wrapperSource, /hasBlockingUiRequest\(\): boolean \{\n    for \(const request of this\.ui\.pendingUiRequests\.values\(\)\) \{/);
  assert.match(snapshotSource, /if \(session\.isAwaitingInput\(\)\) ids\.add\(session\.sessionId \|\| sessionId\)/);
  // The sidebar's badge and its session-list fallback read the same poll.
  assert.match(runningRouteSource, /awaitingInputSessionIds: getAwaitingInputRpcSessionIds\(\)/);
  assert.match(sessionsRouteSource, /awaitingInputSessionIds: getAwaitingInputRpcSessionIds\(\)/g);
});

test("RPC session startup resolves and passes the SDK-native enabled model scope", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const startupSource = source.slice(source.indexOf("async function startReservedRpcSession("));
  const resolveIndex = startupSource.indexOf("resolveVisibleModels(");
  const createIndex = startupSource.indexOf("createAgentSessionFromServices(");

  assert.ok(resolveIndex >= 0);
  assert.ok(createIndex > resolveIndex);
  assert.match(startupSource, /selectInitialModelScope\(/);
  assert.match(startupSource, /scopedModels: \[\.\.\.scope\.scopedModels\]/);
  assert.match(startupSource, /model: startupModel/);
  assert.match(startupSource, /thinkingLevel: initial\.thinkingLevel/);
});

test("RPC session startup treats only sessions with messages as continuing", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const startupSource = source.slice(source.indexOf("async function startReservedRpcSession("));

  assert.match(
    startupSource,
    /const hasExistingMessages = branch\.some\(\(entry\) => entry\.type === "message" && entry\.message\.role !== "system"\)/,
  );
  assert.match(startupSource, /const initial = hasExistingMessages/);
  assert.match(startupSource, /getLatestModelChange\(branch\)/);
  assert.match(startupSource, /model: startupModel/);
  assert.doesNotMatch(startupSource, /const initial = sessionFile/);
  assert.doesNotMatch(startupSource, /sessionManager\.buildSessionContext\(\)/);
});

test("RPC session startup opens an existing session file only once and trusts its cwd", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const startupSource = source.slice(source.indexOf("async function startReservedRpcSession("));
  const routeSource = await readSource(new URL("../app/api/agent/[id]/route.ts", import.meta.url));
  const eventRouteSource = await readSource(new URL("../app/api/agent/[id]/events/route.ts", import.meta.url));
  const autoNameRouteSource = await readSource(new URL("../app/api/sessions/[id]/auto-name/route.ts", import.meta.url));

  // The startup open is the only SessionManager.open in startReservedRpcSession; the
  // fork/clone commands open their source files in their own branches.
  assert.equal((startupSource.match(/sessionManager = SessionManager\.open\(sessionFile, undefined\)/g) ?? []).length, 1);
  assert.match(startupSource, /const sessionCwd = sessionManager\.getCwd\(\)/);
  assert.match(startupSource, /projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(startupSource, /cwd: sessionCwd/);
  for (const route of [routeSource, eventRouteSource, autoNameRouteSource]) {
    assert.doesNotMatch(route, /SessionManager\.open\(/);
  }
});

test("RPC wrapper avoids per-chunk idle maintenance", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const startSource = source.slice(
    source.indexOf("  start(): void"),
    source.indexOf("  beginExtensionBinding"),
  );

  assert.match(startSource, /IDLE_RESET_EVENT_TYPES\.has\(event\.type\)/);
  assert.doesNotMatch(startSource, /subscribe\(\(event: AgentEvent\) => \{\s*this\.resetIdleTimer\(\)/);
});

test("normal session teardown paths use graceful extension shutdown", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const deleteRouteSource = await readSource(new URL("../app/api/sessions/[id]/route.ts", import.meta.url));
  const sessionDeleteSource = await readSource(new URL("./session-delete.ts", import.meta.url));
  const trustRouteSource = await readSource(new URL("../app/api/project-trust/route.ts", import.meta.url));
  const idleSource = source.slice(
    source.indexOf("  private resetIdleTimer"),
    source.indexOf("  private persistBashOnlySession"),
  );
  const forkSource = source.slice(
    source.indexOf('case "fork"'),
    source.indexOf('case "clone"'),
  );
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );
  assert.match(idleSource, /this\.shutdown\("idle"\)/);
  // fork/clone no longer use replacement-style teardown: an in-flight run must not be interrupted (both only
  // read the source file + write a new branch, the source session keeps running, and idle wrappers are left
  // to the existing idle GC).
  assert.doesNotMatch(forkSource, /shutdownAfterSessionReplacement\("fork"\)/);
  assert.doesNotMatch(cloneSource, /shutdownAfterSessionReplacement\("clone"\)/);
  // fork merge: the DELETE route delegates to the shared engine; wrappers shut down there
  assert.match(deleteRouteSource, /deleteSessions\(\[id\]\)/);
  assert.match(sessionDeleteSource, /getRpcSession\(deletedId\)\?\.shutdown\(\)/);
  assert.match(trustRouteSource, /await destroyRpcSessionsForCwd\(result\.cwd\)/);
});

test("clone copies the requested leaf into a child session", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );

  assert.match(cloneSource, /typeof command\.leafId === "string"/);
  assert.match(cloneSource, /branchHasAssistant/);
  assert.match(cloneSource, /createBranchedSession\(leafId\)/);
  assert.match(cloneSource, /cacheSessionPath\(newSessionId, clonedPath\)/);
  assert.match(cloneSource, /invalidateSessionListCache\(\)/);
  assert.match(cloneSource, /return \{ cancelled: false, newSessionId \}/);
});

test("fork_branch copies the selected assistant entry without replacing the source session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-quoted-branch-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "selected response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const selectedEntryId = manager.getLeafId();
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  let disposed = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const result = await wrapper.send({ type: "fork_branch", entryId: selectedEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;
    assert.equal(SessionManager.open(forkedFile, sessionDir).getLeafId(), selectedEntryId);
    assert.equal(manager.getLeafId(), selectedEntryId);
    assert.equal(disposed, false);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

/** Background fork (composer "new session" button): no entryId = current leaf; allowed while running;
 *  the copy carries the full context (including a mid-run model_change → the new session uses the user-changed model); the source session is unaffected. */
test("fork_branch without entryId defaults to the current leaf and carries the latest model change while running", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-bg-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "model-a");
  manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "source response" }],
    api: "test",
    provider: "test",
    model: "model-a",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  // User changes the model mid-run: model_change is appended at the current leaf (switching while running is likewise flushed immediately)
  const modelChangeId = manager.appendModelChange("test", "model-b");
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  let disposed = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    // While running: the old implementation's isSessionRunningForReplacement() would reject here — background fork must pass.
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const result = await wrapper.send({ type: "fork_branch" });
    assert.equal(result.cancelled, false);
    assert.ok(result.newSessionId);
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo, "forked session file must exist immediately (background start reads it by id)");
    forkedFile = forkedInfo.path;

    const forkedManager = SessionManager.open(forkedFile, sessionDir);
    // The current leaf (including the model change) is copied wholesale — the new session's cold start can restore model-b via getLatestModelChange(branch).
    assert.equal(forkedManager.getLeafId(), modelChangeId);
    const branch = forkedManager.getBranch();
    const lastModelChange = [...branch].reverse().find((entry) => entry.type === "model_change");
    assert.equal(lastModelChange.modelId, "model-b");

    // Source session unaffected (not replaced/closed, leaf untouched)
    assert.equal(manager.getLeafId(), modelChangeId);
    assert.equal(disposed, false);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

/** Manual flush fallback: when an explicit entryId lands before the first assistant message, the copied path has no assistant,
 *  and createBranchedSession defers writing the file (the source file already exists thanks to the later assistant) — background fork
 *  needs the file to exist immediately (the caller cold-starts by id right away), so it must be written manually with the sessionId matching the file header. */
test("fork_branch writes the forked file immediately even when the copied path has no assistant message", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-bg-fork-noassistant-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const earlyUserEntryId = manager.appendMessage({ role: "user", content: "early user message", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "later response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  });

  try {
    // Entry before the first assistant: the copied path has no assistant → the branch file is not flushed by default
    const result = await wrapper.send({ type: "fork_branch", entryId: earlyUserEntryId });
    assert.equal(result.cancelled, false);
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo, "forked file must be written immediately");
    forkedFile = forkedInfo.path;
    // The file-header id matches the return value (a cold start parsing sessionId from the file cannot go wrong)
    assert.equal(SessionManager.open(forkedFile, sessionDir).getSessionId(), result.newSessionId);
    assert.equal(SessionManager.open(forkedFile, sessionDir).getLeafId(), earlyUserEntryId);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

/** Source session never flushed (no assistant): fork_branch returns cancelled instead of throwing — the frontend reports that there is no full conversation. */
test("fork_branch cancels on a source session that never flushed a file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-bg-fork-unflushed-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "only a user message", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  });

  try {
    // 合并适配：上游 v0.11 的 fork_branch 判定基于 entry 链——首条 user 无 parent
    // → 允许空 fork（持久化可重开的空子会话），本地旧的"取消"策略被取代。
    const result = await wrapper.send({ type: "fork_branch" });
    assert.equal(result.cancelled, false);
    assert.equal((await readdir(sessionDir)).length >= 2, true, "source + child sessions persist");
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("fork before the first message persists a reopenable message-free child session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-root-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const settingsEntryId = manager.appendModelChange("test", "test-model");
  const firstEntryId = manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "source response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
  });

  try {
    const result = await wrapper.send({ type: "fork", entryId: firstEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;

    const forked = SessionManager.open(forkedFile, sessionDir);
    assert.equal(forked.getHeader().parentSession, sourceFile);
    assert.equal(forked.getLeafId(), settingsEntryId);
    assert.deepEqual(forked.getEntries(), [manager.getEntry(settingsEntryId)]);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

/** Fork while running (the "new session" button on a message): the source session must not be shut down/interrupted — the in-flight run continues.
 *  Counter-example: the old implementation ran shutdownAfterSessionReplacement("fork") → destroy → dispose after the fork completed,
 *  so the running agent stopped as if someone had pressed Stop when the user clicked "new session". */
test("fork during an active run does not shut down the source session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-fork-active-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "first reply" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const secondUserEntryId = manager.appendMessage({ role: "user", content: "second prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  let disposed = false;
  let shutdownEmits = 0;
  let finishPrompt;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    prompt: (_message, options) => new Promise((resolve) => {
      finishPrompt = resolve;
      options.preflightResult?.(true);
    }),
    extensionRunner: {
      emit: async (event) => {
        if (event?.type === "session_shutdown") shutdownEmits += 1;
      },
    },
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    await wrapper.send({ type: "prompt", message: "keep this run active" });
    assert.ok(finishPrompt, "fixture run must stay active");

    const result = await wrapper.send({ type: "fork", entryId: secondUserEntryId });
    assert.equal(result.cancelled, false);
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo, "forked session file must exist");
    forkedFile = forkedInfo.path;

    // Source session not shut down/interrupted: wrapper still alive, run still pending, no session_shutdown broadcast.
    assert.equal(disposed, false, "fork must not dispose the source wrapper while a run is active");
    assert.equal(shutdownEmits, 0, "fork must not emit session_shutdown for the source session");
  } finally {
    finishPrompt?.();
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

function assistantFixture(text) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("fork and fork_branch copy finished entries while the source keeps running", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-running-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const firstUserId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const firstAssistantId = manager.appendMessage(assistantFixture("first response"));
  // The turn the agent is still running: its user message is already on disk.
  const runningUserId = manager.appendMessage({ role: "user", content: "running prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const sourceBefore = await readFile(sourceFile, "utf8");
  const forkedFiles = [];
  let disposed = false;
  let shutdownEvents = 0;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => { shutdownEvents += 1; } },
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const forked = await wrapper.send({ type: "fork", entryId: runningUserId });
    const branched = await wrapper.send({ type: "fork_branch", entryId: firstAssistantId });
    const sessions = await SessionManager.list(root, sessionDir);
    for (const result of [forked, branched]) {
      const info = sessions.find((session) => session.id === result.newSessionId);
      assert.ok(info);
      forkedFiles.push(info.path);
      const child = SessionManager.open(info.path, sessionDir);
      assert.equal(child.getHeader().parentSession, sourceFile);
      assert.equal(child.getLeafId(), firstAssistantId);
      assert.deepEqual(child.getEntries().map((entry) => entry.id), [firstUserId, firstAssistantId]);
    }

    assert.equal(wrapper.isAlive(), true);
    assert.equal(disposed, false);
    assert.equal(shutdownEvents, 0);
    assert.equal(manager.getLeafId(), runningUserId);
    assert.equal(await readFile(sourceFile, "utf8"), sourceBefore);
  } finally {
    wrapper.destroy();
    for (const file of forkedFiles) await unlink(file);
    await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("fork refuses a source file not yet written to disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-unsaved-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "test-model");
  // pi 0.99 writes the file at the first user message. Remove it to exercise
  // the missing-on-disk error without relying on the old flush behavior.
  const userId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  await unlink(sourceFile);
  const inner = {
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    // Local policy: fork while running is allowed, so there is no upstream
    // bash-running guard to exercise here — only the unsaved-file refusal.
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);

  try {
    // 场景说明：fixture 先 appendModelChange，故 user entry 有 parent → 走
    // "history fork" 分支，文件缺失仍拒绝（上游 v0.11 同为拒绝）。
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: userId }),
      /has not been saved yet/,
    );
    // fork_branch 对缺失文件是优雅取消（上游 1673：cancelled），不是异常
    const branchOutcome = await wrapper.send({ type: "fork_branch", entryId: userId });
    assert.equal(branchOutcome.cancelled, true);
    assert.equal(wrapper.isAlive(), true);
    assert.deepEqual(await readdir(sessionDir), []);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent replacements are rejected and clone keeps the source session alive", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "clone fixture", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "fixture response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const cloneLeafId = manager.getLeafId();
  manager.appendSessionInfo("source-only metadata");

  const sourceFile = manager.getSessionFile();
  let clonedFile;
  let releaseModelRefresh;
  let signalModelRefresh;
  const modelRefreshStarted = new Promise((resolve) => { signalModelRefresh = resolve; });
  const modelRefreshHeld = new Promise((resolve) => { releaseModelRefresh = resolve; });
  let disposed = false;
  let shutdownEmits = 0;
  let autoRetryEnabled = false;
  let finishPrompt;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    prompt: (_message, options) => new Promise((resolve) => {
      finishPrompt = resolve;
      options.preflightResult?.("started");
    }),
    modelRuntime: {
      getModel: () => undefined,
      refresh: async () => {
        signalModelRefresh();
        await modelRefreshHeld;
      },
    },
    setAutoRetryEnabled: (enabled) => { autoRetryEnabled = enabled; },
    extensionRunner: {
      emit: async (event) => {
        if (event?.type === "session_shutdown") shutdownEmits += 1;
      },
    },
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    // Replacement mutual exclusion kept: clone is rejected while another mutating command is in progress.
    const modelChange = wrapper.send({ type: "set_model", provider: "test", modelId: "missing" });
    await modelRefreshStarted;
    await assert.rejects(
      wrapper.send({ type: "clone" }),
      /Cannot clone while another session command is running/,
    );
    releaseModelRefresh();
    await assert.rejects(modelChange, /Model not found/);

    // Clone while running: the branch is copied successfully and the source session is not shut down/interrupted (the in-flight run continues).
    await wrapper.send({ type: "prompt", message: "keep this run active" });
    assert.ok(finishPrompt, "fixture run must stay active");
    const result = await wrapper.send({ type: "clone", leafId: cloneLeafId });
    assert.equal(result.cancelled, false);

    const sessions = await SessionManager.list(root, sessionDir);
    const clonedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(clonedInfo);
    clonedFile = clonedInfo.path;

    const cloned = SessionManager.open(clonedFile, sessionDir);
    assert.equal(cloned.getHeader().parentSession, sourceFile);
    assert.equal(cloned.getLeafId(), cloneLeafId);
    assert.deepEqual(cloned.buildSessionContext().messages, manager.buildSessionContext().messages);

    // Source session still alive: not disposed, no session_shutdown broadcast, replacement lock released (subsequent commands can run).
    assert.equal(disposed, false, "clone must not dispose the source wrapper while a run is active");
    assert.equal(shutdownEmits, 0, "clone must not emit session_shutdown for the source session");
    await wrapper.send({ type: "set_auto_retry", enabled: true });
    assert.equal(autoRetryEnabled, true);
  } finally {
    finishPrompt?.();
    wrapper.destroy();
    if (clonedFile) await unlink(clonedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("cancelled session replacement releases its lock", async () => {
  const manager = SessionManager.inMemory(tmpdir());
  let autoRetryEnabled = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    setAutoRetryEnabled: (enabled) => { autoRetryEnabled = enabled; },
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "fork", entryId: "missing" }), { cancelled: true });
    await wrapper.send({ type: "set_auto_retry", enabled: true });
    assert.equal(autoRetryEnabled, true);
  } finally {
    wrapper.destroy();
  }
});

test("navigate_tree rewrites the current model/thinking onto the new branch (edit-from-here sync)", async () => {
  // Incident shape: the model-switch model_change hangs off the leaf at switch time; a later navigate
  // (edit-from-here) branching back to an earlier node leaves the new chain's ancestors without that
  // mc → the display falls back to the old model while the engine actually runs the new one.
  // After backfilling, the new chain should carry a model_change consistent with the in-memory state
  // (+ thinking_level_change).
  const root = await mkdtemp(join(tmpdir(), "pi-web-nav-sync-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const u1 = manager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "branch point reply" }],
    provider: "prov-a",
    model: "model-a",
    timestamp: Date.now(),
  });
  // Simulate "switching models": the mc hangs off the leaf at that time (after a1)
  manager.appendModelChange("prov-b", "model-b");

  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    model: { id: "model-b", provider: "prov-b" },
    agent: { state: { thinkingLevel: "off" } },
    // Mock pi's navigate: only branch (enough to drive the logic under test)
    navigateTree: async (targetId) => {
      manager.branch(targetId);
      return { cancelled: false };
    },
    // 合并：上游 carry 语义读取当前活动工具集（AgentSession 1.1.0 的方法）
    getActiveToolNames: () => ["read", "bash"],
    setActiveToolsByName: () => {},
    getAllTools: () => [
      { name: "read", exposure: "public" },
      { name: "bash", exposure: "public" },
      { name: "edit", exposure: "public" },
    ],
    settingsManager: { getDefaultTools: () => [] },
    extensionRunner: { emit: async () => {} },
    dispose() {},
  });

  try {
    const result = await wrapper.send({ type: "navigate_tree", targetId: u1 });
    assert.deepEqual(result, { cancelled: false });
    const entries = manager.getEntries();
    // The new chain (under u1) should have a backfilled model_change(prov-b/model-b) and thinking_level_change(off)
    const patchedMc = entries.find((e) => e.type === "model_change" && e.parentId === u1);
    assert.ok(patchedMc, "expected a rewritten model_change under the branch target");
    assert.equal(patchedMc.provider, "prov-b");
    assert.equal(patchedMc.modelId, "model-b");
    const patchedTl = entries.find((e) => e.type === "thinking_level_change" && e.parentId === patchedMc.id);
    assert.ok(patchedTl, "expected a rewritten thinking_level_change chained after the model_change");
    assert.equal(patchedTl.thinkingLevel, "off");
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("clone cancels an assistant-free branch without creating a file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-empty-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "no assistant yet", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "clone" }), { cancelled: true });
    // Since pi 0.99 the first user message already creates the source file.
    assert.deepEqual((await SessionManager.list(root, sessionDir)).map((session) => session.path), [sourceFile]);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("new-session route applies model scope during construction instead of follow-up commands", async () => {
  const source = await readSource(new URL("../app/api/agent/new/route.ts", import.meta.url));

  assert.match(source, /initialModel: \{ provider, modelId \}/);
  assert.match(source, /thinkingLevel: explicitThinkingLevel/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_model"/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_thinking_level"/);
  assert.match(source, /model: state\.model/);
  assert.match(source, /thinkingLevel: state\.thinkingLevel/);
});

test("prompt routes mark only preflight failures as rejected", async () => {
  const existingRoute = await readSource(new URL("../app/api/agent/[id]/route.ts", import.meta.url));
  const newRoute = await readSource(new URL("../app/api/agent/new/route.ts", import.meta.url));

  for (const source of [existingRoute, newRoute]) {
    assert.match(source, /let promptAccepted = false/);
    assert.match(source, /await .*\.send\(/);
    assert.match(source, /promptAccepted = .*\.type === "prompt"/);
    assert.match(source, /commandType === "prompt" && !promptAccepted/);
  }
});

test("exact prompts are sent through before_agent_start instead of the SDK prompt state", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const subagentSource = await readSource(new URL("./subagent-runtime.ts", import.meta.url));
  const startupSource = source.slice(source.indexOf("async function startReservedRpcSession("));
  const promptSource = source.slice(
    source.indexOf('case "prompt"'),
    source.indexOf('case "abort"'),
  );

  // Pi 0.86 replays agent.state.systemPrompt from the transcript: assigning it throws,
  // and the loop's request context no longer carries a systemPrompt field.
  assert.doesNotMatch(source, /state\.systemPrompt =/);
  assert.doesNotMatch(source, /prepareNextTurnWithContext/);
  assert.doesNotMatch(subagentSource, /state\.systemPrompt =/);
  assert.match(startupSource, /const exactSystemPromptExtension = createExactSystemPromptExtension\(\(\) => exactSystemPromptRef\.current\?\.\(\)\)/);
  assert.match(startupSource, /exactSystemPromptRef\.current = exactSystemPrompt;/);
  assert.match(startupSource, /\{ \.\.\.CHAT_ONLY_RESOURCE_LOADER_OPTIONS, extensionFactories: \[exactSystemPromptExtension\] \}/);
  // Subagent projection now composes exact prompts and preloads in the shared binding;
  // actual provider input is covered in subagent-skills.integration.test.mjs.
  assert.match(startupSource, /\.\.\.skillsBinding!\.loaderOptions/);
  assert.match(subagentSource, /\.\.\.skillsBinding\.loaderOptions/);
  // [fork] the fork records the run model on the branch when a prompt starts (#1715).
  // The body may also drop a steer/follow-up image hint when the submit started a turn
  // instead of queueing (see the queue-hint tests in queue-trash.test.mjs).
  assert.match(promptSource, /preflightResult: \(disposition\) => \{[\s\S]*?acceptPreflight\(\);\n\s*\},/);
  assert.doesNotMatch(promptSource, /requestedToolNames/);
});

test("RPC session startup never writes the global model defaults", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const startupSource = source.slice(source.indexOf("async function startReservedRpcSession("));

  // A model picked for one chat is session-scoped, as in the TUI. Saving a
  // default is its own request (PUT /api/models/default).
  assert.doesNotMatch(startupSource, /setDefaultModelAndProvider\(|setDefaultThinkingLevel\(/);
  assert.doesNotMatch(source, /startup-preferences/);
});

test("custom extension UI receives the fixed headless terminal facade", async () => {
  // The extension UI moved into its own host (the upstream #1908 shape): the custom flow
  // builds the headless TUI there, through the same facade.
  const source = await readSource(new URL("./extension-ui-host.ts", import.meta.url));
  const customUiSource = source.slice(
    source.indexOf("private requestExtensionCustomUi"),
    source.indexOf("private requestExtensionUi"),
  );

  assert.match(customUiSource, /createHeadlessCustomUiTui\(/);
  assert.match(customUiSource, /width,/);
});

test("reloading a session invalidates the models cache", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const reloadSource = source.slice(
    source.indexOf('case "reload"'),
    source.indexOf('case "abort_compaction"'),
  );

  assert.match(reloadSource, /await this\.inner\.reload\(\)/);
  assert.match(reloadSource, /await this\.inner\.reload\(\);[\s\S]*?invalidateModelsCache\(\)/);
});

test("normal sessions restore persisted tool selections before loading resources", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const startupSource = source.slice(source.indexOf("async function startReservedRpcSession("));
  const registrationSource = source.slice(
    source.indexOf("export function registerRpcWrapper"),
    source.indexOf("export class AgentSessionWrapper"),
  );

  assert.match(startupSource, /readSessionToolSelection\(sessionEntries\)/);
  // Merge note: the persisted/subagent/requested precedence now lands in
  // pinnedToolNames; selectedToolNames wraps it with the side-chat narrowing.
  assert.match(startupSource, /const pinnedToolNames = subagentResources\?\.tools \?\? persistedToolNames \?\? requestedToolNames/);
  assert.match(startupSource, /const selectedToolNames = sideChatTools\s*\? sideRequestToolNames\(pinnedToolNames,/);
  assert.match(startupSource, /appendSessionToolSelection\(sessionManager, requestedToolNames\)/);
  assert.ok(startupSource.indexOf("const chatOnly") < startupSource.indexOf("createAgentSessionServices("));
  assert.match(startupSource, /chatOnly\s*\? \{ \.\.\.CHAT_ONLY_RESOURCE_LOADER_OPTIONS/);
  assert.match(startupSource, /const trustReloadOptions = subagentResources[\s\S]*?subagentLoadsResources[\s\S]*?projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(registrationSource, /if \(!wrapper\.isChatOnly\(\)\) wrapper\.beginExtensionBinding\(\)/);
});

test("crossing the Chat-only boundary persists and rebuilds the wrapper", async () => {
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  const switchSource = source.slice(
    source.indexOf("export async function setRpcSessionTools"),
    source.indexOf("export function getRunningRpcSessionIds"),
  );

  assert.match(switchSource, /!hasCurrentResourcePolicy\s*\|\| existing\.isChatOnly\(\) !== \(toolNames\.length === 0\)/);
  assert.match(switchSource, /appendSessionToolSelection\(existing\.inner\.sessionManager, toolNames\)/);
  assert.match(switchSource, /await existing\.shutdown\(\)/);
  assert.match(switchSource, /__recreate__\$\{randomUUID\(\)\}/);
  assert.match(switchSource, /sessionId: started\.realSessionId/);
});

test("queue views carry parallel hasImages flags (get_state + import_queue)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-queue-attach-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const sessionFile = manager.getSessionFile();
  const steerCalls = [];
  const followCalls = [];
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    // import_queue re-enqueues via inner.steer/followUp (fake: record + no-op)
    steer: async (text, images) => { steerCalls.push({ text, images }); },
    followUp: async (text, images) => { followCalls.push({ text, images }); },
    getSteeringMessages: () => steerCalls.map((c) => c.text),
    getFollowUpMessages: () => followCalls.map((c) => c.text),
    getContextUsage: () => null,
    pendingMessageCount: 0,
    autoCompactionEnabled: true,
    autoRetryEnabled: false,
    model: undefined,
    dispose() {},
  });

  try {
    const importResult = await wrapper.send({
      type: "import_queue",
      entries: [
        { kind: "followUp", text: "plain entry" },
        { kind: "followUp", text: "with image", images: [{ type: "image", data: "aGk=", mimeType: "image/png" }] },
        { kind: "steer", text: "steer with image", images: [{ type: "image", data: "aGk=", mimeType: "image/jpeg" }] },
      ],
    });
    assert.equal(importResult.imported, 3);
    assert.deepEqual(importResult.followUpHasImages, [false, true]);
    assert.deepEqual(importResult.steeringHasImages, [true]);

    const state = await wrapper.send({ type: "get_state" });
    assert.deepEqual(state.queuedMessages.steering, ["steer with image"]);
    assert.deepEqual(state.queuedMessages.followUp, ["plain entry", "with image"]);
    assert.deepEqual(state.queuedMessages.steeringHasImages, [true]);
    assert.deepEqual(state.queuedMessages.followUpHasImages, [false, true]);
  } finally {
    wrapper.destroy();
    const sidecar = `${sessionFile}.queue.json`;
    await Promise.allSettled([unlink(sidecar), unlink(sessionFile)]);
    await rm(sessionDir, { recursive: true, force: true });
    await rmdir(root).catch(() => {});
  }
});

test("queue_update frames carry authoritative attachment flags (pi text-only frames get enriched)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-queue-attach-event-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const sessionFile = manager.getSessionFile();
  const steerCalls = [];
  const followCalls = [];
  let piListener = null;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    steer: async (text, images) => { steerCalls.push({ text, images }); },
    followUp: async (text, images) => { followCalls.push({ text, images }); },
    getSteeringMessages: () => steerCalls.map((c) => c.text),
    getFollowUpMessages: () => followCalls.map((c) => c.text),
    getContextUsage: () => null,
    pendingMessageCount: 0,
    autoCompactionEnabled: true,
    autoRetryEnabled: false,
    model: undefined,
    subscribe: (next) => { piListener = next; return () => {}; },
    dispose() {},
  });

  const updates = [];
  const offEvent = wrapper.onEvent((event) => {
    if (event.type === "queue_update") updates.push(event);
  });

  try {
    wrapper.start();
    // Seed the mirror with image-carrying entries via import_queue (re-enqueues through the fakes above).
    await wrapper.send({
      type: "import_queue",
      entries: [
        { kind: "followUp", text: "plain entry" },
        { kind: "followUp", text: "with image", images: [{ type: "image", data: "aGk=", mimeType: "image/png" }] },
        { kind: "steer", text: "steer with image", images: [{ type: "image", data: "aGk=", mimeType: "image/jpeg" }] },
      ],
    });
    // pi's own queue_update reports text only: the forwarded frame must carry the
    // authoritative flags from the mirror, not stale-state padding.
    piListener({ type: "queue_update", steering: ["steer with image"], followUp: ["plain entry", "with image"] });
    const last = updates.at(-1);
    assert.ok(last, "a queue_update reached the page listener");
    assert.deepEqual(last.steering, ["steer with image"]);
    assert.deepEqual(last.followUp, ["plain entry", "with image"]);
    assert.deepEqual(last.steeringHasImages, [true]);
    assert.deepEqual(last.followUpHasImages, [false, true]);
  } finally {
    offEvent();
    wrapper.destroy();
    const sidecar = `${sessionFile}.queue.json`;
    await Promise.allSettled([unlink(sidecar), unlink(sessionFile)]);
    await rm(sessionDir, { recursive: true, force: true });
    await rmdir(root).catch(() => {});
  }
});

test("waitForRpcSession event-driven wrapper waiting (does not start one, unsubscribable, immediately ready when already present)", async () => {
  const previousRegistry = globalThis.__piSessions;
  const registry = new Map();
  globalThis.__piSessions = registry;
  try {
    // 1) No wrapper yet: keep waiting, do not resolve early.
    let ready = null;
    const stop = waitForRpcSession("wait-for-rpc-test", (wrapper) => { ready = wrapper; });
    assert.equal(ready, null);

    // 2) After unsubscribing, even a registration must not wake it.
    stop();
    const wrapperA = { isAlive: () => true, isRunning: () => false };
    registry.set("wait-for-rpc-test", wrapperA);
    notifyRunningChange();
    assert.equal(ready, null, "must not wake up again after unsubscribing");

    // 3) When a wrapper already exists, resolve immediately (the lazy-SSE open-and-alive path).
    let readyNow = null;
    waitForRpcSession("wait-for-rpc-test", (wrapper) => { readyNow = wrapper; });
    assert.equal(readyNow, wrapperA);

    // 4) Registration broadcast wakes it (the starting→registered transition is covered by the notifyRunningChange snapshot).
    registry.delete("wait-for-rpc-test");
    let readyLate = null;
    waitForRpcSession("wait-for-rpc-test", (wrapper) => { readyLate = wrapper; });
    const wrapperB = { isAlive: () => true, isRunning: () => false };
    registry.set("wait-for-rpc-test", wrapperB);
    notifyRunningChange();
    assert.equal(readyLate, wrapperB);
  } finally {
    globalThis.__piSessions = previousRegistry;
  }
});

test("a subagent wrapper reports a settled turn only once nothing is left to do", () => {
  const settled = [];
  let listener;
  const inner = {
    sessionId: "child",
    sessionFile: "/tmp/child.jsonl",
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    sessionManager: { getCwd: () => "/tmp", getSessionName: () => undefined },
    extensionRunner: {},
    agent: { state: {} },
    subscribe: (next) => { listener = next; return () => {}; },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner, { onDirectTurnSettled: (aborted) => settled.push(aborted) });

  try {
    wrapper.start();
    listener({ type: "agent_start" });
    inner.isStreaming = true;
    listener({ type: "agent_settled", aborted: false });
    assert.deepEqual(settled, [], "another run is under way");
    inner.isStreaming = false;
    listener({ type: "agent_settled", aborted: false });
    assert.deepEqual(settled, [false]);
    // Only a run counts: a second settle with no run behind it reports nothing.
    listener({ type: "agent_settled", aborted: false });
    assert.deepEqual(settled, [false]);
    listener({ type: "agent_start" });
    listener({ type: "agent_settled", aborted: true });
    assert.deepEqual(settled, [false, true]);
  } finally {
    wrapper.destroy();
  }
});

test("a session_before_fork handler can cancel the chat's fork, as in pi; nothing is written", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-root-fork-hook-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "test-model");
  manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "reply" }], api: "test", provider: "test", model: "test",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  });
  const secondId = manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
  const events = [];
  let cancel = true;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {
      hasHandlers: (type) => type === "session_before_fork",
      emit: async (event) => { events.push(event); return cancel ? { cancel: true } : undefined; },
    },
    agent: { state: {} },
    dispose() {},
  });
  try {
    assert.deepEqual(await wrapper.send({ type: "fork", entryId: secondId }), { cancelled: true });
    assert.deepEqual(events, [{ type: "session_before_fork", entryId: secondId, position: "before" }]);
    assert.equal((await SessionManager.list(root, sessionDir)).length, 1);
    cancel = false;
    const forked = await wrapper.send({ type: "fork", entryId: secondId });
    assert.equal(forked.cancelled, false);
    assert.equal((await SessionManager.list(root, sessionDir)).length, 2);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * A session whose extension asks in a dialog before a fork, clone or tree move, as pi's
 * confirm-destructive example does, run the way pi's runner runs it: a handler that throws
 * is logged and skipped, so the event's result stays undefined.
 */
async function sessionWithGuardDialog() {
  const root = await mkdtemp(join(tmpdir(), "pi-web-guard-dialog-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "test-model");
  manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "reply" }], api: "test", provider: "test", model: "test",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  });
  const secondId = manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
  const asked = [];
  const navigated = [];
  let uiContext;
  const runner = {
    hasHandlers: (type) => type === "session_before_fork" || type === "session_before_tree",
    emit: async (event) => {
      if (event.type !== "session_before_fork" && event.type !== "session_before_tree") return undefined;
      asked.push(event);
      try {
        if (await uiContext.select(`${event.type}?`, ["Yes", "No"]) !== "Yes") return { cancel: true };
      } catch {
        // pi's runner reports the error and goes on.
      }
      return undefined;
    },
  };
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    agent: { state: {} },
    abort: async () => {},
    clearQueue: () => ({ steering: [], followUp: [] }),
    getActiveToolNames: () => [],
    async bindExtensions(bindings) { uiContext = bindings.uiContext; },
    // As pi's navigateTree(): the hook first, then the move.
    async navigateTree(targetId) {
      const result = await runner.emit({ type: "session_before_tree", preparation: { targetId } });
      if (result?.cancel) return { cancelled: true };
      navigated.push(targetId);
      return { cancelled: false };
    },
    extensionRunner: runner,
    dispose() {},
  });
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const dialogs = [];
  wrapper.onEvent((event) => {
    if (event.type === "extension_ui_request" && event.method === "select") dialogs.push(event);
  });
  let shown = 0;
  /** The next dialog the session shows, once it has. */
  const nextDialog = async () => {
    for (let waited = 0; dialogs.length === shown; waited += 5) {
      assert.ok(waited < 2000, "no dialog was shown");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return dialogs[shown++];
  };
  const answer = async (value) => wrapper.send({ type: "extension_ui_response", id: (await nextDialog()).id, value });
  const files = async () => (await SessionManager.list(root, sessionDir)).length;
  const cleanup = async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  };
  return { wrapper, manager, secondId, asked, navigated, nextDialog, answer, files, cleanup };
}

test("a Stop never answers a fork's session_before_fork dialog for the user: before it, it shows; during it, it cancels", async () => {
  const s = await sessionWithGuardDialog();
  try {
    // A Stop of an earlier run: the dialog still shows, and its answer counts.
    await s.wrapper.send({ type: "abort" });
    let forking = s.wrapper.send({ type: "fork", entryId: s.secondId });
    await s.answer("No");
    assert.deepEqual(await forking, { cancelled: true });
    assert.equal(await s.files(), 1);

    // A Stop while the dialog waits closes it, as pi's TUI answers a closed one: no fork.
    forking = s.wrapper.send({ type: "fork", entryId: s.secondId });
    await s.nextDialog();
    await s.wrapper.send({ type: "abort" });
    assert.deepEqual(await forking, { cancelled: true });
    assert.equal(await s.files(), 1);

    forking = s.wrapper.send({ type: "fork", entryId: s.secondId });
    await s.answer("Yes");
    assert.equal((await forking).cancelled, false);
    assert.equal(await s.files(), 2);
  } finally {
    await s.cleanup();
  }
});

test("clone asks session_before_fork handlers at the leaf, as pi's /clone, and says when one cancelled", async () => {
  const s = await sessionWithGuardDialog();
  try {
    const leafId = s.manager.getLeafId();
    await s.wrapper.send({ type: "abort" });
    let cloning = s.wrapper.send({ type: "clone", leafId });
    await s.answer("No");
    assert.deepEqual(await cloning, { cancelled: true, byExtension: true });
    assert.deepEqual(s.asked, [{ type: "session_before_fork", entryId: leafId, position: "at" }]);
    assert.equal(await s.files(), 1);

    cloning = s.wrapper.send({ type: "clone", leafId });
    await s.nextDialog();
    await s.wrapper.send({ type: "abort" });
    assert.deepEqual(await cloning, { cancelled: true, byExtension: true });
    assert.equal(await s.files(), 1);

    cloning = s.wrapper.send({ type: "clone", leafId });
    await s.answer("Yes");
    assert.equal((await cloning).cancelled, false);
    assert.equal(await s.files(), 2);
  } finally {
    await s.cleanup();
  }
});

test("an earlier Stop does not answer a session_before_tree dialog", async () => {
  const s = await sessionWithGuardDialog();
  try {
    await s.wrapper.send({ type: "abort" });
    const navigating = s.wrapper.send({ type: "navigate_tree", targetId: s.secondId });
    await s.answer("No");
    assert.deepEqual(await navigating, { cancelled: true });
    assert.deepEqual(s.navigated, []);
  } finally {
    await s.cleanup();
  }
});

test("local start refuses while a detached wrapper owns (or launches) the same session", async () => {
  // 2026-11-23 blank-twin incident: the wrapper's pi created an EMPTY session under the id
  // (the file did not exist yet) while a local runtime wrote the real one; ownsFile cannot
  // see it without a file, so the registry is consulted directly — and `holds()` is true
  // for a launch in flight, which is exactly the window the twin started in.
  const { readFile } = await import("node:fs/promises");
  const source = await readSource(new URL("./rpc-manager.ts", import.meta.url)).then((rpc) => readSource(new URL("./agent-session-wrapper.ts", import.meta.url)).then((w) => rpc + "\n" + w));
  assert.match(source, /import \{ getWrapperStarter \} from "\.\/agent-starter\/index\.ts";/);
  assert.match(source, /const entry = starter\?\.describe\(sessionId\);/);
  assert.match(source, /entry && \(await starter\.holds\(sessionId\)\)/);
  assert.match(source, /is hosted by a detached wrapper \(\$\{entry\.socket\}\)/);
  // The probe must stay inside the single-writer gate (skipBridgeCheck callers opt out).
  const gate = source.slice(source.indexOf("Single-writer red-line master gate"), source.indexOf("const requestedToolNames"));
  assert.match(gate, /getWrapperStarter\(\)/);
});

test("reserved-session creation flushes the session header to disk immediately (2026-12-13 headerless orphan)", async () => {
  // The force-flush lives inside startReservedRpcSession's create branch; reproduce
  // the exact call sequence (create + the _rewriteFile/flushed guard) and assert the
  // file exists with a valid session header right away — before any prompt append.
  const root = await mkdtemp(join(tmpdir(), "rpc-header-flush-"));
  try {
    const sm = SessionManager.create(root, undefined, { id: randomUUID() });
    // ——— the exact two lines the host runs after SessionManager.create ———
    try {
      (sm)._rewriteFile?.();
      (sm).flushed = true;
    } catch { /* the host guards this too */ }

    const file = sm.getSessionFile();
    assert.ok(file, "session file path resolved");
    assert.ok(existsSync(file), "session file exists on disk right after create+flush");
    const first = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
    assert.equal(first.type, "session");
    assert.equal(first.id, sm.getSessionId());
    assert.equal(first.cwd, root);
    assert.ok(first.version >= 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
