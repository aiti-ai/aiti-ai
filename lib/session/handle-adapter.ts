/**
 * HandleSessionAdapter — makes any SessionHandle answer the command vocabulary
 * of AgentSessionWrapper.send() and the SSE surface (onEvent/isStreaming/
 * streamingMessage), so the EXISTING frontend chat flow (POST /api/agent/[id]
 * + GET /api/agent/[id]/events) drives provider sessions unmodified.
 *
 * This is the join that lets "new session with a non-local backend" reuse
 * 100% of pi-web's chat UI. Command coverage is capability-aware:
 *
 *   mapped   → prompt/steer/follow_up/abort/get_state/set_model/
 *              set_thinking_level/compact/set_session_name/fork/bash/
 *              abort_bash/get_commands/get_entries
 *   noop     → queue-management family (steering/follow-up queues are
 *              backend-owned; pi-spawn/attach queue inside their process)
 *   fail     → everything else, via UnsupportedCapabilityError (501-ready)
 *
 * Degradations vs local sessions (documented, intentional):
 *   - streamingMessage is a synthetic assistant message rebuilt from
 *     message_update deltas (survives SSE reconnect; not byte-identical to
 *     the SDK's live object).
 *   - `inner` SDK object does not exist → routes needing it (auto-name,
 *     context) fall back to file-based paths or degrade.
 */

import type { AgentMessage, SessionEntry } from "../types.ts";
import type { SessionCapabilities, SessionHandle } from "./types.ts";
import { UnsupportedCapabilityError } from "./types.ts";
import { INITIAL_STREAMING_STATE, streamReducer, type ClientAssistantMessageEvent, type StreamingState } from "../streaming-message.ts";
import { queryProviderQuotaSnapshot } from "./provider-quota.ts";
import { normalizeToolCalls } from "../normalize.ts";
import { parseExternalEntryId } from "../external-session-paging.ts";
import { isNestedToolExecutionEvent, type AnyAgentEvent } from "../agent-event-wire.ts";
import { entryToUiMessage, cacheSessionPath, invalidateSessionListCache, openSessionManager, resolveSessionPath } from "../session-reader.ts";
import { forkSessionBranch, readForkSourceTitle } from "../session-fork.ts";
import { notifySessionCreated } from "../session-created-notify.ts";
import { isHandleRunIntentActive, listAllHandles, removeHandle, setHandleRunIntent } from "./handle-store.ts";
import { noteHandleActivityEvent } from "./handle-activity.ts";
import { outstandingToolCalls, type InFlightToolCall } from "./run-in-flight.ts";
import { findEntryBySession } from "../agent-starter/registry.ts";
import { resolveHandleRecovery, startHandleQueuedRun, stageHandleRecovery, importHandleQueue } from "./handle-queue-recovery.ts";
import { createQueueEntry, loadQueue, loadQueueFile, saveQueue, type QueueEntryInput, type QueueTrashItem } from "../queue-store.ts";
import { releaseReboundWrapper } from "../agent-starter/index.ts";
import { inheritForkHosting } from "./fork-hosting.ts";
import { rememberBridgedCard } from "../web-plugins.ts";

type WrapperCommand = Record<string, unknown>;

type Listener = (event: { type: string; [key: string]: unknown }) => void;

/** Minimal surface copied from AgentSessionWrapper / AgentEventStreamSession. */
/**
 * HandleModel ({id, provider}) → client contract ({provider, modelId}).
 * Routes returning an attach handle's getModel() as context.model must
 * normalize through this: passing it through as-is (shape is {id,…}) leaves
 * the frontend's value.modelId === undefined → the model selector's
 * current-name span renders empty (the root cause of a fully connected data
 * path with only the "display" leg broken).
 */
export function handleModelToClient(
  m?: { id: string; provider: string } | null,
): { provider: string; modelId: string } | null {
  return m && m.provider && m.id ? { provider: m.provider, modelId: m.id } : null;
}

/**
 * Normalize the shapes returned by provider backends' getMessages() (unwrap
 * history-replay messages).
 *
 * pi-family backends (pi/omp spawn, custom-agent delegation) return local
 * session entries ({type:"message", message:{…}}) — message is nested one
 * level deep; dispatching them as-is leaves the frontend without a top-level
 * role and the message area renders empty (the root cause of spawn sessions
 * "showing no AI replies"). Adapt per item shape:
 *   - pi entry (has type, no top-level role) → the same authoritative
 *     conversion as the file path, entryToUiMessage (unwraps message; converts
 *     compaction/branch_summary/custom_message to UI messages; drops
 *     non-message entries like model_change/session_info);
 *   - direct message shape ({role,…} of cursor/claude/codebuddy/echo) →
 *     normalized as-is.
 */
function normalizeHandleMessages(items: unknown[]): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.type === "string" && !("role" in rec)) {
      const msg = entryToUiMessage(rec as unknown as SessionEntry, {});
      if (msg) out.push(msg);
      continue;
    }
    out.push(normalizeToolCalls(rec as unknown as AgentMessage));
  }
  return out;
}

export interface WrappedSessionLike {
  readonly sessionId: string;
  readonly cwd: string;
  /** Backend tag (provider type tail); undefined for local sessions. */
  readonly source: string;
  isAlive(): boolean;
  isRunning(): boolean;
  /** Current backend model (attach/spawn reach the handle directly; local wrappers may omit it — callers use ?.()). Note the shape is {id, provider}; normalize via handleModelToClient before returning it as context.model. */
  getModel?(): { id: string; provider: string } | undefined;
  /** Current reasoning level reported by the backend, when it has one. Absent = unknown. */
  getThinkingLevel?(): string | undefined;
  send(command: WrapperCommand): Promise<unknown>;
  /** Server-synthesized event injection point (optional): e.g. re-emitting a prompt_error that arrives late after a 202 acceptance (lib/agent-command-accept). */
  emit?(event: { type: string; [key: string]: unknown }): void;
  onEvent(listener: Listener): () => void;
  /** SSE reconnect snapshot (AgentEventStreamSession contract). */
  readonly isStreaming: boolean;
  readonly streamingMessage: unknown;
  waitUntilReady?(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Start time of the current turn (set on agent_start/turn_start, cleared on
 *  agent_settled) — stored per handle in a module-level WeakMap: the adapter is
 *  a per-request throwaway object (resolveAnySession/attachIfBridged news one
 *  up each time), so storing it on the instance would mean a new instance after
 *  the page reopens forever misses this turn's agent_start, get_state sends
 *  undefined, and the frontend timer resets to zero and restarts (verified
 *  2026-09-16). Handles live across requests in handle-store; the WeakMap
 *  shares that lifetime, so record/clear by any instance is globally visible. */
const runStartedAtByHandle = new WeakMap<SessionHandle, number>();

/**
 * Calls still running on each handle (fork): tracked in dispatch() — every handle
 * backend's normalized tool_execution_* events flow through it (zcode/qoder/
 * codebuddy emit pi-native ones themselves; the ACP driver synthesizes them) — and
 * read by get_state via runningToolCallsView(). Module-level WeakMap for the same
 * reason as runStartedAtByHandle: adapters are per-request throwaways, handles live
 * in handle-store. Cleared at agent_settled / agent_end (a call aborted mid-run
 * never sends completed/failed — no phantom calls past the turn). Nested calls
 * (parentToolCallId) are excluded, same criteria as the wrapper's tracker.
 */
const activeToolCallsByHandle = new WeakMap<SessionHandle, Map<string, { name: string; startedAt: number }>>();

/**
 * Last terminal run event (agent_end / agent_settled) this host observed per handle,
 * epoch ms. The transcript read must never resurrect a run that already ended: a
 * stopped/killed turn can leave its assistant tool call as the newest transcript
 * message, and that dangling entry would otherwise read as "still running" forever.
 * Keyed by the handle (module-level): adapters are per-request throwaways.
 */
const runSettledAtByHandle = new WeakMap<SessionHandle, number>();

/**
 * "Needs an answer" event families (the session request card state machines on the
 * frontend). Backends replay outstanding ones synchronously from subscribe() — i.e.
 * inside this constructor, before the SSE route attaches its listener — so they are
 * buffered here and delivered to the first consumer instead of being dropped.
 * Their *_expired counterparts evict the buffered frame (a closed turn must not
 * resurrect a dead card).
 */
const PENDING_ASK_EVENTS = new Set(["interaction_request", "provider_runtime_headers_request", "extension_ui_request"]);
const PENDING_ASK_EXPIRED = new Set(["interaction_expired", "provider_headers_expired"]);
/** Same requestId re-replayed overwrites; a cap keeps a listener-less adapter bounded. */
const PENDING_ASK_CAP = 16;

/**
 * Backend-owned queue trash (queue keeper undo).
 *
 * `remove_queue_item` reports the entry it took out, and the panel's undo bar can put it
 * back. The backend keeps no trash of its own, so what we handed out is remembered here
 * and replayed through `queueManage({action:"requeue"})`. Module-level on purpose: an
 * adapter instance is created per request, so an instance field would miss the undo that
 * arrives on a later request.
 */
const BACKEND_QUEUE_TRASH = new Map<string, {
  /** Public trash item (what the queue panel lists). */
  item: QueueTrashItem;
  /** Original position, for the put-back. */
  index: number;
  /** Attachments, so a restore keeps them (the panel's undo/trash list has no payload). */
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
}>();
const BACKEND_QUEUE_TRASH_LIMIT = 100;

/** Trash items of one session, newest last (the panel renders them in that order). */
function backendTrashFor(handleId: string): QueueTrashItem[] {
  const prefix = `${handleId}:`;
  return [...BACKEND_QUEUE_TRASH.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, entry]) => entry.item);
}

