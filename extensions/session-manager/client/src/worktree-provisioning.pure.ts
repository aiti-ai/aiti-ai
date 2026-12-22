/** Pure helpers for the worktree provisioning overlay (no React, no host calls). */

export type ProvisioningState =
  | "queued"
  | "linking"
  | "copying"
  | "setup"
  | "ready"
  | "failed"
  | "cancelled"
  | "interrupted";

export function isTerminalProvisioningState(state: ProvisioningState): boolean {
  return state === "ready" || state === "failed" || state === "cancelled" || state === "interrupted";
}

/** Map an arbitrary browser locale to one of the overlay's three dictionaries. */
export function normalizeLocaleKey(locale: string): "en" | "zh-CN" | "zh-TW" {
  const value = locale.toLowerCase();
  if (value.startsWith("zh-tw") || value.startsWith("zh-hk") || value.startsWith("zh-hant")) return "zh-TW";
  if (value.startsWith("zh")) return "zh-CN";
  return "en";
}

export function shortHash(hash: string): string {
  return hash.length <= 12 ? hash : `${hash.slice(0, 8)}…${hash.slice(-4)}`;
}

/** Step index for the progress card: 0 create, 1 link, 2 copy, 3 setup, 4 done. */
export function provisioningStepIndex(state: ProvisioningState): number {
  switch (state) {
    case "queued": return 0;
    case "linking": return 1;
    case "copying": return 2;
    case "setup": return 3;
    case "ready": return 4;
    default: return 3;
  }
}
