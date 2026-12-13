/**
 * pi-cmd-log data directory resolution.
 *
 * This file is the single resolution point for the plugin's on-disk layout
 * (the directory-env discipline: never concatenate the home directory inline
 * elsewhere). Defaults to <pi agent dir>/cmd-logs; PI_CMD_LOG_DIR overrides it
 * for tests and isolated instances.
 */
import { homedir } from "node:os";
import { join } from "node:path";

/** The pi agent directory (same semantics as pi itself). */
export function piAgentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR?.trim();
  return env ? env : join(homedir(), ".pi", "agent");
}

/** Root of the command log store. */
export function cmdLogsDir(): string {
  const env = process.env.PI_CMD_LOG_DIR?.trim();
  return env ? env : join(piAgentDir(), "cmd-logs");
}

export function indexDir(): string {
  return join(cmdLogsDir(), "index");
}

export function liveDir(): string {
  return join(cmdLogsDir(), "live");
}

export function outputsDir(): string {
  return join(cmdLogsDir(), "outputs");
}
