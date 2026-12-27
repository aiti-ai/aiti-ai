import { apiUrl } from "./base-path.ts";

/**
 * Client side of `POST /api/sessions/[id]/tool-command/kill`: stop one running tool
 * command (pi's bash) by process, without aborting the turn.
 */

export interface ToolCommandKillInput {
  toolCallId: string;
  command: string;
  /** How long the call has run; the route uses it to exclude older siblings. */
  elapsedMs?: number;
}

export type ToolCommandKillResult =
  | { ok: true; pid: number }
  | {
    ok: false;
    reason: "not_alive" | "unsupported" | "unsupported_tool" | "not_running" | "not_found" | "kill_failed" | "error";
    message?: string;
  };

export async function killRunningToolCommand(
  sessionId: string,
  input: ToolCommandKillInput,
): Promise<ToolCommandKillResult> {
  if (!sessionId) return { ok: false, reason: "error", message: "no session" };
  try {
    const response = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/tool-command/kill`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      pid?: number;
      code?: string;
      error?: string;
    };
    if (response.ok && body.ok === true && typeof body.pid === "number") {
      return { ok: true, pid: body.pid };
    }
    const reason = body.code === "not_alive"
      || body.code === "unsupported"
      || body.code === "unsupported_tool"
      || body.code === "not_running"
      || body.code === "not_found"
      || body.code === "kill_failed"
      ? body.code
      : "error";
    return { ok: false, reason, ...(body.error ? { message: body.error } : {}) };
  } catch (error) {
    return { ok: false, reason: "error", message: error instanceof Error ? error.message : String(error) };
  }
}