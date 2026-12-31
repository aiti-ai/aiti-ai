import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

import { createAgentSessionFromServices, createAgentSessionServices, createEventBus, getAgentDir, initTheme, SessionManager, SettingsManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { forgetMcpAdapterRuntimeSnapshot, recordMcpAdapterRuntimeSnapshot } from "./mcp-adapter-status.ts";
import { bundledPiPluginPaths } from "./pi-plugins.ts";

import { randomUUID } from "crypto";
import type { JournalEntry } from "./running-journal.ts";
import { recordRunningEntries } from "./running-journal.ts";

import { existsSync } from "fs";




import { llamaCppExtension } from "./pi-sdk-internals.ts";




import { resolveVisibleModels, selectInitialModelScope, filterDisabledFromScope } from "./model-scope.ts";
import { findDeferredModel, findDeferredStartupModel, rememberProviderModels } from "./deferred-provider-models.ts";

import {
  createProjectCommandBashExtension,
  createProjectCommandPowerShellExtension,
  createProjectCommandShellExtensions,
  preferUserBashExtension,
  preferUserPowerShellExtension,
  preferUserProjectCommandExtensions,
} from "./project-command-env.ts";
import { disableConflictingExtensions, dropAitiBridgeConnectorExtension } from "./ext-conflicts.ts";
import { sessionCommandEnvironment } from "./session-display.ts";
import { sessionBrowserEnvironment, sessionChromeDevtoolsArgs } from "./session-browser.ts";
import { isBlankUserMessage } from "./message-display.ts";
import { sessionNotificationTitle } from "./session-fork-name.ts";

import { cacheSessionPath, catalogFirstMessage, getLatestModelChange, invalidateSessionListCache, invalidateSessionManagerCache, invalidateSessionPathCache, readLatestSessionEntryId, readSessionHeaderAsync, resolveSessionPath, takeSessionManager } from "./session-reader.ts";

import { computeSessionStats } from "./session-stats.ts";
import { computeSessionTotalActiveMs } from "./session-timing.ts";
import { realPathOrResolved } from "./paths.ts";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust.ts";
import { notifySessionComplete, notifySessionWaiting } from "./web-push.ts";
import { notifySessionCreated } from "./session-created-notify.ts";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike } from "./pi-types.ts";
import type {
  SessionEntry,
  SessionInfo,
  SessionMessageEntry,
  SubagentSessionStatus,
} from "./types.ts";
import { getRegistry as getExtRegistry } from "./ext/registry.ts";

import { listProviders } from "./session/providers.ts";
import { BridgeOccupiedError } from "./session/types.ts";
import { getWrapperStarter } from "./agent-starter/index.ts";


import { WebPluginHost } from "./web-plugins.ts";
import {
  createSubagentExtension,
  preferPiWebSubagentExtension,
} from "./subagent-extension.ts";
import {
  listSubagentProfiles,
  hasSubagentResourceSnapshot,
  readSubagentParentSessionId,
  readSubagentRun,
  readSubagentSessionResources,
  settleOrphanedSubagentStatus,
  configuredPackageRoots,
  subagentExtensionLoaderOptions,
  subagentToolOptions,
} from "./subagents.ts";
import {
  hasSideMetadata,
  readSideRelation,
  sideExecutableToolNames,
  sideRequestToolNames,
} from "./side-session.ts";

import { createSideChatToolPolicyExtension } from "./side-tool-policy.ts";
import { refusal } from "./errors.ts";
import { readSessionLifecycles, recordSessionStart } from "./rpc-session-lifecycle.ts";

import { subagentPromptLoaderOptions } from "./subagent-prompt.ts";
import { createSubagentController, getLiveSubagentStatus } from "./subagent-runtime.ts";
import { isBuiltInSubagentsEnabled } from "./subagent-settings.ts";
import { resolveShellTools } from "./powershell-settings.ts";
import { CHAT_ONLY_RESOURCE_LOADER_OPTIONS, contextFilesSystemPrompt } from "./chat-only.ts";
import { createExactSystemPromptExtension } from "./exact-system-prompt.ts";
import { prepareGitBranchSource } from "./extension-frame.ts";
import { createPiWebBuiltinExtensions, createSideChatBuiltinExtensions, createSubagentCodemodeExtension, createSubagentMcpExtensions } from "./builtin-extensions.ts";

import type { DebugMcpHost, DebugSessionLifecycle, DebugWrapperSnapshot } from "./debug-types.ts";

import { createReadOnlyMcpPolicyExtension, createSubagentMcpPolicyExtension } from "./mcp-read-only-policy.ts";
import { createSubagentSkillsBinding } from "./subagent-skills.ts";

import { collectStartupIssues, limitStartupNotices } from "./startup-issues.ts";

import {
  appendClearedSessionToolSelection,
  appendSessionToolSelection,
  readSessionToolSelection,
  validateSessionToolSelection,
} from "./session-tool-selection.ts";
import { isThinkingLevel } from "./thinking-levels.ts";
import { WrapperMcpHost } from "./agent-session-wrapper.ts";
import {
  AgentSessionWrapper as AgentSessionWrapperImpl,
  getRegistry,
  registerRpcWrapper,
  chatOnlyExtensionModelError,
  SDK_DEFAULT_THINKING_LEVEL,
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_SHUTDOWN_DEADLINE_MS,
  isReadOnlyCommand,
  resolveActiveToolNames,
  type RpcSessionStartOptions,
} from "./agent-session-wrapper.ts";
export {
  MCP_WAIT_STOPPED_MESSAGE,
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_SHUTDOWN_DEADLINE_MS,
  resolveSessionIdleTimeoutMs,
  resolveSessionShutdownDeadlineMs,
  resolveActiveToolNames,
} from "./agent-session-wrapper.ts";
export type { AgentEvent, AgentWrapperEndReason, RpcSessionStartOptions } from "./agent-session-wrapper.ts";
// Plain value alias (not `export {} from`): the integration tests load this module through
// jiti, whose CJS interop does not forward pure re-exports as constructor values.
export const AgentSessionWrapper = AgentSessionWrapperImpl;

// ============================================================================
// Types
// ============================================================================
const SUBAGENT_CONTROLLER = createSubagentController({
  getSession: (sessionId) => getRegistry().get(sessionId),
  registerSession: (inner: AgentSessionLike, options?: { exactSystemPrompt?: () => string; chatOnly?: boolean; mcpHost?: WrapperMcpHost }): AgentSessionWrapperImpl => {
    const wrapper = new AgentSessionWrapperImpl(inner, {
      ...(options?.exactSystemPrompt !== undefined
        ? { exactSystemPrompt: options.exactSystemPrompt }
        : {}),
      chatOnly: options?.chatOnly,
      suppressCompletionNotifications: true,
      onDirectTurnSettled: (aborted) => SUBAGENT_CONTROLLER.settleDirectTurn(inner.sessionId, aborted),
      ...(options?.mcpHost ? { mcpHost: options.mcpHost } : {}),
    });
    registerRpcWrapper(wrapper);
    return wrapper;
  },
  reopenSession: async (sessionId, sessionFile, options) =>
    (await startRpcSession(sessionId, sessionFile, undefined, {
      ...(options?.parentModelRuntime ? { parentModelRuntime: options.parentModelRuntime } : {}),
    })).session,
  resolveSessionPath,
  invalidateSessionList: invalidateSessionListCache,
  isBuiltInSubagentsEnabled,
});

export function getSubagentRun(sessionId: string) {
  return SUBAGENT_CONTROLLER.get(sessionId);
}

export function steerSubagent(sessionId: string, message: string) {
  return SUBAGENT_CONTROLLER.steer(sessionId, message);
}

export function abortSubagent(sessionId: string) {
  return SUBAGENT_CONTROLLER.abort(sessionId);
}

function getLocks(): Map<string, Promise<{ session: AgentSessionWrapperImpl; realSessionId: string }>> {
  if (!globalThis.__piStartLocks) globalThis.__piStartLocks = new Map();
  return globalThis.__piStartLocks;
}

// Bookkeeping for getRpcStartingSessionIds() only: a failure here must never fail a start.
function recordStartRegisteredId(startKey: string, realSessionId: string): void {
  try {
    if (startKey === realSessionId) return;
    if (!(globalThis.__piStartRegisteredIds instanceof Map)) globalThis.__piStartRegisteredIds = new Map();
    globalThis.__piStartRegisteredIds.set(startKey, realSessionId);
  } catch {
    // The panel counts this start as starting until its lock goes.
  }
}

function forgetStartRegisteredId(startKey: string): void {
  try {
    const registered = globalThis.__piStartRegisteredIds;
    if (registered instanceof Map) registered.delete(startKey);
  } catch {
    // Nothing reads a key whose lock is gone.
  }
}

const CLOSING_SESSION_WAIT_MARGIN_MS = 1_000;
const closingSessionWaits = new WeakMap<AgentSessionWrapperImpl, { done: boolean; promise: Promise<void> }>();

/**
 * The wait for a wrapper of `sessionId` that is shutting down, or null when there is none
 * left to wait for. Until it is disposed the closing wrapper still owns the session: an
 * extension's session_shutdown may append to the file, which a replacement opened earlier
 * would branch away from, and dispose() releases provider resources (a Codex websocket) by
 * session id, which the replacement shares. The wait covers shutdown()'s two deadlines (the
 * binding, then session_shutdown) and is bounded itself, so a dispose that never returns
 * cannot keep the session from starting again. One wait per closing wrapper: its bound runs
 * from the first caller and later callers share it, so a shutdown that began before the
 * first caller asked can be overtaken.
 */
function closingRpcSessionWait(sessionId: string): Promise<void> | null {
  const closing = getRegistry().get(sessionId);
  // A wrapper from before a hot reload may lack waitUntilDisposed.
  if (!closing || closing.isAlive() || typeof closing.waitUntilDisposed !== "function") return null;
  let wait = closingSessionWaits.get(closing);
  if (!wait) {
    const entry = { done: false, promise: Promise.resolve() };
    // shutdown() bounds the binding wait and then the session_shutdown hooks, each by the deadline.
    entry.promise = closing.waitUntilDisposed(2 * SESSION_SHUTDOWN_DEADLINE_MS + CLOSING_SESSION_WAIT_MARGIN_MS)
      .then((disposed) => {
        if (!disposed) console.warn(`[pi-web] session ${sessionId} is still shutting down; starting it again anyway`);
      })
      .finally(() => { entry.done = true; });
    closingSessionWaits.set(closing, entry);
    wait = entry;
  }
  return wait.done ? null : wait.promise;
}

function getStartingSessionCwds(): Map<string, number> {
  if (!globalThis.__piStartingSessionCwds) globalThis.__piStartingSessionCwds = new Map();
  return globalThis.__piStartingSessionCwds;
}

