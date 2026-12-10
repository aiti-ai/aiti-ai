import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { hasUnsettledSubagentRun } from "@/lib/subagent-runtime";
import { renewHandleIdle } from "@/lib/session/handle-store";
import { sessionAliases, sessionAliveSync } from "@/lib/session/start-command";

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
  // E14: a `pi:<sid>` / external placeholder is addressed by uuid in the page,
  // but the runtime registers the NATIVE/composite id. Check every alias before
  // concluding the session is dormant (otherwise the veil stuck after start).
  const aliases = await sessionAliases(id);
  let rpc: ReturnType<typeof getRpcSession> | undefined;
  for (const alias of aliases) {
    const candidate = getRpcSession(alias);
    if (candidate?.isAlive()) { rpc = candidate; break; }
  }
  let handleRenewed = false;
  for (const alias of aliases) {
    if (renewHandleIdle(alias)) handleRenewed = true;
  }
  const live = sessionAliveSync(aliases);
  const alive = Boolean(rpc) || handleRenewed || live.alive;
  const handle = live.handle;
  // A wrapper built before a hot reload lacks the method; its own timer still runs.
  if (rpc && typeof rpc.renewIdleTimer === "function") rpc.renewIdleTimer();
  // Calls still running on the wrapper (fork-new): a backgrounded page corrects its
  // running-tools phase from the reply it already renews with — no extra request.
  // Same hot-reload guard as renewIdleTimer; handle-backed sessions omit the field
  // (the page treats absent as unknown, no correction).
  const runningTools = rpc && typeof rpc.runningToolCallsView === "function"
    ? rpc.runningToolCallsView()
    : undefined;
  return NextResponse.json({
    success: true,
    // E8: cold-session veil state; false = dormant, click to start.
    alive,
    // A run, a queued prompt, a `!` command or a compaction (isRunning()).
    running: rpc ? rpc.isRunning() : Boolean(handle?.isRunning()),
    // An extension dialog waiting for an answer.
    awaitingInput: Boolean(rpc && rpc.isAwaitingInput()),
    // A subagent under this session, at any depth, whose end starts a turn here.
    subagentsActive: hasUnsettledSubagentRun(id),
    ...(runningTools ? { runningTools } : {}),
  }, { headers: { "Cache-Control": "no-store" } });
}
