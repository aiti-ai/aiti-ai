import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { hasUnsettledSubagentRun } from "@/lib/subagent-runtime";
import { findAliveHandleById } from "@/lib/session";
import { renewHandleIdle } from "@/lib/session/handle-store";

// POST /api/agent/[id]/lease - A page renews the session it has selected, whether or not it
// holds the event stream: the session's idle countdown starts over (renewIdleTimer()), so it
// is reaped one idle timeout after the last page let go. The reply says what is under way:
// a hidden page lets go of an idle stream and opens it again when this reports activity
// (#1283). Never starts a wrapper.
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const session = getRpcSession(id);
  const rpcAlive = Boolean(session?.isAlive());
  // E19: a page holding an external session must renew the PROVIDER handle's
  // idle timer too, or E6 reaps the backend while the page still looks open.
  const handleRenewed = renewHandleIdle(id);
  const handle = findAliveHandleById(id);
  const alive = rpcAlive || handleRenewed || Boolean(handle?.alive());
  // A wrapper built before a hot reload lacks the method; its own timer still runs.
  if (rpcAlive && typeof session!.renewIdleTimer === "function") session!.renewIdleTimer();
  return NextResponse.json({
    success: true,
    // E8: cold-session veil state; false = dormant, click to start.
    alive,
    // A run, a queued prompt, a `!` command or a compaction (isRunning()).
    running: rpcAlive ? session!.isRunning() : Boolean(handle?.isRunning()),
    // An extension dialog waiting for an answer.
    awaitingInput: rpcAlive && session!.isAwaitingInput(),
    // A subagent under this session, at any depth, whose end starts a turn here.
    subagentsActive: hasUnsettledSubagentRun(id),
  }, { headers: { "Cache-Control": "no-store" } });
}