/**
 * The set of starting session ids: the wrapper is not yet registered in the
 * registry, but an old session's resume startup has begun.
 * getRunningRpcSessionIds merges it → the SSE running frame reaches the
 * frontend the instant startup begins (the sidebar tree lights up "running"
 * immediately); the outcome (success/failure) removes it and broadcasts in
 * startRpcSession's finally. Carried on globalThis: dev HMR swapping module
 * instances must not lose the set.
 */
function getStartingSessionIds(): Set<string> {
  if (!globalThis.__piStartingSessionIds) globalThis.__piStartingSessionIds = new Set();
  return globalThis.__piStartingSessionIds;
}

function trackStartingSession(cwd: string): () => void {
  const startingCwds = getStartingSessionCwds();
  const key = realPathOrResolved(cwd);
  startingCwds.set(key, (startingCwds.get(key) ?? 0) + 1);
  return () => {
    const remaining = (startingCwds.get(key) ?? 1) - 1;
    if (remaining > 0) startingCwds.set(key, remaining);
    else startingCwds.delete(key);
  };
}

export function getRpcSession(sessionId: string): AgentSessionWrapperImpl | undefined {
  return getRegistry().get(sessionId);
}

/**
 * The session's wrapper while it is alive, for reads that should come from its in-memory
 * `SessionManager` rather than the file. A closing wrapper is left out: its replacement may
 * already be reading the file.
 */
export function getLiveRpcSession(sessionId: string): AgentSessionWrapperImpl | undefined {
  const rpc = getRpcSession(sessionId);
  return rpc?.isAlive() ? rpc : undefined;
}

function getStartingManagers(): Map<string, SessionManager> {
  if (!globalThis.__piStartingManagers) globalThis.__piStartingManagers = new Map();
  return globalThis.__piStartingManagers;
}

/**
 * The manager a start of this session is building its wrapper on. The page opens a session's
 * event stream (which starts it) before its forced read, so the read lands inside the start:
 * reading here spares a second parse of the file, which registration would only drop. Readers
 * take what they need synchronously, as from a live wrapper. Left out once the file has moved
 * past it, as `evictIfDiskAhead()` would drop the wrapper.
 */
export function getStartingSessionManager(sessionId: string): SessionManager | undefined {
  const sm = getStartingManagers().get(sessionId);
  if (!sm) return undefined;
  const diskLatestId = readLatestSessionEntryId(sm.getSessionFile());
  return !diskLatestId || sm.getEntry(diskLatestId) ? sm : undefined;
}

/**
 * The pi CLI and the page can hold the same session file. The page's reads come from the file
 * (GET /api/sessions/[id]), while a live wrapper keeps the leaf this process last appended
 * under: once the CLI pushes the session forward and quits, the wrapper is behind, and a
 * command sent through it would hang off that stale leaf, making the CLI's turns a dead
 * branch (the page then regresses to the point it last wrote, #2075). Drop it before a command
 * that writes, as a ?force=1 read does, so the start that follows opens the file to its end.
 * A read-only command appends nothing and keeps the wrapper it has.
 */
export function evictStaleRpcSession(sessionId: string, commandType: string): boolean {
  if (isReadOnlyCommand(commandType)) return false;
  return getLiveRpcSession(sessionId)?.evictIfDiskAhead() === true;
}

/**
 * Settings › General changed pi's global `steeringMode` or `followUpMode`: each open
 * session takes the values its own settings resolve now (a project's .pi/settings.json
 * still wins), as pi's TUI applies its /settings choice to the running session at once.
 * Queued messages stay queued; they go out by the new mode.
 */
export async function applyQueueModesToLiveSessions(): Promise<void> {
  await Promise.all(Array.from(getRegistry().values(), async (wrapper) => {
    if (!wrapper.isAlive()) return;
    const { settingsManager, agent } = wrapper.inner;
    try {
      await settingsManager.reload();
      agent.steeringMode = settingsManager.getSteeringMode();
      agent.followUpMode = settingsManager.getFollowUpMode();
    } catch {
      // Unreadable settings keep this session's mode until it reloads.
    }
  }));
}

/**
 * The sidebar's rename (#1388). A session a wrapper holds is renamed through
 * `AgentSession.setSessionName()`, as pi's `/name`, so the `session_info` entry hangs off the live
 * leaf and extensions get `session_info_changed`; appended to the file from outside, it was a dead
 * branch the running session never saw. Like the `set_session_name` command it does not wait for
 * session_start: handlers are registered at load, and a session_start that never settles (an
 * unanswered dialog) must not hold the rename. A start in flight is awaited (its `SessionManager`
 * has already read the file), as is a wrapper shutting down (its extensions may still append from
 * its leaf). With no wrapper and no start, `writeToDisk` runs synchronously right after that check,
 * so nothing can open the file between the two. Resolves what `writeToDisk` returns, or true.
 */
export async function renameRpcSession(sessionId: string, name: string, writeToDisk: () => boolean): Promise<boolean> {
  for (;;) {
    const wrapper = getRegistry().get(sessionId);
    if (wrapper?.isAlive()) {
      wrapper.inner.setSessionName(name);
      invalidateSessionListCache();
      return true;
    }
    const pending = getLocks().get(sessionId) ?? closingRpcSessionWait(sessionId);
    if (!pending) return writeToDisk();
    await pending.catch(() => undefined);
  }
}

export interface SetRpcSessionToolsResult {
  session: AgentSessionWrapperImpl;
  sessionId: string;
  recreated: boolean;
}

/**
 * Persist a normal session's tool selection and rebuild when resource policy changes.
 * An undefined requestedToolNames returns the session to pi's configured defaults:
 * the pin is retracted and the session is rebuilt, because the loadout that
 * settings.json defaultTools resolves to is only known once pi builds the session.
 */
export async function setRpcSessionTools(
  sessionId: string,
  sessionFile: string | undefined,
  requestedToolNames: unknown,
): Promise<SetRpcSessionToolsResult> {
  const toolNames = requestedToolNames === undefined
    ? undefined
    : validateSessionToolSelection(requestedToolNames);
  const existing = getRpcSession(sessionId);

  if (!existing?.isAlive()) {
    if (!sessionFile) throw refusal("Session not found", 404);
    // A wrapper still closing, or a start already under way, owns the file: wait for it and
    // apply the selection to whatever it left, or a start that opened the file first would
    // come up without the selection while this call reported success.
    const pending = closingRpcSessionWait(sessionId) ?? getLocks().get(sessionId);
    if (pending) {
      await pending.catch(() => undefined);
      return setRpcSessionTools(sessionId, sessionFile, requestedToolNames);
    }
    if (!existsSync(sessionFile)) {
      invalidateSessionPathCache(sessionId);
      invalidateSessionListCache();
      throw refusal("Session not found", 404);
    }
    const manager = SessionManager.open(sessionFile, undefined);
    if (readSubagentSessionResources(manager.getEntries())) {
      throw refusal("Subagent tool selection is fixed by its profile", 409);
    }
    if (hasSideMetadata(manager.getEntries())) {
      throw refusal("Side chat tools are fixed when it is forked", 409);
    }
    if (toolNames === undefined) appendClearedSessionToolSelection(manager);
    else appendSessionToolSelection(manager, toolNames);
    invalidateSessionListCache();
    const started = await startRpcSession(sessionId, sessionFile, undefined);
    return { session: started.session, sessionId: started.realSessionId, recreated: false };
  }

  if (existing.isRunning()) throw refusal("Cannot change tools while the session is running", 409);
  if (readSubagentSessionResources(existing.inner.sessionManager.getEntries())) {
    throw refusal("Subagent tool selection is fixed by its profile", 409);
  }
  if (hasSideMetadata(existing.inner.sessionManager.getEntries())) {
    throw refusal("Side chat tools are fixed when it is forked", 409);
  }

  const hasCurrentResourcePolicy = typeof existing.isChatOnly === "function"
    && typeof existing.setActiveToolSelection === "function";
  const crossesChatOnlyBoundary = toolNames === undefined
    || !hasCurrentResourcePolicy
    || existing.isChatOnly() !== (toolNames.length === 0);
  if (toolNames === undefined) appendClearedSessionToolSelection(existing.inner.sessionManager);
  else appendSessionToolSelection(existing.inner.sessionManager, toolNames);
  invalidateSessionListCache();

  if (toolNames !== undefined && !crossesChatOnlyBoundary) {
    existing.setActiveToolSelection(toolNames);
    return { session: existing, sessionId, recreated: false };
  }

  const persistedFile = existing.sessionFile && existsSync(existing.sessionFile)
    ? existing.sessionFile
    : undefined;
  const sessionCwd = existing.cwd;
  // The deferred model it was about to switch to, while a session_start dialog held the switch
  // (#1678): the shutdown below ends that session_start without it. A wrapper from before a hot
  // reload may lack startupModel().
  const { model, thinkingLevel: currentThinkingLevel } = typeof existing.startupModel === "function"
    ? existing.startupModel()
    : { model: existing.inner.model, thinkingLevel: existing.inner.agent.state?.thinkingLevel };
  await existing.shutdown();

  if (persistedFile) {
    // The same target the recreate branch below passes: a rebuilt session whose
    // session_start dialog held the deferred switch must come back on that model and
    // level, not on the stand-in or the default level (a fresh session's file exists
    // as soon as anything was appended, so this branch is reachable with no messages).
    const started = await startRpcSession(sessionId, persistedFile, undefined, {
      ...(model ? { initialModel: { provider: model.provider, modelId: model.id } } : {}),
      allowInitialModelFallback: true,
      ...(isThinkingLevel(currentThinkingLevel)
        ? { thinkingLevel: currentThinkingLevel }
        : {}),
    });
    return { session: started.session, sessionId: started.realSessionId, recreated: true };
  }

  const started = await startRpcSession(`__recreate__${randomUUID()}`, "", sessionCwd, {
    ...(toolNames !== undefined ? { toolNames } : {}),
    ...(model ? { initialModel: { provider: model.provider, modelId: model.id } } : {}),
    allowInitialModelFallback: true,
    ...(isThinkingLevel(currentThinkingLevel)
      ? { thinkingLevel: currentThinkingLevel }
      : {}),
  });
  return { session: started.session, sessionId: started.realSessionId, recreated: true };
}

function runtimeMessageText(entry: SessionMessageEntry): string {
  // A `!` command and the summaries pi keeps as entries of their own carry no message text.
  if (!("content" in entry.message)) return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  return content
    .map((block: { type: string; text?: string }) => block.type === "text" ? block.text ?? "" : "")
    .filter(Boolean)
    .join(" ");
}

/**
 * A live session's title for its pushes, as its sidebar row has it once the file is listed: `name`,
 * else the first user message with text (scanSessionFileInfo()), a skill expansion as its command.
 */
export function runtimeNotificationTitle(name: string | undefined, manager: Pick<SessionManager, "getEntries">): string | undefined {
  if (name) return sessionNotificationTitle({ name });
  for (const entry of manager.getEntries()) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const text = runtimeMessageText(entry);
    if (text.trim()) return sessionNotificationTitle({ firstMessage: catalogFirstMessage(text) });
  }
  return undefined;
}

