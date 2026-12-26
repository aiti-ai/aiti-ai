/**
 * Discover the interactive Linux desktop X display for surface=desktop + display=host.
 *
 * The pi-web service has no DISPLAY/XAUTHORITY in its systemd environment, so a
 * naive `host` run would fail even though the user is looking at a normal GNOME
 * session. Probe the common GDM/Xorg display/auth pairs once, without polling.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function tryDisplay(display: string, xauth: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("xdpyinfo", [], { timeout: 3000, env: { ...process.env, DISPLAY: display, XAUTHORITY: xauth, XDG_RUNTIME_DIR: `/run/user/${process.getuid?.() ?? 1000}` } }, (err) => resolve(!err));
  });
}

export async function resolveHostDisplay(): Promise<{ display: string; env: Record<string, string>; warning?: string } | null> {
  const uid = process.getuid?.() ?? 1000;
  const displays = [...new Set([process.env.AITI_HOST_DISPLAY, ":1", ":0", process.env.DISPLAY].filter((s): s is string => !!s))];
  const xauths = [...new Set([
    `/run/user/${uid}/gdm/Xauthority`,
    process.env.XAUTHORITY,
    join(homedir(), ".Xauthority"),
  ].filter((s): s is string => !!s))];
  for (const display of displays) {
    for (const xauth of xauths) {
      if (!existsSync(xauth)) continue;
      if (!(await tryDisplay(display, xauth))) continue;
      return {
        display,
        env: {
          DISPLAY: display,
          XAUTHORITY: xauth,
          XDG_RUNTIME_DIR: `/run/user/${uid}`,
        },
        warning: `desktop host display resolved to ${display} (${xauth})`,
      };
    }
  }
  return null;
}
