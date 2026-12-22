/**
 * toast — the extension's one entry point to the host's unified toast queue.
 *
 * Since 2026-12-22 the host owns the renderer (`pi-web.toast`: the top-right
 * queue with tone icons, an optional detail/note, a countdown bar and action
 * buttons). This module only forwards to it: the old in-extension ToastHost is
 * gone, so every surface of the app shows the same toast design.
 *
 * A host without the service gets a console line instead of a silent loss.
 */
import { getCtx } from "./host-shim";

export type ToastTone = "success" | "error" | "warn" | "info";

/** One button on a toast (Undo, View…). The toast closes before it runs. */
export interface ToastAction {
  id: string;
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  /** Auto-dismiss delay in ms; 0 keeps it until dismissed via ✕. */
  ms?: number;
  /** Second line: the session name (or the error's cause). */
  detail?: string;
  /** Optional third line: a muted aside. */
  note?: string;
  /** Success / error / plain notice: picks the icon and the status color. */
  tone?: ToastTone;
  /** Optional action buttons, rendered before the ✕. */
  actions?: ToastAction[];
}

type HostToastService = {
  show?: (text: string, opts?: ToastOptions) => unknown;
};

function hostToast(): HostToastService | undefined {
  try {
    const ctx = getCtx() as { getExtService?: (key: string) => unknown } | null;
    return ctx?.getExtService?.("pi-web.toast") as HostToastService | undefined;
  } catch {
    return undefined;
  }
}

/**
 * Show a notice through the host's unified queue. The second argument is
 * backward compatible: a number = the duration in ms; an object = the
 * structured { ms, detail, note, tone, actions } toast.
 */
export function showToast(text: string, opts?: number | ToastOptions): void {
  const o = typeof opts === "number" ? { ms: opts } : opts;
  const host = hostToast();
  if (host?.show) {
    try {
      host.show(text, o);
      return;
    } catch {
      /* fall through to the console */
    }
  }
  if (typeof console !== "undefined") console.info("[toast]", text, o ?? "");
}
