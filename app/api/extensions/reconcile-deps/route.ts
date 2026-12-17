import { existsSync, rmSync } from "fs";
import { join } from "path";
import { NextRequest, NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { bundledReconcileMarkerPath, readBundledReconcileStatus } from "@/lib/ext/bundled-reconcile";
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
 */

/** A directory qualifies when it is this package's install root. */
function looksLikePkgDir(dir: string): boolean {
  try {
    return existsSync(join(dir, "extensions")) && existsSync(join(dir, "bin", "bundled-extensions-reconcile.js"));
  } catch {
    return false;
  }
}

/**
 * Locate the pi-web package root. bin/pi-web.js exports PI_WEB_PKG_DIR to the next
 * child process and starts next with cwd = the package root; a source checkout runs
 * next with cwd = the repo root (same shape). Resolving our own package.json here
 * would make the bundler try to resolve the package at build time, so those two
 * runtime signals are the whole search.
 */
function resolvePkgDir(): string | null {
  const fromEnv = process.env.PI_WEB_PKG_DIR?.trim();
  if (fromEnv && looksLikePkgDir(fromEnv)) return fromEnv;
  const cwd = process.cwd();
  if (looksLikePkgDir(cwd)) return cwd;
  return null;
}

export async function GET(req: NextRequest): Promise<Response> {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  return NextResponse.json({ ok: true, status: readBundledReconcileStatus(), pkgDir: resolvePkgDir() });
}

export async function POST(req: NextRequest): Promise<Response> {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const pkgDir = resolvePkgDir();
  if (!pkgDir) {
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
  const mod = loadCjs(getRuntimeRequire(), join(pkgDir, "bin", "bundled-extensions-reconcile.js")) as {
    reconcileBundledExtensions: (dir: string) => Promise<unknown>;
  };
  const finished = mod.reconcileBundledExtensions(pkgDir);
  void finished.catch(() => { /* failure is recorded in the marker by the reconcile itself */ });
  // Reload extensions once the install settles: the bundled tier skipped the affected
  // extensions at boot, and a reload is what makes them appear without a server restart.
  void finished
    .then(() => getRegistry().reload())
    .catch(() => {});
  return NextResponse.json({ ok: true, started: true, pkgDir }, { status: 202 });
}
