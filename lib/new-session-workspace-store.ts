/**
 * Workspace candidates for the new-session draft pad.
 *
 * AppShell owns the list (recent projects + staged/current cwd, the same
 * `newSessionWorkspaceOptions` the welcome page's Workspace selector uses).
 * The draft-pad extension reads it through `pi-web.newSessionDraft`, so both
 * selectors always offer the same workspaces.
 */

export interface NewSessionWorkspaceOption {
  key: string;
  root: string;
}

let options: NewSessionWorkspaceOption[] = [];
const listeners = new Set<() => void>();

function sameOptions(a: readonly NewSessionWorkspaceOption[], b: readonly NewSessionWorkspaceOption[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].key !== b[i].key || a[i].root !== b[i].root) return false;
  }
  return true;
}

export function setNewSessionWorkspaceOptions(next: readonly NewSessionWorkspaceOption[]): void {
  if (sameOptions(options, next)) return;
  options = next.map((option) => ({ key: option.key, root: option.root }));
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* a subscriber must not break the store */ }
  }
}

export function getNewSessionWorkspaceOptions(): NewSessionWorkspaceOption[] {
  return options;
}

export function subscribeNewSessionWorkspaceOptions(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** Test-only: restore the empty state. */
export function resetNewSessionWorkspaceOptionsForTests(): void {
  options = [];
  listeners.clear();
}
