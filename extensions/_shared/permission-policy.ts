/**
 * permission-policy (shared) — the parts of tool-authorization policy that more than one
 * backend extension needs, and nothing else.
 *
 * Scope discipline: this file holds ONLY the agent-agnostic decisions —
 *
 *   1. which option of a permission request is "allow" and which is "deny"
 *      (`pickPermissionOptions`),
 *   2. which mode counts as "stop asking" and which to prefer (`TRUST_MODE_PREFERENCE`,
 *      `chooseTrustMode`).
 *
 * Protocol serialization (`permissionSelectedLine` / `permissionCancelledLine`), feature
 * parsing (`normalizePolicy` / `normalizeAskTimeoutSec`), ask-info extraction and input
 * summarization stay in the owning extension: they are ACP-wire or feature-specific and
 * moving them here would make this module a dump rather than a contract.
 *
 * Option kinds follow the ACP vocabulary (allow_once / allow_always / reject_once /
 * reject_always) but matching is deliberately tolerant: qoder-class CLIs also send
 * `allow` / `deny` / vendor-prefixed kinds, and an unmatched option degrades into a
 * cancelled request (the CLI then auto-denies) — a silent no-op the user reads as a hang.
 */

export interface AcpPermissionOptionLike {
  kind?: unknown;
  /** Legacy vendor field (qoder-class CLIs) — checked as a fallback when `kind` is absent. */
  optionKind?: unknown;
  optionId?: unknown;
  name?: unknown;
}

export interface PickedPermissionOptions {
  allowAlways?: AcpPermissionOptionLike;
  allowOnce?: AcpPermissionOptionLike;
  /** Option used for an automatic/manual allow: allow_always first (remembers the choice). */
  allowOpt?: AcpPermissionOptionLike;
  rejectOnce?: AcpPermissionOptionLike;
  rejectAlways?: AcpPermissionOptionLike;
  /** Option used for a manual deny: reject_once first. */
  denyOpt?: AcpPermissionOptionLike;
}

/** Pick the allow/deny candidates out of a request's option table (order-independent). */
export function pickPermissionOptions(options: AcpPermissionOptionLike[]): PickedPermissionOptions {
  const list = Array.isArray(options) ? options.filter((o) => o && typeof o === "object") : [];
  const kindOf = (o: AcpPermissionOptionLike) => String(o.kind ?? o.optionKind ?? "");
  const exact = (kind: string) => list.find((o) => kindOf(o) === kind);
  const prefixed = (prefix: string) => list.find((o) => kindOf(o).startsWith(prefix));
  const allowAlways = exact("allow_always");
  const allowOnce = exact("allow_once");
  const rejectOnce = exact("reject_once");
  const rejectAlways = exact("reject_always");
  return {
    allowAlways,
    allowOnce,
    // Prefix fallback keeps non-standard kind tables working (an undefined allowOpt makes
    // an accept-all policy answer nothing at all).
    allowOpt: allowAlways ?? allowOnce ?? prefixed("allow"),
    rejectOnce,
    rejectAlways,
    denyOpt: rejectOnce ?? rejectAlways ?? prefixed("reject") ?? prefixed("deny"),
  };
}

/** no-ask mode preference by id (the first one the agent declares wins; none declared = do not switch). */
export const TRUST_MODE_PREFERENCE = ["bypassPermissions", "fullAccess", "yolo"] as const;

export function chooseTrustMode(availableModes: Array<{ id?: unknown }>): string | undefined {
  const ids = new Set(
    (Array.isArray(availableModes) ? availableModes : [])
      .map((m) => (m && typeof m === "object" ? m.id : undefined))
      .filter((v): v is string => typeof v === "string" && v.length > 0),
  );
  return TRUST_MODE_PREFERENCE.find((m) => ids.has(m));
}