function runtimeMessageActivityMs(entry: SessionMessageEntry): number | undefined {
  if (entry.message.role !== "user" && entry.message.role !== "assistant") return undefined;
  if (typeof entry.message.timestamp === "number") return entry.message.timestamp;
  const timestamp = new Date(entry.timestamp).getTime();
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

/**
 * A subagent's status as the session list and viewer show it. Only this process can finish a
 * run, so a running wrapper or the live run map decides; a persisted `running` / `queued` with
 * neither was left by a process that stopped mid-run and reads as `interrupted`, as
 * `get_subagent_result` reports it. Applied per response, never to the cached scan.
 */
export function subagentDisplayStatus(sessionId: string, persisted: SubagentSessionStatus): SubagentSessionStatus {
  if (getRegistry().get(sessionId)?.isRunning()) return "running";
  return getLiveSubagentStatus(sessionId) ?? settleOrphanedSubagentStatus(persisted);
}

export function withSubagentDisplayStatus(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.map((session) => {
    const relation = session.relation;
    if (relation?.kind !== "subagent") return session;
    const status = subagentDisplayStatus(session.id, relation.status);
    return status === relation.status ? session : { ...session, relation: { ...relation, status } };
  });
}

/**
 * A live wrapper's row, kept with what it was read from: the entry count, the leaf, the name, the
 * file and whether it exists, and the run. Reading a row copies and walks every entry, which on a
 * 60,000-entry session is milliseconds per wrapper and per list request.
 */
const runtimeRows = new WeakMap<object, { key: string; row: SessionInfo; prompted: boolean }>();

/**
 * Return live sessions that should be visible in the session list. Pi delays
 * the first JSONL flush until an assistant message exists, so an accepted new
 * prompt must temporarily be described from its in-memory SessionManager.
 * `listed`: ids whose row the caller already has from the persisted list, which
 * wins over a live one (mergeSessionLists()), so their entries are never read.
 */
export function getRpcSessionInfos(options: { includeTransient?: boolean; listed?: ReadonlySet<string> } = {}): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  for (const session of getRegistry().values()) {
    if (typeof session.isAlive !== "function" || !session.isAlive()) continue;

    const manager = session.inner?.sessionManager;
    if (!manager) continue;
    const header = manager.getHeader();
    const id = header?.id ?? session.sessionId;
    if (options.listed?.has(id)) continue;
    const sessionFile = manager.getSessionFile() ?? session.sessionFile;
    const persisted = Boolean(sessionFile && existsSync(sessionFile));
    const running = session.isRunning();
    const key = [id, manager.getEntryCount(), manager.getLeafId(), manager.getSessionName(), sessionFile, persisted, running].join("\0");
    let cached = runtimeRows.get(manager);
    if (cached?.key !== key) {
      cached = { key, ...readRuntimeRow(session, manager, header, id, sessionFile, persisted, running) };
      runtimeRows.set(manager, cached);
    }

    // An ensure_session call creates an idle, empty runtime while the composer
    // loads commands. Do not leak it into history before a prompt is accepted.
    if (!persisted && !options.includeTransient && (!running || !cached.prompted)) continue;
    sessions.push(cached.row);
  }
  return sessions;
}

type RuntimeSessionManager = NonNullable<AgentSessionWrapperImpl["inner"]>["sessionManager"];

function readRuntimeRow(
  session: AgentSessionWrapperImpl,
  manager: RuntimeSessionManager,
  header: ReturnType<RuntimeSessionManager["getHeader"]>,
  id: string,
  sessionFile: string | undefined,
  persisted: boolean,
  running: boolean,
): { row: SessionInfo; prompted: boolean } {
  const entries = manager.getEntries();
  const messages = entries.filter((entry): entry is SessionMessageEntry => entry.type === "message");
  const firstUserMessage = messages.find((entry) => entry.message.role === "user" && !isBlankUserMessage(entry.message));
  const subagent = readSubagentRun(entries, id, sessionFile ?? "");
  const side = subagent ? null : readSideRelation(entries);

  const created = header?.timestamp
    ?? entries[0]?.timestamp
    ?? new Date().toISOString();
  const headerTimestamp = new Date(created).getTime();
  let lastActivityMs = Number.isNaN(headerTimestamp) ? Date.now() : headerTimestamp;
  for (const message of messages) {
    const activityMs = runtimeMessageActivityMs(message);
    if (activityMs !== undefined) lastActivityMs = Math.max(lastActivityMs, activityMs);
  }

  const row: SessionInfo = {
    path: sessionFile ?? "",
    id,
    cwd: header?.cwd ?? session.cwd,
    name: manager.getSessionName(),
    created,
    modified: new Date(lastActivityMs).toISOString(),
    messageCount: messages.length,
    firstMessage: catalogFirstMessage(firstUserMessage ? runtimeMessageText(firstUserMessage) || "(no messages)" : "(no messages)"),
    ...(subagent ? {
      parentSessionId: subagent.parentSessionId,
      relation: {
        kind: "subagent" as const,
        parentSessionId: subagent.parentSessionId,
        profile: subagent.profile,
        description: subagent.description,
        status: running ? "running" as const : subagent.status,
      },
    } : side ? {
      parentSessionId: side.parentSessionId,
      relation: { kind: "side" as const, ...side },
    } : {}),
    transient: !persisted,
  };
  return { row, prompted: Boolean(firstUserMessage) };
}

export function hasBusyRpcSessionForCwd(cwd: string): boolean {
  const targetCwd = realPathOrResolved(cwd);
  if (getStartingSessionCwds().has(targetCwd)) return true;
  return Array.from(getRegistry().values()).some(
    (session) => realPathOrResolved(session.cwd) === targetCwd && typeof session.isRunning === "function" && session.isRunning(),
  );
}

export async function destroyRpcSessionsForCwd(cwd: string): Promise<number> {
  const targetCwd = realPathOrResolved(cwd);
  const sessions = Array.from(getRegistry().values()).filter(
    (session) => realPathOrResolved(session.cwd) === targetCwd,
  );
  await Promise.all(sessions.map((session) => session.shutdown()));
  return sessions.length;
}

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (typeof session.isRunning === "function" && session.isRunning()) ids.add(session.sessionId || sessionId);
  }
  // Starting (not yet registered) old sessions: the wrapper is not in the
  // registry yet but startup has begun — count them in the running set (the
  // sidebar tree lights up immediately; see startRpcSession's pre-broadcast).
  for (const id of getStartingSessionIds()) ids.add(id);
  return [...ids];
}

/**
 * Attached (alive) rpc session ids — includes idle sessions. Guards for
 * disk-mutating operations (archive/move/delete) must use this, not the
 * running-only list: an idle-but-open session keeps its SessionManager in
 * memory and will silently recreate its JSONL on the next turn after the
 * file is moved away (archived snapshot + resurrected live file, both stale).
 */
export function getAliveRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    // duck-typing tolerance: the registry may hold non-standard handles (e.g.
    // the upstream #440 test mock carries only isRunning/shutdown); real
    // wrappers with isAlive keep the original semantics, otherwise degrade to
    // an isRunning probe.
    const alive = typeof session.isAlive === "function"
      ? session.isAlive()
      : typeof (session as { isRunning?: unknown }).isRunning === "function"
        && (session as { isRunning: () => boolean }).isRunning();
    if (alive) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/**
 * The running sessions parked on an extension's dialog, a subset of
 * getRunningRpcSessionIds(): same poll, so the sidebar can tell a run that needs
 * a person from one that is still working.
 */
export function getAwaitingInputRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isAwaitingInput()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/**
 * Actively releases an "alive but not running" rpc session.
 *
 * Called when the user explicitly archives/deletes: the conversation ended
 * long ago and only the handle remains attached (idle-but-open); demanding
 * the user close the page first is unreasonable — this clears the handle on
 * the user's behalf (shutdown flushes to disk), making the subsequent disk
 * operation safe. Sessions truly running are left untouched.
 *
 * Returns a verdict for the caller on whether to proceed with disk changes:
 *  - "stopped":     shutdown finished and the wrapper left the registry; safe to archive/delete
 *  - "running":     truly running (isRunning); untouched — the caller must refuse the operation
 *  - "not-alive":   the session is no longer in the registry (never a guard target)
 *  - "missing":     not this process's rpc session (held externally, e.g. a TUI bridge); the caller decides
 *  - "still-alive": still alive after shutdown (rare: destroy stuck); the caller should conservatively skip
 */
export async function stopIdleRpcSession(
  sessionId: string,
  opts: StopIdleOptions = {},
): Promise<StopIdleVerdict> {
  const wrapper = getRpcSession(sessionId);
  if (!wrapper) return "missing";
  if (!wrapper.isAlive()) return "not-alive";
  if (wrapper.isRunning()) return "running";
  const shutdown = wrapper.shutdown("shutdown").catch((error: unknown) => {
    console.error("[pi-web] stopIdleRpcSession shutdown failed:", error instanceof Error ? error.message : error);
  });
  if (!opts.force) {
    await shutdown;
    return wrapper.isAlive() ? "still-alive" : "stopped";
  }
  // Forced release of an idle handle: a shutdown that never settles (a wedged attach, a stuck
  // extension shutdown hook) used to keep the session "alive" forever, so an explicit archive
  // was refused with "session is open" even though nothing was running. Give the graceful path
  // a bounded window, then destroy the wrapper anyway and drop every registry alias so the
  // alive set stops reporting it. Running sessions are still refused above (never killed).
  const timeoutMs = Math.max(0, opts.timeoutMs ?? 3000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    shutdown,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!wrapper.isAlive()) return "stopped";
  console.warn(`[pi-web] force-releasing idle session ${sessionId}: shutdown did not settle within ${timeoutMs}ms`);
  try {
    wrapper.destroy("shutdown");
  } catch (error) {
    console.error("[pi-web] force release destroy failed:", error instanceof Error ? error.message : error);
  }
  const registry = getRegistry();
  for (const [key, handle] of registry) {
    if (handle === wrapper) registry.delete(key);
  }
  return wrapper.isAlive() ? "still-alive" : "stopped";
}

/** Verdict of stopIdleRpcSession (disk-mutation guards act on it). */
export type StopIdleVerdict = "stopped" | "running" | "not-alive" | "missing" | "still-alive";

/**
 * Destroy a live rpc session regardless of its running state — the process-level
 * last resort (hosting panel's PID stop). Unlike stopIdleRpcSession this does
 * not refuse running sessions: the turn is abandoned outright (abortBash +
 * cancelExtensionUi + inner dispose), registry aliases are dropped, and SSE
 * listeners are told the session ended. Never throws.
 */
export function destroyRunningRpcSession(sessionId: string): "destroyed" | "missing" {
  const wrapper = getRpcSession(sessionId);
  if (!wrapper) return "missing";
  try {
    wrapper.destroy("shutdown");
  } catch (error) {
    console.error("[pi-web] destroyRunningRpcSession destroy failed:", error instanceof Error ? error.message : error);
  }
  const registry = getRegistry();
  for (const [key, handle] of registry) {
    if (handle === wrapper) registry.delete(key);
  }
  return "destroyed";
}

