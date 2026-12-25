/**
 * Auto-follow decision for the draft pad: when a parked draft first appears,
 * should the pad surface itself?
 *
 * Small screens (the same ≤640px breakpoint aiti-float uses for
 * data-ext-float-full) never auto-open: the pad is full-screen there and would
 * cover the session the user just opened. Manual opens are unaffected.
 */

export const SMALL_SCREEN_QUERY = "(max-width: 640px)";

/** Imperative breakpoint read; `matches` is injectable for tests. */
export function isSmallScreen(matches?: (query: string) => boolean): boolean {
  if (matches) return matches(SMALL_SCREEN_QUERY);
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(SMALL_SCREEN_QUERY).matches;
}

export interface AutoShowInput {
  /** A draft exists now. */
  hasDraft: boolean;
  /** A draft existed on the previous render (only a new one follows). */
  hadDraft: boolean;
  /** The user explicitly minimized the pad. */
  minimized: boolean;
  /** Current float/dock presence ("closed" opens). */
  present: string;
  /** Viewport is at/below the mobile breakpoint. */
  smallScreen: boolean;
}

export function shouldAutoShowPad(input: AutoShowInput): boolean {
  if (!input.hasDraft || input.hadDraft || input.minimized || input.smallScreen) return false;
  return input.present === "closed";
}

/**
 * Whether the implicit New-session action should open the pad. Small screens
 * always skip it: there the pad is full-screen and would swallow the New button,
 * so New goes straight to the normal new-session page. Explicit pad opens ignore
 * this check.
 */
export function shouldOpenPadOnNew(input: { draftMode: boolean; smallScreen: boolean }): boolean {
  return input.draftMode && !input.smallScreen;
}
