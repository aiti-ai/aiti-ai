/**
 * Spawn a resolved command, including npm .cmd/.bat shims on Windows.
 *
 * Node cannot execute a .cmd directly without a shell, and `shell: true` would let
 * URL query ampersands break the command line. This wrapper quotes every argument
 * and invokes cmd.exe explicitly.
 */
import { spawn } from "node:child_process";

export function isWindowsShim(bin) {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(String(bin));
}

/** Quote one argv entry for cmd.exe /c (double quotes are escaped by doubling). */
export function quoteCmdArg(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

/** Build the raw command line used by cmd.exe /d /s /c. */
export function windowsShimCommand(bin, args = []) {
  return `${quoteCmdArg(bin)} ${args.map(quoteCmdArg).join(" ")}`.trim();
}

export function spawnBin(bin, args = [], options = {}) {
  if (!isWindowsShim(bin)) return spawn(bin, args, options);
  const comspec = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
  return spawn(comspec, ["/d", "/s", "/c", windowsShimCommand(bin, args)], {
    ...options,
    windowsVerbatimArguments: true,
  });
}
