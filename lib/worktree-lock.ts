/**
 * Repository-wide write queue for worktree mutations (merge / cleanup / remove).
 *
 * One promise chain per repository root, kept on globalThis so a hot reload
 * does not drop a pending queue. Callers run their whole critical section
 * inside `fn`; a rejected section does not poison the queue for the next one.
 */
export function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const queues = (globalThis.__piWorktreeCleanupQueues ??= new Map<string, Promise<unknown>>());
  const previous = queues.get(repoRoot) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  const settled = next.catch(() => undefined);
  queues.set(repoRoot, settled);
  void settled.then(() => {
    if (queues.get(repoRoot) === settled) queues.delete(repoRoot);
  });
  return next;
}

declare global {
  var __piWorktreeCleanupQueues: Map<string, Promise<unknown>> | undefined;
}