export class HandleSessionAdapter implements WrappedSessionLike {
  readonly handle: SessionHandle;

  /** Capability declaration surfaced for the state routes (the client reads
   *  liveState.capabilities): mirrors the wrapped handle's own declaration. */
  get capabilities(): SessionCapabilities {
    return this.handle.capabilities;
  }

  private listeners = new Set<Listener>();
  private unsubscribe: () => void;
  private _isStreaming = false;
  /** Last session_backend_dead reason (D4): surfaced via get_state.backendDeadReason. */
  private backendDeadReason: string | null = null;
  private partialText = "";
  private partialActive = false;
  /** Partial assistant message maintained with the client's reducer (thinking / text
   *  blocks by contentIndex): the fallback snapshot for backends that keep no
   *  in-flight segment of their own (see getStreamingMessage). */
  private streamState: StreamingState = INITIAL_STREAMING_STATE;
  private lastModel: { id: string; provider: string } | undefined;
  private pendingAsks: unknown[] = [];

  readonly source: string;
  /**
   * Persist a backend-owned queue snapshot to `<session>.queue.json`.
   *
   * Provider sessions keep their queue inside their own process: when that process
   * restarts (a TUI pi restart, a spawn child dying) the queue is gone with no trace.
   * In-process sessions solved this by mirroring to the sidecar, and the recovery dialog
   * already re-queues handle sessions from that file — but nothing ever wrote it for a
   * provider session, so the entries were lost. Writes are coalesced (latest snapshot
   * wins, one write at a time) and never block the event path.
   */
  private persistBackendQueue(snapshot: { steering: string[]; followUp: string[] }): void {
    if (!this.sidecarPath()) return;
    // Last queue state seen on a frame — the exit sync (below) needs it even after
    // the coalesced write consumed pendingQueueSnapshot.
    this.lastKnownQueue = snapshot;
    this.pendingQueueSnapshot = snapshot;
    if (this.queueSnapshotWriting) return;
    this.queueSnapshotWriting = true;
    void (async () => {
      try {
        while (this.pendingQueueSnapshot) {
          const groups = this.pendingQueueSnapshot;
          this.pendingQueueSnapshot = null;
          await this.writeQueueSidecar(groups);
        }
      } finally {
        this.queueSnapshotWriting = false;
      }
    })();
  }

  /** Sidecar key: the file passed at construction, else whatever the handle reports.
   *  Adapters are also created from id-only resolution paths (no file in hand), and the
   *  handle learns it from the backend's get_state. */
  private sidecarPath(): string | undefined {
    if (this.queueSidecarFile) return this.queueSidecarFile;
    if (this.sidecarFromEvent) return this.sidecarFromEvent;
    try {
      const fromHandle = (this.handle as unknown as { getSessionFile?: () => string | undefined }).getSessionFile?.();
      return fromHandle && fromHandle.endsWith(".jsonl") ? fromHandle : undefined;
    } catch {
      return undefined;
    }
  }

  private async writeQueueSidecar(groups: { steering: string[]; followUp: string[] }): Promise<void> {
    const file = this.sidecarPath();
    if (!file) return;
    // Attachments are not in the queue text; queueExport knows them (attach / pi / omp).
    let live: Array<{ kind?: string; text?: string; images?: Array<{ type?: unknown; data?: string; mimeType?: string }> }> = [];
    try {
      const exported = await this.handle.queueExport?.();
      live = Array.isArray(exported?.live) ? (exported!.live as typeof live) : [];
    } catch { /* backend without export: text-only sidecar */ }
    const imagesFor = (kind: "steer" | "followUp", text: string): QueueEntryInput["images"] => {
      const hit = live.find((e) => (e.kind === kind || e.kind === undefined) && e.text === text);
      const imgs = (hit?.images ?? []).filter((im) => im && typeof im.data === "string" && im.data.length > 0);
      return imgs.length ? (imgs as QueueEntryInput["images"]) : undefined;
    };
    const entries = [
      ...groups.steering.map((text) => createQueueEntry("steer", text, imagesFor("steer", text))),
      ...groups.followUp.map((text) => createQueueEntry("followUp", text, imagesFor("followUp", text))),
    ];
    try {
      saveQueue(file, entries, loadQueueFile(file).trash);
    } catch { /* persistence is best effort: never disturb the session */ }
  }


  /** Session file this adapter serves — the queue sidecar key. Only backend-owned
   *  queues need it (their queue dies with the backend process). */
  private readonly queueSidecarFile?: string;
  private pendingQueueSnapshot: { steering: string[]; followUp: string[] } | null = null;
  /** Session file learned from a queue_update frame (the backend knows it best). */
  private sidecarFromEvent?: string;
  private queueSnapshotWriting = false;
  /** Last queue snapshot seen on a queue_update frame (null = no frame yet). Feeds the
   *  backend-exit sidecar sync — the frames that keep the sidecar fresh stop the moment
   *  the backend dies, so this is the freshest queue knowledge we will ever have. */
  private lastKnownQueue: { steering: string[]; followUp: string[] } | null = null;

  /**
   * Backend exit → sidecar sync (2026-12-12 boundary patch).
   *
   * The sidecar mirrors a backend-owned queue, but the frames that keep it fresh stop
   * when the backend dies. When the backend exits with a last-KNOWN-empty queue — a
   * recent empty frame, or a spawn/attach-time get_state that reported zero pending
   * (handle.initialQueueEmpty) with no non-empty frame since — the queue was drained
   * before death: the sidecar's live entries are stale copies of already-delivered
   * messages and would resurface as a false recovery dialog once the wrapper is
   * relaunched (its new registry createdAt no longer covers their queuedAt). An unknown
   * or non-empty last-known queue leaves the sidecar untouched: those entries may
   * really be lost, which is exactly what recovery is for. Trash is never touched.
   */
  private syncSidecarOnBackendExit(): void {
    const file = this.sidecarPath();
    if (!file) return;
    const knownEmpty = this.lastKnownQueue !== null
      ? this.lastKnownQueue.steering.length === 0 && this.lastKnownQueue.followUp.length === 0
      : this.readInitialQueueEmpty() === true;
    if (!knownEmpty) return;
    const { trash } = loadQueueFile(file);
    saveQueue(file, [], trash);
    console.log(`[handle-adapter] backend exited with an empty last-known queue — cleared stale sidecar entries (${file})`);
  }

  private readInitialQueueEmpty(): boolean | undefined {
    try {
      const value = (this.handle as unknown as { initialQueueEmpty?: unknown }).initialQueueEmpty;
      return typeof value === "boolean" ? value : undefined;
    } catch {
      return undefined;
    }
  }