/** Options for stopIdleRpcSession. */
export interface StopIdleOptions {
  /** Force-release an idle wrapper: bound the graceful shutdown, then destroy it and drop its
   *  registry aliases. Used by explicit user archive/delete — an idle-but-open handle must not
   *  block disk changes forever. Running sessions are never affected. */
  force?: boolean;
  /** Graceful window before the forced destroy (force only). Default 3000 ms. */
  timeoutMs?: number;
}

/** One registered wrapper as the debug panel reads it (lib/debug-snapshot.ts). */
export interface RpcSessionDebugEntry {
  snapshot: DebugWrapperSnapshot;
  /** Matches liveness providers registered by file; never sent to the browser. */
  sessionFile: string | null;
  /** The MCP host's state; read for the session the panel shows only. */
  readMcp(): DebugMcpHost | null;
}

type MaybeStaleWrapper = Partial<Pick<AgentSessionWrapperImpl, "isAlive" | "isRunning" | "getDebugSnapshot" | "getMcpDebugSnapshot">>;

/** A wrapper built before a hot reload has no getDebugSnapshot(): only state and running are known. */
function staleWrapperSnapshot(sessionId: string, wrapper: MaybeStaleWrapper): DebugWrapperSnapshot {
  let alive = false;
  let running = false;
  try { alive = typeof wrapper.isAlive === "function" && wrapper.isAlive() === true; } catch { /* unknown: closing */ }
  try { running = typeof wrapper.isRunning === "function" && wrapper.isRunning() === true; } catch { /* unknown: idle */ }
  return {
    sessionId,
    state: alive ? "alive" : "closing",
    stale: true,
    subagent: false,
    chatOnly: false,
    createdAt: null,
    startedAt: null,
    closingAt: null,
    extensions: "none",
    run: {
      running,
      streaming: false,
      promptRunning: false,
      pendingPrompts: 0,
      bashRunning: false,
      compacting: false,
      retrying: false,
      queuedMessages: 0,
      waitingForMcp: false,
      runningTools: 0,
      mutatingCommands: 0,
      replacement: null,
    },
    idle: { timeoutMs: SESSION_IDLE_TIMEOUT_MS, nextCheckAt: null, lastResetAt: null, forcedByStop: false },
    awaitingInput: false,
    pendingUiRequests: 0,
    customUis: 0,
    eventListeners: 0,
    lastEvent: null,
    lastCommand: null,
  };
}

/**
 * Every registered wrapper, closing ones included, for the debug panel. Reads the registry
 * global itself (getRegistry() installs process handlers) and only reads each wrapper: one
 * that fails to describe itself is listed as stale rather than failing the rest.
 */
export function getRpcSessionDebugSnapshots(): RpcSessionDebugEntry[] {
  const registry = globalThis.__piSessions;
  if (!(registry instanceof Map)) return [];
  const entries: RpcSessionDebugEntry[] = [];
  for (const [key, session] of registry) {
    const wrapper = session as MaybeStaleWrapper & { readonly sessionFile?: unknown };
    let snapshot: DebugWrapperSnapshot;
    try {
      snapshot = typeof wrapper.getDebugSnapshot === "function"
        ? wrapper.getDebugSnapshot()
        : staleWrapperSnapshot(key, wrapper);
    } catch {
      snapshot = staleWrapperSnapshot(key, wrapper);
    }
    if (!snapshot.sessionId) snapshot = { ...snapshot, sessionId: key };
    let sessionFile: string | null = null;
    try {
      sessionFile = typeof wrapper.sessionFile === "string" && wrapper.sessionFile ? wrapper.sessionFile : null;
    } catch { /* matched by id only */ }
    entries.push({
      snapshot,
      sessionFile,
      readMcp: () => typeof wrapper.getMcpDebugSnapshot === "function" ? wrapper.getMcpDebugSnapshot() : null,
    });
  }
  return entries;
}

/** The start and close history of a session id; null when no wrapper was started for it. */
export function getRpcSessionLifecycle(sessionId: string): DebugSessionLifecycle | null {
  const lifecycle = readSessionLifecycles()?.get(sessionId);
  if (!lifecycle || typeof lifecycle.starts !== "number") return null;
  return {
    starts: lifecycle.starts,
    firstStartedAt: lifecycle.firstStartedAt,
    lastStartedAt: lifecycle.lastStartedAt,
    lastClosedAt: lifecycle.lastClosedAt ?? null,
  };
}

/**
 * The startRpcSession() calls under way with no alive wrapper yet: a lock outlives the
 * wrapper's registration while a deferred model is switched to. `__new__…` and
 * `__recreate__…` keys name a start whose id pi has not chosen yet; once its wrapper is
 * registered, the key is looked up under that id.
 */
export function getRpcStartingSessionIds(): string[] {
  const locks = globalThis.__piStartLocks;
  if (!(locks instanceof Map)) return [];
  const sessions = globalThis.__piSessions;
  const registered = globalThis.__piStartRegisteredIds;
  const ids: string[] = [];
  for (const key of locks.keys()) {
    const registeredId = registered instanceof Map ? registered.get(key) : undefined;
    const id = typeof registeredId === "string" && registeredId ? registeredId : key;
    const wrapper = sessions instanceof Map ? sessions.get(id) as MaybeStaleWrapper | undefined : undefined;
    let alive = false;
    try { alive = typeof wrapper?.isAlive === "function" && wrapper.isAlive() === true; } catch { /* starting */ }
    if (!alive) ids.push(key);
  }
  return ids;
}

export function getCompletionNotificationSuppressedRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning() && session.hasSuppressedCompletionNotifications()) {
      ids.add(session.sessionId || sessionId);
    }
  }
  return [...ids];
}

/** The model runtime of a subagent child's parent, while the parent's session is open here. */
function openParentModelRuntime(entries: readonly SessionEntry[]): ModelRuntime | undefined {
  const parentId = readSubagentParentSessionId(entries);
  const parent = parentId ? getRegistry().get(parentId) : undefined;
  return parent?.isAlive() ? parent.inner.modelRuntime as ModelRuntime : undefined;
}

/**
 * Offline session stats (2026-09-15): a read-only answer when no wrapper
 * exists — aggregates directly from the session file and never starts a
 * runtime. Serves the lazy get_session_stats: opening a session page / stats
 * panel is often just a glance; it should not cold-start a full agent (with
 * extensions/MCP/child processes), nor should this instance fabricate a
 * stale in-memory wrapper masking other ends' progress. Same semantics as
 * the online version (computeSessionStats), only missing the runtime-only
 * contextUsage. Session-file opening is consolidated in this module (do not
 * repeat SessionManager.open in other routes — avoids divergent read opens).
 */
export function getOfflineSessionStats(sessionId: string, sessionFile: string): Record<string, unknown> {
  const sm = SessionManager.open(sessionFile);
  const entries = sm.getEntries();
  return {
    ...computeSessionStats(entries as unknown as SessionEntry[]),
    sessionId,
    sessionFile,
    sessionName: sm.getSessionName(),
    totalActiveMs: computeSessionTotalActiveMs(entries),
  };
}

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), pi generates its own id.
 * New sessions resolve enabledModels before construction so the initial model,
 * thinking pin, and SDK scopedModels share one settings snapshot.
 * Pass options.toolNames to pre-configure active tools (empty = all disabled).
 */
export function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapperImpl; realSessionId: string }> {
  // A subagent run's transcript (<parentDir>/<runDir>/run-N/session.jsonl) is a
  // normal session file: while its runner lives, the bridge-occupancy check in the
  // routes above attaches to the runner's socket (single writer) instead of letting
  // a local agent start here; once the runner is gone, opening it continues the
  // conversation like any other session.
  // ── Reserve the in-flight lock before the first await ──
  // The ownership probes in startReservedRpcSession() are asynchronous (a TUI bridge's
  // ownsFile, a detached wrapper's registry lookup). A second caller arriving in that
  // window used to see no in-flight lock and open the session again — two runtimes
  // writing one session file (the blank-twin shape the detached-wrapper gate exists to
  // prevent). The reservation is synchronous; startReservedRpcSession() releases it.
  const registry = getRegistry();
  const locks = getLocks();

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) return Promise.resolve({ session: existing, realSessionId: sessionId });

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  const closingWait = closingRpcSessionWait(sessionId);
  if (closingWait) {
    // Concurrent starts share this lock, then the one start that follows it.
    const waiting: Promise<{ session: AgentSessionWrapperImpl; realSessionId: string }> = closingWait.then(() => {
      if (locks.get(sessionId) === waiting) locks.delete(sessionId);
      return startRpcSession(sessionId, sessionFile, cwd, options);
    });
    locks.set(sessionId, waiting);
    return waiting;
  }

  const releaseLock = () => { if (locks.get(sessionId) === started) locks.delete(sessionId); };
  // The outer finally covers the early returns inside startReservedRpcSession() (a wrapper
  // that appeared while probing, a wrapper that owned the id all along): those never reach
  // its startup finally, and a leaked lock would block every later caller of this session
  // (setRpcSessionTools waits on it and re-enters on every turn).
  const started: Promise<{ session: AgentSessionWrapperImpl; realSessionId: string }> =
    startReservedRpcSession(sessionId, sessionFile, cwd, options, releaseLock)
      .finally(() => { releaseLock(); });
  locks.set(sessionId, started);
  return started;
}

