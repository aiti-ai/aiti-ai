import { __setCtx, t } from "./host-shim";
import { HotkeysHelp, HotkeysPanel } from "./panel";
import { closePanel, openFloat } from "@aiti-ai/ext-shared/ext-float-dock-lite";

/** The panel's identity in the float dock (one instance, rememberable position). */
export const PANEL_KEY = "aiti-hotkeys:panel";
/** The cheat sheet: the bindings that would fire right now. */
export const HELP_KEY = "aiti-hotkeys:help";

export function openHotkeysPanel(): void {
  openFloat(PANEL_KEY);
}

export function closeHotkeysPanel(): void {
  closePanel(PANEL_KEY);
}

export function openHotkeysHelp(): void {
  openFloat(HELP_KEY);
}

export function closeHotkeysHelp(): void {
  closePanel(HELP_KEY);
}

/** The toolbar button: a keyboard glyph, host styling (32px, hover tint, no border). */
function ToolbarButton() {
  return (
    <button
      type="button"
      title={t("ui.open.title")}
      aria-label={t("ui.open.label")}
      onClick={openHotkeysPanel}
      style={{
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        width: 32, height: 32, padding: 0, background: "none",
        border: "none", borderRadius: 9, color: "var(--text-muted)", cursor: "pointer",
      }}
    >
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2" y="6" width="20" height="12" rx="3" />
        <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" />
      </svg>
    </button>
  );
}

/**
 * The manager's client half.
 *
 * The keyboard itself belongs to the host registry (`lib/ext/keybindings*`):
 * this bundle only reads the effective table, edits the user layer and asks the
 * host to save it. No keydown listener lives here — otherwise two dispatchers
 * would compete for the same keys.
 */
export default function register(ctx: Record<string, unknown>) {
  __setCtx(ctx);

  const registerItems = ctx.registerItems as
    | ((slot: string, items: Array<{ id: string; render?: () => unknown; meta?: Record<string, unknown>; feature?: string }>) => void)
    | undefined;

  registerItems?.("dialogs", [{
    id: "hotkeys-panel",
    render: () => HotkeysPanel(),
    meta: { open: openHotkeysPanel },
  }, {
    id: "hotkeys-help",
    render: () => HotkeysHelp(),
    meta: { open: openHotkeysHelp },
  }]);

  // The cheat sheet's own action: the manifest binds it to `?`, and a first
  // press materializes this bundle before the action exists (the registry does
  // that for an extension-owned binding).
  const actions = ctx.actions as { define?: (action: Record<string, unknown>) => unknown } | undefined;
  actions?.define?.({
    id: "ext.aiti-hotkeys.manage",
    title: "Keyboard shortcut settings",
    category: ["ui"],
    run: () => {
      openHotkeysPanel();
      return true;
    },
  });
  actions?.define?.({
    id: "ext.aiti-hotkeys.help",
    title: "Shortcut cheat sheet",
    category: ["ui"],
    run: () => {
      openHotkeysHelp();
      return true;
    },
  });

  // Entry points: the top-bar button and the App Center (the command catalog).
  // Deliberately NOT the sidebar's bottom row — that row already carries the
  // built-in quick actions and one more icon crowds it (user decision, 2026-12-11).
  registerItems?.("toolbar", [{
    id: "hotkeys-open",
    render: () => ToolbarButton(),
    meta: {
      icon: "icons/key-round.svg",
      label: "i18n:ui.open.label",
      title: "i18n:ui.open.title",
      onClick: openHotkeysPanel,
    },
  }]);

  registerItems?.("commands", [{
    id: "hotkeys-help",
    meta: {
      label: "i18n:ui.help.label",
      title: "i18n:ui.help.title",
      category: "ui",
      keywords: ["shortcuts", "hotkeys", "help", "?", "快捷键", "速查"],
      onClick: openHotkeysHelp,
    },
  }]);

  registerItems?.("commands", [{
    id: "hotkeys-open",
    meta: {
      label: "i18n:ui.open.label",
      title: "i18n:ui.open.title",
      category: "ui",
      keywords: ["hotkeys", "keyboard", "shortcuts", "快捷键", "键位", "键盘"],
      onClick: openHotkeysPanel,
    },
  }]);

  // Keep the label translation reachable for older hosts that log it.
  void t("ui.open.label");
}