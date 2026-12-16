import { NextResponse } from "next/server";
import { describeSessionHosting } from "@/lib/session/hosting";
import { getRpcSession } from "@/lib/rpc-manager";
import { resolveAnySession } from "@/lib/session";
import { killToolShell, listChildProcesses, pickToolShell, toolStartedSince } from "@/lib/tool-command-kill";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/sessions/[id]/tool-command/kill { toolCallId, command, elapsedMs }
 *
 * Stop one running tool command by killing the shell process pi spawned for it,
 * leaving the turn alive (the tool returns its exit result and the agent goes on).
 * `abort_bash` cannot do this: it only aborts `!` commands. The shell is a direct
 * child of the session's agent process (the hosting route's pid) and, on POSIX, its
 * own process-group leader; the command text and the call's elapsed time pick it out.
 * External backends have no local process tree and answer 409.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as { toolCallId?: unknown; command?: unknown; elapsedMs?: unknown };
  const toolCallId = typeof body.toolCallId === "string" ? body.toolCallId : "";
  if (!toolCallId) {
    return NextResponse.json({ ok: false, code: "bad_request", error: "toolCallId is required" }, { status: 400 });
  }
  const command = typeof body.command === "string" ? body.command : "";
  const elapsedMs = typeof body.elapsedMs === "number" && Number.isFinite(body.elapsedMs) && body.elapsedMs >= 0
    ? body.elapsedMs
    : undefined;

  let info;
  try {
    info = await describeSessionHosting(id);
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "not_found", error: error instanceof Error ? error.message : String(error) },
      { status: 404 },
    );
  }
  if (!info.alive) {
    return NextResponse.json({ ok: false, code: "not_alive", error: "the session has no live process" }, { status: 409 });
  }
  if (info.agentKind === "external" || typeof info.pid !== "number") {
    return NextResponse.json(
      { ok: false, code: "unsupported", error: "this backend has no local command process to stop" },
      { status: 409 },
    );
  }

  // Best-effort server-side check: when a local wrapper can report its running calls,
  // the tool id must still be one of them (a stale dialog must not kill a sibling).
  const candidates = [getRpcSession(info.nativeSessionId), getRpcSession(id), resolveAnySession(id)];
  for (const candidate of candidates) {
    const view = (candidate as { runningToolCallsView?: () => Array<{ id: string; name: string }> } | undefined)?.runningToolCallsView;
    if (typeof view !== "function") continue;
    let running: Array<{ id: string; name: string }> = [];
    try {
      running = view.call(candidate);
    } catch {
      break;
    }
    const call = running.find((entry) => entry.id === toolCallId);
    if (!call) {
      return NextResponse.json({ ok: false, code: "not_running", error: "the tool call is no longer running" }, { status: 409 });
    }
    if (call.name !== "bash") {
      return NextResponse.json({ ok: false, code: "unsupported_tool", error: "only bash tool calls can be stopped by process" }, { status: 409 });
    }
    break;
  }

  const children = await listChildProcesses(info.pid);
  const child = pickToolShell(children, { command, startedSince: toolStartedSince(elapsedMs) });
  if (!child) {
    return NextResponse.json(
      { ok: false, code: "not_found", error: "no matching command process under the agent", rootPid: info.pid },
      { status: 404 },
    );
  }
  const killed = await killToolShell(child.pid);
  if (!killed.ok) {
    return NextResponse.json({ ok: false, code: "kill_failed", error: killed.error }, { status: 500 });
  }
  console.log(`[tool-command-kill] session=${id} tool=${toolCallId} pid=${child.pid} root=${info.pid}`);
  return NextResponse.json({ ok: true, pid: child.pid, rootPid: info.pid });
}