async function startReservedRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options: RpcSessionStartOptions,
  releaseLock: () => void,
): Promise<{ session: AgentSessionWrapperImpl; realSessionId: string }> {
  // Open the manager before the first await: the page's read during this start reads it
  // (getStartingSessionManager) and a start writes through the manager a read just parsed.
  // A missing file is checked after the ownership gates, which refuse a claimed id first.
  let sessionManager: SessionManager | undefined;
  if (sessionFile) {
    if (existsSync(sessionFile)) {
      // The page's read of the session usually parsed the file just now: write through that
      // manager rather than parse it again. The read cache gives it up either way.
      sessionManager = takeSessionManager(sessionFile) ?? SessionManager.open(sessionFile, undefined);
    }
  } else {
    if (!cwd) throw new Error("cwd is required for a new session");
    // Pre-generate the session id instead of letting pi assign one AFTER the
    // AgentSession exists. Extension-facing hooks (collectAgentTools →
    // agentTools, dispatchAgentSession) need one consistent id, but for new
    // sessions the caller passes a one-time key (`__new__<uuid>`) that pi
    // never adopts — the id only becomes real after createAgentSessionFromServices.
    // Pre-generating it here means every hook sees the same id before and
    // after creation. randomUUID (v4) is fine: file names sort by their
    // timestamp prefix; the id is only a same-timestamp tiebreaker.
    // A reserved session (a real id another instance may append to later) is force-flushed:
    // create() is lazy, so one that never receives a prompt leaves no file, and the later
    // cross-instance append recreates it headerless (2026-12-13 orphan 75e9cc6e). A one-shot
    // `__…` key is local: its file lands with the first message, as pi's lazy create intends.
    sessionManager = SessionManager.create(cwd, undefined, { id: randomUUID() });
    if (sessionId && !sessionId.startsWith("__")) {
      try {
        (sessionManager as unknown as { _rewriteFile?: () => void })._rewriteFile?.();
        (sessionManager as unknown as { flushed?: boolean }).flushed = true;
      } catch (e) {
        console.warn("[rpc] reserved-session force-flush to disk failed (continuing):", e instanceof Error ? e.message : e);
      }
    }
  }
  const startingManagers = getStartingManagers();
  const forgetStartingManager = () => {
    if (sessionManager && startingManagers.get(sessionId) === sessionManager) startingManagers.delete(sessionId);
  };
  if (sessionFile && sessionManager) startingManagers.set(sessionId, sessionManager);
  try {
  // E18: a placeholder file is an external-session anchor (header + session_info
  // only). Opening it with the local pi runtime would create a second writer and
  // pollute the external session with pi messages. auto-name / fork / start must
  // all be refused here at the API boundary. Kept inside the reserved flight so
  // concurrent callers still share the same promise.
  if (sessionFile) {
    // E18: only refuse a REAL placeholder anchor. "" is the brand-new session
    // marker (the chat-only creation path), and a session_info-only file with no
    // header lines must not trip the guard either.
    const header = await readSessionHeaderAsync(sessionFile).catch(() => null) as { agent?: string; extId?: string } | null;
    if (header?.extId || (header?.agent && header.agent !== "pi")) {
      const error = new Error("This is an external session anchor; open it through its agent backend") as Error & { status?: number; code?: string };
      error.status = 400;
      error.code = "placeholder_session";
      throw error;
    }
  }
  const { toolNames, initialModel, allowInitialModelFallback, thinkingLevel } = options;
  // Brand-new creation (empty sessionFile = the SessionManager.create branch)
  // vs opening/resuming an existing session.
  // Only the former broadcasts sm:session-created after a successful startup
  // (cross-tab sidebar lists gain the row immediately).
  const isNewSession = !sessionFile;

  // ── Single-writer red-line master gate: a session file claimed by a TUI
  //    bridge never gets a local runtime ──
  // Every caller that creates sessions through here (queue-recovery,
  // context, auto-name, etc.) is protected by this gate; routes that need
  // bridged behavior should attachIfBridged before calling.
  // Files forked out by subagents are brand-new local files (the parent
  // marker is only a header reference) and belong to no bridge session —
  // callers pass skipBridgeCheck to skip explicitly.
  if (!options.skipBridgeCheck) {
    for (const p of listProviders()) {
      if (!p.ownsFile) continue;
      try {
        if (sessionFile && (await p.ownsFile(sessionFile))) {
          throw new BridgeOccupiedError(
            sessionFile,
            `claimed by backend "${p.type}"`,
          );
        }
      } catch (e) {
        if (e instanceof BridgeOccupiedError) throw e;
        console.error(`[rpc] ${p.type}.ownsFile failed:`, e instanceof Error ? e.message : e);
      }
    }
    // A detached wrapper owns — or is still launching — this session: a local runtime
    // here would be a SECOND writer. The ownsFile gate above cannot see it when the
    // session file does not exist yet (brand-new session), which is exactly the
    // 2026-11-23 blank-twin incident: the wrapper's pi created an empty session under
    // the same id while the local runtime wrote the real one. The registry entry is
    // the authority, and `holds()` also answers true for a launch in flight.
    try {
      const starter = await getWrapperStarter();
      const entry = starter?.describe(sessionId);
      if (starter && entry && (await starter.holds(sessionId))) {
        throw new BridgeOccupiedError(
          sessionFile || sessionId,
          `agent-starter: session ${sessionId} is hosted by a detached wrapper (${entry.socket})`,
        );
      }
    } catch (e) {
      if (e instanceof BridgeOccupiedError) throw e;
      // Probe failure must not block local opens (the wrapper family is an optimization).
      console.error("[rpc] detached-wrapper check failed:", e instanceof Error ? e.message : e);
    }
  }

  if (!sessionManager) {
    // A shutdown hook can delete the file while this start waits for disposal.
    // SDK open() creates a fresh session for a missing path, so check after the wait.
    invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
    throw refusal("Session not found", 404);
  }
  const sm: SessionManager = sessionManager;
  const requestedToolNames = options.toolNames === undefined
    ? undefined
    : validateSessionToolSelection(options.toolNames);
  // The in-flight lock is already ours (startRpcSession reserved it), so only a wrapper
  // that appeared during the probes above has to be honoured. A wrapper that started
  // shutting down in that window still has to finish writing its file before a
  // replacement opens the same path.
  const registry = getRegistry();
  const existing = registry.get(sessionId);
  if (existing?.isAlive()) { forgetStartingManager(); return { session: existing, realSessionId: sessionId }; }

  // ── Pre-broadcast running (old sessions light up "running" the moment
  //    startup begins, 2026-09-12) ──
  // startRpcSession's startup is heavy async work (createAgentSessionServices
  // extension loading + createAgentSessionFromServices agent process/history/
  // MCP startup; seconds to tens of seconds for an old session). Previously
  // the running broadcast only happened after startup finished and a prompt
  // was submitted (notifyRunningChange lives in the prompt branch) → the
  // sidebar tree's "running" spinner stayed dark for a long time (user
  // report: "after restarting, sending a message to an old session took ages
  // to reflect"). Here the sessionId enters the starting set and broadcasts
  // at the very start: getRunningRpcSessionIds merges the starting set → the
  // SSE running frame reaches the frontend immediately; the startup outcome
  // (success: wrapper registered and takes over; failure: startup throws) is
  // finalized by the IIFE's finally below, which broadcasts the exit
  // (snapshot dedup prevents duplicate broadcasts on the success path).
  // New sessions (empty sessionFile) do not broadcast here: their sessionId
  // is a one-shot __new__ placeholder key and the list row is not on disk
  // yet; they go through the existing sm:session-created + pendingDraft
  // draft-row channel.
  if (!isNewSession) {
    getStartingSessionIds().add(sessionId);
    notifyRunningChange();
  }

  // The file's header id is authoritative for every hook below (the caller's
  // key may be a temp `__new__…` key), so read the id back from the manager.
  const smId = sm.getSessionId();
  const sessionCwd = sm.getCwd();
  const sessionEntries = sm.getEntries();
  const hasPersistedSubagentSnapshot = sessionFile && hasSubagentResourceSnapshot(sessionEntries);
  const subagentResources = sessionFile
    ? readSubagentSessionResources(sessionEntries)
    : null;
  if (hasPersistedSubagentSnapshot && !subagentResources) {
    throw new Error("Invalid subagent resource snapshot");
  }
  // A child runs on its parent's model runtime, as at spawn (lib/subagent-runtime.ts): the
  // parent's model may come from a provider only the parent's extensions registered. A child
  // whose parent is not open (after a restart) builds its own, as any session does.
  const parentModelRuntime = subagentResources
    ? options.parentModelRuntime ?? openParentModelRuntime(sessionEntries)
    : undefined;
  const persistedToolNames = subagentResources
    ? undefined
    : readSessionToolSelection(sessionEntries);
  const pinnedToolNames = subagentResources?.tools ?? persistedToolNames ?? requestedToolNames;
  if (!subagentResources && persistedToolNames === undefined && requestedToolNames !== undefined) {
    appendSessionToolSelection(sm, requestedToolNames);
  }
  const subagentLoadsResources = Boolean(
    subagentResources?.loadExtensions || subagentResources?.loadSkills || subagentResources?.codemode || subagentResources?.mcp,
  );
  const chatOnly = pinnedToolNames?.length === 0 && !subagentLoadsResources;
  // A side chat (ADR 0007) starts as a normal session, or as Chat only, with fewer tools.
  const isSideChat = hasSideMetadata(sessionEntries);
  if (isSideChat && !readSideRelation(sessionEntries)) throw new Error("Invalid side chat metadata");
  const sideChatTools = isSideChat && !chatOnly;
  const sideSystemMessages = sideChatTools
    ? sm.getBranch().flatMap((entry) => (
        entry.type === "message" && entry.message.role === "system" ? [entry.message] : []
      ))
    : [];
  const selectedToolNames = sideChatTools
    ? sideRequestToolNames(pinnedToolNames, sideSystemMessages)
    : pinnedToolNames;
  const finishStartingSession = trackStartingSession(sessionCwd);
  // New-session draft-row pre-broadcast (2026-09-12): sm:session-created used
  // to publish only after startup completed (the IIFE tail) — the sidebar
  // tree's draft row waited for the whole startup (extensions/agent process/
  // history loading; seconds to tens of seconds). smId is
  // available synchronously once pre-generated by SessionManager.create
  // (= inner.sessionId after startup; see the Pre-generate comment above), so
  // broadcasting at the very start → the frontend records the pendingDraft
  // draft row immediately (the new session appears in the sidebar tree at
  // once), then promotes once the jsonl lands and the list refreshes. The
  // original IIFE-tail broadcast stays as a fallback for the SSE-not-yet-
  // connected window (the frontend's onSessionCreatedFrame is idempotent;
  // duplicate frames are harmless).
  if (isNewSession) {
    notifySessionCreated(smId, sessionCwd, "start");
  }
  const starting = (async () => {
    // Some extensions access the SDK's global theme even outside the terminal UI.
    if (!chatOnly) initTheme();
    const agentDir = getAgentDir();

    // Determine which tools to pass based on requested toolNames.
    // Since v0.68.0, session creation expects string[] tool names instead of Tool[] instances.
    // A subagent's tools come from its snapshot (subagentToolOptions() below).
    let toolsOption: string[] | undefined;
    if (!subagentResources && selectedToolNames !== undefined) {
      // toolNames === [] -> "all off" (an empty allow-list disables every tool).
      // Otherwise DO NOT pass a builtin-only allow-list: passing CODING_TOOL_NAMES
      // set allowedToolNames to coding builtins only, which filtered every
      // extension/package-provided tool (e.g. subagents, web access) out of the
      // tool registry — so they were unavailable in Pi Web sessions even though the
      // `pi` CLI keeps them. Leaving the allow-list unset lets the SDK register all
      // tools (and activate extension tools); we narrow the ACTIVE set below.
      toolsOption = selectedToolNames.length === 0 ? [] : undefined;
    }

    // Build services first so extension-registered providers are available
    // before the SDK restores the saved model from the session file.
    // Gate untrusted project extensions so opening a repository does not run
    // its .pi/extensions code automatically (see lib/project-trust.ts, #236).
    const trustReloadOptions = subagentResources
      ? subagentLoadsResources
        ? projectTrustReloadOptions(sessionCwd, agentDir)
        : undefined
      : chatOnly
        ? undefined
        : projectTrustReloadOptions(sessionCwd, agentDir);
    // Trusted only by the folder's decision, as `syncProjectTrust()` reads it: created trusted
    // by default, a session that resolves no trust on load (a subagent that loads no
    // resources, Chat only) read the project settings of a folder never trusted.
    const settingsManager = SettingsManager.create(sessionCwd, agentDir, {
      projectTrusted: getProjectTrustStatus(sessionCwd, agentDir).trusted,
    });
    // A side chat's allow-list is its parent's full tool list, so its request
    // matches the parent's and reuses the parent's prompt cache; what it may
    // run is cut to SIDE_TOOLS by the side tool policy extension below. Left
    // unset when the parent recorded no tools (older transcripts): pi's
    // default loadout then, which is what the parent ran.
    if (sideChatTools && selectedToolNames !== undefined && selectedToolNames.length > 0) {
      toolsOption = resolveShellTools(selectedToolNames, settingsManager.getDefaultTools());
    }
    // Chat-only sessions and subagents that replace Pi's prompt send an exact
    // system prompt. The prompt is resolved at prompt time through this inline
    // extension: it may read the session's context files, which exist only
    // after the session is created, so the getter is filled in below.
    const exactSystemPromptRef: { current?: () => string } = {};
    const exactSystemPromptExtension = createExactSystemPromptExtension(() => exactSystemPromptRef.current?.());
    // codemode, tool-search, and mcp, as the pi CLI loads them, and the host that decides
    // which MCP servers the session connects (ADR 0006).
    const commandEnvironment = () => ({
      ...sessionCommandEnvironment(agentDir, sm.getSessionId()),
      ...sessionBrowserEnvironment(agentDir, sm.getSessionId()),
    });
    const builtins = subagentResources || chatOnly || sideChatTools
      ? undefined
      : await createPiWebBuiltinExtensions({
        agentDir,
        commandEnvironment,
        browserSpawnArgs: () => sessionChromeDevtoolsArgs(agentDir, sm.getSessionId()),
      });
    // A side chat loads only `codemode`, where a normal session loads all three (ADR 0007).
    const sideBuiltins = sideChatTools ? await createSideChatBuiltinExtensions() : [];
    const subagentCodemode = subagentResources?.codemode
      ? await createSubagentCodemodeExtension({
          agentDir,
          cwd: sessionCwd,
          projectTrusted: () => settingsManager.isProjectTrusted(),
        })
      : undefined;
    const subagentMcp = subagentResources?.mcp
      ? await createSubagentMcpExtensions({
          agentDir,
          cwd: sessionCwd,
          projectTrusted: () => settingsManager.isProjectTrusted(),
          codemode: subagentResources.codemode === true,
        })
      : undefined;
    const subagentExactPrompt = subagentResources
      ? subagentResources.exactSystemPrompt
        ?? (chatOnly ? subagentResources.appendSystemPrompt[0] ?? "" : undefined)
      : undefined;
    const skillsBinding = subagentResources ? createSubagentSkillsBinding({
      loadSkills: subagentResources.loadSkills,
      skills: subagentResources.skills,
      exactSystemPrompt: subagentExactPrompt,
    }) : undefined;
    const subagentProjectCommandExtensions = subagentResources && !chatOnly
      ? createProjectCommandShellExtensions({
          cwd: sessionCwd,
          settings: settingsManager,
          tools: subagentResources.tools,
        })
      : [];
    const subagentExtensionFactories = [
      // A shared runtime has the provider already, from the parent's own load.
      ...(parentModelRuntime ? [] : [llamaCppExtension]),
      ...(subagentCodemode ? [subagentCodemode] : []),
      ...(subagentMcp && subagentResources
        ? [...subagentMcp.extensions, createSubagentMcpPolicyExtension(() => subagentResources)]
        : []),
      ...(skillsBinding?.loaderOptions.extensionFactories ?? []),
      ...subagentProjectCommandExtensions,
    ];
    const subagentBaseLoaderOptions = subagentResources
      ? subagentExtensionLoaderOptions(subagentResources, configuredPackageRoots(sessionCwd, agentDir, settingsManager))
      : undefined;
    const subagentExtensionsOverride = subagentBaseLoaderOptions && subagentProjectCommandExtensions.length > 0
      ? (base: Parameters<typeof preferUserProjectCommandExtensions>[0]) => preferUserProjectCommandExtensions(
          subagentBaseLoaderOptions.extensionsOverride ? subagentBaseLoaderOptions.extensionsOverride(base) : base,
        )
      : subagentBaseLoaderOptions?.extensionsOverride;
    const eventBus = createEventBus();
    eventBus.on("pi-mcp-adapter/status/v1", (data) => {
      try { recordMcpAdapterRuntimeSnapshot(smId, sessionCwd, data); } catch { /* status snapshots never affect a session */ }
    });
    const webPlugins = new WebPluginHost(eventBus);
    // Before any wrapper exists: an extension's footer reads the git branch as it is created.
    await prepareGitBranchSource();
    const services = await createAgentSessionServices({
      cwd: sessionCwd,
      agentDir,
      ...(parentModelRuntime ? { modelRuntime: parentModelRuntime } : {}),
      settingsManager,
      resourceLoaderOptions: {
        // The web plugin host hears this bus before any extension loads (ADR 0008).
        eventBus,
        ...(subagentResources
        ? {
            ...subagentBaseLoaderOptions,
            ...(subagentExtensionsOverride ? { extensionsOverride: subagentExtensionsOverride } : {}),
            ...skillsBinding!.loaderOptions,
            extensionFactories: subagentExtensionFactories,
            ...subagentPromptLoaderOptions({
              appendSystemPrompt: subagentResources.appendSystemPrompt,
              exactSystemPrompt: subagentExactPrompt,
            }),
          }
        : chatOnly
          ? { ...CHAT_ONLY_RESOURCE_LOADER_OPTIONS, extensionFactories: [exactSystemPromptExtension] }
        : {
            additionalExtensionPaths: bundledPiPluginPaths(),
            extensionFactories: [
              llamaCppExtension,
              ...(builtins?.extensions ?? sideBuiltins),
              createReadOnlyMcpPolicyExtension(),
              ...(sideChatTools
                ? [createSideChatToolPolicyExtension(resolveShellTools(
                    sideExecutableToolNames(pinnedToolNames, sideSystemMessages),
                    settingsManager.getDefaultTools(),
                  ))]
                : []),
              createProjectCommandBashExtension({
                cwd: sessionCwd,
                settings: settingsManager,
                commandEnvironment,
              }),
              createProjectCommandPowerShellExtension({ cwd: sessionCwd, commandEnvironment }),
              createSubagentExtension(
                SUBAGENT_CONTROLLER.extensionRuntime,
                () => listSubagentProfiles(sessionCwd),
                isBuiltInSubagentsEnabled,
              ),
            ],
// [fork] Conflict-plugin mechanism: packages declared in pi-web
// extension manifests' conflicts (e.g. the original pi-subagents)
// are disabled entirely when assembling the SDK load result
// (duplicate tool registration conflicts).
            extensionsOverride: (base) => dropAitiBridgeConnectorExtension(preferUserPowerShellExtension(
              preferUserBashExtension(preferPiWebSubagentExtension(disableConflictingExtensions(base, globalThis.__piWebExt))),
            )),
          }),
      },
      ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
    });
    if (subagentResources?.codemode
      && !services.resourceLoader.getExtensions().extensions.some((extension) => extension.tools.has("codemode"))) {
      throw new Error("Code mode is unavailable: builtin:codemode was not registered");
    }
    // Plan M: collect extension-injected agent tools (in-process direct, zero config).
    // Use the manager's real id (see above): for new sessions the caller's
    // key is a temp `__new__…` value the extensions would otherwise snapshot
    // into tool-closure identities (agentKey) that never match the id later
    // used by dispatchAgentSession/onAgentSettled.
    const extAgentTools: ToolDefinition[] = (() => {
      try { return getExtRegistry().collectAgentToolsWith({ sessionId: smId, cwd: sessionCwd }, options.enableExtTools); } catch (e) { console.error("[pi-web] collectAgentTools failed:", e instanceof Error ? e.message : e); return []; }
    })();
    const enabledModels = services.settingsManager.getEnabledModels();
    const scope = filterDisabledFromScope(await resolveVisibleModels(services.modelRuntime, enabledModels));
    // A provider an extension registers only at session_start (lib/deferred-provider-models.ts)
    // has no model in this runtime yet: build on the default, switch once extensions are bound.
    const deferredInitialModel = initialModel && !services.modelRuntime.getModel(initialModel.provider, initialModel.modelId)
      ? findDeferredModel(services.modelRuntime, initialModel.provider, initialModel.modelId)
      : undefined;
    // Chat only loads no extensions, so that switch never comes: refuse the model the browser chose.
    if (chatOnly && deferredInitialModel && !allowInitialModelFallback) {
      throw chatOnlyExtensionModelError(deferredInitialModel.provider, deferredInitialModel.id);
    }
    // A model outside `enabledModels` is a valid explicit choice, as pi's --model with --models.
    const availableModels = await services.modelRuntime.getAvailable();
    const effectiveInitialModel = initialModel && !deferredInitialModel && (
      !allowInitialModelFallback
      || availableModels.some((model) => model.provider === initialModel.provider && model.id === initialModel.modelId)
    )
      ? initialModel
      : undefined;
    const defaultProvider = services.settingsManager.getDefaultProvider();
    const defaultModelId = services.settingsManager.getDefaultModel();
    const defaultModel = defaultProvider && defaultModelId
      ? { provider: defaultProvider, modelId: defaultModelId }
      : undefined;
    const branch = sm.getBranch();
    // System messages carry the prompt and tool loadout, not a conversation.
    const hasExistingMessages = branch.some((entry) => entry.type === "message" && entry.message.role !== "system");
    const savedModel = hasExistingMessages
      ? getLatestModelChange(branch)
      : null;
    const restoredModel = savedModel
      ? services.modelRuntime.getModel(savedModel.provider, savedModel.modelId)
      : undefined;
    const initial = hasExistingMessages ? null : selectInitialModelScope(scope, {
        ...(effectiveInitialModel ? { requestedModel: effectiveInitialModel } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        availableModels,
      });
    const startupModel = restoredModel && services.modelRuntime.hasConfiguredAuth(restoredModel.provider)
      ? restoredModel
      : initial?.model;
    // A registered default the session starts on is in scope with deferred models counted too
    // (globs and exact entries only gain matches), unless the scope fell back to every model.
    const startsOnDefault = Boolean(initial?.model && defaultModel
      && initial.model.provider === defaultModel.provider && initial.model.id === defaultModel.modelId
      && (scope.scopedModels.length > 0 || !enabledModels?.some((pattern) => pattern.trim())));
    // pi's pick with deferred providers counted in, as /api/models shows it (#1240): a deferred
    // model asked for gets its enabledModels pin; with no usable model asked for, the browser shows
    // that pick and sends none, so a deferred pick is switched to as well.
    const deferredStartup = !hasExistingMessages && !chatOnly && (deferredInitialModel || (!effectiveInitialModel && !startsOnDefault))
      ? await findDeferredStartupModel(services.modelRuntime, enabledModels, deferredInitialModel
        ? { requestedModel: { provider: deferredInitialModel.provider, modelId: deferredInitialModel.id } }
        : defaultModel ? { defaultModel } : {})
      : undefined;
    const deferredModel = hasExistingMessages
      ? savedModel && !restoredModel
        ? findDeferredModel(services.modelRuntime, savedModel.provider, savedModel.modelId)
        : undefined
      : deferredInitialModel ?? deferredStartup?.model;
    // set_model applies the model's modelThinkingLevels entry, else defaultThinkingLevel, else keeps
    // the current level: the stand-in model's (clamped, or its own pin). Apply what pi's
    // createAgentSession gives this model at startup instead: a resumed session's last saved level,
    // else the default; a new one's requested level, else the model's enabledModels pin, its
    // modelThinkingLevels entry, else the default.
    const deferredThinkingLevel = !deferredModel
      ? undefined
      : hasExistingMessages
        ? (branch.findLast((entry) => entry.type === "thinking_level_change")?.thinkingLevel as ThinkingLevel | undefined)
          ?? services.settingsManager.getDefaultThinkingLevel()
          ?? SDK_DEFAULT_THINKING_LEVEL
        : thinkingLevel
          ?? deferredStartup?.thinkingLevelPin
          ?? services.settingsManager.getModelThinkingLevel(deferredModel.provider, deferredModel.id)
          ?? services.settingsManager.getDefaultThinkingLevel()
          ?? SDK_DEFAULT_THINKING_LEVEL;
    // The extension's model a Chat-only session wanted (saved, chosen or default); a prompt names
    // it when the session ended up with no model at all.
    const chatOnlyExtensionModel = chatOnly
      ? deferredModel ?? (!hasExistingMessages && defaultProvider && defaultModelId
        ? findDeferredModel(services.modelRuntime, defaultProvider, defaultModelId)
        : undefined)
      : undefined;
    const { session: inner, modelFallbackMessage } = await createAgentSessionFromServices({
      services,
      sessionManager: sm,
      ...(startupModel ? { model: startupModel } : {}),
      ...(initial?.thinkingLevel ? { thinkingLevel: initial.thinkingLevel } : {}),
      ...(scope.scopedModels.length > 0 ? { scopedModels: [...scope.scopedModels] } : {}),
      ...(subagentResources
        ? subagentToolOptions(subagentResources)
        : toolsOption !== undefined ? { tools: toolsOption } : {}),
      ...(options.subagent?.excludeTools?.length ? { excludeTools: options.subagent.excludeTools } : {}),
      // Plan M: extension-injected agent tools (in-process direct, zero config)
      ...(extAgentTools.length > 0 ? { customTools: extAgentTools } : {}),
    });

    // A pinned selection replaces only the coding tools of the SDK's initial loadout, which
    // already holds the extension tools pi activates on registration and whatever
    // `defaultTools` names (such as `+codemode`), so installed extensions stay usable in
    // Pi Web just like in the `pi` CLI.
    if (!subagentResources && !chatOnly) {
      const initialToolNames = inner.getActiveToolNames();
      inner.setActiveToolsByName(
        resolveActiveToolNames(inner, selectedToolNames ?? initialToolNames, initialToolNames),
      );
    }

    skillsBinding?.setActiveToolsGetter(() => inner.getActiveToolNames());
    const exactSystemPrompt = subagentResources
      ? skillsBinding!.getExactSystemPrompt
      : chatOnly
        ? () => contextFilesSystemPrompt(inner.resourceLoader.getAgentsFiles().agentsFiles)
        : undefined;
    exactSystemPromptRef.current = exactSystemPrompt;
    const mcpHost = builtins?.mcpHost ?? subagentMcp?.mcpHost;
    const startupIssues = collectStartupIssues({
      diagnostics: services.diagnostics,
      modelsJsonError: services.modelRuntime.getError(),
      extensions: services.resourceLoader.getExtensions(),
    });
    for (const issue of startupIssues) console.warn(`[pi-web] session ${inner.sessionId}: ${issue.message}`);
    // pi's "Could not restore model X. Using Y" holds unless the deferred switch below reaches X.
    // Without any model (pi's placeholder) its text sends to /login, a TUI command, and the model
    // picker already says "No models".
    const builtOnModel = inner.model && services.modelRuntime.getModel(inner.model.provider, inner.model.id);
    const restoreFallback = builtOnModel ? modelFallbackMessage : undefined;
    let restoreFallbackReported = false;
    const reportRestoreFallback = () => {
      if (!restoreFallback || restoreFallbackReported) return;
      restoreFallbackReported = true;
      console.warn(`[pi-web] session ${inner.sessionId}: ${restoreFallback}`);
      wrapper.addStartupIssue({ type: "warning", message: restoreFallback });
    };
    // Inside the binding, not after it: a session_start dialog may hold the binding until the page
    // shows it, which it can only once the start has answered (#1678).
    const switchToDeferredModel = deferredModel && !chatOnly
      ? async () => {
        // A model picked while session_start ran stands.
        const target = wrapper.pendingStartupModel();
        if (!target) return;
        let restored = false;
        try {
          await wrapper.send({ type: "set_model", provider: target.provider, modelId: target.id });
          restored = true;
          if (target.thinkingLevel) await wrapper.send({ type: "set_thinking_level", level: target.thinkingLevel });
        } catch (error) {
          console.error(`[pi-web] could not switch to ${target.provider}/${target.id}:`, error instanceof Error ? error.message : error);
        }
        if (!restored) reportRestoreFallback();
      }
      : undefined;
    const wrapper = new AgentSessionWrapperImpl(inner, {
      webPlugins,
      rememberWebCards: !chatOnly && !subagentResources && !isSideChat,
      exactSystemPrompt,
      chatOnly,
      onAgentRunComplete: (completedSessionId, _sessionName, outcome) => {
        void notifySessionComplete(completedSessionId, outcome).catch((error) => {
          console.error("[pi-web] failed to send completion push:", error instanceof Error ? error.message : error);
        });
      },
      onAwaitingInput: (waitingSessionId, sessionName, requestId, message) => {
        void notifySessionWaiting(waitingSessionId, runtimeNotificationTitle(sessionName, inner.sessionManager), requestId, message).catch((error) => {
          console.error("[pi-web] failed to send waiting push:", error instanceof Error ? error.message : error);
        });
      },
      suppressCompletionNotifications: Boolean(subagentResources) || isSideChat,
      ...(subagentResources
        ? { onDirectTurnSettled: (aborted: boolean) => SUBAGENT_CONTROLLER.settleDirectTurn(inner.sessionId, aborted) }
        : {}),
      ...(mcpHost ? { mcpHost } : {}),
      ...(chatOnlyExtensionModel ? { chatOnlyExtensionModel } : {}),
      sideChat: isSideChat,
      // An extension command's ctx.newSession(): a session of its own, started as any other (#2155).
      ...(subagentResources || isSideChat || chatOnly
        ? {}
        : {
          startNewSession: async (newSessionId: string, newSessionFile: string, newOptions: RpcSessionStartOptions) =>
            (await startRpcSession(newSessionId, newSessionFile, undefined, newOptions)).session,
        }),
      // A subagent's or side chat's tab would say again what its parent's page said.
      ...(subagentResources || isSideChat ? {} : { startupIssues: limitStartupNotices(startupIssues) }),
      ...(switchToDeferredModel && deferredModel
        ? {
          afterSessionStart: switchToDeferredModel,
          deferredStartupModel: { provider: deferredModel.provider, id: deferredModel.id, thinkingLevel: deferredThinkingLevel },
        }
        : {}),
    });
    // Subagent: inject the agent definition's systemPrompt (reorganized
    // context).
    // Must come after setActiveToolsByName — setActiveToolsByName rebuilds
    // systemPrompt (_systemPromptOverride ?? _baseSystemPrompt), so an
    // earlier injection would be overwritten.
    // Same mechanism as setForceEmptySystemPrompt (writes agent.state
    // directly).
    if (options.subagent?.systemPrompt && inner.agent?.state) {
      // SDK 1.1.0: read-only getter — rewrite the leading system message instead.
      const subLead = inner.agent.state.messages[0] as { role: string; content: unknown } | undefined;
      if (subLead && subLead.role === "system") subLead.content = options.subagent.systemPrompt;
    }
    const realSessionId = inner.sessionId as string;
    forgetStartingManager();
    const realSessionFile = inner.sessionFile as string | undefined;
    if (realSessionFile) cacheSessionPath(realSessionId, realSessionFile);
    // 代际守卫：本 wrapper 已被替换时不得注销继任者（registerRpcWrapper 的
    // onDestroy 守卫因单槽语义会被下面的分发注册覆盖——分发移到独立槽，守卫
    // 由 registerRpcWrapper 自己持有，不再在此重复）。
    wrapper.onAgentSessionEndDispatch((reason) => {
      try { forgetMcpAdapterRuntimeSnapshot(smId); } catch { /* best effort */ }
      // Plan M: notify extensions of session destruction. destroy ≠ the
      // session truly ending — a fork swapping wrappers and idle-GC recycling
      // both pass through here; pass the reason through as-is so extensions
      // can tell "session gone" from "wrapper recycled (the file remains and
      // will be rebuilt on next access)".
      try { getExtRegistry().dispatchAgentSessionEnd(realSessionId, reason); } catch { /* 已在外层兜底 */ }
    });
    // 注册注销守卫（同 registerRpcWrapper）：wrapper 被替换后不得注销继任者。
    wrapper.onDestroy(() => {
      if (registry.get(realSessionId) === wrapper) registry.delete(realSessionId);
    });
    const previousWrapper = registry.get(realSessionId);
    if (previousWrapper && previousWrapper !== wrapper && typeof previousWrapper.onDestroy === "function") {
      previousWrapper.onDestroy(() => {});
    }
    recordSessionStart(realSessionId);
    registry.set(realSessionId, wrapper);
    // When all tools are disabled, clear the system prompt entirely.
    // pi's buildSystemPrompt always produces a non-empty prompt even with no tools;
    // keep this forced after extension resource discovery and reloads as well.
    if (toolNames?.length === 0) {
      wrapper.setForceEmptySystemPrompt(true);
    }
    wrapper.loadQueueRecovery();
    wrapper.start();
    // Chat-only sessions stay extension-free (their session_start dispatch is
    // skipped, matching registerRpcWrapper's guard): a later explicit
    // beginExtensionBinding call still binds when a caller needs it.
    if (!wrapper.isChatOnly()) wrapper.beginExtensionBinding({ forceEmptySystemPrompt: toolNames?.length === 0 });
    // Registered after start(): the debug panel's starting-lock reads isAlive
    // through it, and a start whose wrapper is up must no longer count as starting.
    recordStartRegisteredId(sessionId, realSessionId);

    if (!switchToDeferredModel) reportRestoreFallback();
    if (!chatOnly) {
      // The start answers with the deferred model switched to, unless session_start waits on a dialog.
      if (switchToDeferredModel) await wrapper.waitForStateRead().catch(() => undefined);
      // Bound extensions may have registered providers a later model listing will not see. A
      // binding that failed never switched to the deferred model.
      void wrapper.waitUntilReady()
        .then(() => rememberProviderModels(inner.modelRuntime as ModelRuntime))
        .catch(() => reportRestoreFallback());
    }

    // Plan M: notify extensions of session startup (the devtools extension
    // registers agent identity + binds the push sink).
    // Session-info construction is centralized in
    // AgentSessionWrapperImpl.toAgentSessionInfo (shared by re-attachment after a
    // registry reload); once marked, registry.reload includes this session in
    // the re-attach set.
    try {
      wrapper.markAgentSessionHooksDispatched();
      getExtRegistry().dispatchAgentSession(wrapper.toAgentSessionInfo());
    } catch (e) { console.error("[pi-web] agent session start dispatch failed:", e instanceof Error ? e.message : e); }

    // Brand-new session creation broadcast (generalized page-event frame, SSE
    // straight to all tabs): cross-tab sidebar lists (session-manager
    // dock/panel) rely on it to immediately show sessions created by other
    // tabs or server-side (AI-helper invokes / emergency AI / scheduled tasks
    // / the ACP bridge), no longer relying only on the running frame's
    // indirect nudge (within the jsonl-not-yet-on-disk + 5s scan-cache window
    // both frames come up empty → the new session would stay invisible for a
    // long time). The client session-manager records a pendingDraft draft row
    // on receiving the frame; its existing bounded follow-up fetch chain
    // promotes it to a real row once on disk.
    if (isNewSession) {
      // Startup-completion tail fallback broadcast (same helper as the early broadcast; the client's
      // onSessionCreatedFrame is idempotent): covers the window where SSE wasn't connected yet when
      // the early broadcast fired.
      notifySessionCreated(realSessionId, sessionCwd, "start");
    }
    return { session: wrapper, realSessionId };
  })().finally(() => {
    releaseLock();
    forgetStartingManager();
    forgetStartRegisteredId(sessionId);
    finishStartingSession();
    // Startup-outcome finalizing broadcast: on success the wrapper is
    // registered (isRunning takes over; snapshot dedup prevents a duplicate
    // broadcast); on failure the starting-set removal → the broadcast drops
    // the id from the running set and the sidebar spinner exits
    // ("fail-then-exit" semantics).
    if (getStartingSessionIds().delete(sessionId)) notifyRunningChange();
  });

  return await starting;
  } catch (error) {
    forgetStartingManager();
    throw error;
  }
}

// ── Fork-local: running-state SSE primary channel infrastructure (upstream v0.8.11 removed this channel; our sidebar relies on it with slow polling as fallback, hence restored) ──
let lastRunningSnapshot = "";

function getRunningListeners(): Set<(ids: string[]) => void> {
  if (!globalThis.__piRunningListeners) globalThis.__piRunningListeners = new Set();
  return globalThis.__piRunningListeners;
}

/**
 * In-process local session factory (a globalThis seam, same pattern as
 * __piSubagentFactory).
 *
 * Extensions (loaded via jiti, unable to import "@/lib/rpc-manager") create/
 * open real pi sessions in this process via
 * `globalThis.__piLocalSessionFactory.start(...)`:
 * used by cc-connect bridging (the channels extension's ACP server → pi-web
 * sessions) and similar scenarios.
 * start's parameters and return value match startRpcSession — pass a one-shot
 * key (`__acp__<uuid>`) for new sessions, the real session id for reopening
 * (a registry hit reuses the wrapper already open in the UI).
 */
export function installLocalSessionFactory(): void {
  const g = globalThis as Record<string, unknown>;
  if (!g.__piLocalSessionFactory) g.__piLocalSessionFactory = { start: startRpcSession };
  // Phase B (channels bridge): non-local backend sessions (ACP: claude-code etc.)
  // through the session-provider hosting layer. Dynamic import defers the
  // rpc-manager ↔ session/index cycle. Cross-realm visible (same globalThis).
  g.__piChannelsBackendFactory = {
    providers: () =>
      listProviders().map((p) => ({ type: p.type, label: p.label, available: p.available ?? true })),
    create: async (opts: { providerType: string; cwd?: string; model?: { provider: string; id: string } }) => {
      const m = await import("./session/index.ts");
      return m.createSessionHandle({ providerType: opts.providerType, cwd: opts.cwd, model: opts.model });
    },
    get: async (id: string) => {
      const m = await import("./session/index.ts");
      return m.getHandle(id);
    },
  };
  // Channels ACP server ↔ host session index. The IM side (cc-connect) has no
  // filesystem knowledge of pi at all: session discovery, history and the
  // model catalogue are answered here in-process and shipped over ACP
  // (`session/list`, `_pi/history`, `_meta.pi.models`). Dynamic imports keep
  // the rpc-manager ↔ session-reader/models-load cycles out of module init.
  g.__piChannelsSessionIndex = {
    resolvePath: async (id: string) => resolveSessionPath(id),
    list: async (opts?: { cwd?: string }) => {
      const m = await import("./session-reader.ts");
      const all = await m.listAllSessions();
      const cwd = opts?.cwd ? String(opts.cwd) : "";
      return all
        .filter((s) => !s.parentSessionId && s.relation?.kind !== "subagent" && s.relation?.kind !== "side")
        .filter((s) => !cwd || s.cwd === cwd)
        .map((s) => ({
          sessionId: s.id,
          cwd: s.cwd,
          title: s.name || catalogFirstMessage(s.firstMessage || ""),
          updatedAt: s.modified,
          messageCount: s.messageCount,
          filePath: s.path,
        }));
    },
    history: async (id: string, limit?: number) => {
      const file = await resolveSessionPath(id);
      if (!file) return null;
      const m = await import("./session-reader.ts");
      const entries = m.getSessionEntries(file) as unknown as Array<Record<string, unknown>>;
      const out: Array<{ role: string; text: string; timestamp?: string }> = [];
      for (const e of entries) {
        if (e.type !== "message") continue;
        const msg = e.message as { role?: string; content?: unknown } | undefined;
        const role = msg?.role;
        if (role !== "user" && role !== "assistant") continue;
        const text = messageTextOf(msg?.content);
        if (!text) continue;
        out.push({ role, text, ...(typeof e.timestamp === "string" ? { timestamp: e.timestamp } : {}) });
      }
      const n = typeof limit === "number" && limit > 0 ? limit : 0;
      return n > 0 ? out.slice(-n) : out;
    },
    models: async (cwd: string) => {
      const m = await import("./models-load.ts");
      return m.loadModelsData(cwd || process.cwd());
    },
  };
}

/** Plain text of a pi message `content` (string or block array). */
function messageTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (typeof b === "string") { parts.push(b); continue; }
    if (b && typeof b === "object") {
      const o = b as { type?: string; text?: string };
      if (typeof o.text === "string") parts.push(o.text);
    }
  }
  return parts.join("\n").trim();
}

