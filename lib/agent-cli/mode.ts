/**
 * Agent CLI update mode: off / remind / auto, stored as one small settings file.
 * Default is remind: show what is behind, never change the machine on its own.
 */
import type { AgentCliMode, AgentCliSettings } from "./types.ts";

export const AGENT_CLI_MODES: readonly AgentCliMode[] = ["off", "remind", "auto"];
export const DEFAULT_AGENT_CLI_MODE: AgentCliMode = "remind";

export function isAgentCliMode(value: unknown): value is AgentCliMode {
  return value === "off" || value === "remind" || value === "auto";
}

/** Unknown or malformed values fall back to the safe default (remind). */
export function parseAgentCliMode(value: unknown): AgentCliMode {
  return isAgentCliMode(value) ? value : DEFAULT_AGENT_CLI_MODE;
}

export function parseAgentCliSettings(raw: unknown): AgentCliSettings {
  const mode = raw && typeof raw === "object" ? (raw as { mode?: unknown }).mode : undefined;
  return { mode: parseAgentCliMode(mode) };
}

export function settingsForMode(mode: AgentCliMode): AgentCliSettings {
  return { mode };
}

/** Whether mode `off` suppresses background and UI-triggered checks. */
export function modeChecks(mode: AgentCliMode): boolean {
  return mode !== "off";
}

/** Only auto runs updates without a click. */
export function modeAutoUpdates(mode: AgentCliMode): boolean {
  return mode === "auto";
}
