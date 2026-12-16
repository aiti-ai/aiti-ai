/**
 * aiti-cmd-log · when the chat card's estimate action appears.
 *
 * Pure (no host shims) so it is unit-testable: the action is offered only for a
 * RUNNING call whose wall-clock start is known and which has been running for at
 * least the long-command threshold used by the statistics.
 */
export function estimateActionVisible(opts: { running: boolean; startedAt?: number; elapsedMs: number; thresholdMs: number }): boolean {
  return opts.running && opts.startedAt !== undefined && opts.elapsedMs >= opts.thresholdMs;
}
