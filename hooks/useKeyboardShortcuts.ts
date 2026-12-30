"use client";

import { useEffect, useRef } from "react";
import { installCoreKeybindings } from "../lib/ext/keybindings-core.ts";
import { registerRuntimeKeybinding } from "../lib/ext/keybindings-runtime.ts";
import { apiUrl } from "@/lib/base-path";
import { interruptKeySpec, isInterruptKey, setInterruptKeys } from "@/lib/interrupt-key";
import { cancelStopConfirm, isStopConfirmArmed, pressStopKey } from "../lib/stop-confirm.ts";

// ---------------------------------------------------------------------------
// Module-level registry — ChatWindow registers the abort handler here so that
// the Escape action in the keybinding registry can call it without
// prop-drilling.
// ---------------------------------------------------------------------------
let globalAbortHandler: (() => void) | null = null;

/**
 * Register (or clear) the abort handler for the global Esc shortcut.
 * Call this from ChatWindow whenever agentRunning or handleAbort changes.
 */
export function registerAbortHandler(handler: (() => void) | null): void {
  globalAbortHandler = handler;
}

/**
 * The body of the `core.agent.stop` action: stops the running agent unless the
 * key belongs to something else. `isInterruptKey()` accepts Esc or the keys
 * pi's `app.interrupt` names (`lib/interrupt-key.ts`). Typed into a textarea or
 * input, it is that field's (ChatInput has its own Esc logic). Marked handled
 * already (`defaultPrevented`), it was something nearer's: Settings, a menu or
 * a viewer that closed on it. Those listen on `document` or below and run before
 * the registry's window listener, and closing them must not stop a run as well.
 * With the double-press confirm on (Settings > Chat), the first press opens the
 * confirm window instead of stopping; a second press inside it stops.
 * Returns whether it stopped the agent.
 */
export function handleGlobalEscape(event: KeyboardEvent): boolean {
  // A non-stop key closes the double-press stop window. Only stop keys reach
  // here through the registry, but the guard keeps the rule in one place.
  if (isStopConfirmArmed() && !isInterruptKey(event)) cancelStopConfirm();
  if (event.defaultPrevented || !globalAbortHandler || !isInterruptKey(event)) return false;

  const tag = (event.target as HTMLElement | null)?.tagName;
  // Let textarea/input handle Esc internally (ChatInput menus / stop).
  if (tag === "TEXTAREA" || tag === "INPUT") return false;

  event.preventDefault();
  if (!pressStopKey()) return true;
  globalAbortHandler();
  return true;
}

/** The shortcut below, as the tooltip of the sidebar's New button names it. */
export const NEW_SESSION_SHORTCUT = "Ctrl+Alt+N";

/** The same stop, for a run without an event (the manager, a chord timeout). */
export function stopRunningAgent(): boolean {
  if (!globalAbortHandler) return false;
  globalAbortHandler();
  return true;
}

/**
 * Whether a keydown is the Ctrl+Alt+N "new session" shortcut.
 *
 * Kept as the reference implementation its tests pin: the registry's matcher
 * reproduces both platform rules (macOS reports Option+N as a dead key, so the
 * physical key decides; Windows reports AltGr as Ctrl+Alt, where a character
 * typed by the layout is the user's text and never a shortcut).
 */
export function isNewSessionShortcut(event: {
  key: string;
  code?: string | null;
  ctrlKey: boolean;
  altKey: boolean;
}): boolean {
  if (!event.ctrlKey || !event.altKey) return false;
  if (event.key.toLowerCase() === "n") return true;
  return event.key === "Dead" && event.code === "KeyN";
}

// ---------------------------------------------------------------------------
// Hook: install the host half of the shortcut registry
// ---------------------------------------------------------------------------

interface HostKeybindingCapabilities {
  /** Opens the composer's model dropdown (`composer.openModelSelector`). */
  openModelSelector?: () => boolean;
  /** Focuses the composer (`composer.focus`). */
  focusComposer?: () => boolean;
  /** Compacts the current session's context (`composer.compact`). */
  compactSession?: () => boolean;
  /** Toggles the session sidebar (`core.sidebar.toggle`). */
  toggleSidebar?: () => boolean;
  /** Toggles the right panel (`core.rightPanel.toggle`). */
  toggleRightPanel?: () => boolean;
  /** Opens or focuses a terminal tab (`core.terminal.open`). */
  openTerminal?: () => boolean;
  /** Opens Settings (`core.settings.open`). */
  openSettings?: () => boolean;
  /** Opens the app center (`core.appCenter.open`). */
  openAppCenter?: () => boolean;
}

