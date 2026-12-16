/**
 * pi-cmd-log capture-command configuration.
 *
 * The tee rewrite fires before the FIRST filtering stage of a pipeline. Which
 * commands count as filters is configurable:
 *
 *   <pi agent dir>/pi-cmd-log.json    (PI_CMD_LOG_CONFIG overrides)
 *   {
 *     "extraCommands":    ["my-filter"],
 *     "disabledCommands": ["awk", "sed"]
 *   }
 *
 * Effective set = (builtin ∪ extra) − disabled. The file is read ONCE per
 * process, lazily on the first bash call, and never watched: a running session
 * keeps its set, the next pi session picks up edits.
 *
 * This file is the single resolution point on the plugin side; the
 * aiti-cmd-log viewer imports it from its vendored copy for the management UI.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { piAgentDir } from "./paths.ts";

/** Commands whose stdin is worth capturing: filters that narrow a stream. */
export const BUILTIN_CAPTURE_COMMANDS = [
  "tail",
  "head",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "awk",
  "sed",
  "cut",
  "sort",
  "uniq",
  "jq",
  "wc",
] as const;

export interface CaptureConfig {
  extraCommands: string[];
  disabledCommands: string[];
}

/** Config file path: PI_CMD_LOG_CONFIG wins, else <pi agent dir>/pi-cmd-log.json. */
export function captureConfigPath(): string {
  const env = process.env.PI_CMD_LOG_CONFIG?.trim();
  return env ? env : join(piAgentDir(), "pi-cmd-log.json");
}

// Command names are matched against the AST's command name: no paths, no
// spaces, no shell metacharacters (an invalid entry is ignored, not fatal).
const COMMAND_RE = /^[A-Za-z0-9._+-]+$/;

/** Trim, validate and dedupe one command list from untrusted JSON. */
export function normalizeCommandList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const cmd = item.trim();
    if (!cmd || !COMMAND_RE.test(cmd) || out.includes(cmd)) continue;
    out.push(cmd);
  }
  return out;
}

/** Read the config file; a missing or malformed file yields empty fields. */
export function readCaptureConfig(): CaptureConfig {
  let raw: unknown = null;
  try {
    raw = JSON.parse(readFileSync(captureConfigPath(), "utf8"));
  } catch {
    raw = null;
  }
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    extraCommands: normalizeCommandList(obj.extraCommands),
    disabledCommands: normalizeCommandList(obj.disabledCommands),
  };
}

let cached: Set<string> | null = null;

/** Effective capture set, loaded once per process (no watching). */
export function captureCommands(): Set<string> {
  if (cached) return cached;
  const cfg = readCaptureConfig();
  const disabled = new Set(cfg.disabledCommands);
  cached = new Set([...BUILTIN_CAPTURE_COMMANDS, ...cfg.extraCommands].filter((cmd) => !disabled.has(cmd)));
  return cached;
}

/** Tests / explicit re-reads only: the normal path never re-reads the file. */
export function resetCaptureCommandsCache(): void {
  cached = null;
}
