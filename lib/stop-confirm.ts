// Double-press confirm for the stop key (`isInterruptKey()`, Esc by default):
// the first press opens a short window with a hint above the composer, a second
// press inside it stops the run; any other key press, or the window expiring,
// disarms it. On by default; Settings > Chat switches back to the
// single-press stop. Both stop surfaces share this store: the composer's
// keydown (ChatInput) and the global shortcut (useKeyboardShortcuts).

export type StopConfirmMode = "double" | "single";

const STORAGE_KEY = "pi-stop-confirm";

/** How long the confirm window stays open after the first press of the stop key. */
export const STOP_CONFIRM_WINDOW_MS = 2000;

// ---------------------------------------------------------------------------
// The mode (Settings > Chat)
// ---------------------------------------------------------------------------

const modeListeners = new Set<() => void>();
// The last mode this page set, kept for when storage is unavailable (blocked
// localStorage, or no window at all — tests): the choice still applies here.
let memoryMode: StopConfirmMode | null = null;

export function subscribeStopConfirmMode(listener: () => void): () => void {
  modeListeners.add(listener);
  return () => { modeListeners.delete(listener); };
}

export function getStopConfirmMode(): StopConfirmMode {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "single" || stored === "double") return stored;
  } catch {
    // No storage (or no window): the page's own choice below still stands.
  }
  return memoryMode ?? "double";
}

export function setStopConfirmMode(mode: StopConfirmMode): void {
  memoryMode = mode;
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Nothing was saved, so there is no change to announce across tabs.
  }
  modeListeners.forEach((listener) => listener());
}

// ---------------------------------------------------------------------------
// The armed window
// ---------------------------------------------------------------------------

let armed = false;
let timer: ReturnType<typeof setTimeout> | null = null;
const armedListeners = new Set<() => void>();

function notifyArmed(): void {
  armedListeners.forEach((listener) => listener());
}

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

/** Whether the confirm window is open right now (the composer hint shows). */
export function isStopConfirmArmed(): boolean {
  return armed;
}

export function subscribeStopConfirmArmed(listener: () => void): () => void {
  armedListeners.add(listener);
  return () => { armedListeners.delete(listener); };
}

/** A stop key press: `true` stops the run now, `false` opened the confirm window. */
export function pressStopKey(): boolean {
  if (getStopConfirmMode() === "single") return true;
  if (armed) {
    cancelStopConfirm();
    return true;
  }
  armed = true;
  notifyArmed();
  clearTimer();
  timer = setTimeout(() => {
    timer = null;
    armed = false;
    notifyArmed();
  }, STOP_CONFIRM_WINDOW_MS);
  return false;
}

/** Any other key press (or a run that ended) closes the confirm window. */
export function cancelStopConfirm(): void {
  clearTimer();
  if (!armed) return;
  armed = false;
  notifyArmed();
}
