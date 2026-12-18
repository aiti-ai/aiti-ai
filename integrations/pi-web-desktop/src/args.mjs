// Compose the aiti-desktop-widget argv for a pi-web desktop window.
//
// The shell's defaults target overlay widgets (frameless, transparent, pinned,
// non-focusable). A desktop app window needs the opposite on seven knobs — the
// "app window preset" below — plus a brand icon, tray ownership and geometry
// persistence. Geometry persistence and the shell-side tray are shell features
// (0.3.0+); the wrapper only decides whether to enable them.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

/** App window preset: the seven shell defaults a desktop app flips, plus size. */
export function appWindowPreset(options = {}) {
  return [
    "--decorations", "true",
    "--transparent", "false",
    "--always-on-top", "false",
    "--skip-taskbar", "false",
    "--focusable", "true",
    "--shadow", "true",
    "--resizable", "true",
    "--all-workspaces", "false",
    "--width", String(options.width ?? 1280),
    "--height", String(options.height ?? 800),
  ];
}

/** Tray ownership (plan §3): loopback pages own the tray via the pi-web page module
 * (rich menu), so the shell tray stays off; remote URLs get the shell's generic
 * tray. `--tray true|false` forces either side. */
export function trayFlag(trayMode, target) {
  if (trayMode === "auto") return target.allowRemote ? ["--tray", "true"] : [];
  return ["--tray", trayMode];
}

/** Full widget argv. Everything the wrapper controls is assembled here so tests can
 * assert the exact contract with the shell binary. */
export function buildWidgetArgs({ target, options = {}, iconPath }) {
  const args = appWindowPreset(options);
  args.push("--title", options.title ?? "pi-web");
  args.push("--url", target.url);
  if (target.allowRemote) args.push("--allow-remote", "true");
  if (options.icon === false) {
    // --no-icon: let the shell use its embedded default icon.
  } else {
    args.push("--icon", options.icon ?? iconPath ?? defaultIconPath());
  }
  if (options.closeToTray) {
    // Hiding on close only makes sense with a tray to come back from. Force the
    // shell tray; the pi-web page tray yields when it sees the shell's.
    args.push("--tray", "true", "--close-to-tray", "true");
  } else {
    args.push(...trayFlag(options.tray ?? "auto", target));
  }
  if (options.persistGeometry !== false) args.push("--persist-geometry", "true");
  for (const key of ["stateFile", "x", "y", "display", "zoom"]) {
    if (options[key] !== undefined) {
      args.push(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, String(options[key]));
    }
  }
  if (options.center) args.push("--center", "true");
  return args;
}

export function defaultIconPath() {
  return join(PKG_DIR, "assets", "icon-512.png");
}
