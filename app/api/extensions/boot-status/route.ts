import { watch, type FSWatcher } from "fs";
import { join } from "path";
import { NextRequest, NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { bundledReconcileRoot, readBundledReconcileProgress, readBundledReconcileStatus } from "@/lib/ext/bundled-reconcile";
import { runtimeInfo } from "@/lib/runtime-info";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Longest a `?wait=1` call is held before answering "still running" (the caller asks again). */
const WAIT_CAP_MS = 60_000;

/**
 * GET /api/extensions/boot-status[?wait=1] — what the first page needs to know about
 * the bundled-dependency install that runs in the background at boot.
 *
 * Without `wait` it answers at once. With `wait=1` it holds the reply until the
 * install reaches a terminal state — fs.watch on the shared root, woken the moment
 * the progress file disappears — capped at a minute, after which the caller asks
 * again. That is what makes "the page refreshes itself when it finishes" reliable:
 * one request stays open per wait cycle (no polling), and it does not depend on the
 * extension event bus, which is half-loaded exactly while this install runs.
 */
export async function GET(req: NextRequest): Promise<Response> {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const wait = new URL(req.url).searchParams.get("wait") === "1";
  const first = statusBody();
  if (!wait || first.reconcile.state !== "running") {
    return NextResponse.json(first, { headers: { "cache-control": "no-store" } });
  }
  await waitForInstallEnd();
  return NextResponse.json(statusBody(), { headers: { "cache-control": "no-store" } });
}

function statusBody() {
  const progress = readBundledReconcileProgress();
  const result = readBundledReconcileStatus();
  // `root` is the install prefix the first-run gate shows and puts into the
  // copy-paste npm command. Progress markers carry their own (written by the
  // reconcile); this covers markers from older builds and the non-running states.
  const root = bundledReconcileRoot();
  return {
    runtime: runtimeInfo(),
    reconcile: progress
      ? { root, ...progress, state: "running" as const }
      : result?.failed
        ? { state: "failed" as const, root, at: result.at, error: result.error }
        : { state: "idle" as const, root, at: result?.at, count: result?.count },
  };
}

/** Resolves when the running install's progress file is gone, or at the cap. */
function waitForInstallEnd(): Promise<void> {
  const dir = join(bundledReconcileRoot(), "node_modules");
  return new Promise<void>((resolve) => {
    let watcher: FSWatcher | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { watcher?.close(); } catch { /* already closed */ }
      resolve();
    };
    timer = setTimeout(settle, WAIT_CAP_MS);
    // The install ends by unlinking the progress file (a directory-level change).
    try {
      watcher = watch(dir, { persistent: false }, () => {
        if (readBundledReconcileProgress() === null) settle();
      });
      watcher.on("error", settle);
    } catch { /* an unwatchable root still answers at the cap */ }
    // Raced: the install may have finished between the first read and the watcher.
    if (readBundledReconcileProgress() === null) settle();
  });
}