  constructor(handle: SessionHandle, sessionFile?: string) {
    this.handle = handle;
    this.queueSidecarFile = sessionFile || undefined;
    this.source = handle.source;
    this.lastModel = handle.getModel();
    try {
      console.log(`[handle-adapter] ctor id=${handle.id} hasPendingFrames=${typeof (handle as unknown as { pendingExtensionUiFrames?: unknown }).pendingExtensionUiFrames}`);
    } catch { /* diag */ }

    this.unsubscribe = handle.subscribe((rawEvent) => {
      this.dispatch(rawEvent as Record<string, unknown>);
    });
    // rpc-ui-bridge: replay the backend's outstanding component-UI frames so a
    // page that (re)connects after the frame was emitted still gets the card
    // (same contract as the wrapper's pendingUiRequests replay for local
    // sessions; goes through dispatch → bufferAsk while no SSE consumer is
    // attached, and is delivered by onEvent's first-consumer replay).
    try {
      const frames = (handle as unknown as {
        pendingExtensionUiFrames?: () => Array<Record<string, unknown>>;
      }).pendingExtensionUiFrames?.() ?? [];
      console.log(`[handle-adapter] replay outstanding ext-ui frames: ${frames.length} (source=${handle.source})`);
      for (const frame of frames) this.dispatch(frame);
    } catch (e) {
      console.log(`[handle-adapter] ext-ui replay failed: ${e instanceof Error ? e.message : String(e).slice(0, 80)}`);
    }
  }

  /** Server-synthesized event injection point: runs through exactly the same normalization/streaming-state/dispatch pipeline as backend events. */
  emit(event: { type: string; [key: string]: unknown }): void {
    this.dispatch({ ...event });
  }

  private dispatch(rawEvent: Record<string, unknown>): void {
    // Reverse-RPC frames (bridge tool-call forwarding from the TUI) are not
    // events — old handles would emit them into the stream as events, making the
    // frontend render an "unknown error"; double defense here: regardless of
    // handle version, this type is always dropped at the adapter (the real
    // consumer is AttachSessionHandle.handleAitiBridgeReq at the socket layer)
    if (rawEvent.type === "aiti_bridge_req") return;
    // Normalize synthesized events → the local event vocabulary (the frontend's
    // streaming rendering depends on exact shapes; see the normalize comment)
    const merged = this.normalize(rawEvent);
    const event = { ...rawEvent, ...merged } as Record<string, unknown>;
    const type = String(event.type ?? "");
    // Host-gathered run activity for the running-sessions dropdown (handle sessions do
    // not dispatch extension agent hooks). Never let it break the event pipeline.
    try { noteHandleActivityEvent(this.handle, type, event); } catch { /* activity is best-effort */ }
    // Backend-owned queue → sidecar: the queue lives in the backend process and is lost
    // when that process restarts (see persistBackendQueue).
    if (type === "queue_update") {
      // Backends that own their queue usually report the session file on the frame
      // (adapters are also built from id-only paths that never see the file).
      if (typeof event.sessionFile === "string" && event.sessionFile.endsWith(".jsonl")) {
        this.sidecarFromEvent = event.sessionFile;
      }
      this.persistBackendQueue({
        steering: Array.isArray(event.steering) ? (event.steering as unknown[]).map(String) : [],
        followUp: Array.isArray(event.followUp) ? (event.followUp as unknown[]).map(String) : [],
      });
    }
    // A bridged claim carries the card's module text (rpc-ui-bridge): remember it per
    // session, so the call still draws its card once the request is answered.
    if (type === "extension_ui_request") {
      const claim = (event as { webCard?: { source?: unknown } }).webCard;
      const toolName = (event as { toolName?: unknown }).toolName;
      if (typeof claim?.source === "string" && typeof toolName === "string") {
        try { rememberBridgedCard(this.handle.id, toolName, claim.source); } catch { /* best effort */ }
      }
    }
    // Track streaming state for the SSE surface
    if (type === "agent_start" || type === "turn_start") {
      // A `resumed` agent_start is an adoption/bootstrap readiness announcement, not a
      // run start (qoder emits one after every attach — even for an idle backend; zcode
      // only when a turn was still running at adoption). The frontend's SSE handler
      // already claims no run for it; the adapter must agree, or get_state/connected
      // frames report a phantom run and a session that was merely OPENED shows "running"
      // forever (observed 2026-12-01: opening an old qodercn session lit the pulse chip
      // with a timer that never settled — the idle reconcile is throttled while the SSE
      // heartbeats, and the missing agent_end never arrives). Still count it when the
      // handle itself says a turn is running: zcode's adopt-mid-turn keeps its real run
      // (and timer origin) visible through its own isRunning flag.
      if ((event as { resumed?: unknown }).resumed !== true || this.handle.isRunning()) {
        this._isStreaming = true;
        setHandleRunIntent(this.handle, true, { sessionFile: this.sidecarPath() });
        // ??= semantics: replayed/duplicate agent_start does not reset to zero;
        // settled already cleared it, so the next turn naturally starts a new point
        if (!runStartedAtByHandle.has(this.handle)) runStartedAtByHandle.set(this.handle, Date.now());
      }
    }
    if (type === "agent_settled") {
      runStartedAtByHandle.delete(this.handle);
      setHandleRunIntent(this.handle, false);
      runSettledAtByHandle.set(this.handle, Date.now());
    }
    if (type === "agent_settled" || type === "agent_end") this._isStreaming = false;
    // Fork: track the calls still running (see activeToolCallsByHandle). End removes
    // even without a result — the synthesized/native end only closes the phase entry;
    // the settle paths drop whatever an abort left behind.
    if (type === "tool_execution_start" || type === "tool_execution_end") {
      const activeToolCalls = activeToolCallsByHandle.get(this.handle) ?? new Map();
      const toolCallId = (event as { toolCallId?: unknown }).toolCallId;
      if (type === "tool_execution_start") {
        if (typeof toolCallId === "string" && !isNestedToolExecutionEvent(event as AnyAgentEvent)) {
          const name = (event as { toolName?: unknown }).toolName;
          activeToolCalls.set(toolCallId, { name: typeof name === "string" && name ? name : "tool", startedAt: Date.now() });
          activeToolCallsByHandle.set(this.handle, activeToolCalls);
        }
      } else if (typeof toolCallId === "string") {
        activeToolCalls.delete(toolCallId);
        activeToolCallsByHandle.set(this.handle, activeToolCalls);
      }
    }
    if (type === "agent_settled" || type === "agent_end") {
      const activeToolCalls = activeToolCallsByHandle.get(this.handle);
      if (activeToolCalls && activeToolCalls.size > 0) activeToolCalls.clear();
    }
    if (type === "agent_end" && (event as { willRetry?: unknown }).willRetry !== true) {
      // agent_end closes a turn, not necessarily the run: pi emits willRetry:true
      // when it is about to retry an error. Other backends' plain agent_end is a
      // genuine terminal boundary — keeping the intent past it would be a fake
      // running indicator, so only an explicit continuation holds the window.
      setHandleRunIntent(this.handle, false);
      runSettledAtByHandle.set(this.handle, Date.now());
    }
    if (type === "session_backend_dead") {
      // D4: remember why the backend died so get_state can tell the page (and
      // the user) what happened instead of a bare "not running".
      const reason = String((event as { reason?: unknown }).reason ?? "").trim();
      if (reason) this.backendDeadReason = reason;
      this.syncSidecarOnBackendExit();
    }

    // Rebuild a partial assistant message from deltas (snapshot source). The
    // reducer is the client's own: *_start/*_delta events carry a contentIndex,
    // and only the message_start snapshot seeds the block array (text and
    // thinking each occupy their own block, so a reload mid-thinking renders it).
    if (type === "message_start" && (event.role ?? "assistant") === "assistant") {
      this.partialText = "";
      this.partialActive = true;
      const message = (event as { message?: unknown }).message;
      const seed = message && typeof message === "object"
        ? message
        : {
          role: "assistant",
          content: [],
          model: this.lastModel?.id ?? "",
          provider: this.lastModel?.provider ?? "",
        };
      this.streamState = streamReducer(INITIAL_STREAMING_STATE, { type: "snapshot", message: seed as AgentMessage });
    }
    if (type === "message_update") {
      const deltaEvent = (event as { assistantMessageEvent?: unknown }).assistantMessageEvent;
      if (deltaEvent && typeof deltaEvent === "object") {
        this.streamState = streamReducer(this.streamState, {
          type: "delta",
          event: deltaEvent as ClientAssistantMessageEvent,
        });
      }
    }
    if (type === "message_update" && typeof event.delta === "string") {
      this.partialText += event.delta;
    }
    if (type === "message_end") {
      const msg = event.message as { content?: Array<{ type?: string; text?: string }> | string } | undefined;
      // content may be a string (a valid UserMessage shape, e.g. the user bubble
      // of a backend steer/follow-up turn) — only arrays can be searched with find
      const finalText = typeof event.text === "string"
        ? event.text
        : Array.isArray(msg?.content)
          ? msg.content.find((b) => b.type === "text")?.text
          : typeof msg?.content === "string"
            ? msg.content
            : undefined;
      if (finalText !== undefined && this.partialActive) this.partialText = finalText;
      this.partialActive = false;
      // A card's message_end closes the host's streaming bubble (same as the
      // client reducer's `end`); the next segment reopens with message_start.
      this.streamState = INITIAL_STREAMING_STATE;
    }
    if (type === "agent_settled" || type === "agent_end") {
      this.partialActive = false;
      this.streamState = INITIAL_STREAMING_STATE;
    }

    if (type === "model_select" && event.model) {
      this.lastModel = event.model as { id: string; provider: string };
    }

    if (this.listeners.size === 0) {
      this.bufferAsk(event, type);
      return;
    }
    // Ask frames are buffered even while being delivered live: a page reload
    // drops the listener, and the next connect replays from this buffer — a
    // card that was delivered only live would be lost mid-question (TUI
    // attach, where the agent keeps waiting on the answer). bufferAsk's
    // dedupe/close-eviction keeps the buffer honest.
    if (PENDING_ASK_EVENTS.has(type)) this.bufferAsk(event, type);
    for (const l of this.listeners) l(event as Parameters<Listener>[0]);
  }

