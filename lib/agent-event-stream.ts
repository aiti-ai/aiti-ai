import {
  AGENT_EVENT_HEARTBEAT_MS,
  isEventIncludedInSnapshot,
  toClientAgentEvent,
} from "./agent-event-wire.ts";
import type { AgentWireEvent, AnnouncedMessage, ClientMessageUpdateEvent, PiWebAgentEvent, ServerAgentEvent, ToolExecutionUpdateWireEvent } from "./agent-events.ts";
import type { DebugEventStream } from "./debug-types.ts";
import { errorMessage } from "./errors.ts";
import { ToolOutputEncoder } from "./tool-output-delta.ts";
import { canonicalCompositeId } from "./session/hosting-core.ts";
import { acquireSessionLivenessLease } from "./session-liveness.ts";
import { withoutMessageSignatures } from "./message-signatures.ts";
import { withoutImageData } from "./live-images.ts";

export interface AgentEventStreamSession {
  readonly isStreaming: boolean;
  /** The reply being streamed, which a stream opening mid-reply starts from. */
  readonly streamingMessage: Extract<ServerAgentEvent, { type: "message_start" }>["message"] | null | undefined;
  isAlive?(): boolean;
  isExtensionShutdownRequested?(): boolean;
  /**
   * The extensions' footer, header, status items and widgets as they are now, `null` or empty for
   * none. Only their changes are events, so every opening stream is told them: its page may show
   * ones from before it lost the stream, or from the wrapper this one replaced.
   */
  extensionDisplayEvents?(): ServerAgentEvent[];
  onEvent(listener: (event: ServerAgentEvent, seq?: number) => void): () => void;
  /**
   * Replays the events after `since` that this stream missed while its transport was down, to
   * `listener` only. Optional: a handle with no replay buffer simply resumes live.
   */
  replayEventsSince?(since: number, listener: (event: ServerAgentEvent, seq: number) => void): void;
  /** Busy state (same accounting as the /api/agent/running set, including busy states beyond isStreaming such as compaction/queued follow-up rounds).
   *  Optional: when absent, the connected frame falls back to isStreaming. */
  isRunning?(): boolean;
}

/**
 * Backpressure for one SSE connection. The client is often a phone: when it
 * stops reading (screen off, backgrounded tab, flaky network) every event we
 * keep enqueueing stays in this process.
 *
 *  - above STREAM_HIGH_WATER_MARK_BYTES we drop events a later event repairs
 *    (streaming deltas, partial tool output);
 *  - above the backlog limit we terminate the stream instead, so the client
 *    reconnects and re-snapshots.
 *
 * Measured before this: a single 24 MB command with a client that stopped
 * reading left 22.7 MB queued here, and that memory only comes back with a GC
 * this app never triggers (issue #923).
 *
 * The limit also has to absorb what a healthy client on a slow link has in
 * flight: one `read` of an image emits its base64 twice (the tool result's
 * `message_start` and `message_end`), and the second queues up while the first
 * one is still being written to the socket.
 */
const STREAM_HIGH_WATER_MARK_BYTES = 512 * 1024;
const DEFAULT_BACKLOG_LIMIT_BYTES = 16 * 1024 * 1024;
const BACKPRESSURE_LOG_INTERVAL_MS = 60_000;
let lastBackpressureLogAt = 0;

/**
 * How long `tool_execution_update` events wait to be coalesced. Each update
 * carries the tool's whole partial result, so only the latest one per tool call
 * matters: a codemode script publishes a snapshot of every call it made each
 * time one starts or ends, and bash streams its output tail per chunk. A burst
 * inside the window reaches the client as one event per tool call.
 */
export const TOOL_UPDATE_COALESCE_MS = 150;

/**
 * How long a reply's text, thinking or tool-call deltas gather before they go out as one.
 * A provider sends a delta per few tokens (a hundred or more a second on a fast model), and
 * each was its own write, `JSON.parse` and render in the page. 33 ms is two frames at 60 Hz:
 * text still moves 30 times a second, which reads as smooth, while a fast reply sends a few
 * times fewer events. The first delta after a quiet window or any other event goes at once,
 * so the first token is never held back.
 */
export const DELTA_COALESCE_MS = 33;

