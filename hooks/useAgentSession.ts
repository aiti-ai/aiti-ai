"use client";

// [merge 2026-12] 上游 0.21.0 把本 hook 拆成了 useExtensionUi / useNoticeQueue /
// useSessionEventStream / useSessionModels。fork 保留单文件实现（同
// lib/agent-session-wrapper.ts 先例：上游抽出的文件留在树里、无 import 方、无害），
// 上游语义变更逐处内联移植。#1965 typing：AgentWireEvent（lib/agent-events.ts，
// SDK 派生）在下方以本地联合类型扩展 fork 服务端自有事件（lib/rpc-manager.ts）。
import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useReducer } from "react";
import { apiUrl } from "@/lib/base-path";
import { stripAnsi } from "@/lib/ansi";

import type {
  AgentMessage,
  BlockingExtensionUiRequest,
  ExtensionStatusItem,
  ExtensionUiRequest,
  ExtensionWidgetItem,
  SessionInfo,
  SessionTreeNode,
  ToolResultMessage,
  UserMessage,
} from "@/lib/types";
import { isBlockingExtensionUiRequest } from "@/lib/browser-notifications";
import { normalizeToolCalls } from "@/lib/normalize";
import { AgentCommandError, agentStatusUrl, EXTENSION_REPORTED_CODE, describeAgentCommandError, isPromptRejectedError, isTransportLoadError, sendAgentCommand } from "@/lib/agent-client";
import type { ChatDraftImage } from "@/lib/composer/draft-api";
import { applyDraftIntent } from "@/lib/composer/draft-api";
import type { PendingRecoveryItem, QueueEntry, QueueEntryInput, QueueTrashItem } from "@/lib/queue-store";
import { readCachedModels, writeCachedModels } from "@/lib/models-client-cache";
import { readBackendModels, writeBackendModels } from "@/lib/backend-models-client-cache";
import { createSideChat, SIDE_REFUSAL_MESSAGES } from "@/lib/side-chat-client";
import { missingCwdFromBody } from "@/lib/missing-cwd";
import { subscribeRunningEvents } from "@/lib/agent-running-events";
import { forkFailureMessage } from "@/lib/sidebar-actions";
import {
  deleteSessionViewSnapshot,
  getSessionViewSnapshot,
  setSessionViewSnapshot,
} from "@/lib/session-view-cache";
import { snapshotOfSessionRead } from "@/lib/session-view-prefetch";
import { getDraft, holdStoredDraft, parkedNewSessionDraftKey, rekeyDraft, restoreDraftSubmission, setDraft, type ChatDraft } from "@/lib/draft-store";
import { getPreferredToolPreset, setPreferredToolPreset } from "@/lib/tool-preset-preference";
import { CONFIGURED_TOOL_PRESET, getPresetFromToolNames, getToolNamesForPreset, type ToolEntry, type ToolPreset } from "@/lib/tool-presets";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { mergeSessionStats, type SessionFileStats } from "@/lib/session-stats";
import { formatSessionSummary } from "@/lib/session-stats-format";
import { userMessageKey } from "@/lib/prompt-recovery";
import type { SessionRequestAnswer, SessionRequestPayload } from "@/lib/ext/types";
import { runNewSessionPreparers, type NewSessionPreparer } from "@/hooks/new-session-preparers";
import { buildDelayedSendPlanPayload, type DelayedSendValue } from "@/lib/delayed-send";
import { useI18n } from "@/hooks/useI18n";
import { carryMessageKeys, messageRenderKeys, withLiveUserEntryId, type DeliveredUserMessage } from "@/lib/message-keys";
import { createIdleMessageReads, entriesAfter } from "@/lib/idle-message-read";
import { isHiddenCustomMessage } from "@/lib/message-display";
import {
  AgentEventConnection,
  canReleaseHiddenEventStream,
  SESSION_LEASE_TIMEOUT_MS,
  sessionLeaseShowsActivity,
  type SessionLeaseReply,
} from "@/lib/agent-event-connection";
import { HIDDEN_PAGE_GRACE_MS } from "@/hooks/usePageHidden";
import type { DebugClientLease, DebugClientSession, DebugEventConnectionSnapshot, DebugStreamCloseReason } from "@/lib/debug-types";
import { pageId, peekPageId, trackEventSource } from "@/lib/page-debug";
import type { Translate } from "@/lib/i18n/types";
import type { AgentWireEvent } from "@/lib/agent-events";
import { AGENT_EVENT_HEARTBEAT_MS, isNestedToolExecutionEvent, isSystemMessageEvent, toolResultFromExecutionEnd } from "@/lib/agent-event-wire";
import { runStatePhase, type RunningToolInfo } from "@/lib/chat-phase-label";
import { getToolExecutionProgress } from "@/lib/tool-execution-progress";
import { CODEMODE_TOOL_NAME, getCodemodeProgress } from "@/lib/codemode-view";
import { createShownNotices, extensionErrorMessage } from "@/lib/startup-issues";
import { updateExtensionWidgets } from "@/lib/extension-widgets";
import { bareMcpOpensSettings } from "@/lib/mcp-command";
import { copyText } from "@/lib/clipboard";
import type { SettingsSection } from "@/lib/settings-navigation";
import { withTranscriptNotices } from "@/lib/transcript-notices";
import { applyToolClockEvent, endedToolClocks, NO_TOOL_CLOCKS, withoutToolClock, type ToolClocks } from "@/lib/tool-clock";
import { restartStuckSession } from "@/lib/session-restart";
import {
  enqueueExtensionUiRequest,
  isPanelWebCardRequest,
  removeExtensionUiRequest,
  retainExtensionUiRequests,
  upsertExtensionUiRequest,
} from "@/lib/extension-ui-queue";
import {
  shouldShowScrollToLatest,
  STEP_FOLLOW_TOP_OFFSET,
} from "@/lib/chat-lazy-load";
import {
  INITIAL_STREAMING_STATE,
  streamReducer,
  type ClientAssistantMessageEvent,
  type StreamAction,
} from "@/lib/streaming-message";

/**
 * Events that prove the agent is still moving, for the stall hint. Deliberately no
 * `heartbeat` (every 30s, even for a wedged run) and no UI/permission events (the agent
 * can sit on those while a person decides).
 */
const AGENT_ACTIVITY_EVENT_TYPES: ReadonlySet<string> = new Set([
  "connected",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "agent_start",
  "agent_end",
  "agent_settled",
  "prompt_done",
  "prompt_error",
  "compaction_start",
  "compaction_end",
  "auto_compaction_start",
  "auto_compaction_end",
]);

export interface SessionData {
  sessionId: string;
  filePath: string;
  totalActiveMs: number;
  tree: SessionTreeNode[];
  leafId: string | null;
  toolNames?: string[];
  /** Opaque freshness token for the session view cache (summary tree reads). */
  snapshotRevision?: string | null;
  /** "summary" when `tree` carries the body-free navigation format. */
  treeFormat?: "summary";
  context: {
    messages: AgentMessage[];
    entryIds: string[];
    oldestEntryId: string | null;
    hasMore: boolean;
    turnsBefore: number;
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
  };
  /** Cumulative usage over ALL session-file entries (incl. compacted history). */
  stats?: SessionFileStats;
  /** True when GET ?force=1 dropped a stale live wrapper and rebuilt from disk. */
  wrapperRebuilt?: boolean;
}

/** The fork server's own wire events (lib/rpc-manager.ts): absent from upstream's
 *  AgentWireEvent (#1965) because they are fork backend-session surfaces. Declared here so
 *  the strict switch below type-checks for both sides — the upstream SDK-derived union is
 *  reused, not duplicated. */
type ForkAgentWireEvent =
  | { type: "task_update"; todos: unknown }
  | { type: "session_backend_dead" }
  | { type: "session_backend_ready"; id: string }
  | { type: "model_select"; model?: { id?: unknown; provider?: unknown } }
  /** Backend switched its permission mode (set_mode echo, or a CLI-side change such as the
   *  agent entering/leaving plan). `modes` rides along when the backend re-announces its
   *  list with the change. */
  | { type: "permission_mode_changed"; mode?: unknown; modes?: unknown }
  | { type: "interaction_request"; requestId: unknown; kind?: unknown; toolName?: unknown; prompt?: unknown; plan?: unknown; url?: unknown; launchUrl?: unknown; questions?: unknown; input?: unknown }
  | { type: "interaction_expired"; requestId: unknown }
  | { type: "provider_runtime_headers_request"; requestId: unknown; providerId: unknown; modelRef?: unknown; reason?: unknown; captchaConfig?: unknown }
  | { type: "provider_headers_expired"; requestId: unknown }
  | { type: "auto_compaction_start" }
  | ({ type: "auto_compaction_end" } & Omit<Extract<AgentWireEvent, { type: "compaction_end" }>, "type">);

/** One event on the session's stream as this page parses it: upstream's typed wire union
 *  (#1965) extended with the fork's own events. */
type AgentEvent = AgentWireEvent | ForkAgentWireEvent;

interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

interface LastAssistantTextResponse {
  text?: string;
}

/** Task entry (read-only mirror of the agent working plan; wire-shaped like zcode TodoWrite, shared by task_update/get_state). */
type SessionTask = {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: string;
};

/** Defensively normalize the task_update payload (untrusted backend surface: invalid entries are dropped). */
function normalizeTasks(raw: unknown): SessionTask[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionTask[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.content !== "string" || !o.content) continue;
    if (o.status !== "pending" && o.status !== "in_progress" && o.status !== "completed") continue;
    out.push({
      content: o.content,
      status: o.status,
      ...(typeof o.priority === "string" && o.priority ? { priority: o.priority } : {}),
    });
  }
  return out;
}

type AgentStateResponse = {
  model?: { provider: string; id: string };
  sessionId?: string;
  /** One-bit get_usage probe permission (§4-A4): set by /api/agent/[id] for the local pi
   *  family (wrapper/handle fallback). Kept separate from `capabilities` on purpose — the
   *  client reads a non-empty capabilities object as "external backend" (fork-new gating,
   *  queue-only heuristic), and a local capabilities object would flip those. */
  usageCapability?: boolean;
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  /** Active time over the live wrapper's entries (the snapshot carries the same field). */
  totalActiveMs?: number;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  /** Authoritative busy flag (delivered via the server's get_state / connected frames; same criteria as the sidebar running set):
   *  covers busy states beyond isStreaming (manual compaction aborts the current run first, queued follow-up dispatch, etc.). */
  isRunning?: boolean;
  isPromptRunning?: boolean;
  /** Run start time (epoch ms): recorded by the external backend handle; authoritative value for restoring the elapsed-time origin after reopening the page. */
  runStartedAt?: number;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  /** Compaction parked server-side (lib/compact-queue); absent from older servers — treat as "no park". */
  compactQueued?: boolean;
  autoCompactionEnabled?: boolean;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  extensionFooter?: string[] | null;
  extensionHeader?: string[] | null;
  /** Monotonic queue revision rev carried by ext-agent backends (queue_update events and get_state snapshots share the same axis);
   *  local pi sessions lack this field (the guard automatically degrades to the original behavior). */
  queuedMessages?: { steering?: string[]; followUp?: string[]; rev?: number } | null;
  /** Task-list snapshot (same source as task_update events; materialized via get_state, seeds restored after page refresh) */
  tasks?: SessionTask[] | null;
  pendingRecovery?: PendingRecoveryItem[] | null;
  queueTrash?: QueueTrashItem[] | null;
  /** Backend session capability declaration (capability-aware control rendering) */
  capabilities?: Record<string, boolean>;
  /** Permission mode in effect (get_state projection; absent = backend does not report it). */
  permissionMode?: string;
  /** Modes the backend declares (composer dropdown source; absent = static fallback list). */
  permissionModes?: Array<{ id: string; name?: string; description?: string }>;
  /** Backend source label (e.g. "claude-code-agent/claude-code") */
  backendSource?: string;
  /** Calls still running on the server (fork-new field, absent from older servers —
   *  treat as unknown): a state read restores the running-tools phase without the
   *  SSE replay — the repair path for a stream that went half-dead in the background. */
  runningTools?: RunningToolInfo[];
};

/** A footer's or header's lines as received: anything but a list of strings is no component. */
function frameLines(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((line) => typeof line === "string") ? value : null;
}

/** Session "busy" decision (server-authoritative criteria first): used uniformly by open-session adoption / reconciliation / the guard poll.
 *  isRunning covers busy states beyond isStreaming (manual compaction, promptRunning, etc.);
 *  falls back to the original three flags when older servers lack the field — never misreads idle because a field is missing. */
function stateIsActive(state?: AgentStateResponse | null): boolean {
  if (!state) return false;
  return Boolean(state.isRunning || state.isStreaming || state.isPromptRunning || state.isCompacting);
}

export interface QueuedMessages {
  steering: string[];
  followUp: string[];
  /** Parallel attachment flags (index-aligned with steering/followUp, optional / backward-compatible): used for queue-row attachment icons. */
  steeringHasImages?: boolean[];
  followUpHasImages?: boolean[];
}

function normalizeQueuedMessages(q?: { steering?: string[]; followUp?: string[]; steeringHasImages?: boolean[]; followUpHasImages?: boolean[] } | null): QueuedMessages {
  return {
    steering: q?.steering ?? [],
    followUp: q?.followUp ?? [],
    ...(Array.isArray(q?.steeringHasImages) ? { steeringHasImages: q.steeringHasImages } : {}),
    ...(Array.isArray(q?.followUpHasImages) ? { followUpHasImages: q.followUpHasImages } : {}),
  };
}

/** queue_update reports plain text only (pi protocol limitation): align the stale local attachment-flag arrays with the new text lengths.
 *  Same length → keep as-is (most fresh values were just written from the queue RPC response); shorter → FIFO head consumed, keep the tail;
 *  longer → flags for newly enqueued tail entries are unknown → pad with false. */
function alignQueueAttachmentFlags(prev: boolean[] | undefined, nextLen: number): boolean[] {
  const p = prev ?? [];
  if (p.length === nextLen) return p;
  if (p.length > nextLen) return p.slice(p.length - nextLen);
  return [...p, ...Array<boolean>(nextLen - p.length).fill(false)];
}

/** Fallback origin for the run elapsed timer: the latest user message's timestamp (= when that prompt was sent).
 *  On page reopen / reconnect the agent_start event is already missed — the origin must not be "the moment the page
 *  opened" (the old behavior restarted the timer from zero on every open); count from after that message was sent.
 *  Returns null when no usable timestamp exists. */
function deriveRunStartedAt(messages: AgentMessage[]): number | null {
  let userIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") { userIndex = i; break; }
  }
  if (userIndex === -1) return null;
  const promptTimestamp = messages[userIndex].timestamp;
  if (typeof promptTimestamp === "number" && promptTimestamp > 0) return promptTimestamp;
  // Replayed user messages from external backends may lack a timestamp (liveHistory shapes such as codebuddy):
  // fall back to the first timestamped message after it (the earliest known activity moment of that run).
  for (let i = userIndex + 1; i < messages.length; i++) {
    const timestamp = messages[i].timestamp;
    if (typeof timestamp === "number" && timestamp > 0) return timestamp;
  }
  return null;
}

/** The messages without that one (by identity, its last occurrence); the same array when it is absent. */
function withoutMessage(messages: AgentMessage[], message: AgentMessage): AgentMessage[] {
  const index = messages.lastIndexOf(message);
  return index === -1 ? messages : [...messages.slice(0, index), ...messages.slice(index + 1)];
}

function countUserMessages(messages: readonly AgentMessage[], key: string): number {
  return messages.reduce((count, message) => (
    message.role === "user" && userMessageKey(message) === key ? count + 1 : count
  ), 0);
}

type ExtensionUiDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;
type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;
export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  exiting?: boolean;
  /** Does not expire on the 5s countdown: it stays until closed. Multi-line notices
   * (command output such as /vault list) are rendered as a floating window and are
   * sticky, since a window that vanishes mid-drag or maximized is no window. */
  sticky?: boolean;
};

type NoticeState = {
  visible: NoticeItem[];
  pending: NoticeItem[];
};

type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "mark_oldest_exiting" }
  // Fork: the notice shelf's manual close (tap / swipe / ✕) — only the touched
  // notice exits; the rest keep counting down.
  | { type: "dismiss"; id: string }
  | { type: "remove"; id: string };

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string; progress?: string }[] }
  | { kind: "compacting" }
  | null;

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  sourceInfo?: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  };
}

export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; action?: "openSessionStats" | "openSettings" | "compact" | "openSideChat" | "openModelSelector" };

/**
 * A `!` command on its way into the transcript: running, or finished during a run, whose
 * result pi holds until the run ends (`recordBashResult`) and writes before `agent_settled`.
 * The first session read after the run's end has it, and the card goes then.
 */
export interface PendingBash {
  command: string;
  excludeFromContext: boolean;
  /** When it started, the card's identity (its expanded state is per card). */
  startedAt: number;
  /** What the command printed so far, the tail of the wrapper's `bash_output` snapshots; the result replaces it. */
  liveOutput?: string;
  result?: { output: string; exitCode?: number; cancelled?: boolean; truncated?: boolean; fullOutputPath?: string };
}

/** How a run ended, for the completion sound and notifications. */
export interface AgentEndInfo {
  /** The run was stopped (Esc, Stop, another client's abort), not finished: nothing to announce. */
  aborted: boolean;
  /**
   * Subagents of this session are still at work and will report back with a run of their own:
   * the task is not done yet, so nothing to announce either (#1434).
   */
  subagentsActive?: boolean;
}

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  sessionRunning?: boolean;
  newSessionCwd: string | null;
  newSessionDraftKey: string | null;
  /** Session backend for NEW sessions (providerType from /api/session-backends). null/undefined = local pi. */
  newSessionBackend?: string | null;
  /**
   * Detach preference for NEW sessions on a non-local backend: true = host the
   * agent process in a wrapper that outlives pi-web (default server-side when a
   * detachable provider is used), false = plain child process. Ignored by local
   * sessions (they run in-process) and by backends that did not opt in.
   */
  newSessionDetach?: boolean;
  /** First send time + repeat rule selected by the delayed-send control; null = send now. */
  newSessionDelayedSend?: DelayedSendValue | null;
  /** Called once a delayed-send one-shot schedule task was created (clears the composer alarm). */
  onNewSessionDelayedConsumed?: () => void;
  /** A delayed-send schedule task was created: the composer hint shows when it sends and where to manage it. */
  onNewSessionDelayedScheduled?: (info: { at: number; recurring: boolean }) => void;
  /** Preparer pipeline run before new-session creation (extensions register via the newSessionPreparers surface; ChatWindow collects and passes them through).
   *  ensureNewSession awaits them in order before the POST: {cwd} rewrites the target directory (that is how the branch/worktree picker
   *  reuses/creates a worktree), {abort} cancels creation (throw → the existing notice channel). */
  newSessionPreparers?: NewSessionPreparer[];
  /** A run ended; `aborted` when it was stopped rather than finished (pi's `agent_settled.aborted`). */
  onAgentEnd?: (end: AgentEndInfo) => void;
  /** An extension's `ctx.shutdown()` ended this session's runtime, as pi quits. Its file may remain. */
  onSessionEnded?: (sessionId: string) => void;
  /** A top-level tool call finished; the files it touched may have changed. */
  onToolEnd?: (toolName: string) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  /** A fork to open. `session` is its row when it may belong to another project (a fork into another folder). */
  onSessionForked?: (newSessionId: string, session?: SessionInfo) => void;
  /** "Edit from here" on forkRebindHandoff backends (pi spawn): the fork moved the session
   *  record to a branched child id — the shell switches over and auto-sends the edited
   *  message there (in-place continuation would read the stale pre-edit file on disk). */
  onEditFromHereHandoff?: (handoff: { sessionId: string; message: string; images?: AttachedImage[] }) => void;
  /** External-session placeholder/alias ids resolved by the server into the real composite id (e.g. zcode:new-* → zcode:sess_*) —
   *  the client migrates its selection and URL accordingly so the sidebar does not show duplicate rows for one backend session. An in-flight chat is not reset. */
  onSessionIdCanonicalized?: (previousId: string, canonicalId: string) => void;
  /** `/side`: a side chat was forked from this session; open its tab. The
   *  prompt argument, if any, seeds the new chat's composer. */
  onSideSession?: (session: SessionInfo, prompt: string | null) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void, locked: boolean) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemToolsChange?: (tools: ToolEntry[] | null) => void;
  /** Registers an action that lazily starts the session and loads its prompt and tools. */
  onSystemInfoLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  /** Registers the debug panel's reader of this page's stream and lease: it reads refs only, never a request. */
  onDebugSnapshotReaderChange?: (reader: (() => DebugClientSession) | null) => void;
  onSessionStatsPanelOpen?: () => void;
  /** Opens Settings on a section; a bare `/mcp` the built-in MCP extension owns opens Settings › MCP. */
  onOpenSettings?: (section: SettingsSection) => void;
  setToolPreset?: (preset: ToolPreset) => void;
  /** A prompt was sent: the transcript anchors its message (useTranscriptScroll's `anchorPrompt`). */
  onPromptSent?: () => void;
  /** Streamed output arrived: the transcript follows it at the tail (`followLiveOutput`). */
  onStreamOutput?: () => void;
  /** Live heights of the prompt-anchor spacer and bottom composer spacer
   *  (owned by ChatWindow). Step-follow geometry needs them to know where the
   *  last message actually ends. */
  promptAnchorSpacerHeightRef?: React.MutableRefObject<number>;
  bottomComposerHeightRef?: React.MutableRefObject<number>;
  deferInitialScroll?: boolean;
  /** A fresh composer's model and reasoning picks to start with: the composer it replaces had them. */
  initialNewSessionChoices?: NewSessionChoices | null;
  /** A fresh composer reports its own model and reasoning picks, on mount and as they change. */
  onNewSessionChoicesChange?: (choices: NewSessionChoices) => void;
  /** The page's translator, for the notices the hook writes itself. */
  t: Translate;
}

export type ThinkingLevelOption = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type ConcreteThinkingLevel = Exclude<ThinkingLevelOption, "auto">;

/**
 * What a fresh composer was told to use instead of the automatic choice. The
 * bar above it moves the composer to another folder by remounting it; these
 * go along with the draft. (The tool preset needs no carrying: a pick is the
 * browser's preference, which every fresh composer starts from.)
 */
export interface NewSessionChoices {
  model: { provider: string; modelId: string } | null;
  thinkingLevel: ConcreteThinkingLevel | null;
}

function asConcreteThinkingLevel(value?: string | null): ConcreteThinkingLevel | null {
  if (!value || value === "auto") return null;
  return value as ConcreteThinkingLevel;
}

const PROGRAMMATIC_SCROLL_IGNORE_MS = 700;
// Time window after a scroll interaction during which auto-follow pauses.
// Short enough that a fast agent can't stream more than ~a screen of output
// while the view is frozen; the walked-away distance guard (not this timer)
// protects the "reading history" case indefinitely.
const USER_SCROLL_INTENT_MS = 2_000;
// Keys that signal the user is actively reading/scrolling the transcript.
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Space", "Spacebar"]);
// Distance from the bottom of the scroll container within which live-follow
// scrolling is active. Larger values make follow more lenient; smaller values
// require the user to stay closer to the bottom.
const SCROLL_BOTTOM_THRESHOLD = 150;
// Keys that scroll the list UP — a definitive "user is leaving the tail"
// signal (same filtering rules as SCROLL_KEYS).
const SCROLL_UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
// Viewports where the on-screen keyboard eats the chat: the app's own
// phone/tablet breakpoints plus any touch-primary device. On these screens the
// keyboard is up while the user composes, so every passive scroll (stream
// step-follow, tail re-pin after the composer grew, completion scroll) moves
// the transcript under their thumbs — it interrupts typing. Active composing
// freezes those paths. Focus alone is NOT enough: phones keep the keyboard open
// after a send and that run must still follow, so the guard is refreshed by
// each edit event and expires on its own. Desktop windows with a mouse are
// excluded: there the composer never moves, so live-follow stays useful.
const CHAT_EDIT_FREEZE_QUERY = "(max-width: 959px), (pointer: coarse)";
// How long one edit keystroke holds the freeze. Long enough to cover the gaps
// between words (IME candidate picking included), short enough that pausing to
// read the streaming answer hands the view back by itself.
const COMPOSING_ACTIVE_MS = 5_000;
// Edit signals. `input`/`beforeinput` are the only ones some soft keyboards
// fire (iOS is not reliable at emitting keydown while composing).
const COMPOSING_EVENTS = ["beforeinput", "input", "keydown", "compositionstart"] as const;

function isEditFreezeViewport(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia(CHAT_EDIT_FREEZE_QUERY).matches;
}

function isEditableNode(node: EventTarget | null): boolean {
  return node instanceof Element
    && Boolean(node.closest("input:not([type='button']):not([type='submit']):not([type='checkbox']), textarea, select, [contenteditable='true'], [role='textbox']"));
}

// Session id -> user entry being edited. ChatWindow remounts per session, so a
// pending edit lives here as long as that session's in-memory draft does.
const pendingHistoryEdits = new Map<string, string>();
// The target lives only in this page, so its draft text is never stored: after
// a reload the rewritten message would join the branch instead of forking it.
const historyEditDraftHolds = new Map<string, () => void>();

function setPendingHistoryEdit(sessionId: string, entryId: string | null): void {
  if (entryId) {
    pendingHistoryEdits.set(sessionId, entryId);
    if (!historyEditDraftHolds.has(sessionId)) historyEditDraftHolds.set(sessionId, holdStoredDraft(sessionId));
    return;
  }
  pendingHistoryEdits.delete(sessionId);
  historyEditDraftHolds.get(sessionId)?.();
  historyEditDraftHolds.delete(sessionId);
}

const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const EVENT_STREAM_IDLE_GRACE_MS = 30_000;
const AGENT_STATE_RECONCILE_MS = 15_000; // Reconciliation fallback while running: foreground ticks only (background tabs reconcile on visibility/online return)
// While the SSE channel is active (business events + perceivable 30s heartbeats), defer real state reconciliation
// until this silence threshold — agent_end and friends arrive over the SSE primary channel and polling only
// backstops dropped events; after consecutive heartbeat loss / half-open dead links / connection errors it
// automatically returns to the AGENT_STATE_RECONCILE_MS baseline, with no switch required.
const SSE_ACTIVITY_IDLE_RECONCILE_MS = 120_000;
const BASH_STATE_RECONCILE_MS = 1_000;
const EVENT_STREAM_READY_TIMEOUT_MS = 60_000;
const EVENT_STREAM_RECONNECT_DELAY_MS = 1_000;
const SESSION_LEASE_RENEW_INTERVAL_MS = 30_000;
// One silent retry for a session read that died on a transport error (instance restarting).
// The error page itself waits longer than this (SESSION_LOAD_ERROR_GRACE_MS in ChatWindow).
const SESSION_LOAD_RETRY_DELAY_MS = 3_000;
// A ready stream silent for two and a half heartbeats is dead (AgentEventConnection reconnects).
const EVENT_STREAM_STALE_MS = AGENT_EVENT_HEARTBEAT_MS * 2.5;
type SessionLeaseOutcome = SessionLeaseReply | "unanswered" | null;
// This page's id, the `?holder=` of its event streams: lib/page-debug.ts.
export { peekPageId };
function sessionLeaseUrl(sid: string): string {
  return apiUrl(`/api/agent/${encodeURIComponent(sid)}/lease`);
}
// Retry temporary model-list failures without requiring a page refresh.
const MODELS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const MAX_NOTICES = 5;
const NOTICE_VISIBLE_MS = 5000;
const NOTICE_EXIT_ANIMATION_MS = 180;
// A session's startup issues come with every stream it opens (lib/rpc-manager.ts): this page
// shows each once, through reconnects and returns to the session.
const isFirstNoticeShowing = createShownNotices();
function createNoticeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markOldestNoticeExiting(notices: NoticeItem[]): NoticeItem[] {
  const index = notices.findIndex((notice) => !notice.exiting && !notice.sticky);
  if (index === -1) return notices;
  return notices.map((notice, i) => (
    i === index ? { ...notice, exiting: true } : notice
  ));
}

function fillPendingNotices(visible: NoticeItem[], pending: NoticeItem[]): NoticeState {
  let nextVisible = visible;
  let nextPending = pending;
  while (nextPending.length > 0 && nextVisible.length < MAX_NOTICES) {
    const [next, ...rest] = nextPending;
    nextVisible = [...nextVisible, next];
    nextPending = rest;
  }
  if (nextPending.length > 0 && !nextVisible.some((notice) => notice.exiting)) {
    nextVisible = markOldestNoticeExiting(nextVisible);
  }
  return { visible: nextVisible, pending: nextPending };
}

function noticeReducer(state: NoticeState, action: NoticeAction): NoticeState {
  switch (action.type) {
    case "add": {
      // A new floating window replaces the previous one, visible or still queued: they
      // share the geometry aiti-float remembers (data-ext-float-key), so two would sit
      // on top of each other.
      const visible = action.notice.sticky
        ? state.visible.map((notice) => (notice.sticky && !notice.exiting ? { ...notice, exiting: true } : notice))
        : state.visible;
      const pending = action.notice.sticky
        ? state.pending.filter((notice) => !notice.sticky)
        : state.pending;
      if (visible.some((notice) => notice.exiting) || visible.length >= MAX_NOTICES) {
        return {
          visible: visible.some((notice) => notice.exiting)
            ? visible
            : markOldestNoticeExiting(visible),
          pending: [...pending, action.notice],
        };
      }
      return { visible: [...visible, action.notice], pending };
    }
    case "mark_oldest_exiting":
      return { ...state, visible: markOldestNoticeExiting(state.visible) };
    case "dismiss":
      // Manual close (tap / swipe / ✕): exit only the touched notice, keep the rest counting down
      return {
        ...state,
        visible: state.visible.map((notice) => (
          notice.id === action.id && !notice.exiting ? { ...notice, exiting: true } : notice
        )),
      };
    case "remove": {
      const visible = state.visible.filter((notice) => notice.id !== action.id);
      return fillPendingNotices(visible, state.pending);
    }
    default:
      return state;
  }
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  setText: (text: string) => void;
  pasteText: (text: string) => void;
  insertIfEmpty: (content: string) => void;
  replaceMessage: (message: UserMessage) => void;
  prependText: (text: string, images?: Array<{ data: string; mimeType: string }>) => void;
  appendText: (text: string) => void;
  addImages: (files: File[]) => void;
  expandQueue?: () => void;
}

export interface AttachedFile {
  data: string;   // base64, no prefix
  mimeType: string;
  filename: string;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

type SelectedModel = { provider: string; modelId: string };

/**
 * A normal send whose prompt request failed without the server's refusal (#1432):
 * what to give back should the server turn out never to have got it.
 */
type UnconfirmedSend = {
  runId: number;
  sid: string;
  message: string;
  images?: AttachedImage[];
  draftKey: string | undefined;
  /** A fresh composer's: the cwd's parked draft, which the next fresh composer there takes back. */
  parkedDraftKey: string | null;
  /** The view's last saved entry when the prompt was sent: the prompt can only show up after it. */
  lastEntryIdAtSend: string | null;
  /** User messages with the same text the view already had after that entry (sent before, not saved yet when read). */
  sameTextAfterSend: number;
  /** The optimistic bubble, dropped with its text's return once a read shows the prompt is not there. */
  bubble: AgentMessage;
  /** userMessageKey() of the optimistic bubble: the user message the prompt becomes. */
  key: string;
  /** A slash command: an extension command or template need not become that user message. */
  command: boolean;
};
/** `clear_queue` and `abort`: queued texts, plus the images of prompts parked behind a compaction. */
type RecalledPrompts = { steering?: string[]; followUp?: string[]; images?: Array<{ data: string; mimeType: string }> };
type ModelEntry = { id: string; name: string; provider: string; providerName?: string; avail?: "ok" | "rl" | "err" | "unprobed"; providerRL?: boolean; /** Right-aligned dim picker text from ext-agent catalogs (e.g. qoder billing "0.5x"); absent → provider id. */ hint?: string; /** Server-disabled ext model (quota/plan state); shown greyed and not selectable. */ disabled?: boolean; /** Locale-keyed pill tag from ext catalog metadata ("New"/"Free"/promo); host localizes. */ badge?: { en: string; zh: string } };
type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  defaultThinkingLevel?: string | null;
  savedDefaultThinkingLevel?: string | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  modelError?: string;
  modelScopeWarnings?: string[];
  isScoped?: boolean;
  /** The asked folder is gone and the list came from the repo its worktree branched from (#1891, upstream 0.21.0). */
  missingCwd?: string;
};

type SlashCommandsResponse = {
  commands?: SlashCommandInfo[];
};

/** A session's state read with its history (`loadSession(…, includeState)`). */
type LoadedAgentState = { running: boolean; state?: AgentStateResponse };

/**
 * What a session read came to: its history `loaded` (with the state read, when asked for and
 * answered), the session `missing` (404), `stale` (the hook moved to another session while it
 * ran), or an `error`. A caller that acts on a read having happened checks `loaded`.
 */
type SessionLoad =
  | { status: "loaded"; agentState: LoadedAgentState | null }
  | { status: "missing" | "stale" | "error" };

/** Coalesce concurrent load windows of POST /api/models (same cwd shares one request; successful results are micro-cached for 2.5s).
 *  Same idea as dedupeFetch, except the body is a POST cwd and the cache key is per-cwd. */
const modelsShared = new Map<string, { at: number; promise: Promise<ModelsResponse> }>();
const MODELS_SHARED_TTL_MS = 2_500;
function fetchModelsShared(cwd: string): Promise<ModelsResponse> {
  const key = cwd || "";
  const hit = modelsShared.get(key);
  if (hit && Date.now() - hit.at < MODELS_SHARED_TTL_MS) return hit.promise;
  const promise = fetch(apiUrl("/api/models"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(key ? { cwd: key } : {}),
  }).then(async (res) => {
    if (!res.ok) {
      let detail = "";
      let cwdGone: string | null = null;
      try {
        const body: unknown = await res.json();
        if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
          detail = body.error;
        }
        cwdGone = missingCwdFromBody(body);
      } catch {
        // Non-JSON error responses fall back to the HTTP status.
      }
      throw Object.assign(new Error(detail || `Failed to load models (HTTP ${res.status})`), { missingCwd: cwdGone });
    }
    return await res.json() as ModelsResponse;
  }).catch((e) => {
    if (modelsShared.get(key)?.promise === promise) modelsShared.delete(key);
    throw e;
  });
  modelsShared.set(key, { at: Date.now(), promise });
  return promise;
}

/**
 * Prefetch the model list (AppShell calls this before the real cwd is ready,
 * warming up "recently used cwds"): hits/shares modelsShared (loadModels for
 * the same cwd reuses the in-flight request) and on success writes the client
 * cache — ChatWindow's mount-time cache replay no longer waits for another
 * network round trip. Best-effort: silent on failure (loadModels owns retry
 * and error surfacing for the real load).
 */
export function prefetchModels(cwd: string): void {
  if (!cwd) return;
  void fetchModelsShared(cwd)
    .then((d) => writeCachedModels(cwd, d))
    .catch(() => {});
}