  /**
   * No consumer attached yet (adapter construction replays the backend's outstanding
   * asks; a dropped SSE connection leaves the adapter listener-less too): hold the ask
   * frames so the next onEvent gets them, and evict the ones an expiry already closed.
   */
  private bufferAsk(event: Record<string, unknown>, type: string): void {
    // extension_ui_request frames (rpc-ui-bridge) carry `id` (the rpc wire
    // convention); interaction_request projections carry `requestId` — accept both.
    const requestId = typeof event.requestId === "string"
      ? event.requestId
      : typeof event.id === "string" ? event.id : "";
    if (!requestId) return;
    const kept = this.pendingAsks.filter((e) => {
      const k = typeof (e as { requestId?: string }).requestId === "string"
        ? (e as { requestId?: string }).requestId
        : typeof (e as { id?: string }).id === "string" ? (e as { id?: string }).id : "";
      return k !== requestId;
    });
    // rpc-ui-bridge close frames (method "custom", closed) evict the buffered open
    // card instead of being buffered themselves.
    if (type === "extension_ui_request" && event.closed === true) {
      this.pendingAsks = kept;
      return;
    }
    if (PENDING_ASK_EXPIRED.has(type)) {
      this.pendingAsks = kept;
      return;
    }
    if (!PENDING_ASK_EVENTS.has(type)) return;
    kept.push(event);
    this.pendingAsks = kept.slice(-PENDING_ASK_CAP);
  }

  /** Current backend model (attach/spawn etc. read the handle directly; locally same as lastModel). */
  getModel(): { id: string; provider: string } | undefined {
    return this.handle.getModel() ?? this.lastModel;
  }

  /** The backend's live reasoning level, when it reports one (state queries and the
   *  session read's `context.thinkingLevel` both read it here). */
  getThinkingLevel(): string | undefined {
    return this.handle.getThinkingLevel?.();
  }

  /** Tool calls the transcript says are still in flight (see run-in-flight.ts). */
  private transcriptToolsInFlight(): InFlightToolCall[] {
    // A dead backend is idle regardless of what its transcript ends with: the wrapper /
    // facade closing is the terminal evidence (never let a crash read as running).
    if (!this.handle.alive()) return [];
    const file = this.sidecarPath();
    if (!file) return [];
    const calls = outstandingToolCalls(file);
    if (calls.length === 0) return [];
    // A terminal run event after the call means the call is a dangling leftover (an
    // aborted/killed tool whose result never landed), not a live one. The handle's own
    // view covers replayed events a fresh adapter never saw (pi spawn keeps it).
    let settledAt = runSettledAtByHandle.get(this.handle) ?? 0;
    try {
      const fromHandle = (this.handle as { getRunSettledAt?: () => number | undefined }).getRunSettledAt?.();
      if (typeof fromHandle === "number" && fromHandle > settledAt) settledAt = fromHandle;
    } catch { /* probe only */ }
    if (settledAt > 0 && calls[0].startedAt <= settledAt) return [];
    try {
      // A wrapper that spawned AFTER the call cannot be executing it: resume never
      // re-runs a past tool call, so such an entry is a leftover of a killed process
      // (the age window in run-in-flight.ts covers the no-registry backends).
      const entry = findEntryBySession(this.handle.id);
      if (entry?.createdAt && calls[0].startedAt < entry.createdAt) return [];
    } catch { /* registry unreadable: the age window still guards the claim */ }
    return calls;
  }

  /** Calls still running (fork, adapter-tracked — see activeToolCallsByHandle):
   *  get_state.runningTools' source for every handle backend. Empty = known-none. */
  runningToolCallsView(): { id: string; name: string; elapsedMs: number }[] {
    const map = activeToolCallsByHandle.get(this.handle);
    if (!map || map.size === 0) return [];
    const now = Date.now();
    return [...map].map(([id, entry]) => ({
      id,
      name: entry.name || "tool",
      elapsedMs: Math.max(0, now - entry.startedAt),
    }));
  }

  /**
   * Normalize backend-synthesized events into the event vocabulary the frontend
   * already understands. Returns the subset of fields to override (merged with
   * the original event before dispatch); events already in native shape return
   * an empty merge.
   *
   * Key contract (missing either breaks rendering):
   *   - message_update must carry assistantMessageEvent{text_delta,contentIndex,delta}
   *     — toClientAgentEvent drops entire events lacking it (streaming never
   *     reaches the screen)
   *   - message_end must carry the full message:{role,content} — the reducer
   *     relies on it to append the final message
   */
  private normalize(raw: Record<string, unknown>): Partial<Record<string, unknown>> & { type?: string } {
    const type = String(raw.type ?? "");

    if (type === "message_update" && typeof raw.delta === "string" && raw.assistantMessageEvent === undefined) {
      return { type: raw.type as string, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: raw.delta } };
    }

