/**
 * Session-file ownership probes shared by the host UI and the auto-name route.
 *
 * Background (field report): "Generate name" on a session hosted by the core's own
 * provider backend answered "this session is owned by the terminal (TUI), name it
 * manually" — a false positive. `GET /api/sessions/<id>/state` answers
 * `bridged: true` for EVERY live wrapper (detached spawn wrappers included), but
 * only the TUI attach backend owns the file through the single-writer bridge.
 * Provider-owned sessions are named fine by `POST /auto-name`
 * (lib/session-auto-name.ts needs no local runtime), and the TUI bridge is named
 * the same way through its attach handle (get_messages / set_session_name); only
 * an unreachable bridge keeps the 409 and the manual-rename downgrade.
 *
 * The extension-side twin lives in
 * extensions/session-manager/client/src/session-owner.pure.ts (extensions cannot
 * import host lib) — keep both in sync.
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
 * `bridged: true` alone is not enough: provider-owned spawn wrappers
 * (`backendSource: "aiti-pi-agent/spawn"`) report it too and are nameable without
 * a local runtime. An unknown backend (older host without `backendSource`) keeps
 * the conservative answer — the auto-name route's bridge fallback answers 409
 * anyway. Diagnostic probe: auto-name now attempts the TUI bridge first, so this
 * is not a gate.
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