// Installed at module load (idempotent): loading this module in any realm
// sets globalThis.
// Do not rely on instrumentation.ts alone — under Next turbopack,
// instrumentation may run in a separate realm whose globalThis ≠ the main
// app realm; routes/extensions all load this module in the main realm, so
// setting it here guarantees the main realm has the seam too (extensions
// such as the channels ACP bridge create sessions through it).
installLocalSessionFactory();

/** Subscribe to running-session-id changes. Returns an unsubscribe function. */
export function subscribeRunningSessions(listener: (ids: string[]) => void): () => void {
  const listeners = getRunningListeners();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Waits for (and never starts) a session's rpc wrapper: lazy SSE (opening a
 * session page does not cold-start the runtime, 2026-09-15) suspends while
 * the wrapper does not exist; a real interaction (send/steer etc.) triggers
 * startRpcSession and the running broadcast then wakes and attaches it.
 * Event-driven (subscribeRunningSessions + notifyRunningChange), no polling.
 *
 * Returns an unsubscribe function that stops waiting; calls onReady exactly
 * once, synchronously, when the wrapper appears.
 */
export function waitForRpcSession(
  sessionId: string,
  onReady: (wrapper: AgentSessionWrapperImpl) => void,
): () => void {
  let stopped = false;
  let unsubscribe: (() => void) | null = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubscribe?.();
    unsubscribe = null;
  };
  const check = () => {
    if (stopped) return;
    const wrapper = getRpcSession(sessionId);
    if (!wrapper?.isAlive()) return;
    stop();
    onReady(wrapper);
  };
  unsubscribe = subscribeRunningSessions(() => check());
  // Closes the "first check → subscribe" window: the wrapper may already exist, or may have registered between the two steps.
  check();
  return stop;
}


