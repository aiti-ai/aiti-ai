import { rmSync } from "fs";
import { join } from "path";
import { NextRequest, NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { bundledReconcileMarkerPath, readBundledReconcileStatus, resolveBundledReconcileTarget } from "@/lib/ext/bundled-reconcile";
import { getRegistry } from "@/lib/ext/registry";
import { getRuntimeRequire, type RuntimeRequire } from "@/lib/runtime-require";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Bundled-extension dependency reconcile: status + on-demand retry.
 *
 * The reconcile itself runs fire-and-forget at boot (bin/pi-web.js / the docker
 * entrypoint). When it fails (missing build tools for a native module, offline
 * registry, ...) the marker keeps the npm tail and the failure entry points users
 * here: "fix the environment, then retry". Retrying clears the fingerprint marker
 * (bypassing the 30-minute failure cool-down) and reruns the same script.
 *
 * GET  /api/extensions/reconcile-deps  → { status, pkgDir }
 * POST /api/extensions/reconcile-deps  → 202 { started: true } (install runs in
 *        the background; poll GET /api/extensions/status.bundledReconcile)
 *
 * Layouts: the script lives in <appDir>/bin, the bundled extensions in
 * <pkgDir>/extensions. They are the same directory in source checkouts and npm
 * installs; the Docker images keep the compiled app in /opt/aiti/app and the
 * deployed extensions (with node_modules and package.json) in /opt/aiti.
 */

export async function GET(req: NextRequest): Promise<Response> {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const target = resolveBundledReconcileTarget();
  return NextResponse.json({ ok: true, status: readBundledReconcileStatus(), pkgDir: target?.pkgDir ?? null });
}

export async function POST(req: NextRequest): Promise<Response> {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const target = resolveBundledReconcileTarget();
  if (!target) {
    return NextResponse.json(
      { ok: false, error: "cannot locate the pi-web package root — set PI_WEB_PKG_DIR and restart" },
      { status: 500 },
    );
  }
  // Clear the marker so the documented cool-down does not swallow this run, then
  // start the same reconcile the boot path uses (background, never blocking the request).
  try {
    rmSync(bundledReconcileMarkerPath(), { force: true });
  } catch { /* marker may not exist */ }
  // Runtime path expression: keep the bundler from trying to resolve it statically
  // (the file lives outside the bundler's module graph by design). The require
  // itself has to come from getRuntimeRequire — a bundled createRequire() is a stub.
  const loadCjs = new Function("r", "p", "return r(p)") as (r: RuntimeRequire, p: string) => unknown;
  const mod = loadCjs(getRuntimeRequire(), join(target.appDir, "bin", "bundled-extensions-reconcile.js")) as {
    reconcileBundledExtensions: (dir: string) => Promise<unknown>;
  };
  const finished = mod.reconcileBundledExtensions(target.pkgDir);
  void finished.catch(() => { /* failure is recorded in the marker by the reconcile itself */ });
  // Reload extensions once the install settles: the bundled tier skipped the affected
  // extensions at boot, and a reload is what makes them appear without a server restart.
  void finished
    .then(() => getRegistry().reload())
    .catch(() => {});
  return NextResponse.json({ ok: true, started: true, pkgDir: target.pkgDir }, { status: 202 });
}
