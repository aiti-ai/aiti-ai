import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { BrowserSettingsError, browserSettings, globalHeadedInfo, setGlobalBrowserValue, setGlobalHeadedValue } from "@/lib/session-browser";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/browser-settings
 *   Global default browser choice + headed-window toggle + custom browser entries.
 *
 * PUT /api/browser-settings { default?: token, headed?: boolean }
 *   Set the global default browser and/or the global headed-window (debug) toggle
 *   (applies to subsequent spawns / runs).
 */

function payload(agentDir: string) {
  const settings = browserSettings(agentDir);
  const headed = globalHeadedInfo(agentDir);
  return { ok: true, default: settings.default, custom: settings.custom, headed: headed.headed, headedSource: headed.source };
}

export async function GET() {
  try {
    return NextResponse.json(payload(getAgentDir()));
  } catch (error) {
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  const agentDir = getAgentDir();
  try {
    const body = (await req.json().catch(() => ({}))) as { default?: unknown; headed?: unknown };
    if (body?.default !== undefined) await setGlobalBrowserValue(agentDir, body.default);
    if (body?.headed !== undefined) await setGlobalHeadedValue(agentDir, body.headed);
    if (body?.default === undefined && body?.headed === undefined) await setGlobalBrowserValue(agentDir, undefined);
    return NextResponse.json(payload(agentDir));
  } catch (error) {
    if (error instanceof BrowserSettingsError) {
      return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}
