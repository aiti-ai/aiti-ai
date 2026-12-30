import { useSyncExternalStore } from "react";
import {
  nextTerminalThemePreference,
  parseTerminalThemePreference,
  TERMINAL_THEME_DEFAULT,
  TERMINAL_THEME_EVENT,
  TERMINAL_THEME_STORAGE_KEY,
  type TerminalTheme,
  type TerminalThemePreference,
} from "@/lib/terminal-theme";
import { useTheme } from "./useTheme.ts";

function readStoredPreference(): TerminalThemePreference {
  try {
    return parseTerminalThemePreference(window.localStorage.getItem(TERMINAL_THEME_STORAGE_KEY));
  } catch {
    return TERMINAL_THEME_DEFAULT;
  }
}

let preference: TerminalThemePreference | null = null;
const listeners = new Set<() => void>();

function getSnapshot(): TerminalThemePreference {
  if (preference === null) preference = readStoredPreference();
  return preference;
}

function notify(): void {
  listeners.forEach((listener) => listener());
}

// Another tab chose; `key` is null when that tab cleared its storage.
function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== TERMINAL_THEME_STORAGE_KEY) return;
  syncFromStorage();
}

// The same document chose (an extension's terminal surface writes the key, then
// fires the event; `storage` never fires for a write this document made).
function syncFromStorage(): void {
  const next = readStoredPreference();
  if (next === preference) return;
  preference = next;
  notify();
}

function onLocalChange(): void {
  syncFromStorage();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener("storage", onStorage);
    window.addEventListener(TERMINAL_THEME_EVENT, onLocalChange);
    // Nobody listened for another tab's choice meanwhile.
    preference = readStoredPreference();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(TERMINAL_THEME_EVENT, onLocalChange);
    }
  };
}

export function setTerminalTheme(next: TerminalThemePreference): void {
  if (next === getSnapshot()) return;
  preference = next;
  try {
    window.localStorage.setItem(TERMINAL_THEME_STORAGE_KEY, next);
  } catch {
    // Applies in memory even if the browser cannot save it.
  }
  notify();
  try {
    window.dispatchEvent(new CustomEvent(TERMINAL_THEME_EVENT, { detail: next }));
  } catch {
    // A browser without CustomEvent keeps the in-document listeners stale until a reload.
  }
}

/**
 * Every open terminal shares one choice, kept per browser. "auto" takes the
 * light or dark of the app's own theme, which follows the system unless the
 * user picked one, so a dark app on a light system keeps a dark terminal.
 */
export function useTerminalTheme(): {
  preference: TerminalThemePreference;
  theme: TerminalTheme;
  nextPreference: TerminalThemePreference;
} {
  const stored = useSyncExternalStore(subscribe, getSnapshot, () => TERMINAL_THEME_DEFAULT);
  const { isDark } = useTheme();
  return {
    preference: stored,
    theme: stored === "auto" ? (isDark ? "dark" : "light") : stored,
    nextPreference: nextTerminalThemePreference(stored),
  };
}
