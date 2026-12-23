/**
 * How long a dialog that just appeared ignores a dismissal. Its opening motion runs
 * 180 ms, and a tap or a back gesture already under way when it appeared can land
 * well after that. A dismissal is not a neutral "close": for a questionnaire it
 * settles the whole request as declined and the model stops and waits, so ignoring
 * one for a moment is cheaper than throwing away questions the person never read.
 * The dialog stays, and the next dismissal goes through.
 */
export const DIALOG_DISMISS_GRACE_MS = 600;

/** Whether a dismissal at `now` is still too early to be meant: the dialog opened at `openedAt`. */
export function withinDismissGrace(openedAt: number, now: number = Date.now()): boolean {
  return now - openedAt < DIALOG_DISMISS_GRACE_MS;
}
