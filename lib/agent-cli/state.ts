/**
 * One CLI's state from the facts a check gathered. Pure: the caller owns probing,
 * caching and I/O, so every branch is testable without a process.
 */
import type { AgentCliState } from "./types.ts";
import { isBehind, isValidVersion } from "./version.ts";

export interface CliStateInput {
  managed: boolean;
  realPath: string | null;
  installedVersion: string | null;
  latestVersion: string | null;
}

export interface CliState {
  state: AgentCliState;
  behind: boolean;
}

export function evaluateCliState(input: CliStateInput): CliState {
  if (input.managed) return { state: "managed", behind: false };
  if (!input.realPath) return { state: "not-installed", behind: false };
  if (!input.installedVersion || !isValidVersion(input.installedVersion)) return { state: "unreadable", behind: false };
  if (!input.latestVersion || !isValidVersion(input.latestVersion)) return { state: "unknown", behind: false };
  const behind = isBehind(input.installedVersion, input.latestVersion);
  return { state: behind ? "update-available" : "current", behind };
}
