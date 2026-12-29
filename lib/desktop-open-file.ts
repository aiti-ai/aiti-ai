/**
 * Desktop shell open-file channel: `pi-web:open-file` CustomEvent detail and
 * the sessionStorage pending key written by the shell's injected dispatcher.
 *
 * The shell only injects this into a local instance page that shares the
 * desktop filesystem (localFs); paths stay out of URLs and browser history.
 * Pure helpers so the validation/dedupe contract is unit-testable.
 */

export const DESKTOP_OPEN_FILE_EVENT = "pi-web:open-file";
export const DESKTOP_OPEN_FILE_PENDING_KEY = "__aiti_pending_open_file__";

export interface DesktopOpenFileDetail {
  path: string;
  requestId: string;
  source?: "desktop";
}

/** Absolute POSIX path, Windows drive path, or UNC share path. */
export function isAbsoluteFilePath(filePath: string): boolean {
  const value = String(filePath ?? "");
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

/** Accept only a non-empty absolute path; requestId is optional (older shells). */
export function parseDesktopOpenFileDetail(value: unknown): DesktopOpenFileDetail | null {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  if (!raw) return null;
  const detail = raw.detail && typeof raw.detail === "object" ? (raw.detail as Record<string, unknown>) : raw;
  const path = typeof detail.path === "string" ? detail.path.trim() : "";
  if (!path || !isAbsoluteFilePath(path)) return null;
  const requestId = typeof detail.requestId === "string" ? detail.requestId.trim() : "";
  const source = detail.source === "desktop" ? "desktop" as const : undefined;
  return { path, requestId, ...(source ? { source } : {}) };
}
