/**
 * Page-level unified toast service (pi-web.toast, 2026-09-13; structured tones 2026-12-22).
 *
 * Background: extensions used to build their own toasts (per-component state + setTimeout);
 * the host had no unified channel. This service lets the host (AppShell) own the top-right
 * toast queue, consumed by extensions via `ctx.getExtService("pi-web.toast")`'s
 * `show(text, opts?)` — the same "host provides, extensions consume" contract as
 * `pi-web.session`.
 *
 * Semantics:
 *   - show(text, { ms, detail?, note?, tone? }): enqueue one toast, returns an id;
 *   - a plain-text toast (no detail/note/tone) auto-dismisses after 3s — the legacy default,
 *     kept so existing callers keep their timing;
 *   - a structured toast (any of detail/note/tone) renders two or three lines with a tone
 *     icon and a visible countdown bar, and stays a little longer: 6s, or 10s for errors;
 *   - an explicit `ms` always wins; 0 means no auto-dismiss (close manually via ✕);
 *   - the queue supports multiple concurrent toasts (each with its own timer); the renderer
 *     can dismiss each individually via its ✕ and pause its countdown while hovered/focused
 *     (pause/resume below);
 *   - rendering and subscription belong to the host component HostToastHost (mounted by
 *     AppShell) — extensions only call show and never render.
 *
 * Registration: AppShell module top level `registerExtClientService("pi-web", "pi-web.toast", …)`
 * — earlier than any extension client materialize (module top-level side effects run before
 * the effect phase).
 */

export type HostToastTone = "success" | "error" | "warn" | "info";

/** One button on a toast (Undo, View, Retry…). A toast's action is one-shot: the
 *  toast is dismissed first, then the handler runs (same contract as the sidebar toast). */
export interface HostToastAction {
  id: string;
  label: string;
  onClick: () => void;
}

export interface HostToastOptions {
  /** Auto-dismiss delay in ms. 0 means no auto-dismiss (close manually via ✕). */
  ms?: number;
  /** Second line: the session name (or the error's cause), ellipsized when too long. */
  detail?: string;
  /** Optional third line: a muted aside (a grace-period note, skipped-children count), wraps to two lines. */
  note?: string;
  /** Success / error / plain notice: picks the icon and the status color. */
  tone?: HostToastTone;
  /** Optional action buttons, rendered before the ✕. */
  actions?: HostToastAction[];
}

export interface HostToastItem {
  id: number;
  text: string;
  ms: number;
  detail?: string;
  note?: string;
  tone?: HostToastTone;
  actions?: HostToastAction[];
  /** True when detail/note/tone/actions turned this toast into the structured (multi-line) layout. */
  structured?: boolean;
}

export interface HostToastService {
  /** Enqueue one toast; returns its id. */
  show(text: string, opts?: HostToastOptions): number;
  /** Remove the given toast immediately (used by the renderer's ✕ button). */
  dismiss(id: number): void;
  /** Stop the given toast's countdown (renderer: pointer entered / focus moved in). */
  pause(id: number): void;
  /** Resume the given toast's countdown from where it paused. */
  resume(id: number): void;
}

/** Legacy plain-text toasts keep the old default; structured ones stay long enough to read. */
const PLAIN_DEFAULT_MS = 3000;
const STRUCTURED_DEFAULT_MS = 6_000;
const STRUCTURED_ERROR_MS = 10_000;

interface ToastTimer {
  /** Epoch ms when the toast will fire (moving while running, fixed while paused). */
  deadline: number;
  timeout: ReturnType<typeof setTimeout> | null;
}

let toasts: HostToastItem[] = [];
const timers = new Map<number, ToastTimer>();
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of [...listeners]) {
    try { l(); } catch { /* subscriber errors must not break the loop */ }
  }
}

/** Current toast queue (renderer's useSyncExternalStore snapshot; returns the reference — a fresh array replaces it wholesale on change). */
export function getToasts(): HostToastItem[] {
  return toasts;
}

/** Subscribe to queue changes (add/remove); returns an unsubscribe function. */
export function subscribeToasts(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function clearTimer(id: number): void {
  const timer = timers.get(id);
  if (timer?.timeout) clearTimeout(timer.timeout);
  timers.delete(id);
}

/** Remove the given toast (harmless when it does not exist). */
export function dismissToast(id: number): void {
  if (!toasts.some((t) => t.id === id)) return;
  clearTimer(id);
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

function startTimer(id: number, ms: number): void {
  if (ms <= 0) return;
  const timer: ToastTimer = { deadline: Date.now() + ms, timeout: null };
  timers.set(id, timer);
  timer.timeout = setTimeout(() => dismissToast(id), ms);
}

/** Stop the given toast's countdown; a later `resume` restarts it in full
 *  (the same semantics as the sidebar's toast: hovering repeatedly keeps it
 *  around, and its countdown bar restarts visibly with the timer). */
export function pauseToast(id: number): void {
  const timer = timers.get(id);
  if (!timer || timer.timeout === null) return;
  clearTimeout(timer.timeout);
  timer.timeout = null;
}

/** Restart the given toast's countdown from its full duration. */
export function resumeToast(id: number): void {
  const timer = timers.get(id);
  if (!timer || timer.timeout !== null) return;
  const ms = toasts.find((t) => t.id === id)?.ms ?? 0;
  if (ms <= 0) return;
  timer.deadline = Date.now() + ms;
  timer.timeout = setTimeout(() => dismissToast(id), ms);
}

/** ctx service implementation (registered by AppShell under the key `pi-web.toast`). */
export const piWebToastService: HostToastService = {
  show(text, opts) {
    const structured = opts?.detail !== undefined || opts?.note !== undefined || opts?.tone !== undefined
      || (opts?.actions?.length ?? 0) > 0;
    const ms = opts?.ms ?? (structured ? (opts?.tone === "error" ? STRUCTURED_ERROR_MS : STRUCTURED_DEFAULT_MS) : PLAIN_DEFAULT_MS);
    const id = nextId++;
    toasts = [...toasts, {
      id, text, ms,
      ...(opts?.detail !== undefined ? { detail: opts.detail } : {}),
      ...(opts?.note !== undefined ? { note: opts.note } : {}),
      ...(opts?.tone !== undefined ? { tone: opts.tone } : {}),
      ...(opts?.actions?.length ? { actions: opts.actions } : {}),
      ...(structured ? { structured: true } : {}),
    }];
    emit();
    startTimer(id, ms);
    return id;
  },
  dismiss: dismissToast,
  pause: pauseToast,
  resume: resumeToast,
};