    if (type === "message_end" && raw.message === undefined) {
      const text = typeof raw.text === "string" ? raw.text : this.partialText;
      return {
        type: raw.type as string,
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
          ...(this.lastModel ? { model: this.lastModel.id, provider: this.lastModel.provider } : {}),
        },
      };
    }

    return {};
  }

  // ---- AgentEventStreamSession surface --------------------------------------

  get isStreaming(): boolean {
    return this._isStreaming || this.handle.isRunning();
  }

  get streamingMessage(): unknown {
    // The handle's own in-flight segment is authoritative (this adapter is
    // rebuilt per request, so it never saw what streamed before the reload).
    const fromHandle = typeof this.handle.getStreamingMessage === "function"
      ? this.handle.getStreamingMessage()
      : undefined;
    if (fromHandle) return fromHandle;
    const tracked = this.streamState.streamingMessage;
    if (tracked && tracked.content.length > 0) return tracked;
    if (!this.partialText) return undefined;
    return {
      role: "assistant",
      content: [{ type: "text", text: this.partialText }],
      stopReason: undefined,
    };
  }

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    if (this.pendingAsks.length) {
      const buffered = this.pendingAsks;
      this.pendingAsks = [];
      for (const event of buffered) {
        try {
          listener(event as Parameters<Listener>[0]);
        } catch { /* one failing consumer must not swallow the rest of the backlog */ }
      }
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---- basics -----------------------------------------------------------------

  get sessionId(): string {
    return this.handle.id;
  }

  get cwd(): string {
    return (this.handle as { cwd?: string }).cwd ?? "";
  }

  isAlive(): boolean {
    return this.handle.alive();
  }

  isRunning(): boolean {
    return this.handle.isRunning() || this.isCompacting();
  }

  /** Live compaction state reported by backends that track it (pi spawn). */
  private isCompacting(): boolean {
    try {
      const fn = (this.handle as { isCompacting?: () => boolean }).isCompacting;
      return typeof fn === "function" ? Boolean(fn.call(this.handle)) : false;
    } catch {
      return false;
    }
  }

  async waitUntilReady(): Promise<void> {
    // Backend handles may bootstrap asynchronously (ACP initialize + session/load, external
    // CLI resume): a read that lands mid-bootstrap projects a half-built history — an empty
    // transcript that the page never re-reads (observed 2026-11-23, qoder). Delegate to the
    // handle's own seam when it has one; handles without it are addressable immediately.
    const ready = (this.handle as { waitUntilReady?: () => Promise<void> }).waitUntilReady;
    if (typeof ready === "function") await ready.call(this.handle);
  }

  async shutdown(): Promise<void> {
    this.unsubscribe();
    await this.handle.dispose();
  }

  private fail(command: string, capability?: string): never {
    throw new UnsupportedCapabilityError(capability ?? command, this.handle.source);
  }

  /**
   * Entry ids of the UI message list this handle's context projection serves.
   *
   * A bridged/spawn session answers GET /api/sessions/[id] through the handle, whose raw
   * entries carry no client-visible ids for the attach family — the route synthesizes
   * `ext-<i>` position ids (lib/external-session-paging.ts). Commands that echo such an id
   * back (fork from a message, quote-fork, tree moves) must land on a real pi entry, so
   * rebuild the exact list the client saw: the handle's get_messages, filtered like
   * normalizeHandleMessages (= entryToUiMessage drops non-message entries), then the file
   * as a fallback for backends whose get_messages is unavailable.
   */
  private async projectedEntryIds(h: SessionHandle): Promise<string[]> {
    const collect = (items: unknown[]): string[] => {
      const ids: string[] = [];
      for (const item of items) {
        const rec = item as Record<string, unknown> | null;
        // Direct message shapes (cursor/claude/echo) have no entry id at all: such a
        // backend cannot be addressed by a file entry, so the list is unusable.
        if (!rec || typeof rec.type !== "string" || "role" in rec || typeof rec.id !== "string") return [];
        if (entryToUiMessage(rec as unknown as SessionEntry, {})) ids.push(rec.id);
      }
      return ids;
    };
    try {
      const ids = collect((await h.getMessages?.()) ?? []);
      if (ids.length) return ids;
    } catch { /* fall through to the file */ }
    const sourcePath = await resolveSessionPath(h.id);
    if (!sourcePath) return [];
    try {
      return collect(openSessionManager(sourcePath).getEntries() as unknown[]);
    } catch {
      return [];
    }
  }

  /** `ext-<i>` (handle projection position) → the real entry id there; any other id passes through. */
  private async resolveProjectedEntryId(h: SessionHandle, id: string): Promise<string> {
    const index = parseExternalEntryId(id);
    if (index === null) return id;
    const ids = await this.projectedEntryIds(h);
    return ids[index] ?? id;
  }

  /**
   * File-level branch copy for a handle whose session lives in a pi file (pi spawn).
   *
   * `target` is a user message entry id to fork BEFORE it (pi's RPC semantics);
   * undefined copies up to the file's own leaf (fork_branch, the composer's
   * "new session"). Runs pi-web's own fork machinery — the same path the sidebar's
   * Fork uses — so the live backend process keeps the source session untouched.
   * `target` may also be a projection position id (`ext-<i>`, what the bridged/spawn
   * context route hands the client) — it is mapped onto the real entry first.
   */
  private async forkFileBranch(
    h: SessionHandle,
    target: string | undefined,
  ): Promise<{ cancelled: boolean; newSessionId?: string }> {
    const sourcePath = await resolveSessionPath(h.id);
    if (!sourcePath) return { cancelled: true };
    const manager = openSessionManager(sourcePath);
    let cutLeafId: string | null | undefined;
    if (target) {
      let entry = manager.getEntry(target);
      if (!entry) {
        const mapped = await this.resolveProjectedEntryId(h, target);
        if (mapped !== target) entry = manager.getEntry(mapped);
      }
      if (!entry) throw new Error(`Invalid entry ID for forking: ${target}`);
      // A user message is the fork point itself (the copy ends at its parent; null =
      // before the first entry). Any other entry is copied up to itself, as navigating
      // there would show it.
      cutLeafId = entry.type === "message" && entry.message.role === "user" ? (entry.parentId ?? null) : entry.id;
    }
    const sourceTitle = await readForkSourceTitle(sourcePath);
    const fork = forkSessionBranch(sourcePath, cutLeafId, sourceTitle);
    cacheSessionPath(fork.sessionId, fork.path);
    invalidateSessionListCache();
    // The copy inherits the source's detached hosting (a wrapper-hosted source must not
    // hand its fork to an in-process runtime). See lib/session/fork-hosting.ts.
    await inheritForkHosting(h.id, fork.sessionId, manager.getCwd());
    // Same creator-side notification the local fork paths send: the row shows up in
    // the sidebar immediately (the shell switches to it right after).
    notifySessionCreated(fork.sessionId, manager.getCwd(), target ? "fork" : "fork_branch");
    return { cancelled: false, newSessionId: fork.sessionId };
  }

  // ---- command mapping ----------------------------------------------------------

  async send(command: WrapperCommand): Promise<unknown> {
    try {
      return await this.dispatchCommand(command);
    } catch (error) {
      // A backend that died under this adapter (wrapper reaped/restarted, or the single-client
      // slot was superseded) leaves a dead handle in the store: every later read and send fails
      // with "not running", the page just looks blank, and a prompt silently never runs
      // (2026-11-23). Evict it so the next request re-attaches a live handle.
      const message = error instanceof Error ? error.message : String(error);
      if (!this.handle.alive() && /not running|not alive|dead|closed/i.test(message)) {
        for (const [key, stored] of listAllHandles()) {
          if (stored === this.handle) removeHandle(key);
        }
      }
      throw error;
    }
  }

  private async dispatchCommand(command: WrapperCommand): Promise<unknown> {
    const h = this.handle;
    const type = String(command.type ?? "");
    const cap = <K extends keyof typeof h.capabilities>(k: K) => {
      if (!h.capabilities[k]) {
        console.log(`[handle-adapter] cap fail: type=${type} cap=${String(k)} handle=${h.id} caps=${JSON.stringify({ customUiResult: h.capabilities.customUiResult, customUiMessage: h.capabilities.customUiMessage, extensionUiInput: h.capabilities.extensionUiInput })}`);
        this.fail(type, String(k));
      }
    };

    switch (type) {
      case "prompt": {
        const submission = await h.prompt(String(command.message ?? ""), {
          ...(Array.isArray(command.images) ? { images: command.images as never[] } : {}),
          ...(Array.isArray(command.files) ? { files: command.files as never[] } : {}),
          ...(command.streamingBehavior === "steer" || command.streamingBehavior === "followUp"
            ? { streamingBehavior: command.streamingBehavior }
            : {}),
        });
        // A backend that queued the message (it was busy, the caller believed it idle)
        // says so; answer like the in-process compaction parking does, so the page
        // drops its optimistic bubble instead of showing the same text twice —
        // once as a sent message, once as the queue row that will actually run.
        return submission && submission.queued ? { queued: true } : null;
      }

      case "steer":
        cap("steer");
        await h.steer!(String(command.message ?? ""), Array.isArray(command.images) ? command.images : undefined);
        return null;

      case "follow_up":
        cap("followUp");
        await h.followUp!(String(command.message ?? ""), Array.isArray(command.images) ? command.images : undefined);
        return null;

      case "abort": {
        // pi backends keep the queue on Stop and return nothing; a backend that still recalls
        // queued prompts returns them so the composer can restore them (legacy path).
        const recalled = await h.abort();
        return (recalled as unknown) ?? null;
      }

      case "get_state": {
        // rpc-ui-bridge: a tool parked on a component UI keeps the session
        // "running" (upstream rpc get_state reports isStreaming=false there,
        // which made the page judge the session idle, skip the event stream,
        // and never render the pending card).
        const capd = h as unknown as {
          pendingUiCount?: () => number;
          pendingUiTools?: () => Array<{ id: string; name: string }>;
        };
        const pendingUi = typeof capd.pendingUiCount === "function" ? capd.pendingUiCount() : 0;
        const pendingTools = typeof capd.pendingUiTools === "function" ? capd.pendingUiTools() : [];
        // The reasoning level lives in the backend process. A backend that reports it answers
        // here; one that does not leaves the field out so the page keeps the level its session
        // read derived from the transcript. A hardcoded placeholder here made every
        // handle-hosted session (pi spawn/attach) report "off" — switching sessions visibly
        // reset a `max` session's composer to off while the agent still ran at max.
        const thinkingLevel = h.getThinkingLevel?.();
        // Permission surface (presence-based, like the fields above): the composer's mode
        // dropdown needs the mode in effect and the declared list, or it renders "Default"
        // forever. Read once — a backend's reader may consult its live process.
        const permissionMode = h.getPermissionMode?.();
        // Widgets and statuses are one-way frames a page only sees while it is connected.
        // A backend that keeps them (pi spawn) reports them here, so opening the session
        // later — or reloading — draws what the session is showing.
        const displays = h as unknown as {
          extensionWidgets?: () => Array<{ key: string; lines: string[]; placement: "aboveEditor" | "belowEditor" }>;
        };
        const extensionWidgets = typeof displays.extensionWidgets === "function" ? displays.extensionWidgets() : [];
        // Event-derived running state can lose a run across a reattach (the wrapper
        // journal is a ring and may have evicted agent_start) and a silent tool emits no
        // frames at all — the transcript's newest message is the durable "tool still in
        // flight" signal. Without it a long silent tool reads as idle and the session is
        // judged dead (2026-12-10 report: a 45-minute CI wait).
        const trackedTools = this.runningToolCallsView();
        // Always consult the transcript, even when event-tracked calls exist: a live
        // adapter can hold a tracked call while the handle's own running flag is stale
        // (reattach), and gating the read on "no tracked calls" let exactly that state
        // read as idle (2026-12-10, prod restart mid-run).
        const transcriptTools = this.transcriptToolsInFlight().map((call) => ({
          id: call.id,
          name: call.name,
          elapsedMs: Math.max(0, Date.now() - call.startedAt),
        }));
        if (transcriptTools.length > 0) {
          // Light the sidebar's running set and give the intent window the file its
          // expiry check reads, so a silent tool keeps renewing instead of timing out.
          setHandleRunIntent(this.handle, true, { sessionFile: this.sidecarPath() });
        }
        const runningById = new Map<string, { id: string; name: string; elapsedMs: number }>();
        for (const tool of [...trackedTools, ...transcriptTools]) {
          if (!runningById.has(tool.id)) runningById.set(tool.id, tool);
        }
        const runningTools = [
          ...runningById.values(),
          ...pendingTools.map((t) => ({ id: t.id, name: t.name, elapsedMs: 0 })),
        ];
        const compacting = this.isCompacting();
        return {
          sessionId: h.id,
          ...(extensionWidgets.length ? { extensionWidgets } : {}),
          sessionFile: undefined,
          isStreaming: this.isStreaming || pendingUi > 0,
          // D4: why the backend died (handle disposed / process exited / …);
          // absent while alive. The frontend treats it as advisory text.
          ...(this.backendDeadReason ? { backendDeadReason: this.backendDeadReason } : {}),
          // Authoritative busy field (aligned with the handle view of
          // /api/agent/running): the handle's own busy flag, plus the adapter
          // having observed agent_start from the event stream (tolerates the
          // handle flag lagging behind).
          isRunning: this.isRunning() || this._isStreaming || pendingUi > 0 || transcriptTools.length > 0 || isHandleRunIntentActive(this.handle),
          isPromptRunning: this._isStreaming,
          // Timer start of the current turn (lets the frontend resume after a
          // page reload; undefined when idle or no agent_start was seen)
          runStartedAt: runStartedAtByHandle.get(h),
          isBashRunning: false,
          isCompacting: compacting,
          autoCompactionEnabled: false,
          autoRetryEnabled: false,
          model: (h.getModel() ?? this.lastModel)
            ? { ...(h.getModel() ?? this.lastModel)! }
            : undefined,
          messageCount: 0,
          pendingMessageCount: 0,
          queuedMessages: h.queueManage
            ? await h.queueManage({ action: "list" })
            : { steering: [], followUp: [] },
          // Backend-owned queue trash (undo history): the panel's trash list and the
          // "clear trash" action read it here, like the local session's sidecar trash.
          ...(h.queueManage ? { queueTrash: backendTrashFor(h.id) } : {}),
          // Task list snapshot (the same-source authoritative view behind
          // task_update events: re-seeded via get_state after a page refresh)
          tasks: h.taskList ? (await h.taskList()).todos : [],
          // Calls still running (fork): adapter-tracked from the backend's own
          // pi-native tool_execution_* events (see activeToolCallsByHandle) —
          // a state read restores the running-tools phase without the SSE replay.
          // Always present for handle sessions (empty = known-none); the page
          // treats absent fields (older servers) as unknown.
          // rpc-ui-bridge: pending component-UI answers count as running tools
          // (upstream rpc get_state has no runningTools while a tool is parked
          // on ctx.ui.custom — the page would show the session as idle).
          runningTools,
          systemPrompt: "",
          ...(typeof thinkingLevel === "string" && thinkingLevel ? { thinkingLevel } : {}),
          // Context usage (presence-based: project it whenever getContextUsage
          // exists, without relying on capability booleans — ACP/codebuddy/omp
          // implemented it long ago but it was never read, which is why the
          // ctx-meter/bottom-bar chip stayed empty). The frontend's
          // useAgentSession treats undefined at each update point as "not
          // provided this time" and null as "confirmed no data".
          contextUsage: h.getContextUsage?.() ?? null,
          // Permission mode surface (presence-based, like contextUsage): the composer
          // dropdown needs the mode in effect and the declared list, or it renders
          // "Default" forever. Backends without the optional readers leave both fields
          // out, so older/extensions keep their current behavior unchanged.
          ...(permissionMode ? { permissionMode } : {}),
          ...(h.getPermissionModes ? {
            permissionModes: h.getPermissionModes().flatMap((m) =>
              m && typeof m.id === "string" && m.id
                ? [{ id: m.id, ...(m.name ? { name: m.name } : {}), ...(m.description ? { description: m.description } : {}) }]
                : []),
          } : {}),
        };
      }

      case "set_model": {
        cap("setModel");
        const ok = await h.setModel!({
          provider: String(command.provider ?? ""),
          id: String(command.modelId ?? ""),
        });
        return ok ? { provider: command.provider, id: command.modelId } : null;
      }

      case "set_thinking_level":
        cap("setThinkingLevel");
        h.setThinkingLevel!(String(command.level ?? "off"));
        return null;

      case "compact":
        cap("compact");
        return h.compact!(
          typeof command.customInstructions === "string" ? command.customInstructions : undefined,
        );

      case "set_session_name":
        cap("renameSession");
        h.setSessionName!(String(command.name ?? ""));
        return null;

      case "navigate_tree": {
        // In-place tree move. Local pi wrappers run it on the SDK; a handle that owns its
        // session file implements it natively (pi spawn: branch-point anchor +
        // switch_session, see PiSpawnHandle.navigateTree). Capability-gated, so a backend
        // without it keeps the old fail-loud answer.
        cap("navigateTree");
        // Same projection ids apply here (edit-from-here / leaf switch on a spawn session).
        const result = await h.navigateTree!(await this.resolveProjectedEntryId(h, String(command.targetId ?? "")), {
          summarize: command.summarize === true,
        });
        return { cancelled: result.cancelled };
      }

      case "fork":
      case "fork_branch": {
        // Head-less file forks (pi spawn): the host copies the branch on disk and the
        // backend process is never asked. See SessionCapabilities.forkFileBranch for
        // why the RPC fork is unusable here.
        if (h.capabilities.forkFileBranch) {
          const target = type === "fork"
            ? String((command.reset === true && command.editEntryId ? command.editEntryId : command.entryId) ?? "")
            : String(command.entryId ?? "");
          return this.forkFileBranch(h, target || undefined);
        }
        // Whole-session fork for a backend whose store is not a pi file (ACP
        // session/fork): forkSession() returns the child's composite id and the
        // HOST route creates the child's placeholder row. No entryId = the whole
        // session (the composer's Fork); an entry-scoped request stays unsupported.
        if (type === "fork_branch" && !command.entryId && h.capabilities.forkSession && h.forkSession) {
          const r = await h.forkSession();
          return { text: undefined, cancelled: false, newSessionId: r.sessionId };
        }
        if (type === "fork_branch") this.fail(type, "forkFileBranch");
        cap("fork");
        // opts.reset: the external backend's "edit from here" semantics (after
        // fork the handle rebinds to the child session and continues in place;
        // zcode-specific); default = plain fork (the message "branch" button,
        // current session untouched).
        // opts.editEntryId: the edited user message's entry id (pi-shaped backends
        // fork BEFORE this message; entryId alone carries the zcode-shaped branch
        // point — the previous assistant entry — which pi's fork would reject).
        const r = await h.fork!(String(command.entryId ?? ""), {
          reset: command.reset === true,
          editEntryId: typeof command.editEntryId === "string" && command.editEntryId ? command.editEntryId : undefined,
        });
        // Rebind-shaped fork (pi spawn, legacy/stale clients): the hosted process moved to
        // the child, but its registry key/socket/unit still carry the SOURCE id — the source
        // could never start an agent again and the copy could get a second one. Release the
        // moved wrapper so both sessions cold-start from their own files (pi-web's own fork
        // path is the file copy above; this keeps the fallback coherent too).
        if (h.capabilities.forkRebindHandoff && r.newSessionFile) {
          await releaseReboundWrapper(r.newSessionFile);
        }
        return { text: undefined, cancelled: r.cancelled, newSessionId: r.newSessionFile };
      }

      case "bash": {
        cap("executeBash");
        return h.executeBash!(String(command.command ?? ""));
      }
      case "abort_bash":
        return null; // bash runs synchronously through handles

      case "get_argument_completions": {
        if (!h.getArgumentCompletions) return this.fail("get_argument_completions");
        return h.getArgumentCompletions(String(command.name ?? ""), String(command.prefix ?? ""));
      }

      case "get_commands": {
        if (!h.getCommands) return { commands: [] };
        const commands = await h.getCommands();
        return {
          commands: commands.map((c) => ({
            name: c.name,
            description: c.description,
            source: c.source,
          })),
        };
      }

      case "get_tools": {
        // When the backend has a raw command channel (attach/socket), go direct
        // and return the bridge's real tool snapshot (captured via
        // before_provider_request); otherwise an empty array (a legitimate empty
        // state) — never fail-loud.
        // Note: this used to throw via cap("listTools") first, so backends
        // declaring listTools:false (cursor/codex/echo etc.) logged console.error
        // "Failed to load tools: AgentCommandError" on every chat page load
        // (contradicting this comment; fixed).
        if (h.send) return h.send({ type: "get_tools" });
        return [] as unknown[];
      }

      case "get_messages":
      case "get_entries": {
        if (!h.getMessages) this.fail(type, "getMessages");
        const entries = await h.getMessages!();
        // Shape-adaptive: unwrap pi entries (provider backends) or normalize raw
        // SDK shapes (attach family), aligned with the file-read channel
        // (session-reader already normalizes) before dispatch — see
        // normalizeHandleMessages
        return { entries: normalizeHandleMessages(entries as unknown[]), leafId: undefined };
      }

      case "get_last_assistant_text":
        return { text: undefined };

      case "respond_interaction": {
        if (!h.respondInteraction) this.fail("respond_interaction", "respondInteraction");
        const ok = await h.respondInteraction(
          String(command.requestId ?? ""),
          {
            action: command.action === "accept" ? "accept" : "decline",
            ...(command.answers && typeof command.answers === "object"
              ? { answers: command.answers as Record<string, string | string[]> }
              : {}),
            ...(typeof command.message === "string" ? { message: command.message } : {}),
            ...(typeof command.optionId === "string" && command.optionId ? { optionId: command.optionId } : {}),
          },
        );
        return { success: ok };
      }

      case "custom_ui_result": {
        // rpc-ui-bridge: a claimed card's done(value) (first answer wins in the
        // backend; it also emits the close frame for every page).
        if (!h.customUiResult) this.fail("custom_ui_result", "customUiResult");
        const ok = await h.customUiResult(String(command.requestId ?? command.id ?? ""), command.value);
        return { success: ok };
      }

      case "custom_ui_message": {
        if (!h.customUiMessage) this.fail("custom_ui_message", "customUiMessage");
        const ok = await h.customUiMessage(String(command.requestId ?? command.id ?? ""), command.message);
        return { success: ok };
      }

      case "extension_ui_input": {
        if (!h.handleExtensionUiInput) this.fail("extension_ui_input", "handleExtensionUiInput");
        const ok = await h.handleExtensionUiInput(String(command.requestId ?? command.id ?? ""), String(command.data ?? ""));
        return { success: ok };
      }

      case "respond_provider_headers": {
        if (!h.respondProviderHeaders) this.fail("respond_provider_headers", "respondProviderHeaders");
        const ok = await h.respondProviderHeaders(
          String(command.requestId ?? ""),
          {
            ...(typeof command.captchaVerifyParam === "string" && command.captchaVerifyParam
              ? { captchaVerifyParam: command.captchaVerifyParam }
              : {}),
            ...(typeof command.region === "string" && command.region ? { region: command.region } : {}),
            ...(typeof command.error === "string" && command.error ? { error: command.error } : {}),
            ...(command.cancel === true ? { cancel: true } : {}),
          },
        );
        return { success: ok };
      }

      case "get_usage": {
        if (h.getUsage) return { usage: (await h.getUsage()) ?? null };
        // pi-family fallback (plan: pi-web-pi-session-provider-quota §4-A3):
        // capability-declared pi sessions answer with their current provider's
        // account quota from the usage-adapter registry. The client echoes its
        // display model's provider (the authoritative live value — a detached
        // handle's own getModel may not be populated); handle state is the
        // fallback. Unsupported provider / query failure → null → the UI quota
        // surfaces hide (fail-honest).
        if (!h.capabilities.getUsage) this.fail("get_usage", "getUsage");
        const provider = (typeof command.provider === "string" && command.provider ? command.provider : undefined)
          ?? h.getModel?.()?.provider;
        return { usage: provider ? await queryProviderQuotaSnapshot(provider) : null };
      }

      case "list_models": {
        if (!h.getAvailableModels) this.fail("list_models", "listModels");
        return { models: await h.getAvailableModels() };
      }

      case "set_permission_mode": {
        if (!h.setPermissionMode) this.fail("set_permission_mode", "setPermissionMode");
        const ok = await h.setPermissionMode(String(command.mode ?? ""));
        return { success: ok };
      }

      case "get_session_stats": {
        // Full-stats backends answer first: pi's RPC wire protocol carries
        // get_session_stats (session.getSessionStats()) — real per-role counts +
        // tokens + cost + the session file path in one frame. This is strictly
        // more than getUsageTotals can express (no counts, no file path, so the
        // panel used to show all zeros / "In-memory" for disk-persisted spawn
        // sessions). Read failures fall through to the totals path below
        // (handles without either stay all zeros — behavior unchanged).
        try {
          const full = await h.getSessionStats?.();
          if (full) {
            const input = full.tokens?.input ?? 0;
            const output = full.tokens?.output ?? 0;
            const cacheRead = full.tokens?.cacheRead ?? 0;
            const cacheWrite = full.tokens?.cacheWrite ?? 0;
            const cu = full.contextUsage ?? h.getContextUsage?.();
            return {
              sessionFile: full.sessionFile || undefined,
              sessionId: full.sessionId || h.id,
              userMessages: full.userMessages ?? 0,
              assistantMessages: full.assistantMessages ?? 0,
              toolCalls: full.toolCalls ?? 0,
              toolResults: full.toolResults ?? 0,
              totalMessages: full.totalMessages ?? 0,
              tokens: { input, output, cacheRead, cacheWrite, total: full.tokens?.total ?? (input + output + cacheRead + cacheWrite) },
              cost: full.cost ?? 0,
              ...(typeof full.credits === "number" ? { credits: full.credits } : {}),
              ...(full.tokensUnreported ? { tokensUnreported: true } : {}),
              ...(cu ? { contextUsage: cu } : {}),
            };
          }
        } catch {
          // A failed stats read must never break the panel — degrade to totals/zeros.
        }
        // Real external-backend figures (previously hardcoded to all zeros):
        // getUsageTotals (accumulated per turn while the handle process lives,
        // reset on restart) + contextUsage (the context % row of the stats
        // panel — the only viewing entry point on mobile). Handles that do not
        // implement them keep all zeros (behavior unchanged).
        const totals = h.getUsageTotals?.() ?? undefined;
        const cu = h.getContextUsage?.() ?? undefined;
        const tokens = {
          input: totals?.inputTokens ?? 0,
          output: totals?.outputTokens ?? 0,
          cacheRead: totals?.cacheReadTokens ?? 0,
          cacheWrite: totals?.cacheWriteTokens ?? 0,
          total:
            (totals?.inputTokens ?? 0) +
            (totals?.outputTokens ?? 0) +
            (totals?.cacheReadTokens ?? 0) +
            (totals?.cacheWriteTokens ?? 0),
        };
        return {
          sessionFile: undefined,
          sessionId: h.id,
          userMessages: 0,
          assistantMessages: totals?.turns ?? 0,
          toolCalls: 0,
          toolResults: 0,
          totalMessages: totals?.turns ?? 0,
          tokens,
          cost: totals?.costUsd ?? 0,
          ...(typeof totals?.credits === "number" ? { credits: totals.credits } : {}),
          ...(totals?.tokensUnreported ? { tokensUnreported: true } : {}),
          ...(cu ? { contextUsage: cu } : {}),
        };
      }

      // ---- backend-owned queues -------------------------------------------------
      // The remote process owns its steering/follow-up queues. Handles that
      // implement queueManage (the queue-keeper adaptation) get full CRUD
      // forwarded; others keep the legacy no-op (backward compatible).
      case "clear_queue":
        if (h.queueManage) return h.queueManage({ action: "clear" });
        return null;
      case "move_queue":
        if (h.queueManage) {
          return h.queueManage({ action: "move", kind: command.kind as "steer" | "followUp", from: Number(command.fromIndex), to: Number(command.toIndex) });
        }
        return null;
      case "convert_queue_item":
        if (h.queueManage) {
          return h.queueManage({ action: "convert", kind: command.kind as "steer" | "followUp", index: Number(command.index), targetKind: command.targetKind as "steer" | "followUp" });
        }
        return null;
      case "recall_queue_item":
        if (h.queueManage) {
          return h.queueManage({ action: "recall", kind: command.kind as "steer" | "followUp", index: Number(command.index) });
        }
        return null;
      case "requeue_at":
        if (h.queueManage) {
          return h.queueManage({
            action: "requeue",
            kind: command.kind as "steer" | "followUp",
            index: Number(command.index),
            text: String(command.text ?? ""),
            // Edited entries keep their attachments (same as the in-process
            // wrapper's requeue_at → createQueueEntry(kind, text, rawImages)).
            ...(Array.isArray(command.images) && command.images.length > 0
              ? { images: command.images as Array<{ type?: unknown; data: string; mimeType: string }> }
              : {}),
          });
        }
        return null;
      case "remove_queue_item":
        if (h.queueManage) {
          const r = await h.queueManage({ action: "remove", kind: command.kind as "steer" | "followUp", index: Number(command.index) });
          // The frontend's removeQueuedMessage consumes removed (QueueTrashItem
          // shape) to refresh the undo bar; trash persistence is a local
          // mechanism (wrapper), the backend only returns the immediate-effect
          // entry
          const removedEntry = r.entry ?? undefined;
          return {
            ...r,
            ...(removedEntry
              ? (() => {
                  const removed = {
                    id: `bq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    kind: String(command.kind ?? "followUp"),
                    text: removedEntry.text,
                    hasImages: Boolean((removedEntry as { images?: unknown[] }).images?.length),
                    queuedAt: Date.now(),
                  };
                  BACKEND_QUEUE_TRASH.set(`${this.handle.id}:${removed.id}`, {
                    item: { ...removed, kind: removed.kind as QueueTrashItem["kind"] },
                    index: Number(command.index),
                    ...((removedEntry as { images?: Array<{ type: "image"; data: string; mimeType: string }> }).images?.length
                      ? { images: (removedEntry as { images?: Array<{ type: "image"; data: string; mimeType: string }> }).images }
                      : {}),
                  });
                  // Bounded: an undo bar that is never used must not grow forever.
                  while (BACKEND_QUEUE_TRASH.size > BACKEND_QUEUE_TRASH_LIMIT) {
                    const oldest = BACKEND_QUEUE_TRASH.keys().next().value;
                    if (!oldest) break;
                    BACKEND_QUEUE_TRASH.delete(oldest);
                  }
                  return { removed, queueTrash: backendTrashFor(this.handle.id) };
                })()
              : {}),
          };
        }
        return null;
      case "continue_queue":
        // Backend-owned queue: start draining it exactly like the local wrapper's
        // runAgentContinue (head becomes the prompt, the rest stay queued). Without
        // the queueManage capability there is nothing to read or lift — legacy no-op.
        return startHandleQueuedRun(h);
      case "restore_trash_item": {
        // Undo for backend-owned queues: the backend keeps no trash, so replay the text
        // we handed out (requeue at its original position = the in-process wrapper's
        // restore semantics).
        const id = String(command.id ?? "");
        const key = `${this.handle.id}:${id}`;
        const entry = BACKEND_QUEUE_TRASH.get(key);
        if (!entry || !h.queueManage) return null;
        BACKEND_QUEUE_TRASH.delete(key);
        const result = await h.queueManage({
          action: "requeue",
          kind: entry.item.kind === "steer" ? "steer" : "followUp",
          index: Number.isInteger(command.index as number) ? Number(command.index) : entry.index,
          text: entry.item.text,
          ...(entry.images?.length ? { images: entry.images } : {}),
        });
        return { ...result, queueTrash: backendTrashFor(this.handle.id) };
      }
      case "purge_trash": {
        // Backend-owned queues keep their trash here (the backend has none); honour a
        // targeted purge as well as the full clear.
        const ids = Array.isArray(command.ids) ? (command.ids as unknown[]).map(String) : [];
        const prefix = `${this.handle.id}:`;
        for (const key of [...BACKEND_QUEUE_TRASH.keys()]) {
          if (!key.startsWith(prefix)) continue;
          if (ids.length > 0 && !ids.includes(key.slice(prefix.length))) continue;
          BACKEND_QUEUE_TRASH.delete(key);
        }
        return { queueTrash: backendTrashFor(this.handle.id) };
      }
      case "trash_direct_add":
      case "set_auto_compaction":
      case "set_auto_retry":
      case "abort_compaction":
      // `extension_ui_input` is handled above (it drives component.handleInput);
      // a second `case` for it here would be dead code in the source and, after a
      // bundler emits the labels in its own order, could win — which is exactly
      // how a production build silently dropped every key a parked ANSI panel
      // sent while the dev server (source order) worked.
      case "extension_ui_response":
        return null;

      case "resolve_recovery": {
        // The sidecar (<session>.queue.json) is host-owned and survives a restart even
        // when the running queue lives inside a provider process; answer the dialog's
        // re-queue / discard / re-queue & continue against it (previously a silent
        // no-op here, so the dialog closed without restoring anything).
        const keep = Array.isArray(command.keep) ? command.keep.map(String) : [];
        const discard = Array.isArray(command.discard) ? command.discard.map(String) : [];
        const file = await resolveSessionPath(h.id).catch(() => null);
        return resolveHandleRecovery(h, file ?? null, {
          keep,
          discard,
          continueRun: command.continueRun === true,
        });
      }

      case "stage_recovery": {
        const rawEntries = command.entries as QueueEntryInput[] | undefined;
        if (!Array.isArray(rawEntries)) throw new Error("stage_recovery requires entries[]");
        const file = await resolveSessionPath(h.id).catch(() => null);
        return stageHandleRecovery(file ?? null, rawEntries);
      }

      case "import_queue": {
        const rawEntries = command.entries as QueueEntryInput[] | undefined;
        if (!Array.isArray(rawEntries)) throw new Error("import_queue requires entries[]");
        return importHandleQueue(h, rawEntries);
      }

      case "export_queue": {
        // Full live queue with images (queue-row attachment viewer) plus the pending
        // recovery entries from the sidecar — the recovery dialog exports/marks those,
        // and a backend's queueExport has no recovery representation of its own.
        const live = h.queueExport ? await h.queueExport() : null;
        const file = await resolveSessionPath(h.id).catch(() => null);
        const recovery = file ? loadQueue(file) : [];
        if (!live && recovery.length === 0) return null;
        return { live: live?.live ?? [], recovery };
      }

      default:
        this.fail(type);
    }
  }
}
