import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { resolveAnySession, attachIfBridged, canonicalCompositeId, staticCapabilitiesForAgent } from "@/lib/session";
import { resolveSessionPath } from "@/lib/session-reader";
import { getPlaceholder } from "@/lib/session/placeholder";
import { waitForHostingSwitch } from "@/lib/session/hosting-lock";
import { waitSessionReady } from "@/lib/session/ready";
import { cachedSessionHistory } from "@/lib/session/history-cache";
import { getRegistry } from "@/lib/ext/registry";
import { applyQueuedFlag } from "@/lib/compact-queue";
import { mergeHandleState } from "@/lib/session/handle-state";
import { externalColdReadEnabled, isExternalCompositeId, readExternalColdHistory } from "@/lib/external-cold-read";

/**
 * Capability declaration for a composite id whose backend is not running yet.
 *
 * The page renders the composer's controls from `state.capabilities`, and a cold session
 * (just opened / after a restart / never sent a message) has no handle to ask — so the mode
 * dropdown did not exist until the first send. Providers answer for their own family here
 * (`staticCapabilities`, protocol-level flags only). No process is spawned by this read.
 */
function coldCapabilities(id: string): Record<string, boolean> | undefined {
  const sep = id.indexOf(":");
  // Composite ids only ("<agentKey>:<sid>"); a plain pi session path has nothing to declare.
  if (sep <= 0) return undefined;
  try {
    const declared = staticCapabilitiesForAgent(id.slice(0, sep));
    return declared as Record<string, boolean> | undefined;
  } catch {
    return undefined;
  }
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    // A hosting switch stops the old process before starting the new one;
    // answer after the switch settles instead of 404ing mid-swap.
    await waitForHostingSwitch(id);
    // Bridged-session detection first (same as above)
    {
      const fp = await resolveSessionPath(id);
      if (fp) {
        let bridged;
        try {
          // Opening a session is a read: attach live processes only, never spawn.
          bridged = await attachIfBridged(fp, { create: false });
        } catch (e) {
          if ((e as { name?: string }).name !== "BridgeOccupiedError") throw e;
          // Another web instance drives this detached (single-client) wrapper. Live state is
          // not ours to read — answer the disk view (idle) instead of a 409 console error;
          // sends still fail loud on the write path.
          console.warn(`[sessions/state] ${id}: ${(e as Error).message} — answering from the disk view`);
          bridged = undefined;
        }
        if (bridged?.isAlive()) {
          const state = (await bridged.send({ type: "get_state" }).catch(() => null)) as Record<string, unknown> | null;
          // Parked-compaction flag (lib/compact-queue) — pending indicator survives reload.
          applyQueuedFlag(id, state);
          // Handle-backed adapters (attach/spawn recovery double-key) also flow through
          // here — their capability declaration must ride *inside* `state`: the frontend
          // reads liveState.capabilities/backendSource (AgentStateResponse), so a
          // top-level copy left spawn sessions without capabilities and edit-from-here
          // fell back to navigate_tree (rejected by the pi spawn backend).
          const handleCapabilities = (bridged as { handle?: { capabilities?: unknown } }).handle
            ?.capabilities ?? (bridged as unknown as { capabilities?: unknown }).capabilities;
          return NextResponse.json({
            running: true,
            state: mergeHandleState(state, handleCapabilities, bridged.source),
            bridged: true,
            // Kept at the top level for diagnostics/non-frontend readers.
            capabilities: handleCapabilities,
            backendSource: bridged.source,
          });
        }
      }
    }
    const rpc = getRpcSession(id);
    if (rpc?.isAlive()) {
      const state = (await rpc.send({ type: "get_state" })) as Record<string, unknown>;
      applyQueuedFlag(id, state);
      return NextResponse.json({ running: true, state });
    }

    // Backend (provider-handle) sessions: state via the wrapper adapter.
    const wrapped = resolveAnySession(id);
    if (wrapped?.isAlive()) {
      await waitSessionReady(wrapped);
      const state = (await wrapped.send({ type: "get_state" })) as Record<string, unknown> | null;
      applyQueuedFlag(id, state);
      const wrappedId = (wrapped as { sessionId?: string }).sessionId;
      const cached = cachedSessionHistory([id, canonicalCompositeId(id), wrappedId ?? ""]);
      if (state && cached && cached.length > Number(state.messageCount ?? 0)) state.messageCount = cached.length;
      return NextResponse.json({
        running: true,
        // Pass capability declarations through to the frontend (capability-aware control rendering)
        state: mergeHandleState(
          state,
          (wrapped as { handle?: { capabilities?: unknown } }).handle
            ?.capabilities ?? (wrapped as unknown as { capabilities?: unknown }).capabilities,
          wrapped.source,
        ),
      });
    }

    // Dormant fallback (read-only snapshots such as task lists) — placed before the
    // 404: backend composite ids ("<agentKey>:<sid>") have no local session path, so
    // the 404 guard always fires for them; the fallback must run before it. Backend
    // extensions may provide "<extId>.sessionDormantState" (compositeId) =>
    // Promise<{tasks?: ...} | null> (field names aligned with the AgentStateResponse
    // wire format; the zcode agent extension implementation = a recent task snapshot
    // at <stateDir>/task-lists/<sid>.json). The first non-empty response is merged
    // into state; when all are absent → fall through to the usual 404/running:false.
    let dormantState: Record<string, unknown> | null = null;
    try {
      const services = getRegistry().services;
      for (const entry of services.list()) {
        if (!entry.key.endsWith(".sessionDormantState")) continue;
        const impl = services.get<(compositeId: string) => Promise<Record<string, unknown> | null>>(entry.key);
        if (typeof impl !== "function") continue;
        const res = await impl(id).catch(() => null);
        if (res && typeof res === "object") { dormantState = res; break; }
      }
    } catch { /* registry not bootstrapped etc.: degrade to no data */ }
    if (dormantState) {
      return NextResponse.json({ running: false, state: dormantState });
    }
    if (!await resolveSessionPath(id)) {
      // External placeholder sessions can be momentarily absent while the
      // hosting switch rewrites their anchor file; the registry still knows
      // them, so this is "idle", not a missing session.
      let placeholderKnown = false;
      try {
        // A legacy URL can carry a repeated agent prefix; the registry is keyed by the
        // canonical composite id.
        placeholderKnown = id.includes(":") && !!(getPlaceholder(id) ?? getPlaceholder(canonicalCompositeId(id)));
      } catch { /* registry unavailable → normal 404 */ }
      if (!placeholderKnown) {
        // Cold external composite ids (a fresh instance has neither a handle nor a
        // placeholder row yet — plan E3 serves their history straight from the index):
        // when the index knows the session, answer an authoritative idle state instead
        // of a 404. The page's loadSession surfaces a failed state read as a console
        // error, and the session IS openable — its backend spawns on the first send,
        // not on open, so idle is the true state. A session the index does not know
        // (deleted / foreign id) still 404s below.
        if (isExternalCompositeId(id) && externalColdReadEnabled(id.slice(0, id.indexOf(":")))) {
          const cold = await readExternalColdHistory([id, id.slice(id.indexOf(":") + 1)], { deferMedia: true }).catch(() => null);
          if (cold) {
            // Static provider declaration only (see coldCapabilities): enough for the composer
            // to offer the mode dropdown before the backend starts, nothing that needs a live
            // handle. The declared mode LIST stays absent — the frontend falls back to its
            // static table until the backend announces its own.
            const capabilities = coldCapabilities(id);
            return NextResponse.json({
              running: false,
              state: {
                sessionId: id,
                isStreaming: false,
                isRunning: false,
                isBashRunning: false,
                isCompacting: false,
                messageCount: cold.messages.length,
                queuedMessages: { steering: [], followUp: [] },
                tasks: [],
                ...(capabilities ? { capabilities } : {}),
                // No model/systemPrompt: the backend is not running yet — the page treats
                // absent fields as "not provided this time".
              },
            });
          }
        }
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
    }
    // Placeholder-known idle session: same static declaration as the cold branch — the row
    // exists but no process is attached, and the mode dropdown must not vanish on reopen.
    const capabilities = coldCapabilities(id);
    return NextResponse.json({ running: false, ...(capabilities ? { state: { sessionId: id, capabilities } } : {}) });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
