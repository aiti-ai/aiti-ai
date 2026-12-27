import { apiUrl } from "./base-path.ts";
// Client-side helper for POST /api/agent/[id].
//
// Every /api/agent/[id] route returns one of:
//   { success: true, data: <result> }
//   { error: string }              (non-2xx)
//
// Call sites previously repeated the same 5-line fetch block 13× in
// hooks/useAgentSession.ts. This helper collapses that down to one line.

import { SIGNED_OUT_CODE } from "./login-destination.ts";
import { missingCwdFromBody } from "./missing-cwd.ts";

export class AgentCommandError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly accepted?: boolean,
    /** The session's folder, when the refusal is that it no longer exists (#1422). */
    public readonly missingCwd?: string,
  ) {
    super(message);
    this.name = "AgentCommandError";
  }
}

/**
 * A command refused for an extension's error that pi's runner already reported as an
 * `extension_error` event (a `user_bash` handler that threw): the page shows that event's
 * notice, so the refusal adds none.
 */
export const EXTENSION_REPORTED_CODE = "extension_reported";

export function isPromptRejectedError(error: unknown): error is AgentCommandError {
  return error instanceof AgentCommandError
    && ((error.code === "prompt_rejected" && error.accepted === false)
      // Pi Web's own sign-in refusal answers before any route runs.
      || (error.status === 401 && error.code === SIGNED_OUT_CODE));
}

/** Bare status codes within the backend-restart window (nginx 502): add a "refresh" hint beyond
 *  them (users explicitly reported the missing guidance). Only applies to gateway errors without a
 *  JSON body; when the upstream app provides its own error field the semantics are unchanged. */
function backendDownHint(status: number): string {
  if (status === 502 || status === 503 || status === 504) return " (the backend may be restarting; refresh the page and retry shortly)";
  return "";
}

/** User-facing error message: transport failures (fetch throws TypeError — backend restarting and
 *  refusing connections / network down) get the refresh hint appended here; AgentCommandError's
 *  message already contains the hint on the bare gateway status code path and is returned as-is. */
export function describeAgentCommandError(error: unknown): string {
  if (error instanceof AgentCommandError) return error.message;
  return "Network request failed — the backend may be restarting; refresh the page and retry shortly";
}

/** Transport-level failure: fetch threw before any HTTP status ("TypeError: Failed to
 *  fetch" when the backend is restarting and refusing connections, Safari's "Load failed",
 *  Firefox's "NetworkError"), or one of the bare gateway statuses nginx serves during the
 *  same restart window. These are the errors a retry can fix once the backend is back;
 *  the chat's load recovery (manual retry button + event-driven auto-retry) keys off this. */
const TRANSPORT_LOAD_ERROR_RE = /failed to fetch|fetch failed|load failed|network ?error|networkerror|err_(connection|network|internet)|connection (refused|reset|closed)|\bhttp 5(02|03|04)\b/i;

export function isTransportLoadError(message: string | null | undefined): boolean {
  return Boolean(message && TRANSPORT_LOAD_ERROR_RE.test(message));
}

/**
 * GET /api/agent/[id] without the system prompt, for status reads: the usage read after each
 * reply and on every stream connect, the settle and reconcile polls. None of them shows the
 * prompt, and it is nearly all of the reply (context files, skills, tool notes: hundreds of KB
 * in a large project), fetched again after every model call (#1302).
 */
export function agentStatusUrl(sessionId: string): string {
  return apiUrl(`/api/agent/${encodeURIComponent(sessionId)}?systemPrompt=0`);
}

export async function sendAgentCommand<T = unknown>(
  sessionId: string,
  command: Record<string, unknown>,
  options?: { signal?: AbortSignal },
): Promise<T> {
  // Transport failures pass through untouched (existing contract: distinguishable from
  // HTTP semantic errors, see agent-client.test.mjs)
  const res = await fetch(apiUrl(`/api/agent/${encodeURIComponent(sessionId)}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command),
    signal: options?.signal,
  });
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    data?: T;
    error?: string;
    code?: string;
    accepted?: boolean;
  };
  if (!res.ok || body.error) {
    throw new AgentCommandError(
      body.error ?? `HTTP ${res.status}${backendDownHint(res.status)}`,
      res.status,
      body.code,
      body.accepted,
      missingCwdFromBody(body) ?? undefined,
    );
  }
  return body.data as T;
}
