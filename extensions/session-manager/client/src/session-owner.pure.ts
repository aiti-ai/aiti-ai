/**
 * session-owner · "who owns this session file" probes (pure, zero DOM).
 *
 * Background (field report): "Generate name" on a running session answered "this
 * session is owned by the terminal (TUI), name it manually" — a false positive.
 * `GET /api/sessions/<id>/state` answers `bridged: true` for EVERY live wrapper,
 * the core's own provider-owned spawn wrappers (`backendSource:
 * "aiti-pi-agent/spawn"`) included. Those sessions are named fine by
 * `POST /auto-name` (the provider-owned path needs no local runtime and writes
 * through the live handle), and the TUI attach backend is named the same way
 * through its bridge handle (get_messages / set_session_name) — only an
 * unreachable bridge degrades to a manual rename.
 *
 * Host-side twin: lib/session-owner.ts (extensions cannot import host lib) — keep
 * both in sync.
 */

/** Provider type of the TUI bridge attach backend (extensions/aiti-attach-agent). */
export const TUI_ATTACH_BACKEND = "aiti-attach-agent/attach";

/** Error code the auto-name route answers when the TUI bridge claims the file. */
export const SESSION_BRIDGED_CODE = "session_bridged";

/** Shape of a `GET /api/sessions/<id>/state` body that matters for ownership. */
export interface SessionStateProbe {
  bridged?: boolean;
  backendSource?: string;
  state?: { backendSource?: string } | null;
  /** Present on 409 bodies from `GET /api/sessions/<id>` (bridge held by another instance). */
  code?: string;
}

/**
 * Whether the TUI attach bridge owns this file, judged from a
 * `GET /api/sessions/<id>/state` body.
 *
 * `bridged: true` alone is not enough (see the module header). An unknown backend
 * (older host without `backendSource`) keeps the conservative answer — the
 * auto-name route's bridge fallback answers 409 anyway. Diagnostic probe:
 * auto-name now attempts the TUI bridge first, so this is not a gate.
 */
export function isTuiOwnedState(probe: SessionStateProbe | null | undefined): boolean {
  if (!probe) return false;
  if (probe.code === "session_bridged_unreachable") return true;
  if (probe.bridged !== true) return false;
  const backend = probe.backendSource ?? probe.state?.backendSource;
  return backend === undefined ? true : backend === TUI_ATTACH_BACKEND;
}

/**
 * Whether an `/auto-name` 409 body reports TUI ownership: current hosts carry
 * `code: "session_bridged"`, older ones only the message text
 * ("session bridged; auto-name skipped").
 */
export function isTuiOwnedAutoNameError(
  ok: boolean,
  body: { code?: string; error?: string } | null | undefined,
): boolean {
  if (ok || !body) return false;
  if (body.code === SESSION_BRIDGED_CODE) return true;
  return typeof body.error === "string" && /session bridged/i.test(body.error);
}
