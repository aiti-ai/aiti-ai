import { apiUrl } from "./base-path.ts";

/**
 * "Restart this stuck session": stop the turn, stop the live agent process (the
 * session file and its history stay), then send one prompt that reopens the session
 * and asks the agent to look around before continuing. The hosting route already
 * owns the hard stop — `DELETE /api/sessions/[id]/hosting` backs the badge panel's
 * PID stop and is the way out of a tool that no longer answers — so nothing here
 * touches processes directly. A TUI-owned session cannot be stopped from here; it
 * gets the same restart by aborting its turn instead.
 */

export type SessionRestartFailure = "no_session" | "stop_failed" | "tui_bridge" | "prompt_rejected";

export type SessionRestartOutcome =
  | { ok: true; via: "process" | "abort" }
  | { ok: false; reason: SessionRestartFailure; message?: string };

export interface SessionRestartDeps {
  /** Issue the hosting stop; defaults to `DELETE /api/sessions/[id]/hosting`. */
  stopHosting?(sessionId: string): Promise<Response>;
  /** Abort the current turn (the TUI-owned fallback, and what the page's own Stop sends). */
  abort?(sessionId: string): Promise<unknown>;
  /** Send the recovery prompt; the caller opens the event stream first. */
  prompt?(sessionId: string, message: string): Promise<unknown>;
}

async function defaultStopHosting(sessionId: string): Promise<Response> {
  return fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/hosting`), { method: "DELETE" });
}

/** The hosting route's refusal: `{ ok: false, error, code }`. */
async function readFailure(response: Response): Promise<{ code: string; message?: string }> {
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return {
    code: typeof body?.code === "string" ? body.code : "",
    ...(typeof body?.error === "string" ? { message: body.error } : {}),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stop the session's live process (history kept) and resume it with `recoveryMessage`.
 *
 * Branching: an alive process is stopped and the next prompt reopens the session;
 * `not_alive` just prompts (the session was already cold); `tui_bridge` aborts the
 * turn instead, since the terminal owns that process. Nothing retries on its own —
 * the caller shows the failure and lets the user press again.
 */
export async function restartStuckSession(
  sessionId: string,
  recoveryMessage: string,
  deps: SessionRestartDeps = {},
): Promise<SessionRestartOutcome> {
  if (!sessionId) return { ok: false, reason: "no_session" };

  const stopHosting = deps.stopHosting ?? defaultStopHosting;
  let stoppedVia: "process" | "abort" = "process";
  let stopResponse: Response;
  try {
    stopResponse = await stopHosting(sessionId);
  } catch (error) {
    return { ok: false, reason: "stop_failed", message: errorText(error) };
  }

  if (!stopResponse.ok) {
    const failure = await readFailure(stopResponse);
    if (failure.code === "not_alive") {
      // Nothing live to stop (the run may have been reaped already): resuming is all that is left.
    } else if (failure.code === "tui_bridge") {
      stoppedVia = "abort";
      if (!deps.abort) {
        return { ok: false, reason: "tui_bridge", message: failure.message };
      }
      try {
        await deps.abort(sessionId);
      } catch (error) {
        return { ok: false, reason: "tui_bridge", message: errorText(error) };
      }
    } else {
      return { ok: false, reason: "stop_failed", message: failure.message ?? `HTTP ${stopResponse.status}` };
    }
  }

  if (!deps.prompt) return { ok: false, reason: "prompt_rejected", message: "no prompt sender" };
  try {
    await deps.prompt(sessionId, recoveryMessage);
  } catch (error) {
    return { ok: false, reason: "prompt_rejected", message: errorText(error) };
  }
  return { ok: true, via: stoppedVia };
}