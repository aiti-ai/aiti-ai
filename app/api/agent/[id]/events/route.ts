import { createAgentEventStream, createPendingAgentSessionHandle, type AgentEventStreamSession } from "@/lib/agent-event-stream";
import { resolveSessionPath } from "@/lib/session-reader";
import { getRpcSession } from "@/lib/rpc-manager";
import { wasSessionDeleted } from "@/lib/session-delete";
import type { AgentWireEvent } from "@/lib/agent-events";
import { waitForLiveSessionById } from "@/lib/session/live-wait";
import { isValidLivenessHolder } from "@/lib/session-liveness";
import { describeStreamClient } from "@/lib/stream-client";
import { resolveAnySession, resolveAttachBySessionId, attachIfBridged } from "@/lib/session";

export const dynamic = "force-dynamic";

// GET /api/agent/[id]/events?holder=<page id> - SSE stream of agent events. The holder, the
// request's reported address and its browser label only label the stream for the debug panel: the
// page's lease renewals keep the session alive, never the stream (#1283). &outputDeltas=1: a running
// tool's output comes as its changes (lib/tool-output-delta.ts). &deferImages=1: a message's
// images come without their data (lib/live-images.ts).
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (req.signal.aborted) return new Response(null, { status: 204 });
  const query = new URL(req.url).searchParams;
  const holderParam = query.get("holder");
  const holder = isValidLivenessHolder(holderParam) ? holderParam : null;
  // Resume cursor: the last SSE event id the page applied. Digits only; anything else resumes live.
  const sinceParam = new URL(req.url).searchParams.get("since");
  const since = sinceParam !== null && /^\d+$/.test(sinceParam) ? Number(sinceParam) : null;

  const filePath = await resolveSessionPath(id);

  // ── Bridge-occupancy detection (single-writer invariant, runs first; same as the agent/[id] POST) ──────────
  if (filePath) {
    let bridged;
    try {
      // Read path: attach live sessions only. A cold provider-owned session must
      // NOT be spawned just to open its event stream; it falls through to the
      // pending handle below and attaches once a real interaction starts it.
      bridged = await attachIfBridged(filePath, { create: false });
    } catch (e) {
      if ((e as { name?: string }).name === "BridgeOccupiedError") {
        // Fixed reason: the condition is conveyed by the code field; error details stay server-side.
        console.error("[events] bridge occupied for", id, e);
        return new Response(JSON.stringify({ error: "bridge occupied by another holder", code: "bridge_occupied" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        });
      }
      throw e;
    }
    // rpc-ui-bridge: an alive handle-store handle (spawn injection, pending-UI
    // replay, card answer methods) wins over the bare wrapper attach face.
    const viaHandleStoreEarly = resolveAnySession(id);
    const hsAliveEarly = viaHandleStoreEarly !== undefined && viaHandleStoreEarly.isAlive();
    const bridgedAlive = bridged !== undefined && bridged.isAlive();
    if (!hsAliveEarly && bridgedAlive) {
      const bridgedStream = createAgentEventStream(req, id, Promise.resolve(bridged) as Promise<AgentEventStreamSession>);
      return new Response(bridgedStream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }
  }

  // Fast path: already-running session (local registry, then provider handles).
  // Empty/unindexed session: socket path first — attach via a registry reverse lookup (does not depend on the file having been written)
  const liveResolved = !filePath ? await resolveAttachBySessionId(id) : undefined;
  const session = getRpcSession(id);
  let sessionPromise;
  // rpc-ui-bridge: prefer the handle-store handle (the one carrying spawn
  // injection, pending-UI replay and the card answer methods) over the
  // detached-wrapper attach face, which is a bare pass-through without them.
  const viaHandleStore = resolveAnySession(id);
  const live = (session?.isAlive() ? session : null)
    ?? (viaHandleStore?.isAlive() ? viaHandleStore : null)
    ?? liveResolved
    ?? viaHandleStore;
  if (live?.isAlive()) {
    sessionPromise = Promise.resolve(live);
  } else if (filePath) {
    if (req.signal.aborted) return new Response(null, { status: 204 });
    // E3: a placeholder uuid is an external anchor, never a local pi session.
    // Opening the page (SSE included) must not resume the backend: stay pending
    // until an explicit start/send registers a handle (waitForLiveSessionById).
    sessionPromise = Promise.resolve(createPendingAgentSessionHandle(
      (onReady) => waitForLiveSessionById(id, onReady),
    ));
  } else if (/^[a-z][\w-]*:/.test(id) && !id.startsWith("pi:")) {
    // Composite external ids (zcode:sess_x etc.) follow the same rule: SSE opens
    // immediately and attaches when the user starts the session. No backend spawn
    // on open (plan E3/E8).
    if (req.signal.aborted) return new Response(null, { status: 204 });
    sessionPromise = Promise.resolve(createPendingAgentSessionHandle(
      (onReady) => waitForLiveSessionById(id, onReady),
    ));
  } else {
    if (!wasSessionDeleted(id)) return new Response("Session not found", { status: 404 });
    // A page still on a session deleted elsewhere leaves it, as after ctx.shutdown(); a 404 only made it retry.
    const ended: AgentWireEvent = { type: "session_ended", sessionId: id };
    return new Response(`data: ${JSON.stringify(ended)}\n\n`, { headers: SSE_HEADERS });
  }

  const outputDeltas = query.get("outputDeltas") === "1";
  const stream = createAgentEventStream(req, id, sessionPromise as Promise<AgentEventStreamSession>, { holder, since, ...describeStreamClient(req.headers) }, { outputDeltas, deferImages: query.get("deferImages") === "1" });

  return new Response(stream, { headers: SSE_HEADERS });
}

// No `no-transform`: Next gzips the stream and flushes after every event (docs/agents/sessions.md).
const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};
