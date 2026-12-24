/**
 * aiti-agent-badge · formatting rules shared by the hosting panel and its tests.
 *
 * Why a module: the panel's compact strings (uptime / memory / start clock / directory chip
 * labels) are pure functions with edge cases worth pinning — a Windows path keeps its last
 * segment whatever separator it uses, a trailing separator is not a segment, a start older
 * than a day switches from time-of-day to a date, and a missing i18n key must fall back to
 * the raw kind instead of rendering the key name in the chip.
 */

const DAY_MS = 86_400_000;

/** Compact duration: `3d 4h`, `2h 5m`, `5m`, `9s`. */
export function fmtDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

/** Memory footprint: one decimal in GB, whole MB below (never `0 MB`). */
export function fmtBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 / 1024))} MB`;
}

/** Time of day for a start within the last day; date + time otherwise. */
export function startClock(startedAt: number, now: number = Date.now()): string {
  const date = new Date(startedAt);
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return now - startedAt < DAY_MS ? time : `${date.toLocaleDateString(undefined, { month: "2-digit", day: "2-digit" })} ${time}`;
}

/**
 * The chip's caption: the directory's own name, not a type prefix. Both separators count
 * (a Windows install path arrives with backslashes), and trailing separators are not an
 * empty last segment — `C:\Users\me\.qoder-cn\` still shows `.qoder-cn`.
 */
export function lastSegment(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** Human label for a directory kind; an untranslated key falls back to the raw kind. */
export function dirKindLabel(kind: string, t: (key: string) => string): string {
  const key = `badge.dir.${kind}`;
  const value = t(key);
  return !value || value === key ? kind : value;
}

/**
 * Height cap for the hosting panel: grow to the measured content height, but never
 * past the viewport (minus margins), so a scrollbar only appears when the content
 * genuinely cannot fit. Returns null until the content has been measured once.
 */
export function panelMaxHeight(contentHeight: number, viewportHeight: number, margin = 12): number | null {
  if (!(contentHeight > 0)) return null;
  return Math.min(contentHeight, Math.max(240, viewportHeight - margin * 2));
}