type DeltaEvent = ClientMessageUpdateEvent & {
  assistantMessageEvent: Extract<ClientMessageUpdateEvent["assistantMessageEvent"], { delta: string }>;
};

/** A `*_delta` the stream may join with the next one of the same block. */
function asDeltaEvent(event: AgentWireEvent): DeltaEvent | null {
  if (event.type !== "message_update") return null;
  const update = event.assistantMessageEvent;
  return (update.type === "text_delta" || update.type === "thinking_delta" || update.type === "toolcall_delta")
    && typeof update.delta === "string" && typeof update.contentIndex === "number"
    ? event as DeltaEvent
    : null;
}

/** Two deltas of one block as one: the page's reducer appends `delta`, nothing else. */
function joinDeltas(first: DeltaEvent, next: DeltaEvent): DeltaEvent | null {
  const a = first.assistantMessageEvent;
  const b = next.assistantMessageEvent;
  if (a.type !== b.type || a.contentIndex !== b.contentIndex) return null;
  return { type: "message_update", assistantMessageEvent: { ...a, ...b, delta: a.delta + b.delta } };
}

/**
 * Whether a later event repairs this one if it is dropped. A `*_delta` only
 * extends a block that its `*_end` replaces with the authoritative content, and
 * `tool_execution_update` carries the whole partial result, which the next update
 * or `tool_execution_end` supersedes, as the next `bash_output` (a command's output
 * tail) or the command's result supersedes one. `*_start` / `*_end` are never dropped: the
 * client's stream reducer creates and finalizes blocks from them.
 */
function isDroppableEvent(event: AgentWireEvent): boolean {
  if (event.type === "tool_execution_update" || event.type === "bash_output") return true;
  if (event.type !== "message_update") return false;
  const update: unknown = event.assistantMessageEvent;
  return typeof update === "object"
    && update !== null
    && typeof (update as { type?: unknown }).type === "string"
    && (update as { type: string }).type.endsWith("_delta");
}
function resolveBacklogLimitBytes(): number {
  const raw = Number(process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES);
  return Number.isFinite(raw) && raw >= 64 * 1024 ? raw : DEFAULT_BACKLOG_LIMIT_BYTES;
}

function logBackpressure(
  sessionId: string,
  queuedBytes: number,
  limitBytes: number,
  droppedEvents: number,
  closing: boolean,
): void {
  const now = Date.now();
  if (now - lastBackpressureLogAt < BACKPRESSURE_LOG_INTERVAL_MS) return;
  lastBackpressureLogAt = now;
  const queued = `${Math.round(queuedBytes / 1024)} KB`;
  console.warn(closing
    ? `[pi-web] Agent event stream for ${sessionId} closed: client backlog ${queued} exceeds ${Math.round(limitBytes / 1024)} KB; it reconnects and re-snapshots.`
    : `[pi-web] Agent event stream for ${sessionId} is behind (${queued} queued): dropping rebuildable deltas (${droppedEvents} so far).`);
}

/**
 * Registry of live SSE streams, closed from the SIGINT/SIGTERM hook in
 * instrumentation.ts.
 *
 * In production Next 16 handles those signals with `server.close()` and waits
 * for every connection to end, with no timeout and no `closeAllConnections`
 * (that call is dev-only in next/dist/server/lib/start-server.js). An SSE
 * stream only ends when the client disconnects, so without this the process
 * stops listening (502 upstream) but never exits.
 *
 * instrumentation.ts and the route handlers are bundled into separate module
 * graphs, each with its own copy of this module; a plain module-level Set
 * would be two disconnected registries. Symbol.for + globalThis shares one.
 */
const CLOSER_REGISTRY: symbol = Symbol.for("pi-web.agentEventStreamClosers");
type StreamCloser = (closeController: boolean | "error") => void;
const activeStreamClosers: Set<StreamCloser> =
  ((globalThis as Record<symbol, Set<StreamCloser>>)[CLOSER_REGISTRY] ??= new Set<StreamCloser>());

/**
 * What the debug panel lists of each live stream, keyed by its closer. A registry of its own:
 * older module copies share the closer Set's shape, and a stream opened before a hot reload of
 * this file is counted there but not listed here.
 */
