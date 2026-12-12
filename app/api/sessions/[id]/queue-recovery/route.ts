import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { attachIfBridged, resolveAnySession, HandleSessionAdapter, type WrappedSessionLike } from "@/lib/session";
import { resolveSessionPath } from "@/lib/session-reader";
import { findOtherInstanceRunner } from "@/lib/running-journal";
import { findEntryBySession, probeEndpoint } from "@/lib/agent-starter/registry.ts";
import {
  loadQueue,
  type PendingRecoveryItem,
  type QueueEntry,
} from "@/lib/queue-store";

function toPublicView(entry: QueueEntry): PendingRecoveryItem {
  return {
    id: entry.id,
    kind: entry.kind,
    text: entry.text,
    hasImages: Boolean(entry.images?.length),
    queuedAt: entry.queuedAt,
  };
}

/**
 * Live queue of a session-like object, or null when it cannot be read (backend dying,
 * protocol gap, a backend without queueManage). Callers must treat null as "owned but
 * unknown", never as "empty".
 */
async function liveQueueOf(
  session: WrappedSessionLike,
): Promise<{ steering: string[]; followUp: string[] } | null> {
  // Backend-owned queue: the handle is the authority. get_state would fabricate an
  // empty queuedMessages for a backend without queueManage — that is "unknown", not
  // "nothing queued", and treating it as empty would resurrect the sidecar mirror as
  // a false recovery list.
  if (session instanceof HandleSessionAdapter) {
    const manage = session.handle.queueManage;
    if (typeof manage !== "function") return null;
    try {
      const live = await manage.call(session.handle, { action: "list" });
      const steering = live?.steering;
      const followUp = live?.followUp;
      if (!Array.isArray(steering) || !Array.isArray(followUp)) return null;
      return { steering: steering.map(String), followUp: followUp.map(String) };
    } catch {
      return null;
    }
  }
  try {
    const state = await session.send({ type: "get_state" }) as {
      queuedMessages?: { steering?: unknown; followUp?: unknown };
    } | null;
    const steering = state?.queuedMessages?.steering;
    const followUp = state?.queuedMessages?.followUp;
    if (!Array.isArray(steering) || !Array.isArray(followUp)) return null;
    return { steering: steering.map(String), followUp: followUp.map(String) };
  } catch {
    return null;
  }
}

/**
 * Live backend owning this session, resolved through the same chain as
 * /api/sessions/[id]/state: bridged/detached first, then the handle store.
 *
 * The bridge step matters here: a running session whose handle is not in this
 * instance's store yet (page load racing the attach, a recycled handle store)
 * would otherwise look cold, and the sidecar — which mirrors the LIVE queue —
 * would be reported as recovery entries.
 */
async function resolveLiveBackend(id: string, sessionFile: string): Promise<WrappedSessionLike | undefined> {
  const bridged = await attachIfBridged(sessionFile, { create: false });
  if (bridged?.isAlive()) return bridged;
  const handle = resolveAnySession(id);
  return handle?.isAlive() ? handle : undefined;
}

/** Sidecar entries minus those the backend still reports as queued (count-based). */
function subtractLive(
  entries: QueueEntry[],
  live: { steering: string[]; followUp: string[] },
): QueueEntry[] {
  const budget = new Map<string, number>();
  for (const text of live.steering) budget.set(`steer\u0000${text}`, (budget.get(`steer\u0000${text}`) ?? 0) + 1);
  for (const text of live.followUp) budget.set(`followUp\u0000${text}`, (budget.get(`followUp\u0000${text}`) ?? 0) + 1);
  return entries.filter((entry) => {
    const key = `${entry.kind}\u0000${entry.text}`;
    const left = budget.get(key) ?? 0;
    if (left <= 0) return true;
    budget.set(key, left - 1);
    return false;
  });
}

