/**
 * aiti-cmd-log · when the chat card's estimate action appears.
 *
 * Pure (no host shims) so it is unit-testable: the action is offered only for a
 * RUNNING call whose wall-clock start is known and which has been running for at
 * least ESTIMATE_ACTION_MIN_MS. Fixed on purpose: this is a quick way in, while
 * the statistics threshold (which runs count) stays configurable.
 */
export const ESTIMATE_ACTION_MIN_MS = 5_000;

export function estimateActionVisible(opts: { running: boolean; startedAt?: number; elapsedMs: number }): boolean {
  return opts.running && opts.startedAt !== undefined && opts.elapsedMs >= ESTIMATE_ACTION_MIN_MS;
}