const STREAM_INFO_REGISTRY: symbol = Symbol.for("pi-web.agentEventStreamInfos");
interface AgentEventStreamInfo {
  sessionId: string;
  holder: string | null;
  address: string | null;
  client: string | null;
  openedAt: number;
  connectedAt: number | null;
  lastWriteAt: number | null;
  droppedEvents(): number;
  queuedBytes(): number;
}
const streamInfos: Map<StreamCloser, AgentEventStreamInfo> =
  ((globalThis as Record<symbol, Map<StreamCloser, AgentEventStreamInfo>>)[STREAM_INFO_REGISTRY] ??= new Map());

/** Close every live SSE stream (called on process shutdown signals). */
export function closeAllAgentEventStreams(): void {
  for (const close of [...activeStreamClosers]) {
    try { close("error"); } catch { /* stream already closed */ }
  }
}

/** The live streams, for the debug panel: times and counts, never the request or a payload. */
export function listAgentEventStreams(): (DebugEventStream & { sessionId: string })[] {
  const listed: (DebugEventStream & { sessionId: string })[] = [];
  for (const info of streamInfos.values()) {
    try {
      listed.push({
        sessionId: info.sessionId,
        holder: info.holder,
        address: info.address,
        client: info.client,
        openedAt: info.openedAt,
        connectedAt: info.connectedAt,
        lastWriteAt: info.lastWriteAt,
        droppedEvents: info.droppedEvents(),
        queuedBytes: info.queuedBytes(),
      });
    } catch {
      // An entry another version of this file left behind.
    }
  }
  return listed;
}

/** Every live agent event stream, those opened before a hot reload of this file included. */
export function countAgentEventStreams(): number {
  return activeStreamClosers.size;
}

/**
 * Lazy (pending-start) session handle (2026-09-15):
 *
 * Opening a session page no longer cold-starts the full runtime (viewing alone shouldn't spin up an
 * agent); when no wrapper exists yet, this handle readies itself in an "idle" shape — SSE sends
 * connected immediately (otherwise the client's 60s readiness timeout would misjudge the session as
 * rejected); the real wrapper is brought up by later real interactions (send/steer etc.) and attaches
 * via the waitForSession callback, its events forwarded to the stream through this handle.
 *
 * Lifecycle: createAgentEventStream calls the unsubscribe returned by onEvent on stream cleanup;
 * this handle uses that to stop both the wait and the real subscription.
 */
export function createPendingAgentSessionHandle(
  waitForSession: (onReady: (session: AgentEventStreamSession) => void) => () => void,
): AgentEventStreamSession {
  const listeners = new Set<(event: ServerAgentEvent, seq?: number) => void>();
  // Resume cursors that arrived before the real session attached: they run right after
  // the subscription, in arrival order, so the replay still precedes live events.
  const pendingReplays: Array<{ since: number; listener: (event: ServerAgentEvent, seq: number) => void }> = [];
  let attached: AgentEventStreamSession | null = null;
  let stopWaiting: (() => void) | null = null;
  let detach: (() => void) | null = null;
  let released = false;

  const release = () => {
    if (released) return;
    released = true;
    stopWaiting?.();
    stopWaiting = null;
    detach?.();
    detach = null;
    attached = null;
    pendingReplays.length = 0;
    listeners.clear();
  };

  const attach = (session: AgentEventStreamSession) => {
    if (released) return;
    attached = session;
    detach = session.onEvent((event, seq) => {
      for (const listener of listeners) {
        try { listener(event, seq); } catch { /* one failing listener doesn't affect the others */ }
      }
    });
    for (const { since, listener } of pendingReplays.splice(0)) {
      try { session.replayEventsSince?.(since, listener); } catch { /* a handle without replay resumes live */ }
    }
  };

  return {
    isStreaming: false,
    streamingMessage: undefined,
    // When the connected frame is served, nothing is really running (the session was opened just to view);
    // once the wrapper appears, its event stream carries agent_start/agent_settled and other state
    // frames, so no synthesis is needed here.
    isRunning: () => false,
    onEvent(listener) {
      if (released) return () => {};
      listeners.add(listener);
      if (!stopWaiting) stopWaiting = waitForSession(attach);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) release();
      };
    },
    replayEventsSince(since, listener) {
      if (released) return;
      if (attached) attached.replayEventsSince?.(since, listener);
      else if (stopWaiting) pendingReplays.push({ since, listener });
    },
  };
}

