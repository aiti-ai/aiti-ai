import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { NextResponse } from "next/server";
import type { DesktopUpdateActionResponse } from "@/lib/api-types";
import { execFileSync } from "node:child_process";
import { DESKTOP_NOT_STARTED_REASON, detectInstalledDesktop, evaluateDesktopUpdate, parseDesktopManifest, readDesktopIdentity, readPiWebMinDesktop, readStagedDesktopUpdate, type DesktopUpdateResponse } from "@/lib/desktop-update";
import { createRefreshingCache } from "@/lib/refreshing-cache";
import { isPiOffline } from "@/lib/pi-offline";

export const dynamic = "force-dynamic";

// Same discipline as /api/app-update: a 12 h refreshing cache behind a
// single-flight loader, a short fetch timeout, and no network at all while
// offline or when version checks are skipped. Only the manifest fetch is
// cached: the staged record lives on disk and must be visible immediately
// after a stage.
const MANIFEST_URL = (process.env.AITI_DESKTOP_MANIFEST_URL || "https://aiti.pw/desktop.json").trim();
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const SKIP_VERSION_CHECK = process.env.PI_WEB_SKIP_VERSION_CHECK === "1" || isPiOffline();

function installedVersion(): string {
  try {
    const raw = readFileSync(join(process.env.PI_WEB_PKG_DIR || process.cwd(), "package.json"), "utf8");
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

const loadManifest = createRefreshingCache("pi-web:desktop-update-manifest", CACHE_TTL_MS, async () => {
  const result = await fetchManifest();
  // A failed fetch is not a value: throw so the cache keeps the last good
  // manifest instead of serving "unavailable" for 12 h.
  if (result.source !== "manifest") throw new Error("desktop manifest unavailable");
  return result;
});

/** The manifest for this request; a force refresh never downgrades a cached one. */
async function readManifest(force: boolean): Promise<{ manifest: ReturnType<typeof parseDesktopManifest>; source: "manifest" | "unavailable" }> {
  try {
    return await loadManifest({ force });
  } catch {
    return { manifest: null, source: "unavailable" };
  }
}

function evaluate(
  manifest: ReturnType<typeof parseDesktopManifest>,
  source: DesktopUpdateResponse["source"],
): DesktopUpdateResponse {
  return evaluateDesktopUpdate({
    identity: readDesktopIdentity(),
    manifest,
    currentPiWeb: installedVersion(),
    piWebMinDesktop: readPiWebMinDesktop(),
    source,
    staged: readStagedDesktopUpdate(),
  });
}

export async function GET(request: Request) {
  // force=1 is the "Check again" button: skip the 12 h manifest cache so a
  // just-fixed desktop.json is visible without restarting the server.
  const force = new URL(request.url).searchParams.get("force") === "1";
  const identity = readDesktopIdentity();
  if (!identity.present) {
    // The server was not started by the desktop launcher — but a desktop app
    // may still be installed on this machine (systemd dev, manual pi-web
    // start). Probe the well-known layouts so the update center can keep
    // showing the desktop row; the run result is cached for a short while.
    const detected = detectInstalledDesktop({ run: runShellVersion });
    if (!detected) {
      return NextResponse.json(evaluateDesktopUpdate({ identity, manifest: null, currentPiWeb: "", piWebMinDesktop: null, source: "skipped" }));
    }
    const { manifest, source } = await readManifest(force);
    return NextResponse.json(evaluateDesktopUpdate({ identity: detected, manifest, currentPiWeb: installedVersion(), piWebMinDesktop: readPiWebMinDesktop(), source, staged: readStagedDesktopUpdate() }));
  }
  if (SKIP_VERSION_CHECK) {
    return NextResponse.json(evaluateDesktopUpdate({ identity, manifest: null, currentPiWeb: installedVersion(), piWebMinDesktop: readPiWebMinDesktop(), source: "skipped", staged: readStagedDesktopUpdate() }));
  }
  try {
    const { manifest, source } = await readManifest(force);
    return NextResponse.json(evaluate(manifest, source));
  } catch (error) {
    // The identity is still worth reporting: the UI can say the check failed.
    return NextResponse.json({
      ...evaluateDesktopUpdate({ identity, manifest: null, currentPiWeb: installedVersion(), piWebMinDesktop: readPiWebMinDesktop(), source: "unavailable", staged: readStagedDesktopUpdate() }),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// Fixed verbs the launcher implements; the request may only pick one of them.
const UPDATE_VERBS: Record<string, string> = { stage: "--update-stage", apply: "--update-apply" };
const execFileAsync = promisify(execFile);

/** The launcher is a Node script; under Bun a real Node is named in PI_WEB_NODE_BIN. */
function nodeCommand(): string {
  if (process.env.PI_WEB_NODE_BIN) return process.env.PI_WEB_NODE_BIN;
  return process.versions.bun ? "node" : process.execPath;
}

/** The shell's --version, cached: the probe runs at most once a minute. */
let shellVersionCache: { at: number; value: string | null } | null = null;
function runShellVersion(shell: string): { stdout?: string } {
  const now = Date.now();
  if (shellVersionCache && now - shellVersionCache.at < 60_000) return { stdout: shellVersionCache.value ? `aiti-desktop-widget ${shellVersionCache.value}` : "" };
  try {
    const out = execFileSync(shell, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true });
    const match = /aiti-desktop-widget\s+(\S+)/.exec(String(out || ""));
    shellVersionCache = { at: now, value: match ? match[1] : null };
    return { stdout: out };
  } catch {
    shellVersionCache = { at: now, value: null };
    return { stdout: "" };
  }
}

/** Stage or apply a desktop update by running the launcher with a fixed verb. */
export async function POST(request: Request) {
  const identity = readDesktopIdentity();
  if (!identity.present && !detectInstalledDesktop()) {
    return NextResponse.json({ ok: false, error: DESKTOP_NOT_STARTED_REASON } satisfies DesktopUpdateActionResponse, { status: 400 });
  }
  let action = "";
  try {
    action = String(((await request.json()) as { action?: unknown })?.action ?? "");
  } catch {
    /* invalid body: handled as an unknown action */
  }
  const verb = UPDATE_VERBS[action];
  if (!verb) {
    return NextResponse.json({ ok: false, action, error: "unknown-action" } satisfies DesktopUpdateActionResponse, { status: 400 });
  }
  let launcher = (process.env.PI_WEB_DESKTOP_LAUNCHER ?? "").trim();
  if (!launcher) {
    // A detected install still knows its launcher script: the verbs work.
    launcher = detectInstalledDesktop()?.launcherPath ?? "";
  }
  if (!launcher) {
    return NextResponse.json({ ok: false, action, error: "launcher-unknown" } satisfies DesktopUpdateActionResponse, { status: 400 });
  }
  try {
    const { stdout, stderr } = await execFileAsync(nodeCommand(), [launcher, verb], {
      timeout: 120_000,
      windowsHide: true,
      env: process.env,
    });
    return NextResponse.json({
      ok: true,
      action,
      output: String(stdout).trim(),
      ...(stderr ? { warn: String(stderr).trim() } : {}),
      ...(action === "stage" ? { staged: readStagedDesktopUpdate() } : {}),
    } satisfies DesktopUpdateActionResponse);
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    return NextResponse.json({
      ok: false,
      action,
      error: failure.stderr?.trim() || failure.message || "update-failed",
      output: failure.stdout?.trim() ?? "",
    } satisfies DesktopUpdateActionResponse, { status: 500 });
  }
}
