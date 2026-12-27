import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { updateCli } from "@/lib/agent-cli/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/agent-cli/update  body: { cliId: string }
 *
 * Runs the declared update for one CLI. The caller names a CLI id only: the
 * command comes from the backend extension's declaration, never from the
 * request. 409 = busy / locked / cooling down, 423 = no runnable plan (the
 * answer carries the command to run manually), 504 = the updater did not finish.
 */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req as never)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "content-type must be application/json" }, { status: 415 });
  }
  const body = (await req.json().catch(() => ({}))) as { cliId?: unknown };
  const cliId = typeof body.cliId === "string" ? body.cliId.slice(0, 4096) : "";
  if (!cliId) {
    return NextResponse.json({ ok: false, error: "cliId is required" }, { status: 400 });
  }
  const answer = await updateCli(cliId);
  return NextResponse.json(answer, { status: answer.status });
}
