/**
 * aiti-editor · line reveal channel.
 *
 * A search hit or a chat line link opens a file at its line. Host tabs remount the
 * viewer per target (viewerRevision), so they get the range as props; a file dock face
 * (right-panel dock tab / left-panel block / float) is not remounted, so the request
 * travels as a window event plus a pending entry that a face mounting right after the
 * request consumes. Entries expire so a face closed without ever mounting cannot make
 * a much later open jump to a stale line.
 */
export interface EditorLineRange {
  start: number;
  end: number;
}

const EVENT = "aiti-editor:reveal-line";
const PENDING_TTL_MS = 15_000;

function norm(path: string): string {
  return (path || "").trim().replace(/[\\/]+$/, "");
}

const pending = new Map<string, { lines: EditorLineRange; at: number }>();

/** Ask an open face of `path` to reveal `lines` (no-op without a window: SSR/tests). */
export function requestLineReveal(path: string, lines: EditorLineRange): void {
  const key = norm(path);
  if (!key || !lines || !(lines.start >= 1)) return;
  pending.set(key, { lines: { start: Math.floor(lines.start), end: Math.max(Math.floor(lines.start), Math.floor(lines.end || lines.start)) }, at: Date.now() });
  try {
    window.dispatchEvent(new CustomEvent(EVENT, { detail: { path: key, lines } }));
  } catch { /* no window */ }
}

/** Consume the pending request for `path` (a face mounting after the request reads it). */
export function takePendingLineReveal(path: string): EditorLineRange | undefined {
  const key = norm(path);
  const entry = pending.get(key);
  if (!entry) return undefined;
  pending.delete(key);
  return Date.now() - entry.at <= PENDING_TTL_MS ? entry.lines : undefined;
}

/** Subscribe to reveal requests; returns the unsubscribe. */
export function onLineReveal(handler: (path: string, lines: EditorLineRange) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ path?: string; lines?: EditorLineRange }>).detail;
    if (!detail || typeof detail.path !== "string" || !detail.lines) return;
    if (!(detail.lines.start >= 1)) return;
    handler(detail.path, detail.lines);
  };
  window.addEventListener(EVENT, listener as EventListener);
  return () => window.removeEventListener(EVENT, listener as EventListener);
}