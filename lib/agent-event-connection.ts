import type { AgentWireEvent } from "./agent-events.ts";
import { AGENT_EVENT_REPLAY_MAX_AGE_MS } from "./agent-event-wire.ts";
import type { DebugEventConnectionSnapshot, DebugStreamCloseReason } from "./debug-types.ts";
import { ToolOutputDecoder } from "./tool-output-delta.ts";

export interface AgentEventSourceLike {
  readonly readyState: number;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  onerror: ((event: Event) => void) | null;
  close(): void;
}

export type AgentEventConnectionStatus = "ready_timeout" | "startup_error" | "closed";

export class AgentEventConnectionError extends Error {
  constructor(public readonly status: AgentEventConnectionStatus, message?: string) {
    super(message ?? (
      status === "ready_timeout"
        ? "Session backend startup timed out (the service may have just restarted and is cold-recovering); please retry shortly"
        : "Session event stream connection failed (the service may have just restarted or the network is flaky); please retry shortly"
    ));
    this.name = "AgentEventConnectionError";
  }
}

type Attempt = {
  promise: Promise<void>;
  ready: boolean;
  succeed(): void;
  fail(error: AgentEventConnectionError): void;
};

type Connection = {
  sessionId: string;
  source: AgentEventSourceLike;
  attempt: Attempt;
  watchdog: ReturnType<typeof setInterval> | null;
  openedAt: number;
  connectedAt: number | null;
  /** Last data of any kind, heartbeats included; null before the first. */
  lastSeenAt: number | null;
  lastHeartbeatAt: number | null;
  events: number;
  /** A read that got no answer beside this stream was tried again once (`readAgain()`). */
  readTriedAgain: boolean;
};

type FailReason = NonNullable<DebugEventConnectionSnapshot["lastError"]>["reason"];

export interface AgentEventConnectionOptions {
  /**
   * `since` is the resume cursor: the last SSE event id the page applied, sent only while it
   * is fresh, so the stream can replay exactly what this connection missed.
   */
  createSource(sessionId: string, since?: string): AgentEventSourceLike;
  onEvent(event: AgentWireEvent): void;
  shouldMaintain(sessionId: string): boolean;
  readinessTimeoutMs: number;
  reconnectDelayMs: number;
  /**
   * A ready stream that delivers nothing for this long, heartbeats included
   * (AGENT_EVENT_HEARTBEAT_MS), is dead and reconnects. Omitted: never.
   */
  staleAfterMs?: number;
  onUnexpectedError?(error: unknown): void;
  /**
   * A stream that was live dropped and is connected again (after its `connected` event): events
   * sent meanwhile are gone, so the page reads what it missed. Not called after a deliberate close.
   * Called too for a session whose read got no answer (`readAgain()`).
   */
  onResumed?(sessionId: string): void;
  /** Called when any data event (including the server heartbeat ping) arrives -- a channel-alive signal. */
  onActivity?(): void;
  /** Called on connection errors (onerror -> enters reconnect scheduling) -- a channel-suspicious signal. */
  onTrouble?(): void;
  /** One outage spans all retry attempts until the server says connected or we stop trying. */
  onRetryingChange?(sessionId: string | null): void;
}

const EVENT_SOURCE_OPEN = 1;
const EVENT_SOURCE_CLOSED = 2;

/**
 * The resume cursor to send when opening a source, if any: the last event id the page applied,
 * only for the same session and only while it is fresh (AGENT_EVENT_REPLAY_MAX_AGE_MS). A stale
 * cursor resumes live instead: replaying an old one-shot command over later typing would be wrong.
 */
export function resumeSince(
  last: { sessionId: string; id: string; at: number } | null,
  sessionId: string,
  now = Date.now(),
): string | undefined {
  return last && last.sessionId === sessionId && now - last.at <= AGENT_EVENT_REPLAY_MAX_AGE_MS ? last.id : undefined;
}
/** Reconnect backoff cap: base 1s -> 2s -> 4s -> ... capped at 30s to avoid a reconnect storm while the service is down. */
const MAX_RECONNECT_DELAY_MS = 30_000;