/**
 * Open the SSE transport immediately, then publish the session snapshot only
 * after the agent is ready and its event listener has been installed.
 * `meta` (the page's id, the request's reported address and browser label) only labels the
 * stream for the debug panel. `outputDeltas`: the page puts a running tool's output together from
 * its changes (lib/tool-output-delta.ts); without it every update carries the whole output.
 * `deferImages`: it loads a message's images by URL (lib/live-images.ts).
 */
export function createAgentEventStream(
  req: Request,
  sessionId: string,
  sessionPromise: Promise<AgentEventStreamSession>,
  meta?: { holder?: string | null; address?: string | null; client?: string | null; since?: number | null },
  { outputDeltas = false, deferImages = false }: { outputDeltas?: boolean; deferImages?: boolean } = {},
): ReadableStream<Uint8Array> {
  let cancelStream: (closeController: boolean | "error") => void = () => {};

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;
  let releaseLease: () => void = () => {}; // set when the session subscribes (fork liveness lease)
      let abortHandler: (() => void) | null = null;
      // Latest `tool_execution_update` per tool call id, waiting for the flush (with its seq, so
      // a resume replays it as it was delivered).
      const pendingToolUpdates = new Map<string, { event: ToolExecutionUpdateWireEvent; seq?: number }>();
      let toolUpdateTimer: ReturnType<typeof setTimeout> | null = null;
      const toolOutputs = outputDeltas ? new ToolOutputEncoder() : null;
      // Deltas gathered while the window since the last one sent is open (DELTA_COALESCE_MS).
      let pendingDelta: { delta: DeltaEvent; seq?: number } | null = null;
      let deltaTimer: ReturnType<typeof setTimeout> | null = null;

      // "error": hard-terminate the response (SSE client sees a broken
      // stream and reconnects). Used on process shutdown: a plain close() is
      // swallowed by the Next/Node response pipeline without emitting a
      // chunked termination, so the socket stays ESTABLISHED and Next's
      // server.close() drain never completes (the original zombie bug).
      // Also used when a client stops consuming: a graceful close() there
      // would leave the socket (and the queued backlog) alive.
      // "true": graceful close after we finished writing a final event.
      const cleanup = (closeController: boolean | "error", reason?: Error) => {
        if (closed) return;
        // A graceful end still delivers the deltas gathered for it.
        if (closeController === true) flushDelta();
        closed = true;
        activeStreamClosers.delete(cleanup);
        streamInfos.delete(cleanup);
        if (heartbeat !== null) clearInterval(heartbeat);
        if (toolUpdateTimer !== null) clearTimeout(toolUpdateTimer);
        if (deltaTimer !== null) clearTimeout(deltaTimer);
        pendingToolUpdates.clear();
        releaseLease();
        pendingDelta = null;
        unsubscribe?.();
        unsubscribe = null;
        if (abortHandler) req.signal.removeEventListener("abort", abortHandler);
        if (closeController === "error") {
          try { controller.error(reason ?? new Error("pi-web server shutting down")); } catch { /* already closed */ }
        } else if (closeController) {
          try { controller.close(); } catch { /* stream already closed */ }
        }
      };
      cancelStream = cleanup;
      // Fork: the stream holds a session-liveness lease while subscribed (the
      // idle reaper must not tear down a wrapper a visible page is watching).
      releaseLease = acquireSessionLivenessLease(sessionId).release;
      activeStreamClosers.add(cleanup);

      const backlogLimitBytes = resolveBacklogLimitBytes();
      let droppedEvents = 0;
      const info: AgentEventStreamInfo = {
        sessionId,
        holder: meta?.holder ?? null,
        address: meta?.address ?? null,
        client: meta?.client ?? null,
        openedAt: Date.now(),
        connectedAt: null,
        lastWriteAt: null,
        droppedEvents: () => droppedEvents,
        queuedBytes: () => Math.max(0, STREAM_HIGH_WATER_MARK_BYTES - (controller.desiredSize ?? STREAM_HIGH_WATER_MARK_BYTES)),
      };
      streamInfos.set(cleanup, info);
      /** Whether the text is on its way: false when it was dropped or the stream is over. */
      const enqueueText = (text: string, options?: { droppable?: boolean }): boolean => {
        if (closed) return false;
        const desiredSize = controller.desiredSize;
        if (desiredSize === null) {
          cleanup(false);
          return false;
        }
        const queuedBytes = STREAM_HIGH_WATER_MARK_BYTES - desiredSize;
        if (options?.droppable && queuedBytes > STREAM_HIGH_WATER_MARK_BYTES) {
          droppedEvents += 1;
          logBackpressure(sessionId, queuedBytes, backlogLimitBytes, droppedEvents, false);
          return false;
        }
        if (queuedBytes > backlogLimitBytes) {
          logBackpressure(sessionId, queuedBytes, backlogLimitBytes, droppedEvents, true);
          cleanup(
            "error",
            new Error(`pi-web agent event stream closed: client backlog exceeded ${Math.round(backlogLimitBytes / 1024)} KB`),
          );
          return false;
        }
        try {
          controller.enqueue(encoder.encode(text));
          info.lastWriteAt = Date.now();
          return true;
        } catch {
          cleanup(false);
          return false;
        }
      };
      // Frame writer: the `AgentWireEvent` the page parses plus the fork's SSE `id:` line when the
      // session's delivery story assigns one (resume after transport loss).
      const enqueueEvent = (data: AgentWireEvent, options?: { droppable?: boolean; seq?: number }) => {
        const id = options?.seq === undefined ? "" : `id: ${options.seq}\n`;
        return enqueueText(`${id}data: ${JSON.stringify(data)}\n\n`, options);
      };
      const flushDelta = () => {
        if (pendingDelta === null) return;
        const { delta, seq } = pendingDelta;
        pendingDelta = null;
        enqueueEvent(delta, { droppable: true, seq });
      };
      // The window ends with what gathered in it; a window that gathered nothing lets the next
      // delta go at once.
      const endDeltaWindow = () => {
        deltaTimer = null;
        if (pendingDelta === null) return;
        flushDelta();
        deltaTimer = setTimeout(endDeltaWindow, DELTA_COALESCE_MS);
      };
      const sendDelta = (delta: DeltaEvent, seq?: number) => {
        if (deltaTimer === null) {
          enqueueEvent(delta, { droppable: true, seq });
          deltaTimer = setTimeout(endDeltaWindow, DELTA_COALESCE_MS);
          return;
        }
        const joined = pendingDelta ? joinDeltas(pendingDelta.delta, delta) : null;
        if (joined) {
          pendingDelta = { delta: joined, seq: seq ?? pendingDelta!.seq };
          return;
        }
        flushDelta();
        pendingDelta = { delta, seq };
      };
      // Everything the stream carries goes through here, as the `AgentWireEvent` the page parses.
      // Gathered deltas go first, so no event overtakes them, and the next delta starts a window.
      const encode = (data: AgentWireEvent, options?: { droppable?: boolean; seq?: number }) => {
        flushDelta();
        if (deltaTimer !== null) {
          clearTimeout(deltaTimer);
          deltaTimer = null;
        }
        return enqueueEvent(data, options);
      };
      // The events this stream writes itself. The session's own are relayed through
      // toClientAgentEvent() (`forwardEvent`).
      const write = (event: PiWebAgentEvent, options?: { droppable?: boolean }) => encode(event, options);
      const flushToolUpdates = () => {
        toolUpdateTimer = null;
        const updates = [...pendingToolUpdates.values()];
        pendingToolUpdates.clear();
        for (const { event, seq } of updates) {
          if (encode(toolOutputs?.encode(event) ?? event, { droppable: true, seq })) toolOutputs?.note(event);
        }
      };
      const sendClientEvent = (clientEvent: AgentWireEvent, seq?: number) => {
        if (clientEvent.type === "tool_execution_update") {
          pendingToolUpdates.set(clientEvent.toolCallId, { event: clientEvent, seq });
          toolUpdateTimer ??= setTimeout(flushToolUpdates, TOOL_UPDATE_COALESCE_MS);
          return;
        }
        // The end supersedes a partial result still waiting here, and the client
        // would treat one arriving after the end as a tool that is running again.
        // agent_end does the same for any tool call whose end never came.
        if (clientEvent.type === "tool_execution_end") {
          pendingToolUpdates.delete(clientEvent.toolCallId);
        } else if (clientEvent.type === "agent_end") {
          pendingToolUpdates.clear();
        }
        toolOutputs?.settle(clientEvent);
        const delta = asDeltaEvent(clientEvent);
        if (delta) sendDelta(delta, seq);
        else encode(clientEvent, { droppable: isDroppableEvent(clientEvent), seq });
      };
      const forwardEvent = (event: ServerAgentEvent, snapshot: unknown, seq?: number) => {
        if (isEventIncludedInSnapshot(event, snapshot)) return;
        const clientEvent = toClientAgentEvent(event);
        if (deferImages && clientEvent?.type === "message_end") {
          sendClientEvent({ ...clientEvent, message: withoutImageData(clientEvent.message) }, seq);
        } else if (clientEvent) {
          // Deep-clone message_start events to prevent the shared .content array
          // (shallow-copied from the agent's live partialMessage) from being mutated
          // by subsequent thinking_delta events before JSON.stringify serializes it.
          const safeEvent = clientEvent.type === "message_start"
            ? { ...clientEvent, message: structuredClone(clientEvent.message) }
            : clientEvent;
          sendClientEvent(safeEvent, seq);
        }
      };

      const publishSession = async () => {
        try {
          const session = await sessionPromise;
          if (closed) return;
          if (session.isAlive && !session.isAlive() && !session.isExtensionShutdownRequested?.()) {
            cleanup(true);
            return;
          }

          const bufferedEvents: Array<{ event: ServerAgentEvent; seq?: number }> = [];
          let snapshotPublished = false;
          const handleEvent = (event: ServerAgentEvent, seq?: number) => {
            if (event.type === "session_ended") {
              encode(event);
              cleanup(true);
              return;
            }
            if (event.type === "session_shutdown") {
              cleanup(true);
              return;
            }
            if (event.type === "session_backend_dead") {
              // The handle behind this stream is gone (child crash, wrapper
              // superseded, liveness probe on an old wrapper). Forward the frame,
              // then end the response: the EventSource reconnects, the route
              // re-resolves the session and binds the CURRENT handle. Without the
              // close the page kept a healthy transport to a dead handle and
              // missed every queue_update until a manual reload (2026-11-23).
              encode(event);
              cleanup(true);
              return;
            }
            if (!snapshotPublished) {
              bufferedEvents.push({ event, seq });
              return;
            }
            forwardEvent(event, snapshot, seq);
          };

          const stopListening = session.onEvent(handleEvent);
          if (closed) {
            stopListening();
            return;
          }
          if (session.isAlive && !session.isAlive() && !session.isExtensionShutdownRequested?.()) {
            stopListening();
            cleanup(true);
            return;
          }
          unsubscribe = stopListening;

          // A reconnecting page resumes from the last event id it applied (the SSE `id:` line):
          // replay what the session's bounded ring still holds after it. The replay is
          // synchronous with the subscription, so no live event can interleave; replayed events
          // take the same buffered path as live ones (snapshot-deduplicated, flushed after the
          // connected frame). Without a cursor (a first open, a stale one the page dropped) the
          // stream resumes live, as before.
          const since = meta?.since;
          if (typeof since === "number" && Number.isFinite(since) && session.replayEventsSince) {
            session.replayEventsSince(since, handleEvent);
          }

          // Deep-clone the snapshot to decouple from the live streamingMessage
          // whose .content array is shared with the agent's partialMessage and
          // gets mutated in-place by subsequent thinking_delta events.
          const rawSnapshot = session.streamingMessage;
          const snapshot = (rawSnapshot !== undefined && rawSnapshot !== null)
            ? withoutMessageSignatures(structuredClone(rawSnapshot))
            : rawSnapshot;
          // Canonical id echo: when the handle resolved from an alias/placeholder id (zcode:new-* etc.)
          // has been rebound to the real composite id, tell the client via the connected frame —
          // session_backend_ready is a one-shot event and streams that (re)connect after the rebind
          // miss it forever, leaving the client pinned to the alias id (the sidebar would show two
          // rows for the same session: the real one + the draft one). The wrapper carries sessionId,
          // the extension handle carries id; echo only when obtainable and different from the requested id.
          const asIded = session as { sessionId?: unknown; id?: unknown };
          // Collapse stacked agent prefixes before echoing: a handle adopted under a
          // composite spelling could carry "agent:agent:<uuid>" — the client would
          // migrate its URL/rows to the doubled id and stack one more layer per open.
          const rawCanonicalId = typeof asIded.sessionId === "string" && asIded.sessionId
            ? asIded.sessionId
            : typeof asIded.id === "string" && asIded.id ? asIded.id : undefined;
          const canonicalId = rawCanonicalId ? canonicalCompositeId(rawCanonicalId) : undefined;
          write({
            type: "connected",
            sessionId,
            ...(canonicalId && canonicalId !== sessionId ? { canonicalSessionId: canonicalId } : {}),
            isStreaming: session.isStreaming,
            // Lets the frontend restore the "running" state immediately on reconnect/new page — isStreaming
            // misses busy states such as mid-compaction (a manual compact aborts first, the run is no longer
            // active), which would render as "shown as not running".
            isRunning: session.isRunning?.() ?? session.isStreaming,
            // onEvent() has just replayed every request the session still holds,
            // so a reconnecting client can drop the ones closed while it was away.
            pendingExtensionUiIds: bufferedEvents.flatMap(({ event }) => (
              event.type === "extension_ui_request" && typeof event.id === "string" ? [event.id] : []
            )),
          });
          info.connectedAt = Date.now();
          for (const event of session.extensionDisplayEvents?.() ?? []) forwardEvent(event, snapshot);
          // [Root-cause fix for duplicated first characters] Events in the buffer (arriving between
          // listener installation and snapshot publication) are already fully reflected in the snapshot
          // (a clone of the live partialMessage): pi applies deltas to partialMessage before emitting
          // message_update. If the buffer were replayed first and the snapshot sent after, the frontend
          // would stitch the replayed deltas, then get overwritten by the snapshot, then stitch the
          // rAF-flushed batch deltas on top of the snapshot → duplicated content at the start of the
          // stream ("duplicated first letter/word"), only corrected by the full overwrite at
          // thinking_end/text_end. Therefore: with a snapshot present, only non-content events are
          // replayed (state events like agent_start); content events (message_update/message_start)
          // always defer to the snapshot; only when there is no snapshot (streamingMessage not yet
          // established) is the buffer replayed to rebuild.
          if (snapshot !== undefined && snapshot !== null) {
            for (const { event, seq } of bufferedEvents) {
              if (event.type === "message_update" || event.type === "message_start") continue;
              forwardEvent(event as ServerAgentEvent, rawSnapshot, seq);
            }
            encode({ type: "message_start", message: snapshot as AnnouncedMessage });
          } else {
            for (const { event, seq } of bufferedEvents) forwardEvent(event as ServerAgentEvent, rawSnapshot, seq);
          }
          snapshotPublished = true;
        } catch (error) {
          if (closed) return;
          write({
            type: "startup_error",
            errorMessage: `Failed to start agent: ${errorMessage(error)}`,
          });
          cleanup(true);
        }
      };

      // Attach the rejection handler before checking the request signal. The
      // route may already have started a shared cold-start promise.
      void publishSession();

      abortHandler = () => cleanup(true);
      if (req.signal.aborted) {
        cleanup(true);
        return;
      }
      req.signal.addEventListener("abort", abortHandler, { once: true });

      // The heartbeat must be a perceivable data event, not a comment line: comment lines (":\n\n")
      // don't trigger EventSource.onmessage, so the client can't use them to judge channel liveness
      // and would fall back to high-frequency state polling. A data event lets the client reliably
      // treat "silence past the threshold" as a dead channel. droppable (upstream): under backpressure
      // the heartbeat is the first thing to drop — liveness resumes with the next real event.
      // (Event type "heartbeat" per upstream; the fork's AgentEventConnection refreshes its
      // activity stamp on it just the same.)
      heartbeat = setInterval(() => write({ type: "heartbeat" }, { droppable: true }), AGENT_EVENT_HEARTBEAT_MS);

      // Force the response headers through without claiming that the agent is
      // ready. The client waits for the later `connected` data event.
      enqueueText(":\n\n");
    },
    cancel() {
      cancelStream(false);
    },
  }, {
    highWaterMark: STREAM_HIGH_WATER_MARK_BYTES,
    size: (chunk) => chunk.byteLength,
  });
}
