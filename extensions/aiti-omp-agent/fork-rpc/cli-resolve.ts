/**
 * cli-resolve.ts — fork CLI resolution (carrier-agnostic).
 * Split out of aiti-pi-agent's pi-rpc-spawn.ts: resolveForkCli / resolveBun / which.
 */

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PiForkSpec } from "./spec.ts";

export interface ResolvedForkCli {
  /** The interpreter actually executed (node / bun). */
  runner: string;
  /** Interpreter args (usually [cliPath]; [] when a PATH executable runs directly). */
  args: string[];
  /** Human-readable resolution origin (for logs/errors). */
  origin: string;
}

/**
 * Resolve the fork CLI. Resolution order:
 *   1) spec.cliEnvVar explicitly set (absolute path)
 *   2) spec.bundledCli() (pi: the SDK cli.js inside the pi-web package, interpreted by node)
 *   3) spec.pathBin on PATH (not found → null)
 *
 * A .js/.cjs/.mjs entry runs under the runtime interpreter (node / bun); anything
 * else (a native binary, an npm shim script) is spawned directly — piping a .cmd
 * or #!/bin/sh shim through node/bun fails with a SyntaxError (not JavaScript).
 * resolveCliLaunch's shell:true covers .cmd/.bat commands on Windows.
 *
 * Returns null when the fork is not installed: the provider still registers, and createSession
 * reports a clear error (the list is not blocked).
 */
function resolveEntry(path: string, spec: PiForkSpec, origin: string): ResolvedForkCli {
  if (/\.(mjs|cjs|js)$/i.test(path)) {
    return { runner: spec.runtime === "bun" ? resolveBun() : process.execPath, args: [path], origin };
  }
  return { runner: path, args: [], origin };
}

export function resolveForkCli(spec: PiForkSpec): ResolvedForkCli | null {
  const explicit = process.env[spec.cliEnvVar];
  if (explicit && existsSync(explicit)) {
    return resolveEntry(explicit, spec, `env ${spec.cliEnvVar}`);
  }
  const bundled = spec.bundledCli?.();
  if (bundled) {
    return { runner: process.execPath, args: [bundled], origin: "bundled SDK" };
  }
  const onPath = which(spec.pathBin);
  if (onPath) {
    return resolveEntry(onPath, spec, `PATH ${spec.pathBin}`);
  }
  // Fallback: the bun global install directory (service processes such as systemd usually lack ~/.bun/bin on PATH)
  const bunGlobalBin = join(process.env.HOME || "", ".bun", "bin", spec.pathBin);
  if (spec.runtime === "bun" && existsSync(bunGlobalBin)) {
    return { runner: resolveBun(), args: [bunGlobalBin], origin: "~/.bun/bin" };
  }
  return null;
}

/** bun interpreter resolution: env BUN → PATH bun. Returns "bun" when not found (lets spawn report ENOENT, fail loud). */
export function resolveBun(): string {
  return process.env.BUN || "bun";
}

/** PATH executable lookup (synchronous; Windows-compatible: `;` separator + PATHEXT suffixes + isFile check;
 *  POSIX additionally requires the executable bit). Returns undefined when not found. */
export function which(bin: string): string | undefined {
  const isWin = process.platform === "win32";
  const pathDirs = (process.env.PATH ?? "").split(isWin ? ";" : ":").filter(Boolean);
  // Windows: PATHEXT suffixes only (.exe/.cmd/…). The extensionless exact name is
  // npm's sh shim, which CreateProcess cannot run (and piping it through node
  // fails — it is not JavaScript); npm always pairs it with a .cmd sibling.
  const exts = isWin ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = join(dir, bin + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** The candidate must be a file (a same-named directory doesn't count) and executable (POSIX checks the executable bit). */
function isExecutableFile(path: string): boolean {
  let st;
  try {
    st = statSync(path);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  return process.platform === "win32" || (st.mode & 0o111) !== 0;
}
