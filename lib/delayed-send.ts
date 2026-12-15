/**
 * Pure helpers for the new-session delayed-send control: local time formatting,
 * countdown math, and the one-shot aiti-ai-schedule plan payload.
 */

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Format an epoch timestamp as local `YYYY-MM-DD HH:mm:ss`. */
export function formatLocalDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Format an epoch timestamp for a datetime-local input (seconds precision). */
export function formatLocalInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    + `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Parse a datetime-local value as local time; null when empty or invalid. */
export function parseLocalInput(value: string): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Compact target label for the alarm button: same day = `HH:mm:ss`, else `MM-DD HH:mm`. */
export function formatCompactTarget(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const n = new Date(now);
  const sameDay = d.getFullYear() === n.getFullYear()
    && d.getMonth() === n.getMonth()
    && d.getDate() === n.getDate();
  if (sameDay) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Clamp one countdown field to a non-negative integer (empty / invalid = 0). */
export function clampCountdownPart(value: string | number, max: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), max);
}

/** Total countdown milliseconds from hour / minute / second fields. */
export function countdownToMs(hours: string | number, minutes: string | number, seconds: string | number): number {
  const h = clampCountdownPart(hours, 9999);
  const m = clampCountdownPart(minutes, 59);
  const s = clampCountdownPart(seconds, 59);
  return (h * 3600 + m * 60 + s) * 1000;
}

export interface DelayedSendPlanOptions {
  name: string;
  message: string;
  at: number;
  cwd: string | null;
  /** "provider/modelId" (optional). */
  model?: string | null;
  /** Session backend providerType; null/undefined/local = built-in pi. */
  backend?: string | null;
  /** Detach preference for a non-local backend. */
  detach?: boolean;
  /** Base64 image attachments (preview URLs are stripped). */
  images?: Array<{ data: string; mimeType: string }>;
  /** Non-image file attachments for backends with fileAttachments capability. */
  files?: Array<{ data: string; mimeType: string; filename: string }>;
}

/** Build the POST /plans body for a one-shot delayed-send schedule task. */
export function buildDelayedSendPlanPayload(opts: DelayedSendPlanOptions): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    name: opts.name,
    schedule: { type: "once", at: new Date(opts.at).toISOString() },
    prompt: opts.message,
    mode: "session",
    enabled: true,
    autoApprove: true,
    fireAndForget: true,
    createdBy: "user",
  };
  if (opts.cwd) payload.cwd = opts.cwd;
  if (opts.model) payload.model = opts.model;
  if (opts.backend && opts.backend !== "local") {
    payload.backend = opts.backend;
    if (typeof opts.detach === "boolean") payload.detach = opts.detach;
  }
  if (opts.images?.length) {
    payload.images = opts.images.map(({ data, mimeType }) => ({ type: "image", data, mimeType }));
  }
  if (opts.files?.length) {
    payload.files = opts.files.map(({ data, mimeType, filename }) => ({ data, mimeType, filename }));
  }
  return payload;
}
