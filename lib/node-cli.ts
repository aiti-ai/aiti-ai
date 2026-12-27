import { existsSync } from "fs";
import { dirname, join } from "path";
import { execPath, platform, versions } from "process";

export type NodeCliName = "npm" | "npx";

export interface NodeCliLookupOptions {
  /** Directory holding the running `node` binary. Defaults to the real one. */
  nodeDir?: string;
  /** Probe used to test a candidate path, injectable for tests. */
  fileExists?: (path: string) => boolean;
}

/**
 * Locate the `<name>-cli.js` shipped with the running Node.js installation.
 *
 * On Windows the `npm`/`npx` on PATH are actually `npm.cmd`/`npx.cmd`, which
 * Node.js (since 20.12, due to CVE-2024-27980) refuses to spawn from
 * `execFile`/`spawn` without `shell: true` — the failure mode is a bare
 * `spawn npm ENOENT` on every call. Going through a shell reintroduces quoting
 * bugs for user-supplied args. Instead we find the real CLI script and invoke
 * it directly through the current `node` binary, which works identically on
 * every platform and needs no shell.
 */
export function findNodeCliScript(
  name: NodeCliName,
  options: NodeCliLookupOptions = {},
): string | null {
  const fileExists = options.fileExists ?? existsSync;
  const nodeDir = options.nodeDir ?? dirname(resolveNodeBinary(fileExists));
  const candidates = [
    // Windows MSI installer layout: node.exe and node_modules share a dir
    join(nodeDir, "node_modules", "npm", "bin", `${name}-cli.js`),
    // Unix layout: .../bin/node + .../lib/node_modules/npm/bin/<name>-cli.js
    join(nodeDir, "..", "lib", "node_modules", "npm", "bin", `${name}-cli.js`),
  ];
  for (const candidate of candidates) {
    try {
      if (fileExists(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

export interface NodeCliInvocation {
  command: string;
  args: string[];
}

/**
 * `execFile`-spawnable invocation of a Node.js CLI, never routed through a
 * shell. Falls back to the bare command name when no bundled CLI script is
 * found, so behavior is unchanged on installs that ship none.
 */
export function nodeCliInvocation(
  name: NodeCliName,
  args: string[],
  options: NodeCliLookupOptions = {},
): NodeCliInvocation {
  const script = findNodeCliScript(name, options);
  return script
    ? { command: resolveNodeBinary(options.fileExists ?? existsSync), args: [script, ...args] }
    : { command: name, args };
}

/**
 * The Node.js binary that should run npm/npx and other Node-only scripts.
 *
 * `process.execPath` is that binary everywhere except on Bun, where it is bun itself (and
 * `bun` ships no npm, so `dirname(execPath)` holds no `<name>-cli.js`). Prefer a real Node:
 * `PI_WEB_NODE_BIN`, then PATH, then whatever is running this process.
 */
export function resolveNodeBinary(fileExists: (path: string) => boolean = existsSync): string {
  const explicit = process.env.PI_WEB_NODE_BIN;
  if (explicit && fileExists(explicit)) return explicit;
  if (!versions?.bun) return execPath;
  const separator = platform === "win32" ? ";" : ":";
  const name = platform === "win32" ? "node.exe" : "node";
  for (const dir of (process.env.PATH ?? "").split(separator)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (fileExists(candidate)) return candidate;
    } catch {
      // unreadable PATH entry
    }
  }
  return execPath;
}
