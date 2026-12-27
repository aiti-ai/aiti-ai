/**
 * The "draft mode" switch: an ExtMan-managed feature (declared in index.ts) that
 * decides whether the implicit New-session action opens the pad by default.
 * Explicit pad opens, auto-show and every send/restore action ignore it.
 */
import { apiUrl, getFeatures, onFeatureChange } from "./host-shim";

export const DRAFT_MODE_FEATURE = "draftMode";
const SELF_ID = "aiti-session-draft";

/** Effective state; an unknown/undeclared feature counts as enabled (host semantics). */
export function isDraftModeEnabled(): boolean {
  return getFeatures()[DRAFT_MODE_FEATURE] !== false;
}

export function subscribeDraftMode(cb: () => void): () => void {
  return onFeatureChange(cb);
}

/**
 * Write through ExtMan's ops API (features have no client-side setter).
 * Resolves false when ExtMan is absent or the write failed.
 */
export async function setDraftMode(enabled: boolean): Promise<boolean> {
  try {
    const response = await fetch(apiUrl("/api/extensions/aiti-extman/ops"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set-feature", id: SELF_ID, featureId: DRAFT_MODE_FEATURE, enabled }),
    });
    if (!response.ok) return false;
    // Same broadcast the ExtMan client sends after set-feature: the host patches the
    // shared feature store, so every consumer (this pad, app center, …) updates in place.
    try {
      window.dispatchEvent(new CustomEvent("pi-web:ext-features-changed", {
        detail: { extId: SELF_ID, featureId: DRAFT_MODE_FEATURE, enabled },
      }));
    } catch { /* custom events unavailable: the next manifest fetch still carries it */ }
    return true;
  } catch {
    return false;
  }
}
