import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { BrowserSettingsError, sessionBrowserValue, setSessionBrowserValue } from "@/lib/session-browser";
import { resolveSessionBrowserSelection } from "@/lib/session-browser-request";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET  /api/sessions/[id]/browser
 *   Current per-session browser binding ("default" = follow the global default).
 *
 * PUT  /api/sessions/[id]/browser { browser: "default" | token }
 *   Bind this session's future bash commands, stdio MCP servers and extension
 *   tool runs to a browser. Running processes / connected MCP servers are never migrated.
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
  });
}

export async function PUT(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const agentDir = getAgentDir();
  try {
    const body = (await req.json().catch(() => ({}))) as { browser?: unknown };
    const resolved = resolveSessionBrowserSelection(body?.browser, agentDir);
    if (!resolved.ok) return NextResponse.json(resolved.body, { status: resolved.status });
    const saved = await setSessionBrowserValue(agentDir, id, resolved.selection.browser);
    return NextResponse.json({ ok: true, sessionId: id, browser: saved });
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
