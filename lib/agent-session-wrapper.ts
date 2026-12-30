
// AgentSessionWrapper: the fork's in-process wrapper around one pi AgentSession —
// admission/parking, queue persistence and recovery, side chats, chat-only, project
// trust, extension binding, web cards, the debug surface — extracted from
// rpc-manager.ts into its own module (the upstream #1906 shape, so upstream's
// wrapper work lands here directly).

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import path from "path";
import { getAgentDir, SessionManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";

import { randomUUID } from "crypto";


import { deriveRunOutcome, type SessionLastRun } from "./run-outcome.ts";
import { isRecord } from "./is-record.ts";
import { liveOutputPreview } from "./message-display.ts";
import { noteProviderNetworkFailure } from "./server-internet.ts";
import { existsSync, mkdirSync, statSync, writeFileSync } from "fs";
import { isDeepStrictEqual } from "util";
import { validateAgentImages } from "./image-attachments.ts";
import { EXTENSION_REPORTED_CODE } from "./agent-client.ts";
import { cwdMissingError } from "./missing-cwd.ts";

import {
  createQueueEntry,
  loadQueueFile,
  removeQueue,
  saveQueue,
  type PendingRecoveryItem,
  type QueueEntry,
  type QueueEntryInput,
  type QueueImage,
  type QueueKind,
  type QueueTrashItem,
} from "./queue-store.ts";
import { invalidateModelsCache } from "./models-cache.ts";
import { invalidateModelRuntimeWithExtensions } from "./model-runtime.ts";
import { hasLiveDetachedRuns } from "./subagent-detached.ts";

import { findDeferredModel } from "./deferred-provider-models.ts";
import { isBlockingExtensionUiRequest } from "./extension-ui-queue.ts";
import { createProjectCommandBashOperations } from "./project-command-env.ts";

import { queryProviderQuotaSnapshot } from "./session/provider-quota.ts";
import { cacheSessionPath, getLatestModelChange, invalidateSessionListCache, invalidateSessionManagerCache, invalidateSessionPathCache, openSessionManager, readLatestSessionEntryId, readSessionHeaderAsync, resolveSessionPath } from "./session-reader.ts";
import { expandSessionReferences, resolveSessionReferenceForSend } from "./session-reference.ts";

import { computeLiveSessionTotalActiveMs, computeSessionTotalActiveMs } from "./session-timing.ts";
import { memoBySessionState } from "./session-entry-fold.ts";

import { getProjectTrustStatus } from "./project-trust.ts";

import { notifySessionCreated } from "./session-created-notify.ts";
import { hasActiveSessionLivenessProvider } from "./session-liveness.ts";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike, ExtensionUiContextLike, NavigateTreeOptions, ToolInfo } from "./pi-types.ts";
import type { BlockingExtensionUiRequest, ExtensionUiRequest, ExtensionUiResponse, NestedToolCall, SessionEntry, SessionMessageEntry } from "./types.ts";
import type { CustomUiInput } from "./custom-ui-input.ts";
import { getRegistry as getExtRegistry } from "./ext/registry.ts";
import type { AgentSessionInfo } from "./ext/types.ts";



import { WebPluginHost } from "./web-plugins.ts";

import {
  readSubagentSessionResources,
  SUBAGENT_CONTROL_TOOL_NAMES,
} from "./subagents.ts";
import type { SubagentActiveTool } from "./subagent-progress.ts";
import { hasSideMetadata } from "./side-session.ts";
import { SIDE_SESSION_NAME, sideChatNameFrom } from "./session-family.ts";

import { refusal } from "./errors.ts";
import { recordSessionClosed, recordSessionStart } from "./rpc-session-lifecycle.ts";
import type { AnyAgentEvent, ServerAgentEvent } from "./agent-event-wire.ts";

import { getLiveSubagentStatus, hasUnsettledSubagentRun } from "./subagent-runtime.ts";

import { resolveShellTools } from "./powershell-settings.ts";



import type { McpHost } from "./mcp-host.ts";
import type { DebugMcpHost, DebugWrapperSnapshot } from "./debug-types.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { ExtensionUiHost } from "./extension-ui-host.ts";
import { mcpPromptPreparation, type McpCommandCandidate } from "./mcp-command.ts";


import { AGENT_EVENT_REPLAY_MAX_AGE_MS, isNestedToolExecutionEvent, liveToolExecutionEvent, parallelToolCallIds } from "./agent-event-wire.ts";
import { collectStartupIssues, extensionErrorMessage, limitStartupNotices, type StartupIssue } from "./startup-issues.ts";
import { collectLiveSessionNotices, readNoticeSettings, shownNotices } from "./transcript-notices-server.ts";
import { readSessionToolSelection } from "./session-tool-selection.ts";
import { isThinkingLevel } from "./thinking-levels.ts";
import { writeUnflushedSession } from "./session-file-write.ts";



// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

type EventListener = (event: AgentEvent, seq?: number) => void;

/**
 * How many recent events a reconnecting stream may replay. Bounded memory on a long run; the
 * shared age limit (AGENT_EVENT_REPLAY_MAX_AGE_MS) bounds staleness on top of it.
 */
const EVENT_REPLAY_LIMIT = 200;

/**
 * Events a resume never replays: they end or reject the stream, so re-delivering an old one
 * would close a healthy reconnect and loop. Their effect is not lost either way (a stream that
 * attaches after them sees the dead handle and re-resolves, or the connected frame says it all).
 */
const TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set(["session_ended", "session_shutdown", "session_backend_dead"]);

/**
 * A prompt parked while a manual compaction runs. pi's SDK refuses prompts then
 * ("Cannot submit a prompt while compaction is in progress"), so the wrapper
 * holds the submission and flushes it FIFO at compaction end, as pi's TUI
 * `compactionQueuedMessages` does (interactive-mode.js).
 */
type ParkedPrompt = {
  message: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** The composer's steer / followUp; undefined: sent as a fresh prompt, parked as steer (the TUI's Enter). */
  streamingBehavior?: "steer" | "followUp";
  /** Settles the admission's `pendingPromptCount` (idempotent): on delivery, recall, Stop or a failed send. */
  settle: () => void;
  /** A flush is waiting for its admission; it stays a queue row (Recall, Stop) until then. */
  delivering?: boolean;
};

/** What Recall (and a backend that still recalls on Stop) hands back to the composer: the texts by queue, and the images. */
type RecalledPrompts = {
  steering: string[];
  followUp: string[];
  images?: Array<{ data: string; mimeType: string }>;
};
/** A queued entry Stop carries across the abort: pi's live queue (mirrored payloads) or a parked prompt. */
type StoppedQueueEntry = {
  entry: QueueEntry;
  /** Parked behind a compaction: it never ran pi's input hooks, so re-seating takes inner.steer/followUp. */
  parked: boolean;
};
/** `sessionName`: the live session's own title (its newest `session_info`), read without a disk scan; `outcome`: the fork's run outcome for the completion push. */
type AgentRunCompleteListener = (sessionId: string, sessionName: string | undefined, outcome?: SessionLastRun) => void;
/** `message`: what the dialog asks, as pi's program status reports it; empty when it names nothing. */
type AwaitingInputListener = (sessionId: string, sessionName: string | undefined, requestId: string, message: string) => void;

/** A run's dialog unanswered this long is pushed: someone at the page answers sooner. */
const AWAITING_INPUT_PUSH_DELAY_MS = 20_000;

/**
 * The extension command whose handler is running, set around pi's `prompt()` for a command.
 * A card its `custom()` claims is read from that command's extension folder, and one placed
 * in the panel calls `release`: the prompt is handed back, so the session is idle beside the
 * card, as pi's TUI reports it, instead of running until the UI closes.
 */
type CommandPromptScope = {
  wrapper: AgentSessionWrapper;
  command: McpCommandCandidate;
  release: () => void;
  /** The command was typed while an agent run was going: its own dialogs are not that run's. */
  duringRun: boolean;
};
const commandPromptScope = new AsyncLocalStorage<CommandPromptScope>();

/** What `ctx.newSession()` takes, as pi's `ExtensionCommandContext` declares it. */
type NewSessionOptionsLike = {
  parentSession?: string;
  setup?: (sessionManager: SessionManager) => Promise<void>;
  withSession?: (ctx: unknown) => Promise<void>;
};

/** Starts a replacement session as the registry starts any (`startRpcSession()` in lib/rpc-manager.ts). */
type StartNewSession = (sessionId: string, sessionFile: string, options: RpcSessionStartOptions) => Promise<AgentSessionWrapper>;

/** How often a replaced source looks whether the command that replaced it has ended. */
const REPLACED_SOURCE_POLL_MS = 50;

type ExtensionCommandContextActionsLike = {
  waitForIdle: () => Promise<void>;
  newSession: (options?: NewSessionOptionsLike) => Promise<{ cancelled: boolean }>;
  fork: () => Promise<{ cancelled: boolean }>;
  navigateTree: (targetId: string, options?: NavigateTreeOptions) => Promise<{ cancelled: boolean }>;
  switchSession: () => Promise<{ cancelled: boolean }>;
  reload: () => Promise<void>;
};

// `debugSnapshot` is optional: a host built before a hot reload lacks it.
export type WrapperMcpHost = Pick<McpHost, "prepareForPrompt" | "dispose"> & Partial<Pick<McpHost, "debugSnapshot">>;

export type AgentSessionWrapperOptions = {
  /** Web cards host (ADR 0008), wired by the start path; the inline UI layer reads it lazily. */
  webPlugins?: WebPluginHost;
  /** Remember this session's web cards per cwd for cross-session reuse. */
  rememberWebCards?: boolean;
  exactSystemPrompt?: () => string;
  chatOnly?: boolean;
  onAgentRunComplete?: AgentRunCompleteListener;
  /** A run parked on a dialog that nobody answered within the delay, once per request. */
  onAwaitingInput?: AwaitingInputListener;
  awaitingInputPushDelayMs?: number;
  suppressCompletionNotifications?: boolean;
  /** A subagent's wrapper: a run ended and nothing is left to do. */
  onDirectTurnSettled?: (aborted: boolean) => void;
  /** Connects the session's MCP servers before a prompt starts a run, and lets go of them when it closes (lib/mcp-host.ts). */
  mcpHost?: WrapperMcpHost;
  /** Chat only: the extension-provided model the session wanted, named when a prompt finds no model. */
  chatOnlyExtensionModel?: { provider: string; id: string };
  sideChat?: boolean;
  /**
   * The notices of what went wrong as the session started (lib/startup-issues.ts), told to every
   * stream it opens. Left out (a subagent, a side chat), the wrapper keeps none: its parent's page said them.
   */
  startupIssues?: readonly StartupIssue[];
  /**
   * Runs once session_start has run, as the last step of the first binding: what waits for the
   * binding (prompts, get_commands, get_state) sees what it did. Handles its own errors.
   */
  afterSessionStart?: () => Promise<void>;
  /** The deferred model (#1240) and level afterSessionStart switches to; see pendingStartupModel(). */
  deferredStartupModel?: StartupModelTarget;
  /**
   * Starts the session an extension command's `ctx.newSession()` opens. Absent (a subagent, a
   * side chat, a test wrapper), `ctx.newSession()` is cancelled, as before pi-web supported it.
   */
  startNewSession?: StartNewSession;
};

type StartupModelTarget = { provider: string; id: string; thinkingLevel?: string };

/** Startup notices kept for later streams: the loader's (capped), the model, then session_start errors. */
const STARTUP_NOTICE_LIMIT = 20;

/**
 * Notices kept for a stream that subscribes late. A command's output as a session opens
 * (`ctx.ui.notify()` from its handler) is emitted before the page's stream is up, and a
 * command writes no transcript entry: without a replay the page would show nothing, while
 * pi's TUI shows the line. Capped like the startup notices.
 */
const NOTICE_REPLAY_LIMIT = 20;

/**
 * Chat only loads no extensions, so a provider one registers is missing from its runtime (#804).
 * Said instead of "Model not found", or pi's "No API key found" for a session left without a model.
 */
export function chatOnlyExtensionModelError(provider: string, modelId: string): Error {
  return new Error(
    `${provider}/${modelId} is provided by an extension, and Chat only loads no extensions. Choose another model or tool preset.`,
  );
}

export const MCP_WAIT_STOPPED_MESSAGE = "Stopped while MCP servers were connecting; the message was not sent.";

/** A running `!` command's output tail kept for the page (UTF-16 units), and how often its last lines go out (createBashOutputSnapshots). */
const BASH_OUTPUT_TAIL_CHARS = 16 * 1024;
const BASH_OUTPUT_INTERVAL_MS = 150;

const IDLE_RESET_EVENT_TYPES = new Set([
  "agent_end",
  "agent_settled",
  "auto_compaction_end",
  "compaction_end",
]);

const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Resolves the PI_WEB_IDLE_TIMEOUT_MS environment variable into a session idle
 * timeout in milliseconds. An unset/blank value returns the 10-minute default,
 * `0` disables idle shutdown, and positive values up to Node's timer limit
 * (2147483647 ms) are used as-is. Invalid or out-of-range values fall back to
 * the default with a console warning.
 * @param rawValue Value to parse; defaults to the environment variable.
 */
export function resolveSessionIdleTimeoutMs(
  rawValue: string | undefined = process.env.PI_WEB_IDLE_TIMEOUT_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_IDLE_TIMEOUT_MS "${rawValue}", falling back to 10 minutes`);
  }
  return DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

/** Resolved once: the debug panel reads it rather than resolving the variable again, which warns. */
export const SESSION_IDLE_TIMEOUT_MS = resolveSessionIdleTimeoutMs();

/**
 * Upper bound for the agent_start → agent_settled window (see AgentSessionWrapper.armRunIntent).
 * A settled frame lost to an extension failure must not pin the running marker (and block idle
 * reaping) forever. 0 disables the guard for unusually long runs.
 */
const DEFAULT_RUN_INTENT_MAX_MS = 30 * 60 * 1000;
function resolveRunIntentMaxMs(): number {
  const raw = process.env.PI_WEB_RUN_INTENT_MAX_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_RUN_INTENT_MAX_MS;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
  console.warn(`[pi-web] invalid PI_WEB_RUN_INTENT_MAX_MS "${raw}", falling back to 30 minutes`);
  return DEFAULT_RUN_INTENT_MAX_MS;
}
const RUN_INTENT_MAX_MS = resolveRunIntentMaxMs();

const DEFAULT_SESSION_SHUTDOWN_DEADLINE_MS = 5_000;

/**
 * Resolves the PI_WEB_SHUTDOWN_DEADLINE_MS environment variable into the time
 * extensions get to handle `session_shutdown` before the wrapper disposes the
 * SDK session anyway. An unset/blank value returns the 5-second default, and
 * positive values up to Node's timer limit (2147483647 ms) are used as-is.
 * `0`, invalid and out-of-range values fall back to the default with a console
 * warning: shutdown always has a deadline.
 * @param rawValue Value to parse; defaults to the environment variable.
 */
export function resolveSessionShutdownDeadlineMs(
  rawValue: string | undefined = process.env.PI_WEB_SHUTDOWN_DEADLINE_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_SHUTDOWN_DEADLINE_MS "${rawValue}", falling back to 5 seconds`);
  }
  return DEFAULT_SESSION_SHUTDOWN_DEADLINE_MS;
}

export const SESSION_SHUTDOWN_DEADLINE_MS = resolveSessionShutdownDeadlineMs();

/** Bounds `set_model`'s offline provider refresh, as pi's model selector bounds its own. */
const MODEL_REFRESH_TIMEOUT_MS = 15_000;

const SESSION_REPLACEMENT_COMMAND_TYPES = new Set(["fork", "clone"]);
// pi writes a session file at the first user message, so a session with no
// conversation on disk has nothing to copy from yet.
const UNSAVED_SESSION_FORK_ERROR =
  "This session has not been saved yet. Send a message before forking it.";
const COMMANDS_ALLOWED_DURING_SESSION_REPLACEMENT = new Set([
  "get_state",
  "get_session_stats",
  "get_last_assistant_text",
  "get_tools",
  "get_commands",
  "get_argument_completions",
  "extension_ui_response",
  "extension_ui_input",
  "extension_ui_resize",
  "extension_footer_resize",
  "custom_ui_result",
  "custom_ui_message",
  "custom_ui_inputs",
]);
/** Commands that touch the queue (or start/join a run): they wait for Stop's queue hand-off to finish. */
const STOP_QUEUE_GATED_COMMANDS = new Set([
  "abort",
  "prompt",
  "steer",
  "follow_up",
  "clear_queue",
  "move_queue",
  "convert_queue_item",
  "recall_queue_item",
  "requeue_at",
  "remove_queue_item",
  "restore_trash_item",
  "purge_trash",
  "resolve_recovery",
  "import_queue",
  "stage_recovery",
  "continue_queue",
]);

/**
 * True for a command that only reads or answers the page: it appends nothing to the session
 * file and branches from nothing, so it cannot leave another process's entries behind.
 */
export function isReadOnlyCommand(type: string): boolean {
  return COMMANDS_ALLOWED_DURING_SESSION_REPLACEMENT.has(type);
}

export interface RpcSessionStartOptions {
  toolNames?: string[];
  /** A subagent child reopens on its parent's model runtime (providers registered by the parent's extensions come along). */
  parentModelRuntime?: ModelRuntime;
  initialModel?: { provider: string; modelId: string };
  allowInitialModelFallback?: boolean;
  thinkingLevel?: ThinkingLevel;
  /** Skips the single-writer red-line master gate (the ownsFile bridge-occupancy check). Files forked out by subagents are always local — use this for them. */
  skipBridgeCheck?: boolean;
  /**
   * Subagent mode: after creation, inject the agent definition's systemPrompt
   * and narrow tools on demand (excludeTools).
   * A subagent session reuses the full session-creation flow
   * (persistence/indexing/stats/extension notifications), just carrying a
   * parent marker.
   */
  subagent?: {
    /** The subagent agent definition's system prompt (overrides the default systemPrompt) */
    systemPrompt?: string;
    /** Tool blocklist (default all on = inherit all system/extension tools) */
    excludeTools?: string[];
  };
  /**
   * Per-session force-enabled extension agent tools: at session creation these
   * extensions are let through **ignoring feature gating** entirely.
   * For "enable on demand" (e.g. AI-helper help points) — no dependence on
   * mutating global feature state (no races, no leftovers).
   */
  enableExtTools?: string[];
}

const CODING_TOOL_NAMES = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
// The SDK's DEFAULT_THINKING_LEVEL (dist/core/defaults.js), which it does not export.
export const SDK_DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

/**
 * Trash entry count cap: input-clear entries can carry image base64 (a
 * single image can reach several MB), so a cap is required to keep the
 * sidecar file from ballooning (synchronously writeFileSync-ing large files
 * would block the event loop — a server-side red line).
 * Past the cap the oldest entries are dropped (FIFO); also applies to
 * soft-deleted queue entries (global protection).
 */
const QUEUE_TRASH_MAX_ENTRIES = 30;

// Tools that belong to the session, not to a branch of it: the ones that reach other tools,
// and pi-web's subagent tools, which the built-in subagent setting switches on for the whole
// session. Navigation keeps them although the target branch was recorded without them.
const SESSION_TOOL_NAMES = new Set<string>(["codemode", "tool_search", ...SUBAGENT_CONTROL_TOOL_NAMES]);

/**
 * The active tools for a coding tool selection. The selection replaces only the coding
 * tools: every other tool named in `carry` that is still registered and not withdrawn stays
 * active, so a tool an extension, `tool_search`, or `defaultTools` activated survives, and a
 * tool one switched off stays off. Nothing else is added: pi itself activates the extension
 * tools it registers (all of them when it builds or reloads a session, then each new one), so
 * `carry` already holds them. An empty selection is Chat only.
 *
 * Order follows `carry`, the order the `pi` CLI declares for the same set: regrouping the
 * coding tools ahead rewrites the prompt's `<tools>` section and drops the provider's prompt
 * cache on every harness switch (#1405). Newly selected coding tools go at the end.
 */
export function resolveActiveToolNames(
  session: AgentSessionLike,
  requested: readonly string[],
  carry: readonly string[],
): string[] {
  if (requested.length === 0) return [];

  const codingToolNames = new Set(CODING_TOOL_NAMES);
  const registered = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
  const selectedToolNames = resolveShellTools(
    requested.filter((name) => codingToolNames.has(name)),
    session.settingsManager.getDefaultTools(),
  );
  const carriedToolNames = carry.filter((name) => {
    if (codingToolNames.has(name)) return selectedToolNames.includes(name);
    const tool = registered.get(name);
    return tool !== undefined && tool.exposure !== "hidden";
  });

  return [...new Set([...carriedToolNames, ...selectedToolNames])];
}

/** pi's "Cannot submit a prompt while compaction is in progress" rejection. */
function isCompactionInProgressError(error: unknown): boolean {
  return error instanceof Error && /compaction is in progress/i.test(error.message);
}

// ============================================================================
// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects
// ============================================================================

/** Why a wrapper is being torn down. "shutdown" = the session is truly over
 *  (DELETE route, global teardown); "idle" = 10-min idle GC (the file survives,
 *  a fresh wrapper is created on next access); "fork" = legacy value kept for
 *  compatibility — the old replacement-style fork/clone used to drop the
 *  wrapper in this scenario; since 2026-09-13 fork/clone no longer recycle
 *  the source wrapper (a running turn must not be interrupted), so nothing
 *  produces it today. Extension end-hooks receive this so they can tell
 *  "session gone" from "wrapper recycled". */
export type AgentWrapperEndReason = "shutdown" | "fork" | "idle";

/** A running top-level tool call's start, when this process saw it, and its latest update. */
interface ActiveToolEvents {
  start: AgentEvent;
  startedAt: number;
  update?: AgentEvent;
}

