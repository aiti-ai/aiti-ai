import type { AgentPhase } from "@/hooks/useAgentSession";
import type { Translate } from "./i18n/types.ts";

/** A call still running on the server, as state reads (`get_state`) and lease
 *  replies report it. `elapsedMs` is advisory (the page keeps its own clocks); */
export interface RunningToolInfo {
  id: string;
  name: string;
  elapsedMs?: number;
}

/**
 * The phase a state read (`GET /api/sessions/[id]/state`, `GET /api/agent/[id]`,
 * a lease reply) implies. A tool call the stream already reported running outranks
 * it: the state only says the run is active, and a read landing after `connected`
 * and the replay of the running calls would otherwise say "waiting for model" for
 * the rest of a tool that sends nothing more. `connected` itself starts from no
 * tools, since the replay that follows it lists every call still running.
 *
 * `runningTools` is the server's authoritative snapshot of the calls still running
 * (fork-new field, absent from older servers): a state read carrying it can restore
 * the running-tools phase without the SSE replay at all — the repair path for a
 * page whose stream went half-dead in a phone's backgrounded tab. Conservative on
 * purpose: it only fills the phase in from nothing (never overwrites the list the
 * stream built — a snapshot in flight can be stale), and it maps to bare
 * `{id, name}` entries whose `progress` later updates re-attach by id.
 */
export function runStatePhase(prev: AgentPhase, isStreaming: boolean, runningTools?: RunningToolInfo[]): AgentPhase {
  if (prev?.kind === "running_tools" && prev.tools.length > 0) return prev;
  if (runningTools && runningTools.length > 0) {
    return { kind: "running_tools", tools: runningTools.map(({ id, name }) => ({ id, name })) };
  }
  return isStreaming ? { kind: "waiting_model" } : { kind: "running_command" };
}

/** The i18n translate function shape this module needs. */
/**
 * The status line shown while the agent is working.
 *
 * `isCompacting` takes precedence over the phase: auto-compaction can hold a turn for a
 * while before the next token arrives, and reporting the underlying "waiting for model"
 * phase in the meantime reads as a hang. Compaction is what the user needs to know.
 * While compacting, messages queued for after it count beside it (`chat.compactingQueued`).
 */
export function phaseLabel(phase: AgentPhase, t: Translate, isCompacting?: boolean, queuedCount = 0): string | null {
  if (isCompacting) return queuedCount > 0 ? t("chat.compactingQueued", { count: queuedCount }) : t("chat.compacting");
  if (phase?.kind === "running_tools") {
    const latest = phase.tools[phase.tools.length - 1];
    if (latest?.progress) {
      return `${t("chat.runningNamedTool", { name: latest.name })} ${latest.progress}`;
    }
    const names = phase.tools.map((tool) => tool.name);
    if (names.length === 0) return t("chat.runningTool");
    if (names.length === 1) return t("chat.runningNamedTool", { name: names[0] });
    if (names.length <= 3) return t("chat.runningTools", { names: names.join(", ") });
    return t("chat.runningToolsMore", { names: names.slice(0, 2).join(", "), count: names.length - 2 });
  }
  if (phase?.kind === "waiting_model") return t("chat.waitingModel");
  if (phase?.kind === "running_command") return t("chat.runningCommand");
  return null;
}