/** Owns the EventSource, agent-readiness handshake, and passive reconnect. */
export class AgentEventConnection {
  private current: Connection | null = null;
  private retry: { sessionId: string; timer: ReturnType<typeof setTimeout>; dueAt: number } | null = null;
  private retryGeneration = 0;
  /** Consecutive reconnect count (drives exponential backoff; reset on successful connect / when retrying stops). */
  private retryCount = 0;
  private retryingSessionId: string | null = null;
  private endedSessionId: string | null = null;
  /** The session whose live stream dropped, or whose read got no answer; its next `connected` resumes it (`onResumed`). */
  private lostSessionId: string | null = null;
  /**
   * The last SSE event id the page applied, with its session and when: a resume cursor. Kept
   * short-lived (AGENT_EVENT_REPLAY_MAX_AGE_MS) on purpose: a reconnect inside the window gets
   * exactly the events it missed, while a stream reopened later (a session left and returned to)
   * resumes live instead of re-applying old one-shot commands over what was typed since.
   */
  private lastEvent: { sessionId: string; id: string; at: number } | null = null;
  // Bookkeeping for snapshot() only: nothing here decides what the connection does.
  private opens = 0;
  private retries = 0;
  private lastError: DebugEventConnectionSnapshot["lastError"] = null;
  private lastClose: DebugEventConnectionSnapshot["lastClose"] = null;

  constructor(private readonly options: AgentEventConnectionOptions) {}

  /**
   * `reason` only labels the close in snapshot(). An idle connection left by an error no close has
   * ended yet (a startup error, a retry nobody wanted) is stamped too: the close ends that outage.
   */
  close(reason?: DebugStreamCloseReason): void {
    const openError = this.lastError !== null && !(this.lastClose && this.lastClose.at >= this.lastError.at);
    if (this.current || this.retry || openError) this.lastClose = { reason: reason ?? null, at: Date.now() };
    this.stopRetrying();
    if (this.current) this.discard(this.current, new AgentEventConnectionError("closed"));
    this.lostSessionId = null;
  }

  /**
  /**
   * The page's read of the session got no answer (back before the network, a server restarting): the
   * stream's next `connected` reads again, as after a drop. Beside a stream that is up already (the
   * read hung on a connection that died while the phone slept) it is read again after the reconnect
   * delay, once per stream, so a read that keeps failing never loops.
   */
  readAgain(sessionId: string): void {
    this.lostSessionId = sessionId;
    const connection = this.current;
    if (connection?.sessionId !== sessionId || !connection.attempt.ready || connection.readTriedAgain) return;
    connection.readTriedAgain = true;
    setTimeout(() => {
      if (this.current === connection) this.resumeLost(sessionId);
    }, this.options.reconnectDelayMs);
  }

  private resumeLost(sessionId: string): void {
    if (this.lostSessionId !== sessionId) return;
    this.lostSessionId = null;
    this.options.onResumed?.(sessionId);
  }

  /**
   * Immediate staleness evaluation, run when the page returns to the foreground: a
   * half-dead stream (readyState OPEN, frozen while the tab was backgrounded) is
   * judged and reconnected at once, instead of waiting for the watchdog's next tick
   * (up to staleAfterMs/3 away, and the staleness window itself is up to
   * staleAfterMs). Same criteria and action as the watchdog; `fail()`'s current-
   * connection guard makes concurrent evaluation with it idempotent. The watchdog
   * stays armed as the background fallback.
   */
  checkStaleNow(): void {
    const connection = this.current;
    const staleAfterMs = this.options.staleAfterMs;
    if (!connection?.attempt.ready || !staleAfterMs || connection.watchdog === null) return;
    if (Date.now() - (connection.lastSeenAt ?? connection.openedAt) > staleAfterMs) {
      this.fail(connection, new AgentEventConnectionError("closed"), "stale");
    }
  }

