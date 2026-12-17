/**
 * Pure helpers for the new-session delayed-send control: local time formatting,
 * countdown math, repeat schedules, and the aiti-ai-schedule plan payload.
 */

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Format an epoch timestamp as local `YYYY-MM-DD HH:mm:ss`. */
export function formatLocalDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Format an epoch timestamp as local `HH:mm:ss`. */
export function formatLocalClock(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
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

/** First local weekday (Mon-Fri) at or after `ms`, keeping the same clock time. */
export function nextWeekdayTime(ms: number): number {
  const d = new Date(ms);
  const day = d.getDay();
  if (day >= 1 && day <= 5) return ms;
  d.setDate(d.getDate() + (day === 6 ? 2 : 1));
  return d.getTime();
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

export type DelayedSendRepeatUnit = "minute" | "hour" | "day" | "week";

export type DelayedSendRepeat =
  | { type: "once" }
  | { type: "interval"; every: number; unit: DelayedSendRepeatUnit }
  | { type: "daily" }
  | { type: "weekdays" }
  | { type: "weekly" }
  | { type: "cron"; expr: string };

/** Value staged by the alarm control: first send time (epoch ms) + repeat rule. */
export interface DelayedSendValue {
  at: number;
  repeat: DelayedSendRepeat;
}

export const DELAYED_SEND_REPEAT_ONCE: DelayedSendRepeat = { type: "once" };

function repeatCronExpr(at: number, repeat: Exclude<DelayedSendRepeat, { type: "once" | "interval" | "cron" }>): string {
  const d = new Date(at);
  const sec = d.getSeconds();
  const min = d.getMinutes();
  const hour = d.getHours();
  if (repeat.type === "daily") return `${sec} ${min} ${hour} * * *`;
  if (repeat.type === "weekdays") return `${sec} ${min} ${hour} * * 1-5`;
  return `${sec} ${min} ${hour} * * ${d.getDay()}`;
}

/** Build the aiti-ai-schedule schedule value for the selected first send time + repeat rule. */
export function buildDelayedSendSchedule(at: number, repeat?: DelayedSendRepeat | null): unknown {
  const r = repeat ?? DELAYED_SEND_REPEAT_ONCE;
  if (r.type === "once") return { type: "once", at: new Date(at).toISOString() };
  if (r.type === "interval") {
    const mult: Record<DelayedSendRepeatUnit, number> = { minute: 60, hour: 3600, day: 86400, week: 604800 };
    const every = Math.max(1, clampCountdownPart(r.every, 9999));
    return { type: "interval", everySec: every * mult[r.unit], startAt: at };
  }
  if (r.type === "cron") {
    return { type: "cron", expr: r.expr.trim().replace(/\s+/g, " "), startAt: at };
  }
  return { type: "cron", expr: repeatCronExpr(at, r), startAt: at };
}

export interface DelayedSendPlanOptions {
  name: string;
  message: string;
  at: number;
  repeat?: DelayedSendRepeat | null;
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

/** Build the POST /plans body for a delayed-send schedule task (single or recurring). */
export function buildDelayedSendPlanPayload(opts: DelayedSendPlanOptions): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    name: opts.name,
    schedule: buildDelayedSendSchedule(opts.at, opts.repeat),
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

// ---------------------------------------------------------------------------
// Calendar helpers for the exact-time picker (all local time, month 1-based)
// ---------------------------------------------------------------------------

/** A local calendar date. `month` is 1-based (January = 1), unlike `Date`. */
export interface YMD {
  year: number;
  month: number;
  day: number;
}

/** Proleptic Gregorian leap rule (4 / 100 / 400). */
export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Fold an arbitrary month number into a real year/month pair (month 0 = previous December). */
export function normalizeYearMonth(year: number, month: number): { year: number; month: number } {
  const zero = year * 12 + (month - 1);
  const y = Math.floor(zero / 12);
  const m = ((zero % 12) + 12) % 12;
  return { year: y, month: m + 1 };
}

/** Days in a month; out-of-range months are normalized first. */
export function daysInMonth(year: number, month: number): number {
  const { year: y, month: m } = normalizeYearMonth(year, month);
  if (m === 2) return isLeapYear(y) ? 29 : 28;
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

/** Clamp a day into the month it belongs to (Jan 31 -> Feb 28/29); invalid input = 1. */
export function clampDay(year: number, month: number, day: number): number {
  const n = Math.trunc(day);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, daysInMonth(year, month));
}

/** One cell of the month matrix; padding days from adjacent months have `inMonth: false`. */
export interface CalendarCell extends YMD {
  inMonth: boolean;
}

/**
 * Monday-first weeks covering the month, padded with adjacent-month days.
 * Always whole weeks (4-6 rows), so the caller can render a plain grid.
 */
export function buildMonthMatrix(year: number, month: number): CalendarCell[][] {
  const { year: y, month: m } = normalizeYearMonth(year, month);
  // Years 0-99 are remapped to 1900+ by the Date constructor, so anchor in 2000 and
  // set the real date with setFullYear.
  const anchor = new Date(2000, 0, 1);
  anchor.setFullYear(y, m - 1, 1);
  const offset = (anchor.getDay() + 6) % 7; // Monday-first leading cells
  const total = offset + daysInMonth(y, m);
  const rows = Math.ceil(total / 7);
  const cells: CalendarCell[] = [];
  for (let i = 0; i < rows * 7; i++) {
    const d = new Date(2000, 0, 1);
    d.setFullYear(y, m - 1, 1 - offset + i);
    const cy = d.getFullYear();
    const cm = d.getMonth() + 1;
    cells.push({ year: cy, month: cm, day: d.getDate(), inMonth: cy === y && cm === m });
  }
  const weeks: CalendarCell[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/** Parsed parts of a datetime-local string. */
export interface LocalDateTimeParts {
  ymd: YMD;
  hour: number;
  minute: number;
  second: number;
}

const LOCAL_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** Strictly parse `YYYY-MM-DDTHH:mm[:ss]`; null when malformed or out of range (no Date rollover). */
export function parseLocalInputParts(value: string): LocalDateTimeParts | null {
  const m = LOCAL_INPUT_RE.exec(value ?? "");
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { ymd: { year, month, day }, hour, minute, second };
}

/** Compose parts back into the datetime-local string form (seconds always included). */
export function formatLocalInputParts(parts: LocalDateTimeParts): string {
  const { ymd, hour, minute, second } = parts;
  return `${String(ymd.year).padStart(4, "0")}-${pad2(ymd.month)}-${pad2(ymd.day)}`
    + `T${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
}

/** Local Date for a YMD, safe for years 0-99 (the Date constructor remaps those to 1900+). */
export function localDate(ymd: YMD): Date {
  const d = new Date(2000, ymd.month - 1, ymd.day);
  d.setFullYear(ymd.year);
  return d;
}
