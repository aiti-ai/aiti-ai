/**
 * Binding-change broadcast (plan §9.1): the three entry points (composer
 * button, session-info section, binding panel, commit-dialog buttons) stay in
 * sync through this window event. Topic `aiti-codehub.session-workitems` on the
 * event bus would add cross-tab sync; this document-level event covers the
 * same-tab consumers with zero polling.
 */
export const BINDING_CHANGE_EVENT = "aiti-codehub:session-workitems";

/** Fire-and-forget notification (all consumers re-read their binding). */
export function notifyBindingChanged(): void {
  try {
    window.dispatchEvent(new CustomEvent(BINDING_CHANGE_EVENT));
  } catch { /* very old hosts */ }
}
