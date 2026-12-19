/**
 * Boot-time reconcile bookkeeping shared by the client gate.
 *
 * The bundled-dependency install runs fire-and-forget while the server boots, so a
 * first page can finish its manifest fetch while the install is still running and
 * render a half-empty UI (no session manager, no extension manager). The gate covers
 * the common case by showing the install progress and reloading when it ends.
 *
 * It misses one window: when the page's own hydration is slower than the install,
 * the gate's first `boot-status` read already reports `idle` — it never sees
 * `running`, never reloads, and the manifest it fetched a moment earlier can predate
 * the finish. Nothing else recovers that page: the completion notice the server
 * publishes (`boot:reconcile-done`) has no client listener, and the client does not
 * refetch the manifest on its own.
 *
 * This predicate is that missing check: a page that started BEFORE the last install
 * finished should reload once, because its manifest may belong to the pre-install
 * registry state. A page that started after the finish is already consistent.
 */

export interface BootReconcileSnapshot {
  state: "running" | "failed" | "idle";
  /** ISO timestamp of the terminal install state (absent while running / never ran). */
  at?: string;
}

/**
 * True when the page should reload once because the install finished after it started.
 *
 * @param reconcile last `boot-status` snapshot read by the page
 * @param pageStartedAtMs `performance.timeOrigin` of the page being rendered
 */
export function needsReloadAfterReconcile(
  reconcile: BootReconcileSnapshot | null | undefined,
  pageStartedAtMs: number,
): boolean {
  if (!reconcile || reconcile.state !== "idle" || !reconcile.at) return false;
  const finishedAtMs = Date.parse(reconcile.at);
  if (!Number.isFinite(finishedAtMs) || !Number.isFinite(pageStartedAtMs)) return false;
  return finishedAtMs > pageStartedAtMs;
}