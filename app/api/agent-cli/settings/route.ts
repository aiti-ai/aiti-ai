import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { readSettings, writeSettings } from "@/lib/agent-cli/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET  /api/agent-cli/settings → { mode: "off" | "remind" | "auto" }
 * POST /api/agent-cli/settings { mode }
 *
 * Machine-wide (shared by every pi-web instance): off disables checks,
 * remind (default) only shows updates, auto also runs approved updates.
 */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req as never)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  return NextResponse.json(await readSettings());
}

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req as never)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "content-type must be application/json" }, { status: 415 });
  }
  const body = (await req.json().catch(() => ({}))) as { mode?: unknown };
  try {
    return NextResponse.json(await writeSettings(body.mode));
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}