  /** What the connection holds now, as a plain copy. Reads fields only: it opens, closes and arms nothing. */
  snapshot(): DebugEventConnectionSnapshot {
    const connection = this.current;
    const retry = this.retry;
    return {
      sessionId: connection?.sessionId ?? retry?.sessionId ?? null,
      state: connection ? (connection.attempt.ready ? "connected" : "connecting") : retry ? "retrying" : "idle",
      readyState: connection ? connection.source.readyState : null,
      openedAt: connection?.openedAt ?? null,
      connectedAt: connection?.connectedAt ?? null,
      lastSeenAt: connection?.lastSeenAt ?? null,
      lastHeartbeatAt: connection?.lastHeartbeatAt ?? null,
      events: connection?.events ?? 0,
      opens: this.opens,
      retries: this.retries,
      retryDueAt: retry?.dueAt ?? null,
      watchdogArmed: Boolean(connection && connection.watchdog !== null),
      staleAfterMs: this.options.staleAfterMs ?? null,
      lastError: this.lastError ? { ...this.lastError } : null,
      lastClose: this.lastClose ? { ...this.lastClose } : null,
    };
  }

  maintain(sessionId: string): void {
    if (this.endedSessionId === sessionId || !this.options.shouldMaintain(sessionId)) return;
    const retryGeneration = this.retryGeneration;
    void this.ensureConnected(sessionId).catch((error) => {
      if (retryGeneration !== this.retryGeneration) return;
      if (error instanceof AgentEventConnectionError) {
        if (error.status === "startup_error") this.stopRetrying();
        else this.scheduleRetry(sessionId);
      } else {
        this.options.onUnexpectedError?.(error);
      }
    });
  }

  async ensureConnected(sessionId: string): Promise<void> {
    if (this.endedSessionId === sessionId) throw new AgentEventConnectionError("closed");
    while (true) {
      let connection = this.current;
      if (!connection || connection.sessionId !== sessionId) {
        connection = this.open(sessionId);
      } else if (
        connection.attempt.ready
        && connection.source.readyState === EVENT_SOURCE_OPEN
      ) {
        return;
      }

      await connection.attempt.promise;
      if (this.current !== connection) {
        if (this.current?.sessionId === sessionId) continue;
        throw new AgentEventConnectionError("closed");
      }
      if (connection.source.readyState === EVENT_SOURCE_OPEN) return;

      // A once-ready EventSource may otherwise remain CONNECTING indefinitely.
      this.lastClose = { reason: "stuck", at: Date.now() };
      this.discard(connection, new AgentEventConnectionError("closed"));
    }
  }