export function useAgentSession(opts: UseAgentSessionOptions) {
  const {
    session, newSessionCwd, newSessionDraftKey, onAgentEnd, onSessionEnded, onToolEnd, onAttentionNeeded, onSessionCreated, onSessionForked, onEditFromHereHandoff, onSideSession,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onSessionStatsPanelOpen,
    newSessionBackend,
    onOpenSettings, onDebugSnapshotReaderChange, onPromptSent, onStreamOutput,
  } = opts;

  const { t } = useI18n();
  const chatInputRef = opts.chatInputRef;

  const isNew = session === null && newSessionCwd !== null;
  const initialChoices = isNew ? opts.initialNewSessionChoices ?? null : null;

  // New-session backend (providerType): mirrored in a ref so the ensureNewSession callback stays stable.
  const newSessionBackendRef = useRef<string | null | undefined>(opts.newSessionBackend);
  newSessionBackendRef.current = opts.newSessionBackend;
  // Mirrored like the backend itself: ensureNewSession's identity must stay stable.
  const newSessionDetachRef = useRef<boolean | undefined>(opts.newSessionDetach);
  newSessionDetachRef.current = opts.newSessionDetach;
  const newSessionDelayedSendRef = useRef<DelayedSendValue | null | undefined>(opts.newSessionDelayedSend);
  newSessionDelayedSendRef.current = opts.newSessionDelayedSend;
  const onNewSessionDelayedConsumedRef = useRef(opts.onNewSessionDelayedConsumed);
  onNewSessionDelayedConsumedRef.current = opts.onNewSessionDelayedConsumed;
  const onNewSessionDelayedScheduledRef = useRef(opts.onNewSessionDelayedScheduled);
  onNewSessionDelayedScheduledRef.current = opts.onNewSessionDelayedScheduled;

  // New-session preparer pipeline (branch/worktree intents etc.), mirrored in a ref (slot item identities change on
  // every store bump; the ref is what keeps the callback stable); the resolved cwd records the pipeline-rewritten
  // target directory for promoteNewSession to report via onSessionCreated (AppShell switches the active workspace
  // to the worktree path based on session.cwd).
  const newSessionPreparersRef = useRef<NewSessionPreparer[] | undefined>(opts.newSessionPreparers);
  newSessionPreparersRef.current = opts.newSessionPreparers;
  const newSessionResolvedCwdRef = useRef<string | null>(null);

  // Canonical-id callback: mirrored in a ref so loadSession dependencies stay stable.
  const onSessionIdCanonicalizedRef = useRef(opts.onSessionIdCanonicalized);
  onSessionIdCanonicalizedRef.current = opts.onSessionIdCanonicalized;

  const [data, setData] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [activeToolResults, setActiveToolResults] = useState<Map<string, ToolResultMessage>>(new Map());
  // Running tool calls' clocks, on `performance.now()` (lib/tool-clock.ts).
  const [toolClocks, setToolClocks] = useState<ToolClocks>(NO_TOOL_CLOCKS);
  const [entryIds, setEntryIds] = useState<string[]>([]);
  // Entry ids that took over a run's message keys when the file was read again (lib/message-keys.ts).
  const [messageKeyAliases, setMessageKeyAliases] = useState<ReadonlyMap<string, string>>(() => new Map());
  // Entry ids of user messages sent during the run, for their "New session" only (withLiveUserEntryId()).
  const [liveUserEntryIds, setLiveUserEntryIds] = useState<ReadonlyMap<AgentMessage, string>>(() => new Map());
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [hasEarlierMessages, setHasEarlierMessages] = useState(false);
  const [earlierTurnCount, setEarlierTurnCount] = useState(0);
  const [streamState, dispatch] = useReducer(streamReducer, INITIAL_STREAMING_STATE);
  // Streaming delta micro-batching: dispatching on every SSE token/chunk makes React re-render N times within one
  // frame (cross-event batching does not coalesce), and a full-tree render + commit per frame is one source of the
  // layout storm during streaming. Enqueue deltas, then flush once per frame (delta-batch); in background tabs,
  // where rAF pauses, the queue waits in order.
  const pendingDeltasRef = useRef<ClientAssistantMessageEvent[]>([]);
  const pendingDeltasFrameRef = useRef<number | null>(null);
  const lastFlushTsRef = useRef(0);
  const DELTA_BATCH_MAX = 50; // Per-batch cap: flushing a long background-stream backlog all at once would be one long task in a single frame
  const DELTA_FLUSH_INTERVAL_MS = 50; // Min flush interval: rAF fires every frame but skips flushing when <50ms since the last —
  // 20fps is smooth enough for a text stream and cuts React renders 60fps → 20fps (-2/3), sharply lowering main-thread pressure while streaming.
  const flushPendingDeltas = useCallback(() => {
    if (pendingDeltasFrameRef.current !== null) {
      cancelAnimationFrame(pendingDeltasFrameRef.current);
      pendingDeltasFrameRef.current = null;
    }
    const all = pendingDeltasRef.current;
    if (all.length === 0) return;
    pendingDeltasRef.current = [];
    // A content event arrived (not pure toolcall metadata) → clear the waiting-for-model phase (once per frame instead of once per event)
    if (all.some((d) => d.type !== "toolcall_start" && d.type !== "toolcall_delta")) {
      setAgentPhase(null);
    }
    // Split into batches: ≤50 per batch (keeps reducer loop cost bounded); multiple batches still land in the same frame (React auto-batching)
    for (let i = 0; i < all.length; i += DELTA_BATCH_MAX) {
      const batch = all.slice(i, i + DELTA_BATCH_MAX);
      if (batch.length === 1) dispatch({ type: "delta", event: batch[0] });
      else dispatch({ type: "delta-batch", events: batch });
    }
  }, []);
  // Check the min interval every frame: flush only once 50ms has elapsed (or the backlog overflows), otherwise defer
  // to the next frame and check again (order preserved). Note a "deferred frame" must re-check the interval rather
  // than flush unconditionally — otherwise the throttle degrades to "defer by one frame", effectively ~30fps (33ms)
  // at 60fps instead of the 20fps (50ms) target, leaving main-thread pressure high.
  // The deferral chain cannot starve: elapsed time eventually satisfies the interval, and the backlog threshold
  // (DELTA_BATCH_MAX*2) backstops it.
  const scheduleDeltaFlush = useCallback(() => {
    if (pendingDeltasFrameRef.current !== null) return;
    pendingDeltasFrameRef.current = requestAnimationFrame(() => {
      pendingDeltasFrameRef.current = null;
      const now = performance.now();
      if (now - lastFlushTsRef.current >= DELTA_FLUSH_INTERVAL_MS || pendingDeltasRef.current.length >= DELTA_BATCH_MAX * 2) {
        lastFlushTsRef.current = now;
        flushPendingDeltas();
      } else {
        scheduleDeltaFlush();
      }
    });
  }, [flushPendingDeltas]);
  const enqueueDelta = useCallback((delta: ClientAssistantMessageEvent) => {
    pendingDeltasRef.current.push(delta);
    scheduleDeltaFlush();
  }, [scheduleDeltaFlush]);
  // Order preservation: snapshot/start/end reset or replace streamingMessage, so flush the queue synchronously
  // first, then enter the reducer (keeps the delta → boundary-event order within one scheduling cycle).
  const dispatchStream = useCallback((action: StreamAction) => {
    if (action.type === "start" || action.type === "snapshot" || action.type === "end") flushPendingDeltas();
    dispatch(action);
  }, [flushPendingDeltas]);
  useEffect(() => () => {
    // Discard unflushed deltas on unmount (the rAF is canceled to avoid dispatching after unmount)
    if (pendingDeltasFrameRef.current !== null) {
      cancelAnimationFrame(pendingDeltasFrameRef.current);
      pendingDeltasFrameRef.current = null;
    }
    pendingDeltasRef.current = [];
  }, []);
  const [agentRunning, setAgentRunning] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  /** "Stopping" wait state: set when stop is clicked, cleared once the current turn truly settles (agent_end / full
   *  settle / bash stop). Clearing is not tied to agentRunning — after an abort, queued follow-ups re-set
   *  agentRunning to true immediately, and clearing only on "fully idle" would deadlock the stopping state
   *  (observed 2026-09: stuck on "stopping" and never recovering). */
  const [aborting, setAborting] = useState(false);
  const [pendingBash, setPendingBash] = useState<PendingBash | null>(null);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [modelError, setModelError] = useState<string | null>(null);
  // The session's or composer's folder, once a route said it no longer exists (#1422).
  // Kept apart by source: a model list read from a removed worktree's main repo
  // succeeds, and must not clear what a refused prompt reported.
  const [modelsMissingCwd, setModelsMissingCwd] = useState<string | null>(null);
  const [promptMissingCwd, setPromptMissingCwd] = useState<string | null>(null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<string[]>([]);
  /** Manual model-catalog refresh in progress (new-session page "refresh model list"; drives the button's disabled/spinner state). */
  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  /** Whether the current new-session page backend supports refresh (provider.refreshModels contract → the route's refreshable flag). */
  const [modelsRefreshable, setModelsRefreshable] = useState(false);
  /** Refresh cooldown timestamp (coalesces rapid clicks within 5s). */
  const modelsRefreshAtRef = useRef(0);
  const [isModelScopeActive, setIsModelScopeActive] = useState(false);
  // Every available model, fetched only when the selector switches to "all" or the
  // shown model is outside the scope; null until then and after each loadModels.
  const [allModelList, setAllModelList] = useState<ModelEntry[] | null>(null);
  const allModelsLoadRef = useRef<object | null>(null);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  /** A model switch was made while the agent was running — applies next turn.
   *  Stores the target model; switching back to the current run's model cancels. */
  const [modelSwitchPending, setModelSwitchPending] = useState<{ provider: string; modelId: string } | null>(null);
  /** Model the current agent run started with (agent_start / running transition). */
  const agentRunModelRef = useRef<{ provider: string; modelId: string } | null>(null);
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(() => initialChoices?.model ?? null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [toolPreset, setToolPreset] = useState<ToolPreset>(CONFIGURED_TOOL_PRESET);
  const [newSessionThinkingLevel, setNewSessionThinkingLevel] = useState<ConcreteThinkingLevel | null>(() => initialChoices?.thinkingLevel ?? null);
  const [newSessionDefaultThinkingLevel, setNewSessionDefaultThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  // The same, for a switch back to automatic to send once a pending start has answered.
  const newSessionDefaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const setDefaultThinkingLevel = useCallback((level: ConcreteThinkingLevel | null) => {
    newSessionDefaultThinkingLevelRef.current = level;
    setNewSessionDefaultThinkingLevel(level);
  }, []);
  const [savedDefaultThinkingLevel, setSavedDefaultThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [currentThinkingOverride, setCurrentThinkingOverride] = useState<ConcreteThinkingLevel | null>(null);
  const [liveThinkingLevel, setLiveThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  // Active time read from the live state, with the session it belongs to: the
  // panel's snapshot is older than the transcript on screen, and this is what
  // keeps the value current while a run appends entries (#1334).
  const [liveTotalActiveMs, setLiveTotalActiveMs] = useState<{ sessionId: string; value: number } | null>(null);
  const contextUsageRequestIdRef = useRef(0);
  // Highest request id whose reply was applied. A reply applies only when it
  // is newer, so a failed newer read never discards an older good one.
  const contextUsageAppliedIdRef = useRef(0);
  // Backend-usage read for the get_usage capability: fetched once per
  // (session, provider) pair when a live wrapper reports the capability
  // (event-driven; no polling) — re-arming on a model switch means the next
  // state arrival re-queries the NEW provider's account quota
  // (plan: pi-web-pi-session-provider-quota §4-A5). refreshBackendUsage()
  // clears the marker for an immediate manual re-fetch (session-info panel's
  // refresh button, via the pi-web.session client service).
  const backendUsageAskedRef = useRef<string | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [liveModel, setLiveModel] = useState<{ provider: string; modelId: string } | null>(null);
  // Ref twin of liveModel for callbacks registered with empty deps (refreshBackendUsage):
  // the latest provider travels with the get_usage command (plan:
  // pi-web-pi-session-provider-quota §4-A5) so a server fallback without its own model
  // state (detached handle attach) can still resolve the provider.
  const liveModelRef = useRef<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [autoCompactionEnabled, setAutoCompactionEnabled] = useState(true);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  /** Compaction parked server-side while the agent was running (lib/compact-queue);
   *  the server flushes it at idle and get_state carries the flag, so the pending
   *  state survives page reloads and session switches — the old client-only queue lost both. */
  const [compactQueued, setCompactQueued] = useState(false);
  /** True while the compact POST is in flight: state mirrors must not clear the just-set
   *  pending flag with a snapshot that predates the park. */
  const compactPostingRef = useRef(false);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  /** "Settling" wait state: agent_end fired (the run's final message is fully on screen) but the SDK's
   *  post-run teardown (compaction estimate on big sessions / extension settle hooks) has not delivered
   *  agent_settled yet; the sidebar/server running flag legitimately stays set meanwhile. The chat flow
   *  shows a non-spinning "turn complete, wrapping up" chip instead of the running pulse so the screen
   *  never says "still running" once the answer is out (observed: task done but spinner kept spinning).
   *  Cleared by settleUiStage (final), or agent_start when a queued follow-up resumes the run. */
  const [settling, setSettling] = useState(false);
  const [promptAnchorActive, setPromptAnchorActive] = useState(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  // Queued extension dialogs/custom panels by request id (upstream): the head
  // of each queue renders; the derived singles keep the fork's return contract.
  // Backend-session interaction primitives (permission / interaction /
  // provider-headers) stay last-write-wins — a backend surfaces one at a time.
  const [extensionDialogs, setExtensionDialogs] = useState<ExtensionUiDialogRequest[]>([]);
  const [extensionCustomUis, setExtensionCustomUis] = useState<ExtensionUiCustomRequest[]>([]);
  /** Backend session interaction-primitive request (interaction_request event;
   * one at a time, later arrivals overwrite earlier ones).
   * plan_approval = plan-approval card (zcode ExitPlanMode); ask_user =
   * question-options card (zcode AskUserQuestion); open_url = OAuth login card
   * (omp login, one-way, no answer needed).
   */
  const [interactionRequest, setInteractionRequest] = useState<{
    requestId: string;
    kind: "plan_approval" | "ask_user" | "tool_auth" | "open_url" | "generic";
    toolName?: string;
    prompt?: string;
    plan?: string;
    url?: string;
    launchUrl?: string;
    questions?: Array<{
      header?: string;
      question: string;
      multiSelect?: boolean;
      options: Array<{ label: string; description?: string }>;
    }>;
    input?: unknown;
  } | null>(null);
  const interactionRespondingRef = useRef(false);
  /**
   * start-plan captcha-solving request (zcode plan channel;
   * provider_runtime_headers_request event, one at a time).
   * captchaConfig = the official AliyunCaptcha SDK init triple (fetched by the
   * backend from the server's client/configs).
   */
  const [providerHeadersRequest, setProviderHeadersRequest] = useState<{
    requestId: string;
    providerId: string;
    modelRef?: string;
    reason: "model-request" | "captcha-retry";
    captchaConfig: { sceneId: string; prefix: string; region: string };
  } | null>(null);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  const [extensionFooter, setExtensionFooter] = useState<string[] | null>(null);
  const [extensionHeader, setExtensionHeader] = useState<string[] | null>(null);
  // Claimed custom requests whose web card gave up (ADR 0008): the extension's panel shows them.
  const [webCardFallbacks, setWebCardFallbacks] = useState<ReadonlySet<string>>(() => new Set());
  // Bumped when the event stream (re)connects: the session's runtime, and so its cards, may be new.
  const [webCardsRevision, setWebCardsRevision] = useState(0);
  // The id commands go to, as state: a fresh composer's session has one before the page's
  // `session` does (its first prompt may still be out, held by a command's custom UI) (#1678).
  const [commandSessionId, setCommandSessionId] = useState<string | null>(session?.id ?? null);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });
  /** Queue revision cursor (ext-agent rev; root fix 2026-09-18 for "queued entries don't show until a manual refresh"):
   *  queue_update events and async get_state/queueManage snapshots carry rev on the same axis, and a late stale
   *  snapshot overwriting live state had no self-healing (reconciliation is skipped while SSE is active) — before
   *  applying, rev may only move forward, never backward. */
  const queueRevRef = useRef(0);
  /** Single entry point for applying state snapshots (every get_state-shaped queuedMessages application goes through it):
   *  a snapshot carrying rev ≤ the applied version is a stale snapshot racing live events → drop it;
   *  no rev (local pi session / older backend) → apply unconditionally, as before. */
  const applyQueuedSnapshot = useCallback((q: AgentStateResponse["queuedMessages"]) => {
    const rev = q?.rev;
    if (typeof rev === "number") {
      if (rev <= queueRevRef.current) return;
      queueRevRef.current = rev;
    }
    setQueuedMessages(normalizeQueuedMessages(q));
  }, []);
  /** Task list (agent working plan; task_update events + get_state seed, reset with liveState on session switch). */
  const [sessionTasks, setSessionTasks] = useState<SessionTask[]>([]);
  /** Backend session capabilities (passed through from the state endpoint; local sessions have none) */
  const [sessionCapabilities, setSessionCapabilities] = useState<Record<string, boolean> | null>(null);
  /**
   * Permission mode in effect, as reported by the backend (get_state projection) or pushed by
   * permission_mode_changed. Never optimistic: a switch only moves this once the backend
   * confirms it, so the dropdown label always shows what the agent is actually running.
   */
  const [permissionMode, setPermissionMode] = useState<string | undefined>(undefined);
  /** Modes the backend declares; empty = the composer falls back to its static list. */
  const [permissionModes, setPermissionModes] = useState<Array<{ id: string; name?: string; description?: string }>>([]);
  /** Backend session's latest-run usage (fetched from the API when the get_usage capability exists) */
  const [backendUsage, setBackendUsage] = useState<{ inputTokens?: number; outputTokens?: number; costUsd?: number; credits?: { remaining?: number; usedPercent?: number; unit?: string }; quotaExceeded?: boolean; buckets?: Array<{ name: string; remaining?: number; total?: number }> } | null>(null);
  const [backendSource, setBackendSource] = useState<string | undefined>(undefined);
  // A capability declaration belongs to the session it was read from: a switch must
  // clear it. Left stale, an external backend opened earlier (qoder/zcode) kept gating
  // the next local pi session as if it were that backend — composer Fork, compact,
  // steer and setModel all read this object.
  const capabilitySessionId = opts.session?.id ?? null;
  useEffect(() => {
    setSessionCapabilities(null);
    setBackendSource(undefined);
    // Same reasoning for the mode surface: a leftover "bypassPermissions" from the previous
    // backend would label the next session as accept-all while it actually asks every time.
    setPermissionMode(undefined);
    setPermissionModes([]);
  }, [capabilitySessionId]);
  const [pendingRecovery, setPendingRecovery] = useState<PendingRecoveryItem[]>([]);
  const [queueTrash, setQueueTrash] = useState<QueueTrashItem[]>([]);
  /** True when the current pending-recovery list came from an import (not a
   *  crash recovery) — drives the dialog's copy. Resets when the list empties. */
  const [recoveryIsImport, setRecoveryIsImport] = useState(false);
  // The recovery list belongs to the session it was read from. A handle-backed session's
  // live state omits pendingRecovery (its list comes from the sidecar read), so a switch
  // must clear the previous session's items instead of waiting for a field that never comes.
  useEffect(() => {
    setPendingRecovery([]);
  }, [capabilitySessionId]);

  const eventConnectionRef = useRef<AgentEventConnection | null>(null);
  /** Latest load error (mirror of the `error` state), read from callbacks that must not
   *  depend on render scope: the SSE onActivity hook and the recovery event listeners. */
  const sessionLoadErrorRef = useRef<string | null>(null);
  /** Guards concurrent auto/manual retries of a failed session read (visibility + online
   *  + SSE activity can all fire within the same restart-recovery moment). */
  const loadRetryInFlightRef = useRef(false);
  /** Render-scope bridge to autoRetrySessionLoad for the AgentEventConnection callbacks
   *  (built before the callback exists; same pattern as handleAgentEventRef). */
  const sessionLoadAutoRetryRef = useRef<(() => void) | null>(null);
  /** One silent delayed retry per outage: a retry that fails again with a different message
   *  (502 → 504) must not arm another timer — that would poll. Disarmed once the read succeeds. */
  const sessionLoadDelayedRetryArmedRef = useRef(false);
  /** Mirror of the connection-pool starvation state (anti-deadlock): the yield gate inside shouldMaintain; see the piwe-conn-starve listener */
  const connStarvedRef = useRef(false);
  const eventStreamGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventStreamGraceGenerationRef = useRef(0);
  const eventStreamGraceActiveRef = useRef(false);
  // True while a hidden page has let go of the selected session's idle stream
  // (HTTP/1.1 allows a browser six connections per origin, shared by its tabs).
  const eventStreamReleasedRef = useRef(false);
  // Moves on each time a released stream is opened again, so the release
  // effect arms its grace anew for a page still hidden.
  const [eventStreamReattachCount, setEventStreamReattachCount] = useState(0);
  // The lease request in flight: the renewal tick and the release check share it.
  const leaseRequestRef = useRef<{ sid: string; promise: Promise<SessionLeaseOutcome> } | null>(null);
  // E8: backend liveness from the 30s lease reply. null = unknown (no reply yet).
  // Drives the cold-session start veil; no extra request is introduced here.
  const [sessionAlive, setSessionAlive] = useState<boolean | null>(null);
  // Mirrored for the control handlers: a click must know whether the session is
  // dormant without waiting for a re-render.
  const sessionAliveRef = useRef<boolean | null>(null);
  sessionAliveRef.current = sessionAlive;
  const reattachEventStreamRef = useRef<(sid: string, reason: "visible" | "activity") => void>(() => {});
  // Lease-reply corrections (fork): repairs a half-dead stream's phase from the reply's
  // runningTools, and settles a run the server says is over but whose agent_settled
  // frame was lost to an SSE drop (replays carry no settled frame — observed live on
  // an ACP session: tool ran, stream blinked, and "Waiting for model" pinned forever).
  // Assigned after settleUiStage below; the lease-renewal effect reads it through the
  // ref (same pattern as reattachEventStreamRef).
  const leaseCorrectionsRef = useRef<(reply: SessionLeaseOutcome) => void>(() => {});
  // Consecutive idle-lease tracking for the correction above: one idle reply can be
  // the send window (the prompt POST still in flight), two in a row (≥ one renewal
  // interval apart) cannot — the run would have been accepted and lit running by then.
  const leaseIdleSinceRef = useRef<number | null>(null);
  // What the debug panel reads (readDebugSnapshot below): written beside the
  // timers and requests they describe, read by nothing that decides anything.
  const leaseDebugRef = useRef<Pick<DebugClientLease, "renewStartedAt" | "inFlightSince" | "requests" | "unanswered" | "errors" | "last">>({
    renewStartedAt: null, inFlightSince: null, requests: 0, unanswered: 0, errors: 0, last: null,
  });
  const releaseDebugRef = useRef<{ count: number; lastAt: number | null }>({ count: 0, lastAt: null });
  const reattachDebugRef = useRef<DebugClientSession["reattached"]>({ count: 0, lastAt: null, lastReason: null });
  const hiddenReleaseDueAtRef = useRef<number | null>(null);
  const eventStreamGraceDueAtRef = useRef<number | null>(null);
  const isCompactingRef = useRef(false);
  const extensionUiCountRef = useRef(0);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  // [merge 2026-12] Upstream's useExtensionUi hook call is not adopted (inline implementation
  // kept, see header note); its web-card surface (ADR 0008) is ported inline below:
  // handleExtensionUiRequest / removeExtensionDialog / extensionUiConnected /
  // dropExtensionUiRequests / applyExtensionDisplays / answerWebCard / messageWebCard /
  // fallBackWebCard and the panel/waiting/longLived memos.
  const endedSessionRef = useRef<string | null>(null);

  // Manual backend-usage re-fetch (§4-A7): clears the asked marker so the
  // next get_usage goes out immediately; failure keeps the last snapshot
  // (same keep-last semantics as the state-arrival fetch). Consumed by the
  // pi-web.session client service (session-info panel's refresh button).
  const refreshBackendUsage = useCallback(() => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    backendUsageAskedRef.current = null;
    void sendAgentCommand(sid, { type: "get_usage", provider: liveModelRef.current?.provider })
      .then((r) => {
        const d = r as { usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number } };
        if (d?.usage && sessionIdRef.current === sid) setBackendUsage(d.usage);
      })
      .catch(() => {});
  }, []);
  const sessionPropIdRef = useRef<string | null>(session?.id ?? null);
  // False while the session carries no tool selection of its own, so its loadout
  // follows settings.json defaultTools and the picker must say so rather than
  // labelling it with whichever preset the resolved tools happen to match.
  const sessionToolsPinnedRef = useRef(false);

  // ── Cold-session control deferral ─────────────────────────────────────────
  // Preference commands (model / reasoning / tools / permission) do not need a
  // live agent to be *chosen*: on a dormant session they are held here and
  // applied by the next real start (send / continue / explicit Start), so a
  // toolbar click never spawns an agent on its own. Last command of a type wins.
  const pendingControlsRef = useRef(new Map<string, Map<string, Record<string, unknown>>>());
  const flushingControlsRef = useRef(false);
  const deferControlCommand = useCallback((sid: string, command: Record<string, unknown>): boolean => {
    if (flushingControlsRef.current) return false;
    if (sessionAliveRef.current !== false || sid !== sessionIdRef.current) return false;
    const pending = pendingControlsRef.current.get(sid) ?? new Map<string, Record<string, unknown>>();
    pending.set(String(command.type ?? ""), command);
    pendingControlsRef.current.set(sid, pending);
    return true;
  }, []);
  /** Apply held controls in order; returns the id the caller must use afterwards
   *  (set_tools may rebuild the wrapper under a new id). */
  const flushPendingControls = useCallback(async (sid: string): Promise<string> => {
    const pending = pendingControlsRef.current.get(sid);
    if (!pending?.size) return sid;
    pendingControlsRef.current.delete(sid);
    flushingControlsRef.current = true;
    let effective = sid;
    try {
      for (const command of pending.values()) {
        try {
          const result = await sendAgentCommand<{ sessionId?: string; recreated?: boolean } | null>(effective, command);
          if (command.type === "set_tools") {
            sessionToolsPinnedRef.current = command.toolNames !== undefined;
            if (result && typeof result.sessionId === "string" && result.sessionId !== effective) {
              effective = result.sessionId;
              sessionIdRef.current = effective;
              setCommandSessionId(effective);
            }
          }
        } catch (e) {
          console.error("Failed to apply deferred control command:", e);
        }
      }
    } finally {
      flushingControlsRef.current = false;
    }
    return effective;
  }, []);
  // A session that became live by any route (explicit Start, another tab, a
  // prompt) gets the choices made while it was dormant.
  useEffect(() => {
    if (sessionAlive !== true) return;
    const sid = sessionIdRef.current ?? session?.id;
    if (!sid || !pendingControlsRef.current.get(sid)?.size) return;
    void flushPendingControls(sid);
  }, [sessionAlive, flushPendingControls, session?.id]);
  const agentRunningRef = useRef(false);
  // Current run start (epoch ms): reset on agent_start, cleared on agent_settled — the origin of the phase-label elapsed timer (same semantics as zcode desktop's "working (xm ys)")
  const runStartedAtRef = useRef<number | null>(null);
  const sdkAgentActiveRef = useRef(false);
  const rpcPromptPendingRef = useRef(false);
  const notifiedPromptRunIdRef = useRef(-1);
  const bashRunningRef = useRef(false);
  /** The session read under way when a `!` result was held for the run's end (`PendingBash`). */
  const deferredBashReadSeqRef = useRef(0);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  // Last SSE channel activity time (maintained by the event-connection layer's onActivity/onTrouble):
  // onActivity refreshes it (any data, incl. the 30s heartbeat); onTrouble zeroes it (connection error → next tick reconciles immediately).
  const lastSseActivityRef = useRef(0);
  /** Last time the agent produced something visible (message deltas, tool progress), for the
   *  stall hint. Connection heartbeats never count: they would keep a wedged run "active". */
  const lastAgentActivityRef = useRef(0);
  // Indirection for reconcileAgentState: the connection-layer closure is created once during render and cannot capture later useCallback versions.
  const reconcileNowRef = useRef<() => void>(() => {});
  // Throttle stamp for immediate reconciliation: the disconnect retry loop (~1s per failed attempt) fires onTrouble repeatedly; cap the storm.
  const lastReconcileAtRef = useRef(0);
  const initialScrollDoneRef = useRef(Boolean(opts.deferInitialScroll));
  const lastUserMsgRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToUserRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const previousScrollTopRef = useRef(0);
  const liveFollowFrameRef = useRef<number | null>(null);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const userScrollIntentUntilRef = useRef(0);
  const ignoreProgrammaticScrollUntilRef = useRef(0);
  // True once the user ACTUALLY scrolled up during this run (wheel/touch/keys)
  // — the only thing that should stop step-follow. Content growing below the
  // fold (tool results, images, code blocks) never moves scrollTop, so it can
  // never set this; a purely positional heuristic cannot tell the two apart.
  // Cleared when the user returns to the tail (near-bottom) or on a new run.
  const userScrolledAwayRef = useRef(false);
  // Reactive mirror of userScrolledAwayRef, consumed by the small-screen
  // "following/paused" placeholder (ChatInput followStreaming prop).
  // setUserScrolledAway is the only writer — the ref keeps serving the
  // synchronous read path (smartFollowStep reads it every frame), while a
  // same-value state set bails out in React and causes no extra render.
  const [followPaused, setFollowPaused] = useState(false);
  const setUserScrolledAway = useCallback((v: boolean) => {
    userScrolledAwayRef.current = v;
    setFollowPaused(v);
  }, []);
  // Last observed scrollTop — lets the scroll handler see direction (a real
  // decrease outside the programmatic window = user scrolling up).
  const lastScrollTopRef = useRef(0);
  // True while the user holds a pointer/finger down (touch, mouse press,
  // drag). Auto-following pauses for the whole hold — no scrolling until the
  // pointer is released.
  const userPointerDownRef = useRef(false);
  // True while a text field holds focus, and until when the last edit keystroke
  // keeps passive chat scrolling frozen — see CHAT_EDIT_FREEZE_QUERY.
  const editingRef = useRef(false);
  const composingUntilRef = useRef(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const handleNavigateRef = useRef<((entryId: string) => Promise<boolean>) | undefined>(undefined);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  // The command list as last loaded, and the get_commands request under way, if
  // any. A bare /mcp reads them to tell whose /mcp it is (handleBuiltinSlashCommand).
  // The generation moves on with every request and every clear, and only a request
  // still current writes its answer: one that set_tools outdated (or a newer request)
  // would otherwise put back the list of a session that is no longer there.
  const slashCommandsRef = useRef<SlashCommandInfo[]>([]);
  const slashCommandsLoadRef = useRef<Promise<SlashCommandInfo[] | null> | null>(null);
  const slashCommandsGenerationRef = useRef(0);
  const newSessionPromotedRef = useRef(false);
  const promptRunIdRef = useRef(0);
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  // The optimistic bubble itself, set with its key.
  const optimisticUserMessageRef = useRef<AgentMessage | null>(null);
  // True until the delivery that belongs to that bubble is shown: the key may be
  // cleared early (connected-frame idle correction, settlement paths), so the
  // bubble is identified by identity, never by its text alone.
  const optimisticBubblePendingRef = useRef(false);
  // The last user message_end shown, until the wrapper's user_message_entry names its entry.
  const deliveredUserMessageRef = useRef<DeliveredUserMessage | null>(null);
  // The run whose prompt the server is known to have got: one of its events
  // (agent_start, prompt_done, queue_update, its user message) arrived, maybe
  // before its request failed. Later ones clear the unconfirmed record itself.
  const landedPromptRunIdRef = useRef<number | null>(null);
  const unconfirmedSendRef = useRef<UnconfirmedSend | null>(null);
  // The context the newest session read found, and the order its request
  // started in: only a read started after the run settled can settle it.
  const sessionReadSeqRef = useRef(0);
  // Reads started up to this one predate a run's end (invalidateSessionReads()).
  const readsBeforeRunEndRef = useRef(0);
  const lastReadContextRef = useRef<{ sid: string; seq: number; messages: AgentMessage[]; entryIds: string[] } | null>(null);
  const markPromptLanded = useCallback(() => {
    landedPromptRunIdRef.current = promptRunIdRef.current;
    if (unconfirmedSendRef.current?.runId === promptRunIdRef.current) unconfirmedSendRef.current = null;
  }, []);
  const draftKeyAliasesRef = useRef(new Map<string, string>());
  const messagesRef = useRef(messages);
  const sessionHookMountedRef = useRef(true);
  // Fork keeps the inline model system (upstream 0.21.0 extracted useSessionModels; not
  // adopted — the fork's backend catalogs / i18n notices / refresh cooldown live here).
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(initialChoices?.model ?? null);
  const thinkingLevelOverrideRef = useRef<ConcreteThinkingLevel | null>(initialChoices?.thinkingLevel ?? null);
  const thinkingLevelPinsRef = useRef<Record<string, string>>({});
  const defaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const modelSwitchPendingRef = useRef(false);
  const missingCwd = promptMissingCwd ?? modelsMissingCwd;
  // In-flight session reads, keyed by session id (or force:<id> for fresh reads).
  const loadFlightsRef = useRef(new Map<string, Promise<SessionLoad>>());
  // Latest settled view state, readable from the unmount cleanup without
  // re-subscribing it. Assigned every render like sessionPropIdRef below.
  const dataRef = useRef<SessionData | null>(null);
  const entryIdsRef = useRef<string[]>([]);
  // The server revision of the history window on screen: a cache restore or an
  // applied read sets it. The view cache can hold a snapshot this chat never
  // showed (a sidebar read-ahead landing after the chat mounted), so a read is
  // compared against this, not against the cache.
  const shownRevisionRef = useRef<{ sid: string; revision: string } | null>(null);
  const activeLeafIdRef = useRef<string | null>(null);
  const historyCursorRef = useRef<string | null>(null);
  const hasEarlierMessagesRef = useRef(false);
  const earlierTurnCountRef = useRef(0);

  sessionPropIdRef.current = session?.id ?? null;
  dataRef.current = data;
  messagesRef.current = messages;
  entryIdsRef.current = entryIds;
  activeLeafIdRef.current = activeLeafId;
  historyCursorRef.current = historyCursor;
  hasEarlierMessagesRef.current = hasEarlierMessages;
  earlierTurnCountRef.current = earlierTurnCount;
  isCompactingRef.current = isCompacting;
  extensionUiCountRef.current = extensionDialogs.length + extensionCustomUis.length;

  // Whether the page wants the stream of `sid` open: the connection asks it
  // before each (re)connect, the debug reader to show it.
  const wantsEventStream = useCallback((sid: string) => (
    sessionHookMountedRef.current
    && endedSessionRef.current !== sid
    && sessionIdRef.current === sid
    && (
      agentRunningRef.current
      || eventStreamGraceActiveRef.current
      || (sessionPropIdRef.current === sid && !eventStreamReleasedRef.current)
    )
  ), []);

  if (!eventConnectionRef.current) {
    eventConnectionRef.current = new AgentEventConnection({
      createSource: (sid) => trackEventSource(
        "agent",
        new EventSource(apiUrl(`/api/agent/${encodeURIComponent(sid)}/events?holder=${encodeURIComponent(pageId())}`)),
        sid,
      ),
      onEvent: (event) => handleAgentEventRef.current?.(event as AgentEvent),
      shouldMaintain: (sid) => (
        sessionHookMountedRef.current
        && sessionIdRef.current === sid
        && !connStarvedRef.current
        && (
          agentRunningRef.current
          || eventStreamGraceActiveRef.current
          || (sessionPropIdRef.current === sid && !eventStreamReleasedRef.current)
        )
      ),
      readinessTimeoutMs: EVENT_STREAM_READY_TIMEOUT_MS,
      reconnectDelayMs: EVENT_STREAM_RECONNECT_DELAY_MS,
      // Callbacks below fire on SSE events only (never during render) — Date.now() is safe;
      // the compiler's purity pass flags closures built inside useMemo conservatively.
      onActivity: () => {
        // eslint-disable-next-line react-hooks/purity -- SSE event callback, never render
        lastSseActivityRef.current = Date.now();
        // Backend-alive signal (any event, heartbeats included): when a session read is
        // stuck on a transport failure, the SSE stream delivering data again IS the
        // recovery signal — retry the read now (event-driven, zero polling).
        sessionLoadAutoRetryRef.current?.();
      },
      onTrouble: () => {
        // Connection error: the dropped-events window is open and reconciliation should happen ASAP, but the
        // disconnect retry loop fires this callback repeatedly — throttle immediate reconciliation to at least one
        // baseline interval apart, with the 15s tick as the backstop; zeroing the activity stamp returns later
        // ticks to the short-interval baseline. reconcile returns on its own when the agent is not running.
        lastSseActivityRef.current = 0;
        // eslint-disable-next-line react-hooks/purity
        const now = Date.now();
        if (now - lastReconcileAtRef.current >= AGENT_STATE_RECONCILE_MS) {
          lastReconcileAtRef.current = now;
          reconcileNowRef.current?.();
        }
      },
      staleAfterMs: EVENT_STREAM_STALE_MS,
      onUnexpectedError: (error) => {
        console.error("Failed to maintain the agent event stream:", error);
      },
    });
  }

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;
  const existingSessionId = session?.id;

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  /** Adopt the origin of this run's elapsed timer: keep the known value (a replayed agent_start must not reset it
   *  to zero); if unknown, prefer the server's state.runStartedAt (recorded at this
   *  run's agent_start by the wrapper and the external-backend handles alike), then recover from loaded messages (the
   *  latest user message's timestamp), and only fall back to the current time as a last resort — unless `soft`, which
   *  leaves the origin unknown instead: the connected frame fires before the state read on a fresh page load, and a
   *  hard now-fallback there would squat the slot, so the authoritative runStartedAt arriving a beat later was
   *  discarded by the keep-known guard and the elapsed timer restarted from zero (observed on the phase work). */
  const adoptRunStartedAt = useCallback((serverStartedAt?: number, opts?: { soft?: boolean }) => {
    if (runStartedAtRef.current !== null) return;
    const adopted =
      (typeof serverStartedAt === "number" && serverStartedAt > 0 ? serverStartedAt : null)
      ?? deriveRunStartedAt(messagesRef.current);
    if (adopted !== null) {
      runStartedAtRef.current = adopted;
      return;
    }
    if (!opts?.soft) runStartedAtRef.current = Date.now();
  }, []);

  useLayoutEffect(() => {
    if (!existingSessionId && (!isNew || sessionIdRef.current)) return;
    setToolPresetState(getPreferredToolPreset());
  }, [existingSessionId, isNew, setToolPresetState]);

  const onNewSessionChoicesChange = opts.onNewSessionChoicesChange;
  useEffect(() => {
    if (isNew) onNewSessionChoicesChange?.({ model: newSessionModel, thinkingLevel: newSessionThinkingLevel });
  }, [isNew, newSessionModel, newSessionThinkingLevel, onNewSessionChoicesChange]);

  // Passive chat scrolling must stop while the user composes on a small screen
  // (keyboard up): see CHAT_EDIT_FREEZE_QUERY. Explicit, user-triggered jumps
  // (send / tap navigation / first paint) pass `force`.
  const isChatScrollFrozen = useCallback(
    () => isEditFreezeViewport() && editingRef.current && Date.now() < composingUntilRef.current,
    [],
  );

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth", opts?: { force?: boolean }) => {
    if (!opts?.force && isChatScrollFrozen()) return;
    ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    // Landing at the tail re-arms auto-follow for subsequent output.
    setUserScrolledAway(false);
    const container = scrollContainerRef.current;
    if (!container) return;
    // Container-local scroll instead of messagesEndRef.scrollIntoView():
    // scrollIntoView walks up every ancestor scroller (html/body are overflow:
    // hidden but still programmatically scrollable), and with the soft keyboard
    // up that drags the whole page — input and all — out from under the user.
    const end = messagesEndRef.current;
    const target = end
      ? end.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
      : container.scrollHeight;
    container.scrollTo({ top: Math.max(0, target), behavior });
    previousScrollTopRef.current = container.scrollTop;
  }, [isChatScrollFrozen, messagesEndRef, scrollContainerRef, setUserScrolledAway]);

  // Step-follow (always on): instead of scrolling to the bottom on every
  // streaming event, only scroll when new output pushes the last message
  // past a small keep-out zone — then step it back to the top 1/4 of the
  // viewport so the lower 3/4 refills with output before the next step.
  const smartFollowStep = useCallback(() => {
    if (Date.now() < userScrollIntentUntilRef.current) return;
    // While the user holds a pointer/finger down, pause all follow processing
    // — the view must not move under their finger. Resumes on release.
    if (userPointerDownRef.current) return;
    // Composing with the keyboard up on a small screen: streaming must not roll
    // the transcript under the user's thumbs. Resumes when the edit window
    // expires (they paused to read) or on blur — both queue a catch-up step.
    if (isChatScrollFrozen()) return;
    const container = scrollContainerRef.current;
    const end = messagesEndRef.current;
    if (!container || !end) return;
    const endTop = end.getBoundingClientRect().top - container.getBoundingClientRect().top;
    // The bottom-composer spacer sits between the last message and the
    // sentinel; back it out so we measure the last message's real bottom.
    const spacerH = (opts.promptAnchorSpacerHeightRef?.current ?? 0)
      + (opts.bottomComposerHeightRef?.current ?? 0);
    const lastMsgBottom = endTop - spacerH;
    // Walked-away guard: only an actual UPWARD user scroll stops following.
    // Streaming can push the tail far below the fold between evaluations (a
    // tall tool result, an image loading) — that is NOT the user leaving, but
    // the old position heuristic read it as such and froze follow mid-stream.
    // We instead track real user scrolls (wheel/key events plus non-
    // programmatic scrollTop decreases — content growth never fires scroll
    // events). Returning to the tail re-arms follow automatically.
    if (userScrolledAwayRef.current) return;
    // Step when the output has filled the chat down to ~1 line (16px) from
    // the viewport bottom. The old 40px keep-out read as "4-5 lines short of
    // the bottom" on small screens, so the view rolled back before the
    // output reached the bottom edge.
    if (lastMsgBottom > container.clientHeight - 16) {
      const lastMsgAbs =
        end.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - spacerH;
      // Land the last message STEP_FOLLOW_TOP_OFFSET below the top of the
      // viewport: history stays visible above, the lower area refills with
      // output before the next step.
      const target = Math.max(0, lastMsgAbs - STEP_FOLLOW_TOP_OFFSET);
      ignoreProgrammaticScrollUntilRef.current = Date.now() + 1200;
      container.scrollTo({ top: target, behavior: "instant" });
    }
  }, [isChatScrollFrozen, opts.promptAnchorSpacerHeightRef, opts.bottomComposerHeightRef, scrollContainerRef, messagesEndRef]);

  // T-5: rAF-coalesced step-follow. Streaming drives the follow effect via
  // streamState, whose reference changes on EVERY delta — without coalescing,
  // each delta runs smartFollowStep() synchronously, which reads two
  // getBoundingClientRect() and scrolls → a forced layout per delta. Trace
  // (2026-08-17 multi-op) showed scrollToBottom/smartFollowStep burning ~600ms
  // in forced reflow during streaming. Batching to one check per animation
  // frame caps the work while keeping the step latency well under a frame.
  const scheduleFollowStep = useCallback(() => {
    if (liveFollowFrameRef.current !== null) return;
    liveFollowFrameRef.current = requestAnimationFrame(() => {
      liveFollowFrameRef.current = null;
      smartFollowStep();
    });
  }, [smartFollowStep]);

  const currentModel = currentModelOverride ?? liveModel ?? data?.context.model ?? pendingModel ?? null;
  const displayModel = isNew
    ? (newSessionModel ?? newSessionDefaultModel)
    : currentModel ?? (data?.context.messages.length === 0 ? newSessionDefaultModel : null);
  const contextThinkingLevel = asConcreteThinkingLevel(
    data?.context.thinkingLevel && data.context.thinkingLevel !== "off"
      ? data.context.thinkingLevel
      : null,
  );
  const currentThinkingLevel = currentThinkingOverride ?? liveThinkingLevel ?? contextThinkingLevel;
  const displayThinkingLevel = isNew
    ? (newSessionThinkingLevel ?? newSessionDefaultThinkingLevel)
    : currentThinkingLevel ?? (data?.context.messages.length === 0 ? newSessionDefaultThinkingLevel : null);
  const composerDraftKey = session?.id ?? newSessionDraftKey ?? undefined;

  const syncLiveModel = useCallback((state?: AgentStateResponse) => {
    liveModelRef.current = state?.model
      ? { provider: state.model.provider, modelId: state.model.id }
      : null;
    setLiveModel(liveModelRef.current);
    if (state?.thinkingLevel !== undefined) {
      setLiveThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
    }
  }, []);

  /** Sessions whose stored preference was already considered (page lifetime, one attempt each). */
  const permissionRestoreSeenRef = useRef<Set<string>>(new Set());
  /** Late-bound handle to switchPermissionMode (declared further down; used by the restore path). */
  const switchPermissionModeRef = useRef<((mode: string) => Promise<boolean>) | null>(null);

  /**
   * Apply the backend's permission-mode surface from a state snapshot. Presence-based like
   * syncLiveModel: a snapshot without the fields (older server / local pi session) leaves the
   * current reading alone, so a state poll cannot erase a mode the event stream just reported.
   */
  const applyPermissionSurface = useCallback((state?: AgentStateResponse | null) => {
    if (!state) return;
    if (typeof state.permissionMode === "string" && state.permissionMode) {
      setPermissionMode(state.permissionMode);
    }
    const declared = Array.isArray(state.permissionModes)
      ? state.permissionModes.flatMap((m) =>
        m && typeof m.id === "string" && m.id
          ? [{ id: m.id, ...(m.name ? { name: m.name } : {}), ...(m.description ? { description: m.description } : {}) }]
          : [])
      : null;
    if (declared) setPermissionModes(declared);

    // Restore the user's last explicit choice, once per session per page load. Only from an idle
    // read (that is the "opening a session" read; mid-run the command would queue behind the
    // turn and land as a surprise later), only for a mode the agent declares, and never `plan`
    // (plan is a per-turn decision, not a standing preference).
    const sid = sessionIdRef.current ?? opts.session?.id;
    if (!sid || state.isRunning === true || agentRunningRef.current) return;
    if (permissionRestoreSeenRef.current.has(sid)) return;
    const current = typeof state.permissionMode === "string" ? state.permissionMode : undefined;
    const modes = declared ?? null;
    if (!current || !modes?.length) return; // nothing declared yet → a later read does it
    permissionRestoreSeenRef.current.add(sid);
    let stored: string | null = null;
    try { stored = window.localStorage.getItem(`pi:permission-mode:${sid}`); } catch { /* storage disabled */ }
    if (!stored || stored === current || stored === "plan") return;
    if (!modes.some((m) => m.id === stored)) return;
    void switchPermissionModeRef.current?.(stored);
  }, [opts.session?.id]);

  // Upstream draft-key alias resolution (provisional → real sid). The local promote redirect is handled by the
  // draft-keeper extension's contract; this map is kept to align with the upstream code shape (fewer merge conflicts).
  const restoreSubmission = useCallback((
    text: string,
    images: Array<{ data: string; mimeType: string }> | undefined,
    targetDraftKey: string | undefined,
  ) => {
    const draftImages = images?.map(({ data, mimeType }) => ({ data, mimeType }));
    // Unmounted and not-yet-promoted new-session page: drop it (no composer to write into, no draft to restore)
    if (
      !sessionHookMountedRef.current
      && !newSessionPromotedRef.current
      && targetDraftKey === newSessionDraftKey
    ) return;
    // No key (empty state without a cwd): nowhere to persist a draft; guard against an empty string creating junk slots
    const intentKey = targetDraftKey ?? composerDraftKey;
    if (!intentKey) return;
    // Alias (provisional→sid) resolution belongs to the draft keeper; when the target is the current composer, the keeper writes it back into the input
    applyDraftIntent({ type: "rejected", key: intentKey, text, images: draftImages });
  }, [composerDraftKey, newSessionDraftKey]);

  // Editing a past message only prefills the composer; the branch moves when it is sent,
  // so cancelling or reloading never hides the rest of the conversation.
  const [editEntryId, setEditEntryId] = useState(() => {
    const sid = session?.id;
    if (sid && !getDraft(sid)) setPendingHistoryEdit(sid, null);
    return (sid && pendingHistoryEdits.get(sid)) || null;
  });
  const setEdit = useCallback((entryId: string | null) => {
    if (!session?.id) return;
    setPendingHistoryEdit(session.id, entryId);
    setEditEntryId(entryId);
  }, [session?.id]);
  const handleEditContent = useCallback((message: UserMessage, entryId: string) => {
    if (!session?.id) return;
    opts.chatInputRef?.current?.replaceMessage(message);
    setEdit(entryId);
  }, [opts.chatInputRef, session?.id, setEdit]);
  const cancelEdit = useCallback(() => setEdit(null), [setEdit]);

  const sessionStats = useMemo(() => {
    // Active time is a monotone sum over the session's entries, so of the two
    // readings the larger one is the newer one: the live state leads while a run
    // appends entries behind the panel's snapshot, and the snapshot leads after
    // a compaction or a reload, which install a newer one without reading the
    // state (#1334).
    const snapshotActiveMs = data?.totalActiveMs;
    const liveActiveMs = liveTotalActiveMs && liveTotalActiveMs.sessionId === data?.sessionId
      ? liveTotalActiveMs.value
      : undefined;
    const totalActiveMs = snapshotActiveMs === undefined && liveActiveMs === undefined
      ? undefined
      : Math.max(snapshotActiveMs ?? 0, liveActiveMs ?? 0);
    if (sessionStatsOverride) {
      return {
        ...sessionStatsOverride,
        totalActiveMs,
        ...(contextUsage ? { contextUsage } : {}),
      };
    }
    const fileStats = data?.stats;
    const stats = mergeSessionStats(fileStats, data?.context.messages ?? [], messages);
    if (stats.tokens.total === 0 && messages.length === 0 && !fileStats) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      ...stats,
      totalActiveMs,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, contextUsage, liveTotalActiveMs, data?.sessionId, data?.context.messages, data?.filePath, data?.totalActiveMs, data?.stats, session?.id, session?.name]);

  const applyLiveUsage = useCallback((state: AgentStateResponse | undefined, sid: string, runId: number, requestId: number) => {
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid
      || promptRunIdRef.current !== runId || requestId <= contextUsageAppliedIdRef.current) return;
    contextUsageAppliedIdRef.current = requestId;
    if (state?.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
    if (typeof state?.totalActiveMs === "number") setLiveTotalActiveMs({ sessionId: sid, value: state.totalActiveMs });
  }, []);

  const refreshContextUsage = useCallback(async (sid: string) => {
    const runId = promptRunIdRef.current;
    const requestId = ++contextUsageRequestIdRef.current;
    try {
      const res = await fetch(agentStatusUrl(sid));
      if (!res.ok) return;
      const data = await res.json() as { state?: AgentStateResponse };
      applyLiveUsage(data.state, sid, runId, requestId);
    } catch {
      // A later message or the running-state poll retries the usage read.
    }
  }, [applyLiveUsage]);

  // A run's end makes every read already out stale: the end's own read, and any
  // caller after it, must not share one started before (the reconnect's read,
  // #2070). Those still out read again when they return.
  const invalidateSessionReads = (sid: string) => {
    readsBeforeRunEndRef.current = sessionReadSeqRef.current;
    loadFlightsRef.current.delete(sid);
    loadFlightsRef.current.delete(`force:${sid}`);
  };

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false, options?: { force?: boolean; fresh?: boolean }) => {
    // A run's end makes every read already out stale; a read that started before it
    // re-reads instead of returning the stale flight (see readsBeforeRunEndRef below).
    const rereadAfterRunEnd = (rsid: string, rshowLoading: boolean, rincludeState: boolean) =>
      loadSession(rsid, rshowLoading, rincludeState) as Promise<SessionLoad>;
    // Single-flight: concurrent reads for the same session (mount + SSE settle +
    // reconcile) share one request unless the caller forces a fresh read.
    // ?fresh=1 (wrapper reclaim + disk re-read) bypasses the join exactly like
    // ?force=1: it must observe post-reload reality, not an older flight.
    const bypass = Boolean(options?.force || options?.fresh);
    const flightKey = bypass ? `force:${sid}` : sid;
    const inflight = bypass ? undefined : loadFlightsRef.current.get(flightKey);
    if (inflight) return inflight;
    const flight = (async (): Promise<SessionLoad> => {
      let messagesLoaded = false;
      // Unconfirmed-send settlement (upstream #1432) tracks the newest read's window.
      const readSeq = ++sessionReadSeqRef.current;
      // pi writes a `!` result held during a run before the run settles: a read
      // started once the run is over has it, and the card that showed it goes.
      const afterRun = !agentRunningRef.current;
      try {
        if (showLoading) setLoading(true);
        const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", tree: "summary" });
        // ?fresh=1: the server reclaims the idle wrapper and re-reads from disk (aligns with external progress; see reloadCurrentSession)
        if (options?.fresh) params.set("fresh", "1");
        // ?force=1: the server checks whether the disk is ahead of the in-memory index (another pi process appended); if so it evicts and rebuilds
        if (options?.force) params.set("force", "1");
        const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sid)}?${params}`));
      if (res.status === 404) {
        if (showLoading) {
          setData(null);
          setActiveLeafId(null);
          setMessages([]);
          setEntryIds([]);
          setHistoryCursor(null);
          setHasEarlierMessages(false);
          setEarlierTurnCount(0);
          setError(null);
          shownRevisionRef.current = null;
        }
        deleteSessionViewSnapshot(sid);
        // Composite external id (qodercn:<sid>, zed:<sid>, …): read-only history
        // sources have no session file and may have no driving backend, so this route
        // 404s. Hand it to the extensions (session-manager opens its read-only viewer)
        // instead of leaving an empty chat behind a sidebar click / ?session= restore.
        // The server's takeover-failure reason ("no provider for this agentKey",
        // wrapper launch races, …) rides along so the viewer can show a degraded-mode
        // banner instead of a silent fallback that looks like intended behavior.
        if (sid.includes(":") && !sid.includes(":new-")) {
          let reason = "";
          try {
            const body = await res.json() as { reason?: unknown; error?: unknown } | null;
            reason = typeof body?.reason === "string" ? body.reason : typeof body?.error === "string" ? body.error : "";
          } catch { /* body already consumed / not json — reason stays empty */ }
          try {
            window.dispatchEvent(new CustomEvent("pi-web:session-unopenable", { detail: { id: sid, ...(reason ? { reason } : {}) } }));
          } catch { /* non-DOM */ }
        }
        return { status: "missing" };
      }
      if (!res.ok) {
        // Surface the server's reason (e.g. BridgeOccupiedError's "owned by another pi
        // process …") instead of an opaque status code — genuine 409s are actionable,
        // and the spurious-race ones are fixed server-side (attach in-flight dedupe).
        const body = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      const d = await res.json() as SessionData;
      if (sessionIdRef.current !== sid) return { status: "stale" };
      // A run ended while this read was out: its snapshot lacks the run's last
      // messages, so read again rather than show it.
      if (readSeq <= readsBeforeRunEndRef.current) return await rereadAfterRunEnd(sid, showLoading, includeState);
      // E16: a cold read that was in flight when the user started the backend
      // must never overwrite the freshly loaded live history. Reads are
      // sequenced; an older response is discarded wholesale.
      if (readSeq < (lastReadContextRef.current?.seq ?? 0) && lastReadContextRef.current?.sid === sid) return { status: "stale" };
      // Placeholder/alias id canonicalization: when the server resolves new-*/aliases into the real composite id,
      // the client migrates its selection and URL accordingly (an in-flight chat is not reset; dual registration
      // keeps old-id requests hitting).
      if (d.sessionId && d.sessionId !== sid) {
        try { onSessionIdCanonicalizedRef.current?.((sid), d.sessionId); } catch { /* callback errors must not block loading */ }
      }
      if ((lastReadContextRef.current?.seq ?? 0) < readSeq) {
        lastReadContextRef.current = { sid, seq: readSeq, messages: d.context.messages, entryIds: d.context.entryIds ?? [] };
      }
      // Freshness check: when the window on screen has the disk's revision,
      // keep any history the user already paged in instead of collapsing back
      // to the fresh 50-entry window. The state hooks then only need the
      // server's tree/leaf/stats — never a history reset.
      const cached = getSessionViewSnapshot(sid);
      const shown = shownRevisionRef.current;
      const revisionUnchanged = Boolean(
        d.snapshotRevision
        && shown?.sid === sid
        && shown.revision === d.snapshotRevision
        && entryIdsRef.current.length >= (d.context.entryIds ?? []).length,
      );
      shownRevisionRef.current = d.snapshotRevision ? { sid, revision: d.snapshotRevision } : null;
      const persistedMessages = revisionUnchanged ? messagesRef.current : d.context.messages;
      setData(revisionUnchanged
        ? {
            ...d,
            context: {
              ...d.context,
              messages: messagesRef.current,
              entryIds: entryIdsRef.current,
              oldestEntryId: historyCursorRef.current,
              hasMore: hasEarlierMessagesRef.current,
              turnsBefore: earlierTurnCountRef.current,
            },
          }
        : d);
      setActiveLeafId(d.leafId);
      // Unconfirmed-send settlement (upstream #1432) tracks the newest read's
      // window — the revision-unchanged branch keeps the wider cached window,
      // so the settle compares against what the view actually shows.
      if ((lastReadContextRef.current?.seq ?? 0) < readSeq) {
        // 服务端真值（不含乐观气泡）：settle 的"已到达"判定以读回的上下文为准。
        lastReadContextRef.current = { sid, seq: readSeq, messages: d.context.messages, entryIds: d.context.entryIds ?? [] };
      }
      if (revisionUnchanged) {
        // Refresh the cached snapshot with the newest leaf/tree/stats while
        // preserving the wider loaded window.
        setSessionViewSnapshot({
          sessionId: sid,
          revision: d.snapshotRevision!,
          messages: messagesRef.current,
          entryIds: entryIdsRef.current,
          leafId: d.leafId,
          oldestEntryId: historyCursorRef.current,
          hasMore: hasEarlierMessagesRef.current,
          turnsBefore: earlierTurnCountRef.current,
          summaryTree: d.treeFormat === "summary" ? d.tree : cached?.summaryTree,
          thinkingLevel: d.context.thinkingLevel,
          model: d.context.model,
          stats: d.stats,
          totalActiveMs: d.totalActiveMs,
          loadedEntryIds: entryIdsRef.current,
        });
      } else {
        const previous = { messages: messagesRef.current, entryIds: entryIdsRef.current };
        const next = { messages: persistedMessages, entryIds: d.context.entryIds ?? [] };
        setMessageKeyAliases((aliases) => carryMessageKeys({ ...previous, aliases }, next));
        // The read has their entry ids in `entryIds`.
        setLiveUserEntryIds(new Map());
        setMessages(next.messages);
        // Mirror synchronously (don't wait for useEffect): the running adoption later in this same flow (the mount
        // agentState.then, state fetches) must immediately use this message batch to derive the elapsed-time origin.
        messagesRef.current = persistedMessages;
        // The pagination fields move with the same read. A second forced read landing before
        // this render (React StrictMode's double-invoked mount effect, or any back-to-back
        // bypass read) otherwise stores a snapshot of half-updated refs — this read's messages
        // beside the previous one's empty entryIds — and the misaligned cache then breaks the
        // wider-window restore on switch-back (#1836). The render loop below assigns the same
        // values again, so these mirrors never diverge from state.
        entryIdsRef.current = next.entryIds;
        historyCursorRef.current = d.context.oldestEntryId;
        hasEarlierMessagesRef.current = d.context.hasMore;
        earlierTurnCountRef.current = d.context.turnsBefore ?? 0;
        setEntryIds(next.entryIds);
        if ((lastReadContextRef.current?.seq ?? 0) < readSeq) {
          lastReadContextRef.current = { sid, seq: readSeq, messages: d.context.messages, entryIds: d.context.entryIds ?? [] };
        }
        setHistoryCursor(d.context.oldestEntryId);
        setHasEarlierMessages(d.context.hasMore);
        setEarlierTurnCount(d.context.turnsBefore ?? 0);
      }
      // Tool-preset state is independent of the view cache: it must be applied
      // on every read, cached window or not (#700).
      sessionToolsPinnedRef.current = d.toolNames !== undefined;
      setToolPresetState(d.toolNames !== undefined ? getPresetFromToolNames(d.toolNames) : CONFIGURED_TOOL_PRESET);
      // A switch still in flight keeps its override; the reasoning-level override goes, and
      // without the live state the read's own reasoning level shows (upstream applySessionRead
      // semantics, inline: the fork's model system stays in this file).
      setCurrentModelOverride((current) => modelSwitchPendingRef.current ? current : null);
      setCurrentThinkingOverride(null);
      if (!includeState && d.context.thinkingLevel && d.context.thinkingLevel !== "off") {
        setLiveThinkingLevel(asConcreteThinkingLevel(d.context.thinkingLevel));
      }
      setError(null);
      const readSnapshot = revisionUnchanged ? null : snapshotOfSessionRead(sid, d);
      if (readSnapshot) setSessionViewSnapshot(readSnapshot);
      if (d.wrapperRebuilt) {
        // Inline connection calls (fork): the wrappers are declared below loadSession.
        eventConnectionRef.current?.close("rebuilt");
        eventConnectionRef.current?.maintain(sid);
      }

      messagesLoaded = true;
      if (afterRun && readSeq > deferredBashReadSeqRef.current) setPendingBash((pending) => (pending?.result ? null : pending));
      if (showLoading) setLoading(false);
      if (!includeState) return { status: "loaded", agentState: null };

      try {
        const runId = promptRunIdRef.current;
        const usageRequestId = ++contextUsageRequestIdRef.current;
        const stateRes = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sid)}/state`));
        if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
        const agentState = await stateRes.json() as LoadedAgentState;
        if (sessionIdRef.current !== sid) return { status: "stale" };
        // Taken before the run's end, it would show that run as still going.
        if (readSeq <= readsBeforeRunEndRef.current) return await rereadAfterRunEnd(sid, false, includeState);

        const liveState = agentState.state;
        syncLiveModel(liveState);
        if (liveState) {
          if (liveState.capabilities !== undefined) setSessionCapabilities(liveState.capabilities);
          if (liveState.backendSource !== undefined) setBackendSource(liveState.backendSource);
          applyPermissionSurface(liveState);
          applyLiveUsage(liveState, sid, runId, usageRequestId);
          // Explicit declaration only: external backends via capabilities.getUsage
          // (qoder/zcode true; claude-code/attach false/absent → never ask), the local
          // pi family via the one-bit usageCapability signal (§4-A4). The server-side
          // capability gate stays the authority and fails loud when unsupported.
          if (liveState.capabilities?.getUsage === true || liveState.usageCapability === true) {
            // Keyed by session+provider: a model switch changes the key, so the
            // next state arrival re-queries the new provider's quota (§4-A5②).
            const usageKey = liveState.model ? `${sid}:${liveState.model.provider}` : sid;
            if (backendUsageAskedRef.current !== usageKey) {
              backendUsageAskedRef.current = usageKey;
              void sendAgentCommand(sid, { type: "get_usage", provider: liveState.model?.provider })
                .then((r) => {
                  const d = r as { usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number } };
                  if (d?.usage && sessionIdRef.current === sid) setBackendUsage(d.usage);
                })
                .catch(() => {});
            }
          }
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
          if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
          if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
          if (liveState.extensionFooter !== undefined) setExtensionFooter(frameLines(liveState.extensionFooter));
          if (liveState.extensionHeader !== undefined) setExtensionHeader(frameLines(liveState.extensionHeader));
          // Rev-guarded snapshot (fork): a late/stale snapshot must never roll
          // the live queue back — applyQueuedSnapshot only moves rev forward.
          if (liveState.queuedMessages !== undefined) applyQueuedSnapshot(liveState.queuedMessages);
          if (liveState.tasks !== undefined) setSessionTasks(normalizeTasks(liveState.tasks));
          if (liveState.pendingRecovery !== undefined) setPendingRecovery(liveState.pendingRecovery ?? []);
          if (liveState.queueTrash !== undefined) setQueueTrash(liveState.queueTrash ?? []);
          if (liveState.autoCompactionEnabled !== undefined) setAutoCompactionEnabled(liveState.autoCompactionEnabled ?? true);
          // Parked-compaction mirror (lib/compact-queue): server truth wins, except while
          // our own compact POST is in flight (its snapshot may predate the park).
          if (liveState.compactQueued === true) setCompactQueued(true);
          else if (!compactPostingRef.current) setCompactQueued(false);
        } else if (!agentState.running) {
          setQueuedMessages({ steering: [], followUp: [] });
          // Dormancy fallback: the state route brings back the latest task snapshot via the extension's sessionDormantState service (empty if none)
          setSessionTasks(normalizeTasks(agentState.state?.tasks));
          setQueueTrash([]);
        }
        return { status: "loaded", agentState };
      } catch (e) {
        console.error("Failed to load agent state:", e);
        return { status: "loaded", agentState: null };
      }
    } catch (e) {
      // Keep the raw message: ChatWindow maps transport failures (backend restarting /
      // network down) to a friendly localized line plus a retry button, and the recovery
      // watcher below recognizes the same class via isTransportLoadError.
      setError(String(e));
      return { status: "error" };
    } finally {
      if (showLoading && !messagesLoaded) setLoading(false);
    }
    })();
    // Registered unconditionally (origin/main): the idle-message-read machinery
    // waits out a `force:` flight it sees through pendingReads. The fork's
    // bypass reads still never join an existing flight (checked above).
    loadFlightsRef.current.set(flightKey, flight);
    flight.finally(() => {
      if (loadFlightsRef.current.get(flightKey) === flight) loadFlightsRef.current.delete(flightKey);
    });
    return flight;
  }, [applyLiveUsage, applyPermissionSurface, applyQueuedSnapshot, setToolPresetState, syncLiveModel]);

  /** User-initiated refresh of the current session (2026-09-15): re-fetch the full messages + state (includeState)
   *  from the server. For scenarios where "a stopped session may have advanced externally" (the zcode desktop/CLI
   *  continued the same session outside this web UI, or the handle was reused and its in-memory history is stale) —
   *  one refresh realigns with the source; no session rebuild needed.
   *  fresh=1 makes the server reclaim this instance's idle wrapper and re-read from disk; the old SSE stream is
   *  bound to the old wrapper and must be dropped and reconnected, otherwise the new wrapper's events are never
   *  received (sending a message shows no streaming). */
  const reloadCurrentSession = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    eventConnectionRef.current?.close();
    try {
      await loadSession(sid, false, true, { fresh: true });
    } finally {
      // Silently skipped when shouldMaintain is false (starvation yield / not the current session), matching the existing maintenance semantics
      eventConnectionRef.current?.maintain(sid);
    }
  }, [loadSession]);

  // ── Session-load recovery ────────────────────────────────────────────────
  // A session read that dies on a transport failure (backend restarting, network down)
  // used to leave the chat frozen on the raw "TypeError: Failed to fetch" forever: no
  // manual retry and no automatic recovery. Recovery now rides signals that already
  // exist (event-driven, zero polling): the SSE reconnect loop delivering data again,
  // the page becoming visible, and the browser's online event.
  /** Re-run the failed read for the current session. Shared by the manual retry button
   *  and the auto-recovery signals; showLoading so the retry visibly replaces the error page. */
  const retrySessionLoad = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || loadRetryInFlightRef.current) return;
    loadRetryInFlightRef.current = true;
    try {
      await loadSession(sid, true, true, { force: true });
    } finally {
      loadRetryInFlightRef.current = false;
    }
  }, [loadSession]);

  /** Automatic recovery: only transport-level failures self-heal (the backend was down
   *  and something just said it is back); other errors keep their own remedies. */
  const autoRetrySessionLoad = useCallback(() => {
    if (!isTransportLoadError(sessionLoadErrorRef.current)) return;
    void retrySessionLoad();
  }, [retrySessionLoad]);
  sessionLoadAutoRetryRef.current = autoRetrySessionLoad;

  // One-shot delayed retry (not a poll): a read that died while the instance was restarting for
  // a deploy / Fast Refresh usually succeeds seconds later, and the event-driven signals below
  // miss it when the SSE stream itself never dropped. Armed once per outage, so a retry that
  // fails with a different message cannot chain into a timer loop.
  useEffect(() => {
    if (!isTransportLoadError(error)) {
      sessionLoadDelayedRetryArmedRef.current = false;
      return;
    }
    if (sessionLoadDelayedRetryArmedRef.current) return;
    sessionLoadDelayedRetryArmedRef.current = true;
    const timer = window.setTimeout(() => { sessionLoadAutoRetryRef.current?.(); }, SESSION_LOAD_RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [error]);

  useEffect(() => {
    sessionLoadErrorRef.current = error;
  }, [error]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") autoRetrySessionLoad();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", autoRetrySessionLoad);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", autoRetrySessionLoad);
    };
  }, [autoRetrySessionLoad]);

  const loadContext = useCallback(async (sid: string, leafId: string | null, before?: string | null, options?: { tail?: number; signal?: AbortSignal }) => {
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      if (leafId) params.set("leafId", leafId);
      // Page upward: ask the server for the `tail` ancestors preceding `before`,
      // then prepend them. Omitting `before` fetches the most-recent `tail`.
      if (before) params.set("before", before);
      if (options?.tail) params.set("tail", String(options.tail));
      const url = apiUrl(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`);
      const readSeq = ++sessionReadSeqRef.current;
      const res = await fetch(url, { signal: options?.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { context: SessionData["context"] };
      if (sessionIdRef.current !== sid || options?.signal?.aborted || !sessionHookMountedRef.current) return;
      if (readSeq < (lastReadContextRef.current?.seq ?? 0) && lastReadContextRef.current?.sid === sid) return;
      setHistoryCursor(d.context.oldestEntryId);
      setHasEarlierMessages(d.context.hasMore);
      setEarlierTurnCount(d.context.turnsBefore ?? 0);
      setData((prev) => {
        if (!prev || prev.sessionId !== sid) return prev;
        const context = before ? {
          ...prev.context,
          messages: [...d.context.messages, ...prev.context.messages],
          entryIds: [...d.context.entryIds, ...prev.context.entryIds],
          oldestEntryId: d.context.oldestEntryId,
          hasMore: d.context.hasMore,
          turnsBefore: d.context.turnsBefore,
        } : d.context;
        return { ...prev, context };
      });
      if (before) {
        // Older page: prepend so scroll position stays anchored.
        setMessages((prev) => [...d.context.messages, ...prev]);
        setEntryIds((prev) => [...d.context.entryIds, ...prev]);
        // Record the paged-in ids in the cached view so the unmount check
        // (`snapshotCoversLoadedEntries`) keeps the wider window instead of
        // dropping the snapshot.
        const addedEntryIds = d.context.entryIds ?? [];
        const snapshot = getSessionViewSnapshot(sid);
        if (snapshot && addedEntryIds.length > 0) {
          setSessionViewSnapshot({
            ...snapshot,
            loadedEntryIds: [...addedEntryIds, ...snapshot.loadedEntryIds],
          });
        }
      } else {
        setMessages(d.context.messages);
        setEntryIds(d.context.entryIds ?? []);
        if ((lastReadContextRef.current?.seq ?? 0) < readSeq) {
          lastReadContextRef.current = { sid, seq: readSeq, messages: d.context.messages, entryIds: d.context.entryIds ?? [] };
        }
      }
      return d.context;
    } catch (e) {
      if (!options?.signal?.aborted) console.error("Failed to load context:", e);
    }
  }, []);

  const loadTools = useCallback(async (sid: string) => {
    try {
      const tools = await sendAgentCommand<ToolEntry[]>(sid, { type: "get_tools" });
      if (!tools || !sessionHookMountedRef.current || sessionIdRef.current !== sid) return null;
      const { getPresetFromTools } = await import("@/lib/tool-presets");
      setToolPresetState(sessionToolsPinnedRef.current ? getPresetFromTools(tools) : CONFIGURED_TOOL_PRESET);
      onSystemToolsChange?.(tools);
      return tools;
    } catch (e) {
      console.error("Failed to load tools:", e);
      return null;
    }
  }, [onSystemToolsChange, setToolPresetState]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage = "(no messages)") => {
    const sid = sessionIdRef.current;
    if (!isNew || !newSessionCwd || !sid || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    const provisionalDraftKey = newSessionDraftKey;
    if (!provisionalDraftKey) return;
    if (provisionalDraftKey !== sid) {
      draftKeyAliasesRef.current.set(provisionalDraftKey, sid);
      // Single write entry: invalidate the provisional draft, and new input during the promote window (before the
      // React key prop flips) is redirected by the draft keeper into the sid slot — the "sent message left behind"
      // race is eliminated inside the state machine.
      applyDraftIntent({ type: "sessionCreated", provisionalKey: provisionalDraftKey, sessionId: sid });
    }
    onSessionCreated?.({
      id: sid,
      path: "",
      // Target cwd after the preparer pipeline rewrote it (e.g. the worktree path chosen by the branch/worktree
      // picker); falls back to the original newSessionCwd when untouched. AppShell's handleSessionCreated switches
      // the active workspace accordingly.
      cwd: newSessionResolvedCwdRef.current ?? newSessionCwd,
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
      transient: true,
    }, provisionalDraftKey);
  }, [isNew, newSessionCwd, newSessionDraftKey, onSessionCreated]);

  // The model and reasoning level a fresh composer's session started with, unless the user
  // picked others since `selectedModel` / `selectedThinkingLevel` were read.
  const applyNewSessionStartState = useCallback((
    state: { model?: SelectedModel | null; thinkingLevel?: string },
    selectedModel: SelectedModel | null,
    selectedThinkingLevel: ConcreteThinkingLevel | null,
  ) => {
    if (state.model && newSessionModelOverrideRef.current === selectedModel) {
      setPendingModel(state.model);
      if (!selectedModel) setNewSessionDefaultModel(state.model);
    }
    if (state.thinkingLevel && thinkingLevelOverrideRef.current === selectedThinkingLevel) {
      setLiveThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
      if (!selectedThinkingLevel) {
        setDefaultThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
      }
    }
  }, [setDefaultThinkingLevel]);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew || !newSessionCwd) return sessionIdRef.current;
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const promise = (async () => {
      // New-session preparer pipeline (branch/worktree picker and other extensions): awaited in order before the
      // POST — {cwd} rewrites the target directory in a chain; {abort} cancels creation (throw → handleSend catch →
      // the existing notice channel; restoreSubmission keeps the draft, which also covers missing-directory copy
      // such as "worktree deleted mid-flight"). The resolved cwd is stored in the ref before the POST so
      // promoteNewSession can report the real creation location on success.
      const prepared = await runNewSessionPreparers(newSessionPreparersRef.current, newSessionCwd);
      newSessionResolvedCwdRef.current = prepared.cwd;
      // Only send explicit user overrides. The server resolves the current
      // enabledModels scope atomically with AgentSession construction.
      const selectedModel = newSessionModelOverrideRef.current;
      const selectedThinkingLevel = thinkingLevelOverrideRef.current;
      if (selectedModel) setPendingModel(selectedModel);
      // Undefined means the user never overrode the loadout: omit the field entirely
      // so pi resolves settings.json defaultTools instead of being pinned to ours (#700).
      const toolNames = getToolNamesForPreset(toolPreset);
      sessionToolsPinnedRef.current = toolNames !== undefined;
      const backend = newSessionBackendRef.current;
      const res = await fetch(apiUrl("/api/agent/new"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: prepared.cwd,
          type: "ensure_session",
          ...(toolNames !== undefined ? { toolNames } : {}),
          ...(backend ? { providerType: backend } : {}),
          // Only meaningful with a provider; the host decides whether it applies.
          ...(backend && newSessionDetachRef.current !== undefined ? { detach: newSessionDetachRef.current } : {}),
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(selectedThinkingLevel
            ? { thinkingLevel: selectedThinkingLevel }
            : {}),
        }),
      });
      if (!res.ok) {
        // The server's reason (a project folder that no longer exists, a model Chat only
        // cannot load) beats a bare status (#1061).
        const body = await res.json().catch(() => null) as { error?: unknown } | null;
        const message = typeof body?.error === "string" ? body.error : `HTTP ${res.status}`;
        const cwdGone = missingCwdFromBody(body);
        // Directory missing (session directory moved/deleted, external-session placeholder path, etc.):
        // an actionable hint instead of a bare HTTP code; the cwd rides on the error for the composer/models surfaces.
        const text = cwdGone ? t("session.cwdMissing", { path: cwdGone }) : message;
        throw cwdGone ? new AgentCommandError(text, res.status, undefined, undefined, cwdGone) : new Error(text);
      }
      const result = await res.json() as {
        sessionId: string;
        model?: SelectedModel | null;
        thinkingLevel?: ThinkingLevelOption;
      };
      const realId = result.sessionId;
      sessionIdRef.current = realId;
      setCommandSessionId(realId);
      // [fork] New session = new handle = new rev axis: reset the cursor (otherwise the previous session's large rev would block the new session's queue updates)
      queueRevRef.current = 0;
      applyNewSessionStartState(result, selectedModel, selectedThinkingLevel);
      return realId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [applyNewSessionStartState, isNew, newSessionCwd, toolPreset, newSessionModelOverrideRef, setPendingModel, thinkingLevelOverrideRef, t]);

  // Opening the System or Tools panel may initialize an otherwise dormant
  // session. This is deliberately a non-prompt command: it creates no message
  // or model run, but lets users inspect the exact prompt before sending one.
  const loadSystemInfo = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) return;

    const [state] = await Promise.all([
      sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" }),
      loadTools(sid),
    ]);
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
    syncLiveModel(state);
    setSystemPrompt(state.systemPrompt ?? "");
  }, [ensureNewSession, loadTools, syncLiveModel]);

  const replaceSlashCommands = useCallback((commands: SlashCommandInfo[]) => {
    slashCommandsRef.current = commands;
    setSlashCommands(commands);
  }, []);

  // The session's tools changed (set_tools may have rebuilt it as Chat only): forget the
  // list and the request under way, so the next reader asks the session as it is now.
  const clearSlashCommands = useCallback(() => {
    slashCommandsGenerationRef.current += 1;
    slashCommandsLoadRef.current = null;
    replaceSlashCommands([]);
  }, [replaceSlashCommands]);

  // An extension's session_start may wait on a dialog, which only the event stream shows (#1678),
  // and get_commands waits for session_start. A fresh composer has no stream (a prompt and a `!`
  // command open one themselves), so it holds one while the request is out, and lets go of it
  // after, as before, unless something in the page still needs it. A selected session keeps its own.
  const withSessionStartStream = useCallback(async <T,>(sid: string, request: () => Promise<T>): Promise<T> => {
    const fresh = sessionPropIdRef.current === null && sessionHookMountedRef.current;
    if (fresh) void eventConnectionRef.current?.ensureConnected(sid).catch(() => {});
    try {
      return await request();
    } finally {
      if (
        fresh
        && sessionPropIdRef.current === null
        && sessionIdRef.current === sid
        && extensionUiCountRef.current === 0
        && !agentRunningRef.current
        && !bashRunningRef.current
      ) {
        eventConnectionRef.current?.close("grace_end");
      }
    }
  }, []);

  // Null when get_commands failed, which an empty list (a Chat-only session's) must not be mistaken for.
  const requestSlashCommands = useCallback((): Promise<SlashCommandInfo[] | null> => {
    const generation = ++slashCommandsGenerationRef.current;
    const current = () => slashCommandsGenerationRef.current === generation;
    const load = (async () => {
      const sid = sessionIdRef.current ?? await ensureNewSession();
      if (!sid) {
        if (current()) replaceSlashCommands([]);
        return [] as SlashCommandInfo[];
      }
      setSlashCommandsLoading(true);
      try {
        const data = await withSessionStartStream(sid, () => sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" }));
        const commands = data?.commands ?? [];
        if (current()) replaceSlashCommands(commands);
        return commands;
      } catch (e) {
        console.error("Failed to load slash commands:", e);
        if (current()) replaceSlashCommands([]);
        return null;
      } finally {
        // A newer request under way keeps the palette's "Loading" until it answers.
        if (current() || !slashCommandsLoadRef.current) setSlashCommandsLoading(false);
      }
    })();
    slashCommandsLoadRef.current = load;
    const settle = () => {
      if (slashCommandsLoadRef.current === load) slashCommandsLoadRef.current = null;
    };
    load.then(settle, settle);
    return load;
  }, [ensureNewSession, replaceSlashCommands, withSessionStartStream]);

  const loadSlashCommands = useCallback(async () => (await requestSlashCommands()) ?? [], [requestSlashCommands]);

  const requestArgumentCompletions = useCallback(async (name: string, prefix: string, signal: AbortSignal) => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid || signal.aborted || sid !== sessionIdRef.current) return null;
    return withSessionStartStream(sid, () => sendAgentCommand<Array<{ value: string; label: string; description?: string }> | null>(sid, {
      type: "get_argument_completions",
      name,
      prefix,
    }, { signal }));
  }, [ensureNewSession, withSessionStartStream]);

  // The list a bare /mcp is decided by: the request under way (the palette starts
  // one as "/mcp" is typed, often still unanswered at Enter), else the list already
  // loaded, else a new request. Null when it cannot be read: guessing would either
  // swallow another extension's /mcp or send one Settings should have taken.
  const slashCommandsForMcp = useCallback(async (): Promise<SlashCommandInfo[] | null> => {
    const pending = slashCommandsLoadRef.current;
    const known = slashCommandsRef.current;
    if (!pending && known.length > 0) return known;
    const loaded = await (pending ?? requestSlashCommands()).catch(() => null);
    return loaded ?? (known.length > 0 ? known : null);
  }, [requestSlashCommands]);

  const cancelEventStreamGrace = useCallback(() => {
    eventStreamGraceGenerationRef.current += 1;
    eventStreamGraceActiveRef.current = false;
    eventStreamGraceDueAtRef.current = null;
    if (eventStreamGraceTimerRef.current) {
      clearTimeout(eventStreamGraceTimerRef.current);
      eventStreamGraceTimerRef.current = null;
    }
  }, []);

  // `reason` only labels the close for the debug panel.
  const closeEvents = useCallback((reason?: DebugStreamCloseReason) => {
    eventConnectionRef.current?.close(reason);
  }, []);

  const ensureEventsConnected = useCallback((sid: string) => (
    eventConnectionRef.current!.ensureConnected(sid)
  ), []);

  const maintainEventsConnected = useCallback((sid: string) => {
    eventConnectionRef.current!.maintain(sid);
  }, []);

  // Connection-pool starvation yield (anti-deadlock, lib/conn-guard): in a starved scenario long-lived connections
  // exhaust the browser's same-host sockets and even chat fetches cannot go out — so proactively drop this SSE to
  // yield (the starved gate in shouldMaintain also blocks reconnection), and maintain() rebuilds it after recovery.
  // Uses the window "piwe-conn-starve" broadcast protocol (same channel as the running broker / bridge client).
  // Event-driven, zero polling.
  useEffect(() => {
    const handler = (ev: Event) => {
      const starved = Boolean((ev as CustomEvent<{ starved?: boolean }>).detail?.starved);
      connStarvedRef.current = starved;
      if (starved) {
        eventConnectionRef.current?.close();
      } else {
        const sid = sessionIdRef.current;
        if (sid) eventConnectionRef.current?.maintain(sid);
      }
    };
    window.addEventListener("piwe-conn-starve", handler);
    return () => window.removeEventListener("piwe-conn-starve", handler);
  }, []);

  // A different browser can start this session after it was opened here.
  // The sidebar's lightweight running-state poll gives us a cheap signal to
  // attach to the existing SSE stream without adding another synchronization
  // protocol to the chat.
  // Keep the selected session warm even while its agent is idle. The SSE lease
  // is renewed separately below and expires if the browser disappears.
  useEffect(() => {
    const sid = session?.id;
    if (!sid) return;
    // React Strict Mode re-runs every effect after a simulated unmount, in
    // declaration order. The mount-only effect below flips this ref to false
    // in its cleanup and only restores it when it re-runs *after* this one,
    // so without re-asserting it here shouldMaintain() refuses the connection
    // and the selected session never opens its event stream.
    sessionHookMountedRef.current = true;
    eventStreamReleasedRef.current = false;
    maintainEventsConnected(sid);
    return () => {
      if (sessionIdRef.current === sid) eventConnectionRef.current?.close("deselected");
    };
  }, [maintainEventsConnected, session?.id]);


  // One lease request (holdSessionLivenessLease()): it keeps the session alive
  // and reports what is under way there (SessionLeaseReply). A reply that does
  // not come within SESSION_LEASE_TIMEOUT_MS, or no network, is "unanswered";
  // an error reply is null.
  const requestLease = useCallback((sid: string): Promise<SessionLeaseOutcome> => {
    const pending = leaseRequestRef.current;
    if (pending?.sid === sid) return pending.promise;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SESSION_LEASE_TIMEOUT_MS);
    const request: { sid: string; promise: Promise<SessionLeaseOutcome> } = { sid, promise: Promise.resolve(null) };
    request.promise = (async (): Promise<SessionLeaseOutcome> => {
      let httpStatus: number | null = null;
      let result: SessionLeaseOutcome = null;
      const startedAt = Date.now();
      leaseDebugRef.current.inFlightSince = startedAt;
      leaseDebugRef.current.renewStartedAt = startedAt;
      leaseDebugRef.current.requests += 1;
      try {
        const response = await fetch(sessionLeaseUrl(sid), { method: "POST", cache: "no-store", signal: controller.signal });
        httpStatus = response.status;
        result = response.ok ? await response.json() as SessionLeaseReply : null;
        if (result && typeof result.alive === "boolean" && leaseRequestRef.current === request) {
          setSessionAlive(result.alive);
        }
        return result;
      } catch (error) {
        // Timed out (queued behind open streams) or no network. A body that is no
        // JSON counts as an error reply.
        result = controller.signal.aborted || error instanceof TypeError ? "unanswered" : null;
        return result;
      } finally {
        clearTimeout(timeout);
        if (leaseRequestRef.current === request) leaseRequestRef.current = null;
        // The debug panel's record of it; whatever the reply holds, it cannot throw from here.
        try {
          const lease = leaseDebugRef.current;
          const at = Date.now();
          const outcome = result === "unanswered" ? "unanswered" : result === null ? "error" : "reply";
          if (outcome === "unanswered") lease.unanswered += 1;
          if (outcome === "error") lease.errors += 1;
          const reply = typeof result === "object" && result !== null ? result : null;
          lease.inFlightSince = null;
          lease.last = {
            at,
            durationMs: Math.max(0, at - startedAt),
            outcome,
            httpStatus,
            reply: reply && {
              running: reply.running === true,
              awaitingInput: reply.awaitingInput === true,
              subagentsActive: reply.subagentsActive === true,
            },
          };
        } catch {}
      }
    })();
    leaseRequestRef.current = request;
    return request.promise;
  }, []);

  // E8 initial liveness: a session switch/URL restore changes the outward id
  // (uuid → composite), and the first lease may be 30 s away. The lightweight
  // agent-state GET already answers `alive`; use it so the cold veil appears
  // immediately instead of only after the first lease tick.
  useEffect(() => {
    const sid = session?.id;
    if (!sid) return;
    const controller = new AbortController();
    void fetch(apiUrl(`/api/agent/${encodeURIComponent(sid)}?light=1`), { signal: controller.signal })
      .then((r) => (r.ok ? r.json() as Promise<{ alive?: boolean }> : null))
      .then((d) => {
        if (!controller.signal.aborted && sessionIdRef.current === sid && typeof d?.alive === "boolean") {
          setSessionAlive(d.alive);
          // rpc-ui-bridge: backend-handle sessions (spawn/attach) can be running a
          // tool parked on a component UI while the file-history detail carries no
          // agentState at all — the liveness probe is the only signal that the
          // session is alive, so engage the event stream here (the stream replays
          // pending extension-ui frames on connect).
          if (d.alive) void eventConnectionRef.current?.ensureConnected(sid).catch(() => {});
        }
      })
      .catch(() => { /* lease tick will supply it */ });
    return () => controller.abort();
  }, [session?.id]);

  // Fork: the 30s lease renewal loop, now driving upstream's single-flight
  // requestLease() (one shared in-flight request for the interval tick, the
  // visibility bounce and the hidden-page release check). Upstream semantics:
  // a released page whose lease reply shows anything under way reopens the
  // stream at once; a page that comes back reopens it and renews immediately.
  useEffect(() => {
    const sid = session?.id;
    if (!sid) return;
    setSessionAlive(null); // new session: liveness unknown until its first lease reply
    let disposed = false;
    const renew = async () => {
      const reply = await requestLease(sid);
      if (disposed) return;
      if (document.visibilityState === "hidden") {
        // A released page whose lease reply shows anything under way reopens the stream at once.
        if (sessionLeaseShowsActivity(reply)) {
          leaseIdleSinceRef.current = null;
          reattachEventStreamRef.current(sid, "activity");
        } else {
          // Hidden too: a run that ended while backgrounded settles from the reply.
          leaseCorrectionsRef.current(reply);
        }
        return;
      }
      // Visible page: the reply it renews with anyway is the phase repair path for a
      // stream that went half-dead in the background (fork-new runningTools field;
      // absent on older servers = no correction). Run adoption stays with the
      // idle-probe / state-read paths — this only corrects a phase on a run the
      // page already claims. No new requests: same 30s renew + on-return renew.
      leaseCorrectionsRef.current(reply);
    };
    void renew();
    const interval = setInterval(() => void renew(), SESSION_LEASE_RENEW_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      reattachEventStreamRef.current(sid, "visible");
      // A half-dead stream (readyState OPEN, frozen while backgrounded) is judged and
      // reconnected right away instead of waiting for the heartbeat watchdog's next
      // tick (up to 75s away). Same criteria as the watchdog; no-op when healthy.
      eventConnectionRef.current?.checkStaleNow();
      // A frozen background page renewed nothing; coming back renews at once.
      void renew();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [requestLease, session?.id]);

  // A page hidden for HIDDEN_PAGE_GRACE_MS lets go of the selected session's
  // stream while nothing needs it (#1283): each one holds a browser connection,
  // and over HTTP/1.1 a few background tabs exhaust the six per origin, so every
  // other request (Settings, message sync) queues in the browser until a tab
  // closes. A run, a `!` command, a compaction or an open extension dialog in the
  // page keeps it without asking. Otherwise the grace ends with a lease request,
  // and the stream closes only if its reply shows nothing under way
  // (canReleaseHiddenEventStream(): a run another tab started, an extension
  // dialog, a subagent whose end starts a turn here); the check repeats each
  // grace while hidden. A run that settles while hidden starts the grace again,
  // which also covers extension follow-ups right after prompt_done.
  // [fork fix] Only blocking dialogs (select/confirm/input/editor cards the user
  // must see) hold the stream. Upstream also counts extensionCustomUis, but in
  // the fork's extension ecosystem those are long-lived slot renders (debug
  // bridges, picker panels) that never close — counting them suppressed the
  // release permanently, reinstating the very connection-pool exhaustion #1283
  // fixes. Nothing is lost by letting go: on reattach the server replays its
  // pending UI requests and the client re-syncs via pendingExtensionUiIds.
  const eventStreamIdle = !agentRunning && !bashRunning && !isCompacting
    && extensionDialogs.length === 0;
  useEffect(() => {
    const sid = session?.id;
    if (!sid || !eventStreamIdle) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const releasable = () => (
      !disposed
      && document.visibilityState === "hidden"
      && !eventStreamReleasedRef.current
      && sessionIdRef.current === sid
      && sessionPropIdRef.current === sid
      && !agentRunningRef.current
      && !bashRunningRef.current
    );
    const check = async () => {
      timer = null;
      hiddenReleaseDueAtRef.current = null;
      if (!releasable()) return;
      const reply = await requestLease(sid);
      if (!releasable()) return;
      if (!canReleaseHiddenEventStream(reply)) {
        arm();
        return;
      }
      eventStreamReleasedRef.current = true;
      releaseDebugRef.current = { count: releaseDebugRef.current.count + 1, lastAt: Date.now() };
      closeEvents("released");
    };
    const arm = () => {
      if (timer !== null) return;
      timer = setTimeout(() => void check(), HIDDEN_PAGE_GRACE_MS);
      hiddenReleaseDueAtRef.current = Date.now() + HIDDEN_PAGE_GRACE_MS;
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        arm();
      } else if (timer) {
        clearTimeout(timer);
        timer = null;
        hiddenReleaseDueAtRef.current = null;
      }
    };
    if (document.visibilityState === "hidden") arm();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      hiddenReleaseDueAtRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [closeEvents, eventStreamIdle, eventStreamReattachCount, requestLease, session?.id]);

  const sendExtensionCustomInput = useCallback(async (request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, []);

  /** The panel holds this many terminal columns: the component renders again to fit them. */
  const resizeExtensionCustomUi = useCallback(async (requestId: string, columns: number) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_resize",
        id: requestId,
        columns,
      });
    } catch (e) {
      console.error("Failed to resize extension custom UI:", e);
    }
  }, []);

  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType; sticky?: boolean }) => {
    const message = notice.message.trim();
    if (!message) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createNoticeId(),
        message,
        type: notice.type ?? "info",
        ...(notice.sticky ? { sticky: true } : {}),
      },
    });
  }, []);
  const dismissNotice = useCallback((id: string) => {
    dispatchNotice({ type: "dismiss", id });
  }, []);
  // [merge 2026-12] Inline equivalents of upstream's useExtensionUi hook methods (the hook
  // is not adopted; its web-card surface, ADR 0008, is ported inline onto the fork's state).
  /** A dialog answered here, or closed by its extension (`extension_ui_closed`). */
  const removeExtensionDialog = useCallback((id: string) => {
    setExtensionDialogs((queue) => removeExtensionUiRequest(queue, id));
  }, []);
  /** The event stream (re)connected; `pendingIds` are the requests the server still holds. */
  const extensionUiConnected = useCallback((pendingIds: readonly string[] | undefined) => {
    setWebCardsRevision((revision) => revision + 1);
    if (pendingIds) {
      // The server replays what it still holds right after this event.
      const pending = new Set(pendingIds);
      setExtensionDialogs((queue) => retainExtensionUiRequests(queue, pending));
      setExtensionCustomUis((queue) => retainExtensionUiRequests(queue, pending));
    }
  }, []);
  /** The session's runtime was replaced: its requests will never close here. */
  const dropExtensionUiRequests = useCallback(() => {
    setExtensionDialogs([]);
    setExtensionCustomUis([]);
    setWebCardFallbacks(new Set());
  }, []);
  /** Shows the statuses, widgets, footer and header a session state carries (`[]` and `null` clear them). */
  const applyExtensionDisplays = useCallback((state: {
    extensionStatuses?: ExtensionStatusItem[] | null;
    extensionWidgets?: ExtensionWidgetItem[] | null;
    extensionFooter?: string[] | null;
    extensionHeader?: string[] | null;
  } | null | undefined) => {
    if (state?.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
    if (state?.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
    if (state?.extensionFooter !== undefined) setExtensionFooter(frameLines(state.extensionFooter));
    if (state?.extensionHeader !== undefined) setExtensionHeader(frameLines(state.extensionHeader));
  }, []);
  // A web card's `done(value)` or `cancel()` (ADR 0008): the server settles the claimed request.
  const answerWebCard = useCallback(async (requestId: string, value: unknown) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "custom_ui_result", id: requestId, value });
    } catch (e) {
      console.error("Failed to send web card answer:", e);
    }
  }, [sessionIdRef]);
  // A command card's `send(message)`: the server hands it to the extension's `onMessage`.
  const messageWebCard = useCallback(async (requestId: string, message: unknown) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "custom_ui_message", id: requestId, message });
    } catch (e) {
      console.error("Failed to send web card message:", e);
    }
  }, [sessionIdRef]);
  const fallBackWebCard = useCallback((requestId: string) => {
    setWebCardFallbacks((previous) => previous.has(requestId) ? previous : new Set(previous).add(requestId));
  }, []);
  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    const sid = sessionIdRef.current;
    removeExtensionDialog(request.id);
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
      return;
    }
    // A fresh composer heard its model from /api/agent/new, which may have answered while a
    // session_start handler waited on this dialog (#1678); the handler may pick the model next.
    // get_state answers once session_start has finished (or waits on another dialog).
    if (sessionPropIdRef.current !== null) return;
    const selectedModel = newSessionModelOverrideRef.current;
    const selectedThinkingLevel = thinkingLevelOverrideRef.current;
    try {
      const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid || sessionPropIdRef.current !== null) return;
      applyNewSessionStartState({
        model: state.model ? { provider: state.model.provider, modelId: state.model.id } : null,
        thinkingLevel: state.thinkingLevel,
      }, selectedModel, selectedThinkingLevel);
      // Extensions may have changed the prompt the System panel shows as session_start went on.
      if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt);
    } catch {
      // The composer keeps the model it shows; the first run's state corrects it.
    }
  }, [applyNewSessionStartState, newSessionModelOverrideRef, removeExtensionDialog, thinkingLevelOverrideRef]);

  const translateRef = useRef(opts.t);
  translateRef.current = opts.t;
  const translate = useCallback<Translate>((key, params) => translateRef.current(key, params), []);
  // A steer or follow-up whose request failed without the server's refusal (the
  // network dropped, a proxy answered) may still have been accepted. Its text
  // goes back to the composer all the same (restoreSubmission merges it in front
  // of anything typed since) and is never sent again on its own; this notice
  // says the send is unconfirmed rather than failed.
  // A normal send keeps its bubble while unconfirmed (#1432). Once the server is
  // idle, a session read started after that settles it: the prompt arrived only
  // if the read shows it, one more user message with its text past the view's
  // last saved entry at the send than the view already had there. Otherwise
  // the text goes back, as not received when the read ends on that entry, else
  // as unconfirmed: a read that moved on (messages the view had not saved, or
  // more than its window), failed, or a command, whose prompt need not become
  // that user message. Any of the run's events clears the record first
  // (markPromptLanded()).
  // The text is back in the composer and the prompt is not in the transcript:
  // its bubble goes, from the view and from the session's cached view. A read of
  // a file the prompt never changed keeps the view's messages (the snapshot
  // revision is the same), so it would never drop the bubble itself.
  const dropUnconfirmedBubble = useCallback((pending: UnconfirmedSend) => {
    if (sessionHookMountedRef.current) setMessages((prev) => withoutMessage(prev, pending.bubble));
    const snapshot = getSessionViewSnapshot(pending.sid);
    if (snapshot?.messages.includes(pending.bubble)) {
      setSessionViewSnapshot({ ...snapshot, messages: withoutMessage(snapshot.messages, pending.bubble) });
    }
  }, []);
  const settleUnconfirmedSend = useCallback((sid: string, runId: number, readSeqBefore: number) => {
    const pending = unconfirmedSendRef.current;
    if (!pending || pending.runId !== runId || pending.sid !== sid) return;
    unconfirmedSendRef.current = null;
    const read = lastReadContextRef.current;
    const reread = read?.sid === sid && read.seq > readSeqBefore ? read : null;
    // Where the read goes past the send's last entry; -1 when that entry fell out of its window.
    const start = !reread ? -1
      : pending.lastEntryIdAtSend === null ? 0
        : reread.entryIds.indexOf(pending.lastEntryIdAtSend) + 1 || -1;
    if (reread && start >= 0) {
      const sameText = countUserMessages(reread.messages.slice(start), pending.key);
      if (sameText > pending.sameTextAfterSend) return;
    }
    restoreSubmission(pending.message, pending.images, pending.draftKey);
    // A failed read leaves the view stale: the bubble stays with "could not confirm".
    if (reread) dropUnconfirmedBubble(pending);
    addNotice(reread && !pending.command && start === reread.entryIds.length
      ? { type: "error", message: translate("chat.sendNotReceived") }
      : { type: "warning", message: translate("chat.sendUnconfirmed") });
  }, [addNotice, dropUnconfirmedBubble, restoreSubmission, translate]);
  // The hook unmounts (a session switch) with a send still unconfirmed: nothing
  // here will settle it, so its text goes back unless one of the run's events
  // cleared the record. With the stream closed, a prompt that did arrive is
  // given back too, without a notice. A fresh composer's goes to its cwd's
  // parked draft: its session has no row and no draft of its own until a
  // prompt reaches it (getRpcSessionInfos()). The cached view loses the bubble:
  // coming back, a read of an unchanged file keeps that view, and a changed
  // one replaces it with the prompt if it did arrive.
  const releaseUnconfirmedSend = useCallback(() => {
    const pending = unconfirmedSendRef.current;
    unconfirmedSendRef.current = null;
    if (!pending) return;
    if (pending.parkedDraftKey) {
      const images = pending.images?.map(({ data, mimeType }) => ({ data, mimeType }));
      restoreDraftSubmission(pending.parkedDraftKey, pending.message, images);
    } else {
      restoreSubmission(pending.message, pending.images, pending.draftKey);
    }
    dropUnconfirmedBubble(pending);
  }, [dropUnconfirmedBubble, restoreSubmission]);
  const releaseUnconfirmedSendRef = useRef(releaseUnconfirmedSend);
  releaseUnconfirmedSendRef.current = releaseUnconfirmedSend;


  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest) => {
    if (isBlockingExtensionUiRequest(request)) onAttentionNeeded?.(request);

    switch (request.method) {
      case "select":
      case "confirm":
      case "input":
      case "editor":
        setExtensionDialogs((queue) => enqueueExtensionUiRequest(queue, request));
        break;
      case "notify": {
        if (request.id && !isFirstNoticeShowing(request.id)) break;
        // Upstream's notice shelf: a floating card over the chat that scrolls when the
        // text is long, not a line in the transcript. Multi-line output (a command's
        // list, a help text) becomes a floating window instead of a 5s toast.
        const message = stripAnsi(request.message);
        addNotice({
          id: request.id,
          message,
          type: request.notifyType ?? "info",
          sticky: message.includes("\n"),
        });
        break;
      }
      case "setStatus":
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== request.statusKey);
          return request.statusText !== undefined
            ? [...rest, { key: request.statusKey, text: request.statusText }]
            : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => updateExtensionWidgets(
          prev,
          request.widgetKey,
          request.widgetLines,
          request.widgetPlacement,
        ));
        break;
      case "set_editor_text":
        // pi's editor setText(): the draft is replaced (an empty text clears it).
        opts.chatInputRef?.current?.setText(stripAnsi(request.text));
        break;
      case "custom":
                setExtensionCustomUis((queue) => request.closed
          ? removeExtensionUiRequest(queue, request.id)
          : upsertExtensionUiRequest(queue, request));
        if (request.closed) {
          // A closed card is not running anymore: drop the phase entry a state snapshot may
          // have added under this request id (get_state.runningTools counts pending cards).
          setAgentPhase((prev) => {
            if (prev?.kind !== "running_tools") return prev;
            const tools = prev.tools.filter((tool) => tool.id !== request.id);
            if (tools.length === prev.tools.length) return prev;
            return tools.length > 0 ? { kind: "running_tools", tools } : { kind: "waiting_model" };
          });
        }
        break;
    }
  }, [addNotice, onAttentionNeeded, opts.chatInputRef]);

  const settleUiStage = useCallback(() => {
    const wasRunning = agentRunningRef.current;
    agentRunningRef.current = false;
    // On full settlement (agent_settled / prompt_done / session_backend_dead / reconnect idle correction), also
    // clear the "stopping" wait state — even if a queued follow-up immediately re-sets running, it should no
    // longer show as stopping.
    setAborting(false);
    // Clear the elapsed-time origin on settlement: prevents the next send's ??= from reusing the previous run's
    // origin (and covers settlement paths without agent_settled) — the next run restarts from the message
    // timestamp / send moment.
    runStartedAtRef.current = null;
    setAgentRunning(false);
    setAgentPhase(null);
    setSettling(false);
    setRetryInfo(null);
    setActiveToolResults(new Map());
    setToolClocks(NO_TOOL_CLOCKS);
    dispatchStream({ type: "end" });
    return wasRunning;
  }, [dispatchStream]);

  // Lease-reply corrections (fork, see leaseCorrectionsRef above). Runs on every
  // renewal reply the page already fetches (30s tick + on return to the foreground):
  //
  // ① runningTools named → repair the phase (fill in from nothing, never overwrite
  //    the stream-built list).
  // ② Server-authoritative idle while the page still claims a run → the run's
  //    agent_settled frame was lost to an SSE drop (replays carry no settled frame;
  //    observed live: an ACP tool run, a stream blink, and "Waiting for model"
  //    pinned forever with the reply already on screen). Settles only after the idle
  //    verdict held across two consecutive renewals (≥ one renewal interval): a
  //    single idle reply can be the send window, with the prompt POST still in
  //    flight — the same reason the connected frame's idle correction guards on
  //    the pending flag. Same settlement the agent_settled path runs.
  leaseCorrectionsRef.current = (reply: SessionLeaseOutcome) => {
    if (reply === "unanswered" || !reply) return;
    const sid = sessionIdRef.current;
    if (reply.runningTools && reply.runningTools.length > 0) {
      if (agentRunningRef.current) setAgentPhase((prev) => runStatePhase(prev, true, reply.runningTools));
      leaseIdleSinceRef.current = null;
      return;
    }
    if (reply.running || reply.awaitingInput || reply.subagentsActive) {
      leaseIdleSinceRef.current = null;
      return;
    }
    if (!agentRunningRef.current || !sid || sessionIdRef.current !== sid) {
      leaseIdleSinceRef.current = null;
      return;
    }
    const now = Date.now();
    if (leaseIdleSinceRef.current === null) {
      leaseIdleSinceRef.current = now;
      return;
    }
    if (now - leaseIdleSinceRef.current < SESSION_LEASE_RENEW_INTERVAL_MS) return;
    leaseIdleSinceRef.current = null;
    rpcPromptPendingRef.current = false;
    optimisticUserMessageKeyRef.current = null;
    const wasRunning = settleUiStage();
    invalidateSessionReads(sid);
    void loadSession(sid);
    if (wasRunning) onAgentEnd?.({ aborted: false });
  };

  const notifyPromptStage = useCallback((runId: number, aborted = false, subagentsActive = false) => {
    if (notifiedPromptRunIdRef.current === runId) return false;
    notifiedPromptRunIdRef.current = runId;
    onAgentEnd?.({ aborted, ...(subagentsActive ? { subagentsActive } : {}) });
    return true;
  }, [onAgentEnd]);

  const scheduleEventStreamClose = useCallback((sid: string) => {
    if (sessionPropIdRef.current === sid) {
      cancelEventStreamGrace();
      return;
    }
    cancelEventStreamGrace();
    eventStreamGraceActiveRef.current = true;
    const generation = eventStreamGraceGenerationRef.current;

    const checkServerIdle = async () => {
      if (
        generation !== eventStreamGraceGenerationRef.current
        || sessionIdRef.current !== sid
        || !eventStreamGraceActiveRef.current
      ) return;

      try {
        const res = await fetch(agentStatusUrl(sid));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;

        const state = data.state;
        syncLiveModel(state);
        const promptActive = Boolean(data.running && state && (state.isStreaming || state.isPromptRunning));
        if (promptActive) {
          eventStreamGraceActiveRef.current = false;
          eventStreamGraceTimerRef.current = null;
          eventStreamGraceDueAtRef.current = null;
          sdkAgentActiveRef.current = Boolean(state?.isStreaming);
          rpcPromptPendingRef.current = Boolean(state?.isPromptRunning);
          agentRunningRef.current = true;
          adoptRunStartedAt(state?.runStartedAt);
          setAgentRunning(true);
          setAgentPhase((prev) => runStatePhase(prev, Boolean(state?.isStreaming), state?.runningTools));
          return;
        }

        if (data.running && state?.isCompacting) {
          setIsCompacting(true);
          // Compaction is busy too: keep/restore the running display during the guard (a manual compact aborted the run first and agent_settled already settled it)
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase({ kind: "compacting" });
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
          eventStreamGraceDueAtRef.current = Date.now() + PROMPT_SETTLE_POLL_MS;
          return;
        }

        eventStreamGraceActiveRef.current = false;
        eventStreamGraceTimerRef.current = null;
        eventStreamGraceDueAtRef.current = null;
        closeEvents("grace_end");
      } catch {
        // Keep the stream alive while state cannot be verified.
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;
        eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
        eventStreamGraceDueAtRef.current = Date.now() + PROMPT_SETTLE_POLL_MS;
      }
    };

    eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), EVENT_STREAM_IDLE_GRACE_MS);
  }, [adoptRunStartedAt, cancelEventStreamGrace, closeEvents, syncLiveModel]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId = promptRunIdRef.current) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (promptRunIdRef.current !== runId) return;
    const readSeqBefore = sessionReadSeqRef.current;
    if (sid) invalidateSessionReads(sid);
    try {
      if (sid) await loadSession(sid);
    } finally {
      if (promptRunIdRef.current !== runId) return;
      // The server is idle: an unconfirmed send of this run either is in the
      // read just made or never arrived.
      if (sid) settleUnconfirmedSend(sid, runId, readSeqBefore);
      const promptWasPending = rpcPromptPendingRef.current;
      const agentWasActive = sdkAgentActiveRef.current;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      optimisticUserMessageKeyRef.current = null;
      const wasRunning = settleUiStage();
      if (promptWasPending) {
        notifyPromptStage(runId);
      } else if (agentWasActive && wasRunning) {
        onAgentEnd?.({ aborted: false });
      }
      if (sid) scheduleEventStreamClose(sid);
    }
  }, [loadSession, notifyPromptStage, onAgentEnd, scheduleEventStreamClose, settleUiStage, settleUnconfirmedSend]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();
    while (agentRunningRef.current && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(agentStatusUrl(sid));
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          const state = data.state;
          syncLiveModel(state);
          if (!data.running || !state || !stateIsActive(state)) {
            await finishPromptWithoutStream(sid, runId);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream, syncLiveModel]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(agentStatusUrl(sid));
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        syncLiveModel(data.state);
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setAborting(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession, syncLiveModel]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same settlement path used by non-streaming prompts.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (sessionIdRef.current !== sid) return;
    // Snapshot the local verdict before the round trip: a late reply must be judged
    // against the view that requested it, not one a user action changed meanwhile.
    const locallyRunning = agentRunningRef.current;
    const runId = promptRunIdRef.current;
    const usageRequestId = ++contextUsageRequestIdRef.current;
    try {
      const res = await fetch(agentStatusUrl(sid));
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it. On the idle probe there is
      // no run of ours in flight, so a changed local run id is not a conflict.
      if (sessionIdRef.current !== sid || (locallyRunning && promptRunIdRef.current !== runId)) return;
      const state = data.state;
      applyLiveUsage(state, sid, runId, usageRequestId);
      syncLiveModel(state);
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      setIsCompacting(state?.isCompacting ?? false);
      // Parked-compaction mirror (lib/compact-queue): the run-scoped guard above drops stale
      // usage snapshots; the flag mirror here is idempotent and only mirrors server truth.
      if (state?.compactQueued === true) setCompactQueued(true);
      else if (!compactPostingRef.current) setCompactQueued(false);
      applyQueuedSnapshot(state?.queuedMessages);
      // Absent ≠ empty: handle-backed get_state carries no pendingRecovery (its list is the
      // sidecar read), and `?? []` here used to dismiss a genuinely orphaned recovery list.
      if (state?.pendingRecovery !== undefined) setPendingRecovery(state.pendingRecovery ?? []);
      setQueueTrash(state?.queueTrash ?? []);
      setAutoCompactionEnabled(state?.autoCompactionEnabled ?? true);
      // Fork: authoritative busy criteria — isRunning covers busy states beyond
      // isStreaming (compaction aborts, queued dispatch); stateIsActive falls
      // back to the raw flags when older servers lack the field.
      const busy = data.running && !!state && stateIsActive(state);
      if (!locallyRunning) {
        // Reverse direction: the view settled early (agent_settled ahead of the
        // real teardown, a connected frame sampled mid-gap, a queue/retry
        // continuation with no new frame reaching this tab) while the server is
        // genuinely busy. Adopt that run instead of leaving the composer idle.
        if (busy && state) {
          sdkAgentActiveRef.current = Boolean(state.isStreaming);
          rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
          agentRunningRef.current = true;
          adoptRunStartedAt(state.runStartedAt);
          setAgentRunning(true);
          // Adopt the run through runStatePhase: the state's authoritative runningTools
          // snapshot (fork-new) repairs a stream that went half-dead while backgrounded,
          // and a replay that already landed keeps its tool list (no hard waiting_model
          // overwrite). Compaction stays its own branch (runStatePhase is phase-only).
          setAgentPhase((prev) => (state.isCompacting ? { kind: "compacting" } : runStatePhase(prev, Boolean(state.isStreaming), state.runningTools)));
          dispatchStream({ type: "resume" });
          void maintainEventsConnected(sid);
          if (!state.isStreaming && state.isPromptRunning) void waitForPromptSettlement(sid);
        }
        return;
      }
      if (busy) {
        sdkAgentActiveRef.current = Boolean(state.isStreaming);
        rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
        return;
      }
      if (!agentRunningRef.current) return;
      if (state) {
        applyExtensionDisplays(state);
        // The poll leaves the prompt out: read the one the run ended with once, as agent_end does.
        fetch(apiUrl(`/api/agent/${encodeURIComponent(sid)}`))
          .then((r) => r.ok ? r.json() : null)
          .then((d: { state?: AgentStateResponse } | null) => {
            if (!d || !sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
            if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
          })
          .catch(() => {});
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [adoptRunStartedAt, applyExtensionDisplays, applyLiveUsage, applyQueuedSnapshot, dispatchStream, finishPromptWithoutStream, maintainEventsConnected, syncLiveModel, waitForPromptSettlement]);

  // Recovery net for missed SSE events: while the agent is running, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back. (The opposite direction — a run the
  // server has and this view does not — is frame-driven; see below.)
  useEffect(() => {
    if (!agentRunning) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      // Skip ticks in background tabs: SSE is the primary channel and returning to the foreground / network
      // recovery already triggers immediate reconciliation; periodic polling of hidden pages is pure waste
      // (each response carries the full state).
      if (document.visibilityState !== "visible") return;
      if (!sid) return;
      // Smart throttling: skip this round while the SSE channel is active (business events + 30s heartbeats keep
      // arriving, so the activity stamp stays fresh) — events ride the primary channel and reconciliation only
      // backstops dropped events, so 15s polling is unnecessary. Only silence beyond the max interval (consecutive
      // heartbeat loss / half-open dead link — a reliable verdict) or a connection error (onTrouble zeroed the
      // stamp + immediate reconcile) actually hits the server; a zero activity stamp (connection never established /
      // first tick) keeps the baseline frequency.
      // This throttle belongs to the running→idle direction only; the idle→busy direction is
      // driven by the running-set frame (see the subscription below), never by this ticker.
      if (Date.now() - lastSseActivityRef.current < SSE_ACTIVITY_IDLE_RECONCILE_MS) return;
      lastReconcileAtRef.current = Date.now();
      void reconcileAgentState(sid);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    // 网络恢复是"可靠判定"时刻（连接刚重建）：绕过 SSE 活跃节流，立即对账——
    // 否则节流窗口内的 online 事件被吞，未确认发送的恢复会被拖到下个轮询。
    const onOnline = () => {
      const sid = sessionIdRef.current;
      if (document.visibilityState !== "visible") return;
      if (!sid) return;
      lastReconcileAtRef.current = Date.now();
      void reconcileAgentState(sid);
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [agentRunning, reconcileAgentState]);

  // The idle→busy direction of reconciliation is event-driven, not polled: the server's
  // running-set frame is its authoritative "this session is running" statement. A run that
  // starts while this view has already settled (a queued follow-up continuation, an error
  // retry, a run resumed from recovery or a schedule) changes the set, so the frame arrives
  // here and the view adopts it. Zero timers: no ticker runs while idle.
  useEffect(() => {
    return subscribeRunningEvents((kind, data) => {
      if (kind !== "message" || !data) return;
      if (!Array.isArray(data.runningSessionIds)) return;
      const sid = sessionIdRef.current;
      if (!sid || agentRunningRef.current) return;
      if (!data.runningSessionIds.includes(sid)) return;
      void reconcileAgentState(sid);
    });
  }, [reconcileAgentState]);

  // The connection layer's onTrouble needs the latest reconcileAgentState (its closure is created once during render).
  reconcileNowRef.current = () => {
    const sid = sessionIdRef.current;
    if (sid) void reconcileAgentState(sid);
  };

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  useEffect(() => {
    isCompactingRef.current = isCompacting;
  }, [isCompacting]);

  // Alias/placeholder id → canonical id migration (single write entry): update sessionIdRef + dispatch
  // canonicalized (AppShell migrates the selected id/URL in place; the sessions dock immediately drops the old
  // id's draft row). Consumed via three paths: session_backend_ready (one-shot rebind event), the connected
  // frame's canonicalSessionId (streams that connect/reconnect after missing the rebind — the norm across SSE
  // maintenance gaps / post-restart reconnects), and the agent_end state poll (backstop when both earlier paths
  // are missed). The server still serves the old id via dual registration, so migration never interrupts the stream.
  const canonicalizeSessionId = useCallback((canonicalId: unknown): void => {
    if (typeof canonicalId !== "string" || !canonicalId) return;
    const currentSid = sessionIdRef.current;
    if (!currentSid || canonicalId === currentSid) return;
    sessionIdRef.current = canonicalId;
    try { onSessionIdCanonicalizedRef.current?.(currentSid, canonicalId); } catch { /* callback errors must not block the event stream */ }
  }, []);

  /**
   * A message an extension posted while idle: the branch's newest entries (a
   * tail read) appended after the loaded window, so the pages the reader loaded
   * above stay. A read that does not reach back to the window's last entry, or a
   * window holding messages no entry backs, takes the full read.
   */
  const idleMessageReadWanted = useCallback((sid: string) => (
    sessionHookMountedRef.current && sessionIdRef.current === sid && !agentRunningRef.current
  ), []);
  // The leaf an append moved the view to. activeLeafId stays the last full
  // read's, as the tree the navigator finds it in does; /clone copies this one
  // while the view still ends with that append and no read moved the leaf.
  const appendedLeafRef = useRef<{ base: string | null; lastEntryId: string; leafId: string } | null>(null);
  // A `!` command's record a tail read found before the command's own read.
  const idleReadAfterBashRef = useRef<string | null>(null);
  const readIdleMessages = useCallback(async (sid: string) => {
    // `tail` counts user and assistant entries: 1 reads from the newest of them to the leaf.
    const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", tail: "1" });
    const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { context, leafId } = await res.json() as { context: SessionData["context"]; leafId?: string | null };
    // A run started meanwhile shows its own messages, and its end reads them all.
    if (!idleMessageReadWanted(sid)) return;
    // The window as it is now: a read that landed meanwhile started after the
    // message, so nothing follows its last entry then.
    const anchor = entryIdsRef.current.at(-1);
    const anchorMessage = messagesRef.current.at(-1);
    const added = anchor !== undefined && messagesRef.current.length === entryIdsRef.current.length
      ? entriesAfter(anchor, { messages: context.messages, entryIds: context.entryIds ?? [] })
      : null;
    if (!added) {
      await loadSession(sid);
      return;
    }
    if (added.entryIds.length === 0) return;
    // A `!` command's record ahead of the command's own read would show beside its
    // pending card: that read shows it, and this one comes again after the command.
    if (bashRunningRef.current && added.messages.some((message) => message.role === "bashExecution")) {
      idleReadAfterBashRef.current = sid;
      return;
    }
    // The refs move with the state: a read landing before the render appends after these.
    entryIdsRef.current = [...entryIdsRef.current, ...added.entryIds];
    messagesRef.current = [...messagesRef.current, ...added.messages];
    setEntryIds((prev) => (prev.at(-1) === anchor ? [...prev, ...added.entryIds] : prev));
    setMessages((prev) => (prev.at(-1) === anchorMessage ? [...prev, ...added.messages] : prev));
    if (leafId) appendedLeafRef.current = { base: activeLeafIdRef.current, lastEntryId: added.entryIds.at(-1)!, leafId };
    // The cached view covers them too, or the unmount drops it (snapshotCoversLoadedEntries()).
    // Its revision stays the old one, so coming back still reads the session.
    const snapshot = getSessionViewSnapshot(sid);
    if (snapshot) setSessionViewSnapshot({ ...snapshot, loadedEntryIds: [...snapshot.loadedEntryIds, ...added.entryIds] });
  }, [idleMessageReadWanted, loadSession]);
  const readIdleMessagesRef = useRef(readIdleMessages);
  readIdleMessagesRef.current = readIdleMessages;
  const idleMessageReadsRef = useRef<((sid: string) => void) | null>(null);
  idleMessageReadsRef.current ??= createIdleMessageReads({
    pendingReads: (sid) => [loadFlightsRef.current.get(sid), loadFlightsRef.current.get(`force:${sid}`)],
    read: (sid) => readIdleMessagesRef.current(sid),
    wanted: idleMessageReadWanted,
    onError: (error) => console.error("Failed to read a message sent while idle:", error),
  });

  const handleAgentEvent = useCallback((event: AgentEvent) => {
        if (endedSessionRef.current) return;
    if (AGENT_ACTIVITY_EVENT_TYPES.has(event.type)) lastAgentActivityRef.current = Date.now();
    // Subagent lifecycle signal: broadcast to the extension client (Fleet panel refresh + sidebar tree refresh).
    // Sources: subagent tool execution (delegation start) + upstream subagent-* custom messages (background start/finish notices).
    try {
      const t = event.type;
      if (t === "tool_execution_start" && (event as { toolName?: string }).toolName === "subagent") {
        window.dispatchEvent(new CustomEvent("aiti-subagents:activity", { detail: { phase: "spawn" } }));
      } else if (t === "message_end") {
        const m = (event as { message?: { role?: string; customType?: string } }).message;
        const ct = m?.customType ?? "";
        if (m?.role === "custom" && typeof ct === "string" && ct.startsWith("subagent")) {
          window.dispatchEvent(new CustomEvent("aiti-subagents:activity", { detail: { phase: ct } }));
        }
      }
    } catch { /* broadcast failure must not affect the main flow */ }
    switch (event.type) {
      case "session_ended": {
        const sid = sessionIdRef.current;
        if (!sid || event.sessionId !== sid) return;
        // The owner leaves the session (a fresh composer, or the tab closes) and this view
        // unmounts; until then nothing reconnects, which would start the runtime again.
        endedSessionRef.current = sid;
        cancelEventStreamGrace();
        closeEvents();
        deleteSessionViewSnapshot(sid);
        onSessionEnded?.(sid);
        return;
      }
      case "connected": {
        dispatchStream({ type: "end" });
        // The server resolved the alias/placeholder id to the rebound handle (canonicalSessionId ≠ requested id):
        // migrate immediately — later events on this stream are delivered as usual (same server handle), and the
        // next maintain uses the canonical id.
        canonicalizeSessionId((event as { canonicalSessionId?: unknown }).canonicalSessionId);
        extensionUiConnected(Array.isArray(event.pendingExtensionUiIds) ? event.pendingExtensionUiIds : undefined);
        // The replay that follows brings each running call's start with its elapsed time.
        setToolClocks(endedToolClocks);
        // isRunning = the server's authoritative busy flag (same criteria as the sidebar running set): covers busy
        // states such as manual compaction where isStreaming=false — trusting isStreaming alone would keep showing
        // idle after reconnects / fresh page opens.
        const streamActive = event.isStreaming === true;
        const runActive = streamActive || (event as { isRunning?: boolean }).isRunning === true;
        if (runActive) {
          cancelEventStreamGrace();
          sdkAgentActiveRef.current = streamActive;
          agentRunningRef.current = true;
          // Soft: the authoritative origin arrives with the state read right after
          // (get_state.runStartedAt); a hard now-fallback here would squat the slot.
          adoptRunStartedAt(undefined, { soft: true });
          setAgentRunning(true);
          setAgentPhase(streamActive ? { kind: "waiting_model" } : { kind: "compacting" });
        } else if (
          event.isStreaming === false
          && (event as { isRunning?: boolean }).isRunning === false
          && agentRunningRef.current
          // Idle-correction guard (2026-09-14): while a prompt has been sent but not yet acknowledged / an
          // optimistic bubble is unconsumed, the server's isRunning=false is the normal "backend has not accepted
          // the prompt yet" window (pi forks a child process with a slow cold start; for spawn sessions the
          // connected frame from ensureEventsConnected arrives before the prompt). Settling here would wrongly
          // clear agentRunning → "running" not shown long after send; the optimistic bubble would also be appended
          // twice at message_end once optimisticUserMessageKeyRef is cleared.
          // Guard: a pending prompt / unconsumed optimistic bubble locally → skip the correction and let
          // agent_start take over naturally; reconnects of genuinely idle sessions still correct normally.
          && !rpcPromptPendingRef.current
          && !optimisticUserMessageKeyRef.current
        ) {
          // Server-authoritative idle while the local UI still shows "running": correct a lost agent_settled /
          // compaction_end on (re)connect (the settlement frame was missed during an SSE disconnect window → the
          // running state would freeze until the next refresh).
          sdkAgentActiveRef.current = false;
          rpcPromptPendingRef.current = false;
          optimisticUserMessageKeyRef.current = null;
          setIsCompacting(false);
          bashRunningRef.current = false;
          setBashRunning(false);
          settleUiStage();
        }
        // Resync after frames lost in a disconnect window: connected means (re)connected, and queue_update frames
        // may have been lost meanwhile (extension hot reload / nginx jitter / wake from sleep) — unconditionally
        // fetch one queue snapshot; the rev guard guarantees in-flight late frames cannot roll back this result
        // (local pi sessions have no rev, equivalent to the old behavior).
        {
          const connectedSid = sessionIdRef.current;
          if (connectedSid) {
            void fetch(apiUrl(`/api/agent/${encodeURIComponent(connectedSid)}?light=1`))
              .then((r) => (r.ok ? r.json() : null))
              .then((d: { state?: AgentStateResponse } | null) => {
                if (d?.state && sessionIdRef.current === connectedSid) {
                  applyQueuedSnapshot(d.state.queuedMessages);
                  // Reconnect snapshot also carries the parked-compaction flag
                  // (lib/compact-queue) — restore the pending indicator after a reload.
                  if (d.state.compactQueued === true) setCompactQueued(true);
                  else if (!compactPostingRef.current) setCompactQueued(false);
                }
              })
              .catch(() => { /* reconnect snapshot failure is non-blocking: the 15s reconcile backstops */ });
          }
        }
        // Opening the stream is what resumes an idle-reaped session, so the
        // mount's state read may have found no runtime and no usage to show.
        if (sessionIdRef.current) void refreshContextUsage(sessionIdRef.current);
        break;
      }
      case "session_backend_dead": {
        // The spawn/attach backend child process exited (crash / killed / explicit dispose). The frontend must
        // settle agentRunning — otherwise "running" hangs forever (observed: after a pi-forked child exited, the UI
        // kept showing running while the server had long gone idle). loadSession refreshes the session's true state.
        const wasRunning = settleUiStage();
        const sid = sessionIdRef.current;
        if (sid) {
          invalidateSessionReads(sid);
          void loadSession(sid);
        }
        if (wasRunning) onAgentEnd?.({ aborted: true });
        break;
      }
      case "session_backend_ready": {
        // External backend lazy-init rebinds the real composite id (zcode:new-* → zcode:sess_*, already dual-
        // registered server-side via putHandleAt): migrate the selected id + URL in real time on rebind (the
        // in-place migration does not bump sessionKey, so an in-flight chat/SSE stays up), and dispatch the
        // canonicalized event so the sessions dock immediately drops the placeholder id's draft row — otherwise the
        // duplicate row for the same session only converges after the pendingDrafts 10min TTL or the next
        // loadSession canonicalization.
        canonicalizeSessionId(event.id);
        break;
      }
      case "agent_start":
        // An adopted/reconnected backend announces readiness with agent_start even though
        // no turn is running (qoder ACP replay after a wrapper attach). Treating it as a
        // real run start showed "Waiting for model…" for minutes with nothing running
        // (observed 1m01s, 2026-11-23): keep the stream open but claim no run.
        if ((event as { resumed?: unknown }).resumed === true) {
          cancelEventStreamGrace();
          break;
        }
        markPromptLanded();
        cancelEventStreamGrace();
        sdkAgentActiveRef.current = true;
        agentRunningRef.current = true;
        // Adopt the earliest origin for this run — an SSE reconnect replays the buffered agent_start (mandatory
        // after a new session's rebind), and an unconditional reset would zero the elapsed timer mid-run; settled
        // already set it to null, so the next run naturally starts fresh.
        adoptRunStartedAt();
        setAgentRunning(true);
        setAgentPhase({ kind: "waiting_model" });
        // A new/continued run starts: the previous turn's settling chip (agent_end) is over.
        setSettling(false);
        // A retry's wait is over once its run starts, as pi's TUI shows it: the
        // successful auto_retry_end comes only with the retry's first complete
        // reply, which can stream for minutes.
        setRetryInfo(null);
        dispatchStream({ type: "start" });
        break;
      case "model_select": {
        // External backend model awareness: when the handle detects a model change (CLI switch / fallback / init
        // report) it broadcasts pi's native ModelSelectEvent shape
        // {model:{id,provider}, previousModel?, source} — echoed immediately, not waiting for the post-agent_end
        // loadSession. When it matches a pending next-turn switch target, the "applies next turn" hint is cleared too.
        const ms = (event as { model?: { id?: unknown; provider?: unknown } }).model;
        if (
          ms && typeof ms.id === "string" && ms.id && typeof ms.provider === "string" && ms.provider
          && sessionIdRef.current
        ) {
          setCurrentModelOverride({ provider: ms.provider, modelId: ms.id });
          setModelSwitchPending((pending) =>
            pending && pending.provider === ms.provider && pending.modelId === ms.id ? null : pending);
        }
        break;
      }
      case "agent_end":
        // Clear "stopping" as soon as the current turn ends (naturally or via user stop) — do not wait for the
        // agent to be fully idle. After an abort, queued follow-ups immediately send agent_start (agentRunning
        // re-set to true); waiting for sessionBusy to go false would keep "stopping" stuck until the queue drains
        // (root cause of that bug).
        setAborting(false);
        // One logical prompt can emit multiple agent_end events before retrying,
        // compacting, or continuing messages queued by extension handlers.
        // Keep the stream open until prompt_done/agent_settled and the idle grace.
        if (!agentRunningRef.current) break;
        setAgentPhase(null);
        setRetryInfo(null);
        // The final message is fully rendered (agent_end = run messages complete) but the SDK settle
        // teardown (compaction projection on big sessions / extension settle hooks) can take seconds to
        // minutes before agent_settled arrives — during that window the server side legitimately still
        // counts the session as running. Show a non-spinning "wrapping up" chip instead of the running
        // pulse, and nudge an immediate reconcile so a fast teardown clears it at once.
        setSettling(true);
        reconcileNowRef.current?.();
        dispatchStream({ type: "end" });
        if (sessionIdRef.current) {
          const sid = sessionIdRef.current;
          invalidateSessionReads(sid);
          const runId = promptRunIdRef.current;
          const usageRequestId = ++contextUsageRequestIdRef.current;
          loadSession(sid);
          fetch(apiUrl(`/api/agent/${encodeURIComponent(sid)}`))
            .then((r) => r.ok ? r.json() : null)
            .then((d: { state?: AgentStateResponse } | null) => {
              if (!d || !sessionHookMountedRef.current || sessionIdRef.current !== sid || promptRunIdRef.current !== runId) return;
              // Backstop alias/placeholder id migration: state.sessionId is the backend handle's canonical id —
              // tabs that missed both the connected frame (canonicalSessionId) and the rebind event converge here.
              canonicalizeSessionId(d.state?.sessionId);
              // External backends such as spawn have no prompt_done event: after agent_end, align rpcPromptPending
              // with the server-authoritative isPromptRunning so a stale true doesn't block the immediately
              // following agent_settled settlement (root cause of pi fork "reply finished but still shows running",
              // 2026-09-14).
              if (d.state?.isPromptRunning !== undefined) {
                rpcPromptPendingRef.current = Boolean(d.state.isPromptRunning);
              }
              syncLiveModel(d.state);
              applyLiveUsage(d.state, sid, runId, usageRequestId);
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
              applyExtensionDisplays(d.state);
              // Aborted turns can leave messages queued in pi (delivered with the
              // next turn); dead wrapper (no state) means the queue is gone.
              applyQueuedSnapshot(d.state?.queuedMessages);
              // Same presence guard as reconcileAgentState: a backend that does not report
              // pendingRecovery must not wipe the sidecar-derived list.
              if (d.state?.pendingRecovery !== undefined) setPendingRecovery(d.state.pendingRecovery ?? []);
              setQueueTrash(d.state?.queueTrash ?? []);
            })
            .catch(() => {});
        }
        break;
      case "agent_settled": {
        const agentWasActive = sdkAgentActiveRef.current;
        sdkAgentActiveRef.current = false;
        runStartedAtRef.current = null;
        // agentRunningRef also counts as valid running evidence: external backends (zcode etc.) emit agent_start
        // upon acceptance, the page's event stream attaches after that frame, and on connected replay isStreaming
        // is still false → sdkAgentActive stays false, but the send path already optimistically set agentRunningRef
        // — settled must still finish normally, otherwise the spinner hangs forever (observed 2026-09-10: zcode
        // stop/natural end both stuck on "waiting for model").
        if ((!agentWasActive && !agentRunningRef.current) || rpcPromptPendingRef.current) {
          // Guard backstop (2026-09-14): external backends such as spawn have no prompt_done event →
          // rpcPromptPending may be stuck at true, and agent_settled is a one-shot event — if the guard blocks it
          // and no later trigger arrives, the frontend never settles (observed with pi fork "reply finished but
          // still shows running"). Verify the server's authoritative isPromptRunning in the background: if idle,
          // clear the stale flag and run the settlement; if a prompt is genuinely still running (true multi-turn),
          // respect the guard.
          const settledSid = sessionIdRef.current;
          if (settledSid && rpcPromptPendingRef.current && agentRunningRef.current) {
            void fetch(apiUrl(`/api/agent/${encodeURIComponent(settledSid)}`))
              .then((r) => r.json())
              .then((d: { state?: AgentStateResponse }) => {
                if (d.state?.isPromptRunning) return;
                if (!rpcPromptPendingRef.current || !agentRunningRef.current) return;
                rpcPromptPendingRef.current = false;
                const wasRunning = settleUiStage();
                // Every qoder/spawn turn settles here (they emit no agent_start / prompt_done):
                // this read must not join one started before the run ended — its snapshot
                // lacks the run's last messages and would replace them until a reopen.
                invalidateSessionReads(settledSid);
                void loadSession(settledSid);
                if (wasRunning) onAgentEnd?.({ aborted: false });
              })
              .catch(() => {});
          }
          break;
        }

        const sid = sessionIdRef.current;
        // Backend session: fetch this run's usage
        if (sid && backendSource && sessionCapabilities?.getUsage) {
          void sendAgentCommand(sid, { type: "get_usage" })
            .then((r) => {
              const d = r as { usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number } };
              if (d?.usage) setBackendUsage(d.usage);
            })
            .catch(() => {});
        }
        const wasRunning = settleUiStage();
        setIsCompacting(false);
        // The backend died: a parked compaction cannot outlive its wrapper (the registry
        // drops it) — clear the local pending indicator to match.
        setCompactQueued(false);
        if (sid) {
          // agent_end already let go of the older reads, and the read it started
          // came after the end: only with none since does one predate it.
          if (sessionReadSeqRef.current === readsBeforeRunEndRef.current) invalidateSessionReads(sid);
          void loadSession(sid);
          scheduleEventStreamClose(sid);
        }
        if (wasRunning) {
          onAgentEnd?.({ aborted: event.aborted === true, ...(event.subagentsActive === true ? { subagentsActive: true } : {}) });
        }
        break;
      }
      case "prompt_done":
        {
          markPromptLanded();
          const runId = promptRunIdRef.current;
          const promptWasPending = rpcPromptPendingRef.current;
          rpcPromptPendingRef.current = false;
          optimisticUserMessageKeyRef.current = null;
          const firstNotification = notifyPromptStage(runId, event.aborted === true, event.subagentsActive === true);
          if (!promptWasPending && !firstNotification) break;

          const sid = sessionIdRef.current;
          if (sid) void loadSession(sid);
          // An extension-injected agent may already have started before the
          // command's prompt_done. Keep that active stage visible and let its
          // agent_settled event perform the next completion transition.
          if (!sdkAgentActiveRef.current) {
            settleUiStage();
            if (sid) scheduleEventStreamClose(sid);
          }
        }
        break;
      case "prompt_error":
        addNotice({ type: "error", message: event.errorMessage || "Command failed" });
        break;
      case "extension_error":
        addNotice({
          type: "error",
          message: extensionErrorMessage(event.extensionPath, event.error || "Extension command failed"),
        });
        break;
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current) break;
        // Transcript system messages (prompt and tool loadout) are filtered
        // server-side; keep them out of the chat should one arrive.
        if (isSystemMessageEvent(event)) break;
        if (event.type === "message_start") {
          const msg = event.message as AgentMessage | undefined;
          if (msg?.role === "user") break;
          if (msg?.role === "assistant" && "content" in msg) {
            dispatchStream({ type: "snapshot", message: msg });
            if (msg.content.length > 0) setAgentPhase(null);
          } else {
            setAgentPhase(null);
          }
        } else {
          const delta = event.assistantMessageEvent as ClientAssistantMessageEvent | undefined;
          if (delta) {
            enqueueDelta(delta);
          }
        }
        // Streamed output arrived (upstream onStreamOutput): the transcript follows it at
        // the tail when a consumer passes the callback; the fork's own step-follow below is
        // effect-driven and runs regardless.
        onStreamOutput?.();
        // Step-follow triggering is handled uniformly by the useEffect [streamState] → scheduleFollowStep below
        // (passive effect, reads layout for free after paint; at most once per frame after delta-batch coalescing).
        // No rAF rect read here anymore: rAF runs before the render pipeline, and React's delta-batch commit may
        // not have landed in the DOM yet, so a stale layout gets read → step to an outdated position → jitter in
        // place (observed).
        break;
      }
      case "user_message_entry": {
        // The entry pi appended for the user message_end just before (#1746).
        const delivered = deliveredUserMessageRef.current;
        deliveredUserMessageRef.current = null;
        setLiveUserEntryIds((ids) => withLiveUserEntryId(ids, delivered, event));
        break;
      }
      case "message_end": {
        // Same late-event guard: after reconcile finished this run,
        // loadSession already loaded this message from the session file —
        // appending it again would duplicate it.
        if (!agentRunningRef.current) {
          // An extension's sendMessage({ display: true }) while idle (a timer, a
          // watcher): pi appends it to the session before this event, so a session
          // read (the live wrapper's SessionManager) shows it, as pi's TUI prints it at once.
          const idle = event.message;
          if (idle.role === "custom" && !isHiddenCustomMessage(idle) && sessionIdRef.current) {
            idleMessageReadsRef.current?.(sessionIdRef.current);
          }
          break;
        }
        if (isSystemMessageEvent(event)) break;
        const completed = event.message;
        if (completed.role === "user") {
          // Delivered steering/follow-up messages surface here as user
          // messages. The run's initial prompt also emits one, but handleSend
          // already appended it optimistically. Consume only the still-adjacent
          // optimistic bubble; later same-text queue deliveries must render.
          const delivered = normalizeToolCalls(completed);
          const deliveredKey = userMessageKey(delivered);
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          const optimisticBubble = optimisticUserMessageRef.current;
          const bubble = optimisticKey === deliveredKey ? optimisticBubble : null;
          if (bubble) optimisticBubblePendingRef.current = false;
          deliveredUserMessageRef.current = { timestamp: delivered.timestamp, messages: bubble ? [bubble, delivered] : [delivered] };
          // While the run's own bubble waits, a delivered user message is its prompt.
          if (optimisticKey) markPromptLanded();
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (optimisticKey && last?.role === "user" && userMessageKey(last) === optimisticKey) {
              return optimisticKey === deliveredKey
                ? prev
                : [...prev.slice(0, -1), delivered];
            }
            // Idempotent backstop: optimisticKey may have been cleared early — by the connected-frame idle
            // correction on a new session's first send (the SSE connected frame arrives before the prompt, server
            // isRunning=false → the settlement branch clears the key) and by settlement paths such as
            // finishPromptWithoutStream. The bubble still waits at the list tail then: it is the bubble for this
            // delivery — skip outright, never append a second identical user message. Identity, not text: a
            // steer sent later may repeat the same words and is its own message (#1746).
            if (!optimisticKey && optimisticBubblePendingRef.current && last !== undefined && last === optimisticBubble) {
              optimisticBubblePendingRef.current = false;
              return prev;
            }
            return [...prev, delivered];
          });
        } else if (completed) {
          // If this assistant reply was actually produced by the model the user
          // switched to mid-run, the switch has now taken effect — clear the
          // "applies next turn" hint. (The assistant message carries the real
          // model/provider that generated it.)
          if (completed.role === "assistant") {
            const msgModel = (completed as unknown as { model?: string; provider?: string }).model;
            const msgProvider = (completed as unknown as { model?: string; provider?: string }).provider;
            if (msgModel && msgProvider) {
              setModelSwitchPending((prev) =>
                prev && prev.modelId === msgModel && prev.provider === msgProvider
                  ? null
                  : prev,
              );
            }
          }
          // pi's notices.* (#1265): the wrapper sends them beside the message.
          const notices = event.transcriptNotices;
          setMessages((prev) => [...prev, withTranscriptNotices(normalizeToolCalls(completed), notices)]);
          if (completed.role === "toolResult") {
            const callId = (completed as ToolResultMessage).toolCallId;
            setToolClocks((prev) => withoutToolClock(prev, callId));
            setActiveToolResults((prev) => {
              if (!prev.has(callId)) return prev;
              const next = new Map(prev);
              next.delete(callId);
              return next;
            });
          }
          if (completed.role === "assistant") {
            const sid = sessionIdRef.current;
            if (sid) void refreshContextUsage(sid);
          }
        }
        dispatchStream({ type: "end" });
        setAgentPhase({ kind: "waiting_model" });
        break;
      }
      case "tool_execution_start": {
        // A call a tool made itself (a codemode script's) belongs to its
        // parent's card; listed here it would show as a top-level running tool,
        // and a call cut off by its script can end after the parent did.
        if (isNestedToolExecutionEvent(event)) break;
        const id = event.toolCallId;
        const name = event.toolName;
        const startedAt = performance.now();
        setToolClocks((prev) => applyToolClockEvent(prev, event, startedAt, Date.now()));
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name });
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        if (isNestedToolExecutionEvent(event)) break;
        const id = event.toolCallId;
        const name = event.toolName;
        const partialResult = event.partialResult as Partial<ToolResultMessage> | undefined;
        const content = partialResult?.content;
        // Live output for shells; for codemode, the calls its script has made so far.
        if ((name === "bash" || name === "powershell" || name === CODEMODE_TOOL_NAME) && Array.isArray(content)) {
          setActiveToolResults((prev) => {
            const next = new Map(prev);
            next.set(id, {
              role: "toolResult",
              toolCallId: id,
              toolName: name,
              content,
              isError: partialResult?.isError,
              details: partialResult?.details,
            });
            return next;
          });
        }
        const progress = name === CODEMODE_TOOL_NAME
          ? getCodemodeProgress(event.partialResult)
          : getToolExecutionProgress(event.partialResult);
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          const existing = tools.find((tool) => tool.id === id);
          const updated = {
            id,
            name: name || existing?.name || "tool",
            progress: progress ?? existing?.progress,
          };
          return {
            kind: "running_tools",
            tools: [...tools.filter((tool) => tool.id !== id), updated],
          };
        });
        break;
      }
      case "tool_execution_end": {
        if (isNestedToolExecutionEvent(event)) break;
        const id = event.toolCallId;
        onToolEnd?.(event.toolName);
        const endedAt = performance.now();
        setToolClocks((prev) => applyToolClockEvent(prev, event, endedAt));
        const result = toolResultFromExecutionEnd(event);
        setActiveToolResults((prev) => {
          if (!result && !prev.has(id)) return prev;
          const next = new Map(prev);
          if (result) next.set(id, result);
          else next.delete(id);
          return next;
        });
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "queue_update": {
        // rev guard: late/duplicate frames (reconcile races, SSE replays) must not roll back applied state;
        // no rev (local pi session) keeps the original behavior. rev/attachment flags are fork server
        // extensions to pi's queue_update — read through a cast, upstream's member doesn't carry them.
        const qRev = (event as { rev?: unknown }).rev;
        if (typeof qRev === "number") {
          if (qRev <= queueRevRef.current) break;
          queueRevRef.current = qRev;
        }
        markPromptLanded();
        setQueuedMessages((prev) => {
          const steering = [...((event.steering as string[] | undefined) ?? [])];
          const followUp = [...((event.followUp as string[] | undefined) ?? [])];
          // Authoritative attachment flags ride on the frame since the server-side
          // enrichment (text-only before): prefer them when length-aligned; the stale-
          // state alignment remains the fallback for older backends that report text only.
          const eventSteerFlags = (event as { steeringHasImages?: boolean[] }).steeringHasImages;
          const eventFollowFlags = (event as { followUpHasImages?: boolean[] }).followUpHasImages;
          return {
            steering,
            followUp,
            steeringHasImages: eventSteerFlags && eventSteerFlags.length === steering.length
              ? eventSteerFlags.map(Boolean)
              : alignQueueAttachmentFlags(prev.steeringHasImages, steering.length),
            followUpHasImages: eventFollowFlags && eventFollowFlags.length === followUp.length
              ? eventFollowFlags.map(Boolean)
              : alignQueueAttachmentFlags(prev.followUpHasImages, followUp.length),
          };
        });
        break;
      }
      case "task_update":
        setSessionTasks(normalizeTasks(event.todos));
        break;
      case "auto_retry_start":
        setRetryInfo({ attempt: event.attempt, maxAttempts: event.maxAttempts, errorMessage: event.errorMessage });
        break;
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      // A compaction's or branch summary's summarizer call failed and waits to try
      // again, on the same retry budget as a turn: pi's TUI shows the error and the
      // countdown, here the retry banner does for the wait, as for a turn's retry.
      case "summarization_retry_scheduled":
        setRetryInfo({ attempt: event.attempt, maxAttempts: event.maxAttempts, errorMessage: event.errorMessage });
        break;
      case "summarization_retry_attempt_start":
      case "summarization_retry_finished":
        setRetryInfo(null);
        break;
      case "auto_compaction_start":
      case "compaction_start":
        setIsCompacting(true);
        setCompactError(null);
        setCompactResult(null);
        // A started compaction consumed the pending request — covers compactions the
        // server flushed from the park (lib/compact-queue) that this tab never POSTed.
        setCompactQueued(false);
        // Compaction is "busy" too: a manual compact aborts the current run first (agent_settled already settled
        // it); without setting this, the chat window shows idle during compaction (no Stop/running label),
        // inconsistent with the sidebar's running set.
        agentRunningRef.current = true;
        setAgentRunning(true);
        setAgentPhase({ kind: "compacting" });
        break;
      case "auto_compaction_end":
      case "compaction_end":
        setIsCompacting(false);
        // pi sends summarization_retry_finished first; a stream down for that
        // retry missed it, and its banner would stay above an idle composer.
        setRetryInfo(null);
        if (event.errorMessage) {
          setCompactError(event.errorMessage);
          setCompactResult(null);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, event.reason ?? "auto"));
          const sid = sessionIdRef.current;
          if (sid) {
            void loadSession(sid);
            // The context share drops now; the same turn's reply usage may still be
            // the pre-compaction one, so read the post-compaction state directly.
            void refreshContextUsage(sid);
          }
        }
        // Busy-state settlement: compaction ended and there is no active run / pending prompt (manual compaction
        // is outside the run loop and emits no agent_settled afterwards). Not settling would leave the running
        // state stuck forever; a queued follow-up's agent_start re-sets it if present. Not triggered on
        // auto_compaction_end while the run is still active.
        if (!sdkAgentActiveRef.current && !rpcPromptPendingRef.current) {
          settleUiStage();
        }
        break;
      case "bash_output": {
        // The wrapper's snapshot of a running `!` command's output tail.
        const output = event.output;
        if (!bashRunningRef.current || typeof output !== "string") break;
        // A slow stream may still carry the previous command's last snapshot.
        setPendingBash((pending) => (
          pending && !pending.result && pending.command === event.command ? { ...pending, liveOutput: output } : pending
        ));
        break;
      }
      case "editor_paste":
        if (typeof event.text === "string") chatInputRef?.current?.pasteText(stripAnsi(event.text));
        break;
      case "extension_footer":
        applyExtensionDisplays({ extensionFooter: event.lines });
        break;
      case "extension_header":
        applyExtensionDisplays({ extensionHeader: event.lines });
        break;
      case "extension_ui_request":
                handleExtensionUiRequest(event);
        break;
      case "permission_mode_changed":
        // The agent's own account of the mode in effect. Never optimistic on the local side:
        // a switch request only moves this state when the backend echoes it here (or a
        // get_state read reports it), so the dropdown label cannot lie about what runs.
        if (typeof event.mode === "string" && event.mode) setPermissionMode(event.mode);
        if (Array.isArray(event.modes)) applyPermissionSurface({ permissionModes: event.modes as AgentStateResponse["permissionModes"] });
        break;
      case "interaction_request":
        // Interaction primitives (zcode plan approval / question asking; one at a time, later arrivals overwrite the older pending one)
        setInteractionRequest({
          requestId: String(event.requestId ?? ""),
          // tool_auth (CC-family tool authorization, e.g. qoder/EnterPlanMode) is a first-class kind —
          // it keeps its name so the cards render the tool-auth title; "permission" is the
          // legacy alias for the same thing and maps onto it instead of degrading to generic.
          kind: event.kind === "plan_approval" || event.kind === "ask_user" || event.kind === "tool_auth"
            || event.kind === "open_url" || event.kind === "generic"
            ? event.kind
            : "generic",
          toolName: typeof event.toolName === "string" ? event.toolName : undefined,
          prompt: typeof event.prompt === "string" ? event.prompt : undefined,
          plan: typeof event.plan === "string" ? event.plan : undefined,
          url: typeof event.url === "string" ? event.url : undefined,
          launchUrl: typeof event.launchUrl === "string" ? event.launchUrl : undefined,
          questions: Array.isArray(event.questions)
            ? (event.questions as Array<Record<string, unknown>>).flatMap((q) => {
              if (!q || typeof q.question !== "string") return [];
              return [{
                header: typeof q.header === "string" ? q.header : undefined,
                question: q.question,
                multiSelect: q.multiSelect === true,
                options: Array.isArray(q.options)
                  ? (q.options as Array<Record<string, unknown>>).flatMap((o) =>
                    o && typeof o.label === "string" ? [{ label: o.label, description: typeof o.description === "string" ? o.description : undefined }] : [])
                  : [],
              }];
            })
            : undefined,
          input: event.input,
        });
        break;
      case "interaction_expired":
        // Invalidated in sync (the backend already resolved/cleaned it up, or the turn settled); clear the card if it is the one currently shown
        setInteractionRequest((current) => current?.requestId === String(event.requestId ?? "") ? null : current);
        break;
      case "provider_runtime_headers_request":
        // start-plan captcha bridge (zcode plan channel): one at a time, later arrivals overwrite
        setProviderHeadersRequest({
          requestId: String(event.requestId ?? ""),
          providerId: String(event.providerId ?? ""),
          ...(typeof event.modelRef === "string" ? { modelRef: event.modelRef } : {}),
          reason: event.reason === "captcha-retry" ? "captcha-retry" : "model-request",
          captchaConfig: (event.captchaConfig && typeof event.captchaConfig === "object"
            ? {
              sceneId: String((event.captchaConfig as Record<string, unknown>).sceneId ?? ""),
              prefix: String((event.captchaConfig as Record<string, unknown>).prefix ?? ""),
              region: String((event.captchaConfig as Record<string, unknown>).region ?? "cn"),
            }
            : { sceneId: "", prefix: "", region: "cn" }),
        });
        break;
      case "provider_headers_expired":
        setProviderHeadersRequest((current) => current?.requestId === String(event.requestId ?? "") ? null : current);
        break;
      case "extension_ui_closed":
        removeExtensionDialog(event.id);
        break;
    }
  }, [addNotice, adoptRunStartedAt, applyExtensionDisplays, applyLiveUsage, applyPermissionSurface, applyQueuedSnapshot, canonicalizeSessionId, cancelEventStreamGrace, dispatchStream, enqueueDelta, extensionUiConnected, handleExtensionUiRequest, loadSession, markPromptLanded, notifyPromptStage, onAgentEnd, onSessionEnded, onToolEnd, chatInputRef, onStreamOutput, refreshContextUsage, removeExtensionDialog, scheduleEventStreamClose, settleUiStage, syncLiveModel, backendSource, closeEvents, sessionCapabilities?.getUsage, t]);
  handleAgentEventRef.current = handleAgentEvent;

  const respondToInteraction = useCallback(async (requestId: string, answer: {
    action: "accept" | "decline";
    answers?: Record<string, string | string[]>;
    message?: string;
    optionId?: string;
  }): Promise<boolean> => {
    if (interactionRespondingRef.current) return false;
    interactionRespondingRef.current = true;
    try {
      await sendAgentCommand(sessionIdRef.current ?? session?.id ?? "", {
        type: "respond_interaction",
        requestId,
        action: answer.action,
        ...(answer.answers ? { answers: answer.answers } : {}),
        ...(answer.message ? { message: answer.message } : {}),
        ...(answer.optionId ? { optionId: answer.optionId } : {}),
      });
      // Clear the card locally right away (other clients sync via the interaction_expired broadcast frame)
      setInteractionRequest((current) => current?.requestId === requestId ? null : current);
      return true;
    } catch (e) {
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      return false;
    } finally {
      interactionRespondingRef.current = false;
    }
  }, [sessionIdRef, session?.id, addNotice]);

  /**
   * Answer the start-plan captcha request (respond_provider_headers command →
   * zcode handle.respondProviderHeaders): success carries captchaVerifyParam;
   * cancel/failure carries cancel/error. Clears the card locally right away
   * (other clients sync via the expired frame).
   */
  const respondToProviderHeaders = useCallback(async (requestId: string, answer: {
    captchaVerifyParam?: string;
    region?: string;
    error?: string;
    cancel?: boolean;
  }): Promise<boolean> => {
    try {
      await sendAgentCommand(sessionIdRef.current ?? session?.id ?? "", {
        type: "respond_provider_headers",
        requestId,
        ...(answer.captchaVerifyParam ? { captchaVerifyParam: answer.captchaVerifyParam } : {}),
        ...(answer.region ? { region: answer.region } : {}),
        ...(answer.error ? { error: answer.error } : {}),
        ...(answer.cancel ? { cancel: true } : {}),
      });
      setProviderHeadersRequest((current) => current?.requestId === requestId ? null : current);
      return true;
    } catch (e) {
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }, [sessionIdRef, session?.id, addNotice]);

  const switchPermissionMode = useCallback(async (mode: string): Promise<boolean> => {
    const sid = sessionIdRef.current ?? session?.id;
    if (!sid) return false;
    // Dormant session: remember the choice (same key the restore path reads) and
    // apply it on the next real start instead of spawning an agent now.
    if (deferControlCommand(sid, { type: "set_permission_mode", mode })) {
      setPermissionMode(mode);
      try { window.localStorage.setItem(`pi:permission-mode:${sid}`, mode); } catch { /* storage disabled */ }
      return true;
    }
    try {
      // The backend answers with its own verdict: qoder/zcode reject ids their CLI does not
      // declare and return { success: false } instead of throwing. Trusting the transport
      // alone (old behavior) reported every rejected switch as a success and left the UI
      // showing a mode that never took effect.
      const result = await sendAgentCommand<{ success?: boolean }>(sid, { type: "set_permission_mode", mode });
      if (result && result.success === false) {
        addNotice({ type: "error", message: t("session.permissionModeRejected", { mode }) });
        return false;
      }
      // Remember the user's explicit choice so reopening the session after a backend restart
      // (where the CLI starts from its own default again) does not silently undo it.
      try { window.localStorage.setItem(`pi:permission-mode:${sid}`, mode); } catch { /* storage disabled */ }
      // The label follows the backend's echo (permission_mode_changed / next get_state), not
      // this request: several backends apply the new mode on their next turn (oneshot/spawn
      // -arg backends), so an optimistic write here would be a lie until then.
      return true;
    } catch (e) {
      console.error("Failed to switch permission mode:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }, [addNotice, deferControlCommand, sessionIdRef, session?.id, t]);
  switchPermissionModeRef.current = switchPermissionMode;

  /**
   * Unified view of session requests (routing data source for the
   * session-request-card slot; agent-capability UI de-coring plan §2.3): the
   * three protocol families are normalized into a single request (at most one
   * pending at any moment; "later arrivals overwrite" is already guaranteed by
   * each family's state). kind = the extension routing key
   * (interaction:<form> / permission / provider_headers).
   */
  /** Permission surface carried by the session-request cards (the "allow all in this
   *  session" / "switch mode" row reads it): absent when the backend declares no modes, so
   *  local pi sessions and undeclared agents render the card exactly as before. */
  const permissionSurface = useMemo<Pick<SessionRequestPayload, "permissionMode" | "permissionModes">>(
    () => (permissionModes.length
      ? { ...(permissionMode ? { permissionMode } : {}), permissionModes }
      : {}),
    [permissionMode, permissionModes],
  );

  const sessionRequest = useMemo<SessionRequestPayload | null>(() => {
    if (interactionRequest) {
      return {
        requestId: interactionRequest.requestId,
        kind: `interaction:${interactionRequest.kind}`,
        family: "interaction",
        capability: "respondInteraction",
        toolName: interactionRequest.toolName,
        prompt: interactionRequest.prompt,
        plan: interactionRequest.plan,
        url: interactionRequest.url,
        launchUrl: interactionRequest.launchUrl,
        questions: interactionRequest.questions,
        input: interactionRequest.input,
        ...permissionSurface,
      };
    }
    if (providerHeadersRequest) {
      return {
        requestId: providerHeadersRequest.requestId,
        kind: "provider_headers",
        family: "provider_headers",
        capability: "respondProviderHeaders",
        providerId: providerHeadersRequest.providerId,
        modelRef: providerHeadersRequest.modelRef,
        reason: providerHeadersRequest.reason,
        captchaConfig: providerHeadersRequest.captchaConfig,
      };
    }
    return null;
  }, [interactionRequest, providerHeadersRequest, permissionSurface]);

  /**
   * Unified answer dispatch (shared entry for the extension card and the
   * host's fallback card): routes to the matching protocol command based on
   * the currently pending family. A requestId that does not match the current
   * family (expired/racy) → idempotently returns false.
   */
  const respondToSessionRequest = useCallback(async (requestId: string, answer: SessionRequestAnswer): Promise<boolean> => {
    const pending = (interactionRequest?.requestId === requestId && interactionRequest)
      || (providerHeadersRequest?.requestId === requestId && providerHeadersRequest)
      || null;
    // "switch_mode" answers nothing: it only moves the session's permission mode and the card
    // stays up with its label following permission_mode_changed. Intercepted before every
    // respond* helper on purpose — respondToInteraction takes a single-flight lock and clears
    // the card on success, so routing a switch through it would silently dismiss the request
    // the user is looking at.
    if (answer.action === "switch_mode") {
      if (!answer.permissionMode) return false;
      // A stale request id (already answered elsewhere / expired) must not switch anything.
      if (!pending) return false;
      return switchPermissionMode(answer.permissionMode);
    }
    // "accept (or decline) under a mode": switch first, then answer. The answer step is only
    // reached once the switch was accepted by the backend, so "allow all in this session"
    // cannot leave the request pending against a mode that never took effect. A request the
    // CLI resolved on its own meanwhile is not a failure: the switch is what the user asked
    // for, and the card is gone anyway.
    if (answer.permissionMode) {
      const switched = await switchPermissionMode(answer.permissionMode);
      if (!switched) return false;
      if (!pending) return true;
    }
    if (interactionRequest && interactionRequest.requestId === requestId) {
      return respondToInteraction(requestId, { action: answer.action === "decline" ? "decline" : "accept", answers: answer.answers, message: answer.message, optionId: answer.optionId });
    }
    if (providerHeadersRequest && providerHeadersRequest.requestId === requestId) {
      if (answer.error) return respondToProviderHeaders(requestId, { error: answer.error });
      if (answer.action === "decline") return respondToProviderHeaders(requestId, { cancel: true });
      return respondToProviderHeaders(requestId, answer.captchaVerifyParam
        ? { captchaVerifyParam: answer.captchaVerifyParam, ...(answer.region ? { region: answer.region } : {}) }
        : { cancel: true });
    }
    return false;
  }, [interactionRequest, providerHeadersRequest, respondToInteraction, respondToProviderHeaders, switchPermissionMode]);

  const handleSend = useCallback(async (message: string, images?: AttachedImage[], files?: AttachedFile[]) => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return;
    const isBashCommand = !images?.length && trimmedMessage.startsWith("!");
    // A `!` command may run beside a run, as in pi's TUI; one at a time.
    if (bashRunningRef.current || (agentRunningRef.current && !isBashCommand)) {
      // pi's TUI says why a second command waits.
      if (bashRunningRef.current && isBashCommand) addNotice({ type: "warning", message: translate("chat.bashAlreadyRunning") });
      restoreSubmission(message, images, composerDraftKey);
      return;
    }
    if (editEntryId) {
      // Navigate and prompt are two RPCs: a prompt rejected after navigating
      // keeps the new leaf until the server can apply both atomically.
      const entryId = editEntryId;
      setEdit(null);
      if (!(await handleNavigateRef.current?.(entryId))) {
        setEdit(entryId);
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
    }
    const isSlashCommandPrompt = !images?.length && trimmedMessage.startsWith("/");

    // ── /relay <target-id> <message> ────────────────────────────────────────
    // Agent-to-agent relay: deliver the message to the target live session,
    // collect the reply, and inject it into the current conversation.
    if (trimmedMessage.startsWith("/relay ")) {
      const rest = trimmedMessage.slice(7);
      const spaceIdx = rest.indexOf(" ");
      const targetId = spaceIdx > 0 ? rest.slice(0, spaceIdx) : "";
      const relayMsg = spaceIdx > 0 ? rest.slice(spaceIdx + 1).trim() : "";
      if (!targetId || !relayMsg) {
        addNotice({ type: "error", message: t("session.relayUsage") });
        return;
      }

      // Show the user message + relay status
      const relayUserMsg: AgentMessage = { role: "user", content: trimmedMessage, timestamp: Date.now() };
      setMessages((prev) => [...prev, relayUserMsg]);
      setAgentRunning(true);
      dispatchStream({ type: "start" });

      void (async () => {
        try {
          const res = await fetch(apiUrl("/api/relay"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ to: targetId, message: relayMsg }),
          });
          const d = await res.json() as { ok?: boolean; reply?: string; error?: string };
          if (d.ok && d.reply) {
            setMessages((prev) => [...prev, {
              role: "assistant" as const,
              content: [{ type: "text" as const, text: `[relay → ${targetId}] ${d.reply}` }],
              model: "relay",
              provider: "relay",
            } as AgentMessage]);
          } else {
            addNotice({ type: "error", message: `Relay failed: ${d.error ?? "unknown"}` });
          }
        } catch (e) {
          addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
        } finally {
          setAgentRunning(false);
          dispatchStream({ type: "end" });
        }
      })();
      return;
    }

    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) {
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      await executeBashRef.current?.(bashCmd, isExcluded);
      return;
    }

    // New-session delayed send: replace the immediate send with an aiti-ai-schedule task (single or recurring).
    const delayed = isNew ? newSessionDelayedSendRef.current ?? null : null;
    if (delayed && newSessionCwd && !isSlashCommandPrompt) {
      const delayedAt = delayed.at;
      // Yield once so ChatInput's post-submit clearInput runs before any draft restore.
      await Promise.resolve();
      if (delayedAt <= Date.now()) {
        addNotice({ type: "error", message: translate("chat.delayedSendExpired") });
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      const selectedBackend = newSessionBackendRef.current;
      if (files?.length && (!selectedBackend || selectedBackend === "local")) {
        addNotice({ type: "error", message: translate("chat.delayedSendFilesUnsupported") });
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      try {
        const prepared = await runNewSessionPreparers(newSessionPreparersRef.current, newSessionCwd);
        const selectedModel = newSessionModel;
        const snippet = trimmedMessage.replace(/\s+/g, " ").slice(0, 48);
        // Recurring sends get their own prefix so the task list distinguishes a one-shot
        // delayed send from a repeating schedule.
        const planNameKey = delayed.repeat.type === "once"
          ? "chat.delayedSendPlanName"
          : "chat.delayedSendPlanNameRepeat";
        const payload = buildDelayedSendPlanPayload({
          name: translate(planNameKey, { text: snippet }),
          message,
          at: delayedAt,
          repeat: delayed.repeat,
          cwd: prepared.cwd,
          model: selectedModel ? `${selectedModel.provider}/${selectedModel.modelId}` : null,
          backend: selectedBackend ?? null,
          detach: newSessionDetachRef.current,
          images: images?.map(({ data, mimeType }) => ({ data, mimeType })),
          files: files?.map(({ data, mimeType, filename }) => ({ data, mimeType, filename })),
        });
        const res = await fetch(apiUrl("/api/extensions/aiti-ai-schedule/plans"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const result = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
        if (!res.ok || !result?.ok) throw new Error(result?.error || `HTTP ${res.status}`);
        onNewSessionDelayedConsumedRef.current?.();
        const recurring = delayed.repeat.type !== "once";
        // The confirmation lives next to the composer (the top-right notice shelf was too
        // easy to miss) and names both the send time and where to manage the task.
        onNewSessionDelayedScheduledRef.current?.({ at: delayedAt, recurring });
      } catch (e) {
        addNotice({
          type: "error",
          message: translate("chat.delayedSendFailed", { error: e instanceof Error ? e.message : String(e) }),
        });
        restoreSubmission(message, images, composerDraftKey);
      }
      return;
    }

    // Compaction is in progress: pi rejects prompts until it finishes. Queue
    // the message as a follow-up (no optimistic chat bubble — it lives in the
    // queue panel) and it is delivered automatically once compaction
    // completes. Slash extension commands are still executed immediately.
    if (isCompactingRef.current) {
      const sid = sessionIdRef.current;
      if (!sid) return;
      // Open SSE first so the queue_update (and the flush-run events after
      // compaction) reach us; best-effort if the stream cannot connect.
      try {
        await ensureEventsConnected(sid);
      } catch {
        // The command below still queues the message.
      }
      const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
      try {
        await sendAgentCommand(sid, {
          type: "prompt",
          message: trimmedMessage,
          streamingBehavior: "followUp",
          ...(piImages?.length ? { images: piImages } : {}),
        });
      } catch (e) {
        console.error("Failed to queue prompt during compaction:", e);
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const promptRunId = promptRunIdRef.current + 1;
    cancelEventStreamGrace();
    rpcPromptPendingRef.current = true;

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg: AgentMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
    };
    // What the view holds before the bubble: its last saved entry, and the same
    // text already sent since (the run messages the stream added), for #1432.
    const userKey = userMessageKey(userMsg);
    const savedViewIds = entryIdsRef.current;
    const lastEntryIdAtSend = savedViewIds.at(-1) ?? null;
    const sameTextAfterSend = countUserMessages(messagesRef.current.slice(savedViewIds.length), userKey);
    setMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageKeyRef.current = userKey;
    optimisticUserMessageRef.current = userMsg;
    optimisticBubblePendingRef.current = true;
    promptRunIdRef.current = promptRunId;
    agentRunningRef.current = true;
    // ??=: steer/follow-up sends during a run must not reset this run's elapsed-time origin (on an idle new run the ref is null and a fresh origin starts as usual)
    runStartedAtRef.current ??= Date.now();
    setAgentRunning(true);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
    dispatchStream({ type: "start" });
    // Prompt anchor (fork's own system) + upstream's transcript anchor callback: both fire.
    pendingScrollToUserRef.current = true;
    setPromptAnchorActive(true);
    onPromptSent?.();

    // A queued prompt (parked behind compaction, or queued into a run) is not a
    // sent message yet: the queue rows show it, and the transcript shows it when
    // the flush delivers it. Drop the optimistic bubble for it.
    const dropOptimisticUserMessage = () => {
      setMessages((prev) => {
        const index = prev.lastIndexOf(userMsg);
        return index === -1 ? prev : [...prev.slice(0, index), ...prev.slice(index + 1)];
      });
      optimisticUserMessageKeyRef.current = null;
      optimisticUserMessageRef.current = null;
      optimisticBubblePendingRef.current = false;
    };
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    let sentSessionId: string | null = null;
    let promptRequestStarted = false;

    try {
      if (isNew && newSessionCwd) {
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        const sid = existingSid ?? await ensureNewSession();

        if (!sid) throw new Error("Unable to create a session for the prompt");
        // Picks made while the session was dormant apply before the first prompt,
        // so the turn runs with them (set_tools may hand back a rebuilt id).
        const activeSid = await flushPendingControls(sid);
        sentSessionId = activeSid;
        if (selectedModel) {
          setPendingModel(selectedModel);
          if (existingSid) {
            await sendAgentCommand(activeSid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId });
          }
        }
        // Switching sessions unmounts this composer and closes its stream. The
        // prompt still goes out, so the new session runs and gets its sidebar
        // row instead of losing the submitted text (#1146).
        if (sessionHookMountedRef.current) {
          await ensureEventsConnected(activeSid).catch((error) => {
            if (sessionHookMountedRef.current) throw error;
          });
        }
        promptRequestStarted = true;
        const queuedAck = await sendAgentCommand<{ queued?: boolean }>(activeSid, {
          type: "prompt",
          message,
          ...(piImages?.length ? { images: piImages } : {}),
          ...(files?.length ? { files: files.map((f) => ({ data: f.data, mimeType: f.mimeType, filename: f.filename })) } : {}),
        });
        if (queuedAck?.queued) dropOptimisticUserMessage();
        promoteNewSession(1, message);
      } else if (session) {
        const activeSid = await flushPendingControls(session.id);
        sentSessionId = activeSid;
        await ensureEventsConnected(activeSid);
        promptRequestStarted = true;
        const queuedAck = await sendAgentCommand<{ queued?: boolean }>(activeSid, {
          type: "prompt",
          message,
          ...(piImages?.length ? { images: piImages } : {}),
          ...(files?.length ? { files: files.map((f) => ({ data: f.data, mimeType: f.mimeType, filename: f.filename })) } : {}),
        });
        if (queuedAck?.queued) dropOptimisticUserMessage();
      } else {
        throw new Error("No active session for the prompt");
      }
      setPromptMissingCwd(null);
      if (isSlashCommandPrompt && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
    } catch (e) {
      console.error("Failed to send message:", e);
      const definitivelyRejected = !promptRequestStarted || isPromptRejectedError(e);
      // A transport/proxy failure after dispatch is ambiguous: the server may
      // have accepted the prompt before the response was lost. Keep SSE alive
      // and the bubble until server state confirms the run is idle; the text
      // goes back only if the server never got it (settleUnconfirmedSend).
      // Nothing is sent again (#1432).
      if (!definitivelyRejected && sentSessionId) {
        if (landedPromptRunIdRef.current !== promptRunId) {
          unconfirmedSendRef.current = {
            runId: promptRunId,
            sid: sentSessionId,
            message,
            images,
            draftKey: composerDraftKey,
            parkedDraftKey: isNew && newSessionCwd ? parkedNewSessionDraftKey(newSessionCwd) : null,
            lastEntryIdAtSend,
            sameTextAfterSend,
            bubble: userMsg,
            key: userKey,
            command: isSlashCommandPrompt,
          };
          if (!sessionHookMountedRef.current) releaseUnconfirmedSend();
        }
        void waitForPromptSettlement(sentSessionId, promptRunId);
        return;
      }
      rpcPromptPendingRef.current = false;
      setMessages((prev) => withoutMessage(prev, userMsg));
      // A folder that no longer exists never reached the model: the composer's
      // banner names it (translated) instead of the server's English notice.
      if (e instanceof AgentCommandError && e.missingCwd) setPromptMissingCwd(e.missingCwd);
      else addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      restoreSubmission(message, images, composerDraftKey);
      optimisticUserMessageKeyRef.current = null;
      // Rejection only describes this submission. Another tab or an event we
      // missed may still have a real run active for the same session, so keep
      // its SSE connection until server state says the wrapper is idle.
      if (sentSessionId) {
        void reconcileAgentState(sentSessionId);
        return;
      }
      agentRunningRef.current = false;
      closeEvents("send_failed");
      setAgentRunning(false);
      setAgentPhase(null);
      dispatchStream({ type: "end" });
    }
  }, [isNew, newSessionCwd, newSessionModel, session, ensureNewSession, ensureEventsConnected, flushPendingControls, promoteNewSession, waitForPromptSettlement, addNotice, releaseUnconfirmedSend, cancelEventStreamGrace, closeEvents, composerDraftKey, dispatchStream, reconcileAgentState, restoreSubmission, editEntryId, setEdit, translate, setPendingModel, onPromptSent, t]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    const startedAt = Date.now();
    setPendingBash({ command, excludeFromContext, startedAt });
    setBashRunning(true);
    let deferred: PendingBash | null = null;
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error("Unable to create a session for the shell command");
      // A `user_bash` handler's dialog (ctx.ui.confirm…) reaches the page only
      // through the stream, which a fresh composer has not opened yet. The
      // output streams through it too; without one it comes at the end.
      await ensureEventsConnected(sid).catch(() => {});
      const result = await sendAgentCommand<PendingBash["result"]>(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      if (agentRunningRef.current && result) {
        // pi writes it once the run ends; the card shows the output until then.
        deferred = { command, excludeFromContext, startedAt, result };
        // Only a read started after this one may take the card away.
        deferredBashReadSeqRef.current = sessionReadSeqRef.current;
      } else {
        await loadSession(sid);
        promoteNewSession(1, inputText);
      }
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      // A handler's error showed already, as the runner's extension_error.
      if (!(e instanceof AgentCommandError && e.code === EXTENSION_REPORTED_CODE)) {
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      }
      restoreSubmission(inputText, undefined, composerDraftKey);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(deferred);
      setBashRunning(false);
      // After bash finishes (including an abort via abort_bash), clear the "stopping" wait state if it is active.
      setAborting(false);
      const idleRead = idleReadAfterBashRef.current;
      idleReadAfterBashRef.current = null;
      if (idleRead) idleMessageReadsRef.current?.(idleRead);
    }
  }, [addNotice, composerDraftKey, ensureEventsConnected, ensureNewSession, loadSession, promoteNewSession, restoreSubmission, session]);
  executeBashRef.current = executeBash;

  // A `!` result held for the run's end (`PendingBash.result`): pi wrote it before the run
  // settled, so a read started now has it and the card goes (`afterRun`). A fresh read:
  // prompt_done and finishPromptWithoutStream() read before they settle, and any read
  // would join the one agent_end started while the run went on.
  const heldBashResult = pendingBash?.result;
  useEffect(() => {
    if (agentRunning || !heldBashResult) return;
    const sid = sessionIdRef.current;
    if (sid) void loadSession(sid, false, false, { force: true });
  }, [agentRunning, heldBashResult, loadSession]);


  /** Recall's and Stop's queued texts, and the images of prompts parked behind a compaction, back in the composer. */
  const restoreRecalledPrompts = useCallback((recalled: RecalledPrompts | null | undefined) => {
    const text = [...(recalled?.steering ?? []), ...(recalled?.followUp ?? [])].join("\n\n");
    if (recalled?.images?.length) restoreSubmission(text, recalled.images, composerDraftKey);
    else if (text) opts.chatInputRef?.current?.prependText(text);
  }, [composerDraftKey, opts.chatInputRef, restoreSubmission]);

  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    // Enter the "stopping" wait state on click (button turns into an hourglass + disabled, preventing double clicks).
    setAborting(true);
    // Beside a run, Stop stops the run first, as Esc does in pi's TUI; the command next.
    if (bashRunningRef.current && !agentRunningRef.current) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
      }
      return;
    }
    try {
      // Stop takes the queued messages back for the composer, as Esc does in pi's TUI,
      // with the prompts parked behind a compaction (and their images), as Recall does.
      const recalled = await sendAgentCommand<RecalledPrompts | null>(sid, { type: "abort" });
      // The server's queue_update only reaches us while SSE is connected; clear locally too.
      if (recalled) setQueuedMessages({ steering: [], followUp: [] });
      restoreRecalledPrompts(recalled);
    } catch (e) {
      console.error("Failed to abort:", e);
    }
  }, [restoreRecalledPrompts]);

  /**
   * Force-restart a session that looks stuck: stop the turn, stop the live process
   * (history kept), reopen the session with the recovery prompt. The page's running
   * state is reset first so the status line stops pulsing while the process goes, and
   * restored after the prompt — the new run's own events confirm it.
   */
  const handleRestartStuckSession = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return { ok: false as const, reason: "no_session" as const };

    agentRunningRef.current = false;
    sdkAgentActiveRef.current = false;
    rpcPromptPendingRef.current = false;
    runStartedAtRef.current = null;
    bashRunningRef.current = false;
    lastAgentActivityRef.current = Date.now();
    setAgentRunning(false);
    setAgentPhase(null);
    setIsCompacting(false);
    setSettling(false);
    dispatchStream({ type: "end" });

    const outcome = await restartStuckSession(sid, translate("chat.stallRestartMessage"), {
      abort: (id) => sendAgentCommand(id, { type: "abort" }),
      prompt: async (id, message) => {
        // Subscribe before prompting: the events endpoint waits for the new runtime and
        // attaches as soon as it exists, so the restarted run reaches this page.
        await ensureEventsConnected(id).catch((error) => {
          console.error("Failed to reopen the event stream during restart:", error);
        });
        return sendAgentCommand(id, { type: "prompt", message });
      },
    });

    if (outcome.ok) {
      agentRunningRef.current = true;
      runStartedAtRef.current = Date.now();
      lastAgentActivityRef.current = Date.now();
      setAgentRunning(true);
      setAgentPhase({ kind: "waiting_model" });
    }
    return outcome;
  }, [ensureEventsConnected, translate, dispatchStream]);

  /** `draft` is what the new session's composer starts with: the forked message, as pi's /fork leaves it in the editor. */
  const handleFork = useCallback(async (entryId: string, draft?: ChatDraft) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    // Note: forking a new session has nothing to do with ai-change disposal — it no longer goes through
    // runSessionForkGates. ai-change disposal/revert choices are only triggered by "edit from here" (see
    // ChatWindow.handleEditFromHereMark).
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: "fork",
        entryId,
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        if (draft) setDraft(newSessionId, draft);
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
      // Silent failures made "a fork rejected mid-run" look like a hang (unclickable button) — surface a notice.
      const msg = e instanceof Error ? e.message : String(e);
      addNotice({ type: "error", message: t("session.forkFailed", { error: msg }) });
    } finally {
      setForkingEntryId(null);
    }
  }, [addNotice, onSessionForked, t]);

  /**
   * The composer's Fork, executed on the HOST: copies the session's current branch
   * (full context) to a new pi session file next to it (POST /api/sessions/[id]/fork,
   * the sidebar's Fork engine). No AgentSession is started, attached or woken — an idle
   * source stays idle and a source held by another instance does not 409. Everything
   * after the copy (switch, draft delivery) is the caller's business.
   *
   * Returns the copy's id and catalogue row, or null when nothing was created (the
   * refusal/error notice has already been surfaced).
   */
  const forkSessionCopy = useCallback(async (): Promise<{ sessionId: string; session: SessionInfo } | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return null;
    try {
      const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sid)}/fork`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await res.json().catch(() => ({})) as {
        sessionId?: string;
        session?: SessionInfo;
        code?: string;
        error?: string;
      };
      if (!res.ok || !data.sessionId || !data.session) {
        const { key, params } = forkFailureMessage(data.code, data.error ?? `HTTP ${res.status}`);
        addNotice({ type: "error", message: translate(key, params) });
        return null;
      }
      return { sessionId: data.sessionId, session: data.session };
    } catch (e) {
      console.error("Fork session failed:", e);
      const msg = e instanceof Error ? e.message : String(e);
      addNotice({ type: "error", message: t("session.forkFailed", { error: msg }) });
      return null;
    }
  }, [addNotice, t, translate]);

  /**
   * pi's Fork for a session whose folder is gone (pi 1.5.2): the whole session
   * copied into `cwd`, a folder that exists (POST /api/sessions/[id]/fork
   * `{ cwd }`), then opened. The draft goes along, as the refused prompt was
   * given back to it. Resolves to an error to show, or null.
   */
  const forkIntoCwd = useCallback(async (cwd: string): Promise<string | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return translate("sidebar.forkNotFound");
    try {
      const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sid)}/fork`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd }),
      });
      const data = await res.json().catch(() => ({})) as { sessionId?: string; session?: SessionInfo; code?: string; error?: string };
      if (!res.ok || !data.sessionId || !data.session) {
        const { key, params } = forkFailureMessage(data.code, data.error ?? `HTTP ${res.status}`);
        return translate(key, params);
      }
      const input = opts.chatInputRef?.current as (ChatInputHandle & { rekeyDraft?: (from: string, to: string) => void }) | null;
      if (input?.rekeyDraft) input.rekeyDraft(sid, data.sessionId);
      else rekeyDraft(sid, data.sessionId);
      onSessionForked?.(data.sessionId, data.session);
      return null;
    } catch (e) {
      return translate("sidebar.forkFailed", { error: e instanceof Error ? e.message : String(e) });
    }
  }, [onSessionForked, opts.chatInputRef, translate]);
  const canForkMissingCwd = Boolean(missingCwd) && !isNew && Boolean(session?.id)
    && session?.relation?.kind !== "subagent" && session?.relation?.kind !== "side";

  const handleNavigate = useCallback(async (entryId: string): Promise<boolean> => {
    if (bashRunningRef.current) return false;
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean }>(sid, {
        type: "navigate_tree",
        targetId: entryId,
      });
      if (result?.cancelled || sessionIdRef.current !== sid) return false;
      await loadSession(sid);
      return sessionIdRef.current === sid;
    } catch (e) {
      console.error("Failed to navigate:", e);
      return false;
    }
  }, [loadSession]);
  handleNavigateRef.current = handleNavigate;

  /** Runs when "edit from here" is sent: first rewind the session to the branch point (first message → rebuild
   * from root), then send the edited message. The click-to-mark stage is purely frontend (prefill + highlight);
   * this is where it actually takes effect (nothing moves in place until sent).
   * @param targetId rewind target: normally the previous assistant message's entryId; for the first message, the
   * message's own entryId (parentId → root)
   * @param leafId  leaf loaded after the rewind (first message = null → empty history)
   * @param editEntryId the edited user message's own entryId (pi-shaped fork target; see the extFork branch) */
  const handleEditFromStartSend = useCallback(async (
    targetId: string,
    leafId: string | null,
    editEntryId: string,
    message: string,
    images?: AttachedImage[],
  ) => {
    const sid = sessionIdRef.current;
    if (sid) {
      // External backend fork semantics (zcode): there is no session tree to rewind, so use session/fork — the
      // handle rebinds to the forked child session and continues in place (reset), with the child's history =
      // everything before the branch point + zcode's own checkpoint file rollback. Empty leafId = rebuild from
      // root (editing the first message; the backend discards the old channel and creates a fresh session next
      // turn). navigate_tree only works on pi session trees; other external backends (no fork, no tree) hide the
      // button, so this is unreachable.
      const extFork = sessionCapabilities != null && !sessionCapabilities.navigateTree && !!sessionCapabilities.fork;
      if (extFork) {
        try {
          const r = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
            type: "fork",
            entryId: leafId ?? "",
            // pi-shaped backends fork BEFORE the edited user message (the branch-point entryId
            // above is the zcode-shaped contract and is ignored there — pi's fork would reject it).
            editEntryId,
            reset: true,
          });
          // Rebind-shaped fork (pi spawn, forkRebindHandoff): the record moved to a branched child session
          // (new id, new file on disk) — the old id would keep reading the stale pre-edit file. Hand the shell
          // over: switch the selection to the child and auto-send the edited message there.
          const newSid = r?.newSessionId;
          if (sessionCapabilities.forkRebindHandoff && newSid && newSid !== sid && onEditFromHereHandoff) {
            onEditFromHereHandoff({ sessionId: newSid, message, images });
            return;
          }
          // zcode-shaped in-place reset: same record id, history rebuilt under the old key.
        } catch (e) {
          // Sending after a failed fork would append the message to the tail of the un-rewound full history (the
          // user believes it was rewound) — abort this send and notify; the pending mark and input are kept for a retry.
          console.error("Edit-from-here: fork failed:", e);
          addNotice({ type: "error", message: t("session.editHereFailed", { error: describeAgentCommandError(e) }) });
          return;
        }
        await loadContext(sid, null);
        await handleSend(message, images);
        return;
      }
      try {
        await sendAgentCommand(sid, { type: "navigate_tree", targetId });
      } catch (e) {
        // Sending after a failed rewind would post the message to the wrong branch (the user believes it was
        // rewound) — abort this send and notify; the pending mark and input are kept for a retry.
        console.error("Edit-from-here: navigate failed:", e);
        addNotice({ type: "error", message: t("session.editHereRollbackFailed") });
        return;
      }
      setActiveLeafId(leafId);
      await loadContext(sid, leafId);
    }
    await handleSend(message, images);
  }, [handleSend, loadContext, addNotice, sessionCapabilities, onEditFromHereHandoff, t]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    // pi refuses navigate_tree mid-run: it moves the one leaf the running agent
    // appends to. Switching only the view would render the live run under
    // another branch, so the switch waits for the run like the server does.
    if (bashRunningRef.current || agentRunningRef.current || isCompacting) return;
    // The branch shown already: nothing to switch. Since pi 1.8, navigating to the
    // leaf itself when it is a user or custom message moves the leaf to its parent,
    // as "Edit from here" means, which would drop that message from the context.
    if (leafId === activeLeafId) return;
    setActiveLeafId(leafId);
    const sid = sessionIdRef.current;
    if (!sid) return;
    await loadContext(sid, leafId);
    if (leafId) {
      sendAgentCommand(sid, { type: "navigate_tree", targetId: leafId }).catch(() => {});
    }
  }, [activeLeafId, isCompacting, loadContext]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (isNew) {
      const selectedModel = { provider, modelId };
      newSessionModelOverrideRef.current = selectedModel;
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      // The new model's automatic level, which a pick hides until it goes back to automatic.
      setDefaultThinkingLevel(
        asConcreteThinkingLevel(thinkingLevelPinsRef.current[`${provider}/${modelId}`]) ?? defaultThinkingLevelRef.current,
      );
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) return;
      // A session already started behind the composer gets the pick; otherwise it
      // rides into ensure_session with the first message (never spawn one here).
      if (deferControlCommand(sid, { type: "set_model", provider, modelId })) return;
      // A session already started behind the composer (a `/` menu, the System panel) runs the
      // level a start with these picks would: pi's set_model takes the new model's own level or
      // the default instead, while the composer still showed the pick (#1986).
      const stillShown = () => sessionHookMountedRef.current && sessionIdRef.current === sid
        && newSessionModelOverrideRef.current === selectedModel;
      try {
        await sendAgentCommand(sid, { type: "set_model", provider, modelId });
        if (!stillShown()) return;
        // Read once pi has switched: a level picked meanwhile may have reached it first.
        const startLevel = thinkingLevelOverrideRef.current
          ?? asConcreteThinkingLevel(thinkingLevelPinsRef.current[`${provider}/${modelId}`]);
        if (startLevel) {
          await sendAgentCommand(sid, { type: "set_thinking_level", level: startLevel });
        } else {
          // Without a pick or pin the composer shows the level pi took, as a start's answer does.
          const res = await fetch(agentStatusUrl(sid)).catch(() => null);
          const d = res?.ok ? await res.json().catch(() => null) as { state?: AgentStateResponse } | null : null;
          const level = asConcreteThinkingLevel(d?.state?.thinkingLevel);
          if (level && stillShown() && thinkingLevelOverrideRef.current === null) setDefaultThinkingLevel(level);
        }
      } catch (e) {
        console.error("Failed to set model:", e);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return;
    const target = { provider, modelId };
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    setCurrentModelOverride(target);
    setModelSwitching(true);
    // Dormant session: hold the pick until the next real start instead of
    // spawning a whole agent just to store a preference.
    if (deferControlCommand(sid, { type: "set_model", provider, modelId })) {
      modelSwitchPendingRef.current = false;
      setModelSwitching(false);
      return;
    }
    // A switch during a run applies from the run's next model request, as the
    // reasoning level does. Reading the file then would swap the run's messages
    // under the stream, so take the model and level from the live state; the
    // run's end reads the file.
    const midRun = agentRunningRef.current || bashRunningRef.current;
    const syncLiveState = async () => {
      const res = await fetch(agentStatusUrl(sid)).catch(() => null);
      const d = res?.ok ? await res.json().catch(() => null) as { state?: AgentStateResponse } | null : null;
      if (d?.state && sessionHookMountedRef.current && sessionIdRef.current === sid) syncLiveModel(d.state);
    };
    try {
      const selected = await sendAgentCommand<{ provider: string; id: string } | null>(sid, { type: "set_model", provider, modelId });
      // External backends answer a set_model with nothing (the handle applied it
      // and has no echo): keep the requested target instead of dereferencing
      // null. A pi runtime always echoes {provider,id}, so it keeps priority.
      setLiveModel(
        selected?.provider && selected?.id
          ? { provider: selected.provider, modelId: selected.id }
          : { provider, modelId },
      );
      setCurrentModelOverride({ provider, modelId });
      // Switching mid-run only takes effect next turn (the in-flight request
      // still uses the old model). Surface this so the user isn't confused by
      // the model name updating immediately. Switching back to the model the
      // current run is using cancels the pending switch instead.
      if (agentRunning) {
        const runModel = agentRunModelRef.current;
        if (runModel && runModel.provider === provider && runModel.modelId === modelId) {
          setModelSwitchPending(null);
        } else {
          setModelSwitchPending({ provider, modelId });
        }
      }
      modelSwitchPendingRef.current = false;
      if (midRun) {
        // [fork] the override stays set (the fork's pending-switch badge reads
        // it); the live-state sync below only refreshes the run's live model.
        await syncLiveState();
      } else {
        // Pi persists model_change synchronously. Reload the canonical session so
        // the model, thinking level, and active leaf all advance together.
        await loadSession(sid);
      }
    } catch (e) {
      console.error("Failed to set model:", e);
      modelSwitchPendingRef.current = false;
      setCurrentModelOverride(previousOverride);
      addNotice({
        type: "error",
        message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}`,
      });
      // A failed response can still follow a server-side write (for example, a
      // dropped connection), so let the server settle the displayed model.
      if (midRun) await syncLiveState();
      else await loadSession(sid, false, true);
    } finally {
      modelSwitchPendingRef.current = false;
      setModelSwitching(false);
    }
  }, [addNotice, agentRunning, currentModelOverride, deferControlCommand, isNew, loadSession, setDefaultThinkingLevel, setNewSessionModel, syncLiveModel]);

  const runCompactNow = useCallback(async (customInstructions?: string): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    setIsCompacting(true);
    setCompactError(null);
    setCompactResult(null);
    compactPostingRef.current = true;
    try {
      const result = await sendAgentCommand<CompactCommandResult & { queued?: boolean }>(sid, {
        type: "compact",
        queueIfBusy: true,
        ...(customInstructions ? { customInstructions } : {}),
      });
      if (result?.queued === true) {
        // The server parked the compaction (session was busy): lib/compact-queue
        // flushes it at idle and the compaction's own start/end events report the
        // run over the normal stream. Pending state, not an in-flight compaction
        // (the finally below already drops the optimistic spinner).
        setCompactQueued(true);
        return true;
      }
      setCompactResult(readCompactResult(result, "manual"));
      // No showLoading: flipping `loading` unmounts the whole chat (including
      // ChatInput) and silently discards the message the user is typing.
      // isCompacting already gives the in-flight feedback; refresh in place.
      if ((await loadSession(sid)).status === "loaded") promoteNewSession();
      // The compacted share is server truth now (a /compact prompt emits no usage
      // frame), so pull it instead of leaving the old % until the next reply.
      void refreshContextUsage(sid);
      return true;
    } catch (e) {
      setCompactError(e instanceof Error ? e.message : String(e));
      setCompactResult(null);
      return false;
    } finally {
      compactPostingRef.current = false;
      setIsCompacting(false);
    }
  }, [loadSession, promoteNewSession, refreshContextUsage]);

  const handleCompact = useCallback(async (customInstructions?: string): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid || isCompacting) return true;
    // One POST for both idle and running sessions: the server executes when idle
    // and parks the request when busy (lib/compact-queue), flushing it when the
    // session settles. The pending state is server-owned, so it survives page
    // reloads and session switches — the previous client-side queue lost both.
    return runCompactNow(customInstructions);
  }, [isCompacting, runCompactNow]);

  // The banner otherwise stays until the next compaction, e.g. "Nothing to compact".
  const dismissCompactError = useCallback(() => setCompactError(null), []);

  // Record the model the current run started with, then clear the "applies
  // next turn" hint once the agent finishes the run.
  useEffect(() => {
    if (agentRunning) {
      if (currentModel) {
        agentRunModelRef.current = { provider: currentModel.provider, modelId: currentModel.modelId };
      }
    } else {
      agentRunModelRef.current = null;
      setModelSwitchPending(null);
    }
    // Intentionally only reacts to agentRunning: currentModel may change mid-run
    // when the user switches, which must NOT overwrite the run's start model.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentRunning]);

  const cancelCompactQueue = useCallback(() => {
    const sid = sessionIdRef.current;
    setCompactQueued(false);
    // Server-owned park: cancel it there too (fire-and-forget — the button's
    // feedback is the local clear; the POST just makes the server agree).
    if (sid) void sendAgentCommand(sid, { type: "cancel_compact_queue" }).catch(() => {});
  }, []);

  /** /api/models response → component state (cache replay and network results share the same mapping). */
  const applyModelsResponse = useCallback((d: ModelsResponse) => {
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    setIsModelScopeActive(Boolean(d.isScoped));
    // The maps below replace the ones loadAllModels merged into: load that list again.
    setAllModelList(null);
    allModelsLoadRef.current = null;
    setModelThinkingLevels(d.thinkingLevels ?? {});
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    const displayDefaultModel = d.defaultModel
      ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
      : undefined;
    setNewSessionDefaultModel(displayDefaultModel
      ? { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id }
      : null);
    thinkingLevelPinsRef.current = d.thinkingLevelPins ?? {};
    defaultThinkingLevelRef.current = asConcreteThinkingLevel(d.defaultThinkingLevel);
    setSavedDefaultThinkingLevel(asConcreteThinkingLevel(d.savedDefaultThinkingLevel));
    if (isNew && !sessionIdRef.current) {
      // A picked model this folder does not offer (one carried over from the
      // composer this one replaced, or since scoped out) goes back to automatic.
      // An empty list offers nothing to compare with (a failed load answers
      // with one): the pick stays. An active scope does not wipe out an
      // intentionally selected unscoped model.
      const picked = newSessionModelOverrideRef.current;
      const kept = picked && (nextModelList.length === 0
        || Boolean(d.isScoped)
        || nextModelList.some((m) => m.provider === picked.provider && m.id === picked.modelId));
      if (picked && !kept) {
        newSessionModelOverrideRef.current = null;
        setNewSessionModel(null);
      }
      // The first listed model is not necessarily the runtime's automatic choice.
      // An `enabledModels` pattern may pin a thinking level (`anthropic/*:high`).
      // Like pi, apply it to the model a new session starts with.
      const startModel = kept ? picked : displayDefaultModel && { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id };
      const pinned = startModel && d.thinkingLevelPins?.[`${startModel.provider}/${startModel.modelId}`];
      if (thinkingLevelOverrideRef.current === null) {
        setDefaultThinkingLevel(
          asConcreteThinkingLevel(pinned) ?? defaultThinkingLevelRef.current,
        );
      }
    }
  }, [isNew, setDefaultThinkingLevel]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    // ── New-session page + backend selected: the model catalog comes from the provider's static listModels
    //    (available without a session).
    //    - models: non-empty array → show it (the backend owns the model universe from here on).
    //    - models: empty array → the provider answered but has nothing usable (CLI missing / not logged
    //      in / its background probe has not landed yet): keep a replayed cached catalog when there is
    //      one, otherwise show an empty picker with a hint instead of silently falling back to the pi
    //      list — the composer would otherwise advertise pi models that the chosen backend will never use.
    //    - models: null (no static catalog — the pi-family backends share pi's model universe) or network
    //      failure (with no cached replay) → fall back to the local list. (Forced refresh uses
    //      refreshModels' separate path: the route's &refresh=1; not coupled to this function.)
    //    A cached catalog (localStorage, slotted by provider type) is replayed synchronously first
    //    (stale-while-revalidate): the picker renders on first paint; the network result overwrites
    //    it on arrival and a non-empty answer rewrites the cache.
    const applyBackendCatalog = (raw: Array<{ id: string; provider: string; label?: string; hint?: string; note?: string; disabled?: boolean; badge?: { en: string; zh: string } }>) => {
      const list = raw.map((m) => ({ id: m.id, name: m.label ?? m.id, provider: m.provider, ...(m.hint ? { hint: m.hint } : {}), ...(m.note ? { note: m.note } : {}), ...(m.disabled ? { disabled: true } : {}), ...(m.badge ? { badge: m.badge } : {}) }));
      setModelList(list);
      setModelNames(Object.fromEntries(list.map((m) => [m.id, m.name])));
      setModelError(null);
      setModelScopeWarnings([]);
      setNewSessionDefaultModel({ provider: list[0].provider, modelId: list[0].id });
    };
    if (isNew && newSessionBackend && !sessionIdRef.current) {
      // Show-first (stale-while-revalidate, 2026-11-30): replay the per-backend localStorage
      // catalog synchronously so the picker renders on first paint instead of "loading" —
      // the round trip measures 0.6~5.8s over the public internet and the server may also
      // still be running its background availability probe. The network result below
      // overwrites the replay on arrival.
      const cachedBackendModels = readBackendModels(newSessionBackend);
      if (cachedBackendModels.length > 0) {
        applyBackendCatalog(cachedBackendModels);
      }
      try {
        const res = await fetch(
          apiUrl(`/api/session-backends?provider=${encodeURIComponent(newSessionBackend)}`),
          signal ? { signal } : undefined,
        );
        const d = await res.json() as { models?: Array<{ id: string; provider: string; label?: string; hint?: string; note?: string; disabled?: boolean; badge?: { en: string; zh: string } }> | null; refreshable?: boolean };
        setModelsRefreshable(Boolean(d.refreshable));
        if (Array.isArray(d.models)) {
          if (d.models.length > 0) {
            applyBackendCatalog(d.models);
            writeBackendModels(newSessionBackend, d.models);
            return;
          }
          // Provider answered with an empty catalog: not a pi-model situation — but a replayed
          // cache keeps showing while the server's background probe may still land (an empty
          // answer usually means "probe has not finished yet", not "no models"); show the empty
          // state only when nothing was replayed.
          if (cachedBackendModels.length === 0) {
            setModelList([]);
            setModelNames({});
            setModelError("No models available for this backend — check that its CLI is installed and logged in.");
            setModelScopeWarnings([]);
            setNewSessionDefaultModel(null);
          }
          return;
        }
        // models:null (no static catalog) → fall through to the local list below.
      } catch {
        // Network failure: a replayed cache keeps showing (falling through to the pi list
        // would advertise models the chosen backend will never use); without one, fall back
        // to the local list as before.
        if (cachedBackendModels.length > 0) return;
      }
    }
    // ── Backend sessions (attach/spawn/extension): the model list comes from the list_models capability, not the
    //    local /api/models. Switching reuses the existing set_model command (adapter mapping).
    //    pi-family sessions (no agent tag, or the "pi" spawn badge) share the HOST model universe: asking a
    //    cold session for list_models would spawn its agent process just to fill the picker. They use
    //    /api/models like native in-process sessions (scoped list + the picker's "all" switch).
    const backendCatalog = Boolean(session?.agent) && String(session?.agent ?? "").toLowerCase() !== "pi";
    if (!isNew && backendCatalog && sessionIdRef.current) {
      try {
        const d = await sendAgentCommand<{ models?: Array<{ id: string; provider: string; label?: string; hint?: string; note?: string; disabled?: boolean; badge?: { en: string; zh: string } }> }>(
          sessionIdRef.current,
          { type: "list_models" },
        );
        const list = (d.models ?? []).map((m) => ({ id: m.id, name: m.label ?? m.id, provider: m.provider, ...(m.hint ? { hint: m.hint } : {}), ...(m.note ? { note: m.note } : {}), ...(m.disabled ? { disabled: true } : {}), ...(m.badge ? { badge: m.badge } : {}) }));
        setModelList(list);
        setModelNames(Object.fromEntries(list.map((m) => [m.id, m.name])));
        setModelError(null);
        setModelScopeWarnings([]);
        return;
      } catch {
        // Backend does not support listModels → fall back to the local list (usually empty too, so the picker disables naturally)
      }
    }
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    // Replay the local cache first (stale-while-revalidate): on slow networks / cold starts, issuing and receiving
    // the request is often dragged out over seconds by the main thread and the network round trip; model names and
    // the default model should not wait for the network before showing. The network result overwrites on arrival;
    // on failure the cache stays visible (no more blank state).
    const cachedModels = readCachedModels<ModelsResponse>(modelCwd);
    if (cachedModels) applyModelsResponse(cachedModels);
    let d: ModelsResponse;
    try {
      // Coalesce load windows: concurrent/same-second duplicate mounts for the same cwd (StrictMode double
      // effects, session window remounts) share one POST; a caller's own abort only affects that caller's result
      // and does not tear down the shared request (the trigger's unmount must not fail another caller still
      // waiting for the model list).
      d = await fetchModelsShared(modelCwd);
      signal?.throwIfAborted();
    } catch (e) {
      if (!signal?.aborted && !(e instanceof DOMException && e.name === "AbortError")) {
        // A moved or deleted project folder is not a model problem (#1422).
        const missingCwd = (e as { missingCwd?: string | null }).missingCwd ?? null;
        setModelsMissingCwd(missingCwd);
        setModelError(missingCwd ? null : e instanceof Error ? e.message : String(e));
      }
      throw e;
    }
    // #1891 (upstream 0.21.0): the asked folder is gone and the list came from the repo its
    // worktree branched from — the route says so in the body; surface it instead of clearing.
    setModelsMissingCwd(typeof d.missingCwd === "string" && d.missingCwd ? d.missingCwd : null);
    applyModelsResponse(d);
    writeCachedModels(modelCwd, d);
  }, [isNew, newSessionCwd, session?.cwd, session?.agent, newSessionBackend, applyModelsResponse]);

  /**
   * Manually refresh the model catalog (new-session page + a selected backend
   * that supports refresh): the route's ?refresh=1 makes the provider's
   * refreshModels do a forced real probe. A 5s cooldown coalesces rapid
   * clicks; only the catalog is replaced and no local fallback is written
   * (refresh semantics); failures surface via notice and leave the current
   * list untouched.
   */
  const refreshModels = useCallback(async () => {
    if (!isNew || sessionIdRef.current || !newSessionBackend || modelsRefreshing) return;
    const now = Date.now();
    if (now - modelsRefreshAtRef.current < 5000) return;
    modelsRefreshAtRef.current = now;
    setModelsRefreshing(true);
    try {
      const res = await fetch(apiUrl(`/api/session-backends?provider=${encodeURIComponent(newSessionBackend)}&refresh=1`));
      const d = await res.json() as {
        models?: Array<{ id: string; provider: string; label?: string }> | null;
        refreshable?: boolean;
        error?: string;
      };
      if (!res.ok || !d.models || d.models.length === 0) {
        throw new Error(d.error || `HTTP ${res.status}`);
      }
      const list = d.models.map((m) => ({ id: m.id, name: m.label ?? m.id, provider: m.provider }));
      setModelList(list);
      setModelNames(Object.fromEntries(list.map((m) => [m.id, m.name])));
      setModelsRefreshable(Boolean(d.refreshable));
      setModelError(null);
      setModelScopeWarnings([]);
      setNewSessionDefaultModel({ provider: list[0].provider, modelId: list[0].id });
      // Authoritative answer (forced probe) → refresh the stale-while-revalidate cache too.
      writeBackendModels(newSessionBackend, d.models);
    } catch (e) {
      addNotice({ type: "error", message: t("session.modelRefreshFailed", { error: e instanceof Error ? e.message : String(e) }) });
    } finally {
      setModelsRefreshing(false);
    }
  }, [isNew, newSessionBackend, modelsRefreshing, addNotice, t]);

  /**
   * Pull fresh session stats (incl. contextUsage) from the agent process.
   * POST /api/agent/[id] spins up the wrapper on demand, so this works even
   * for idle sessions where /state returned no contextUsage on load — that's
   * exactly the case where the topbar/panel would otherwise show no context %.
   * The override self-clears when messages or contextUsage change (effect below).
   */
  const refreshSessionStats = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
      if (!stats || sessionIdRef.current !== sid) return;
      setSessionStatsOverride(stats);
      if (stats.contextUsage) setContextUsage(stats.contextUsage);
    } catch {
      // Panel falls back to the locally computed stats; don't surface an error.
    }
  }, []);

  // pi's /model "all" scope: names and reasoning levels of models outside
  // `enabledModels` join the maps, so a picked unscoped model shows them too.
  const loadAllModels = useCallback(() => {
    if (allModelsLoadRef.current) return;
    const load = {};
    allModelsLoadRef.current = load;
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    // cwd travels in the JSON body (never in the URL): query strings land in access logs.
    fetch(apiUrl("/api/models"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "all", ...(modelCwd ? { cwd: modelCwd } : {}) }),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Failed to load models (HTTP ${res.status})`);
        const d = await res.json() as ModelsResponse;
        if (allModelsLoadRef.current !== load) return;
        setModelNames((prev) => ({ ...d.models, ...prev }));
        setModelThinkingLevels((prev) => ({ ...d.thinkingLevels, ...prev }));
        setModelThinkingLevelMaps((prev) => ({ ...d.thinkingLevelMaps, ...prev }));
        setAllModelList(d.modelList ?? []);
      })
      .catch((e) => {
        if (allModelsLoadRef.current !== load) return;
        allModelsLoadRef.current = null;
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      });
  }, [addNotice, newSessionCwd, session?.cwd]);

  useEffect(() => {
    if (!isModelScopeActive || !displayModel || allModelList) return;
    if (modelList.some((m) => m.provider === displayModel.provider && m.id === displayModel.modelId)) return;
    loadAllModels();
  }, [allModelList, displayModel, isModelScopeActive, loadAllModels, modelList]);

  // Picking a model or reasoning level is session-scoped, as in the TUI. The
  // selectors' star is the explicit Ctrl+S equivalent: it saves the global
  // default new sessions start with and also selects it for this chat.
  const saveDefaultPreferences = useCallback(async (
    edit: { provider: string; modelId: string } | { thinkingLevel: ConcreteThinkingLevel },
  ) => {
    const cwd = newSessionCwd ?? session?.cwd;
    const res = await fetch(apiUrl("/api/models/default"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(cwd ? { cwd } : {}), ...edit }),
    });
    if (res.ok) return;
    let detail = "";
    try {
      const body: unknown = await res.json();
      if (body && typeof body === "object" && "error" in body && typeof body.error === "string") detail = body.error;
    } catch {
      // Non-JSON error responses fall back to the HTTP status.
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }, [newSessionCwd, session?.cwd]);

  const reloadModelsQuietly = useCallback(() => {
    // The star already updated the marker; a failed refresh keeps the old list.
    loadModels().catch(() => {});
  }, [loadModels]);

  const handleSetDefaultModel = useCallback(async (provider: string, modelId: string) => {
    try {
      await saveDefaultPreferences({ provider, modelId });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default model: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default model: ${provider}/${modelId}` });
    setNewSessionDefaultModel({ provider, modelId });
    // The star is Ctrl+S plus a pick: apply it to this chat too, unconditionally. Guarding on
    // the shown model skipped the switch whenever that value was stale (a session started
    // behind the composer still showed the default), and a redundant set_model is a no-op
    // in the wrapper (reselecting the unchanged model writes nothing).
    await handleModelChange(provider, modelId);
    reloadModelsQuietly();
  }, [addNotice, handleModelChange, reloadModelsQuietly, saveDefaultPreferences]);
  /**
   * Fork this session into a side chat and open its tab: `/side` and the selected-text
   * popover. `prompt` is its first message, `name` what to call it instead of that
   * message's first line. Answers the refusal to show, or null.
   */
  const startSideChat = useCallback(async (prompt: string | null, name?: string): Promise<string | null> => {
    // The route refuses these too; a tab has nowhere to open another tab from.
    const relationKind = opts.session?.relation?.kind;
    if (relationKind === "side" || relationKind === "subagent") return translate(SIDE_REFUSAL_MESSAGES[relationKind]);
    // Unlike the other built-ins, no ensureNewSession(): forking a session
    // that does not exist yet has nothing to inherit.
    const sourceId = sessionIdRef.current;
    if (!sourceId) return translate("sideChat.error.noSession");
    const result = await createSideChat(sourceId, translate, name);
    if ("error" in result) return result.error;
    onSideSession?.(result.session, prompt);
    return null;
  }, [onSideSession, opts.session?.relation?.kind, translate]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (!result.action) {
        // A command that opens a panel says nothing: the panel is the answer.
        addNotice({ type: "success", message: result.message ?? "Command completed" });
      }
      return result;
    };

    // /model needs no session: it opens the composer's model dropdown (ChatInput
    // bumps the openRequest signal on this action) and works while streaming too,
    // since switching is a session-level command, never touching the running turn.
    // Resolved before ensureNewSession so a fresh chat does not create a session
    // just to show the picker.
    if (commandName === "model") return complete({ handled: true, action: "openModelSelector" });

    const sid = sessionIdRef.current ?? await ensureNewSession();

    try {
      switch (commandName) {
        case "compact": {
          if (!sid || isCompacting) return complete({ handled: true, error: "No active session to compact" });
          // Detached on purpose. This must resolve now: runBuiltinCommand holds
          // the composer's fieldset disabled until the command resolves, and the
          // compact POST blocks for the whole compaction, which read as an input
          // box that stopped taking text until the session was switched away and
          // back. The compaction reports itself (Compacting status, Stop
          // compaction, result banner, error), so no completion notice here.
          // A failed compaction gives its instructions back, as the awaited command
          // left them in the composer.
          void handleCompact(args || undefined).then((compacted) => {
            if (!compacted && args) opts.chatInputRef?.current?.prependText(`/compact ${args}`);
          });
          return complete({ handled: true, action: "compact" });
        }

        case "auto-compact": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          // Read the live wrapper (this POST starts it if idle) so the toggle
          // follows settings.json, not the React default of `true`.
          const liveState = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
          const nextEnabled = !(liveState?.autoCompactionEnabled ?? true);
          await sendAgentCommand(sid, {
            type: "set_auto_compaction",
            enabled: nextEnabled,
          });
          setAutoCompactionEnabled(nextEnabled);
          return complete({
            handled: true,
            message: nextEnabled
              ? "Auto-compaction enabled"
              : "Auto-compaction disabled",
          });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadTools(sid),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if ((await loadSession(sid)).status === "loaded") promoteNewSession();
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          if (!onSessionStatsPanelOpen) return complete({ handled: true, message: formatSessionSummary(sessionStats, translate) });
          await refreshSessionStats();
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "mcp": {
          // Only a bare /mcp, and only when pi's built-in MCP extension owns it or
          // nothing does (lib/mcp-command.ts): another extension's /mcp is sent as
          // before, and so is every subcommand, since `/mcp login`, `logout` and
          // `reconnect` act on this session's own connections. Returning before
          // onSend leaves no "/mcp" bubble and no sidebar row for a new chat; a
          // streaming run is not touched.
          if (args || !onOpenSettings) return { handled: false };
          const commands = await slashCommandsForMcp();
          if (!commands || !bareMcpOpensSettings(commands)) return { handled: false };
          onOpenSettings("mcp");
          return complete({ handled: true, action: "openSettings" });
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: "No assistant message to copy" });
          // copyText falls back to execCommand where navigator.clipboard is
          // missing: a page served over plain HTTP from a LAN address.
          await copyText(textToCopy);
          return complete({ handled: true, message: "Copied last assistant message" });
        }

        case "clone": {
          if (!sid) return complete({ handled: true, error: "No active session to clone" });
          if (agentRunningRef.current || bashRunningRef.current) {
            return complete({ handled: true, error: "Cannot clone while the session is running" });
          }
          const appended = appendedLeafRef.current;
          const result = await sendAgentCommand<{ cancelled?: boolean; byExtension?: boolean; newSessionId?: string }>(sid, {
            type: "clone",
            leafId: appended?.base === activeLeafId && appended.lastEntryId === entryIdsRef.current.at(-1)
              ? appended.leafId
              : activeLeafId,
          });
          // A `session_before_fork` handler said no: as pi's /clone, nothing more is said
          // (the handler tells why, if it wants to).
          if (result?.cancelled && result.byExtension) return { handled: true };
          if (result?.cancelled || !result?.newSessionId) {
            return complete({ handled: true, error: "Cannot clone an empty or unsaved session" });
          }
          const completed = complete({ handled: true, message: "Cloned current session branch" });
          onSessionForked?.(result.newSessionId);
          return completed;
        }

        case "side": {
          const error = await startSideChat(args || null);
          return complete(error ? { handled: true, error } : { handled: true, action: "openSideChat" });
        }

        default:
          return { handled: false };
      }
    } catch (e) {
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    }
  }, [activeLeafId, addNotice, ensureNewSession, handleCompact, isCompacting, loadModels, loadSession, loadSlashCommands, loadTools, promoteNewSession, onOpenSettings, onSessionForked, onSessionStatsPanelOpen, opts.chatInputRef, refreshSessionStats, sessionStats, slashCommandsForMcp, startSideChat, translate]);

  // Let AgentSession.prompt decide atomically whether to queue against the
  // current run or start a new turn if it settled while the request was in
  // flight. Direct steer/followUp calls can strand a message in an idle queue.
  const sendStreamingPrompt = useCallback(async (
    message: string,
    behaviorWanted: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    const sid = sessionIdRef.current;
    const restore = () => restoreSubmission(message, images, composerDraftKey);
    // A pending history edit must branch when sent, never join the current run.
    if (editEntryId) {
      restore();
      return;
    }
    if (!sid) {
      restore();
      addNotice({ type: "error", message: "No active session for the queued message" });
      return;
    }
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    // A backend that declares capabilities but no steer surface has no mid-run
    // injection channel: its routePrompt would enqueue the text anyway, so ask for
    // a follow-up explicitly instead of pretending to interrupt.
    const behavior: "steer" | "followUp" =
      behaviorWanted === "steer" && sessionCapabilities && !sessionCapabilities.steer ? "followUp" : behaviorWanted;
    // A queued steer/follow-up only becomes visible as a queue row through this
    // page's event stream: the backend emits queue_update, and a stream that was
    // released while idle (hidden page / idle grace), starved by other SSE
    // connections, or dropped without a reconnect yet would swallow it — the
    // message waits in the backend queue with no row until a later resync.
    // Open the stream first, as the plain prompt path does (b985a922e). Not
    // awaited: an interrupt must not stall on the readiness handshake; the
    // stream's `connected` handler re-reads the queue snapshot, so the row lands
    // even when this prompt's own queue_update preceded the connection.
    void ensureEventsConnected(sid).catch(() => { /* the send still queues */ });
    try {
      await sendAgentCommand(sid, {
        type: "prompt",
        message,
        streamingBehavior: behavior,
        ...(piImages?.length ? { images: piImages } : {}),
      });
    } catch (e) {
      console.error("Failed to submit streaming prompt:", e);
      // The steer/follow-up has no bubble: its text comes back at once, once.
      restore();
      // A transport failure after dispatch is ambiguous: the server may have
      // accepted the queued prompt before the response was lost. Restoring in
      // that case would invite a duplicate turn.
      if (e instanceof AgentCommandError && e.missingCwd) {
        setPromptMissingCwd(e.missingCwd);
        return;
      }
      if (isPromptRejectedError(e)) {
        addNotice({
          type: "error",
          // Definite refusal: the copy normalizes the backend's restart hint (#1432).
          message: describeAgentCommandError(e),
        });
      } else {
        addNotice({ type: "warning", message: t("chat.sendUnconfirmed") });
      }
    }
  }, [addNotice, composerDraftKey, editEntryId, ensureEventsConnected, restoreSubmission, sessionCapabilities, t]);
  const handleSteer = useCallback(async (message: string, images?: AttachedImage[]) => {
    await sendStreamingPrompt(message, "steer", images);
  }, [sendStreamingPrompt]);

  const handlePromptWithStreamingBehavior = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    await sendStreamingPrompt(message, behavior, images);
  }, [sendStreamingPrompt]);

  const handleFollowUp = useCallback(async (message: string, images?: AttachedImage[]) => {
    await sendStreamingPrompt(message, "followUp", images);
  }, [sendStreamingPrompt]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, []);

  const handleRecallQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{
        steering?: string[];
        followUp?: string[];
        rev?: number;
        /** Attachments of the cleared entries (backends that can report them). */
        images?: Array<{ type?: string; data: string; mimeType: string }>;
      }>(sid, { type: "clear_queue" });
      // clearQueue also emits an empty queue_update, but that only reaches us
      // while SSE is connected — clear locally so idle recalls update the UI.
      // Advance rev to the post-clear version in sync: in-flight stale snapshots must not resurrect cleared entries (ext-agent carries rev).
      if (typeof result?.rev === "number") queueRevRef.current = Math.max(queueRevRef.current, result.rev);
      setQueuedMessages({ steering: [], followUp: [] });
      let texts = [...(result?.steering ?? []), ...(result?.followUp ?? [])];
      if (texts.length === 0) {
        // Defensive fallback: the server cleared the queue but did not report the
        // cleared texts (older ext-agent backends) — use the locally known queue
        // so a "recall all" never silently drops messages.
        texts = [...queuedMessages.steering, ...queuedMessages.followUp];
      }
      if (texts.length > 0) {
        // Restore the attachments too: "recall all" on a queue that held images must give
        // them back, not just the words (they would be lost when the draft is re-sent).
        const images = (result?.images ?? [])
          .filter((im) => im && typeof im.data === "string" && im.data.length > 0)
          .map((im) => ({ data: im.data, mimeType: typeof im.mimeType === "string" && im.mimeType ? im.mimeType : "image/png" }));
        opts.chatInputRef?.current?.prependText(texts.join("\n\n"), images.length > 0 ? images : undefined);
      }
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: "Failed to recall queued messages" });
    }
  }, [opts.chatInputRef, addNotice, queuedMessages]);

  /** Pick up a run that was started server-side (queue delivery, recovery
   * continue) — possibly before any SSE was connected (e.g. right after a
   * restart) — so streaming, agent_end refresh, and settlement all work. */
  const adoptRemoteRun = useCallback(async (sid: string) => {
    try {
      const stateRes = await fetch(apiUrl(`/api/agent/${encodeURIComponent(sid)}`));
      if (stateRes.ok) {
        const agentState = await stateRes.json() as { running?: boolean; state?: AgentStateResponse };
        const st = agentState.state;
        if (agentState.running && st && stateIsActive(st)) {
          sdkAgentActiveRef.current = Boolean(st?.isStreaming);
          rpcPromptPendingRef.current = Boolean(st?.isPromptRunning);
          agentRunningRef.current = true;
          adoptRunStartedAt(st?.runStartedAt);
          setAgentRunning(true);
          // Same runStatePhase adoption as the idle-probe path: the state's
          // runningTools snapshot repairs a half-dead stream, a replay that landed
          // first keeps its list; compaction stays its own branch.
          setAgentPhase((prev) => (st?.isCompacting ? { kind: "compacting" } : runStatePhase(prev, Boolean(st?.isStreaming), st?.runningTools)));
          dispatchStream({ type: "start" });
          // ensureConnected is a no-op when a live SSE stream for this
          // session is already open, so restored-queue events are not lost.
          void ensureEventsConnected(sid);
          if (!st.isStreaming && st.isPromptRunning) {
            void waitForPromptSettlement(sid);
          }
        }
      }
    } catch { /* non-critical */ }
    // Refresh the message list shortly after the run starts so the restored
    // messages show up in the chat even if the SSE stream was not delivering
    // events reliably.
    try {
      await new Promise((r) => setTimeout(r, 800));
      if (sessionIdRef.current === sid) await loadSession(sid);
    } catch { /* non-critical */ }
  }, [adoptRunStartedAt, ensureEventsConnected, waitForPromptSettlement, loadSession, dispatchStream]);

  /**
   * Decide what to do with pending recovery items: keep (re-queue, optionally
   * continuing the transcript) and/or discard. Returns the remaining items.
   */
  // Reset the import flag once the recovery list is fully drained so the
  // next crash recovery shows recovery copy again.
  useEffect(() => {
    if (pendingRecovery.length === 0) setRecoveryIsImport(false);
  }, [pendingRecovery.length]);
  const resolveRecovery = useCallback(async (
    keep: string[],
    discard: string[],
    continueRun = false,
  ): Promise<PendingRecoveryItem[]> => {
    const sid = sessionIdRef.current;
    if (!sid) return pendingRecovery;
    try {
      const result = await sendAgentCommand<{ remaining?: PendingRecoveryItem[] }>(sid, {
        type: "resolve_recovery",
        keep,
        discard,
        continueRun,
      });
      const remaining = result?.remaining ?? [];
      setPendingRecovery(remaining);
      // Re-queued entries may not be reflected locally if the queue_update SSE
      // was missed (or the SSE connection was not yet up) — refresh the live
      // queue from state so the restored messages show up immediately, and
      // auto-expand the queue panel (it collapses automatically when there
      // are >3 entries).
      void (async () => {
        try {
          const stateRes = await fetch(apiUrl(`/api/agent/${encodeURIComponent(sid)}`));
          if (!stateRes.ok) return;
          const agentState = await stateRes.json() as { running?: boolean; state?: AgentStateResponse };
          if (agentState.state?.queuedMessages !== undefined) {
            applyQueuedSnapshot(agentState.state.queuedMessages);
          }
        } catch { /* non-critical */ }
      })();
      opts.chatInputRef?.current?.expandQueue?.();
      if (continueRun && keep.length > 0) {
        // The run was started server-side, possibly before any SSE was
        // connected (e.g. right after a restart) — pick it up so streaming,
        // agent_end refresh, and settlement all work as usual.
        void adoptRemoteRun(sid);
      }
      return remaining;
    } catch (e) {
      console.error("Failed to resolve queued message recovery:", e);
      addNotice({ type: "error", message: "Failed to resolve queued message recovery" });
      return pendingRecovery;
    }
  }, [applyQueuedSnapshot, pendingRecovery, addNotice, adoptRemoteRun, opts.chatInputRef]);

  /** Deliver the queued messages now — the "Continue" button on an idle queue
   * (e.g. queue recovered after a restart but only re-queued, never
   * continued). Server-side this is the same runAgentContinue path as
   * recovery's "re-queue & continue". Returns true when a run was started. */
  const handleContinueQueue = useCallback(async (): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const activeSid = await flushPendingControls(sid);
      const result = await sendAgentCommand<{ started?: boolean; empty?: boolean }>(activeSid, {
        type: "continue_queue",
      });
      if (!result?.started) return false;
      await adoptRemoteRun(activeSid);
      return true;
    } catch (e) {
      console.error("Failed to continue queue:", e);
      addNotice({ type: "error", message: "Failed to continue queue" });
      return false;
    }
  }, [adoptRemoteRun, addNotice, flushPendingControls]);

  /** Fetch the full live queue + recovery entries (with images) for export. */
  const exportQueueData = useCallback(async (): Promise<{ live: QueueEntry[]; recovery: QueueEntry[] } | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return null;
    try {
      return await sendAgentCommand<{ live: QueueEntry[]; recovery: QueueEntry[] }>(sid, { type: "export_queue" });
    } catch (e) {
      console.error("Failed to export queue:", e);
      addNotice({ type: "error", message: "Failed to export queue" });
      return null;
    }
  }, [addNotice]);

  /** Re-queue entries parsed from an exported .json file. Returns count. */
  const importQueueData = useCallback(async (entries: QueueEntryInput[]): Promise<number | null> => {
    let sid = sessionIdRef.current;
    if (!sid) {
      sid = await ensureNewSession();
      if (!sid) return null;
    }
    try {
      const result = await sendAgentCommand<{ imported?: number; steering?: string[]; followUp?: string[] }>(sid, {
        type: "import_queue",
        entries,
      });
      // Keep the UI in sync with the freshly imported queue (SSE is idle here,
      // so the banner would otherwise stay hidden until a reload).
      if (result) setQueuedMessages(normalizeQueuedMessages(result));
      return result?.imported ?? 0;
    } catch (e) {
      console.error("Failed to import queue:", e);
      addNotice({ type: "error", message: "Failed to import queue" });
      return null;
    }
  }, [addNotice, ensureNewSession]);

  /** Stage imported entries as pending recovery so the recovery dialog pops
   *  up and the user chooses re-queue / re-queue & continue / discard. */
  const stageImport = useCallback(async (entries: QueueEntryInput[]): Promise<number | null> => {
    let sid = sessionIdRef.current;
    // A brand-new session has no id yet — create it first so the imported
    // queue can be staged against a real session (otherwise nothing happens
    // and the dialog never pops up).
    if (!sid) {
      sid = await ensureNewSession();
      if (!sid) return null;
    }
    try {
      const result = await sendAgentCommand<{ staged?: number; pendingRecovery?: PendingRecoveryItem[] }>(sid, {
        type: "stage_recovery",
        entries,
      });
      if (result?.pendingRecovery) setPendingRecovery(result.pendingRecovery);
      if ((result?.staged ?? 0) > 0) setRecoveryIsImport(true);
      return result?.staged ?? 0;
    } catch (e) {
      console.error("Failed to stage import:", e);
      addNotice({ type: "error", message: "Failed to stage imported queue" });
      return null;
    }
  }, [addNotice, ensureNewSession]);

  /** Move a queued message within its queue (clear + re-enqueue server-side). */
  const moveQueuedMessage = useCallback(async (
    kind: "steer" | "followUp",
    fromIndex: number,
    toIndex: number,
  ): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const result = await sendAgentCommand<{ steering?: string[]; followUp?: string[] }>(sid, {
        type: "move_queue",
        kind,
        fromIndex,
        toIndex,
      });
      if (result) setQueuedMessages(normalizeQueuedMessages(result));
      return true;
    } catch (e) {
      console.error("Failed to move queued message:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to move queued message" });
      return false;
    }
  }, [addNotice]);

  /** Change a queued message's kind (steer ↔ followUp) without dispatching it. */
  const convertQueuedMessage = useCallback(async (
    kind: "steer" | "followUp",
    index: number,
    targetKind: "steer" | "followUp",
  ): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const result = await sendAgentCommand<{ steering?: string[]; followUp?: string[] }>(sid, {
        type: "convert_queue_item",
        kind,
        index,
        targetKind,
      });
      if (result) setQueuedMessages(normalizeQueuedMessages(result));
      return true;
    } catch (e) {
      console.error("Failed to convert queued message:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to convert queued message" });
      return false;
    }
  }, [addNotice]);

  /** Pull one queued message out (clear + re-enqueue the rest); returns its text + images. */
  const recallQueuedMessage = useCallback(async (
    kind: "steer" | "followUp",
    index: number,
  ): Promise<{ text: string; images?: ChatDraftImage[] } | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return null;
    try {
      const result = await sendAgentCommand<{ entry?: { text: string; images?: Array<{ type: "image"; data: string; mimeType: string }> }; steering?: string[]; followUp?: string[] }>(sid, {
        type: "recall_queue_item",
        kind,
        index,
      });
      if (result && (result.steering !== undefined || result.followUp !== undefined)) {
        setQueuedMessages(normalizeQueuedMessages(result));
      }
      if (!result?.entry) return null;
      return {
        text: result.entry.text,
        images: result.entry.images?.map((img) => ({
          data: img.data,
          mimeType: img.mimeType,
        })),
      };
    } catch (e) {
      console.error("Failed to recall queued message:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to recall queued message" });
      return null;
    }
  }, [addNotice]);

  /** Insert an edited message back into the queue at its original position. */
  const requeueAt = useCallback(async (
    kind: "steer" | "followUp",
    index: number,
    text: string,
    images?: ChatDraftImage[],
  ): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const result = await sendAgentCommand<{ steering?: string[]; followUp?: string[] }>(sid, {
        type: "requeue_at",
        kind,
        index,
        text,
        images: images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
      });
      if (result) setQueuedMessages(normalizeQueuedMessages(result));
      return true;
    } catch (e) {
      console.error("Failed to requeue message:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to requeue message" });
      return false;
    }
  }, [addNotice]);

  /**
   * Remove a single queued message (clear + re-enqueue the rest). Soft delete
   * by default: the entry moves to the trash and the returned view lets the UI
   * offer an undo toast. `permanent` skips the trash (used when the entry was
   * consumed by being dispatched, e.g. steer-send).
   */
  const removeQueuedMessage = useCallback(async (
    kind: "steer" | "followUp",
    index: number,
    opts?: { permanent?: boolean },
  ): Promise<QueueTrashItem | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return null;
    try {
      const result = await sendAgentCommand<{ removed?: QueueTrashItem; steering?: string[]; followUp?: string[]; queueTrash?: QueueTrashItem[] }>(sid, {
        type: "remove_queue_item",
        kind,
        index,
        ...(opts?.permanent ? { permanent: true } : {}),
      });
      if (result && (result.steering !== undefined || result.followUp !== undefined)) {
        setQueuedMessages(normalizeQueuedMessages(result));
      }
      // The server returns the updated trash in the same response — refresh the trash badge immediately (after the
      // queue panel moved into the extension, the extension consumes this state; no longer waiting for SSE/refresh)
      if (result?.queueTrash !== undefined) setQueueTrash(result.queueTrash);
      return result?.removed ?? null;
    } catch (e) {
      console.error("Failed to remove queued message:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to remove queued message" });
      return null;
    }
  }, [addNotice]);

  /**
   * Restore a soft-deleted entry from the trash back into the live queue.
   * Optional `index` places it within its kind (undo toast); otherwise it
   * appends to its kind (trash bin).
   */
  const restoreQueueItem = useCallback(async (id: string, index?: number): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const result = await sendAgentCommand<{ steering?: string[]; followUp?: string[]; queueTrash?: QueueTrashItem[] }>(sid, {
        type: "restore_trash_item",
        id,
        ...(index !== undefined ? { index } : {}),
      });
      if (result) {
        setQueuedMessages(normalizeQueuedMessages(result));
        if (result.queueTrash !== undefined) setQueueTrash(result.queueTrash);
      }
      return true;
    } catch (e) {
      console.error("Failed to restore queued message:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to restore message" });
      return false;
    }
  }, [addNotice]);

  /**
   * Permanently delete entries from the trash (no undo from here on). Omitting
   * ids empties the whole trash; the UI confirms before calling.
   */
  const purgeQueueTrash = useCallback(async (ids?: string[]): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const result = await sendAgentCommand<{ queueTrash?: QueueTrashItem[] }>(sid, {
        type: "purge_trash",
        ...(ids && ids.length > 0 ? { ids } : {}),
      });
      if (result?.queueTrash !== undefined) setQueueTrash(result.queueTrash);
      return true;
    } catch (e) {
      console.error("Failed to purge trash:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to clear trash" });
      return false;
    }
  }, [addNotice]);

  /**
   * Dedicated to the composer's clear (×) action: write the cleared input
   * content (text + images) straight into the trash via trash_direct_add
   * (never touches the live queue / never dispatches); returns whether the
   * write succeeded. Silent on failure (clearing does not depend on it — the
   * in-memory 5s undo remains the immediate safety net).
   */
  const trashComposerInput = useCallback(async (
    text: string,
    images?: ChatDraftImage[],
  ): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const result = await sendAgentCommand<{ queueTrash?: QueueTrashItem[] }>(sid, {
        type: "trash_direct_add",
        text,
        ...(images && images.length > 0
          ? { images: images.map((im) => ({ type: "image" as const, data: im.data, mimeType: im.mimeType })) }
          : {}),
      });
      if (result?.queueTrash !== undefined) setQueueTrash(result.queueTrash);
      return true;
    } catch (e) {
      console.error("Failed to write trash entry:", e);
      return false;
    }
  }, []);

  /**
   * Restore a composer (cleared input) entry from the trash: the server takes
   * it out directly and returns the full content (incl. image base64), and the
   * composer refills it for continued editing (not re-enqueued). This function
   * only fetches; ChatInput performs the refill.
   */
  const restoreComposerTrash = useCallback(async (
    id: string,
  ): Promise<{ text: string; images: ChatDraftImage[] } | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return null;
    try {
      const result = await sendAgentCommand<{
        restoredComposer?: { text: string; images?: Array<{ type: "image"; data: string; mimeType: string }> };
        queueTrash?: QueueTrashItem[];
      }>(sid, {
        type: "restore_trash_item",
        id,
      });
      if (result?.queueTrash !== undefined) setQueueTrash(result.queueTrash);
      if (!result?.restoredComposer) return null;
      return {
        text: result.restoredComposer.text,
        images: (result.restoredComposer.images ?? []).map((im) => ({ data: im.data, mimeType: im.mimeType })),
      };
    } catch (e) {
      console.error("Failed to restore composer entry:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to restore input" });
      return null;
    }
  }, [addNotice]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    if (level === "auto") {
      thinkingLevelOverrideRef.current = null;
      setNewSessionThinkingLevel(null);
      setCurrentThinkingOverride(null);
      if (!isNew) return;
      // A session already started behind the composer still runs the earlier pick: it gets the
      // automatic level the composer now shows, as a start without a pick would (#1986).
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      const automatic = newSessionDefaultThinkingLevelRef.current;
      if (!sid || !automatic || !sessionHookMountedRef.current || sessionIdRef.current !== sid
        || thinkingLevelOverrideRef.current !== null) return;
      if (deferControlCommand(sid, { type: "set_thinking_level", level: automatic })) return;
      await sendAgentCommand(sid, { type: "set_thinking_level", level: automatic })
        .catch((e) => console.error("Failed to set thinking level:", e));
      return;
    }
    if (isNew) {
      thinkingLevelOverrideRef.current = level;
      setNewSessionThinkingLevel(level);
    } else {
      setCurrentThinkingOverride(level);
    }
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    // Dormant session: keep the pick in the composer and apply it on the next real start.
    if (deferControlCommand(sid, { type: "set_thinking_level", level })) return;
    try {
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
      if (sessionHookMountedRef.current && sessionIdRef.current === sid) {
        setLiveThinkingLevel(level);
        setCurrentThinkingOverride(null);
      }
    } catch (e) {
      console.error("Failed to set thinking level:", e);
      setCurrentThinkingOverride(null);
    }
  }, [deferControlCommand, isNew]);

  const handleSetDefaultThinkingLevel = useCallback(async (level: ConcreteThinkingLevel) => {
    try {
      await saveDefaultPreferences({ thinkingLevel: level });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default reasoning level: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default reasoning level: ${level}` });
    setSavedDefaultThinkingLevel(level);
    if (displayThinkingLevel !== level) await handleThinkingLevelChange(level);
    reloadModelsQuietly();
  }, [addNotice, displayThinkingLevel, handleThinkingLevelChange, reloadModelsQuietly, saveDefaultPreferences]);
  const handleToolPresetChange = useCallback(async (preset: ToolPreset) => {
    const toolNames = getToolNamesForPreset(preset);
    setPreferredToolPreset(preset);
    setToolPresetState(preset);
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) {
      sessionToolsPinnedRef.current = toolNames !== undefined;
      return;
    }
    // Dormant session: hold the preset until the next real start (set_tools can
    // rebuild the wrapper, so it must run before the prompt, not on a toolbar click).
    if (deferControlCommand(sid, { type: "set_tools", ...(toolNames !== undefined ? { toolNames } : {}) })) return;
    try {
      // Omitting toolNames retracts the session's pin so it follows the configured
      // defaults again; the server rebuilds the session to resolve them.
      const result = await sendAgentCommand<{ sessionId?: string; recreated?: boolean }>(sid, {
        type: "set_tools",
        ...(toolNames !== undefined ? { toolNames } : {}),
      });
      sessionToolsPinnedRef.current = toolNames !== undefined;
      const activeSessionId = result?.sessionId ?? sid;
      if (activeSessionId !== sid || result?.recreated) {
        cancelEventStreamGrace();
        closeEvents("set_tools");
        // The old wrapper cancels its pending extension UI only after its stream has
        // closed, so those close events never arrive; drop the requests here instead
        // of leaving them queued in front of the new wrapper's.
        dropExtensionUiRequests();
        sessionIdRef.current = activeSessionId;
        setCommandSessionId(activeSessionId);
        // Rebuild = new handle = new rev axis: reset the cursor
        queueRevRef.current = 0;
        if (result?.recreated && sessionPropIdRef.current === activeSessionId) {
          maintainEventsConnected(activeSessionId);
        }
      }
      clearSlashCommands();
      applyExtensionDisplays({ extensionStatuses: [], extensionWidgets: [], extensionFooter: null, extensionHeader: null });
      const [state] = await Promise.all([
        sendAgentCommand<AgentStateResponse>(activeSessionId, { type: "get_state" }),
        loadTools(activeSessionId),
      ]);
      if (sessionHookMountedRef.current && sessionIdRef.current === activeSessionId) {
        setSystemPrompt(state.systemPrompt ?? "");
        syncLiveModel(state);
        // A tool change that kept the wrapper kept its extensions' displays too, and no event
        // will repeat them: the cleared ones come back from the state.
        applyExtensionDisplays(state);
      }
    } catch (e) {
      console.error("Failed to set tools:", e);
    }
  }, [applyExtensionDisplays, cancelEventStreamGrace, clearSlashCommands, closeEvents, deferControlCommand, dropExtensionUiRequests, loadTools, maintainEventsConnected, setToolPresetState, syncLiveModel]);

  const scrollToMessage = useCallback((element: HTMLElement, viewportOffset = 16) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    if (liveFollowFrameRef.current !== null) {
      cancelAnimationFrame(liveFollowFrameRef.current);
      liveFollowFrameRef.current = null;
    }
    initialScrollDoneRef.current = true;
    pendingScrollToUserRef.current = false;
    isNearBottomRef.current = false;
    setPromptAnchorActive(false);
    container.scrollTo({
      top: element.getBoundingClientRect().top
        - container.getBoundingClientRect().top
        + container.scrollTop
        - viewportOffset,
      behavior: "instant",
    });
    previousScrollTopRef.current = container.scrollTop;
  }, []);

  const scrollUserMsgToTop = useCallback(() => {
    const container = scrollContainerRef.current;
    const el = lastUserMsgRef.current;
    if (!container || !el) return;
    const elAbsTop = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = Math.min(Math.max(0, elAbsTop - 16), maxScrollTop);

    if (liveFollowFrameRef.current !== null) {
      cancelAnimationFrame(liveFollowFrameRef.current);
      liveFollowFrameRef.current = null;
    }
    // A smooth scroll reports its position after the first streaming event can
    // arrive, so update the tail state before the browser emits that event.
    isNearBottomRef.current = targetTop >= maxScrollTop - SCROLL_BOTTOM_THRESHOLD;
    // Landing near the tail re-arms follow; scrolling to a user message high
    // up keeps the walked-away state (the user just jumped away from the tail).
    if (isNearBottomRef.current) setUserScrolledAway(false);
    ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    // Send/navigation jumps are explicit viewport changes: clear the 2s
    // press-guard window opened by pointerdown, otherwise the compensating
    // step right after the jump (when the streaming placeholder appears) is
    // silently skipped after a real click on send.
    userScrollIntentUntilRef.current = 0;
    // Send/jump is an explicit viewport change: also lift the input freeze —
    // after a send on mobile the keyboard stays open (focus remains in the
    // field), and this run's reply must still be followed; the next edit event
    // re-freezes.
    composingUntilRef.current = 0;
    editingRef.current = false;
    container.scrollTo({ top: targetTop, behavior: "smooth" });
  }, [setUserScrolledAway]);

  const markUserScrollIntent = useCallback((event: Event) => {
    if (event instanceof KeyboardEvent) {
      if (!SCROLL_KEYS.has(event.key)) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
      // Up-direction keys are a definitive "user is leaving the tail" signal.
      if (SCROLL_UP_KEYS.has(event.key)) setUserScrolledAway(true);
    } else if (event instanceof WheelEvent && event.deltaY < 0) {
      // Wheel-up likewise: no programmatic scroll ever emits wheel events, so
      // this can't be content growth or our own step scrolling.
      setUserScrolledAway(true);
    }
    userScrollIntentUntilRef.current = Date.now() + USER_SCROLL_INTENT_MS;
  }, [setUserScrolledAway]);

  const handleScrollPositionChange = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) {
      const { scrollTop, clientHeight, scrollHeight } = container;
      const prevScrollTop = lastScrollTopRef.current;
      lastScrollTopRef.current = scrollTop;
      isNearBottomRef.current = scrollTop + clientHeight >= scrollHeight - SCROLL_BOTTOM_THRESHOLD;
      if (isNearBottomRef.current) {
        // Back at the tail: re-arm auto-follow for the rest of this run.
        setUserScrolledAway(false);
      } else if (
        agentRunningRef.current &&
        scrollTop < prevScrollTop - 1 &&
        Date.now() >= ignoreProgrammaticScrollUntilRef.current
      ) {
        // scrollTop decreased by user agency (touch drag, momentum tail,
        // missed wheel edge): content growing BELOW the fold never moves
        // scrollTop, and programmatic scrolls are filtered by the ignore
        // window, so this is the user reading history.
        setUserScrolledAway(true);
      }
      // Upstream scroll-to-latest button visibility. The fork's ChatWindow drives
      // the step-follow toolbar from its own state, but keeping this state live
      // costs nothing and keeps the upstream consumer working.
      const shouldShow = shouldShowScrollToLatest(scrollTop, clientHeight, scrollHeight);
      setShowScrollToBottom((previous) => (previous === shouldShow ? previous : shouldShow));
      if (!isNearBottomRef.current && liveFollowFrameRef.current !== null) {
        cancelAnimationFrame(liveFollowFrameRef.current);
        liveFollowFrameRef.current = null;
      }
    }
  }, [setUserScrolledAway]);

  // What a session read with its state (`loadSession(…, includeState)`) says is
  // under way on the server: a run or command, a `!` command, a compaction. The
  // mount and a hidden page's return show it the same way.
  const applyLoadedAgentState = useCallback((sid: string, agentState: LoadedAgentState | null) => {
    if (agentState?.running) {
      // Do not auto-run loadTools (get_tools) here: when a session is opened or restored just for viewing,
      // loading should be triggered by real intent — the tool list is fetched via loadSystemInfo when the user
      // opens the system/tools panel (AppShell handleSystemInfoToggle). The preset state already has
      // loadSession's toolNames (setToolPresetState inside loadSession); no need to hit the runtime just for display.
      if (stateIsActive(agentState.state)) {
        const st = agentState.state!;
        sdkAgentActiveRef.current = Boolean(st.isStreaming);
        rpcPromptPendingRef.current = Boolean(st.isPromptRunning);
        agentRunningRef.current = true;
        adoptRunStartedAt(st.runStartedAt);
        setAgentRunning(true);
        // During compaction the run was already aborted (isStreaming=false) but the session is still busy — previously this was not adopted → opening the session showed idle
        // Replay retention (upstream #1348): a phase's running tools outlive the state read — only an empty phase falls back by state.
        // Fork: the state's authoritative runningTools snapshot (see runStatePhase) repairs a
        // stream that went half-dead while the tab was backgrounded; the stream-built list
        // is never overwritten (a snapshot in flight can be stale). Compaction keeps its branch.
        setAgentPhase((prev) => {
          if (st.isCompacting) return prev?.kind === "running_tools" && prev.tools.length > 0 ? prev : { kind: "compacting" };
          return runStatePhase(prev, Boolean(st.isStreaming), st.runningTools);
        });
        dispatchStream({ type: "resume" });
        void maintainEventsConnected(sid);
        if (!st.isStreaming && st.isPromptRunning) {
          void waitForPromptSettlement(sid, promptRunIdRef.current);
        }
      }
      if (agentState.state?.isBashRunning) {
        bashRunningRef.current = true;
        setBashRunning(true);
        void waitForBashSettlement(sid);
      }
    }
    if (agentState?.state) {
      if (agentState.state.isCompacting !== undefined) setIsCompacting(agentState.state.isCompacting);
      // Parked-compaction mirror (lib/compact-queue) — same in-flight-POST guard as loadSession.
      if (agentState.state.compactQueued === true) setCompactQueued(true);
      else if (!compactPostingRef.current) setCompactQueued(false);
      if (agentState.state.systemPrompt !== undefined) setSystemPrompt(agentState.state.systemPrompt ?? null);
      if (agentState.state.extensionStatuses !== undefined) setExtensionStatuses(agentState.state.extensionStatuses ?? []);
      if (agentState.state.extensionWidgets !== undefined) setExtensionWidgets(agentState.state.extensionWidgets ?? []);
      if (agentState.state.extensionFooter !== undefined) setExtensionFooter(frameLines(agentState.state.extensionFooter));
      if (agentState.state.extensionHeader !== undefined) setExtensionHeader(frameLines(agentState.state.extensionHeader));
      if (agentState.state.queuedMessages !== undefined) applyQueuedSnapshot(agentState.state.queuedMessages);
      if (agentState.state.pendingRecovery !== undefined) setPendingRecovery(agentState.state.pendingRecovery ?? []);
      if (agentState.state.queueTrash !== undefined) setQueueTrash(agentState.state.queueTrash ?? []);
    }
  }, [adoptRunStartedAt, applyQueuedSnapshot, dispatchStream, maintainEventsConnected, waitForBashSettlement, waitForPromptSettlement]);

  // A released stream opened again (a visible page or a lease reply showing activity):
  // read what it missed, shown as the mount shows it. `connected` resumes a streaming run
  // and replays pending extension dialogs, so their completion and attention notifications
  // reach the page as if it had never let go. Nothing is resent.
  reattachEventStreamRef.current = (sid: string, reason: "visible" | "activity") => {
    if (!eventStreamReleasedRef.current || endedSessionRef.current === sid) return;
    eventStreamReleasedRef.current = false;
    reattachDebugRef.current = { count: reattachDebugRef.current.count + 1, lastAt: Date.now(), lastReason: reason };
    setEventStreamReattachCount((count) => count + 1);
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid || sessionPropIdRef.current !== sid) return;
    maintainEventsConnected(sid);
    void loadSession(sid, false, true).then((load) => {
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      const agentState = load.status === "loaded" ? load.agentState : null;
      applyLoadedAgentState(sid, agentState);
      // A run that settled while the stream was down sent its end to nobody:
      // confirm with a fresh status read, then settle it as a missed end would.
      const live = agentState?.running && (agentState.state?.isStreaming || agentState.state?.isPromptRunning);
      if (load.status === "loaded" && !live && agentRunningRef.current) void waitForPromptSettlement(sid, promptRunIdRef.current);
    });
  };

  // A cached view is restored before the first paint. In a layout effect: a
  // passive one runs after the browser painted the "Loading session..." frame
  // whenever the mount did not come from a discrete event (a sidebar pick that
  // waited for its read, lib/session-view-prefetch.ts; a restore). Only the
  // settled history fields are restored — no streaming, queue, or run state —
  // and the background read below remains authoritative.
  const restoredFromCacheRef = useRef(false);
  useLayoutEffect(() => {
    if (!session) return;
    sessionIdRef.current = session.id;
    setCommandSessionId(session.id);
    const cached = getSessionViewSnapshot(session.id);
    if (!cached) return;
    restoredFromCacheRef.current = true;
    shownRevisionRef.current = { sid: session.id, revision: cached.revision };
    setData({
      sessionId: session.id,
      filePath: "",
      totalActiveMs: cached.totalActiveMs ?? 0,
      tree: cached.summaryTree as SessionData["tree"],
      leafId: cached.leafId,
      context: {
        messages: cached.messages,
        entryIds: cached.entryIds,
        oldestEntryId: cached.oldestEntryId,
        hasMore: cached.hasMore,
        turnsBefore: cached.turnsBefore,
        thinkingLevel: cached.thinkingLevel,
        model: cached.model,
      },
      stats: cached.stats as SessionData["stats"],
    });
    activeLeafIdRef.current = cached.leafId;
    messagesRef.current = cached.messages;
    entryIdsRef.current = cached.entryIds;
    historyCursorRef.current = cached.oldestEntryId;
    hasEarlierMessagesRef.current = cached.hasMore;
    earlierTurnCountRef.current = cached.turnsBefore;
    setActiveLeafId(cached.leafId);
    setMessages(cached.messages);
    setEntryIds(cached.entryIds);
    setHistoryCursor(cached.oldestEntryId);
    setHasEarlierMessages(cached.hasMore);
    setEarlierTurnCount(cached.turnsBefore);
    setError(null);
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load session on mount
  useEffect(() => {
    sessionHookMountedRef.current = true;
    // Usage reads started before a remount are stale.
    contextUsageAppliedIdRef.current = contextUsageRequestIdRef.current;
    if (session) {
      sessionIdRef.current = session.id;
      // Sidecar read (after a restart there may be no live session at all; this read never
      // creates one).
      const readSidecarRecovery = () => {
        void fetch(apiUrl(`/api/sessions/${encodeURIComponent(session.id)}/queue-recovery`))
          .then((res) => (res.ok ? res.json() : null))
          .then((data: { items?: PendingRecoveryItem[] } | null) => {
            if (data?.items && sessionIdRef.current === session.id) {
              setPendingRecovery(data.items);
            }
          })
          .catch(() => { /* non-critical */ });
      };
      loadSession(session.id, !restoredFromCacheRef.current, true, { force: true }).then((load) => {
        applyLoadedAgentState(session.id, load.status === "loaded" ? load.agentState : null);
        if (load.status === "stale" || sessionIdRef.current !== session.id) return;
        // The sidecar read only adds what the live state cannot carry. A local wrapper
        // answers pendingRecovery in the same read (authoritative); a handle-backed
        // session does not, so its list is the sidecar minus the live queue. Sequencing
        // this AFTER the live read keeps the recovery dialog from surfacing the live
        // queue mirror while a backend is still being resolved (2026-12-10 report).
        if (load.status === "loaded" && load.agentState?.state?.pendingRecovery !== undefined) return;
        readSidecarRecovery();
      }, () => {
        // A failed history read does not make the recovery list any less real.
        if (sessionIdRef.current === session.id) readSidecarRecovery();
      });
    }
    return () => {
      sessionHookMountedRef.current = false;
      // Do not clear "abandoned" new-session drafts on unmount: the user may just be glancing at another session
      // (SPA switches unmount this hook too), and clearing would leave the keeper's scan with nothing to restore
      // on return — the "new session → type → switch away → switch back" draft would be lost. Draft lifecycle is
      // fully owned by the draft-keeper extension (flushAll to disk when switching away, scan restores on return,
      // the user emptying the input clears the slot via onChange). Upstream's draft-clearing-on-abandon is therefore
      // deliberately NOT ported: it would race the keeper's flush/restore cycle.
      // Persist the settled view of the outgoing session so switching back can
      // restore it instantly (upstream session view cache). Only when the
      // cached window still covers every entry the UI has loaded (paged-in
      // history included).
      {
        const sid = sessionIdRef.current;
        const currentData = dataRef.current;
        if (sid && currentData && currentData.sessionId === sid && currentData.snapshotRevision) {
          const existing = getSessionViewSnapshot(sid);
          const entryIds = entryIdsRef.current;
          const coverable = !existing || entryIds.every((id) => existing.entryIds.includes(id) || (existing.loadedEntryIds ?? []).includes(id));
          if (coverable) {
            setSessionViewSnapshot({
              sessionId: sid,
              revision: currentData.snapshotRevision,
              messages: messagesRef.current,
              entryIds: entryIdsRef.current,
              leafId: activeLeafIdRef.current,
              oldestEntryId: historyCursorRef.current,
              hasMore: hasEarlierMessagesRef.current,
              turnsBefore: earlierTurnCountRef.current,
              summaryTree: currentData.tree,
              thinkingLevel: currentData.context.thinkingLevel,
              model: currentData.context.model,
              stats: currentData.stats,
              totalActiveMs: currentData.totalActiveMs,
              loadedEntryIds: entryIdsRef.current,
            });
          } else {
            deleteSessionViewSnapshot(sid);
          }
        }
      }
      // After the snapshot above, so the bubble of a send given back leaves it.
      releaseUnconfirmedSendRef.current();
      bashRecoveryIdRef.current += 1;
      cancelEventStreamGrace();
      closeEvents();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    onSystemInfoLoaderChange?.(loadSystemInfo);
    return () => onSystemInfoLoaderChange?.(null);
  }, [loadSystemInfo, onSystemInfoLoaderChange]);

  // The debug panel's view of this page's stream and lease, read on its own
  // clock. Refs and plain copies only: it requests, opens, arms and renders nothing.
  const readDebugSnapshot = useCallback((): DebugClientSession => {
    let connection: DebugEventConnectionSnapshot | null = null;
    try {
      // A connection built before a hot reload may lack snapshot().
      connection = eventConnectionRef.current?.snapshot?.() ?? null;
    } catch {
      connection = null;
    }
    const sid = sessionIdRef.current;
    const lease = leaseDebugRef.current;
    const reattached = reattachDebugRef.current;
    return {
      pageId: peekPageId(),
      sessionId: sid,
      selectedSessionId: sessionPropIdRef.current,
      mounted: sessionHookMountedRef.current,
      wantsStream: sid !== null && wantsEventStream(sid),
      connection,
      released: { active: eventStreamReleasedRef.current, ...releaseDebugRef.current },
      reattached: { ...reattached },
      hiddenReleaseDueAt: hiddenReleaseDueAtRef.current,
      hiddenGraceMs: HIDDEN_PAGE_GRACE_MS,
      graceDueAt: eventStreamGraceDueAtRef.current,
      run: {
        agentRunning: agentRunningRef.current,
        bashRunning: bashRunningRef.current,
        compacting: isCompactingRef.current,
        dialogs: extensionUiCountRef.current,
      },
      lease: {
        renewIntervalMs: SESSION_LEASE_RENEW_INTERVAL_MS,
        renewStartedAt: lease.renewStartedAt,
        inFlightSince: lease.inFlightSince,
        requests: lease.requests,
        unanswered: lease.unanswered,
        errors: lease.errors,
        last: lease.last && { ...lease.last, reply: lease.last.reply && { ...lease.last.reply } },
      },
    };
  }, [wantsEventStream]);

  useEffect(() => {
    onDebugSnapshotReaderChange?.(readDebugSnapshot);
    return () => onDebugSnapshotReaderChange?.(null);
  }, [readDebugSnapshot, onDebugSnapshotReaderChange]);

  const branchSwitchLocked = agentRunning || bashRunning || isCompacting;
  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange, branchSwitchLocked);
  }, [data?.tree, activeLeafId, handleLeafChange, branchSwitchLocked, onBranchDataChange]);

  useEffect(() => {
    const setPointerDown = () => { userPointerDownRef.current = true; };
    const setPointerUp = () => { userPointerDownRef.current = false; };
    window.addEventListener("keydown", markUserScrollIntent);
    // Wheel-up is a definitive leave-the-tail signal (no programmatic scroll
    // ever emits wheel events). The WheelEvent branch of markUserScrollIntent
    // is dead without this registration — an upward wheel in an idle session
    // (where the scroll handler is gated by agentRunning) would never set the
    // walked-away state.
    window.addEventListener("wheel", markUserScrollIntent, { passive: true });
    // Any press also opens the scroll-intent reserve window (10s); the hold
    // flag additionally freezes auto-follow for the whole press.
    window.addEventListener("pointerdown", markUserScrollIntent, { passive: true });
    window.addEventListener("pointerdown", setPointerDown, { passive: true });
    window.addEventListener("pointerup", setPointerUp, { passive: true });
    window.addEventListener("pointercancel", setPointerUp, { passive: true });
    // Alt-tab / app switch can drop the pointerup — release the hold so
    // following doesn't stay frozen.
    window.addEventListener("blur", setPointerUp);
    return () => {
      window.removeEventListener("keydown", markUserScrollIntent);
      window.removeEventListener("pointerdown", markUserScrollIntent);
      window.removeEventListener("pointerdown", setPointerDown);
      window.removeEventListener("pointerup", setPointerUp);
      window.removeEventListener("pointercancel", setPointerUp);
      window.removeEventListener("blur", setPointerUp);
    };
  }, [markUserScrollIntent]);

  // Composing guard (small screens / touch): while the user is typing, the soft
  // keyboard is up and passive chat scrolling (stream step-follow, tail re-pin
  // after the composer grew, completion scroll) moves the transcript under
  // their thumbs — it interrupts typing. Each edit event refreshes a short
  // freeze window; it releases by itself when they pause to read, when focus
  // leaves the field, or when the view is explicitly jumped (send/navigation).
  useEffect(() => {
    const release = () => {
      const wasComposing = editingRef.current && Date.now() < composingUntilRef.current;
      editingRef.current = false;
      composingUntilRef.current = 0;
      // Hand the view back the moment the freeze lifts (event-driven, no poll):
      // mid-run → one follow step; finished → the usual guarded scroll-to-tail.
      if (!wasComposing || pendingScrollToUserRef.current) return;
      if (agentRunningRef.current) {
        scheduleFollowStep();
      } else if (!userPointerDownRef.current && !userScrolledAwayRef.current && isNearBottomRef.current) {
        scrollToBottom("smooth");
      }
    };
    let releaseTimer: number | null = null;
    const arm = (event: Event) => {
      if (!isEditFreezeViewport() || !isEditableNode(event.target)) return;
      editingRef.current = true;
      composingUntilRef.current = Date.now() + COMPOSING_ACTIVE_MS;
      if (releaseTimer !== null) window.clearTimeout(releaseTimer);
      releaseTimer = window.setTimeout(() => {
        releaseTimer = null;
        release();
      }, COMPOSING_ACTIVE_MS);
    };
    const onFocusOut = (event: FocusEvent) => {
      // Field → field (composer → extension input): keep the freeze armed.
      if (isEditableNode(event.relatedTarget)) return;
      if (releaseTimer !== null) {
        window.clearTimeout(releaseTimer);
        releaseTimer = null;
      }
      release();
    };
    for (const type of COMPOSING_EVENTS) {
      window.addEventListener(type, arm, { capture: true, passive: true });
    }
    window.addEventListener("focusout", onFocusOut, true);
    return () => {
      for (const type of COMPOSING_EVENTS) {
        window.removeEventListener(type, arm, true);
      }
      window.removeEventListener("focusout", onFocusOut, true);
      if (releaseTimer !== null) window.clearTimeout(releaseTimer);
    };
  }, [scheduleFollowStep, scrollToBottom]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    previousScrollTopRef.current = container.scrollTop;
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [messages.length, loading, handleScrollPositionChange]);

  useEffect(() => {
    if (!agentRunning) setPromptAnchorActive(false);
    // NOTE: deliberately NO re-arm of the walked-away state on the running edge.
    // A spurious running flip (reconcile adoption, SSE resume, another client/
    // tab starting a run in this session) silently cleared userScrolledAway here,
    // and the next idle re-pin yanked a history reader back to the tail
    // ("occasionally pulled to the bottom while reading"). Real sends re-arm
    // via pendingScrollToUserRef → scrollUserMsgToTop — a sent message always
    // lands near the tail, so the completion re-arm stays intact for senders.
  }, [agentRunning]);

  useLayoutEffect(() => {
    if (messages.length > 0) {
      if (pendingScrollToUserRef.current) {
        pendingScrollToUserRef.current = false;
        initialScrollDoneRef.current = true;
        scrollUserMsgToTop();
      } else if (!initialScrollDoneRef.current) {
        initialScrollDoneRef.current = true;
        // First paint of an opened session always lands at the tail even if a
        // composer autofocus already counts as "editing".
        scrollToBottom("instant", { force: true });
      } else if (!agentRunningRef.current && !userPointerDownRef.current && !userScrolledAwayRef.current && isNearBottomRef.current) {
        // Idle re-pin (completion scroll / message reconcile / older-page prepend
        // growing messages.length) must only re-pin a user who is STILL at the
        // tail. The guard is positional (isNearBottom, the upstream semantics):
        // while the agent is idle nothing grows the transcript, so "away from
        // the bottom" reliably means "the user scrolled up to read" — an intent
        // flag alone cannot work here, because in an idle session nothing ever
        // sets it (the wheel/keydown intent markers and the agentRunning-gated
        // scroll handler all miss idle upward scrolls). An intent flip (another
        // client starting a run, reconcile adoption) must not clear this either.
        scrollToBottom("smooth");
      }
    }
  }, [messages.length, agentRunning, scrollToBottom, scrollUserMsgToTop]);

  // Step-follow trigger signals: streaming deltas (streamState changes reference every frame) + full message
  // renders (messages reference changes: message_end commit / reconcile loading a tool result / context load).
  // Previously only streamState was depended on, with a `!isStreaming` gate: non-streaming renders such as tool
  // results and full messages that grew the last message had no check → the viewport stayed put until the next
  // streaming round caught up (a sudden large jump). Note: this uses useEffect (passive, runs after paint)
  // rather than useLayoutEffect — in the passive phase reading layout is free (no pending DOM writes), so it
  // never forces a synchronous layout; delta-batching has already coalesced streamingMessage updates to once
  // per frame and this effect runs at most once per frame — no layout storm. The messages reference only
  // changes at message granularity (not per chunk), so the extra trigger frequency is low, with no layout pressure.
  useEffect(() => {
    // Do not follow while a send/jump scroll is in flight (same suppression as the old message_update live-follow)
    if (pendingScrollToUserRef.current) return;
    // While the agent is idle, the settling scroll is owned by the messages/length useLayoutEffect → scrollToBottom
    // (smooth scroll to the bottom); do not step here, to avoid racing the scroll-to-bottom (and to avoid stepping
    // a just-opened session's initial load to the STEP_FOLLOW_TOP_OFFSET position).
    if (!agentRunningRef.current) return;
    scheduleFollowStep();
  }, [streamState, messages, scheduleFollowStep]);

  // The queue banner / input area sits BELOW the scroll container in a flex
  // column. When the queue grows (or shrinks), the container's clientHeight
  // changes without any message event — the last message can end up hidden
  // behind the queue banner. Re-run the step-follow check on size changes so
  // follow re-aims at the new (smaller) viewport.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const ro = new ResizeObserver(() => scheduleFollowStep());
    ro.observe(container);
    return () => ro.disconnect();
  }, [scheduleFollowStep, scrollContainerRef]);

  // Load model list
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await loadModels(controller.signal);
          return;
        } catch (e) {
          if (controller.signal.aborted) return;
          if (e instanceof DOMException && e.name === "AbortError") return;
          if (attempt >= MODELS_RETRY_DELAYS_MS.length) return;
          await delay(MODELS_RETRY_DELAYS_MS[attempt]);
          if (controller.signal.aborted) return;
        }
      }
    })();
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  // Pause notice expiry while hovered or focused.
  // The remainingMs/startedAt/oldestId refs implement a true pause-and-resume instead of resetting the 5s timer.
  const [pausedNoticeId, setPausedNoticeId] = useState<string | null>(null);
  const noticeRemainingMsRef = useRef(NOTICE_VISIBLE_MS);
  const noticeTimerStartedAtRef = useRef<number | null>(null);
  const noticeOldestIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (noticeState.visible.length === 0) {
      noticeOldestIdRef.current = null;
      return;
    }
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible.find((notice) => !notice.sticky && !notice.exiting);
    if (!oldest) return;
    // Oldest visible notice changed; restart the countdown
    if (noticeOldestIdRef.current !== oldest.id) {
      noticeOldestIdRef.current = oldest.id;
      noticeRemainingMsRef.current = NOTICE_VISIBLE_MS;
    }
    if (noticeState.visible.some((notice) => notice.id === pausedNoticeId)) return;
    noticeTimerStartedAtRef.current = Date.now();
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, noticeRemainingMsRef.current);
    return () => {
      clearTimeout(t);
      // Accrue the elapsed time so the countdown resumes from the remaining time
      if (noticeTimerStartedAtRef.current !== null) {
        noticeRemainingMsRef.current = Math.max(
          0,
          noticeRemainingMsRef.current - (Date.now() - noticeTimerStartedAtRef.current),
        );
        noticeTimerStartedAtRef.current = null;
      }
    };
  }, [noticeState.visible, pausedNoticeId]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);
  const thinkingLevel: ThinkingLevelOption = displayThinkingLevel ?? "auto";
  // The head of each queue is on screen; the rest wait behind it.
  const extensionDialog = extensionDialogs[0] ?? null;
  const waitingExtensionDialogCount = Math.max(0, extensionDialogs.length - 1);
  const extensionCustomUi = extensionCustomUis[0] ?? null;
  const waitingExtensionCustomUiCount = Math.max(0, extensionCustomUis.length - 1);
  // Web cards (ADR 0008, ported inline from upstream's useExtensionUi): a request a tool
  // call's web card answers stays off the panel queue unless its card gave up; a long-lived
  // one opens as a right-panel tab.
  const panelCustomUis = useMemo(
    () => extensionCustomUis.filter((request) => !request.webCard || !("toolCallId" in request.webCard) || webCardFallbacks.has(request.id)),
    [extensionCustomUis, webCardFallbacks],
  );
  const webCardSources = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of extensionCustomUis) {
      const src = (r as { webCard?: { source?: unknown } }).webCard?.source;
      if (typeof src === "string" && src) map.set(r.id, src);
    }
    return map;
  }, [extensionCustomUis]);
  const webCardWaits = useMemo(() => {
    const waits = new Map<string, string>();
    for (const request of extensionCustomUis) {
      if (request.webCard && "toolCallId" in request.webCard && !webCardFallbacks.has(request.id)) {
        waits.set(request.webCard.toolCallId, request.id);
      }
    }
    return waits;
  }, [extensionCustomUis, webCardFallbacks]);
  const waitingCustomUis = useMemo(() => panelCustomUis.filter((request) => !isPanelWebCardRequest(request)), [panelCustomUis]);
  const longLivedCustomUis = useMemo(() => panelCustomUis.filter(isPanelWebCardRequest), [panelCustomUis]);
  const messageKeys = useMemo(
    () => messageRenderKeys(entryIds, messages.length, messageKeyAliases),
    [entryIds, messages.length, messageKeyAliases],
  );

  return {
    // State
    data, loading, error, activeLeafId, messages, activeToolResults, toolClocks, entryIds, messageKeys, liveUserEntryIds, historyCursor, hasEarlierMessages, earlierTurnCount, streamState,
    agentRunning, modelNames, modelList, modelError, missingCwd, canForkMissingCwd, modelScopeWarnings, isModelScopeActive, allModelList, modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, toolPreset, thinkingLevel,
    modelsRefreshing, modelsRefreshable, refreshModels,
    followPaused,    retryInfo, contextUsage, systemPrompt, forkingEntryId,
    isCompacting, compactError, compactResult, compactQueued, cancelCompactQueue, modelSwitchPending, currentModel, displayModel, modelSwitching, sessionStats, autoCompactionEnabled,
    slashCommands, slashCommandsLoading, queuedMessages, sessionTasks,
    pendingRecovery, recoveryIsImport, resolveRecovery, exportQueueData, importQueueData, stageImport,
    queueTrash, restoreQueueItem, purgeQueueTrash, trashComposerInput, restoreComposerTrash,
    moveQueuedMessage, convertQueuedMessage, recallQueuedMessage, requeueAt, removeQueuedMessage,
    notices: noticeState.visible, extensionDialog, waitingExtensionDialogCount, extensionCustomUi, waitingExtensionCustomUiCount, waitingCustomUis, longLivedCustomUis, extensionStatuses, extensionWidgets, extensionFooter, extensionHeader, respondToExtensionUi, sendExtensionCustomInput, resizeExtensionCustomUi,
    // Web cards (ADR 0008, ported inline) and the id commands go to (#1678, upstream 0.21.0).
    webCardWaits, webCardSources, webCardFallbacks, webCardsRevision, answerWebCard, messageWebCard, fallBackWebCard, commandSessionId,
    
    switchPermissionMode, permissionMode, permissionModes, sessionCapabilities, backendSource, backendUsage, refreshBackendUsage,
    providerHeadersRequest, respondToProviderHeaders,
    interactionRequest, respondToInteraction,
    sessionRequest, respondToSessionRequest,
    isAutoModelSelection: isNew && newSessionModel === null,
    isAutoThinkingSelection: isNew && newSessionThinkingLevel === null,
    defaultModel: newSessionDefaultModel,
    savedDefaultThinkingLevel,
    agentPhase,
    settling,
    isNew,
    editEntryId,
    promptAnchorActive,
    showScrollToBottom,
    // Refs
    sessionAlive,
    sessionIdRef, agentRunningRef, messagesEndRef, scrollContainerRef, runStartedAtRef, lastAgentActivityRef, userScrolledAwayRef,
    lastUserMsgRef, pendingScrollToUserRef, initialScrollDoneRef,
    // Actions
    handleSend, handleAbort, handleRestartStuckSession, startSideChat, handleFork, forkSessionCopy, forkIntoCwd, handleNavigate, handleEditFromStartSend, handleModelChange,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    dismissCompactError,
    handleRecallQueue,
    handleContinueQueue,
    handleBuiltinSlashCommand,
    handleEditContent,
    // Present only while a history edit is pending.
    cancelEdit: editEntryId ? cancelEdit : undefined,
    addNotice,
    dismissNotice,
    setNoticePaused: setPausedNoticeId,
    refreshSessionStats,
    handleToolPresetChange, handleThinkingLevelChange, handleSetDefaultModel, handleSetDefaultThinkingLevel, loadTools, loadSlashCommands, requestArgumentCompletions, loadAllModels, setActiveLeafId, setData, setMessages, loadContext,
    reloadCurrentSession,
    retrySessionLoad,
    scrollToBottom, scrollUserMsgToTop, scrollToMessage,
    dispatch, setAgentRunning, setForkingEntryId,
    aborting,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}
