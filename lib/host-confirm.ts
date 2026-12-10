/**
 * Host-level in-page confirmation (replaces `window.confirm` in the app shell).
 *
 * The host is a React tree, so this is a module store plus one mounted
 * `<HostConfirmDialog />` at the app root: any component can `await hostConfirm(...)`
 * without threading props through the tree. Requests are serialized — a newer
 * request settles the pending one as cancelled, so dialogs never stack.
 *
 * Extensions use `@aiti-ai/ext-shared/ui-dialogs` (framework-free DOM); this store
 * exists because the host does not depend on the extension shared package.
 */

export interface HostConfirmOptions {
  /** Short action name, shown as the dialog title. Defaults to a generic "please confirm". */
  title?: string;
  /** Question shown to the user (already translated). */
  message: string;
  /** Confirm button label; defaults to the shared "confirm" message. */
  confirmText?: string;
  /** Cancel button label; defaults to the shared "cancel" message. */
  cancelText?: string;
  /** Destructive action: warning icon and a red confirm button. */
  danger?: boolean;
}

export interface HostConfirmRequest extends HostConfirmOptions {
  /** Monotonic id so React re-renders even for identical options. */
  id: number;
}

interface PendingRequest extends HostConfirmRequest {
  resolve: (ok: boolean) => void;
}

let pending: PendingRequest | null = null;
let nextId = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Ask the user to confirm. Resolves false on cancel, Esc, backdrop click, or supersession. */
export function hostConfirm(options: HostConfirmOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const previous = pending;
    pending = { ...options, id: ++nextId, resolve };
    notify();
    previous?.resolve(false);
  });
}

/** Settle the pending request (no-op when nothing is open). */
export function settleHostConfirm(ok: boolean): void {
  const current = pending;
  if (!current) return;
  pending = null;
  notify();
  current.resolve(ok);
}

export function getHostConfirm(): HostConfirmRequest | null {
  return pending;
}

export function subscribeHostConfirm(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
