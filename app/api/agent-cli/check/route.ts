import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { check } from "@/lib/agent-cli/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/agent-cli/check
 * body: { providerTypes?: string[], force?: boolean }
 *
 * Probes the CLIs behind the requested backends (all when omitted) and answers
 * one snapshot per executable: installed/latest version, update plan and state.
 * Answers are cached for an hour; force re-runs the probes. Mode "off" answers
 * empty unless forced (the management panel's explicit check).
 */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req as never)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "content-type must be application/json" }, { status: 415 });
  }
  const body = (await req.json().catch(() => ({}))) as { providerTypes?: unknown; force?: unknown };
  const providerTypes = Array.isArray(body.providerTypes)
    ? body.providerTypes.filter((value): value is string => typeof value === "string").slice(0, 200)
    : undefined;
  const answer = await check({ providerTypes, force: body.force === true });
  return NextResponse.json(answer);
}
