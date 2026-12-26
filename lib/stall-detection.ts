import type { AgentPhase } from "@/hooks/useAgentSession";
import type { AgentMessage, AssistantMessage } from "./types.ts";

/**
 * When a running turn deserves a "possibly stuck" hint: the status line under the
 * transcript shows what the agent is doing and for how long, and a command that has
 * gone quiet for minutes is worth pointing at — it may just be slow, or it may be
 * wedged on something that never answers. Client-safe pure functions; the hook owns
 * the clocks and the component only ticks.
 */

/** How long the run must have lasted before the hint is allowed at all. */
export const STALL_MIN_RUN_MS = 5 * 60_000;

/** How long nothing may have come from the agent (no deltas, no tool progress) to call it quiet. */
export const STALL_QUIET_MS = 5 * 60_000;

/** The "keep waiting" silence: the hint stays away this long even if the run is still quiet. */
export const STALL_SNOOZE_MS = 10 * 60_000;

export interface StallClockInput {
  now: number;
  running: boolean;
  /** The run's start (epoch ms), as the elapsed badge counts it. */
  runStartedAt: number | null;
  /** The last event that showed the agent doing something; 0 before any. */
  lastActivityAt: number | null;
  /** While `now` is below this, the user asked to keep waiting. */
  snoozedUntil?: number;
  /** The agent is waiting on a person (approval card, extension dialog): quiet is expected. */
  awaitingUser?: boolean;
}

export interface StallVerdict {
  /** Show the hint now. */
  suspected: boolean;
  /** How long the run has been going, for the badge's copy. */
  runMs: number;
  /** How long since the last sign of life. */
  quietMs: number;
}

/**
 * The hint's decision. Activity from before the run does not count: a resumed run
 * starts its own quiet window. A snooze suppresses the hint without hiding a run that
 * later goes quiet again (the window is fixed from the click, so a hint that returns
 * after it means another 5 quiet minutes went by).
 */
export function assessStall({ now, running, runStartedAt, lastActivityAt, snoozedUntil, awaitingUser }: StallClockInput): StallVerdict {
  const runMs = runStartedAt === null ? 0 : Math.max(0, now - runStartedAt);
  const lastSeen = Math.max(runStartedAt ?? 0, lastActivityAt ?? 0);
  const quietMs = lastSeen > 0 ? Math.max(0, now - lastSeen) : 0;
  const snoozed = (snoozedUntil ?? 0) > now;
  const suspected = running
    && runStartedAt !== null
    && !awaitingUser
    && !snoozed
    && runMs >= STALL_MIN_RUN_MS
    && quietMs >= STALL_QUIET_MS;
  return { suspected, runMs, quietMs };
}

/** A duration the way the hint writes it: 42s, then 5m, then 1h 3m. */
export function formatStallDuration(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export interface RunningCommandInfo {
  toolCallId: string;
  toolName: string;
  /** The call's command argument, trimmed and capped; null when it carries none or the transcript has not loaded it. */
  command: string | null;
}

const COMMAND_MAX_CHARS = 320;

function commandOfInput(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "cmd"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim().replace(/\r\n/g, "\n").slice(0, COMMAND_MAX_CHARS);
    }
  }
  return null;
}

/**
 * The newest running tool call and its command. The dialog needs both for pi and for
 * external backends (only aiti-cmd knows the bash command's live output; the chat side
 * has the call's arguments). The tool may have started before this page loaded its
 * transcript, so the command is optional.
 */
export function runningToolCommand(phase: AgentPhase, messages: readonly AgentMessage[]): RunningCommandInfo | null {
  if (phase?.kind !== "running_tools" || phase.tools.length === 0) return null;
  const running = phase.tools[phase.tools.length - 1]!;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    for (const block of (message as AssistantMessage).content ?? []) {
      if (block.type !== "toolCall" || block.toolCallId !== running.id) continue;
      return { toolCallId: running.id, toolName: running.name, command: commandOfInput(block.input) };
    }
  }
  return { toolCallId: running.id, toolName: running.name, command: null };
}