  private open(sessionId: string): Connection {
    if (this.retryingSessionId !== sessionId) this.setRetryingSession(null);
    if (this.current) {
      this.lastClose = { reason: "replaced", at: Date.now() };
      this.discard(this.current, new AgentEventConnectionError("closed"));
    }
    if (this.lostSessionId !== sessionId) this.lostSessionId = null;

    let source: AgentEventSourceLike;
    try {
      source = this.options.createSource(sessionId, resumeSince(this.lastEvent, sessionId));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = { reason: "error", message, at: Date.now() };
      throw new AgentEventConnectionError("closed", message);
    }
    this.opens += 1;

    let settled = false;
    let resolve!: () => void;
    let reject!: (error: AgentEventConnectionError) => void;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const timeout = setTimeout(() => {
      this.fail(connection, new AgentEventConnectionError("ready_timeout"), "ready_timeout");
    }, this.options.readinessTimeoutMs);
    const attempt: Attempt = {
      promise,
      ready: false,
      succeed() {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve();
      },
      fail(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      },
    };
    const openedAt = Date.now();
    const connection: Connection = {
      sessionId,
      source,
      attempt,
      watchdog: null,
      openedAt,
      connectedAt: null,
      lastSeenAt: null,
      lastHeartbeatAt: null,
      events: 0,
      readTriedAgain: false,
    };
    this.current = connection;
    // One per stream, as on the server: a new stream starts with whole outputs again.
    const toolOutputs = new ToolOutputDecoder();

    source.onmessage = (message) => {
      if (this.current !== connection) return;
      connection.lastSeenAt = Date.now();
      // EventSource keeps the last id across events that carry none (heartbeats), so this also
      // refreshes while the stream is merely alive: the cursor ages out only after a drop.
      if (message.lastEventId) this.lastEvent = { sessionId, id: message.lastEventId, at: connection.lastSeenAt };
      let event: AgentWireEvent;
      try {
        // The server writes nothing but `AgentWireEvent`s (agent-event-stream.ts's `encode`).
        event = JSON.parse(message.data) as AgentWireEvent;
      } catch {
        return;
      }

      if (event.type === "session_ended" && event.sessionId === sessionId) {
        this.endedSessionId = sessionId;
        this.close();
        this.options.onEvent(event);
        return;
      }
      // Heartbeat pings only refresh liveness and are not delivered to the business layer (callers need not handle them).
      // `ping` is an external-backend liveness frame that is not in pi's event union; the widened
      // comparison keeps the fork's swallow-it behavior under the typed events.
      if ((event.type as string) === "ping" || event.type === "heartbeat") {
        if (event.type === "heartbeat") connection.lastHeartbeatAt = connection.lastSeenAt;
        this.options.onActivity?.();
        return;
      }
      this.options.onActivity?.();
      if (event.type === "connected") {
        connection.connectedAt ??= connection.lastSeenAt;
        attempt.ready = true;
        attempt.succeed();
        this.stopRetrying();
        const staleAfterMs = this.options.staleAfterMs;
        if (staleAfterMs && connection.watchdog === null) {
          // Checked against the clock, so a background tab's throttled timer
          // only reconnects later, never wrongly.
          connection.watchdog = setInterval(() => {
            if (Date.now() - (connection.lastSeenAt ?? openedAt) > staleAfterMs) {
              this.fail(connection, new AgentEventConnectionError("closed"), "stale");
            }
          }, Math.max(1_000, Math.floor(staleAfterMs / 3)));
        }
      } else if (event.type === "startup_error") {
        const message = typeof event.errorMessage === "string" ? event.errorMessage : undefined;
        this.fail(connection, new AgentEventConnectionError("startup_error", message), "startup_error");
        return;
      }
      connection.events += 1;
      const decoded = toolOutputs.decode(event);
      if (!decoded) return;
      this.options.onEvent(decoded);
      if (event.type === "connected" && this.current === connection) this.resumeLost(sessionId);
    };
    source.onerror = () => {
      this.options.onTrouble?.();
      // EventSource readyState semantics (at error-event time):
      //   CONNECTING(0) = transient network drop (the browser is auto-reconnecting) --
      //                   manual backoff retry is enough;
      //   CLOSED(2)     = HTTP-level failure (4xx/5xx, e.g. session 404); the browser will
      //                   not auto-reconnect.
      // Treat CLOSED with startup_error semantics: when the server rejects the session,
      // fixed 1s manual retries are pure waste (a dead session was measured to cause a
      // 404 storm: 1 events request + 1 probe report per second). Once the session
      // recovers, the upper layer's maintain() trigger points rebuild the connection
      // (agent starts a run / session switch / starvation recovery).
      if (source.readyState === EVENT_SOURCE_CLOSED) {
        this.fail(connection, new AgentEventConnectionError(
          "startup_error",
          "Session event stream rejected by the server (HTTP-level error); reconnection stopped — it rebuilds automatically once the session recovers",
        ), "error");
        return;
      }
      this.fail(connection, new AgentEventConnectionError("closed"), "error");
    };

    return connection;
  }

