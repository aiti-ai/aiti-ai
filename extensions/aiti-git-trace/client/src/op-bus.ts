/**
 * aiti-git-trace · the browser side of the op frames
 *
 * The server already publishes every ledger write on the page event bus
 * (`__piPageEvents.publish("gt:op", evt)`), so the browser no longer opens an SSE of this
 * extension's own: subscribing to the bus topic `gt:op` shares the page's one connection with
 * running / mc:avail / ed-watch (one less same-origin long-lived connection, which matters on
 * HTTP/1.1's six-connection budget).
 *
 * Absent bus service (the event-bus extension is disabled or not deployed) → no subscription
 * (a no-op), and live updates fall back to the snapshot the panel reads when it opens. That is
 * the "topics only, no fallback" decision of 2026-09-09, as in aiti-model-wizard / aiti-editor.
 *
 * Refcounted: every consumer (the panel's live refresh, the footer's chips row) shares one bus
 * subscription; the last unsubscribe lets it go.
 */
import { extSvc } from "./host-shim";

export interface TraceOpFrame {
  kind?: string;
  sessionId?: string;
  row?: unknown;
}

type OpListener = (frame: TraceOpFrame) => void;

/** The shape of `ctx.registerExtService("aiti-event-bus.subscribe-topics")`: handler + whitelist. */
type TopicsSubscriber = (handler: (frame: TraceOpFrame & { type?: string }) => void, types: string[]) => { off: () => void };

const listeners = new Set<OpListener>();
let offBus: (() => void) | null = null;

/** Subscribe to the ledger's op frames. Returns the unsubscribe; the last one lets the bus topic go. */
export function subscribeTraceOps(listener: OpListener): () => void {
  listeners.add(listener);
  if (!offBus) {
    const subscribe = extSvc<TopicsSubscriber | undefined>("aiti-event-bus.subscribe-topics");
    if (subscribe) {
      try {
        offBus = subscribe((frame) => {
          if (!frame || frame.type !== "gt:op") return;
          for (const fn of [...listeners]) {
            try { fn(frame); } catch { /* a consumer's error must not stop the others */ }
          }
        }, ["gt:op"]).off;
      } catch {
        offBus = null;
      }
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && offBus) {
      try { offBus(); } catch { /* noop */ }
      offBus = null;
    }
  };
}