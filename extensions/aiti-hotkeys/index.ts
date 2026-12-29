/**
 * aiti-hotkeys — the default keymap pack and its manager.
 *
 * The shortcuts are declared in `package.json` under `piWeb.keybindings` (the
 * declarative route the host reads before any bundle is fetched) and the host's
 * shortcut registry dispatches them. This entry adds what a manifest cannot: the
 * manager panel, opened from the toolbar or the command catalog, and the
 * per-key titles.
 *
 * Disabling the extension removes the default keys and the editor together; the
 * user's own overrides live in the host's binding file and come back with it.
 */
export default {
  id: "aiti-hotkeys",
  name: "Keyboard Shortcuts",
  icon: "icons/key-round.svg",
  // Group every card this extension contributes (the manager from the toolbar
  // slot, the cheat sheet from the command slot) and widen the app-center search:
  // the composer's smart input searches these, so the English words must reach it
  // even when the UI locale renders the labels in Chinese.
  category: "ui",
  keywords: ["keyboard", "shortcuts", "hotkeys", "keys", "rebind", "快捷键", "键位", "键盘", "速查", "改键"],
  client: "dist/aiti-hotkeys.mjs",
  ui: {
    clientImmediately: false,
    // Static entries so the lazy client keeps its toolbar button and App Center command
    // cards before materialization (clicks go through the static click forwarder →
    // registered meta.onClick). Keybinding actions (ext.aiti-hotkeys.*) also materialize
    // the owner on first press via the host dispatcher's ensureOwner path.
    toolbar: [{
      id: "hotkeys-open",
      label: "i18n:ui.open.label",
      title: "i18n:ui.open.title",
      icon: "icons/key-round.svg",
    }],
    commands: [
      {
        id: "hotkeys-open",
        label: "i18n:ui.open.label",
        title: "i18n:ui.open.title",
        icon: "icons/key-round.svg",
        keywords: ["hotkeys", "keyboard", "shortcuts"],
      },
      {
        id: "hotkeys-help",
        label: "i18n:ui.help.label",
        title: "i18n:ui.help.title",
        keywords: ["shortcuts", "hotkeys", "help"],
      },
    ],
    i18n: {
      en: {
        "kb.openModelSelector": "Select model",
        "kb.help": "Shortcut cheat sheet (?)",
        "kb.compactContext": "Compact the context",
        "kb.appCenter": "Open the app center",
        "kb.sidebar": "Toggle the sidebar",
        "kb.rightPanel": "Toggle the right panel",
        "kb.terminal": "Open a terminal",
        "kb.settings": "Open settings",
        "kb.hotkeysManager": "Keyboard shortcut settings",
        "kb.focusComposer": "Focus the input box",
        "ui.help.label": "Shortcut cheat sheet",
        "ui.help.title": "Every shortcut that works right now",
        "ui.open.label": "Keyboard shortcuts",
        "ui.open.title": "Shortcut registry: rebind, disable and inspect every action",
      },
      "zh-CN": {
        "kb.openModelSelector": "选择模型",
        "kb.help": "快捷键速查（?）",
        "kb.compactContext": "压缩上下文",
        "kb.appCenter": "打开应用中心",
        "kb.sidebar": "开合侧栏",
        "kb.rightPanel": "开合右侧面板",
        "kb.terminal": "打开终端",
        "kb.settings": "打开设置",
        "kb.hotkeysManager": "快捷键管理",
        "kb.focusComposer": "聚焦输入框",
        "ui.help.label": "快捷键速查",
        "ui.help.title": "当前可用的全部快捷键",
        "ui.open.label": "快捷键",
        "ui.open.title": "快捷键注册表：改键、停用、查看每个动作的键位",
      },
    },
  },
};