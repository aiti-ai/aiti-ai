import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  displayRunning,
  multiDisplaySupported,
  sessionDisplay,
  setSessionDisplay,
  validSessionDisplay,
} from "@/lib/session-display";
import { errorMessage } from "@/lib/errors";
import { desktopHost } from "@/lib/desktop-session";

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
  const supported = multiDisplaySupported();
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
    const display = body?.display;
    if (!validSessionDisplay(display)) {
      return NextResponse.json(
        { ok: false, error: "display must be \"default\", \"sys\" or an integer 1..65535", code: "invalid_display" },
        { status: 400 },
      );
    }
    if (display === "sys") {
      if (!multiDisplaySupported()) {
        return NextResponse.json(
          { ok: false, error: "the system desktop option is Linux-only", code: "multi_display_unsupported", reason: unsupportedReason() },
          { status: 400 },
        );
      }
      // Force the Linux probe: pi-web's own DISPLAY points at the UI virtual
      // screen, so the cheap "already here" shortcut would return no env.
      const host = await desktopHost(process.platform, {} as NodeJS.ProcessEnv, { refresh: true });
      if (host.kind === "none") {
        return NextResponse.json(
          { ok: false, error: "no interactive system desktop found", code: "system_desktop_unavailable", reason: host.reason },
          { status: 409 },
        );
      }
      if (!("env" in host)) {
        return NextResponse.json(
          { ok: false, error: "system desktop is not an X11/Wayland session", code: "system_desktop_unavailable" },
          { status: 409 },
        );
      }
      const env = { ...(host.env || {}) };
      if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
        return NextResponse.json(
          { ok: false, error: "system desktop has no DISPLAY/WAYLAND_DISPLAY", code: "system_desktop_unavailable" },
          { status: 409 },
        );
      }
      const saved = await setSessionDisplay(getAgentDir(), id, "sys", env);
      return NextResponse.json({ ok: true, sessionId: id, display: saved });
    }
    if (display !== "default") {
      if (!multiDisplaySupported()) {
        return NextResponse.json(
          { ok: false, error: "multi-display is only supported on Linux", code: "multi_display_unsupported", reason: unsupportedReason() },
          { status: 400 },
        );
      }
      if (!displayRunning(display)) {
        return NextResponse.json(
          { ok: false, error: `display :${display} is not running`, code: "display_not_running" },
          { status: 409 },
        );
      }
    }
    const saved = await setSessionDisplay(getAgentDir(), id, display);
    return NextResponse.json({ ok: true, sessionId: id, display: saved });
  } catch (error) {
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  return PUT(req, context);
}