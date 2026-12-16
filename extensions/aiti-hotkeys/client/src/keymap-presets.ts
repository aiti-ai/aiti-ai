/**
 * keymap-presets — the shipped "keymap style" choices of the manager.
 *
 * The default manifest already binds both styles (an alias per action), so
 * "both" is the shipped state and needs no user layer at all. A style preset
 * is a user-layer document: for every action it keeps the style's chord and
 * writes a removal entry for the other one (the panel resolves the removals
 * host-side, because they depend on what the extension currently ships).
 *
 * Pure data + one mapping function, so `node --test` covers it without JSX.
 */

export type KeymapStyle = "both" | "vscode" | "idea";

export interface PresetAction {
  command: string;
  /** VS Code-style chord. */
  vscode: string;
  /** IntelliJ IDEA-style chord (the Firefox-safe alias where the IDE key is taken). */
  idea: string;
}

/**
 * Only the actions whose two styles differ. Shared chords (model selector,
 * compact, help, new session, stop) stay out: a preset should not churn keys
 * it does not change.
 */
export const PRESET_ACTIONS: PresetAction[] = [
  { command: "core.appCenter.open", vscode: "mod+shift+p", idea: "mod+shift+a" },
  { command: "core.sidebar.toggle", vscode: "mod+b", idea: "alt+1" },
  { command: "core.rightPanel.toggle", vscode: "mod+j", idea: "mod+alt+j" },
  { command: "core.terminal.open", vscode: "mod+`", idea: "alt+f12" },
  { command: "core.settings.open", vscode: "mod+,", idea: "mod+alt+s" },
  { command: "ext.aiti-hotkeys.manage", vscode: "mod+k mod+s", idea: "mod+alt+k" },
];

/**
 * The chords a style wants. `both` is the shipped default: an empty document
 * (applying it resets the style choices instead of adding a third layer).
 */
export function presetBindings(style: KeymapStyle): Array<{ command: string; key: string }> {
  if (style === "both") return [];
  return PRESET_ACTIONS.map((action) => ({
    command: action.command,
    key: style === "vscode" ? action.vscode : action.idea,
  }));
}
