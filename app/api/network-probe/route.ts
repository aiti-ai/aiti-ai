import { existsSync } from "node:fs";
import { NextResponse } from "next/server";
import type { NetworkProbeSettingsResponse } from "@/lib/api-types";
import { getGlobalSettingsPath, readGlobalSettings, updateGlobalSettings } from "@/lib/global-settings-file";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { DEFAULT_PROBE_URLS, parseProbeUrl, probeServerInternetNow } from "@/lib/server-internet";

export const dynamic = "force-dynamic";

// Settings › General's optional override for the server-internet probe
// (lib/server-internet.ts). Empty means "probe the built-in 204 endpoints";
// the value is a full http(s) URL for locked-down / corporate networks.
function probeResponse(url: string | undefined) {
  return NextResponse.json({
    url: url ?? null,
    defaultUrls: [...DEFAULT_PROBE_URLS],
  } satisfies NetworkProbeSettingsResponse, { headers: { "Cache-Control": "no-store" } });
}

function errorResponse(error: unknown) {
  const message = error instanceof SyntaxError ? "Invalid JSON in global settings.json"
    : error instanceof Error ? error.message : String(error);
  return NextResponse.json({ error: message }, { status: 500 });
}

export async function GET() {
  try {
    const url = await readGlobalSettings(getGlobalSettingsPath(), (settings) => parseProbeUrl(settings.networkProbeUrl));
    return probeResponse(url);
  } catch (error) {
    return errorResponse(error);
  }
}

/** Run a probe round now, for the banner's refresh icon (the heartbeat otherwise decides). */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const state = await probeServerInternetNow();
    return NextResponse.json({ state }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: { url?: unknown } | null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const raw = typeof body?.url === "string" ? body.url.trim() : body?.url;
  if (raw != null && typeof raw !== "string") {
    return NextResponse.json({ error: "url must be a string or null" }, { status: 400 });
  }
  const url = raw ? parseProbeUrl(raw) : undefined;
  if (raw && !url) {
    return NextResponse.json({ reason: "invalid-url", error: "Enter a valid http(s) URL" }, { status: 400 });
  }
  try {
    const settingsPath = getGlobalSettingsPath();
    if (url || existsSync(settingsPath)) {
      await updateGlobalSettings(settingsPath, (settings) => {
        if (url) settings.networkProbeUrl = url;
        else delete settings.networkProbeUrl;
      });
    }
    // Saving a different target re-runs detection now, so the banner reflects
    // the new endpoint within seconds instead of waiting for the next round.
    void probeServerInternetNow();
    return probeResponse(url);
  } catch (error) {
    return errorResponse(error);
  }
}