  private fail(connection: Connection, error: AgentEventConnectionError, reason: FailReason): void {
    if (this.current !== connection) return;
    this.lastError = { reason, message: reason === "startup_error" ? error.message : null, at: Date.now() };
    this.discard(connection, error);
    if (error.status === "startup_error") this.stopRetrying();
    else this.scheduleRetry(connection.sessionId);
  }

  private discard(connection: Connection, error: AgentEventConnectionError): void {
    if (connection.attempt.ready && this.current === connection) this.lostSessionId = connection.sessionId;
    if (connection.watchdog !== null) clearInterval(connection.watchdog);
    connection.watchdog = null;
    connection.attempt.fail(error);
    connection.source.close();
    if (this.current === connection) this.current = null;
  }

  private scheduleRetry(sessionId: string): void {
    if (!this.options.shouldMaintain(sessionId)) return;
    if (this.retry?.sessionId === sessionId) return;
    this.clearRetry();

    // Exponential backoff: base 1s -> 2s -> 4s -> ... capped at 30s (retryCount resets on successful connect).
    const delay = Math.min(
      this.options.reconnectDelayMs * 2 ** this.retryCount,
      MAX_RECONNECT_DELAY_MS,
    );
    this.retryCount += 1;
    const timer = setTimeout(() => {
      if (this.retry?.timer !== timer) return;
      this.retry = null;
      this.retries += 1;
      this.maintain(sessionId);
    }, delay);
    this.retry = { sessionId, timer, dueAt: Date.now() + delay };
    this.setRetryingSession(sessionId);
  }

  private setRetryingSession(sessionId: string | null): void {
    if (this.retryingSessionId === sessionId) return;
    this.retryingSessionId = sessionId;
    this.options.onRetryingChange?.(sessionId);
  }

  private stopRetrying(): void {
    this.retryGeneration += 1;
    this.clearRetry();
    this.retryCount = 0;
    this.setRetryingSession(null);
  }

  private clearRetry(): void {
    if (this.retry) clearTimeout(this.retry.timer);
    this.retry = null;
  }
}

/** What `POST /api/agent/[id]/lease` answers besides keeping the session alive. */
export interface SessionLeaseReply {
  /** E8: false = dormant backend, show the cold start veil. */
  alive?: boolean;
  running?: boolean;
  awaitingInput?: boolean;
  subagentsActive?: boolean;
  /** Calls still running on the server (fork-new field, absent from older servers
   *  and handle-backed sessions — treat as unknown): a backgrounded page corrects
   *  its running-tools phase from the reply it already renews with. */
  runningTools?: { id: string; name: string; elapsedMs: number }[];
}

/**
 * How long a page waits for a lease reply. Over HTTP/1.1 a request queued behind six open
 * streams never leaves the browser, so no answer in time reads as a starved pool.
 */
export const SESSION_LEASE_TIMEOUT_MS = 5_000;

/**
 * Whether the server reports anything under way in the session: a run, a queued prompt, a `!`
 * command, a compaction, an extension dialog waiting for an answer, or a subagent left to finish
 * (its end starts a turn there). A hidden page keeps or reopens the session's stream while it does.
 */
export function sessionLeaseShowsActivity(reply: SessionLeaseReply | "unanswered" | null | undefined): boolean {
  if (!reply || reply === "unanswered") return false;
  return Boolean(reply.running || reply.awaitingInput || reply.subagentsActive);
}

/**
 * Whether a page hidden past its grace may close the selected session's stream (#1283): only when
 * the lease reply shows nothing under way. `"unanswered"` (no reply within SESSION_LEASE_TIMEOUT_MS,
 * or no network) releases: the pool is starved, which is what the release is for, or the stream
 * is down anyway. `null` (the server answered with an error) keeps the stream until the next check.
 */
export function canReleaseHiddenEventStream(reply: SessionLeaseReply | "unanswered" | null | undefined): boolean {
  if (reply === "unanswered") return true;
  if (!reply) return false;
  return !sessionLeaseShowsActivity(reply);
}
