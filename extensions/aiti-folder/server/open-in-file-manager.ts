/**
 * open-in-file-manager.ts — raise the OS file manager on a directory (self-contained, testable).
 *
 * Only the machine running pi-web can open that window: the browser has no API for it, and the
 * host's own /api/open-in-explorer answers 403 "remote" for every request whose Host is not
 * loopback — which covers every request arriving through the reverse proxy, i.e. the usual way
 * this UI is reached. So the extension raises the window itself, with the same detached recipe
 * as /open-terminal (stdio ignore + unref: the window outlives the request and the server).
 *
 * Windows selects the entry (/select,), macOS reveals it (-R); Linux has no select verb, so an
 * entry reveals its containing folder. Inside WSL the Windows Explorer answers through interop,
 * which means the distro path has to be spelled the Windows way first.
 *
 * The window has to land in the desktop session, which a service-started server is often not in
 * (Windows session 0, no DISPLAY on Linux): desktop-session.ts finds that session and hands the
 * command to it.
 */
import { dirname } from "node:path";
import { desktopHost, runOnDesktop, type DesktopHost } from "./desktop-session.ts";

export interface FileManagerCommand {
  command: string;
  args: string[];
}

/** The distro name WSL puts in the environment of every process it starts; "" off WSL. */
export function wslDistroName(env: NodeJS.ProcessEnv = process.env): string {
  return env.WSL_DISTRO_NAME?.trim() ?? "";
}

/** The Windows spelling of a WSL path: /mnt/c/dev → C:\dev, the rest via \\wsl$\<distro>. */
export function windowsPathForWsl(posixPath: string, distro: string): string {
  const trimmed = posixPath.replace(/\/+$/, "") || "/";
  const mount = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(trimmed);
  if (mount) return `${mount[1].toUpperCase()}:\\${(mount[2] ?? "").replaceAll("/", "\\")}`;
  return `\\\\wsl$\\${distro}${trimmed === "/" ? "\\" : trimmed.replaceAll("/", "\\")}`;
}

/**
 * The command that opens `target` in the OS file manager.
 * @param platform A Node `process.platform` value
 * @param target The absolute path to reveal
 * @param isDir Whether `target` is a directory (open it) or an entry (reveal it in its folder)
 * @returns The command and its arguments, or null on a platform without a file manager
 */
export function fileManagerCommand(
  platform: NodeJS.Platform,
  target: string,
  isDir: boolean,
): FileManagerCommand | null {
  if (platform === "win32") {
    // `/select,` then the path as its own argument: quoted when it has spaces,
    // which Explorer reads there (not inside `/select,"…"` as one).
    return { command: "explorer.exe", args: isDir ? [target] : ["/select,", target] };
  }
  if (platform === "darwin") {
    return { command: "open", args: isDir ? [target] : ["-R", target] };
  }
  if (platform === "linux") {
    return { command: "xdg-open", args: [isDir ? target : dirname(target)] };
  }
  return null;
}

/**
 * Raises the file manager for `target` and resolves once it has started.
 * @param target The absolute path to reveal
 * @param isDir Whether `target` is a directory (open it) or an entry (reveal it in its folder)
 * @param opts Platform and environment overrides (tests)
 */
export async function launchFileManager(
  target: string,
  isDir: boolean,
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const distro = platform === "linux" ? wslDistroName(env) : "";
  const spec = distro
    ? fileManagerCommand("win32", windowsPathForWsl(target, distro), isDir)
    : fileManagerCommand(platform, target, isDir);
  if (!spec) throw new Error(`no file manager on platform ${platform}`);
  const host: DesktopHost = distro ? { kind: "here" } : await desktopHost(platform, env);
  return runOnDesktop(host, spec);
}
