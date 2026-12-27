// The launcher's device-name prefix (home UI): how this desktop introduces
// itself in the device-pair view. The value is user data under the desktop
// state dir, written atomically; a hand-edited file with junk falls back to
// the default instead of breaking the launcher.
//
// Delivery: the launcher appends `?aiti-desktop-name=<name>` when it sends the
// shell to an instance. Only loopback targets get it - the desktop host
// identity exists only for the shell's own loopback pages, a remote URL is a
// plain web page that could not use the name anyway.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DESKTOP_NAME_PARAM = "aiti-desktop-name";
export const DESKTOP_NAME_DEFAULT = "desktop";
export const DESKTOP_NAME_MAX = 32;

export function desktopNameFileIn(stateDir) {
  return join(stateDir, "desktop-name.json");
}

/** Trimmed, whitespace-collapsed, capped; empty means the default. */
export function normalizeDesktopName(value) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DESKTOP_NAME_MAX);
  return text || DESKTOP_NAME_DEFAULT;
}

export function readDesktopName(file, { read = readFileSync } = {}) {
  try {
    const parsed = JSON.parse(read(file, "utf8"));
    return normalizeDesktopName(parsed && parsed.name);
  } catch {
    return DESKTOP_NAME_DEFAULT;
  }
}

export function writeDesktopName(file, name, { write = writeFileSync, rename = renameSync, mkdir = mkdirSync, pid = process.pid } = {}) {
  const clean = normalizeDesktopName(name);
  mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${pid}.tmp`;
  write(temp, `${JSON.stringify({ version: 1, name: clean }, null, 2)}\n`, { mode: 0o600 });
  rename(temp, file);
  return clean;
}

function isLoopback(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

/** Append the name to an instance URL (kept for non-loopback targets: they
 * cannot use it, and a dead parameter in a remote URL only confuses). */
export function withDesktopName(url, name) {
  const clean = normalizeDesktopName(name);
  try {
    const parsed = new URL(url);
    if (!isLoopback(parsed.hostname)) return url;
    parsed.searchParams.set(DESKTOP_NAME_PARAM, clean);
    return parsed.toString();
  } catch {
    return url;
  }
}
