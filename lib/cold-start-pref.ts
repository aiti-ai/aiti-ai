/**
 * Cold-session start veil preference (plan §5.2③).
 *
 * Default: show the veil. A user who prefers the old flow checks "type directly"
 * — the veil stays hidden and the first send starts the backend through the
 * existing write path. The toggle lives in the session-info panel, so it is
 * always reversible (even while the veil is hidden).
 */
export const COLD_DIRECT_PREF_KEY = "pi-web:cold-start-direct";
export const COLD_DIRECT_PREF_EVENT = "pi-web:cold-start-pref";

export function getColdDirectPref(): boolean {
  try {
    return globalThis.localStorage?.getItem(COLD_DIRECT_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

export function setColdDirectPref(value: boolean): void {
  try {
    if (value) globalThis.localStorage?.setItem(COLD_DIRECT_PREF_KEY, "1");
    else globalThis.localStorage?.removeItem(COLD_DIRECT_PREF_KEY);
  } catch {
    /* private mode / storage disabled — the in-memory state still applies */
  }
  try {
    globalThis.dispatchEvent?.(new CustomEvent(COLD_DIRECT_PREF_EVENT, { detail: { direct: value } }));
  } catch {
    /* non-browser test realm */
  }
}