/**
 * Recompute the running-session-id set and, if it changed since the last
 * notification, broadcast it to subscribers.
 */
export function notifyRunningChange(): void {
  const listeners = getRunningListeners();
  const ids = getRunningRpcSessionIds();
  if (listeners.size === 0) {
    // A future subscriber receives its own initial snapshot. Clear this one so
    // its first state transition cannot match stale state from an old listener.
    lastRunningSnapshot = "";
  } else {
    // The snapshot must distinguish "starting" from "registered" (2026-09-15):
    // judging by the id set alone, startup completion (starting removal +
    // wrapper registration) yields the same value and would be swallowed by
    // dedup — yet it is exactly the signal waitForRpcSession (lazy SSE
    // attachment) waits for.
    const snapshot = JSON.stringify({
      ids: [...ids].sort(),
      starting: [...getStartingSessionIds()].sort(),
    });
    if (snapshot !== lastRunningSnapshot) {
      lastRunningSnapshot = snapshot;
      for (const listener of listeners) {
        try { listener(ids); } catch { /* ignore listener errors */ }
      }
    }
  }
  // Restart-recovery P0: mirror the running set to disk (running-journal).
  // Reached only when the set truly changed (snapshot dedup); write failures
  // degrade silently. With no listeners the set may be unchanged — repeated
  // full writes are harmless.
  try {
    recordRunningEntries(collectRpcJournalEntries());
  } catch { /* the journal must never block the main path */ }
}

/** Currently running local sessions → journal snapshot (with sessionFile/cwd metadata). */
function collectRpcJournalEntries(): JournalEntry[] {
  const now = Date.now();
  const out: JournalEntry[] = [];
  for (const [key, session] of getRegistry()) {
    if (!session.isRunning()) continue;
    out.push({
      id: session.sessionId || key,
      sessionFile: session.sessionFile,
      cwd: session.cwd,
      kind: "local",
      updatedAt: now,
    });
  }
  return out;
}
