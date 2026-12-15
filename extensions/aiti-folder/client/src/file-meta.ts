/**
 * Pure formatting helpers for the directory tree's row metadata (size / modified).
 * Kept separate from the React components so they can be unit-tested directly.
 */

export interface RowMeta {
  /** Formatted size; empty for directories (their size is not measured). */
  size: string;
  /** Compact local date: HH:mm today, MM-DD this year, YYYY-MM-DD older. */
  date: string;
  /** Full tooltip text: YYYY-MM-DD HH:mm:ss and exact bytes. */
  tip: string;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === "string" && value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

/** Human-readable size in 1024-based units, consistent with the file info dialog. */
export function formatFileSize(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return Math.round(bytes) + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return value.toFixed(value >= 100 ? 0 : 1) + " " + units[index];
}

/** Smart short modification date in the viewer's local timezone. */
export function formatShortModified(value: unknown, now: Date = new Date()): string {
  const date = toDate(value);
  if (!date) return "";
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (sameYear) return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Full local modification timestamp for the row's title tooltip. */
export function formatFullModified(value: unknown): string {
  const date = toDate(value);
  if (!date) return "";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/**
 * Build the compact metadata for one row, or null when the entry has no usable
 * modified time (old host that ignored `meta=1`, or a failed stat).
 */
export function buildRowMeta(
  entry: { isDir?: boolean; size?: unknown; modified?: unknown },
  now: Date = new Date(),
): RowMeta | null {
  const modified = entry.modified;
  const date = formatShortModified(modified, now);
  if (!date) return null;
  const isDir = entry.isDir === true;
  const hasSize = !isDir && typeof entry.size === "number" && Number.isFinite(entry.size) && entry.size >= 0;
  const size = hasSize ? formatFileSize(entry.size as number) : "";
  const tipParts = [formatFullModified(modified)];
  if (hasSize) tipParts.push(`${Math.round(entry.size as number)} bytes`);
  return { size, date, tip: tipParts.filter(Boolean).join(" · ") };
}