/**
 * GET /api/sessions/[id]/queue-recovery
 *
 * Lists queued messages that survived a restart and were never processed (the
 * "pending recovery" list). Deliberately lightweight: it reads the sidecar file
 * directly and does NOT create an AgentSession.
 *
 * Precision rule: the sidecar is a MIRROR of the live queue, so it only counts as
 * recovery evidence when no live owner holds the session. If an owner exists, its
 * queue is the authority: entries still in it are not "recovered" ones, and when
 * the queue cannot be read at all the answer is empty rather than a guess — a
 * false recovery dialog over a perfectly live queue is worse than a delayed one
 * (2026-12-10 report: recovery dialog flashed during a long silent run, then the
 * live queue loaded and it disappeared).
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      // External-agent composite ids (`zcode:sess_xxx`, `cursor:<sid>` etc.) have no pi JSONL
      // queue file and by definition have no pending pi queue to recover; return an empty list
      // rather than 404. Otherwise useAgentSession unconditionally fetches this endpoint when
      // mounting any session, making every prefixed external-agent session emit 404 noise
      // (semantically "no queue" is itself the correct answer, and it still distinguishes
      // genuinely nonexistent local ids).
      if (id.indexOf(":") > 0) {
        return NextResponse.json({ items: [] });
      }
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const rpc = getRpcSession(id);
    if (rpc?.isAlive()) {
      const state = await rpc.send({ type: "get_state" }) as { pendingRecovery?: PendingRecoveryItem[] };
      return NextResponse.json({ items: state.pendingRecovery ?? [] });
    }
    // A wrapper exists but is not alive (closing / replacement in flight): its successor's
    // state read carries the recovery list. The sidecar still mirrors the live queue of the
    // wrapper being torn down — never offer that as recovery.
    if (rpc) {
      return NextResponse.json({ items: [] });
    }

    let live: WrappedSessionLike | undefined;
    /** Launch time of the detached wrapper owning this session (0 = none known). Set only
     *  when the registry branch resolved the live backend, so the lifetime filter below
     *  never applies to backends reached through other paths (bridged / plain handles). */
    let wrapperLaunchedAt = 0;
    // Detached wrapper probe first: a wrapper serves ONE client, so attaching one that is
    // already live just to answer this question would steal the connection the owning page
    // is streaming from (dev + prod share the registry). The probe is connect+close and
    // never promotes a client; "unknown" (timeout) counts as alive.
    const wrapperEntry = findEntryBySession(id);
    if (wrapperEntry) {
      const endpoint = await probeEndpoint(wrapperEntry.socket).catch(() => "unknown" as const);
      if (endpoint !== "dead") {
        const handle = resolveAnySession(id);
        // Read the queue only when this instance already holds the handle; otherwise the
        // queue is live in the wrapper's own process — not lost, and not ours to recover.
        if (!handle?.isAlive()) return NextResponse.json({ items: [] });
        live = handle;
        wrapperLaunchedAt = wrapperEntry.createdAt;
      }
    }
    try {
      if (!live) live = await resolveLiveBackend(id, filePath);
    } catch (error) {
      // BridgeOccupiedError / attach failure: another live instance drives this session
      // (shared sessions directory). Its queue is live there, not ours to recover.
      console.warn(`[queue-recovery] ${id}: live backend unresolved (${error instanceof Error ? error.message : String(error)}) — answering empty`);
      return NextResponse.json({ items: [] });
    }
    if (live) {
      const queue = await liveQueueOf(live);
      // Live owner, queue unreadable: answer empty. The live state path stays the authority
      // (a handle backend's get_state carries its queue; a wrapper carries pendingRecovery).
      const entries = queue ? subtractLive(loadQueue(filePath), queue) : [];
      // Backend-lifetime rule: the sidecar is a snapshot kept by a pi-web-side adapter, and
      // that adapter dies with every pi-web restart. When the queue-owning backend (the
      // detached wrapper's pi child) was launched BEFORE an entry was queued and is still
      // alive now, the same process has held the queue continuously since the enqueue —
      // nothing can have been lost: still-queued entries stay visible in the live queue,
      // delivered ones are simply done. The stale snapshot is not recovery evidence; only
      // entries older than the current wrapper lifetime (queued before it launched — the
      // previous child, which has since died, owned them) stay recoverable. Every spawn
      // writes a fresh registry entry (createdAt = launch time), so a relaunched wrapper
      // correctly falls back to keeping its sidecar entries (2026-12-12 report: a follow-up
      // queued 22s before a pi-web restart, delivered by the surviving detached pi, still
      // popped the recovery dialog).
      const items = entries
        .filter((entry) => !(wrapperLaunchedAt > 0 && entry.queuedAt >= wrapperLaunchedAt))
        .map(toPublicView);
      return NextResponse.json({ items });
    }

    // Another live instance runs this session file from the shared sessions directory:
    // the queue is live there, so the sidecar is a mirror, not recovery evidence.
    if (findOtherInstanceRunner(filePath)) {
      return NextResponse.json({ items: [] });
    }

    // Cold: no live owner holds this queue — the sidecar is the only trace left.
    return NextResponse.json({ items: loadQueue(filePath).map(toPublicView) });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