export function getRegistry(): Map<string, AgentSessionWrapper> {
  if (!globalThis.__piSessions) {
    globalThis.__piSessions = new Map();
    const destroy = () => globalThis.__piSessions?.forEach((session) => typeof session.destroy === "function" && session.destroy());
    const shutdown = () => {
      const sessions = Array.from(globalThis.__piSessions?.values() ?? []);
      void Promise.allSettled(sessions.map((session) => session.shutdown()));
    };
    // Node cannot await work from an exit handler; direct destruction starts
    // extension cleanup synchronously as a final best effort.
    process.once("exit", destroy);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
  return globalThis.__piSessions;
}

export function registerRpcWrapper(wrapper: AgentSessionWrapper): void {
  const registry = getRegistry();
  const sessionId = wrapper.sessionId;
  if (wrapper.sessionFile) {
    const reportedFile = wrapper.sessionFile;
    cacheSessionPath(sessionId, reportedFile);
    // A history read can refill the preview while async startup is in progress.
    invalidateSessionManagerCache(reportedFile);
    // A live agent keeps appending to the path it opened even after that file was moved
    // away, leaving a headerless tail there (2026-11-29 incident). Such a report must not
    // pin the session path away from the real history: when the header is missing or
    // belongs to another id, drop the cached path so resolveSessionPath rescans by header.
    void readSessionHeaderAsync(reportedFile)
      .then((header) => {
        if (header?.id !== sessionId) invalidateSessionPathCache(sessionId);
      })
      .catch(() => {});
  }
  // A closing wrapper reports itself dead while extensions shut down, so the
  // next request registers a replacement under the same id. Finishing later,
  // the closing wrapper must not unregister that replacement.
  wrapper.onDestroy(() => {
    if (registry.get(sessionId) === wrapper) registry.delete(sessionId);
  });
  // A wrapper registered before a hot reload still unregisters by id alone.
  const previous = registry.get(sessionId);
  if (previous && previous !== wrapper && typeof previous.onDestroy === "function") {
    previous.onDestroy(() => {});
  }
  recordSessionStart(sessionId);
  registry.set(sessionId, wrapper);
  wrapper.start();
  if (!wrapper.isChatOnly()) wrapper.beginExtensionBinding();
}

const contextUsageBySession = new WeakMap<object, { key: readonly unknown[]; value: ReturnType<AgentSessionLike["getContextUsage"]> }>();

export class AgentSessionWrapper {
  /** Capability declaration for the local-session state surface (§4-A4): the state
   *  route merges it so the client knows this backend answers get_usage (via the
   *  provider-quota fallback). Only this bit is declared — the rest of the local
   *  session's UI keeps its historical capabilities-less degradation semantics. */
  readonly capabilities = { getUsage: true };
  // A Set, not an array: an SSE stream unsubscribes from inside emit() when it
  // closes on session_shutdown, and splicing an array mid-iteration made the
  // next stream miss that same event.
  private listeners = new Set<EventListener>();
  /**
   * Delivery sequence for stream resumes: every event handed to listeners gets the next number,
   * and the ring keeps the recent ones so a page whose SSE transport dropped can be replayed
   * exactly what it missed. Most events are repaired from state on reconnect (the connected
   * frame's snapshot, a session read); a one-shot UI command (setEditorText, a paste) is not,
   * so losing it silently loses the extension's write.
   */
  private eventSeq = 0;
  private recentEvents: Array<{ seq: number; at: number; event: AgentEvent }> = [];
  private activeToolEvents = new Map<string, ActiveToolEvents>();
  /** The running calls another tool made (`ctx.executeTool()`), for a web card's claim (ADR 0008). */
  private nestedToolCalls = new Map<string, NestedToolCall>();
  private completedToolEvents = new Map<string, AgentEvent>();
  private pendingParallelToolCalls = new Set<string>();
  /** When the current run's agent_start arrived (fork): returned via get_state.runStartedAt
   *  so a page reloading mid-run restores the elapsed-time origin instead of counting from
   *  zero (the external-backend handles already report the same field). */
  private runStartedAtMs: number | null = null;
  /** Where this wrapper's `!` commands spilled their output: pi holds one run beside a run until the run settles, while its card already links the file. */
  private readonly bashOutputPaths = new Set<string>();
  /** Extension dialogs, custom UIs, widgets, statuses and web cards (`lib/extension-ui-host.ts`). */
  readonly ui: ExtensionUiHost;
  private pendingPromptCount = 0;
  /**
   * Authoritative run boundary: set on agent_start, cleared on agent_settled. The SDK can drop
   * isStreaming before the run is truly settled (post-run teardown, boundary hooks, an error frame
   * followed by a retry/continuation), and pendingPromptCount can reach zero while the run is still
   * unwinding — relying on those alone made the sidebar and the chat flip to idle mid-run.
   */
  private runIntent = false;
  private runIntentTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while runAgentContinue is delivering a queued follow-up as a prompt. */
  private promptRunning = false;
  /** Prompts that reached send() and wait on the extensions or their admission, not counted yet. */
  private arrivingPromptCount = 0;
  // Prompts waiting for the running compaction to finish (ParkedPrompt above).
  private parkedDuringCompaction: ParkedPrompt[] = [];
  private activeMutatingCommands = 0;
  private sessionReplacement: "fork" | "clone" | "new" | null = null;
  /** The session an extension command's ctx.newSession() opened for this one; told to every stream that opens after. */
  private replacedBy: string | null = null;
  private agentRunNeedsCompletion = false;
  // Whether the last run ended because it was stopped (pi 1.1's `agent_settled.aborted`), not finished.
  private lastRunAborted = false;
  // Whether the last run ended on an error: its last reply's `stopReason`, as pi's program status
  // reports it, so a reply a retry replaced does not count.
  private lastRunFailed = false;
  // Whether the stopped prompt's prompt_done has been said at the compaction's start
  // (pi 1.8 settles its promise only after compaction ends): the promise's own delivery
  // then stays silent instead of repeating it inside the parked prompt's run.
  private compactStopReported = false;
  // True while the wrapper's own compact command runs: it has no continuation, so a run
  // it stops reports its prompt_done at the compaction's start (an extension's ctx.compact
  // differs — its onComplete may start a turn, and the stop waits for it).
  private compactCommandInFlight = false;
  private readonly manualCompactionWork = new Set<Promise<void>>();
  private readonly compactWithoutContinuation: AgentSessionLike["compact"] | undefined;
  /** The single-flight manual compaction (see the wrapper around inner.compact below). */
  private compactInFlight: Promise<unknown> | undefined;
  private promptAdmissionTail: Promise<void> = Promise.resolve();
  private extensionsBound = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private extensionBindingError: unknown = null;
  // get_state calls waiting for the binding, released early by a blocking dialog (waitForStateRead()).
  private blockingUiWaiters = new Set<() => void>();
  private readonly exactSystemPrompt?: () => string;
  private readonly chatOnly: boolean;
  private readonly onAgentRunComplete?: AgentRunCompleteListener;
  private readonly onAwaitingInput?: AwaitingInputListener;
  private readonly awaitingInputPushDelayMs: number;
  // One entry per request already scheduled, kept after its timer fired (null) while the request
  // is open: a custom UI re-sends its request on every render, and must not push again.
  private readonly awaitingInputPushes = new Map<string, ReturnType<typeof setTimeout> | null>();
  private readonly onDirectTurnSettled?: (aborted: boolean) => void;
  private readonly suppressCompletionNotifications: boolean;
  readonly webPlugins?: WebPluginHost;
  readonly rememberWebCards: boolean;
  /** The rpc-manager's running-set broadcast (the sidebar's running marker), injected. */
  notifyRunningChange?: () => void;

  private readonly mcpHost?: WrapperMcpHost;
  private readonly chatOnlyExtensionModel?: { provider: string; id: string };
  private readonly sideChat: boolean;
  private readonly startNewSession?: StartNewSession;
  private readonly afterSessionStart?: () => Promise<void>;
  private deferredStartupModel: StartupModelTarget | null;
  // What the session was built on, so a model or level picked before the deferred switch stands.
  private readonly builtOnModel: string | undefined;
  private readonly builtOnThinkingLevel: string | undefined;
  private mcpHostDisposed = false;
  // The MCP wait of the prompt being admitted; Stop ends it.
  private mcpPromptWait: { controller: AbortController; done: Promise<void> } | null = null;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  // Queue persistence & crash recovery — see lib/queue-store.ts.
  // queueMirror mirrors pi's live steer/follow-up queue (with images).
  // queueRecovery holds sidecar entries orphaned by a previous wrapper
  // lifetime; they are surfaced to the UI and never auto-delivered.
  // queueTrash holds soft-deleted entries (recoverable from the trash bin
  // until the user purges them permanently).
  private queueMirror: QueueEntry[] = [];
  private queueRecovery: QueueEntry[] = [];
  private queueTrash: QueueEntry[] = [];
  // Stop keeps the queue (fork behavior): the live queue and the parked prompts are snapshotted
  // and re-seated after the abort. While that hand-off runs, queue_update events are neither
  // mirrored nor broadcast, and commands that touch the queue wait on this gate.
  private stopQueueFrozen = false;
  private stopQueueRestore: Promise<void> | null = null;
  /** Image hints for upcoming queue rows: keyed by the text they belong to, so a hint
   *  cannot be consumed by an unrelated entry. A reorder/remove re-inject leaves hints
   *  of its own behind (the reconciled entries already exist by text), and blind FIFO
   *  matching made the NEXT real enqueue take one of those stale hints — it showed up
   *  as a queued message that had lost its attachments. Text-less hints (template
   *  expansion may rewrite the text) stay as a FIFO fallback. */
  private pendingQueueHints: Record<QueueKind, Array<{ text?: string; images: QueueImage[] }>> = { steer: [], followUp: [], composer: [] };
  // Plan M: whether this run produced an assistant message carrying text.
  // agent_settled fires unconditionally (finally), while
  // getLastAssistantText() skips "aborted with no content" messages and falls
  // back to the previous turn's final answer — without this flag, a turn
  // aborted immediately would push the previous turn's answer to extensions
  // as this turn's answer.
  private runProducedAssistantText = false;
  private onDestroyCallback: ((reason: AgentWrapperEndReason) => void) | null = null;
  private agentSessionEndCallback: ((reason: AgentWrapperEndReason) => void) | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private sessionShutdownEmitted = false;
  private extensionShutdownRequested = false;
  private extensionShutdownComplete = false;
  private forceShutdownOnIdle = false;
  /** Stop's forced shutdown waits out a `!` command too (`abort_bash`); a run's Stop, only the run. */
  private forceShutdownCoversShell = false;
  // What went wrong as the session started, told to each stream under the same ids (the page
  // shows each once); null on a subagent's or side chat's wrapper.
  private readonly startupNotices: AgentEvent[] | null;
  /**
   * Notices made while no stream listened (a command's output as the session opens), replayed
   * to the next stream under their own ids as the startup notices are. Null on a subagent's
   * or side chat's wrapper, which no page shows.
   */
  private readonly recentNotices: ExtensionUiRequest[] | null;
  /** A `!` command waiting on its `user_bash` handlers, before pi counts it as running. */
  private userBashPending = false;
  /** Ids of this session's `!` commands (`bash_execution_start` / `_end`), one at a time. */
  private bashSequence = 0;
  // The armed idle timer is the forced cleanup Stop scheduled.
  private forcedIdleTimerArmed = false;
  private _alive = true;
  /** Plan M: whether extension session hooks have been dispatched (filter marker for reload re-attachment; subagent wrappers do not dispatch). */
  private agentSessionHooksDispatched = false;
  private resolveDisposed: () => void = () => {};
  private readonly disposed = new Promise<void>((resolve) => { this.resolveDisposed = resolve; });
  // Set when shutdown() starts. The SDK session stays usable until destroy(),
  // but lookups must treat the wrapper as gone from this point on.
  private closing = false;
  // Bookkeeping for the debug panel (getDebugSnapshot()): times and type names only, written
  // beside the code they describe and read nowhere else.
  private readonly createdAt = Date.now();
  private startedAt: number | null = null;
  private closingAt: number | null = null;
  // When the armed idle timer fires; idleTimer itself is never set back to null.
  private idleDeadlineAt: number | null = null;
  private idleLastResetAt: number | null = null;
  private lastEventType: string | null = null;
  private lastEventAt: number | null = null;
  private lastCommandType: string | null = null;
  private lastCommandAt: number | null = null;

  constructor(
    public readonly inner: AgentSessionLike,
    options: AgentSessionWrapperOptions = {},
  ) {
    this.exactSystemPrompt = options.exactSystemPrompt;
    this.chatOnly = options.chatOnly ?? false;
    this.onAgentRunComplete = options.onAgentRunComplete;
    this.onAwaitingInput = options.onAwaitingInput;
    this.awaitingInputPushDelayMs = options.awaitingInputPushDelayMs ?? AWAITING_INPUT_PUSH_DELAY_MS;
    this.onDirectTurnSettled = options.onDirectTurnSettled;
    this.suppressCompletionNotifications = options.suppressCompletionNotifications ?? false;
    // The extension UI (dialogs, custom panels, widgets, statuses, web cards) lives in its
    // own host, as upstream's wrapper does; the wrapper routes to it and its options reach
    // back through the closures below.
    this.rememberWebCards = options.rememberWebCards === true;
    this.ui = new ExtensionUiHost({
      sessionId: () => this.inner.sessionId,
      cwd: () => this.cwd,
      availableProviderCount: () => {
        // pi's TUI counts the scoped models' providers, or every available one without a scope.
        const scoped = this.inner.scopedModels ?? [];
        const models = scoped.length > 0
          ? scoped.map((entry) => entry.model)
          : this.inner.modelRuntime.getAvailableSnapshot?.() ?? [];
        return new Set(models.map((model) => model.provider)).size;
      },
      emit: (event) => this.emit(event as AgentEvent),
      isWatched: () => this.listeners.size > 0,
      // A timed request's countdown starts when a page receives it, not while nobody listens.
      subscriberCount: () => this.listeners.size,
      isAlive: () => this._alive,
      getAllTools: () => this.inner.getAllTools(),
      extensionPaths: () => (this.inner.resourceLoader?.getExtensions?.()?.extensions ?? []).map(({ path }) => path),
      toolNameOfCall: (toolCallId) => {
        const start = this.activeToolEvents.get(toolCallId)?.start as { toolName?: unknown } | undefined;
        return typeof start?.toolName === "string" ? start.toolName : undefined;
      },
      nestedToolCall: (toolCallId) => this.nestedToolCalls.get(toolCallId),
      commandScope: () => {
        const scope = commandPromptScope.getStore();
        if (!scope || scope.wrapper !== this) return undefined;
        return { command: scope.command, release: scope.release };
      },
      isCommandsOwnUi: () => this.isCommandsOwnUi(),
      webPlugins: options.webPlugins,
      rememberWebCards: options.rememberWebCards === true,
    });
    this.mcpHost = options.mcpHost;
    this.chatOnlyExtensionModel = options.chatOnlyExtensionModel;
    this.sideChat = options.sideChat === true;
    this.startNewSession = options.startNewSession;
    this.afterSessionStart = options.afterSessionStart;
    this.deferredStartupModel = options.deferredStartupModel ?? null;
    this.builtOnModel = inner.model && `${inner.model.provider}/${inner.model.id}`;
    this.builtOnThinkingLevel = inner.agent?.state?.thinkingLevel;
    this.startupNotices = options.startupIssues ? [] : null;
    this.recentNotices = options.startupIssues ? [] : null;
    for (const issue of options.startupIssues ?? []) this.notifyIssue(issue);

    // An extension's ctx.compact() calls the public SDK method, and its onComplete may
    // start the next turn. Observe the call itself: agent_settled and the interrupted
    // prompt can finish before compaction_start, so neither can tell us whether the
    // abort is terminal. The wrapper's own `compact` command has no completion callback
    // and keeps the untracked method: prompts parked meanwhile report their own prompt_done.
    const compact = inner.compact?.bind(inner);
    if (compact) {
      // Single-flight manual compaction. pi's AgentSession.compact() stores its
      // AbortController in the shared `_compactionAbortController` field on entry and
      // clears it on exit; a second concurrent call overwrites the first controller and
      // whoever finishes first nulls the field, so the other call then reads
      // `this._compactionAbortController.signal` off undefined ("Cannot read properties
      // of undefined (reading 'signal')", pi 1.8.0) and two racing successes can append
      // two compaction entries. Collapse concurrent callers onto one run: the wrapper's
      // `compact` command (this.compactWithoutContinuation) and extensions' ctx.compact()
      // (inner.compact) share the same in-flight promise and its result/error.
      const runCompact = (...args: Parameters<NonNullable<AgentSessionLike["compact"]>>): Promise<unknown> => {
        if (this.compactInFlight) return this.compactInFlight;
        const operation = this.trackManualCompactionWork(compact(...args));
        this.compactInFlight = operation;
        const cleanup = () => { if (this.compactInFlight === operation) this.compactInFlight = undefined; };
        operation.then(cleanup, cleanup);
        return operation;
      };
      this.compactWithoutContinuation = runCompact;
      inner.compact = runCompact;
    } else {
      this.compactWithoutContinuation = compact;
    }
    const prompt = inner.prompt?.bind(inner);
    if (prompt) inner.prompt = (...args) => {
      // A completion callback can submit a prompt whose async input/auth preflight
      // has not set isStreaming yet. Follow that promise as well as active runs.
      const duringCompaction = this.manualCompactionWork.size > 0 && !inner.isCompacting;
      const operation = prompt(...args);
      return duringCompaction ? this.trackManualCompactionWork(operation) : operation;
    };
  }

  private trackManualCompactionWork<T>(operation: Promise<T>): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.manualCompactionWork.add(promise);
    const finish = () => {
      this.manualCompactionWork.delete(promise);
      resolve();
      this.notifyAgentRunCompleteIfIdle();
      this.checkExtensionShutdown();
    };
    // Attach after the caller: the SDK's await in ctx.compact() must get to run
    // onComplete (or onError) before we decide whether its session will continue.
    queueMicrotask(() => { void operation.then(finish, finish); });
    return operation;
  }

  waitForCompactionContinuation(): Promise<void> | undefined {
    if (this.manualCompactionWork.size === 0) return;
    return this.drainManualCompactionWork();
  }

  private async drainManualCompactionWork(): Promise<void> {
    for (;;) {
      if (this.manualCompactionWork.size > 0) {
        await Promise.all(this.manualCompactionWork);
      } else if (this.inner.isStreaming) {
        // sendCustomMessage({ triggerTurn: true }) starts a run without prompt().
        await this.inner.waitForIdle();
      } else {
        return;
      }
    }
  }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  get cwd(): string {
    return this.inner.sessionManager.getCwd();
  }

  get streamingMessage() {
    return this.inner.agent.state?.streamingMessage;
  }

  get isStreaming(): boolean {
    return this.inner.isStreaming;
  }

  /** Whether a `!` command run through this wrapper spilled its output to `filePath`. */
  hasBashOutputPath(filePath: string): boolean {
    return this.bashOutputPaths.has(filePath);
  }

  /**
   * False from the moment shutdown() or destroy() begins, not only once the SDK
   * session is disposed: extensions may take up to the shutdown deadline to
   * handle session_shutdown, and a prompt routed here meanwhile would be lost.
   */
  isAlive(): boolean {
    return this._alive && !this.closing;
  }

  /** Explicit exit keeps its stream through cleanup, even when it starts during binding. */
  isExtensionShutdownRequested(): boolean {
    return this.extensionShutdownRequested;
  }

  /**
   * A running `!` command's output for the page, as pi's TUI draws it while it runs:
   * the lines the page shows (`liveOutputPreview()` of the last `BASH_OUTPUT_TAIL_CHARS`) at
   * most every `BASH_OUTPUT_INTERVAL_MS`, as `bash_output` snapshots a later one replaces,
   * never pi's per-chunk deltas, which a command printing megabytes would pile up in a slow stream.
   */
  private createBashOutputSnapshots(command: string, id: string): { onChunk: (chunk: string) => void; stop: () => void } {
    let tail = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    return {
      onChunk: (chunk) => {
        tail = (tail + chunk).slice(-BASH_OUTPUT_TAIL_CHARS);
        // A cut through a surrogate pair would start the tail with half a character.
        if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          this.emit({ type: "bash_output", id, command, output: liveOutputPreview(tail) } as unknown as AgentEvent);
        }, BASH_OUTPUT_INTERVAL_MS);
      },
      stop: () => {
        if (timer) clearTimeout(timer);
        timer = null;
      },
    };
  }

  /** A `!` command is under way: its `user_bash` handlers, or pi running it. */
  private get shellRunning(): boolean {
    return this.inner.isBashRunning || this.userBashPending;
  }

  isRunning(): boolean {
    return this._alive && (this.runIntent || this.pendingPromptCount > 0 || this.promptRunning || this.inner.isStreaming || this.inner.isCompacting || this.manualCompactionWork.size > 0 || this.shellRunning);
  }

  /** This run's final state (last assistant message, judged in memory) —
   * agent_settled text gating and completion-notice routing share the same
   * rule (lib/run-outcome.ts, same source as the file-based derivation).
   * AgentSessionLike does not declare messages; narrowed locally here (the
   * underlying SDK has that getter). */
  private lastRunOutcome(): SessionLastRun | undefined {
    const messages = (this.inner as {
      messages?: Array<{ role?: string; stopReason?: string; errorMessage?: string; timestamp?: number }>;
    }).messages;
    return deriveRunOutcome(messages, new Date().toISOString());
  }

  /**
   * True while an extension's blocking dialog is unanswered: select, confirm,
   * input, editor, or a custom overlay still open. The run is parked on a promise
   * only the user can settle, so the sidebar shows awaiting input rather than the
   * running spinner. Never true for an idle session: a custom overlay that
   * outlives its turn is not a parked run.
   */
  isAwaitingInput(): boolean {
    return this.isRunning() && this.hasBlockingUiRequest();
  }

  private hasBlockingUiRequest(): boolean {
    for (const request of this.ui.pendingUiRequests.values()) {
      if (isBlockingExtensionUiRequest(request as unknown as ExtensionUiRequest)) return true;
    }
    return false;
  }

  /**
   * A page that has this session selected renews it (POST /api/agent/[id]/lease): the idle
   * countdown starts over at the full timeout, so a closed tab's session is reaped one idle
   * timeout after its last renewal. Not a command: lastCommand and the mutating count stay as
   * they are. A closing wrapper gets no new timer, and resetIdleTimer() leaves Stop's forced
   * deadline where it is.
   */
  renewIdleTimer(): void {
    if (!this.isAlive()) return;
    this.resetIdleTimer();
  }

  /**
   * Drop this idle wrapper when the on-disk JSONL has an entry the in-memory
   * index never saw (another pi process appended). Rechecks isRunning() so a
   * prompt that started during the probe cannot be disposed.
   */
  evictIfDiskAhead(): boolean {
    if (!this.isAlive() || this.isRunning()) return false;
    const diskLatestId = readLatestSessionEntryId(this.sessionFile);
    if (!diskLatestId || this.inner.sessionManager.getEntry(diskLatestId)) return false;
    if (this.isRunning()) return false;
    this.destroy();
    invalidateSessionListCache();
    return true;
  }

  isChatOnly(): boolean {
    return this.chatOnly;
  }

  hasSuppressedCompletionNotifications(): boolean {
    return this.suppressCompletionNotifications;
  }

  /**
   * What the debug panel shows of this wrapper: its fields and the SDK's plain getters, as
   * counts, flags and times. Never send(): that moves the idle timer, waits for extensions and
   * renders the system prompt.
   */
  getDebugSnapshot(): DebugWrapperSnapshot {
    const inner = this.inner;
    return {
      sessionId: this.sessionId,
      state: this.isAlive() ? "alive" : "closing",
      stale: false,
      subagent: this.suppressCompletionNotifications,
      chatOnly: this.chatOnly,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      closingAt: this.closingAt,
      extensions: this.extensionBindingError !== null
        ? "failed"
        : this.extensionsBound
          ? "bound"
          : this.extensionBindingPromise ? "binding" : "none",
      run: {
        running: this.isRunning(),
        streaming: inner.isStreaming === true,
        promptRunning: this.pendingPromptCount > 0,
        // The running prompt holds one count until its run ends; a queued steer or follow-up
        // drops its own at once and reads in queuedMessages instead.
        pendingPrompts: Math.max(0, this.pendingPromptCount - 1),
        bashRunning: inner.isBashRunning === true,
        compacting: inner.isCompacting === true,
        retrying: inner.isRetrying === true,
        queuedMessages: typeof inner.pendingMessageCount === "number" ? inner.pendingMessageCount : 0,
        waitingForMcp: this.mcpPromptWait !== null,
        runningTools: this.activeToolEvents.size,
        mutatingCommands: this.activeMutatingCommands,
        replacement: this.sessionReplacement,
      },
      idle: {
        timeoutMs: SESSION_IDLE_TIMEOUT_MS,
        nextCheckAt: this.idleDeadlineAt,
        lastResetAt: this.idleLastResetAt,
        forcedByStop: this.forceShutdownOnIdle && this.idleDeadlineAt !== null,
      },
      awaitingInput: this.isAwaitingInput(),
      pendingUiRequests: this.ui.pendingUiRequests.size,
      customUis: this.ui.activeCustomUis.size,
      eventListeners: this.listeners.size,
      lastEvent: this.lastEventType !== null && this.lastEventAt !== null
        ? { type: this.lastEventType, at: this.lastEventAt }
        : null,
      lastCommand: this.lastCommandType !== null && this.lastCommandAt !== null
        ? { type: this.lastCommandType, at: this.lastCommandAt }
        : null,
    };
  }

  /** The tool calls running now, for a subagent's progress (#2359); one inside a codemode script belongs to its script. */
  getActiveTools(): SubagentActiveTool[] {
    return [...this.activeToolEvents.values()].map(({ start, startedAt }) => ({
      toolName: String(start.toolName),
      args: start.args,
      elapsedMs: performance.now() - startedAt,
    }));
  }

  /** The MCP host's state for the debug panel; null without a host (Chat only, MCP unavailable). */
  getMcpDebugSnapshot(): DebugMcpHost | null {
    return this.mcpHost?.debugSnapshot?.() ?? null;
  }

  start(): void {
    this.startedAt = Date.now();
    this.unsubscribe = this.inner.subscribe((event: AgentEvent) => {
      this.lastEventType = typeof event.type === "string" ? event.type : null;
      this.lastEventAt = Date.now();
      this.ui.scheduleExtensionFrameRender();
      if (event.type === "agent_start") {
        this.agentRunNeedsCompletion = true;
        this.lastRunAborted = false;
        this.lastRunFailed = false;
        this.runStartedAtMs = Date.now();
        this.armRunIntent();
      }
      if (event.type === "message_end") {
        const ended = event.message as { role?: string; stopReason?: string } | undefined;
        if (ended?.role === "assistant") this.lastRunFailed = ended.stopReason === "error";
      }
      if (event.type === "agent_settled") {
        this.lastRunAborted = event.aborted === true;
        this.clearRunIntent();
        this.runStartedAtMs = null;
      }
      if (event.type === "agent_end") {
        invalidateSessionListCache();
        // Every tool call of the run has finished; nothing is left to replay.
        this.activeToolEvents.clear();
        this.nestedToolCalls.clear();
        this.completedToolEvents.clear();
        this.pendingParallelToolCalls.clear();
      }
      if (event.type === "queue_update") {
        if (!this.stopQueueFrozen) {
          this.reconcileQueue(
            (event as { steering?: string[] }).steering,
            (event as { followUp?: string[] }).followUp,
          );
        }
      }
      // A name from setSessionName(), an extension's included: a title generated
      // in the background lands after the run's agent_end, a command's with no
      // run at all, and the sidebar would keep the old one (#1237).
      if (event.type === "session_info_changed") invalidateSessionListCache();
      this.trackActiveToolEvent(event);
      // Plan M: record whether this run produced an assistant message carrying
      // text (see the field comment). Event-driven (not
      // prompt-command-driven) — extension-initiated runs go through the same
      // subscription.
      if (event.type === "message_end") {
        const m = (event as { message?: { role?: string; content?: Array<{ type?: string; text?: string }> } }).message;
        if (m?.role === "assistant" && (m.content ?? []).some((c) => c.type === "text" && (c.text ?? "").trim().length > 0)) {
          this.runProducedAssistantText = true;
        }
      }
      // Plan M: an agent turn finished → dispatch the final answer to
      // extensions (e.g. the devtools extension relaying it back to its AI
      // window). Dispatch only if this turn actually produced assistant text;
      // zero-output turns (immediate abort, error with no output) must not
      // push the previous turn's answer as this turn's.
      if (event.type === "agent_settled") {
        const produced = this.runProducedAssistantText;
        this.runProducedAssistantText = false;
        // A run whose last assistant message ended in "error" (API failure
        // mid-stream, retries exhausted, …) did not produce a usable answer —
        // its partial stream text must not be dispatched as the final one.
        // "aborted" partial text stays dispatchable: the user chose to stop,
        // and the text shown so far is what the agent actually said. Settled
        // fires only after the whole loop (retries included), so a pending
        // retry never races this check.
        const outcome = this.lastRunOutcome();
        const failed = outcome?.status === "failed";
        if (failed) noteProviderNetworkFailure(outcome?.error);
        const text = produced && !failed ? this.inner.getLastAssistantText() ?? "" : "";
        try {
          if (text) getExtRegistry().dispatchAgentSettled(this.sessionId, text);
          // A failed run produced no answer, but extensions parked on this session (e.g. a pull
          // after a deadline) must learn about it instead of waiting out their own timeout.
          else if (failed) getExtRegistry().dispatchAgentSettled(this.sessionId, "", outcome?.error || "run failed without an answer");
        } catch (e) { console.error("[pi-web] agent_settled dispatch failed:", e instanceof Error ? e.message : e); }
      }
      if (event.type === "compaction_end") {
        // Prompts submitted while compaction was running were queued as
        // follow-ups (pi rejects prompts during compaction). Compaction is
        // over — kick off a run so they are delivered instead of sitting in
        // the queue. When compaction ran inside an active run loop
        // (auto-compaction), runAgentContinue's guards skip this and pi
        // continues on its own (it already checks hasQueuedMessages()).
        void this.runAgentContinue();
      }
      if (IDLE_RESET_EVENT_TYPES.has(event.type)) this.resetIdleTimer();
      if (event.type === "compaction_end") {
        // Prompts parked while compaction ran go out now, FIFO, whatever its outcome (as the TUI).
        this.flushParkedPrompts();
      }
      const liveEvent = event.type === "tool_execution_end"
        ? liveToolExecutionEvent(event as ServerAgentEvent, this.activeToolEvents.size > 0
          || (!this.inner.agent.signal?.aborted && this.pendingParallelToolCalls.size > 0))
        : event;
      // Stop's queue hand-off withholds the intermediate queue_update events of the
      // clear/re-seat round trip; one final projection goes out when the restore ends.
      if (liveEvent.type !== "queue_update" || !this.stopQueueFrozen) {
        this.emit(
          liveEvent.type === "message_end" ? this.withTranscriptNotices(liveEvent)
            : liveEvent.type === "agent_settled" ? this.withSubagentsActive(this.withRunFailed(liveEvent))
              // pi's queue_update reports text only: forward the merged view (pi's queue
              // + parked prompts) with authoritative attachment flags instead, so queue
              // rows mark image-carrying entries at once (same projection as get_state).
              : liveEvent.type === "queue_update"
                ? { type: "queue_update", ...this.mergedQueuedMessages(), ...this.getQueueAttachmentView() } as AgentEvent
                : liveEvent,
        );
      }
      if (event.type === "message_end") this.announceMessageEntry(event.message);
      if (event.type === "agent_settled") this.notifyAgentRunCompleteIfIdle();
      // After the compaction_start itself: pi 1.8 settles a compacted-over prompt's promise
      // only after compaction ends, so its prompt_done would land inside a prompt parked
      // during the compaction, with `aborted` lost (the page would complete that run's
      // stage mid-stream). The compact command says it at once, the way pi's TUI reports a
      // stopped prompt; the flag keeps the late promise from saying it a second time.
      if (event.type === "compaction_start" && this.compactCommandInFlight && this.lastRunAborted && !this.compactStopReported) {
        this.compactStopReported = true;
        this.emit(this.promptDoneEvent());
      }
      this.checkExtensionShutdown();
    });
    this.resetIdleTimer();
  }

  // ==========================================================================
  // Queue persistence & crash recovery
  //
  // pi keeps its steering/follow-up queues in memory only. We mirror every
  // queue mutation to a per-session sidecar file so that after a server
  // restart the messages can be offered for manual recovery instead of being
  // lost. Recovery is NEVER automatic: sidecar entries are surfaced to the UI
  // (pendingRecovery) and the user decides to re-queue, discard, or export.
  // ==========================================================================

  /**
   * Load entries the sidecar inherited from a previous process (or a previous
   * wrapper lifetime after the 10-minute idle timeout).
   */
  loadQueueRecovery(): void {
    const file = this.sessionFile;
    if (!file) return;
    const { entries, trash } = loadQueueFile(file);
    // Trash is independent of pi's live queue — always restore it so entries
    // soft-deleted before a restart (or a hot reload) stay recoverable.
    this.queueTrash = trash;
    // Defensive consistency check: pi's steering/follow-up queues live in the
    // same process as this wrapper, and a brand-new AgentSession always starts
    // with empty queues. If pi already has queued messages here, the queue
    // survived (hot reload reused the runtime, future architecture change, …)
    // and the sidecar is just an older mirror. In that case skip recovery and
    // resync the mirror from pi instead of offering duplicate entries.
    const liveSteering = this.inner.getSteeringMessages();
    const liveFollowUp = this.inner.getFollowUpMessages();
    if (liveSteering.length > 0 || liveFollowUp.length > 0) {
      this.queueRecovery = [];
      this.reconcileQueue([...liveSteering], [...liveFollowUp]);
      return;
    }
    if (entries.length > 0) {
      this.queueRecovery = entries;
      console.log(
        `[pi-web] ${entries.length} queued message(s) pending recovery for session ${this.sessionId}`,
      );
    }
  }

  private getSidecarEntries(): QueueEntry[] {
    return [...this.queueRecovery, ...this.queueMirror];
  }

  private persistQueue(): void {
    const file = this.sessionFile;
    if (!file) return;
    const entries = this.getSidecarEntries();
    if (entries.length === 0 && this.queueTrash.length === 0) {
      removeQueue(file);
      return;
    }
    saveQueue(file, entries, this.queueTrash);
  }

  private getQueueTrashView(): QueueTrashItem[] {
    return this.queueTrash.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      text: entry.text,
      hasImages: Boolean(entry.images?.length),
      queuedAt: entry.queuedAt,
    }));
  }

  /** Parallel queue attachment markers (same indexes as the steering/followUp
   *  arrays): used for queue-row attachment icons.
   *  pi's queue_update/queue reads report text only; attachments live solely
   *  in the local queueMirror — when the text projection reads pi's live
   *  queue, attachment markers come from the mirror (lengths can briefly
   *  mismatch in a race; the frontend reads by index and treats out-of-range
   *  as false, which is safe). */
  private getQueueAttachmentView(): { steeringHasImages: boolean[]; followUpHasImages: boolean[] } {
    // Aligned with the SAME projection the text comes from (pi's queue + prompts parked
    // during compaction). Reading flags straight off the mirror misaligned them as soon
    // as a parked prompt joined the text: every row after it paired with the wrong flag
    // and image rows lost their marker.
    const text = this.mergedQueuedMessages();
    return {
      steeringHasImages: this.flagsFor("steer", text.steering),
      followUpHasImages: this.flagsFor("followUp", text.followUp),
    };
  }

  /** hasImages for each queued text, matched (count-aware) against the mirror and the
   *  parked prompts — the two places attachment payloads live. */
  private flagsFor(kind: "steer" | "followUp", texts: string[]): boolean[] {
    const pool: Array<{ text: string; hasImages: boolean }> = [
      ...this.queueMirror.filter((e) => e.kind === kind).map((e) => ({ text: e.text, hasImages: Boolean(e.images?.length) })),
      ...this.parkedDuringCompaction
        .filter((e) => (e.streamingBehavior ?? "steer") === kind)
        .map((e) => ({ text: e.message, hasImages: Boolean(e.images?.length) })),
    ];
    const used = new Set<number>();
    return texts.map((text) => {
      const at = pool.findIndex((entry, i) => !used.has(i) && entry.text === text);
      if (at === -1) return false;
      used.add(at);
      return pool[at].hasImages;
    });
  }

  private getPendingRecoveryView(): PendingRecoveryItem[] {
    return this.queueRecovery.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      text: entry.text,
      hasImages: Boolean(entry.images?.length),
      queuedAt: entry.queuedAt,
    }));
  }

  /**
   * Record an incoming queueable message so its image attachments survive
   * mirroring. pi reports queued messages by text only and template expansion
   * may rewrite the text, so hints are consumed FIFO per kind.
   */
  private hintQueueImages(kind: QueueKind, images: QueueImage[] | undefined, text?: string): void {
    this.pendingQueueHints[kind].push({
      ...(typeof text === "string" && text ? { text } : {}),
      images: images && images.length > 0 ? images : [],
    });
  }

  /** Take the hint for `text`: exact text first, then a text-less FIFO hint (template
   *  expansion may rewrite the text). Blind FIFO let a re-inject's leftover hint attach
   *  to the next real enqueue, which then showed up without its attachments. */
  /** Drop the hint recorded for `text` (the send did not end up queued). */
  private dropQueueHint(kind: QueueKind, text: string): void {
    const queue = this.pendingQueueHints[kind];
    const at = queue.findIndex((hint) => hint.text === text);
    if (at >= 0) queue.splice(at, 1);
  }

  private takeQueueHint(kind: QueueKind, text: string): QueueImage[] | undefined {
    const queue = this.pendingQueueHints[kind];
    const exact = queue.findIndex((hint) => hint.text === text);
    const at = exact >= 0 ? exact : queue.findIndex((hint) => hint.text === undefined);
    if (at < 0) return undefined;
    const [hint] = queue.splice(at, 1);
    return hint?.images?.length ? hint.images : undefined;
  }

  /**
   * True when the text is a registered extension command (`/name ...`). Used
   * to route slash commands during compaction: extension commands execute
   * immediately via prompt(), everything else is queued as a follow-up.
   */
  private isRegisteredExtensionCommand(text: string): boolean {
    if (!text.startsWith("/")) return false;
    const name = text.slice(1).split(/\s/)[0];
    try {
      return this.inner.extensionRunner.getRegisteredCommands().some((c) => c.invocationName === name);
    } catch {
      return false;
    }
  }

  /**
   * Sync the mirror with pi's authoritative queue (text-only). Bare entries pi
   * reports that we have never mirrored take their image hint by text.
   */
  private reconcileQueue(steering: string[] | undefined, followUp: string[] | undefined): void {
    const rebuild = (kind: QueueKind, texts: string[] | undefined): QueueEntry[] => {
      if (!texts) return this.queueMirror.filter((entry) => entry.kind === kind);
      const used = new Set<QueueEntry>();
      return texts.map((text) => {
        const match = this.queueMirror.find(
          (entry) => entry.kind === kind && entry.text === text && !used.has(entry),
        );
        if (match) {
          used.add(match);
          return match;
        }
        const entry = createQueueEntry(kind, text, this.takeQueueHint(kind, text));
        used.add(entry);
        return entry;
      });
    };
    this.queueMirror = [
      ...rebuild("steer", steering),
      ...rebuild("followUp", followUp),
    ];
    this.persistQueue();
  }

  /** Re-queue a recovered or imported entry into the live queue. */
  private async requeueEntry(entry: QueueEntry): Promise<void> {
    this.hintQueueImages(entry.kind, entry.images, entry.text);
    try {
      if (entry.kind === "steer") {
        await this.inner.steer(entry.text, entry.images);
      } else {
        await this.inner.followUp(entry.text, entry.images);
      }
    } catch (error) {
      console.error(
        `[pi-web] requeueEntry failed kind=${entry.kind} text=${JSON.stringify(entry.text?.slice(0, 80))}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Ensure the entry is present in the mirror (queue_update may race). Called
   * after requeue/import so the sidecar is never missing a re-queued message.
   */
  private ensureMirrored(entry: QueueEntry): void {
    const existing = this.queueMirror.find(
      (e) => e.kind === entry.kind && e.text === entry.text,
    );
    if (existing) return;
    this.queueMirror.push({ ...entry });
    // No queue_update consumed the image hint (yet) — drop the one requeueEntry pushed
    // for this entry so it cannot attach to an unrelated future row.
    const hints = this.pendingQueueHints[entry.kind];
    const at = hints.findIndex((hint) => hint.text === entry.text);
    if (at >= 0) hints.splice(at, 1);
    else hints.pop();
  }

  /**
   * Kick off processing of the live queue when the agent is idle.
   *
   * Used by two triggers: (1) the recovery dialog's "re-queue & continue"
   * and (2) the compaction_end listener — prompts submitted while compaction
   * ran were queued as follow-ups and must be delivered now that compaction
   * finished (pi rejects prompts during compaction, so the message would
   * otherwise sit idle forever after a manual compaction).
   *
   * Re-queuing/import only enqueues entries into pi's steer/followUp queues
   * (exactly like the steer/followUp commands do) — it never starts a run.
   * When the user asks to "re-queue & continue" we need to start a run so
   * pi's own agent loop drains the queue.
   *
   * pi's agent loop (agent-loop runLoop) checks getFollowUpMessages() after
   * every turn and its PendingMessageQueue drains one-at-a-time by default,
   * so queued entries run sequentially after the first prompt finishes. We
   * only fire ONE prompt with the first queued entry; the rest are re-queued
   * into pi and pi processes them in order. queue_update events fire as each
   * entry is drained so the frontend count ticks down.
   */
  private async runAgentContinue(): Promise<void> {
    if (this.inner.isStreaming || this.inner.isBashRunning || this.promptRunning) return;
    // pi rejects prompt() while compaction runs. If a caller races in during
    // compaction, leave the queue alone — the compaction_end listener calls
    // this again once pi can accept prompts.
    if (this.inner.isCompacting) return;
    const all = [...this.queueMirror];
    if (all.length === 0) return;
    const first = all[0];
    const rest = all.slice(1);
    // Send the first entry as a prompt, then re-queue the rest into pi's
    // followUp/steer queues. pi's queue mode is one-at-a-time, so its agent
    // loop drains the remaining entries one by one after the first turn —
    // exactly the "run one, queue the rest, pi continues them" behavior the
    // user expects. queue_update events fire as each entry is drained so the
    // frontend count ticks down.
    // IMPORTANT: await each steer/followUp call — they are async internally
    // (they emit queue_update) and prompt(first) below must see the rest
    // already in pi's queue, otherwise the agent loop drains nothing and the
    // remainder never runs.
    this.inner.clearQueue();
    this.pendingQueueHints = { steer: [], followUp: [], composer: [] };
    for (const e of rest) {
      this.hintQueueImages(e.kind, e.images, e.text);
      if (e.kind === "steer") {
        await this.inner.steer(e.text, e.images?.length ? e.images : undefined);
      } else {
        await this.inner.followUp(e.text, e.images?.length ? e.images : undefined);
      }
    }
    this.queueMirror = [...rest];
    this.persistQueue();
    this.promptRunning = true;
    this.notifyRunningChange?.();
    void this.bootstrapQueuedRun(first);
  }

  private async bootstrapQueuedRun(first: QueueEntry): Promise<void> {
    // Send the first queued entry as a prompt. pi's _runAgentPrompt then runs
    // `while (_handlePostAgentRun()) continue();` which drains any remaining
    // followUp/steer entries from pi's queue automatically — same as a normal
    // prompt that had messages queued during it. We do NOT iterate ourselves.
    try {
      await this.inner.prompt(
        first.text,
        first.images?.length ? { images: first.images } : undefined,
      );
    } catch (error: unknown) {
      this.promptRunning = false;
      this.resetIdleTimer();
      invalidateSessionListCache();
      // Restore the failed entry to the mirror so the user can retry instead
      // of losing it.
      this.queueMirror = [first, ...this.queueMirror];
      this.persistQueue();
      this.emit({
        type: "prompt_error",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      this.emit({ type: "prompt_done" });
      this.notifyRunningChange?.();
      return;
    }
    this.promptRunning = false;
    this.resetIdleTimer();
    this.emit({ type: "prompt_done" });
    this.notifyRunningChange?.();
  }

  private forceEmptySystemPrompt = false;

  setForceEmptySystemPrompt(force: boolean): void {
    this.forceEmptySystemPrompt = force;
    this.applyForcedEmptySystemPrompt();
  }

  private applyForcedEmptySystemPrompt(): void {
    const agentState = this.inner.agent.state;
    if (this.forceEmptySystemPrompt && agentState) {
      // SDK 1.1.0: state.systemPrompt is a read-only getter replaying the leading
      // system message — rewrite that message's content (the messages array is live).
      const lead = agentState.messages?.[0] as { role: string; content: unknown } | undefined;
      if (lead && lead.role === "system") lead.content = "";
    }
  }

  /**
   * `user_message_entry` with the entry id of a user message just delivered (the run's prompt,
   * a steer, a follow-up). pi appends the message only after emitting its `message_end`, in the
   * same synchronous step, and announces the id to no one; the chat's "New session" on that
   * message needs it before the run's end reads the file (#1746). The entry holds the very
   * message object the event carried. `timestamp` is the message's, for the page to match it.
   * `tool_result_entry` does the same for a tool result with images: a page that left their
   * data off its stream loads them by this id.
   */
  private announceMessageEntry(message: unknown): void {
    if (this.listeners.size === 0 || !isRecord(message)) return;
    const { role, toolCallId, content } = message;
    const imageResult = role === "toolResult" && typeof toolCallId === "string"
      && Array.isArray(content) && content.some((block) => isRecord(block) && block.type === "image");
    if (role !== "user" && !imageResult) return;
    queueMicrotask(() => {
      // From the leaf, where pi has just appended it: the whole branch is as long as the session.
      const manager = this.inner.sessionManager;
      for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
        if (entry.type !== "message" || (entry as SessionMessageEntry).message !== message) continue;
        this.emit(imageResult
          ? { type: "tool_result_entry", entryId: entry.id, toolCallId }
          : { type: "user_message_entry", entryId: entry.id, timestamp: message.timestamp });
        return;
      }
    });
  }

  /**
   * An assistant `message_end` with the notices pi's TUI shows under its
   * `notices.*` settings (#1265), as `transcriptNotices` beside the message.
   * The message itself is left alone: pi writes that object to the file.
   */
  private withTranscriptNotices(event: AgentEvent): AgentEvent {
    const message = event.message as { role?: unknown } | undefined;
    if (this.listeners.size === 0 || message?.role !== "assistant") return event;
    try {
      const manager = this.inner.sessionManager;
      const settings = readNoticeSettings(manager.getCwd());
      // The only two kinds a reply carries.
      if (!settings.cacheMisses && !settings.reasoningDrops) return event;
      const notices = shownNotices(collectLiveSessionNotices(manager, message, this.inner.modelRuntime), settings);
      return notices.length > 0 ? { ...event, transcriptNotices: notices } : event;
    } catch (error) {
      console.warn("[pi-web] transcript notices failed:", error instanceof Error ? error.message : error);
      return event;
    }
  }

  /**
   * Keep running calls and completed results for reconnect, before slimming live events.
   * The full parallel batch includes calls that have not started yet: preparation
   * can finish a call before the next start. Nested calls belong to their parent.
   */
  private trackActiveToolEvent(event: AgentEvent): void {
    if (event.type === "message_end") {
      const message = event.message as { role?: string; toolCallId?: string; content?: unknown; stopReason?: unknown } | undefined;
      if (message?.role === "assistant") {
        this.pendingParallelToolCalls = parallelToolCallIds(message.content, this.inner.agent, message.stopReason);
      } else if (message?.role === "toolResult" && message.toolCallId) {
        this.completedToolEvents.delete(message.toolCallId);
        this.pendingParallelToolCalls.delete(message.toolCallId);
      }
      return;
    }
    const toolCallId = event.toolCallId;
    if (typeof toolCallId !== "string") return;
    if (isNestedToolExecutionEvent(event as AnyAgentEvent)) {
      if (event.type === "tool_execution_start") this.nestedToolCalls.set(toolCallId, { name: event.toolName as string, args: event.args });
      else if (event.type === "tool_execution_end") this.nestedToolCalls.delete(toolCallId);
      return;
    }
    if (event.type === "tool_execution_start") {
      this.activeToolEvents.set(toolCallId, { start: event, startedAt: performance.now() });
    } else if (event.type === "tool_execution_update") {
      const active = this.activeToolEvents.get(toolCallId);
      if (active) active.update = event;
    } else if (event.type === "tool_execution_end") {
      if (event.result) this.completedToolEvents.set(toolCallId, event);
      this.pendingParallelToolCalls.delete(toolCallId);
      this.activeToolEvents.delete(toolCallId);
      const nestedPrefix = `${toolCallId}/`;
      for (const id of this.activeToolEvents.keys()) {
        if (id.startsWith(nestedPrefix)) this.activeToolEvents.delete(id);
      }
    }
  }

  /** Start the agent_start → agent_settled intent window; broadcast so the running set lights up. */
  private armRunIntent(): void {
    if (this.runIntent) return;
    this.runIntent = true;
    this.notifyRunningChange?.();
    this.clearRunIntentTimer();
    if (RUN_INTENT_MAX_MS <= 0) return;
    this.runIntentTimer = setTimeout(() => {
      this.runIntentTimer = null;
      if (!this.runIntent || !this._alive) return;
      console.warn(`[pi-web] ${this.sessionId}: agent run intent still active after ${RUN_INTENT_MAX_MS}ms without agent_settled; clearing`);
      this.runIntent = false;
      this.notifyRunningChange?.();
    }, RUN_INTENT_MAX_MS);
    this.runIntentTimer.unref?.();
  }

  /** agent_settled is the only terminal frame of the whole run loop (retries included). */
  private clearRunIntent(): void {
    if (!this.runIntent) return;
    this.runIntent = false;
    this.clearRunIntentTimer();
    this.notifyRunningChange?.();
  }

  private clearRunIntentTimer(): void {
    if (this.runIntentTimer) clearTimeout(this.runIntentTimer);
    this.runIntentTimer = null;
  }

  private notifyAgentRunCompleteIfIdle(): void {
    if (!this.agentRunNeedsCompletion || this.isRunning()) return;
    this.agentRunNeedsCompletion = false;
    try {
      this.onDirectTurnSettled?.(this.lastRunAborted);
    } catch (error) {
      console.error("[pi-web] could not settle the subagent turn:", error instanceof Error ? error.message : error);
    }
    // A stopped run did not finish a task, as pi's own status reporting has it: nothing to announce.
    if (this.suppressCompletionNotifications || this.lastRunAborted) return;
    // A subagent of this session is still at work: each report starts a run here, and the run
    // after the last one is the end of the task (#1434).
    if (hasUnsettledSubagentRun(this.sessionId)) return;
    try {
      this.onAgentRunComplete?.(this.sessionId, this.inner.sessionManager.getSessionName(), this.lastRunOutcome());
    } catch (error) {
      console.error("[pi-web] completion listener failed:", error instanceof Error ? error.message : error);
    }
  }

  /**
   * `prompt_done`, saying `aborted` when the prompt's run was stopped rather than finished, `failed`
   * when it ended on an error, and `subagentsActive` while a subagent under this session can still
   * start another run here.
   */
  private promptDoneEvent(): AgentEvent {
    return this.withSubagentsActive(this.withRunFailed({ type: "prompt_done", ...(this.lastRunAborted ? { aborted: true as const } : {}) }));
  }

  /** The end of a run that failed, for the page's notification; a stopped run is only stopped. */
  private withRunFailed(event: AgentEvent): AgentEvent {
    return this.lastRunFailed && !this.lastRunAborted && (event.type === "prompt_done" || event.type === "agent_settled")
      ? { ...event, failed: true }
      : event;
  }

  /** The end of a run of this session's, marked when its subagents keep the task going: no chime yet. */
  private withSubagentsActive(event: AgentEvent): AgentEvent {
    return hasUnsettledSubagentRun(this.sessionId) ? { ...event, subagentsActive: true } : event;
  }

  /** Parked prompts as queue rows: a plain one is a steer, as the TUI parks Enter during compaction. */
  private parkedQueueMessages(entries: readonly ParkedPrompt[]): { steering: string[]; followUp: string[] } {
    const steering: string[] = [];
    const followUp: string[] = [];
    for (const entry of entries) {
      (entry.streamingBehavior === "followUp" ? followUp : steering).push(entry.message);
    }
    return { steering, followUp };
  }

  /**
   * Images on pi's queued steers and follow-ups. `clearQueue()` returns their
   * texts only; the full user messages (content blocks) sit in the agent's
   * private PendingMessageQueues, so read them before clearing. An extension's
   * custom message waits there too, and `clearQueue()` returns no text for it:
   * its images are not the user's to get back.
   */
  private queuedAgentImages(): Array<{ data: string; mimeType: string }> {
    const agent = this.inner.agent as unknown as {
      steeringQueue?: { messages?: readonly { role?: unknown; content?: unknown }[] };
      followUpQueue?: { messages?: readonly { role?: unknown; content?: unknown }[] };
    };
    const images: Array<{ data: string; mimeType: string }> = [];
    for (const queue of [agent.steeringQueue, agent.followUpQueue]) {
      for (const message of queue?.messages ?? []) {
        if (message.role !== "user" || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (!block || typeof block !== "object") continue;
          const { type, data, mimeType } = block as { type?: unknown; data?: unknown; mimeType?: unknown };
          if (type === "image" && typeof data === "string" && typeof mimeType === "string") {
            images.push({ data, mimeType });
          }
        }
      }
    }
    return images;
  }

  /** pi's live queue texts (empty when a test double omits the queue readers). */
  private liveQueueMessages(): { steering: string[]; followUp: string[] } {
    const steering = typeof this.inner.getSteeringMessages === "function" ? this.inner.getSteeringMessages() : [];
    const followUp = typeof this.inner.getFollowUpMessages === "function" ? this.inner.getFollowUpMessages() : [];
    return { steering: [...steering], followUp: [...followUp] };
  }

  /** pi's own queue plus the prompts parked during compaction, as the TUI's `getAllQueuedMessages()`. */
  private mergedQueuedMessages(): { steering: string[]; followUp: string[] } {
    const parked = this.parkedQueueMessages(this.parkedDuringCompaction);
    const live = this.liveQueueMessages();
    return {
      steering: [...live.steering, ...parked.steering],
      followUp: [...live.followUp, ...parked.followUp],
    };
  }

  private emitQueueUpdate(): void {
    // Attachment flags ride along: the rows would otherwise show no image marker
    // until the next authoritative snapshot (SSE reconnect / run end), because the
    // text-only frame makes the page align flags from stale state.
    this.emit({ type: "queue_update", ...this.mergedQueuedMessages(), ...this.getQueueAttachmentView() });
  }

  private parkDuringCompaction(entry: ParkedPrompt): void {
    this.parkedDuringCompaction.push(entry);
    this.emitQueueUpdate();
  }

  /** Queue commands wait for Stop's in-flight queue hand-off (see STOP_QUEUE_GATED_COMMANDS). */
  private async waitForStopQueueRestore(): Promise<void> {
    while (this.stopQueueRestore) await this.stopQueueRestore;
  }

  /**
   * Snapshot for Stop's queue hand-off: pi's live queue (payloads from the mirror) plus
   * prompts parked behind a compaction, in queue-view order (steer group, followUp group).
   */
  private snapshotQueueForStop(): { steering: StoppedQueueEntry[]; followUp: StoppedQueueEntry[] } {
    const take = (kind: QueueKind, texts: readonly string[]): StoppedQueueEntry[] => {
      const used = new Set<QueueEntry>();
      return texts.map((text) => {
        const match = this.queueMirror.find((entry) => entry.kind === kind && entry.text === text && !used.has(entry));
        if (match) {
          used.add(match);
          return { entry: match, parked: false };
        }
        return { entry: createQueueEntry(kind, text), parked: false };
      });
    };
    const parkedKind = (entry: ParkedPrompt): QueueKind => entry.streamingBehavior === "followUp" ? "followUp" : "steer";
    const parkedOf = (kind: QueueKind): StoppedQueueEntry[] => this.parkedDuringCompaction
      .filter((entry) => parkedKind(entry) === kind)
      .map((entry) => ({ entry: createQueueEntry(kind, entry.message, entry.images), parked: true }));
    const live = this.liveQueueMessages();
    return {
      steering: [...take("steer", live.steering), ...parkedOf("steer")],
      followUp: [...take("followUp", live.followUp), ...parkedOf("followUp")],
    };
  }

  /**
   * Re-seat Stop's snapshot into pi's live queue after the abort settled. Entries that fail
   * move to queueRecovery (the recovery dialog) instead of being dropped.
   */
  private async restoreStoppedQueue(
    snapshot: { steering: StoppedQueueEntry[]; followUp: StoppedQueueEntry[] },
  ): Promise<{ steering: QueueEntry[]; followUp: QueueEntry[] }> {
    const restored: { steering: QueueEntry[]; followUp: QueueEntry[] } = { steering: [], followUp: [] };
    const restoreOne = async ({ entry, parked }: StoppedQueueEntry): Promise<void> => {
      const kind: "steer" | "followUp" = entry.kind === "followUp" ? "followUp" : "steer";
      try {
        // Live entries already ran pi's input hooks / template expansion when they were queued:
        // re-seat them through the internal queue push (when present) so those hooks do not run
        // twice. Parked prompts never reached them, so they take the public path (as the
        // compaction flush would have). The mirror keeps the images by entry identity (aligned
        // to live texts in the caller), so no image hint is needed here.
        const inner = this.inner as unknown as {
          _queueSteer?: (text: string, images?: QueueImage[]) => Promise<void>;
          _queueFollowUp?: (text: string, images?: QueueImage[]) => Promise<void>;
        };
        const direct = parked ? undefined : (kind === "steer" ? inner._queueSteer : inner._queueFollowUp);
        if (direct) await direct.call(this.inner, entry.text, entry.images);
        else if (kind === "steer") await this.inner.steer(entry.text, entry.images);
        else await this.inner.followUp(entry.text, entry.images);
        restored[kind === "steer" ? "steering" : "followUp"].push(entry);
      } catch (error) {
        console.error(
          `[pi-web] Stop could not re-seat a queued ${kind} entry (kept for recovery):`,
          error instanceof Error ? error.message : error,
        );
        this.queueRecovery.push(entry);
      }
    };
    for (const item of snapshot.steering) await restoreOne(item);
    for (const item of snapshot.followUp) await restoreOne(item);
    return restored;
  }

  /**
   * Take every parked prompt back (Recall), those a flush has not handed to
   * the SDK yet included: their admissions settle, the texts and images return to
   * the composer.
   */
  private recallParkedPrompts(): RecalledPrompts {
    const parked = this.parkedDuringCompaction;
    if (parked.length === 0) return { steering: [], followUp: [] };
    this.parkedDuringCompaction = [];
    for (const entry of parked) entry.settle();
    this.emitQueueUpdate();
    // A plain prompt's client waits for prompt_done; nothing ran.
    if (parked.some((entry) => entry.streamingBehavior === undefined)) this.emit({ type: "prompt_done", aborted: true });
    const images = parked.flatMap((entry) => entry.images ?? []).map(({ data, mimeType }) => ({ data, mimeType }));
    return { ...this.parkedQueueMessages(parked), ...(images.length ? { images } : {}) };
  }

  /**
   * Deliver the prompts parked while compaction ran, FIFO: pi's TUI
   * `flushCompactionQueue()` in the wrapper. Each goes through the prompt
   * admission chain like any prompt, so the SDK decides start-or-join for one
   * submission at a time and a prompt sent after compaction_end queues behind
   * them. Each carries a `streamingBehavior` (a plain one as steer), so the
   * first starts a run when idle and the rest join it. An entry stays listed
   * until its delivery holds admission, so Recall and Stop still take it back.
   */
  private flushParkedPrompts(): void {
    for (const entry of this.parkedDuringCompaction) {
      if (entry.delivering) continue;
      entry.delivering = true;
      void this.deliverParkedPrompt(entry);
    }
  }

  private async deliverParkedPrompt(entry: ParkedPrompt): Promise<void> {
    const releaseAdmission = await this.acquirePromptAdmission();
    entry.delivering = false;
    const index = this.parkedDuringCompaction.indexOf(entry);
    if (index === -1) {
      // Recalled (Recall, Stop) while it waited.
      releaseAdmission();
      return;
    }
    this.parkedDuringCompaction.splice(index, 1);
    this.emitQueueUpdate();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseAdmission();
    };
    let disposition: "handled" | "queued" | "started" | undefined;
    let failure: unknown;
    // The prompt parked during compaction carries its attachments into pi's queue here,
    // so the hint has to be recorded at delivery (the send-time one was dropped when the
    // prompt was parked) — otherwise the row comes back without its images.
    const parkedKind: "steer" | "followUp" = (entry.streamingBehavior ?? "steer") === "followUp" ? "followUp" : "steer";
    this.hintQueueImages(parkedKind, entry.images, entry.message);
    try {
      await this.inner.prompt(entry.message, {
        ...(entry.images?.length ? { images: entry.images } : {}),
        source: "rpc",
        streamingBehavior: entry.streamingBehavior ?? "steer",
        preflightResult: (result) => {
          if (result !== "queued") this.dropQueueHint(parkedKind, entry.message);
          disposition = result;
          if (result === "started") this.recordModelOnBranch();
          release();
        },
      });
      const continuation = this.waitForCompactionContinuation();
      if (continuation) await continuation;
    } catch (error) {
      failure = error;
    }
    release();
    if (failure !== undefined && disposition === undefined && isCompactionInProgressError(failure)) {
      // Another compaction started first: wait for that one's end (the hint is
      // recorded again on the next delivery attempt).
      this.dropQueueHint(parkedKind, entry.message);
      this.parkDuringCompaction(entry);
      return;
    }
    entry.settle();
    if (failure !== undefined) {
      // Refused unsent: keep it as a queue row for Recall or the next compaction end, as the TUI's restoreQueue().
      if (disposition === undefined) this.parkDuringCompaction(entry);
      this.emit({
        type: "prompt_error",
        errorMessage: failure instanceof Error ? failure.message : String(failure),
      });
    }
    // The client of a plain prompt waits for prompt_done; the delivery that started
    // the run sends it when that run ends, one that joined a run rides that run's.
    if (disposition === "started" || (disposition !== "queued" && entry.streamingBehavior === undefined)) {
      this.emit(this.promptDoneEvent());
    }
  }

  beginExtensionBinding(options?: { forceEmptySystemPrompt?: boolean }): void {
    if (options?.forceEmptySystemPrompt) this.setForceEmptySystemPrompt(true);
    void this.ensureExtensionsBound().catch((err) => {
      console.error("[pi-web] failed to dispatch session_start to extensions:", err instanceof Error ? err.message : err);
    });
  }

  async waitUntilReady(): Promise<void> {
    await this.waitForExtensionsBound();
  }

  /**
   * The deferred model (#1240) the session still switches to once session_start has run, null
   * once it has. A model picked meanwhile (a session_start dialog may hold the binding, #1678)
   * stands, so there is none; a level picked meanwhile replaces the target's.
   */
  pendingStartupModel(): StartupModelTarget | null {
    const target = this.deferredStartupModel;
    // By name: pi refreshes the model object itself when an extension registers providers.
    const model = this.inner.model;
    if (!target || (model && `${model.provider}/${model.id}`) !== this.builtOnModel) return null;
    const thinkingLevel = this.inner.agent.state?.thinkingLevel;
    return thinkingLevel === this.builtOnThinkingLevel ? target : { ...target, thinkingLevel };
  }

  /** The model and level the session runs on, or will once its deferred switch is made. */
  startupModel(): { model?: { provider: string; id: string }; thinkingLevel?: string } {
    const pending = this.pendingStartupModel();
    const model = pending ?? this.inner.model;
    return {
      ...(model ? { model: { provider: model.provider, id: model.id } } : {}),
      thinkingLevel: pending?.thinkingLevel ?? this.inner.agent.state?.thinkingLevel,
    };
  }

  /**
   * A subagent run prompts the SDK session directly (`lib/subagent-runtime.ts`), past `send()`:
   * wait for session_start first, as a sent prompt does (a resumed child's deferred model is
   * switched to at its end, and one of its dialogs may hold it, #1678), then connect the
   * session's MCP servers. Stop (`abort`) ends the wait as it ends a sent prompt's, and so does
   * `signal`. Resolves whether the run may start.
   */
  async prepareMcpForRun(signal: AbortSignal): Promise<boolean> {
    const mcpHost = this.mcpHost;
    if (this.inner.isStreaming || (!mcpHost && (this.extensionsBound || !this.extensionBindingPromise))) {
      return !signal.aborted;
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    const stopped = new Promise<void>((resolve) => {
      if (controller.signal.aborted) resolve();
      else controller.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    // Registered before the binding is awaited, so a Stop meanwhile already ends it.
    const waited = (async () => {
      await Promise.race([this.waitForExtensionsBound(), stopped]);
      if (mcpHost && !controller.signal.aborted) await mcpHost.prepareForPrompt(controller.signal);
    })().catch((error: unknown) => {
      console.error("[pi-web] MCP servers could not be prepared:", error instanceof Error ? error.message : error);
    });
    const wait = { controller, done: waited };
    this.mcpPromptWait = wait;
    try {
      await waited;
    } finally {
      signal.removeEventListener("abort", stop);
      if (this.mcpPromptWait === wait) this.mcpPromptWait = null;
    }
    return !controller.signal.aborted;
  }

  private ensureExtensionsBound(): Promise<void> {
    if (this.extensionsBound) return Promise.resolve();
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    this.extensionBindingPromise = (async () => {
      if (!this._alive) return;
      const uiContext = this.ui.createExtensionUiContext();
      if (typeof this.inner.bindExtensions === "function") {
        const bindExtensions = this.inner.bindExtensions as (bindings: {
          uiContext?: ExtensionUiContextLike;
          mode?: "tui";
          commandContextActions?: ExtensionCommandContextActionsLike;
          shutdownHandler?: () => void;
          onError?: (error: { extensionPath: string; event: string; error: string }) => void;
        }) => Promise<void>;
        await bindExtensions.call(this.inner, {
          uiContext,
          // pi-web renders the extension's TUI components (as the upstream wrapper does, with
          // its own EXTENSION_MODE): the documented contract a web card's guard checks.
          mode: "tui",
          commandContextActions: this.createExtensionCommandContextActions(),
          shutdownHandler: () => {
            this.extensionShutdownRequested = true;
            this.checkExtensionShutdown();
          },
          onError: (error) => this.emit({
            type: "extension_error",
            extensionPath: error.extensionPath,
            event: error.event,
            error: error.error,
          }),
        });
      } else {
        this.inner.extensionRunner.setUIContext?.(uiContext, "rpc");
      }
      // Not on a closing wrapper: what it would write lands in a session being shut down,
      // perhaps after a replacement took the file.
      if (this._alive && !this.closing) await this.afterSessionStart?.();
      this.extensionsBound = true;
      this.ui.rememberCwdWebCards();
      console.log(`[pi-web] session_start dispatched to extensions for session ${this.inner.sessionId}`);
    })().catch((err) => {
      this.extensionBindingError = err;
      throw err;
    }).finally(() => {
      this.deferredStartupModel = null;
      this.checkExtensionShutdown();
    });

    return this.extensionBindingPromise;
  }

  /** Defer out of the extension callback, including session_start, before awaiting binding. */
  private checkExtensionShutdown(): void {
    if (!this.extensionShutdownRequested) return;
    queueMicrotask(() => {
      if (!this.isAlive() || this.isRunning() || this.activeMutatingCommands > 0) return;
      void this.shutdown().catch((error) => {
        console.error("[pi-web] extension-requested shutdown failed:", error);
      });
    });
  }

  private async waitForExtensionsBound(): Promise<void> {
    try {
      if (this.extensionBindingPromise) await this.extensionBindingPromise;
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.extensionBindingError) {
      throw this.extensionBindingError instanceof Error
        ? this.extensionBindingError
        : new Error(String(this.extensionBindingError));
    }
  }

  /** The session's extension commands as pi looks them up: by invocation name, with the extension's path. */
  private extensionCommandCandidates(): McpCommandCandidate[] {
    try {
      return this.inner.extensionRunner.getRegisteredCommands().map((command) => ({
        name: command.invocationName,
        sourceInfo: command.sourceInfo,
      }));
    } catch {
      // Unreadable: treat the prompt as one that may start a run, as before.
      return [];
    }
  }

  /** The extension command a prompt runs as its handler (`_tryExecuteExtensionCommand`), if any. */
  private extensionCommandForPrompt(text: string): McpCommandCandidate | undefined {
    if (!text.startsWith("/")) return undefined;
    const space = text.indexOf(" ");
    const name = space === -1 ? text.slice(1) : text.slice(1, space);
    return name === "" ? undefined : this.extensionCommandCandidates().find((command) => command.name === name);
  }

  /**
   * get_state waits for the binding, so a fresh session reports the model and prompt its
   * session_start handlers left, but not past a blocking dialog one of them waits on: the dialog
   * reaches the page only through the event stream, which a fresh composer opens once
   * /api/agent/new has answered with this state (#1678). It then reports the state as it is.
   * startRpcSession() waits the same way for a deferred model's switch.
   */
  async waitForStateRead(): Promise<void> {
    if (this.extensionsBound || !this.extensionBindingPromise) return this.waitForExtensionsBound();
    if (this.hasBlockingUiRequest()) return;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    this.blockingUiWaiters.add(release);
    try {
      await Promise.race([this.waitForExtensionsBound(), blocked]);
    } finally {
      this.blockingUiWaiters.delete(release);
    }
  }

  private shouldWaitForExtensions(type: string): boolean {
    return type === "prompt"
      || type === "steer"
      || type === "follow_up"
      || type === "get_commands"
      || type === "get_argument_completions";
  }

  private async withFinalIdleReset<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      this.resetIdleTimer();
    }
  }

  /** Apply a coding tool selection; `carry` defaults to the tools active now. */
  setActiveToolSelection(toolNames: string[], carry: readonly string[] = this.inner.getActiveToolNames()): void {
    this.inner.setActiveToolsByName(resolveActiveToolNames(this.inner, toolNames, carry));
  }

  /**
   * pi restores the target branch's loadout from its transcript when it navigates the tree,
   * which can bring back coding tools the pinned preset leaves out and drop codemode, so a
   * normal session applies its selection again when the set changed, and otherwise keeps the
   * order the prompt was in. Chat only declares no tools, and a subagent's tools are fixed by
   * its profile; both keep what pi restored.
   */
  private async navigateTreeKeepingToolSelection(
    targetId: string,
    options: NavigateTreeOptions,
  ): Promise<{ cancelled: boolean }> {
    const activeBefore = this.inner.getActiveToolNames();
    const result = await this.inner.navigateTree(targetId, options);
    if (result.cancelled || this.chatOnly) return { cancelled: result.cancelled };

    const entries = this.inner.sessionManager.getEntries() as unknown as SessionEntry[];
    if (!readSubagentSessionResources(entries)) {
      const activeAfter = this.inner.getActiveToolNames();
      const isToolChanged = activeBefore.length !== activeAfter.length
        || activeBefore.some((name) => !activeAfter.includes(name));
      if (isToolChanged) {
        this.setActiveToolSelection(
          readSessionToolSelection(entries) ?? activeAfter,
          [...activeAfter, ...activeBefore.filter((name) => SESSION_TOOL_NAMES.has(name))],
        );
      }
    }
    return { cancelled: false };
  }

  /**
   * When a prompt starts a run, make the branch record the model the session runs on. A
   * `model_change` made on a branch that an edit-and-resend or a tree move then left stays
   * on that dead branch, and a side chat or a reopened session reads the model from the
   * branch's latest `model_change` (#1715). Called from pi's `preflightResult("started")`,
   * right before pi's own `_recordSelection()`, which records only virtual selections
   * because its resume also reads the latest response's model, which pi-web does not.
   */
  private recordModelOnBranch(): void {
    const model = this.inner.model;
    if (!model) return;
    const manager = this.inner.sessionManager;
    const recorded = getLatestModelChange(manager.getBranch() as unknown as SessionEntry[]);
    if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
    manager.appendModelChange(model.provider, model.id);
  }

  /** A copy of a side chat would be read as one, or show its parent's history as a new session. */
  private refuseForkOfSideChat(): void {
    if (hasSideMetadata(this.inner.sessionManager.getEntries() as unknown as SessionEntry[])) {
      throw new Error("A side chat cannot be forked");
    }
  }

  /** The first prompt names a side chat that still has the name it started with. */
  private nameSideChat(message: unknown): void {
    if (this.inner.sessionManager.getSessionName() !== SIDE_SESSION_NAME || typeof message !== "string") return;
    const name = sideChatNameFrom(message);
    if (!name) return;
    this.inner.setSessionName(name);
    invalidateSessionListCache();
  }

  /**
   * An extension command opens a dialog or a custom UI for itself: the person just typed the
   * command, and no run waits for it. pi runs a command typed mid-run at once, so `isStreaming`
   * alone would count its UI as the run's. A run the command started itself (sendUserMessage while
   * idle) opens its own.
   */
  private isCommandsOwnUi(): boolean {
    const command = commandPromptScope.getStore();
    return command?.wrapper === this && (command.duringRun || !this.inner.isStreaming);
  }

  /**
   * A main session's run parked on a dialog until the person answers: pushed once per request
   * if it is still unanswered after the delay, so whoever sits at the page is not alerted.
   * Nothing else is: a command's own dialog (the person just typed it), a dialog with a timeout
   * (it answers itself, the run goes on), a custom UI pi would not report blocked, a side chat's
   * or subagent's.
   */
  private scheduleAwaitingInputPush(request: BlockingExtensionUiRequest): void {
    if (!this.onAwaitingInput || this.suppressCompletionNotifications || !this.inner.isStreaming) return;
    if (this.isCommandsOwnUi()) return;
    if (this.awaitingInputPushes.has(request.id)) return;
    if ("expiresAt" in request && request.expiresAt !== undefined) return;
    if (this.ui.blockedMessage(request) === undefined) return;
    for (const [id, timer] of this.awaitingInputPushes) {
      if (timer === null && !this.ui.pendingUiRequests.has(id)) this.awaitingInputPushes.delete(id);
    }
    const timer = setTimeout(() => {
      this.awaitingInputPushes.set(request.id, null);
      const open = this.ui.pendingUiRequests.get(request.id);
      if (!this._alive || !open || !isBlockingExtensionUiRequest(open) || !this.isAwaitingInput()) return;
      const message = this.ui.blockedMessage(open);
      if (message === undefined) return;
      try {
        this.onAwaitingInput?.(this.sessionId, this.inner.sessionManager.getSessionName(), request.id, message);
      } catch (error) {
        console.error("[pi-web] awaiting-input listener failed:", error instanceof Error ? error.message : error);
      }
    }, this.awaitingInputPushDelayMs);
    timer.unref?.();
    this.awaitingInputPushes.set(request.id, timer);
  }

  // public: acceptance-style sends (lib/agent-command-accept) re-emit prompt_error here for failures arriving after the 202
  emit(event: AgentEvent): void {
    // A session_start handler that throws as the session starts is one of its startup issues, as
    // pi's TUI shows it then: every stream the page opens hears it, not only one open at that moment.
    if (event.type === "extension_error" && event.event === "session_start" && this.startupNotices && !this.extensionsBound) {
      const message = extensionErrorMessage(event.extensionPath, String(event.error));
      console.warn(`[pi-web] session ${this.sessionId}: ${message}`);
      this.notifyIssue({ type: "error", message });
      return;
    }
    // So is what an extension says with ctx.ui.notify() then: pi's TUI shows it as the session
    // opens, while no page has subscribed yet here.
    if (
      event.type === "extension_ui_request"
      && event.method === "notify"
      && this.startupNotices
      && !this.extensionsBound
      && this.startupNotices.length < STARTUP_NOTICE_LIMIT
      && !this.startupNotices.includes(event)
    ) {
      this.startupNotices.push(event);
    }
    // A command writes no transcript entry, and its `ctx.ui.notify()` output can be emitted
    // before the page's stream subscribes (a new session's first prompt, a reload): keep the
    // latest notices for the next stream, as pi's TUI has already drawn them.
    if (
      event.type === "extension_ui_request"
      && event.method === "notify"
      && this.recentNotices
      && typeof event.id === "string"
      && !this.recentNotices.some((notice) => notice.id === (event as ExtensionUiRequest).id)
    ) {
      this.recentNotices.push(event as ExtensionUiRequest);
      if (this.recentNotices.length > NOTICE_REPLAY_LIMIT) this.recentNotices.shift();
    }
    if (
      event.type === "extension_ui_request"
      && this.blockingUiWaiters.size > 0
      && isBlockingExtensionUiRequest(event as unknown as ExtensionUiRequest)
    ) {
      for (const release of this.blockingUiWaiters) release();
    }
    if (event.type === "extension_ui_request" && isBlockingExtensionUiRequest(event as unknown as ExtensionUiRequest)) {
      this.scheduleAwaitingInputPush(event as unknown as BlockingExtensionUiRequest);
    }
    // A timed request emitted while a page is listening starts its countdown here;
    // one emitted to nobody waits for the replay in onEvent() below.
    if (event.type === "extension_ui_request" && typeof (event as { id?: unknown }).id === "string" && this.listeners.size > 0) {
      this.ui.startPendingDeadline(String((event as { id?: unknown }).id));
    }
    const seq = ++this.eventSeq;
    this.recentEvents.push({ seq, at: Date.now(), event });
    if (this.recentEvents.length > EVENT_REPLAY_LIMIT) this.recentEvents.shift();
    for (const listener of this.listeners) {
      try {
        listener(event, seq);
      } catch (error) {
        console.error(
          `[pi-web] failed to deliver ${event.type} event:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  private async acquirePromptAdmission(): Promise<() => void> {
    const previous = this.promptAdmissionTail;
    let release!: () => void;
    this.promptAdmissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }

  /**
   * Stop's forced shutdown is for what it stopped: the run (a pending prompt, streaming,
   * compacting), with `abort_bash` the `!` command too. Once that is idle, a healthy command
   * beside it keeps the normal idle timer, which leases move.
   */
  private releaseForcedShutdownOnceStopped(): void {
    const stoppedWorkRunning = this.pendingPromptCount > 0 || this.inner.isStreaming || this.inner.isCompacting
      || (this.forceShutdownCoversShell && this.shellRunning);
    if (this._alive && stoppedWorkRunning) return;
    this.forceShutdownOnIdle = false;
    this.forceShutdownCoversShell = false;
  }

  private resetIdleTimer(): void {
    if (!this._alive) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleDeadlineAt = null;
      return;
    }
    this.releaseForcedShutdownOnceStopped();
    // A stuck user reloads, reopens the session or presses Stop again, and
    // each of those commands lands here. Moving the forced deadline for them
    // would keep a run that Stop cannot unwind alive indefinitely.
    if (this.forceShutdownOnIdle && this.forcedIdleTimerArmed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    // A resolved timeout of 0 disables idle shutdown, but a run that Stop could
    // not unwind is still reaped after the default delay; otherwise it stays
    // running until the server restarts (#656).
    const timeoutMs = SESSION_IDLE_TIMEOUT_MS
      || (this.forceShutdownOnIdle ? DEFAULT_SESSION_IDLE_TIMEOUT_MS : 0);
    this.forcedIdleTimerArmed = timeoutMs !== 0 && this.forceShutdownOnIdle;
    this.idleLastResetAt = Date.now();
    if (timeoutMs === 0) {
      this.idleDeadlineAt = null;
      return;
    }
    this.idleDeadlineAt = this.idleLastResetAt + timeoutMs;
    this.idleTimer = setTimeout(() => {
      this.idleDeadlineAt = null;
      // A subagent run that waits for a slot (or its MCP servers) holds this SDK session and will
      // prompt it: disposing it now would leave that run on a dead session that records nothing (#1590).
      if (!this.forceShutdownOnIdle && (this.isRunning() || getLiveSubagentStatus(this.sessionId) !== undefined || hasActiveSessionLivenessProvider({
        sessionId: this.sessionId,
        sessionFile: this.sessionFile || undefined,
      }))) {
        this.resetIdleTimer();
        return;
      }
      // Upstream pi-subagents detached-run liveness: when the parent session
      // is idle but a background subagent is still running, the wrapper must
      // not be recycled — the completion watcher / wait subscriptions die
      // with the wrapper and the subagent would "never report back" (the
      // upstream extension-api.md host warning). On liveness-check errors,
      // conservatively keep it alive.
      // Without a sessionManager (no session) do not be conservative —
      // otherwise a purely idle session would never be recycled.
      let hasDetached = false;
      const detachedSessionFile = this.inner.sessionManager?.getSessionFile?.() ?? "";
      const detachedSessionId = this.inner.sessionManager?.getSessionId?.() ?? "";
      if (detachedSessionFile || detachedSessionId) {
        try {
          hasDetached = hasLiveDetachedRuns(detachedSessionFile, detachedSessionId);
        } catch { /* conservatively keep alive */ hasDetached = true; }
      }
      if (hasDetached) {
        this.resetIdleTimer();
        return;
      }
      void this.shutdown("idle").catch((error) => {
        console.error("[pi-web] failed to shut down idle session:", error instanceof Error ? error.message : error);
      });
    }, timeoutMs);
  }

  private persistBashOnlySession(): void {
    const manager = this.inner.sessionManager;
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile)) return;

    const header = manager.getHeader();
    if (!header) return;

    const content = [header, ...manager.getEntries()]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n";
    // The SDK creates the sessions/ directory on its first flush; the early bash-only
    // persist beats it, so the parent directory must exist before the write.
    mkdirSync(path.dirname(sessionFile), { recursive: true });
    writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx" });

    // Pi delays the first flush until a user or assistant message exists.
    // A leading shell command is neither, so mark this SDK manager as
    // flushed after writing its own generated entries.
    (manager as unknown as { flushed: boolean }).flushed = true;
    cacheSessionPath(this.inner.sessionId, sessionFile);
  }

  /** What an opening event stream sends right after `connected`: the extensions' footer, header, status items and widgets there are now. */
  extensionDisplayEvents(): ServerAgentEvent[] {
    return this.ui.extensionDisplayEvents();
  }

  onEvent(listener: EventListener): () => void {
    if (this.extensionShutdownComplete) {
      listener({ type: "session_ended", sessionId: this.sessionId });
      return () => {};
    }
    // Before the listener joins: lines a skipped draw reports now went to no one before.
    this.ui.renderStaleExtensionFrames();
    this.listeners.add(listener);
    // Replay pending events: a single listener throwing must not break the
    // "pushed ⇒ returns an off function" pairing (the old implementation left
    // the caller without an unsubscribe function on throw → the listener
    // leaked forever; reload re-attachment would amplify it into one copy per
    // reload). Same single-point isolation as emit()'s main dispatch loop.
    if (this.replacedBy) {
      try { listener({ type: "session_replaced", sessionId: this.sessionId, newSessionId: this.replacedBy }); }
      catch (e) { console.error("[pi-web] failed to replay session_replaced:", e instanceof Error ? e.message : e); }
    }
    for (const event of this.ui.pendingUiRequests.values()) {
      if (event.type === "extension_ui_request" && typeof event.id === "string") this.ui.startPendingDeadline(event.id);
      try { listener(event); } catch (e) { console.error("[pi-web] failed to replay pending UI request:", e instanceof Error ? e.message : e); }
    }
    // A replayed start says how long the call has run (`elapsedMs`, this process's clock): the
    // page's live elapsed time on its card counts from the start it saw, which a reload missed.
    const now = performance.now();
    for (const { start, startedAt, update } of this.activeToolEvents.values()) {
      try {
        listener({ ...start, elapsedMs: Math.max(0, Math.round(now - startedAt)) });
        if (update) listener(update);
      } catch (e) { console.error("[pi-web] failed to replay active tool event:", e instanceof Error ? e.message : e); }
    }
    for (const event of this.startupNotices ?? []) {
      try { listener(event); } catch (e) { console.error("[pi-web] failed to replay startup notice:", e instanceof Error ? e.message : e); }
    }
    // A page that subscribed after a command ran (a new session's first prompt, a reload) gets
    // the notice it missed, under the id the page shows once. Startup notices already replayed.
    const replayedNoticeIds = new Set<string>();
    for (const event of this.startupNotices ?? []) {
      const id = (event as { id?: unknown }).id;
      if (typeof id === "string") replayedNoticeIds.add(id);
    }
    for (const notice of this.recentNotices ?? []) {
      if (typeof notice.id === "string" && replayedNoticeIds.has(notice.id)) continue;
      try { listener(notice); } catch (e) { console.error("[pi-web] failed to replay recent notice:", e instanceof Error ? e.message : e); }
    }
    for (const event of this.completedToolEvents.values()) {
      try { listener(event); } catch (e) { console.error("[pi-web] failed to replay completed tool event:", e instanceof Error ? e.message : e); }
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Replays to one listener the events after `since` that a reconnecting stream missed while its
   * transport was down (a deliberate SSE yield, a dropped socket). Only the bounded window is
   * replayed: entries past the ring size or older than the shared age limit are skipped, so a
   * stale cursor gets nothing rather than an old one-shot command re-applied over fresh typing.
   * Called right after onEvent(), synchronously: no live event can interleave with the replay.
   */
  replayEventsSince(since: number, listener: EventListener): void {
    const oldest = Date.now() - AGENT_EVENT_REPLAY_MAX_AGE_MS;
    for (const { seq, at, event } of this.recentEvents) {
      if (seq <= since || at < oldest || TERMINAL_EVENT_TYPES.has(event.type)) continue;
      try { listener(event, seq); } catch (e) { console.error("[pi-web] failed to replay missed event:", e instanceof Error ? e.message : e); }
    }
  }

  /**
   * Snapshot of the calls still running, for `get_state` and lease replies: lets a
   * page restore the running-tools phase straight from a state read, without the
   * SSE replay — the repair path for a page whose stream went half-dead while the
   * tab was backgrounded (a phone's locked screen). Nested calls are already
   * excluded (trackActiveToolEvent filters them); `elapsedMs` shares the replay's
   * clock semantics (this process's `performance.now()` minus the start).
   */
  runningToolCallsView(): { id: string; name: string; elapsedMs: number }[] {
    const now = performance.now();
    const view: { id: string; name: string; elapsedMs: number }[] = [];
    for (const [id, entry] of this.activeToolEvents) {
      const name = (entry.start as { toolName?: unknown }).toolName;
      view.push({
        id,
        name: typeof name === "string" && name ? name : "tool",
        elapsedMs: Math.max(0, Math.round(now - entry.startedAt)),
      });
    }
    return view;
  }

  /**
   * Plan M: builds the extension-side session info (steer / subscribeEvent /
   * abortBash / getModel).
   * The session-creation point and the re-attachment after a registry reload
   * (reattachAgentSessions) share this one builder to avoid drift. Note
   * subscribeEvent attaches a new listener on every call — for repeated
   * dispatches, the registry's subscription-epoch ledger reclaims old
   * subscriptions first (see lib/ext/registry.ts dispatchAgentSession).
   */
  toAgentSessionInfo(): AgentSessionInfo {
    return {
      sessionId: this.sessionId,
      cwd: this.cwd,
      // In-process event tap: includes tool_execution_update live bash output
      // (the agent-events SSE outlet filters that type, so the browser never
      // sees it; extensions get the full stream here).
      subscribeEvent: (listener) => this.onEvent((event) => listener(event)),
      // Aborts only the current bash command, not the whole turn (the agent continues after receiving the error result).
      abortBash: () => this.inner.abortBash(),
      // The whole turn (Stop): the sole way to kill a running tool's process, since pi has no
      // per-tool cancel — abortBash only covers `!` commands. Errors are the caller's to ignore.
      abort: () => { void this.send({ type: "abort" }).catch(() => {}); },
      // The model currently in use by this session (read live; runtime monitors — e.g. the model-check extension's mass-429 block marking — use it to attribute the model).
      getModel: () => {
        const m = this.inner.model;
        return m && m.provider && m.id ? { provider: m.provider, modelId: m.id } : null;
      },
      // steer: enters pi's steering queue, consumed at the next turn boundary;
      // if the turn ends right after enqueueing but before that boundary (the
      // loop's final hasQueuedMessages check already ran), nothing consumes
      // the queue — so check once more after enqueueing: if no longer running,
      // send continue_queue to actually get going (during compaction
      // continue_queue reports started:false; delivery is handled by the
      // compaction_end listener). Guard against an already-destroyed wrapper:
      // the sink is unregistered in onAgentSessionEnd, but in-flight calls
      // may still arrive.
      steer: async (t) => {
        if (!this.isAlive()) return;
        await this.send({ type: "steer", message: t });
        if (!this.isRunning()) await this.send({ type: "continue_queue" });
      },
    };
  }

  /** Plan M: whether extension session hooks have been dispatched (filter marker for reload re-attachment; subagent wrappers do not dispatch). */
  hasAgentSessionHooks(): boolean {
    return this.agentSessionHooksDispatched;
  }

  /** Plan M: marks the hooks as dispatched (called at the creation point; re-attachment only targets wrappers marked this way). */
  markAgentSessionHooksDispatched(): void {
    this.agentSessionHooksDispatched = true;
  }

  onDestroy(cb: (reason: AgentWrapperEndReason) => void): void {
    this.onDestroyCallback = cb;
  }

  /**
   * Plan M 扩展事件分发专用槽（与 onDestroy 守卫单槽分离）：onDestroy 是
   * 单槽语义（后注册覆盖先注册），Plan M 的 session-end 分发若挤占它会把
   * registerRpcWrapper 的代际守卫覆盖掉（旧 wrapper 替换后仍会注销继任者）。
   */
  onAgentSessionEndDispatch(cb: (reason: AgentWrapperEndReason) => void): void {
    this.agentSessionEndCallback = cb;
  }

  /**
   * After navigate/branch, explicitly land the currently effective
   * model/thinking onto the new chain (appended only when it differs from
   * what the new chain already records).
   * Background: set_model's model_change append lands on the branch
   * containing "the leaf at the moment of the switch"; when a later "edit
   * from here" / branch navigation branches back to an earlier node, the new
   * chain's ancestors lack that model_change → the frontend, displaying "the
   * last model_change on the leaf path", would regress to the old model
   * while the engine's in-memory state keeps the new one (display ≠ runtime).
   * Writing it back keeps the tree self-consistent and the read side needs
   * no guessing. Written only on difference, to avoid piling redundant
   * records on every branch switch.
   */
  private syncSessionSettingsAfterBranch(): void {
    try {
      const sm = this.inner.sessionManager;
      const leafId = sm.getLeafId();
      const branch = leafId ? sm.getBranch(leafId) : sm.getBranch();
      let lastModel: { provider: string; modelId: string } | undefined;
      let lastThinking: string | undefined;
      for (let i = branch.length - 1; i >= 0; i--) {
        const e = branch[i] as { type?: string; provider?: string; modelId?: string; thinkingLevel?: string };
        if (!lastModel && e.type === "model_change") lastModel = { provider: e.provider ?? "", modelId: e.modelId ?? "" };
        if (lastThinking === undefined && e.type === "thinking_level_change") lastThinking = e.thinkingLevel;
        if (lastModel && lastThinking !== undefined) break;
      }
      const model = this.inner.model;
      if (model && (!lastModel || lastModel.provider !== model.provider || lastModel.modelId !== model.id)) {
        sm.appendModelChange(model.provider, model.id);
      }
      const thinking = this.inner.agent.state?.thinkingLevel;
      if (thinking && thinking !== lastThinking) {
        sm.appendThinkingLevelChange(thinking);
      }
      invalidateSessionListCache();
    } catch (e) {
      // A failed write-back does not block the navigate result (engine state is already in place; only the display layer may regress to the old record).
      console.error("navigate_tree: sync model/thinking after branch failed:", e);
    }
  }

  /**
   * Resolves `true` once the SDK session is disposed, or `false` after `timeoutMs`:
   * session_shutdown hooks are bounded, but a dispose() may still not return.
   */
  waitUntilDisposed(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([this.disposed.then(() => true), timedOut]).finally(() => clearTimeout(timer));
  }

  private async withSessionReplacement<T>(
    replacement: "fork" | "clone",
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.sessionReplacement) throw new Error("Session is already being copied");
    this.sessionReplacement = replacement;
    try {
      return await operation();
    } finally {
      if (this._alive) this.sessionReplacement = null;
    }
  }

  private isSessionRunningForReplacement(): boolean {
    return this.shellRunning
      || this.inner.isStreaming
      || this.inner.isCompacting
      || this.pendingPromptCount > 0;
  }

  private async shutdownAfterSessionReplacement(replacement: "fork" | "clone" | "new"): Promise<void> {
    try {
      await this.shutdown();
    } catch (error) {
      console.error(
        `[pi-web] ${replacement} succeeded, but source session shutdown failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  async send(command: Record<string, unknown>): Promise<unknown> {
    const type = command.type as string;
    // A status read (the chat's reconciliation, every few seconds while it runs) would hide the
    // last command that did something; it never resets the idle timer either.
    if (type !== "get_state") {
      this.lastCommandType = typeof type === "string" ? type : null;
      this.lastCommandAt = Date.now();
    }
    const allowedDuringReplacement = COMMANDS_ALLOWED_DURING_SESSION_REPLACEMENT.has(type);
    if (this.sessionReplacement && !allowedDuringReplacement) {
      throw new Error("Session is being copied to a new session");
    }
    if (SESSION_REPLACEMENT_COMMAND_TYPES.has(type) && this.activeMutatingCommands > 0) {
      throw new Error(`Cannot ${type} while another session command is running`);
    }

    const tracksMutation = !allowedDuringReplacement;
    if (tracksMutation) this.activeMutatingCommands += 1;
    // A prompt counts from its arrival: a `!` sent right after it must not start
    // while it waits on the extensions or its admission, and then refuse it.
    let arrivingPrompt = type === "prompt";
    if (arrivingPrompt) this.arrivingPromptCount += 1;
    const promptCounted = () => {
      if (!arrivingPrompt) return;
      arrivingPrompt = false;
      this.arrivingPromptCount -= 1;
    };

    try {
      // Status reconciliation must not postpone forced cleanup after Stop.
      if (type !== "get_state") this.resetIdleTimer();
      if (this.shouldWaitForExtensions(type)) await this.waitForExtensionsBound();
      else if (type === "get_state") await this.waitForStateRead();
      if (this.sessionReplacement && !allowedDuringReplacement) {
        throw new Error("Session is being copied to a new session");
      }

      if (type === "prompt" || type === "steer" || type === "follow_up") {
        const imageError = validateAgentImages(command.images);
        if (imageError) throw new Error(imageError);
      }
      // A session whose folder was deleted outside pi-web stays readable, but a
      // run there would reach the model only for its tools to fail (and `write`
      // to recreate the folder). The pi CLI asks to continue elsewhere or fork
      // instead; refuse as /api/agent/new does, and the composer offers the fork.
      // (A `!` command already refuses.) Typed, so the route names the folder for
      // the composer (#1422).
      if (type === "prompt" && !existsSync(this.cwd)) {
        throw cwdMissingError(this.cwd);
      }
      if (STOP_QUEUE_GATED_COMMANDS.has(type) && this.stopQueueRestore) await this.waitForStopQueueRestore();

      switch (type) {
      case "prompt": {
        // Serialize only admission. Once the preceding prompt has either
        // passed or failed preflight, the SDK can atomically decide whether
        // this submission starts a run or joins its streaming queue.
        const releaseAdmission = await this.acquirePromptAdmission();
        try {
          // The composer's # session references (`[title](#session:uuid)`) expand
          // here, once: the model, a parked prompt and the transcript all see the
          // same expanded content (lib/session-reference.ts). Protected tokens
          // (inside code or escaped) stay as text. After admission, so a prompt
          // whose referenced file is still being read is never overtaken by one
          // sent after it; inside the try, so a failed read releases admission.
          const promptMessage = await expandSessionReferences(
            command.message as string,
            (id, maxChars) => resolveSessionReferenceForSend(
              id,
              {
                openSessionManager,
                // A cached path can outlive its file: opening it would quote an
                // empty new session instead of saying the file is gone.
                resolveSessionPath: async (id) => {
                  const filePath = await resolveSessionPath(id);
                  return filePath && existsSync(filePath) ? filePath : null;
                },
                // The block's tooltip reads this, so it matches the sidebar's own
                // "last changed" for the same session.
                modifiedAt: async (filePath) => statSync(filePath).mtime.toISOString(),
              },
              maxChars,
            ),
          );
          // A steer or follow-up joins the run beside a `!` command, as pi's TUI
          // queues it; only a prompt that would start a run waits for the command.
          if (this.shellRunning && !(command.streamingBehavior && this.inner.isStreaming)) {
            throw new Error("Cannot send a prompt while a shell command is running");
          }
          if (this.sideChat) this.nameSideChat(command.message);
          const model = this.inner.model;
          if (this.chatOnlyExtensionModel && !(model && this.inner.modelRuntime.getModel(model.provider, model.id))) {
            throw chatOnlyExtensionModelError(this.chatOnlyExtensionModel.provider, this.chatOnlyExtensionModel.id);
          }
          this.renewExtensionUiStop();
          const promptImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
          const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
          const text = command.message as string;

          // pi rejects prompts while a manual compaction runs: the preflight
          // refusal below parks the submission and flushes it at compaction end
          // (the TUI's compactionQueuedMessages). Extension commands still go
          // through inner.prompt() so they execute immediately, matching pi's
          // own behavior during compaction.

          // Record the attachment hint for ANY steer/follow-up send, not only when the
          // wrapper believes it is streaming: pi can be mid-run while this flag lags (the
          // run just started, or the wrapper missed the transition), and pi then queues the
          // message anyway — skipping the hint made that row appear without its images.
          // A submit that starts a turn instead drops the hint in preflightResult below.
          const hintKind: QueueKind | undefined = streamingBehavior
            ? (streamingBehavior === "followUp" ? "followUp" : "steer")
            : undefined;
          if (hintKind) this.hintQueueImages(hintKind, promptImages, text);

          let preflightAccepted = false;
          let preflightSettled = false;
          let promptSettled = false;
          // A prompt parked behind compaction is answered with `{ queued: true }`:
          // the message is not a sent one yet.
          let parked = false;
          let acceptPreflight!: () => void;
          let rejectPreflight!: (error: unknown) => void;
          const preflight = new Promise<void>((resolve, reject) => {
            // Acceptance owes no completion: only a run does, and its agent_start says so.
            // An extension command pi handles, or input an extension swallows, starts
            // none, and a run the command starts itself may begin after this (#1345).
            acceptPreflight = () => {
              preflightAccepted = true;
              if (preflightSettled) return;
              preflightSettled = true;
              resolve();
            };
            rejectPreflight = (error) => {
              if (preflightSettled) return;
              preflightSettled = true;
              reject(error);
            };
          });
          const finishPrompt = () => {
            if (promptSettled) return;
            promptSettled = true;
            this.pendingPromptCount = Math.max(0, this.pendingPromptCount - 1);
            this.resetIdleTimer();
            this.notifyAgentRunCompleteIfIdle();
            // Running state changed (possibly running → idle): broadcast to SSE so the sidebar running marker clears.
            this.notifyRunningChange?.();
            this.checkExtensionShutdown();
          };

          this.pendingPromptCount += 1;
          // Execution starts (isRunning flips true): broadcast before the MCP prepare wait below (can take seconds).
          this.notifyRunningChange?.();
          promptCounted();
          // A prompt that may start a run first connects the session's MCP servers and
          // waits for the ones still connecting. The SDK runs before_agent_start before a
          // run has an abort signal, so Stop is honoured here: it ends the wait, and the
          // message is rejected unsent, which returns it to the composer. pi runs an
          // extension command before anything else and starts no run for it: another
          // extension's command skips this, and the built-in `/mcp`, which acts on the
          // registered servers, registers them without waiting (`mcpPromptPreparation()`).
          const mcpPreparation = this.mcpHost && !this.inner.isStreaming
            ? mcpPromptPreparation(typeof command.message === "string" ? command.message : "", this.extensionCommandCandidates())
            : "none";
          if (this.mcpHost && mcpPreparation !== "none") {
            const controller = new AbortController();
            const waited = this.mcpHost.prepareForPrompt(controller.signal, { wait: mcpPreparation === "wait" })
              .catch((error: unknown) => {
                console.error("[pi-web] MCP servers could not be prepared:", error instanceof Error ? error.message : error);
              })
              .then(() => {
                if (!controller.signal.aborted) return;
                finishPrompt();
                throw new Error(MCP_WAIT_STOPPED_MESSAGE);
              });
            const wait = { controller, done: waited.then(() => undefined, () => undefined) };
            this.mcpPromptWait = wait;
            try {
              await waited;
            } finally {
              if (this.mcpPromptWait === wait) this.mcpPromptWait = null;
            }
          }
          // Execution starts (isRunning flips true): broadcast the running set so the sidebar shows the running marker right away.
          this.notifyRunningChange?.();
          // A new prompt, not one queued into a run: what an earlier run's Stop said is over.
          // Not at acceptance: pi accepts a command that awaits a run of its own after that
          // run settled, and the run's Stop must still keep its push and chime away.
          if (!streamingBehavior) {
            this.lastRunAborted = false;
            this.lastRunFailed = false;
          }
          // A command's card placed in the panel hands the prompt back (ADR 0008): the
          // release settles this admission without a run, as pi's TUI reports the command.
          let released = false;
          const releasePrompt = () => {
            if (released || promptSettled) return;
            released = true;
            acceptPreflight();
            finishPrompt();
            if (!streamingBehavior) this.emit(this.promptDoneEvent());
          };
          let prompt: Promise<void>;
          try {
            const command = this.extensionCommandForPrompt(promptMessage);
            const runPrompt = () => this.inner.prompt(promptMessage, {
              ...(promptImages?.length ? { images: promptImages } : {}),
              ...(streamingBehavior ? { streamingBehavior } : {}),
              source: "rpc",
              // Match pi's RPC contract: acknowledge only after synchronous prompt
              // validation and extension preflight have accepted the submission.
              // Every disposition (handled, queued, started) is an acceptance; a
              // rejected prompt never calls this and rejects `prompt` instead.
              preflightResult: (disposition) => {
                if (disposition === "started") this.recordModelOnBranch();
                // Not queued → the turn took the message (or an extension handled it):
                // the hint would otherwise attach to a later, unrelated entry.
                if (hintKind && disposition !== "queued") this.dropQueueHint(hintKind, text);
                acceptPreflight();
              },
            });
            prompt = command
              ? commandPromptScope.run({ wrapper: this, command, release: releasePrompt, duringRun: this.inner.isStreaming }, runPrompt)
              : runPrompt();
          } catch (error) {
            finishPrompt();
            throw error;
          }

          void prompt.then(async () => {
            // Compatibility fallback if a future SDK resolves without invoking
            // the internal callback. This waits for the run, but never acks early.
            acceptPreflight();
            const continuation = this.waitForCompactionContinuation();
            if (continuation) await continuation;
            finishPrompt();
            if (!streamingBehavior && !released) {
              // The compacted-over prompt's prompt_done already went out at the
              // compaction's start; the parked prompt's says itself as usual.
              if (this.compactStopReported) this.compactStopReported = false;
              else this.emit(this.promptDoneEvent());
            }
          }, (error) => {
            // pi's SDK refuses prompts while a manual compaction runs. Park the
            // submission and flush it at compaction end (the TUI's
            // compactionQueuedMessages). An extension command typed meanwhile
            // still runs: the SDK executes commands before it refuses. The parked
            // prompt keeps this admission's count outstanding until it settles,
            // so the wrapper cannot idle out from under it.
            if (!preflightAccepted && isCompactionInProgressError(error)) {
              // Parked, not queued: the hint is recorded again when it is delivered.
              if (hintKind) this.dropQueueHint(hintKind, text);
              this.parkDuringCompaction({
                message: promptMessage,
                images: promptImages,
                streamingBehavior,
                settle: finishPrompt,
              });
              parked = true;
              acceptPreflight();
              // The refusal can land after that compaction's end already flushed.
              if (!this.inner.isCompacting) this.flushParkedPrompts();
              return;
            }
            rejectPreflight(error);
            finishPrompt();
            invalidateSessionListCache();
            // A preflight rejection is returned by the POST itself. Only an
            // unexpected failure after acceptance needs the asynchronous event.
            if (preflightAccepted) {
              this.emit({
                type: "prompt_error",
                errorMessage: error instanceof Error ? error.message : String(error),
              });
              if (!streamingBehavior) this.emit(this.promptDoneEvent());
            }
          }).catch((error) => {
            console.error(
              "[pi-web] prompt completion handler failed:",
              error instanceof Error ? error.message : error,
            );
          });

          await preflight;
          return parked ? { queued: true } : null;
        } finally {
          releaseAdmission();
        }
      }

      case "abort": {
        this.forceShutdownOnIdle = true;
        // Arm the forced cleanup now: the reset above ran before this flag,
        // and the final reset only runs once the SDK run has unwound.
        this.resetIdleTimer();
        // Stop must unwind extension commands that have not started the agent yet.
        this.ui.stopExtensionUi(new DOMException("Extension UI cancelled by Stop", "AbortError"));
        let releaseStopQueueRestore = () => {};
        this.stopQueueRestore = new Promise<void>((resolve) => { releaseStopQueueRestore = resolve; });
        let abortError: unknown;
        let restored: { steering: QueueEntry[]; followUp: QueueEntry[] } = { steering: [], followUp: [] };
        let clearedQueue = false;
        try {
          // A prompt still waiting for MCP servers is withdrawn before it starts a run.
          if (this.mcpPromptWait) {
            const wait = this.mcpPromptWait;
            wait.controller.abort();
            await wait.done;
          }
          // Stop keeps the queue (fork behavior; upstream #1576 cleared it into the composer):
          // the live queue and the prompts parked behind a compaction are snapshotted, cleared
          // so the stopped run cannot take a steer at its next turn boundary (nor a
          // compaction_end flush drive parked prompts), then re-seated once the abort settled.
          // Rows, order, kinds and images survive; the page's composer is left alone.
          const snapshot = this.snapshotQueueForStop();
          this.stopQueueFrozen = true;
          try {
            try {
              this.inner.clearQueue();
              clearedQueue = true;
            } catch (error) {
              abortError = error;
            }
            if (clearedQueue) {
              // Take the parked prompts out before the abort: compaction_end would otherwise
              // flush them into a run Stop just cancelled. They come back as queued entries below.
              const parked = this.parkedDuringCompaction;
              this.parkedDuringCompaction = [];
              for (const entry of parked) entry.settle();
              // A plain prompt's client waits for prompt_done; nothing ran.
              if (parked.some((entry) => entry.streamingBehavior === undefined)) this.emit({ type: "prompt_done", aborted: true });
              try {
                await this.withFinalIdleReset(() => this.inner.abort());
              } catch (error) {
                abortError = abortError ?? error;
              }
              restored = await this.restoreStoppedQueue(snapshot);
            }
          } finally {
            const live = this.liveQueueMessages();
            if (clearedQueue) {
              // Keep the restored entries as the mirror's identities (ids/payloads), aligned with
              // the live texts a public re-seat may have expanded, then reconcile and broadcast once.
              const align = (entries: QueueEntry[], texts: string[]): QueueEntry[] =>
                entries.map((entry, index) => {
                  const text = texts[index];
                  return text !== undefined && text !== entry.text ? { ...entry, text } : entry;
                });
              this.queueMirror = [
                ...align(restored.steering, live.steering),
                ...align(restored.followUp, live.followUp),
              ];
            }
            this.pendingQueueHints = { steer: [], followUp: [], composer: [] };
            this.reconcileQueue(live.steering, live.followUp);
            this.stopQueueFrozen = false;
            this.emitQueueUpdate();
          }
        } finally {
          this.releaseForcedShutdownOnceStopped();
          this.stopQueueRestore = null;
          releaseStopQueueRestore();
        }
        if (abortError) throw abortError;
        return null;
      }

      case "get_state": {
        const model = this.inner.model;
        // pi projects and estimates the whole branch for it (4 ms at 20k entries, 19 ms at 60k), and
        // this read runs on every poll and after every model step. It reads only the entries, the leaf
        // and the model whose limits apply (pi's `_limitsModel()`: the routed one, else `model`).
        const limitsModel = this.inner.routedModel?.model ?? model;
        const managerForMemo = this.inner.sessionManager as { getEntryCount?: unknown; getLeafEntry?: unknown };
        const contextUsage = typeof managerForMemo.getEntryCount === "function" && typeof managerForMemo.getLeafEntry === "function"
          ? memoBySessionState(
            this.inner.sessionManager,
            contextUsageBySession,
            [limitsModel, limitsModel?.contextWindow],
            () => this.inner.getContextUsage(),
          )
          : this.inner.getContextUsage();
        return {
          sessionId: this.inner.sessionId,
          sessionFile: this.inner.sessionFile ?? "",
          isStreaming: this.inner.isStreaming,
          // Authoritative busy field: same semantics as /api/agent/running's
          // wrapper.isRunning() (covers compaction/promptRunning/bash and
          // other busy states beyond isStreaming) — the frontend's "restore
          // running state on open" uses it, avoiding the left side lit while
          // the right side shows idle during manual-compaction /
          // queue-continuation windows (fixed 2026-09-14).
          isRunning: this.isRunning(),
          isPromptRunning: this.pendingPromptCount > 0,
          isBashRunning: this.shellRunning,
          isCompacting: this.inner.isCompacting,
          // Calls still running (id/name/elapsedMs): the page's state-read repair
          // path for the running-tools phase — see runningToolCallsView(). Empty
          // while between tools; the frontend treats the field as unknown when
          // absent (older servers).
          runningTools: this.runningToolCallsView(),
          // Fork: the current run's agent_start moment — a page reloading mid-run
          // restores the elapsed-time origin from it (same field the external-backend
          // handles already report; cleared at agent_settled).
          runStartedAt: this.runStartedAtMs ?? undefined,
          autoCompactionEnabled: this.inner.autoCompactionEnabled,
          autoRetryEnabled: this.inner.autoRetryEnabled,
          model: model ? { id: model.id, provider: model.provider } : undefined,
          messageCount: 0,
          pendingMessageCount: this.inner.pendingMessageCount,
          queuedMessages: {
            steering: [
              ...this.queueMirror.filter((e) => e.kind === "steer").map((e) => e.text),
              ...this.parkedDuringCompaction.filter((e) => e.streamingBehavior !== "followUp").map((e) => e.message),
            ],
            followUp: [
              ...this.queueMirror.filter((e) => e.kind === "followUp").map((e) => e.text),
              ...this.parkedDuringCompaction.filter((e) => e.streamingBehavior === "followUp").map((e) => e.message),
            ],
            // Parallel attachment markers (same indexes as steering/followUp):
            // for queue-row icons — pi's queue_update reports text only; the
            // real attachment info lives only in the local queueMirror and is
            // delivered with the state projection. Parked prompts carry their
            // own images.
            steeringHasImages: [
              ...this.queueMirror.filter((e) => e.kind === "steer").map((e) => Boolean(e.images?.length)),
              ...this.parkedDuringCompaction.filter((e) => e.streamingBehavior !== "followUp").map((e) => Boolean(e.images?.length)),
            ],
            followUpHasImages: [
              ...this.queueMirror.filter((e) => e.kind === "followUp").map((e) => Boolean(e.images?.length)),
              ...this.parkedDuringCompaction.filter((e) => e.streamingBehavior === "followUp").map((e) => Boolean(e.images?.length)),
            ],
          },
          pendingRecovery: this.getPendingRecoveryView(),
          queueTrash: this.getQueueTrashView(),
          contextUsage: contextUsage
            ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
            : null,
          // Computed from the live entries on every read, like `GET /api/sessions/[id]`
          // does for a snapshot: the SDK's stats carry no active time, and a panel that
          // kept a snapshot while messages streamed in showed the pre-gap value for the
          // rest of the run, however long it lasted (#1334).
          totalActiveMs: typeof (this.inner.sessionManager as { getEntryCount?: unknown }).getEntryCount === "function"
            ? computeLiveSessionTotalActiveMs(this.inner.sessionManager)
            : computeSessionTotalActiveMs(this.inner.sessionManager.getEntries() as never),
          // An exact prompt is projected onto each run by the inline extension. Every other
          // session reports `agent.state.systemPrompt`, which replays the transcript: that is
          // what the model actually saw, including sections a `before_agent_start` handler
          // changed for the run. It stays empty until the first run persists a system message,
          // so a session that has not sent anything yet falls back to the session getter, which
          // renders the prompt from the current options. The getter alone would drop those
          // per-run changes again once the run ends.
          systemPrompt: this.exactSystemPrompt?.() ?? (this.inner.agent.state?.systemPrompt || this.inner.systemPrompt || ""),
          thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
          extensionStatuses: this.ui.getExtensionStatuses(),
          extensionWidgets: this.ui.getExtensionWidgets(),
          extensionFooter: this.ui.getExtensionFooter(),
          extensionHeader: this.ui.getExtensionHeader(),
        };
      }

      case "set_model": {
        const { provider, modelId } = command as { provider: string; modelId: string };
        // As pi's /model, which refreshes before listing: re-read models.json even for a known id,
        // so reselecting a model applies a saved edit of it (#1273). Like the TUI, a failed or
        // timed-out refresh leaves the cached definitions in use.
        await this.inner.modelRuntime.refresh({
          allowNetwork: false,
          providers: [provider],
          signal: AbortSignal.timeout(MODEL_REFRESH_TIMEOUT_MS),
        }).catch(() => undefined);
        const model = this.inner.modelRuntime.getModel(provider, modelId);
        if (!model) {
          throw this.chatOnly && findDeferredModel(this.inner.modelRuntime as ModelRuntime, provider, modelId)
            ? chatOnlyExtensionModelError(provider, modelId)
            : refusal(`Model not found: ${provider}/${modelId}`, 400);
        }
        const previous = this.inner.model;
        // Reselecting an unchanged model writes nothing.
        if (isDeepStrictEqual(previous, model)) return { id: model.id, provider: model.provider };
        const sameId = previous?.provider === model.provider && previous.id === model.id;
        const thinkingLevel = this.inner.agent.state?.thinkingLevel;
        await this.inner.setModel(model);
        // A reselect to apply an edit is not a new model choice: keep the level (clamped by the SDK).
        if (sameId && thinkingLevel) this.inner.setThinkingLevel(thinkingLevel);
        invalidateModelsCache();
        invalidateSessionListCache();
        return { id: model.id, provider: model.provider };
      }

      case "fork": {
        // Cross-instance single-writer fallback: another pi-web instance
        // (prod/dev dual-open) may be streaming to the same file from a child
        // process; its in-memory running state is invisible to this instance
        // (an orphan run) → copy the content and continue appending from the
        // current position (the file only grows; only fully parsed lines are
        // kept) — treated as acceptable fork behavior.
        // The isSessionRunningForReplacement() check was removed: that guard
        // was added in an earlier merge; the user explicitly confirmed that
        // forking while running is perfectly fine — the fork only needs to
        // copy up to the current position.
        // await assertSessionFileQuiescent(this.inner.sessionFile ?? "");  removed; no longer blocks a running fork.
        // A running fork must also **not interrupt the in-flight turn**:
        // completion no longer takes the replacement-style teardown (the old
        // implementation's replacement shutdown would destroy →
        // inner.dispose(), killing the running run; the user explicitly
        // required that forking a new branch must not stop the source
        // session). Aligned with fork_branch's "no replacement, no closing of
        // the source session"; idle wrappers are left to the existing idle GC
        // (10 minutes), with no replacement-style cleanup.
        // Upstream's while-running guards (shellRunning / keepSource +
        // shutdownAfterSessionReplacement) are superseded by that local
        // decision: a fork is allowed while running and never shuts down the
        // source session.
        this.refuseForkOfSideChat();
        const entryId = command.entryId as string;
        // pi's fork asks `session_before_fork` handlers first: one may cancel it, or
        // ask (a dialog in the page) whether to restore the code to that point. Not
        // under the copy's lock below: a dialog waits on the user, and Stop or a steer
        // for a running source must still go through meanwhile.
        if (this.inner.sessionManager.getEntry(entryId) && await this.forkCancelledByExtension(entryId, "before")) {
          return { cancelled: true };
        }
        return await this.withSessionReplacement("fork", async () => {
          const sessionManager = this.inner.sessionManager;
          const currentSessionFile = this.inner.sessionFile;

          if (!sessionManager.isPersisted()) return { cancelled: true };
          if (!currentSessionFile) throw new Error("Persisted session is missing a session file");

          const entry = sessionManager.getEntry(entryId);
          if (!entry) throw new Error("Invalid entry ID for forking");

          const sessionDir = sessionManager.getSessionDir();
          let newSessionFile: string;
          let forkedManager: SessionManager;

          if (!entry.parentId) {
            // Fork before the first message: create an empty session linked to this one
            forkedManager = SessionManager.create(sessionManager.getCwd(), sessionDir, {
              parentSession: currentSessionFile,
            });
            newSessionFile = forkedManager.getSessionFile() as string;
          } else {
            // Fork after some history: copy path up to (but not including) the fork point
            if (!existsSync(currentSessionFile)) throw new Error(UNSAVED_SESSION_FORK_ERROR);
            forkedManager = SessionManager.open(currentSessionFile, sessionDir);
            const forkedPath = forkedManager.createBranchedSession(entry.parentId);
            if (!forkedPath) throw new Error("Failed to create forked session");
            newSessionFile = forkedPath;
          }

          // The branch file may not be on disk yet due to the no-assistant
          // guard — in that case write it out manually from the in-memory
          // header/entries (wx guards against concurrent duplicate creation);
          // newSessionId comes from the creator instance, consistent with the
          // file header.
          if (!existsSync(newSessionFile)) {
            const header = forkedManager.getHeader();
            if (!header) throw new Error("Forked session is missing a session header");
            const content = [header, ...forkedManager.getEntries()]
              .map((forkedEntry) => JSON.stringify(forkedEntry))
              .join("\n") + "\n";
            writeFileSync(newSessionFile, content, { encoding: "utf8", flag: "wx" });
          }

          const newSessionId = forkedManager.getSessionId();
          cacheSessionPath(newSessionId, newSessionFile);
          invalidateSessionListCache();
          // Unified creator-side notification (the helper goes through
          // publishPageEventToBus for a wide publish): a fork does not
          // necessarily switch away (the branch file has been manually
          // written to disk; the follow-up fetch chain promotes it shortly).
          notifySessionCreated(newSessionId, sessionManager.getCwd(), "fork");
          // Do not shut down the source session (see the case header comment): a fork only reads the source file + writes the new branch; the source session keeps running.
          return { cancelled: false, newSessionId };
        });
      }

      case "fork_branch": {
        // Background fork (the composer "new session" button / reference in a new conversation): copies a
        // branch file from the given entry (when omitted = the current leaf, full context). **Never replaces
        // or closes the source session** — also allowed while running (the user explicitly required "ignore
        // running state"; fork_branch only reads the source file + writes the new branch, and the source
        // session keeps running). The old isSessionRunningForReplacement() guard was removed: it was
        // over-defensive for replacement-style forks (fork/clone shut down the source wrapper); branch
        // copying has no such semantics — a torn tail line is skipped outright by loadEntries and
        // createBranchedSession only takes fully parsed entries, so there is no "copying half a JSONL line"
        // risk. Upstream's new shellRunning guard is superseded by the same decision (see case "fork").
        this.refuseForkOfSideChat();
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;
        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");
        // Source file not on disk yet (sessions with no assistant message
        // defer file creation per the SDK contract) — there is no disk state
        // to copy, so return cancelled rather than erroring (the frontend
        // shows "no full conversation to copy yet").
        if (!existsSync(currentSessionFile)) return { cancelled: true };
        const entryId = typeof command.entryId === "string" && command.entryId
          ? command.entryId
          : sessionManager.getLeafId();
        if (!entryId) return { cancelled: true };
        if (!sessionManager.getEntry(entryId)) throw new Error("Invalid entry ID for forking");
        if (!existsSync(currentSessionFile)) throw new Error(UNSAVED_SESSION_FORK_ERROR);

        const sessionDir = sessionManager.getSessionDir();
        const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
        const forkedPath = sourceManager.createBranchedSession(entryId);
        if (!forkedPath) throw new Error("Failed to create forked session");

        // The branch file may not be on disk yet due to the no-assistant guard
        // (deferred to the first _persist) — a background fork needs the file
        // to exist immediately (the caller cold-starts a new session by id
        // right away; a missing file would generate a different id and
        // mismatch the return value). Write it out manually from the creator's
        // in-memory header/entries (wx guards against concurrent duplicate
        // creation); newSessionId comes from the creator instance, consistent
        // with the file header (same fallback as case "fork").
        if (!existsSync(forkedPath)) {
          const header = sourceManager.getHeader();
          if (!header) throw new Error("Forked session is missing a session header");
          const content = [header, ...sourceManager.getEntries()]
            .map((entry) => JSON.stringify(entry))
            .join("\n") + "\n";
          writeFileSync(forkedPath, content, { encoding: "utf8", flag: "wx" });
        }

        const newSessionId = sourceManager.getSessionId();
        cacheSessionPath(newSessionId, forkedPath);
        invalidateSessionListCache();
        // Immediately visible in the sidebar: this path does not switch the
        // current session (a silent background fork) and no host refreshKey
        // drives it; the unified creator-side notification (the helper goes
        // through publishPageEventToBus for a wide publish) → session-manager
        // records a pendingDraft draft row (the file is on disk; the
        // follow-up fetch chain promotes it shortly).
        notifySessionCreated(newSessionId, sessionManager.getCwd(), "fork_branch");
        return { cancelled: false, newSessionId };
      }

      case "clone": {
        // Like fork, clone supports running-state operation. createBranchedSession takes entries from the in-memory byId Map bounded by leafId (only fully parsed JSON objects), so there is no "copying half a JSONL line" risk.
        // Removed isSessionRunningForReplacement() and assertSessionFileQuiescent() (over-defense introduced in an earlier merge that would always reject while running).
        this.refuseForkOfSideChat();
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;
        const leafId = typeof command.leafId === "string" ? command.leafId : sessionManager.getLeafId();
        const branchHasAssistant = leafId && sessionManager.getBranch(leafId).some(
          (entry) => entry.type === "message" && entry.message.role === "assistant",
        );

        if (!sessionManager.isPersisted() || !leafId || !branchHasAssistant) return { cancelled: true };
        if (!currentSessionFile || !existsSync(currentSessionFile)) return { cancelled: true };

        // pi's /clone asks the fork's handlers too, at the leaf (`position: "at"`), and
        // likewise outside the copy's lock. `byExtension` tells the composer this refusal
        // from the one above, which it reports as an empty or unsaved session.
        if (await this.forkCancelledByExtension(leafId, "at")) return { cancelled: true, byExtension: true };

        return await this.withSessionReplacement("clone", async () => {
          const sessionDir = sessionManager.getSessionDir();
          const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
          const clonedPath = sourceManager.createBranchedSession(leafId);
          if (!clonedPath || !existsSync(clonedPath)) throw new Error("Failed to clone current session branch");

          // As fork_branch: the manager that wrote the copy knows its id.
          const newSessionId = sourceManager.getSessionId();
          cacheSessionPath(newSessionId, clonedPath);
          invalidateSessionListCache();
          // Unified creator-side notification: the caller usually switches
          // away on clone (driven by refreshKey), but the same notification
          // guarantees non-switching paths (scripts/extension direct calls)
          // are immediately visible too.
          notifySessionCreated(newSessionId, sessionManager.getCwd(), "clone");
          // Do not shut down the source session (same as fork, decided
          // 2026-09-13): a running clone must not interrupt the in-flight
          // turn; the source wrapper keeps running / is left to the idle GC
          // when idle, with no replacement-style teardown.
          return { cancelled: false, newSessionId };
        });
      }

      case "navigate_tree": {
        // Allow navigate while running: like fork, it does not interrupt the agent.
        // (Upstream's isBashRunning/shellRunning guard is superseded by the local
        // decision that navigate must not be blocked on a running session.)
        // pi's navigateTree() asks `session_before_tree` handlers first: an earlier Stop
        // must not close their dialog before it shows. A Stop while it waits still lets the
        // move through (pi moves inside navigateTree() right after the hook); the page shows
        // Stop then only when a prompt was sent while the dialog waited.
        this.renewExtensionUiStop();
        const result = await this.navigateTreeKeepingToolSelection(command.targetId as string, {});
        // After a branch, explicitly land the currently effective model/thinking onto the new chain (shared by "edit from here" / branch navigation).
        if (!result.cancelled) this.syncSessionSettingsAfterBranch();
        return { cancelled: result.cancelled };
      }

      case "set_thinking_level": {
        const level = command.level as string;
        this.inner.setThinkingLevel(level);
        // setThinkingLevel clamps xhigh→high for models where supportsXhigh()===false.
        // If the model has DeepSeek thinking compat (reasoningEffortMap maps xhigh→max),
        // force the state back so the compat layer can use it correctly.
        if (level === "xhigh" && (this.inner.model as { compat?: { thinkingFormat?: string } } | null)?.compat?.thinkingFormat === "deepseek" && this.inner.agent?.state) {
          this.inner.agent.state.thinkingLevel = "xhigh";
        }
        invalidateSessionListCache();
        return null;
      }

      case "compact": {
        // `session_before_compact` handlers may ask too: an earlier Stop must not close their dialog.
        this.renewExtensionUiStop();
        this.compactCommandInFlight = true;
        try {
          return await this.withFinalIdleReset(() =>
            (this.compactWithoutContinuation ?? this.inner.compact.bind(this.inner))(command.customInstructions as string | undefined)
          );
        } finally {
          this.compactCommandInFlight = false;
          invalidateSessionListCache();
        }
      }

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw refusal("Session name cannot be empty", 400);
        this.inner.setSessionName(name);
        invalidateSessionListCache();
        return null;
      }

      case "get_session_stats": {
        return {
          ...this.inner.getSessionStats(),
          sessionName: this.inner.sessionManager.getSessionName(),
        };
      }

      case "get_usage": {
        // pi-family fallback (plan: pi-web-pi-session-provider-quota §4-A3): the local
        // wrapper has no backend-owned get_usage; answer with the current provider's
        // account quota from the usage-adapter registry. The client echoes its display
        // model's provider (authoritative live value); the wrapper's own model is the
        // fallback. Unsupported provider / query failure → null → the UI quota surfaces
        // hide silently (fail-honest).
        const model = this.inner.model;
        const provider = (typeof command.provider === "string" && command.provider ? command.provider : undefined)
          ?? model?.provider;
        return { usage: provider ? await queryProviderQuotaSnapshot(provider) : null };
      }

      case "get_last_assistant_text": {
        return { text: this.inner.getLastAssistantText() ?? "" };
      }

      case "set_auto_compaction": {
        this.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
      }

      case "clear_queue": {
        // Full clear only: pi has no single-item dequeue, and clear+requeue
        // races against the agent loop pulling messages mid-flight. This is a
        // user-initiated destructive action, so it is a SOFT delete: the
        // cleared entries move to the trash and stay recoverable until the
        // user purges them. Prompts parked during compaction come back too,
        // as the TUI's clearAllQueues().
        // Attachments of the cleared entries: the recall-all path puts the text back into
        // the composer, and the images have to come with it (pi's queue reports text
        // only; the mirror is the only place the payloads live).
        const agentImages = this.queuedAgentImages();
        const clearedImages = [
          ...this.queueMirror.filter((e) => e.images?.length).flatMap((e) => e.images ?? []),
          ...this.parkedDuringCompaction.filter((e) => e.images?.length).flatMap((e) => e.images ?? []),
        ];
        if (this.queueMirror.length > 0) {
          this.queueTrash.push(...this.queueMirror);
        }
        this.queueMirror = [];
        this.pendingQueueHints = { steer: [], followUp: [], composer: [] };
        this.persistQueue();
        const cleared = this.inner.clearQueue();
        const recalled = this.recallParkedPrompts();
        // The mirror already holds every cleared entry's payloads (parked ones included);
        // the live pi queue is the fallback when the mirror has none.
        const images = clearedImages.length > 0 ? clearedImages : [...agentImages, ...(recalled.images ?? [])];
        return {
          steering: [...cleared.steering, ...recalled.steering],
          followUp: [...cleared.followUp, ...recalled.followUp],
          ...(images.length ? { images: images.map((im) => ({ data: im.data, mimeType: im.mimeType })) } : {}),
        };
      }

      case "move_queue": {
        // pi has no reorder/single-dequeue API, so reordering is implemented
        // as clear-all + re-enqueue in the target order. Like pi's own
        // clearQueue(), this is allowed while the agent runs: the loop only
        // pulls entries between turns, and clear+requeue within one request is
        // atomic enough that the queue is repopulated before the next pull.
        const kind = command.kind as QueueKind | undefined;
        if (kind !== "steer" && kind !== "followUp") {
          throw new Error("move_queue requires kind \"steer\" or \"followUp\"");
        }
        const fromIndex = Number(command.fromIndex);
        const toIndex = Number(command.toIndex);
        if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) {
          throw new Error("move_queue requires integer indexes");
        }
        const steeringEntries = this.queueMirror.filter((e) => e.kind === "steer");
        const followUpEntries = this.queueMirror.filter((e) => e.kind === "followUp");
        const moving = kind === "steer" ? steeringEntries : followUpEntries;
        if (fromIndex < 0 || fromIndex >= moving.length || toIndex < 0 || toIndex >= moving.length) {
          throw new Error("move_queue index out of range");
        }
        const [entry] = moving.splice(fromIndex, 1);
        moving.splice(toIndex, 0, entry);
        const newSteering = kind === "steer" ? moving : steeringEntries;
        const newFollowUp = kind === "followUp" ? moving : followUpEntries;
        // Clear the live pi queue entirely, then re-enqueue both queues in the
        // new order. Image hints are pushed per entry FIFO so reconcileQueue
        // can reattach them after each queue_update event.
        this.inner.clearQueue();
        this.pendingQueueHints = { steer: [], followUp: [], composer: [] };
        for (const e of newSteering) {
          this.hintQueueImages("steer", e.images, e.text);
          await this.inner.steer(e.text, e.images?.length ? e.images : undefined);
        }
        for (const e of newFollowUp) {
          this.hintQueueImages("followUp", e.images, e.text);
          await this.inner.followUp(e.text, e.images?.length ? e.images : undefined);
        }
        this.queueMirror = [...newSteering, ...newFollowUp];
        this.persistQueue();
        return { ...this.getQueueAttachmentView(), steering: [...this.inner.getSteeringMessages()], followUp: [...this.inner.getFollowUpMessages()] };
      }

      case "convert_queue_item": {
        // Change one queued entry's kind (steer ↔ followUp) WITHOUT dispatching
        // it — e.g. a steer sent by mistake becomes a plain follow-up that
        // waits for the next turn. Same clear-all + re-enqueue strategy as
        // move_queue, so ordering and image hints survive. Unlike the
        // steer-send action (which consumes the entry), the converted entry
        // stays queued under its new kind.
        const kind = command.kind as QueueKind | undefined;
        if (kind !== "steer" && kind !== "followUp") {
          throw new Error("convert_queue_item requires kind \"steer\" or \"followUp\"");
        }
        const index = Number(command.index);
        if (!Number.isInteger(index)) {
          throw new Error("convert_queue_item requires integer index");
        }
        const targetKind = command.targetKind as QueueKind | undefined;
        if (targetKind !== "steer" && targetKind !== "followUp") {
          throw new Error("convert_queue_item requires targetKind \"steer\" or \"followUp\"");
        }
        if (targetKind === kind) {
          throw new Error("convert_queue_item requires a targetKind different from kind");
        }
        const steeringEntries = this.queueMirror.filter((e) => e.kind === "steer");
        const followUpEntries = this.queueMirror.filter((e) => e.kind === "followUp");
        const entries = kind === "steer" ? steeringEntries : followUpEntries;
        if (index < 0 || index >= entries.length) {
          throw new Error("convert_queue_item index out of range");
        }
        const [converted] = entries.splice(index, 1);
        converted.kind = targetKind;
        (targetKind === "steer" ? steeringEntries : followUpEntries).push(converted);
        const newSteering = kind === "steer" ? entries : steeringEntries;
        const newFollowUp = kind === "followUp" ? entries : followUpEntries;
        // Clear the live pi queue entirely, then re-enqueue both queues in the
        // new order. Image hints are pushed per entry FIFO so reconcileQueue
        // can reattach them after each queue_update event.
        this.inner.clearQueue();
        this.pendingQueueHints = { steer: [], followUp: [], composer: [] };
        for (const e of newSteering) {
          this.hintQueueImages("steer", e.images, e.text);
          await this.inner.steer(e.text, e.images?.length ? e.images : undefined);
        }
        for (const e of newFollowUp) {
          this.hintQueueImages("followUp", e.images, e.text);
          await this.inner.followUp(e.text, e.images?.length ? e.images : undefined);
        }
        this.queueMirror = [...newSteering, ...newFollowUp];
        this.persistQueue();
        return { ...this.getQueueAttachmentView(), steering: [...this.inner.getSteeringMessages()], followUp: [...this.inner.getFollowUpMessages()] };
      }

      case "recall_queue_item": {
        // pi has no single-item dequeue — same clear-all + re-enqueue strategy
        // as move_queue, minus the recalled entry. Allowed while running, like
        // pi's own clearQueue().
        const kind = command.kind as QueueKind | undefined;
        if (kind !== "steer" && kind !== "followUp") {
          throw new Error("recall_queue_item requires kind \"steer\" or \"followUp\"");
        }
        const index = Number(command.index);
        if (!Number.isInteger(index)) {
          throw new Error("recall_queue_item requires an integer index");
        }
        const steeringEntries = this.queueMirror.filter((e) => e.kind === "steer");
        const followUpEntries = this.queueMirror.filter((e) => e.kind === "followUp");
        const entries = kind === "steer" ? steeringEntries : followUpEntries;
        if (index < 0 || index >= entries.length) {
          throw new Error("recall_queue_item index out of range");
        }
        const [removed] = entries.splice(index, 1);
        const newSteering = kind === "steer" ? entries : steeringEntries;
        const newFollowUp = kind === "followUp" ? entries : followUpEntries;
        this.inner.clearQueue();
        this.pendingQueueHints = { steer: [], followUp: [], composer: [] };
        for (const e of newSteering) {
          this.hintQueueImages("steer", e.images, e.text);
          await this.inner.steer(e.text, e.images?.length ? e.images : undefined);
        }
        for (const e of newFollowUp) {
          this.hintQueueImages("followUp", e.images, e.text);
          await this.inner.followUp(e.text, e.images?.length ? e.images : undefined);
        }
        this.queueMirror = [...newSteering, ...newFollowUp];
        this.persistQueue();
        return {
          entry: { text: removed.text, images: removed.images ?? [] },
          steering: [...this.inner.getSteeringMessages()],
          followUp: [...this.inner.getFollowUpMessages()],
          ...this.getQueueAttachmentView(),
        };
      }

      case "requeue_at": {
        // Put an edited message back into the queue at its original position.
        // Same clear-all + re-enqueue strategy; the edited entry is inserted at
        // the given index. Allowed while running, like pi's own clearQueue().
        const kind = command.kind as QueueKind | undefined;
        if (kind !== "steer" && kind !== "followUp") {
          throw new Error("requeue_at requires kind \"steer\" or \"followUp\"");
        }
        const index = Number(command.index);
        if (!Number.isInteger(index)) {
          throw new Error("requeue_at requires an integer index");
        }
        const text = command.text as string | undefined;
        if (typeof text !== "string" || !text.trim()) {
          throw new Error("requeue_at requires text");
        }
        const rawImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        const steeringEntries = this.queueMirror.filter((e) => e.kind === "steer");
        const followUpEntries = this.queueMirror.filter((e) => e.kind === "followUp");
        const entries = kind === "steer" ? steeringEntries : followUpEntries;
        if (index < 0 || index > entries.length) {
          throw new Error("requeue_at index out of range");
        }
        const edited = createQueueEntry(kind, text, rawImages);
        entries.splice(index, 0, edited);
        const newSteering = kind === "steer" ? entries : steeringEntries;
        const newFollowUp = kind === "followUp" ? entries : followUpEntries;
        this.inner.clearQueue();
        this.pendingQueueHints = { steer: [], followUp: [], composer: [] };
        for (const e of newSteering) {
          this.hintQueueImages("steer", e.images, e.text);
          await this.inner.steer(e.text, e.images?.length ? e.images : undefined);
        }
        for (const e of newFollowUp) {
          this.hintQueueImages("followUp", e.images, e.text);
          await this.inner.followUp(e.text, e.images?.length ? e.images : undefined);
        }
        this.queueMirror = [...newSteering, ...newFollowUp];
        this.persistQueue();
        return {
          steering: [...this.inner.getSteeringMessages()],
          followUp: [...this.inner.getFollowUpMessages()],
          ...this.getQueueAttachmentView(),
        };
      }

      case "remove_queue_item": {
        // pi has no single-dequeue API either; drop the entry from the mirror
        // and rebuild the live queue via clear-all + re-enqueue (same strategy
        // as move_queue). Deletion is SOFT by default: the entry moves to the
        // trash so a mistake can be undone. permanent=true (used when an entry
        // was consumed by being dispatched, e.g. steer-send) drops it for real.
        const kind = command.kind as QueueKind | undefined;
        if (kind !== "steer" && kind !== "followUp") {
          throw new Error("remove_queue_item requires kind \"steer\" or \"followUp\"");
        }
        const index = Number(command.index);
        if (!Number.isInteger(index)) {
          throw new Error("remove_queue_item requires integer index");
        }
        const steeringEntries = this.queueMirror.filter((e) => e.kind === "steer");
        const followUpEntries = this.queueMirror.filter((e) => e.kind === "followUp");
        const entries = kind === "steer" ? steeringEntries : followUpEntries;
        const permanent = command.permanent === true;
        if (index < 0 || index >= entries.length) {
          // Idempotent consumption: after the target entry was consumed by
          // dispatch (e.g. taken away by steer-send), a late/concurrent remove
          // arriving with a stale index is a benign no-op — the target state
          // (the entry no longer in the queue) already holds. Throwing here
          // would race the consumption path and surface a false error in the
          // client (observed on mac 2026-09-10).
          // Non-permanent (user-initiated delete) still errors strictly,
          // keeping the logic-defect tripwire.
          if (permanent) {
            return {
              queueTrash: this.getQueueTrashView(),
              steering: [...this.inner.getSteeringMessages()],
              followUp: [...this.inner.getFollowUpMessages()],
              ...this.getQueueAttachmentView(),
            };
          }
          throw new Error("remove_queue_item index out of range");
        }
        const [removed] = entries.splice(index, 1);
        if (!permanent) {
          this.queueTrash.push(removed);
          if (this.queueTrash.length > QUEUE_TRASH_MAX_ENTRIES) {
            this.queueTrash.splice(0, this.queueTrash.length - QUEUE_TRASH_MAX_ENTRIES);
          }
        }
        const newSteering = kind === "steer" ? entries : steeringEntries;
        const newFollowUp = kind === "followUp" ? entries : followUpEntries;
        this.inner.clearQueue();
        this.pendingQueueHints = { steer: [], followUp: [], composer: [] };
        for (const e of newSteering) {
          this.hintQueueImages("steer", e.images, e.text);
          await this.inner.steer(e.text, e.images?.length ? e.images : undefined);
        }
        for (const e of newFollowUp) {
          this.hintQueueImages("followUp", e.images, e.text);
          await this.inner.followUp(e.text, e.images?.length ? e.images : undefined);
        }
        this.queueMirror = [...newSteering, ...newFollowUp];
        this.persistQueue();
        return {
          removed: {
            id: removed.id,
            kind: removed.kind,
            text: removed.text,
            hasImages: Boolean(removed.images?.length),
            queuedAt: removed.queuedAt,
          },
          queueTrash: this.getQueueTrashView(),
          steering: [...this.inner.getSteeringMessages()],
          followUp: [...this.inner.getFollowUpMessages()],
          ...this.getQueueAttachmentView(),
        };
      }

      case "trash_direct_add": {
        // Dedicated to the composer's × clear button: writes the cleared input
        // content (text + images) straight into the trash.
        // Bypasses all live-queue mechanics — no enqueue, no dispatch, no
        // image hints, no clear-and-rebuild (fully isolated from
        // remove_queue_item's soft-delete path). The entry's kind is
        // "composer"; on restore it refills the composer for continued
        // editing (see restore_trash_item's composer branch).
        const text = typeof command.text === "string" ? command.text : "";
        const rawImages = Array.isArray(command.images) ? command.images : [];
        const images = rawImages
          .filter((im): im is QueueImage => Boolean(im) && typeof im === "object"
            && (im as QueueImage).type === "image"
            && typeof (im as QueueImage).data === "string"
            && typeof (im as QueueImage).mimeType === "string")
          .slice(0, 4);
        if (!text && images.length === 0) {
          throw new Error("trash_direct_add requires text or images");
        }
        const entry = createQueueEntry("composer", text, images.length > 0 ? images : undefined);
        this.queueTrash.push(entry);
        if (this.queueTrash.length > QUEUE_TRASH_MAX_ENTRIES) {
          this.queueTrash.splice(0, this.queueTrash.length - QUEUE_TRASH_MAX_ENTRIES);
        }
        this.persistQueue();
        return {
          entry: {
            id: entry.id,
            kind: entry.kind,
            text: entry.text,
            hasImages: Boolean(entry.images?.length),
            queuedAt: entry.queuedAt,
          },
          queueTrash: this.getQueueTrashView(),
        };
      }

      case "restore_trash_item": {
        // Undo / trash-bin restore: move one soft-deleted entry back into the
        // live queue. Same clear-all + re-enqueue strategy as move_queue.
        // Optional index places it within its kind (used by the undo toast,
        // where the queue hasn't changed yet); default appends to its kind.
        const id = command.id as string | undefined;
        if (typeof id !== "string" || !id) {
          throw new Error("restore_trash_item requires id");
        }
        const trashIdx = this.queueTrash.findIndex((e) => e.id === id);
        if (trashIdx < 0) {
          throw new Error("restore_trash_item entry not found in trash");
        }
        const [entry] = this.queueTrash.splice(trashIdx, 1);

        // composer entries (cleared input content): do not enter the live
        // queue; take them straight out of the trash and return the full
        // content (including image base64) for the frontend to refill the
        // composer for continued editing.
        if (entry.kind === "composer") {
          this.persistQueue();
          return {
            restoredComposer: {
              id: entry.id,
              kind: entry.kind,
              text: entry.text,
              images: entry.images ?? [],
              queuedAt: entry.queuedAt,
            },
            queueTrash: this.getQueueTrashView(),
          };
        }
        const rawIndex = command.index === undefined ? null : Number(command.index);
        if (rawIndex !== null && !Number.isInteger(rawIndex)) {
          throw new Error("restore_trash_item requires an integer index");
        }
        const steeringEntries = this.queueMirror.filter((e) => e.kind === "steer");
        const followUpEntries = this.queueMirror.filter((e) => e.kind === "followUp");
        const entries = entry.kind === "steer" ? steeringEntries : followUpEntries;
        if (rawIndex !== null && rawIndex >= 0 && rawIndex <= entries.length) {
          entries.splice(rawIndex, 0, entry);
        } else {
          // Original slot is gone (queue changed while trashed) — append.
          entries.push(entry);
        }
        const newSteering = entry.kind === "steer" ? entries : steeringEntries;
        const newFollowUp = entry.kind === "followUp" ? entries : followUpEntries;
        this.inner.clearQueue();
        this.pendingQueueHints = { steer: [], followUp: [], composer: [] };
        for (const e of newSteering) {
          this.hintQueueImages("steer", e.images, e.text);
          await this.inner.steer(e.text, e.images?.length ? e.images : undefined);
        }
        for (const e of newFollowUp) {
          this.hintQueueImages("followUp", e.images, e.text);
          await this.inner.followUp(e.text, e.images?.length ? e.images : undefined);
        }
        this.queueMirror = [...newSteering, ...newFollowUp];
        this.persistQueue();
        return {
          steering: [...this.inner.getSteeringMessages()],
          followUp: [...this.inner.getFollowUpMessages()],
          ...this.getQueueAttachmentView(),
          queueTrash: this.getQueueTrashView(),
        };
      }

      case "purge_trash": {
        // Permanent delete — no undo from here on. ids optional: omit to empty
        // the whole trash, pass ids to purge a selection. Confirmation lives in
        // the UI; the server just does what it's told.
        const ids = command.ids as string[] | undefined;
        if (Array.isArray(ids) && ids.length > 0) {
          const idSet = new Set(ids);
          this.queueTrash = this.queueTrash.filter((e) => !idSet.has(e.id));
        } else {
          this.queueTrash = [];
        }
        this.persistQueue();
        return { queueTrash: this.getQueueTrashView() };
      }

      case "resolve_recovery": {
        const keptIds = new Set((command.keep as string[] | undefined) ?? []);
        const discardIds = new Set((command.discard as string[] | undefined) ?? []);
        const continueRun = command.continueRun === true;
        let keptCount = 0;
        const failedIds = new Set<string>();
        const failedTexts: string[] = [];
        for (const entry of this.queueRecovery) {
          if (!keptIds.has(entry.id)) continue;
          try {
            await this.requeueEntry(entry);
            this.ensureMirrored(entry);
            keptCount += 1;
          } catch (error) {
            failedIds.add(entry.id);
            failedTexts.push(entry.text?.slice(0, 60) ?? entry.id);
            console.error(`[pi-web] resolve_recovery: keeping entry failed (${entry.kind}):`, error);
          }
        }
        // Successful keeps and discards leave recovery; failed keeps stay in
        // recovery so the user can retry or export them instead of losing them.
        const remaining = this.queueRecovery.filter(
          (entry) =>
            !(keptIds.has(entry.id) && !failedIds.has(entry.id))
            && !discardIds.has(entry.id),
        );
        const resolved = this.queueRecovery.length - remaining.length;
        this.queueRecovery = remaining;
        this.persistQueue();
        if (continueRun && keptCount > 0) {
          void this.runAgentContinue().catch((error) => {
            console.error("[pi-web] runAgentContinue failed:", error);
            this.emit({ type: "prompt_error", errorMessage: error instanceof Error ? error.message : String(error) });
          });
        }
        if (failedIds.size > 0) {
          console.error(`[pi-web] resolve_recovery: kept=${keptCount} failed=${failedIds.size} keptInRecovery=${remaining.length} texts=${JSON.stringify(failedTexts)}`);
        }
        return {
          resolved,
          kept: keptCount,
          remaining: this.getPendingRecoveryView(),
          failed: failedTexts,
        };
      }

      case "export_queue": {
        return {
          live: this.queueMirror.map((entry) => ({ ...entry })),
          recovery: this.queueRecovery.map((entry) => ({ ...entry })),
        };
      }

      case "import_queue": {
        const rawEntries = command.entries as QueueEntryInput[] | undefined;
        if (!Array.isArray(rawEntries)) throw new Error("import_queue requires entries[]");
        let imported = 0;
        for (const input of rawEntries) {
          if (
            (input.kind !== "steer" && input.kind !== "followUp")
            || typeof input.text !== "string"
          ) {
            continue;
          }
          const entry = createQueueEntry(input.kind, input.text, input.images);
          await this.requeueEntry(entry);
          this.ensureMirrored(entry);
          imported += 1;
        }
        this.persistQueue();
        // Return the mirror view (not pi's live arrays) so the frontend sees
        // every imported entry even when the agent is mid-run and has already
        // drained some/all of pi's followUpMessages. The mirror is kept in
        // sync with pi via queue_update events from the agent loop.
        return {
          imported,
          steering: this.queueMirror.filter((e) => e.kind === "steer").map((e) => e.text),
          followUp: this.queueMirror.filter((e) => e.kind === "followUp").map((e) => e.text),
          ...this.getQueueAttachmentView(),
        };
      }

      case "stage_recovery": {
        // Stage imported entries as pending recovery (NOT into the live pi
        // queue) so the QueueRecoveryDialog pops up and the user can choose:
        // re-queue / re-queue & continue / discard — same flow as crash
        // recovery. Lets the user decide whether to run an imported queue
        // instead of auto-executing it.
        const rawEntries = command.entries as QueueEntryInput[] | undefined;
        if (!Array.isArray(rawEntries)) throw new Error("stage_recovery requires entries[]");
        let staged = 0;
        for (const input of rawEntries) {
          if (
            (input.kind !== "steer" && input.kind !== "followUp")
            || typeof input.text !== "string"
          ) {
            continue;
          }
          const entry = createQueueEntry(input.kind, input.text, input.images);
          this.queueRecovery.push(entry);
          staged += 1;
        }
        this.persistQueue();
        return {
          staged,
          pendingRecovery: this.getPendingRecoveryView(),
        };
      }

      case "steer": {
        const steerImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        this.hintQueueImages("steer", steerImages, String(command.message ?? ""));
        await this.inner.steer(command.message as string, steerImages?.length ? steerImages : undefined);
        return null;
      }

      case "follow_up": {
        const followImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        this.hintQueueImages("followUp", followImages, String(command.message ?? ""));
        await this.inner.followUp(command.message as string, followImages?.length ? followImages : undefined);
        return null;
      }

      case "continue_queue": {
        // Deliver the live queue when the agent is completely idle — the same
        // runAgentContinue path as recovery's "re-queue & continue" and the
        // compaction_end listener. Covers the "queue recovered after a
        // restart but only re-queued, no continue" case, imports, etc.
        if (this.queueMirror.length === 0) return { started: false, empty: true };
        // During compaction pi rejects prompt(); runAgentContinue would no-op
        // (its own isCompacting guard) and the compaction_end listener delivers
        // the queue anyway. Report accurately instead of a phantom "started".
        if (this.inner.isStreaming || this.inner.isBashRunning || this.promptRunning || this.inner.isCompacting) {
          return { started: false };
        }
        void this.runAgentContinue();
        return { started: true };
      }

      case "get_tools": {
        // A hidden tool is withdrawn: pi ignores it when setting the active tools.
        const all: ToolInfo[] = this.inner.getAllTools().filter((t) => t.exposure !== "hidden");
        const active = new Set<string>(this.inner.getActiveToolNames());
        // The definition's description is not always what the model gets: `prepareLoadout`
        // hooks rewrite the declared ones (codemode notes what a script call to a tool resolves to).
        const declared = new Map((this.inner.agent.state?.tools ?? []).map((t) => [t.name, t.description]));
        // Active and callable, but requests leave the declaration out: codemode's "only" mode
        // does this to active `direct` tools. The set is private to pi 0.99's AgentSession.
        const hiddenDeclarations: unknown = Reflect.get(this.inner, "_hiddenDeclarations");
        const hidden = hiddenDeclarations instanceof Set ? hiddenDeclarations : new Set<unknown>();
        return all.map((t) => ({
          ...t,
          description: declared.get(t.name) ?? t.description,
          active: active.has(t.name),
          declarationHidden: hidden.has(t.name),
        }));
      }

      case "get_argument_completions": {
        const name = command.name;
        const prefix = command.prefix;
        if (typeof name !== "string" || typeof prefix !== "string") {
          throw new Error("name and prefix must be strings");
        }
        const registered = this.inner.extensionRunner.getCommand(name);
        const getCompletions = registered?.getArgumentCompletions;
        return getCompletions ? await getCompletions(prefix) : null;
      }

      case "get_commands": {
        const commands: SlashCommandInfo[] = [];
        for (const registered of this.inner.extensionRunner.getRegisteredCommands()) {
          commands.push({
            name: registered.invocationName,
            description: registered.description,
            source: "extension",
            sourceInfo: registered.sourceInfo,
          });
        }
        for (const template of this.inner.promptTemplates) {
          commands.push({
            name: template.name,
            description: template.description,
            source: "prompt",
            sourceInfo: template.sourceInfo,
          });
        }
        for (const skill of this.inner.resourceLoader.getSkills().skills) {
          commands.push({
            name: `skill:${skill.name}`,
            description: skill.description,
            source: "skill",
            sourceInfo: skill.sourceInfo,
          });
        }
        return { commands };
      }

      case "set_tools": {
        const toolNames = command.toolNames as string[];
        this.setActiveToolSelection(toolNames);
        return null;
      }

      case "reload": {
        // A reload invalidates the extension ctx the running turn still holds,
        // and the turn dies at its next extension hook (#1172). pi refuses too.
        if (this.isSessionRunningForReplacement()) {
          throw new Error("Wait for the current response to finish before reloading.");
        }
        this.renewExtensionUiStop();
        const activeToolNames = this.inner.getActiveToolNames();
        await this.waitForExtensionsBound();
        this.ui.resetExtensionStatusesForReload();
        this.ui.resetExtensionWidgetsForReload();
        this.ui.resetExtensionFrames();
        this.syncProjectTrust();
        await this.inner.reload();
        this.reportReloadIssues();
        // pi rebuilds from the tools active before, then extensions adjust them as they start
        // again; carry that result so a tool one switched off during reload stays off.
        this.setActiveToolSelection(activeToolNames);
        if (typeof this.inner.bindExtensions !== "function") {
          this.inner.extensionRunner.setUIContext?.(this.ui.createExtensionUiContext(), "rpc");
        }
        invalidateModelsCache();
        // /reload is how an edited extension is picked up; the provider lists' runtime follows.
        invalidateModelRuntimeWithExtensions();
        return { success: true };
      }

      case "abort_compaction": {
        this.inner.abortCompaction();
        return null;
      }

      case "extension_ui_response": {
        this.ui.resolveExtensionUiResponse(command as ExtensionUiResponse);
        return null;
      }

      case "extension_ui_input":
      case "custom_ui_message":
      case "custom_ui_result": {
        this.ui.takeCustomUiInput(command as CustomUiInput);
        return null;
      }

      case "custom_ui_inputs": {
        for (const input of command.inputs as CustomUiInput[]) this.ui.takeCustomUiInput(input);
        return null;
      }

      case "extension_ui_resize": {
        this.ui.resizeCustomUi(command.id, command.columns, command.rows);
        return null;
      }

      case "extension_footer_resize": {
        this.ui.resizeExtensionFooter(command.columns);
        return null;
      }

      case "set_auto_retry": {
        this.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
      }

      case "bash": {
        // Beside a run it may go, as in pi's TUI: pi holds its result until the run
        // ends (recordBashResult), so a tool call never loses its result's place.
        // A prompt on its way to a run (arrived, admitted, not streaming yet), or a
        // compaction, still refuses it.
        if ((this.pendingPromptCount + this.arrivingPromptCount > 0 && !this.inner.isStreaming) || this.inner.isCompacting || this.shellRunning) {
          throw new Error("Cannot run a shell command while the session is busy");
        }
        const bashCommand = command.command as string;
        const excludeFromContext = command.excludeFromContext === true;
        const bashCwd = this.inner.sessionManager.getCwd();
        // One `!` command per session at a time (the busy check above), so a per-wrapper
        // counter is enough; the id keeps sessions apart for a listener that holds them all.
        // A stub `inner` (tests) may have no session id, so one is not required here.
        const bashId = `${this.bashSequence++}-${randomUUID()}`;
        const bashStartedAt = Date.now();
        // pi counts a command as running only once executeBash starts; the hook comes first.
        this.userBashPending = true;
        // A bash run flips isRunning to true: broadcast before starting so the sidebar shows the running badge immediately.
        this.notifyRunningChange?.();
        // Brackets the run for extensions listing running commands (aiti-cmd's Running view):
        // pi emits only `bash_execution_update` here, which never reaches an extension as a
        // start. Emitted before the `user_bash` hook so a handler's dialog already has a row.
        this.emit({ type: "bash_execution_start", id: bashId, command: bashCommand, excludeFromContext, cwd: bashCwd } as unknown as AgentEvent);
        // What the command did, for the end frame: nothing ran yet, so "cancelled" until the result says otherwise.
        let bashOutcome: { exitCode: number | null; cancelled: boolean; error?: string } = { exitCode: null, cancelled: true };
        const liveOutput = this.createBashOutputSnapshots(bashCommand, bashId);
        try {
          // pi's TUI and RPC mode ask `user_bash` handlers first: one may run the
          // command itself (a sandbox, a remote host) or hand over how to. A handler
          // that throws has been reported by the runner and runs nothing, as there.
          const hooked = await this.inner.extensionRunner.emitUserBash?.({
            type: "user_bash",
            command: bashCommand,
            excludeFromContext,
            cwd: this.inner.sessionManager.getCwd(),
          }).catch((error: unknown) => {
            // The runner's extension_error is the notice, as pi's TUI shows it once.
            throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: EXTENSION_REPORTED_CODE });
          });
          let result;
          if (hooked?.result) {
            this.inner.recordBashResult?.(bashCommand, hooked.result, { excludeFromContext });
            result = hooked.result;
          } else {
            result = await this.inner.executeBash(bashCommand, liveOutput.onChunk, {
              excludeFromContext,
              // An extension's operations get what pi gives them: no `env` (its
              // executor's own, a sandbox's). Wrapping them would hand the host's
              // environment and agent bin directory into that sandbox.
              operations: hooked?.operations ?? createProjectCommandBashOperations({
                shellPath: this.inner.settingsManager.getShellPath(),
              }),
            });
          }
          if (result.fullOutputPath) this.bashOutputPaths.add(result.fullOutputPath);
          this.persistBashOnlySession();
          bashOutcome = { exitCode: result.exitCode ?? null, cancelled: result.cancelled === true };
          return result;
        } catch (error) {
          bashOutcome = { exitCode: null, cancelled: true, error: error instanceof Error ? error.message : String(error) };
          throw error;
        } finally {
          this.userBashPending = false;
          liveOutput.stop();
          this.emit({
            type: "bash_execution_end",
            id: bashId,
            command: bashCommand,
            excludeFromContext,
            ...bashOutcome,
            durationMs: Date.now() - bashStartedAt,
          } as unknown as AgentEvent);
          // A run that ended while the command went on reports its end now (isRunning() held it).
          this.notifyAgentRunCompleteIfIdle();
          this.resetIdleTimer();
          invalidateSessionListCache();
          // bash finished (isRunning may drop back): broadcast so the sidebar running marker clears.
          this.notifyRunningChange?.();
        }
      }

      case "abort_bash": {
        this.forceShutdownOnIdle = true;
        this.forceShutdownCoversShell = true;
        this.resetIdleTimer();
        this.inner.abortBash();
        return null;
      }

        default:
          throw refusal(`Unsupported command: ${type}`, 400);
      }
    } finally {
      promptCounted();
      if (tracksMutation) this.activeMutatingCommands = Math.max(0, this.activeMutatingCommands - 1);
      // A command can change what a footer reads with no session event to say so: pi tells only
      // the extensions of a model picked while idle (`model_select`).
      if (tracksMutation) this.ui.scheduleExtensionFrameRender();
      this.checkExtensionShutdown();
    }
  }

  /**
   * Once, as closing starts and before extensions hear session_shutdown: the
   * MCP host's own handler runs after every other extension's, and one that
   * never returns would leave its records behind (lib/mcp-host.ts).
   */
  private disposeMcpHost(): void {
    if (this.mcpHostDisposed) return;
    this.mcpHostDisposed = true;
    try {
      this.mcpHost?.dispose();
    } catch (error) {
      console.error("[pi-web] MCP host dispose failed:", error instanceof Error ? error.message : error);
    }
  }

  destroy(reason: AgentWrapperEndReason = "shutdown"): void {
    if (!this._alive) return;
    this._alive = false;
    this.closingAt ??= Date.now();
    this.disposeMcpHost();
    // Tell attached SSE listeners to drop this instance so the browser
    // EventSource errors and reconnects instead of staying OPEN on a dead wrapper.
    if (!this.extensionShutdownRequested) this.emit({ type: "session_shutdown" });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    for (const timer of this.awaitingInputPushes.values()) if (timer) clearTimeout(timer);
    this.awaitingInputPushes.clear();
    this.clearRunIntentTimer();
    this.runIntent = false;
    this.idleDeadlineAt = null;
    if (this.inner.isBashRunning) this.inner.abortBash();
    this.unsubscribe?.();
    this.ui.cancelExtensionUi();
    this.ui.pendingUiResponses.clear();
    this.ui.pendingUiRequests.clear();
    this.activeToolEvents.clear();
    this.nestedToolCalls.clear();
    this.completedToolEvents.clear();
    this.pendingParallelToolCalls.clear();
    this.ui.clearExtensionWidgets(false);
    this.ui.disposeExtensionFrames();

    const finishDispose = () => {
      try {
        this.inner.dispose();
      } finally {
        // Here rather than in the registry's onDestroy callback, which a replacement swaps out.
        recordSessionClosed(this);
        try {
          // Unregister before the session_ended broadcast (upstream order): a
          // listener re-entering the registry must not find this wrapper still listed.
          this.onDestroyCallback?.(reason);
          if (this.extensionShutdownRequested) {
            invalidateSessionPathCache(this.sessionId);
            if (this.sessionFile) invalidateSessionManagerCache(this.sessionFile);
            invalidateSessionListCache();
            this.extensionShutdownComplete = true;
            this.emit({ type: "session_ended", sessionId: this.sessionId });
          }
        } finally {
          this.resolveDisposed();
          try {
            this.agentSessionEndCallback?.(reason);
          } catch (e) {
            console.error("[pi-web] agent session end dispatch failed:", e instanceof Error ? e.message : e);
          }
          this.notifyRunningChange?.();
        }
      }
    };

    // Always emit session_shutdown before dispose, even when callers skip
    // shutdown() (process exit, direct destroy). Await when possible so
    // extension MCP children can reap before the runner is invalidated.
    if (this.sessionShutdownEmitted) {
      finishDispose();
      return;
    }

    this.sessionShutdownEmitted = true;
    const emit = this.inner.extensionRunner?.emit;
    if (typeof emit !== "function") {
      finishDispose();
      return;
    }

    void this.emitSessionShutdown(emit)
      .catch((error) => {
        console.error(
          "[pi-web] session_shutdown before dispose failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(finishDispose);
  }

  async shutdown(reason: AgentWrapperEndReason = "shutdown"): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (!this._alive) return;
    // Closing starts before the first await, so a request that arrives while
    // extensions shut down starts a fresh wrapper instead of prompting this one.
    this.closing = true;
    this.closingAt ??= Date.now();

    this.shutdownPromise = (async () => {
      try {
        try {
          // A session_start handler waiting on a dialog would hold the binding as long as nobody
          // answers it, and idle cleanup runs when nobody is there (#1678): it gets the cancelled
          // answer destroy() gives. Whatever else holds the binding gets the hooks' deadline.
          if (this.extensionBindingPromise && !this.extensionsBound) {
            this.ui.cancelExtensionUi();
            if (await this.raceShutdownDeadline(this.waitForExtensionsBound()) === "timeout") {
              console.warn(
                `[pi-web] extensions did not finish session_start for session ${this.sessionId} within ${SESSION_SHUTDOWN_DEADLINE_MS} ms; shutting it down anyway`,
              );
            }
          }
        } catch (error) {
          console.error(
            "[pi-web] extension binding failed before session shutdown:",
            error instanceof Error ? error.message : error,
          );
        }
        // After binding, so the host's session_start has run and finds nothing to record later.
        this.disposeMcpHost();
        if (!this.sessionShutdownEmitted) {
          this.sessionShutdownEmitted = true;
          const emit = this.inner.extensionRunner?.emit;
          if (typeof emit === "function") await this.emitSessionShutdown(emit);
        }
      } finally {
        this.destroy(reason);
      }
    })();
    return this.shutdownPromise;
  }

  /**
   * Gives extensions at most SESSION_SHUTDOWN_DEADLINE_MS to handle
   * session_shutdown, then returns so the SDK session is disposed and
   * unregistered anyway. Closing an MCP connection has no upper bound: it waits
   * for a token refresh in flight and for a stdio child whose daemonized
   * grandchild may never close stdout.
   */
  private async emitSessionShutdown(
    emit: NonNullable<AgentSessionLike["extensionRunner"]["emit"]>,
  ): Promise<void> {
    // A synchronous throw becomes a rejection, and a rejection that arrives
    // after the deadline is still handled by the race.
    const handled = (async () => {
      await emit.call(this.inner.extensionRunner, { type: "session_shutdown", reason: "quit" });
    })();
    if (await this.raceShutdownDeadline(handled) === "timeout") {
      console.warn(
        `[pi-web] extensions did not finish session_shutdown for session ${this.sessionId} within ${SESSION_SHUTDOWN_DEADLINE_MS} ms; disposing it anyway`,
      );
    }
  }

  /** `work`, or "timeout" once SESSION_SHUTDOWN_DEADLINE_MS has passed; a later rejection of `work` stays handled. */
  private async raceShutdownDeadline(work: Promise<unknown>): Promise<"done" | "timeout"> {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      deadlineTimer = setTimeout(() => resolve("timeout"), SESSION_SHUTDOWN_DEADLINE_MS);
      // A quitting process must not wait for an extension's cleanup.
      deadlineTimer.unref?.();
    });
    try {
      return await Promise.race([work.then(() => "done" as const), deadline]);
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  /**
   * `ctx.newSession()` of an extension command, as pi's runtime does it (`AgentSessionRuntime.newSession`):
   * `session_before_switch` (reason "new") may cancel; the new session is created beside this one,
   * linked to `parentSession`, started, set up, and handed to `withSession`. It is a session of its
   * own with its own wrapper and id, never this wrapper's AgentSession swapped in place
   * (docs/agents/sessions.md): the page follows it through `session_replaced`, as it follows a fork,
   * and this session closes once the command that replaced it has ended.
   */
  private async runExtensionNewSession(options?: NewSessionOptionsLike): Promise<{ cancelled: boolean }> {
    // Every refusal is `{ cancelled: true }`, all the extension API can say (#2155): a side chat or a
    // subagent (no `startNewSession`), a closing wrapper, another replacement under way, or a source
    // still streaming, compacting or running a `!` command.
    const startNewSession = this.startNewSession;
    const busy = () => !this._alive || this.closing || this.sessionReplacement !== null
      || this.shellRunning || this.inner.isStreaming || this.inner.isCompacting;
    if (!startNewSession || this.sideChat || busy()) return { cancelled: true };
    const runner = this.inner.extensionRunner;
    if (runner.hasHandlers?.("session_before_switch")) {
      const result = await runner.emit?.({ type: "session_before_switch", reason: "new" }) as { cancel?: boolean } | undefined;
      // A handler's cancel: nothing is written.
      if (result?.cancel === true) return { cancelled: true };
    }
    // A handler may have waited on a dialog meanwhile.
    if (busy()) return { cancelled: true };
    const sessionManager = this.inner.sessionManager;
    const currentSessionFile = this.inner.sessionFile;
    if (!sessionManager.isPersisted() || !currentSessionFile) return { cancelled: true };

    this.sessionReplacement = "new";
    let replaced = false;
    try {
      // Beside the source, as a fork, and written now: pi would wait for a message, and the
      // page and the registry open a session by its file.
      // Linked to its source like a fork: the caller's parentSession, else the source itself.
      const newManager = SessionManager.create(sessionManager.getCwd(), path.dirname(currentSessionFile), {
        parentSession: options?.parentSession || currentSessionFile,
      });
      const newSessionFile = newManager.getSessionFile() as string;
      if (!writeUnflushedSession(newManager, newSessionFile)) throw new Error("New session is missing a session header");
      const newSessionId = newManager.getSessionId();
      cacheSessionPath(newSessionId, newSessionFile);
      invalidateSessionListCache();

      // The model, level and tools this session runs on, as a recreated session keeps them.
      const { model, thinkingLevel } = this.startupModel();
      const toolNames = readSessionToolSelection(sessionManager.getEntries());
      const next = await startNewSession(newSessionId, newSessionFile, {
        ...(toolNames !== undefined ? { toolNames } : {}),
        ...(model ? { initialModel: { provider: model.provider, modelId: model.id } } : {}),
        allowInitialModelFallback: true,
        ...(thinkingLevel && isThinkingLevel(thinkingLevel) ? { thinkingLevel } : {}),
      });
      await next.waitUntilReady();
      if (options?.setup) {
        await options.setup(next.inner.sessionManager);
        next.inner.refreshContext?.();
      }
      replaced = true;
      this.replacedBy = newSessionId;
      invalidateSessionListCache();
      // Before withSession: what it starts there (a kickoff prompt) streams to a page already on it.
      this.emit({ type: "session_replaced", sessionId: this.sessionId, newSessionId });
      void this.shutdownAfterReplacingCommand();
      if (options?.withSession) {
        const createContext = (next.inner as { createReplacedSessionContext?: () => unknown }).createReplacedSessionContext;
        if (typeof createContext !== "function") throw new Error("The new session cannot give extensions its context");
        await options.withSession(createContext.call(next.inner));
      }
      return { cancelled: false };
    } finally {
      if (!replaced && this._alive) this.sessionReplacement = null;
    }
  }

  /** The source of `ctx.newSession()`: closed once the command (the prompt that runs it) has ended. */
  private async shutdownAfterReplacingCommand(): Promise<void> {
    while (this._alive && (this.isSessionRunningForReplacement() || this.activeMutatingCommands > 0)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, REPLACED_SOURCE_POLL_MS);
        timer.unref?.();
      });
    }
    if (this._alive) await this.shutdownAfterSessionReplacement("new");
  }

  /** Every open extension dialog and custom overlay gets the answer a closed one gets. */

  private createExtensionCommandContextActions(): ExtensionCommandContextActionsLike {
    return {
      waitForIdle: async () => {
        const agent = this.inner.agent as { waitForIdle?: () => Promise<void> };
        await agent.waitForIdle?.();
      },
      newSession: (options) => this.runExtensionNewSession(options),
      fork: async () => ({ cancelled: true }),
      navigateTree: async (targetId, options) => {
        const result = await this.navigateTreeKeepingToolSelection(targetId, {
          summarize: options?.summarize,
          customInstructions: options?.customInstructions,
          replaceInstructions: options?.replaceInstructions,
          label: options?.label,
        });
        // Same semantics as the navigate_tree command: after a branch, land the current model/thinking onto the new chain to prevent display regression.
        if (!result.cancelled) this.syncSessionSettingsAfterBranch();
        return { cancelled: result.cancelled };
      },
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {
        // As pi's TUI: a command runs inside its own prompt, so the pending
        // prompt does not count; only a streaming or compacting turn does.
        const busy = this.inner.isStreaming
          ? "Wait for the current response to finish before reloading."
          : this.inner.isCompacting
            ? "Wait for compaction to finish before reloading."
            : null;
        if (busy) {
          this.emit({
            type: "extension_ui_request",
            id: randomUUID(),
            method: "notify",
            notifyType: "warning",
            message: busy,
          } as ExtensionUiRequest as AgentEvent);
          return;
        }
        this.ui.resetExtensionStatusesForReload();
        this.ui.resetExtensionWidgetsForReload();
        this.ui.resetExtensionFrames();
        this.syncProjectTrust();
        await this.inner.reload({
          beforeSessionStart: () => {
            this.inner.extensionRunner.setUIContext?.(this.ui.createExtensionUiContext(), "rpc");
          },
        });
        this.reportReloadIssues();
        // As the `reload` command: the provider lists' runtime follows.
        invalidateModelRuntimeWithExtensions();
      },
    };
  }

  /** A startup issue found once the wrapper exists (the model it could not restore); none for a subagent or side chat. */
  addStartupIssue(issue: StartupIssue): void {
    if (this.startupNotices) this.notifyIssue(issue);
  }

  /** Tells the streams open now; a session's own wrapper keeps the notice for the ones opened later. */
  private notifyIssue(issue: StartupIssue): void {
    const notice = {
      type: "extension_ui_request",
      id: randomUUID(),
      method: "notify",
      notifyType: issue.type,
      message: issue.message,
    } as ExtensionUiRequest as AgentEvent;
    if (this.startupNotices && this.startupNotices.length < STARTUP_NOTICE_LIMIT) this.startupNotices.push(notice);
    this.emit(notice);
  }

  /**
   * pi's TUI lists `[Extension issues]` again after `/reload`: an edited extension that broke says
   * so to every stream on the session, and they replace the startup notices later streams get.
   */
  private reportReloadIssues(): void {
    let issues: StartupIssue[];
    try {
      issues = collectStartupIssues({ extensions: this.inner.resourceLoader?.getExtensions?.() });
    } catch {
      return; // The reload itself went through; its report is best effort.
    }
    for (const issue of issues) console.warn(`[pi-web] session ${this.sessionId} reload: ${issue.message}`);
    if (this.startupNotices) {
      // The replaced issues' entries must leave the replay log too: a stream
      // attaching later gets the new issues from startupNotices, and the dedup
      // above keys on ids the replaced set no longer holds — the stale copies
      // would say themselves a second time.
      const replaced = new Set(this.startupNotices
        .map((event) => (event as { id?: unknown }).id)
        .filter((id): id is string => typeof id === "string"));
      if (this.recentNotices) {
        for (let i = this.recentNotices.length - 1; i >= 0; i--) {
          if (replaced.has(this.recentNotices[i].id)) this.recentNotices.splice(i, 1);
        }
      }
      this.startupNotices.length = 0;
    }
    for (const issue of limitStartupNotices(issues)) this.notifyIssue(issue);
  }

  /**
   * The Stop signal extension dialogs answer to, renewed when an earlier Stop left it aborted
   * (Stop rejects every dialog shown under it). A `session_before_*` hook needs it renewed too:
   * pi's runner logs a handler that throws and goes on as if it had not answered, so a guard's
   * "Fork anyway?" would never show and the fork would go through.
   */
  private renewExtensionUiStop(): AbortSignal {
    return this.ui.renewExtensionUiStop();
  }

  /**
   * As AgentSessionRuntime.emitBeforeFork(): only when a handler listens, and true on `{ cancel: true }`.
   * A Stop while it runs counts as a cancel: it closes the handler's dialog, which pi's TUI answers
   * with `undefined` and a guard reads as no.
   */
  private async forkCancelledByExtension(entryId: string, position: "before" | "at"): Promise<boolean> {
    const stopSignal = this.renewExtensionUiStop();
    // Bound first, as pi forks only a bound session: before that a handler sees no UI
    // (`ctx.hasUI` false) and takes its non-interactive branch. A binding that failed
    // leaves no handler to ask; the copy goes on.
    try {
      await this.waitForExtensionsBound();
    } catch {
      return false;
    }
    const runner = this.inner.extensionRunner;
    if (!runner.emit || !runner.hasHandlers?.("session_before_fork")) return false;
    const result = await runner.emit({ type: "session_before_fork", entryId, position });
    return (result as { cancel?: unknown } | undefined)?.cancel === true || stopSignal.aborted;
  }

  private syncProjectTrust(): void {
    const status = getProjectTrustStatus(this.cwd, getAgentDir());
    this.inner.settingsManager.setProjectTrusted(status.trusted);
  }
}

// ============================================================================
// Session registry
// ============================================================================

declare global {
  var __piRunningListeners: Set<(ids: string[]) => void> | undefined;
  var __piRunningSnapshot: string | undefined;
  var __piSessions: Map<string, AgentSessionWrapper> | undefined;
  var __piStartLocks: Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> | undefined;
  /** Debug panel: the id a `__new__…`/`__recreate__…` start registered its wrapper under, while its lock is held. */
  var __piStartRegisteredIds: Map<string, string> | undefined;
  var __piStartingSessionCwds: Map<string, number> | undefined;
  var __piStartingSessionIds: Set<string> | undefined;
  /** The manager each start of a saved session builds on, until its wrapper registers. */
  var __piStartingManagers: Map<string, SessionManager> | undefined;
}
