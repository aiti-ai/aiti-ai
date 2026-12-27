import { desktopHost } from "./desktop-session.ts";
import {
  displayRunning,
  isWinDisplay,
  multiDisplaySupported,
  systemDesktopEnvironment,
  validSessionDisplay,
  virtualDisplayEnvironment,
  type SessionDisplay,
} from "./session-display.ts";

/**
 * One resolved session display request: the binding value to persist plus the
 * environment the next process should start with. Shared by the per-session
 * display route (PUT) and new-session creation, so both accept exactly the same
 * values and reject them for exactly the same reasons.
 */
export interface SessionDisplaySelection {
  display: SessionDisplay;
  env: Record<string, string>;
}

export type SessionDisplaySelectionResult =
  | { ok: true; selection: SessionDisplaySelection }
  | { ok: false; status: number; body: Record<string, unknown> };

function unsupportedReason(): string {
  if (process.platform === "win32") return "windows-single-desktop";
  if (process.platform === "darwin") return "macos-single-aqua";
  return "unsupported-platform";
}

/**
 * Validate a requested display and resolve what it means:
 *   - "default": clear the binding, no env;
 *   - "sys": capture the real X11/Wayland desktop (Linux only, must exist);
 *   - N: one running Xvfb screen (Linux only).
 * Running processes are never migrated by this; it only describes the next spawn.
 */
export async function resolveSessionDisplaySelection(value: unknown): Promise<SessionDisplaySelectionResult> {
  if (!validSessionDisplay(value)) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: "display must be \"default\", \"sys\" or an integer 1..65535", code: "invalid_display" },
    };
  }
  if (value === "default") return { ok: true, selection: { display: "default", env: {} } };
  if (value === "sys") {
    if (!multiDisplaySupported()) {
      return {
        ok: false,
        status: 400,
        body: { ok: false, error: "the system desktop option is Linux-only", code: "multi_display_unsupported", reason: unsupportedReason() },
      };
    }
    // Force the Linux probe: pi-web's own DISPLAY points at the UI virtual
    // screen, so the cheap "already here" shortcut would return no env.
    const host = await desktopHost(process.platform, {} as NodeJS.ProcessEnv, { refresh: true });
    if (host.kind === "none") {
      return {
        ok: false,
        status: 409,
        body: { ok: false, error: "no interactive system desktop found", code: "system_desktop_unavailable", reason: host.reason },
      };
    }
    if (!("env" in host)) {
      return {
        ok: false,
        status: 409,
        body: { ok: false, error: "system desktop is not an X11/Wayland session", code: "system_desktop_unavailable" },
      };
    }
    const env = systemDesktopEnvironment({ ...(host.env || {}) });
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      return {
        ok: false,
        status: 409,
        body: { ok: false, error: "system desktop has no DISPLAY/WAYLAND_DISPLAY", code: "system_desktop_unavailable" },
      };
    }
    return { ok: true, selection: { display: "sys", env } };
  }
  if (isWinDisplay(value)) {
    if (process.platform !== "win32") {
      return { ok: false, status: 400, body: { ok: false, error: "monitor bindings are Windows-only", code: "monitor_binding_unsupported" } };
    }
    // The monitor is resolved when a process starts (window placement /
    // capture); the binding itself only carries the monitor number.
    return { ok: true, selection: { display: value, env: {} } };
  }
  if (!multiDisplaySupported()) {
    return {
      ok: false,
      status: 400,
      body: { ok: false, error: "multi-display is only supported on Linux", code: "multi_display_unsupported", reason: unsupportedReason() },
    };
  }
  if (!displayRunning(value)) {
    return {
      ok: false,
      status: 409,
      body: { ok: false, error: `display :${value} is not running`, code: "display_not_running" },
    };
  }
  return { ok: true, selection: { display: value, env: virtualDisplayEnvironment(value) } };
}
