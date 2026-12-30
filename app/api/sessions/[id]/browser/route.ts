import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { BrowserSettingsError, sessionBrowserValue, sessionHeadedValue, setSessionBrowserValue, setSessionHeadedValue } from "@/lib/session-browser";
import { resolveSessionBrowserSelection } from "@/lib/session-browser-request";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET  /api/sessions/[id]/browser
 *   Current per-session browser binding ("default" = follow global) and headed
 *   override (null = follow global).
 *
 * PUT  /api/sessions/[id]/browser { browser?: "default" | token, headed?: true | false | null }
 *   Bind this session's future bash commands, stdio MCP servers and extension
 *   tool runs to a browser and/or headed-window mode. Running processes /
 *   connected MCP servers are never migrated.
 */

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const agentDir = getAgentDir();
  return NextResponse.json({
    ok: true,
    sessionId: id,
    browser: sessionBrowserValue(agentDir, id),
    headed: sessionHeadedValue(agentDir, id),
  });
}

export async function PUT(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const agentDir = getAgentDir();
  try {
    const body = (await req.json().catch(() => ({}))) as { browser?: unknown; headed?: unknown };
    if (body?.browser === undefined && body?.headed === undefined) {
      const resolved = resolveSessionBrowserSelection(undefined, agentDir);
      if (!resolved.ok) return NextResponse.json(resolved.body, { status: resolved.status });
    }
    if (body?.browser !== undefined) {
      const resolved = resolveSessionBrowserSelection(body.browser, agentDir);
      if (!resolved.ok) return NextResponse.json(resolved.body, { status: resolved.status });
      await setSessionBrowserValue(agentDir, id, resolved.selection.browser);
    }
    if (body?.headed !== undefined) {
      let next: boolean | null;
      if (body.headed === null || body.headed === "default") next = null;
      else if (typeof body.headed === "boolean") next = body.headed;
      else if (body.headed === "true") next = true;
      else if (body.headed === "false") next = false;
      else {
        return NextResponse.json({ ok: false, code: "invalid_headed", error: "headed must be true, false or default" }, { status: 400 });
      }
      await setSessionHeadedValue(agentDir, id, next);
    }
    return NextResponse.json({
      ok: true,
      sessionId: id,
      browser: sessionBrowserValue(agentDir, id),
      headed: sessionHeadedValue(agentDir, id),
    });
  } catch (error) {
    if (error instanceof BrowserSettingsError) {
      return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  return PUT(req, context);
}