interface UseGlobalKeyboardShortcutsOptions extends HostKeybindingCapabilities {
  /** Called when `core.session.new` runs. Receives the current cwd. */
  onNewSession?: (cwd: string) => void;
  /** The currently selected project directory (sidebar cwd). */
  activeCwd?: string | null;
  /** Materializes an extension before its binding runs (the client loader's `ensureMaterialized`). */
  ensureExtension?: (id: string) => unknown;
}

/**
 * Registers the host's actions and default bindings with the shortcut registry
 * and installs its single window listener. The keys pi's `app.interrupt` names
 * stop the run too: they join the registry as runtime `core.agent.stop` bindings.
 *
 * The shortcuts themselves live in the registry (`Esc` → `core.agent.stop`,
 * `Ctrl+Alt+N` → `core.session.new`; extension manifests contribute the rest),
 * so this hook only wires the host: it no longer adds a keydown listener of its
 * own. Capabilities arrive through a ref, so a re-render does not re-register
 * them; the effect re-runs only when the active project or the new-session
 * callback changes.
 */
export function useGlobalKeyboardShortcuts(options: UseGlobalKeyboardShortcutsOptions): void {
  const { onNewSession, activeCwd, ensureExtension } = options;
  const capsRef = useRef<HostKeybindingCapabilities>({
    openModelSelector: options.openModelSelector,
    focusComposer: options.focusComposer,
    compactSession: options.compactSession,
    toggleSidebar: options.toggleSidebar,
    toggleRightPanel: options.toggleRightPanel,
    openTerminal: options.openTerminal,
    openSettings: options.openSettings,
    openAppCenter: options.openAppCenter,
  });
  capsRef.current = {
    openModelSelector: options.openModelSelector,
    focusComposer: options.focusComposer,
    compactSession: options.compactSession,
    toggleSidebar: options.toggleSidebar,
    toggleRightPanel: options.toggleRightPanel,
    openTerminal: options.openTerminal,
    openSettings: options.openSettings,
    openAppCenter: options.openAppCenter,
  };

  // Until this answers, and when it cannot, Esc stops the agent, pi's default.
  useEffect(() => {
    let cancelled = false;
    const disposers: Array<() => void> = [];
    fetch(apiUrl("/api/keybindings"))
      .then((response) => response.ok ? response.json() : null)
      .then((data: { interrupt?: string[] } | null) => {
        if (cancelled || !Array.isArray(data?.interrupt)) return;
        setInterruptKeys(data.interrupt);
        for (const id of data.interrupt) {
          const key = interruptKeySpec(id);
          if (!key) continue;
          disposers.push(registerRuntimeKeybinding("pi-interrupt", { command: "core.agent.stop", key, when: "!textInputFocus" }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      for (const dispose of disposers) dispose();
    };
  }, []);

  useEffect(() => {
    if (!onNewSession) return;
    return installCoreKeybindings({
      stopAgent: (event) => (event ? handleGlobalEscape(event) : stopRunningAgent()),
      newSession: () => {
        if (!activeCwd) return false;
        onNewSession(activeCwd);
        return true;
      },
      openModelSelector: () => capsRef.current.openModelSelector?.() ?? false,
      focusComposer: () => capsRef.current.focusComposer?.() ?? false,
      compactSession: () => capsRef.current.compactSession?.() ?? false,
      toggleSidebar: () => capsRef.current.toggleSidebar?.() ?? false,
      toggleRightPanel: () => capsRef.current.toggleRightPanel?.() ?? false,
      openTerminal: () => capsRef.current.openTerminal?.() ?? false,
      openSettings: () => capsRef.current.openSettings?.() ?? false,
      openAppCenter: () => capsRef.current.openAppCenter?.() ?? false,
    }, { ensureExtension });
  }, [activeCwd, onNewSession, ensureExtension]);
}