import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { BrowserSettingsError, addCustomBrowserValue, browserSettings, removeCustomBrowserValue, updateCustomBrowserValue } from "@/lib/session-browser";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST   /api/browser-settings/custom { label?, path, family?, version? }
 *   Validate an executable path and add a custom browser entry.
 *
 * PUT    /api/browser-settings/custom { id, label?, path?, family?, version? }
 *   Update an existing custom browser entry.
 *
 * DELETE /api/browser-settings/custom?id=<id>
 *   Remove a custom browser entry and clear references to it (global -> auto,
 *   sessions referencing it fall back to the global default).
 */

function payload(agentDir: string) {
  const settings = browserSettings(agentDir);
  return { ok: true, default: settings.default, custom: settings.custom };
}

export async function POST(req: Request) {
  const agentDir = getAgentDir();
  try {
    const body = (await req.json().catch(() => ({}))) as { label?: unknown; path?: unknown; family?: unknown };
    const { settings, entry } = await addCustomBrowserValue(agentDir, body);
    return NextResponse.json({ ok: true, entry, default: settings.default, custom: settings.custom });
  } catch (error) {
    if (error instanceof BrowserSettingsError) {
      return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  const agentDir = getAgentDir();
  try {
    const body = (await req.json().catch(() => ({}))) as { id?: unknown; label?: unknown; path?: unknown; family?: unknown; version?: unknown };
    const { settings, entry } = await updateCustomBrowserValue(agentDir, body.id, body);
    return NextResponse.json({ ok: true, entry, default: settings.default, custom: settings.custom });
  } catch (error) {
    if (error instanceof BrowserSettingsError) {
      return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const agentDir = getAgentDir();
  try {
    const id = new URL(req.url).searchParams.get("id");
    await removeCustomBrowserValue(agentDir, id);
    return NextResponse.json(payload(agentDir));
  } catch (error) {
    if (error instanceof BrowserSettingsError) {
      return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}
