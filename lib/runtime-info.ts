/**
 * Identity of the JavaScript runtime serving this process.
 *
 * pi-web runs on Node by default and on Bun as a supported alternative, and the two differ in
 * ways that matter when reading a bug report (Bun ships its own PTY, its own bundler and its own
 * `node:test` shim). One cheap probe keeps that answer available in the boot log and in
 * `GET /api/extensions/boot-status`, where support can curl it without touching the process.
 */
import { isBunPtyAvailable } from "./pty-bun.ts";

export interface RuntimeInfo {
  name: "node" | "bun";
  version: string;
  /** Whether Bun's native PTY is usable; absent off Bun. */
  nativePty?: boolean;
}

export function runtimeInfo(): RuntimeInfo {
  const bunVersion = process.versions?.bun;
  if (bunVersion) return { name: "bun", version: bunVersion, nativePty: isBunPtyAvailable() };
  return { name: "node", version: process.versions.node };
}

/** One line for the boot log, e.g. `node 24.11.1` or `bun 1.4.4 (native PTY)`. */
export function describeRuntime(info: RuntimeInfo = runtimeInfo()): string {
  if (info.name === "bun") return `bun ${info.version}${info.nativePty ? " (native PTY)" : " (no native PTY)"}`;
  return `node ${info.version}`;
}