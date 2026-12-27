/**
 * Desktop privacy covers for system recordings.
 *
 * `scene.system.redact` declares screen regions that must never be recorded; each one opens
 * an aiti-desktop-widget cover window (click-through, always-on-top) inside the capture rect
 * *before* the first frame. Being captured is the point: the pixels are replaced.
 *
 * The dependency on `@aiti-ai/widget-interaction` is dynamic and optional — a missing package
 * or missing widget binary only logs a warning and records without covers.
 */

/** Resolve scene regions to absolute screen rects inside the capture area (pure). */
export function desktopCoverRects(scene, capture) {
  const rules = Array.isArray(scene?.system?.redact) ? scene.system.redact : [];
  const originX = Math.max(0, Number(capture?.x) || 0);
  const originY = Math.max(0, Number(capture?.y) || 0);
  const maxWidth = Math.max(1, Number(capture?.width) || 0);
  const maxHeight = Math.max(1, Number(capture?.height) || 0);
  const out = [];
  for (const rule of rules) {
    if (rule?.mode === "mosaic") continue; // handled by the post-record mosaic pass
    const region = rule?.region;
    if (!region) continue;
    const x = Math.max(0, Math.round(Number(region.x) || 0));
    const y = Math.max(0, Math.round(Number(region.y) || 0));
    const width = Math.round(Number(region.width) || 0);
    const height = Math.round(Number(region.height) || 0);
    if (width < 8 || height < 8) continue;
    out.push({
      rect: {
        x: originX + x,
        y: originY + y,
        width: Math.max(8, Math.min(width, maxWidth - x)),
        height: Math.max(8, Math.min(height, maxHeight - y)),
      },
      color: rule.color ? String(rule.color).slice(0, 64) : undefined,
      opacity: rule.opacity === undefined ? undefined : Math.min(1, Math.max(0, Number(rule.opacity))),
      pattern: ["solid", "grid", "stripes"].includes(String(rule.pattern)) ? rule.pattern : undefined,
    });
  }
  return out;
}

let active = [];

/**
 * Open every configured cover. Returns how many are up; failures are warnings, never fatal.
 *
 * A WebView window maps quickly but takes ~0.5-1 s to paint its first frame, so we settle
 * before returning: the caller starts recording only after the covers really cover. Tune
 * with `AITI_COVER_SETTLE_MS` (0 disables).
 *
 * @param {{ scene: any, capture: { x: number, y: number, width: number, height: number },
 *           emit?: (event: Record<string, unknown>) => void,
 *           loadModule?: () => Promise<any>, settleMs?: number }} options
 */
export async function startDesktopCovers({ scene, capture, emit, loadModule, settleMs }) {
  const rects = desktopCoverRects(scene, capture);
  if (!rects.length) return 0;
  const load = loadModule || (() => import("@aiti-ai/widget-interaction"));
  let module;
  try {
    module = await load();
  } catch (error) {
    emit?.({ t: "warn", msg: `desktop covers skipped: @aiti-ai/widget-interaction unavailable (${String(error?.message || error)})` });
    return 0;
  }
  for (const entry of rects) {
    try {
      const cover = new module.DesktopCover({
        rect: entry.rect,
        color: entry.color,
        opacity: entry.opacity,
        pattern: entry.pattern,
      });
      const opened = await cover.open();
      if (!opened) {
        emit?.({ t: "warn", msg: "desktop cover skipped: aiti-desktop-widget binary not found" });
        continue;
      }
      active.push(cover);
    } catch (error) {
      emit?.({ t: "warn", msg: `desktop cover failed: ${String(error?.message || error)}` });
    }
  }
  if (active.length) {
    const configured = settleMs ?? Number(process.env.AITI_COVER_SETTLE_MS ?? 1200);
    const wait = Number.isFinite(configured) ? Math.max(0, configured) : 1200;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    emit?.({ t: "warn", msg: `desktop covers active: ${active.length} region(s)` });
  }
  return active.length;
}

/** Close every cover (safe to call twice; the recorder should stop first). */
export async function stopDesktopCovers() {
  const covers = active;
  active = [];
  await Promise.allSettled(covers.map((cover) => cover.close()));
}
