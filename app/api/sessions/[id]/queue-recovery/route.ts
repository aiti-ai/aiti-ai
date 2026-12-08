import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { resolveAnySession } from "@/lib/session";
import { resolveSessionPath } from "@/lib/session-reader";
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

/** Live queue of a backend-owned session, or null when the session is not handle-backed. */
async function liveBackendQueue(id: string): Promise<{ steering: string[]; followUp: string[] } | null> {
  try {
    const session = resolveAnySession(id);
    const manage = (session as unknown as {
      handle?: { queueManage?: (req: { action: "list" }) => Promise<{ steering?: string[]; followUp?: string[] }> };
    })?.handle?.queueManage;
    if (!manage) return null;
    const live = await manage.call((session as unknown as { handle: unknown }).handle, { action: "list" });
    return { steering: [...(live?.steering ?? [])], followUp: [...(live?.followUp ?? [])] };
  } catch {
    return null;
  }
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
 * Lists queued messages that survived a server restart and were never
 * processed (the "pending recovery" list). Deliberately lightweight: it reads
 * the sidecar file directly and does NOT create an AgentSession.
 *
 * When a live wrapper exists, its in-memory recovery list is authoritative
 * (it excludes messages currently in the live queue). Backend-owned sessions keep
 * their queue in another process, so the sidecar is filtered against that queue instead:
 * a message that is still queued is not a "recovered" one (the recovery dialog would pop
 * on every open, offering to re-queue what is already waiting).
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

    const sidecar = loadQueue(filePath);
    const live = await liveBackendQueue(id);
    const items = (live ? subtractLive(sidecar, live) : sidecar).map(toPublicView);
    return NextResponse.json({ items });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
