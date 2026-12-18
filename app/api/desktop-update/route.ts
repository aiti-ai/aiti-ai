import { NextResponse } from "next/server";
import type { DesktopUpdateResponse } from "@/lib/api-types";
import { DESKTOP_NOT_STARTED_REASON, evaluateDesktopUpdate, parseDesktopManifest, readDesktopIdentity, readPiWebMinDesktop } from "@/lib/desktop-update";
import { createRefreshingCache } from "@/lib/refreshing-cache";
import { isPiOffline } from "@/lib/pi-offline";

export const dynamic = "force-dynamic";

// Same discipline as /api/app-update: a 12 h refreshing cache behind a
// single-flight loader, a short fetch timeout, and no network at all while
// offline or when version checks are skipped. The desktop manifest does not
// exist yet for every channel; an unreachable source is reported as such
// rather than as "up to date".
const MANIFEST_URL = (process.env.AITI_DESKTOP_MANIFEST_URL || "https://aiti.pw/desktop.json").trim();
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const SKIP_VERSION_CHECK = process.env.PI_WEB_SKIP_VERSION_CHECK === "1" || isPiOffline();

function installedVersion(): string {
  try {
    const raw = require("node:fs").readFileSync(require("node:path").join(process.env.PI_WEB_PKG_DIR || process.cwd(), "package.json"), "utf8");
    return String((JSON.parse(raw) as { version?: string }).version ?? "");
  } catch {
    return "";
  }
}

async function fetchManifest(): Promise<{ manifest: ReturnType<typeof parseDesktopManifest>; source: "manifest" | "unavailable" }> {
  try {
    const response = await fetch(MANIFEST_URL, { cache: "no-store", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) return { manifest: null, source: "unavailable" };
    const manifest = parseDesktopManifest(await response.json());
    return { manifest, source: manifest ? "manifest" : "unavailable" };
  } catch {
    return { manifest: null, source: "unavailable" };
  }
}

let loadDesktopUpdate: (() => Promise<DesktopUpdateResponse>) | null = null;

export async function GET() {
  const identity = readDesktopIdentity();
  if (!identity.present) return NextResponse.json(evaluateDesktopUpdate({ identity, manifest: null, currentPiWeb: "", piWebMinDesktop: null, source: "skipped" }));
  if (SKIP_VERSION_CHECK) {
    return NextResponse.json(evaluateDesktopUpdate({ identity, manifest: null, currentPiWeb: installedVersion(), piWebMinDesktop: readPiWebMinDesktop(), source: "skipped" }));
  }
  loadDesktopUpdate ??= createRefreshingCache("pi-web:desktop-update", CACHE_TTL_MS, async () => {
    const { manifest, source } = await fetchManifest();
    return evaluateDesktopUpdate({ identity, manifest, currentPiWeb: installedVersion(), piWebMinDesktop: readPiWebMinDesktop(), source });
  });
  try {
    return NextResponse.json(await loadDesktopUpdate());
  } catch (error) {
    // The identity is still worth reporting: the UI can say the check failed.
    return NextResponse.json({
      ...evaluateDesktopUpdate({ identity, manifest: null, currentPiWeb: installedVersion(), piWebMinDesktop: readPiWebMinDesktop(), source: "unavailable" }),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export { DESKTOP_NOT_STARTED_REASON };
