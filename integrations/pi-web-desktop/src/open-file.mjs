// Desktop "open a local file" state shared by the CLI, the home server and the
// home page.
//
// The OS hands the shell a local file path (right-click verb / Open With /
// %f / macOS Opened). The shell validates it and the launcher keeps the pending
// request while the home window is visible: the page shows a banner and the
// user picks a local instance sharing this machine's filesystem. Nothing here
// touches a remote page: remote instances do not share the desktop filesystem.
//
// Kept dependency-free and injectable (clock/timer) so the state machine is
// unit-testable without a browser or a real window.

import { statSync } from "node:fs";

export const DECK_SUFFIX = ".ppt.html";
export const SCENE_NAME = "scene.json";

/** Default lifetime of a pending open-file request shown on the home page. */
export const OPEN_FILE_TTL_MS = 10 * 60 * 1000;

/** Basename for both POSIX and Windows paths (tests run on either host). */
export function baseName(filePath) {
  const s = String(filePath ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const i = s.lastIndexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
}

/** True for `/...`, `C:\...` / `C:/...` and UNC `\\server\share\...`. */
export function isAbsolutePath(filePath) {
  const s = String(filePath ?? "");
  if (s.startsWith("/")) return true;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  if (s.startsWith("\\\\")) return true;
  return false;
}

/** "ppt-deck" | "video-scene" | null — the two file names the desktop opens. */
export function openFileKind(filePath) {
  const name = baseName(filePath).toLowerCase();
  if (name.endsWith(DECK_SUFFIX)) return "ppt-deck";
  if (name === SCENE_NAME) return "video-scene";
  return null;
}

/** A fresh opaque request id; the shell, launcher and page use it to dedupe retries. */
export function newRequestId({ now = Date.now(), pid = process.pid, random = Math.random } = {}) {
  const stamp = typeof now === "function" ? now() : now;
  const rand = Math.floor(random() * 0xffffffff).toString(16).padStart(8, "0");
  return `${Number(stamp).toString(36)}-${pid.toString(36)}-${rand}`;
}

/**
 * Validate a candidate path before it reaches any page:
 *   - non-empty absolute path
 *   - existing regular file
 *   - one of the two supported names (*.ppt.html or scene.json)
 * Returns { ok: true, path, kind } or { ok: false, error }.
 */
export function validateOpenFileTarget(filePath, { stat = statSync } = {}) {
  const raw = typeof filePath === "string" ? filePath.trim() : "";
  if (!raw) return { ok: false, error: "empty path" };
  if (!isAbsolutePath(raw)) return { ok: false, error: "path must be absolute" };
  const kind = openFileKind(raw);
  if (!kind) {
    return { ok: false, error: "pi-web-desktop opens only *.ppt.html and scene.json files" };
  }
  let st;
  try {
    st = stat(raw);
  } catch {
    return { ok: false, error: `file not found: ${raw}` };
  }
  if (!st || !st.isFile()) return { ok: false, error: `not a regular file: ${raw}` };
  return { ok: true, path: raw, kind };
}

/**
 * Pending open-file state for the home page. One pending request at a time
 * (the newest replaces the previous one), expiring after ttlMs with a
 * single timeout (event-driven; no polling).
 */
export function createOpenFileState({
  ttlMs = OPEN_FILE_TTL_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  makeRequestId = () => newRequestId({ now: now() }),
} = {}) {
  let current = null;
  let timer = null;
  const listeners = new Set();

  const snapshot = () => (current ? { ...current } : null);
  const emit = () => {
    const value = snapshot();
    for (const listener of [...listeners]) {
      try {
        listener(value);
      } catch {
        /* a listener failure must not break the broadcaster */
      }
    }
  };
  const disarm = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };
  const arm = () => {
    disarm();
    if (!current) return;
    const remaining = Math.max(0, current.expiresAt - now());
    timer = setTimer(() => {
      timer = null;
      if (current && now() >= current.expiresAt) {
        current = null;
        emit();
      }
    }, remaining);
    timer?.unref?.();
  };

  return {
    get: snapshot,
    set(filePath, requestId = undefined) {
      const at = now();
      const entry = {
        path: String(filePath),
        requestId: typeof requestId === "string" && requestId ? requestId : makeRequestId(),
        createdAt: at,
        expiresAt: at + ttlMs,
      };
      current = entry;
      arm();
      emit();
      return snapshot();
    },
    clear() {
      if (!current) return;
      current = null;
      disarm();
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
