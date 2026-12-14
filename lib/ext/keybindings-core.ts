/**
 * keybindings-core — the host's own actions and default bindings.
 *
 * The host's shortcuts are not special-cased: Escape and `Ctrl+Alt+N` are
 * ordinary `core` entries in the same registry as every extension's, so they
 * show up in the manager, can be rebound or disabled, and go through the same
 * matcher (including the macOS Option dead-key and Windows AltGr rules that
 * used to live in a private listener).
 *
 * The actions call into the host through `CoreKeybindingHost`, injected by
 * AppShell: this module stays free of React and of the extension loader so it
 * can be imported by tests.
 */

import { registerKeyAction } from "./actions.ts";
import { installKeybindingDispatcher, setKeybindingSources } from "./keybindings-runtime.ts";
import type { BindingDeclaration } from "./keybindings.ts";

/** What the host's own actions can do; supplied by AppShell. */
export interface CoreKeybindingHost {
  /** Stops the running agent; returns whether it did (the same guard the old listener had). */
  stopAgent(event?: KeyboardEvent): boolean;
  /** Starts a new session in the active project; false when there is none. */
  newSession(): boolean;
  /** Opens the composer's model dropdown. */
  openModelSelector?(): boolean;
  /** Focuses the composer. */
  focusComposer?(): boolean;
  /** Compacts the current session's context. */
  compactSession?(): boolean;
  /** Toggles the session sidebar. */
  toggleSidebar?(): boolean;
  /** Toggles the right panel (files, terminal, subagent tabs). */
  toggleRightPanel?(): boolean;
  /** Opens (or focuses) a terminal tab for the active project. */
  openTerminal?(): boolean;
  /** Opens Settings on the last section the user visited. */
  openSettings?(): boolean;
  /** Opens the app center (the command catalog). */
  openAppCenter?(): boolean;
}

/**
 * The host's default bindings. `core.agent.stop` keeps the action's own guard
 * (`textInputFocus` is an extra, the action refuses inside fields anyway);
 * `core.session.new` is the Ctrl+Alt+N the sidebar's "+" always was.
 */
export const CORE_KEYBINDINGS: BindingDeclaration[] = [
  { command: "core.agent.stop", key: "escape", when: "!textInputFocus", title: "Stop the running agent" },
  { command: "core.session.new", key: "ctrl+alt+n", title: "New session" },
];

/** Registers the host's actions (idempotent: a re-run replaces them). */
export function registerCoreKeyActions(host: CoreKeybindingHost): () => void {
  const disposers = [
    registerKeyAction("core", {
      id: "core.agent.stop",
      title: "Stop the running agent",
      category: ["session"],
      run: ({ event }) => host.stopAgent(event),
    }),
    registerKeyAction("core", {
      id: "core.session.new",
      title: "New session",
      category: ["session"],
      run: () => host.newSession(),
    }),
    registerKeyAction("core", {
      id: "composer.openModelSelector",
      title: "Select model",
      category: ["composer"],
      run: () => host.openModelSelector?.() ?? false,
    }),
    registerKeyAction("core", {
      id: "composer.focus",
      title: "Focus the composer",
      category: ["composer"],
      run: () => host.focusComposer?.() ?? false,
    }),
    registerKeyAction("core", {
      id: "composer.compact",
      title: "Compact the context",
      category: ["composer"],
      run: () => host.compactSession?.() ?? false,
    }),
    registerKeyAction("core", {
      id: "core.sidebar.toggle",
      title: "Toggle the sidebar",
      category: ["ui"],
      run: () => host.toggleSidebar?.() ?? false,
    }),
    registerKeyAction("core", {
      id: "core.rightPanel.toggle",
      title: "Toggle the right panel",
      category: ["ui"],
      run: () => host.toggleRightPanel?.() ?? false,
    }),
    registerKeyAction("core", {
      id: "core.terminal.open",
      title: "Open a terminal",
      category: ["ui"],
      run: () => host.openTerminal?.() ?? false,
    }),
    registerKeyAction("core", {
      id: "core.settings.open",
      title: "Open settings",
      category: ["ui"],
      run: () => host.openSettings?.() ?? false,
    }),
    registerKeyAction("core", {
      id: "core.appCenter.open",
      title: "Open the app center",
      category: ["ui"],
      run: () => host.openAppCenter?.() ?? false,
    }),
  ];
  return () => {
    // Later registrations win; a stale disposer must not remove a newer action.
    for (const dispose of disposers) dispose();
  };
}

/**
 * Installs the host half of the registry: core actions, core bindings, the
 * dispatcher. Returns a disposer (AppShell's effect cleanup). Re-running it
 * (e.g. the active project changed) replaces the host object and keeps the
 * dispatcher installed exactly once.
 */
export function installCoreKeybindings(
  host: CoreKeybindingHost,
  options: { ensureExtension?: (id: string) => unknown } = {},
): () => void {
  const disposeActions = registerCoreKeyActions(host);
  setKeybindingSources({ core: CORE_KEYBINDINGS });
  const disposeDispatcher = installKeybindingDispatcher({ ensureExtension: options.ensureExtension });
  return () => {
    disposeDispatcher();
    disposeActions();
  };
}