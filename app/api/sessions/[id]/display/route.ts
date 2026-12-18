import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  monitorBindingSupported,
  multiDisplaySupported,
  sessionDisplay,
  setSessionDisplay,
} from "@/lib/session-display";
import { resolveSessionDisplaySelection } from "@/lib/session-display-request";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET  /api/sessions/[id]/display
 *   Current per-session virtual-display binding (Linux only; elsewhere `default`).
 *
 * PUT  /api/sessions/[id]/display { display: "default" | number }
 *   Bind this session's future bash commands and stdio MCP servers to one Xvfb
 *   display. Numeric bindings are rejected on Windows/macOS and when the display
 *   is not running. Running processes are never migrated.
 */

function unsupportedReason(): string {
  if (process.platform === "win32") return "windows-single-desktop";
  if (process.platform === "darwin") return "macos-single-aqua";
  return "unsupported-platform";
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const agentDir = getAgentDir();
  const supported = monitorBindingSupported();
  return NextResponse.json({
    ok: true,
    sessionId: id,
    display: sessionDisplay(agentDir, id),
    supported,
    ...(supported ? {} : { reason: unsupportedReason() }),
  });
}

export async function PUT(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const body = (await req.json().catch(() => ({}))) as { display?: unknown };
    const resolved = await resolveSessionDisplaySelection(body?.display);
    if (!resolved.ok) return NextResponse.json(resolved.body, { status: resolved.status });
    const saved = await setSessionDisplay(getAgentDir(), id, resolved.selection.display, resolved.selection.env);
    return NextResponse.json({ ok: true, sessionId: id, display: saved });
  } catch (error) {
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  return PUT(req, context);
}