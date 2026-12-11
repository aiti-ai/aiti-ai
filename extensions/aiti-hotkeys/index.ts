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
  client: "dist/aiti-hotkeys.mjs",
  ui: {
    i18n: {
      en: {
        "kb.openModelSelector": "Select model",
        "kb.help": "Shortcut cheat sheet (?)",
        "kb.compactContext": "Compact the context",
        "ui.help.label": "Shortcut cheat sheet",
        "ui.help.title": "Every shortcut that works right now",
        "ui.open.label": "Keyboard shortcuts",
        "ui.open.title": "Shortcut registry: rebind, disable and inspect every action",
      },
      "zh-CN": {
        "kb.openModelSelector": "选择模型",
        "kb.help": "快捷键速查（?）",
        "kb.compactContext": "压缩上下文",
        "ui.help.label": "快捷键速查",
        "ui.help.title": "当前可用的全部快捷键",
        "ui.open.label": "快捷键",
        "ui.open.title": "快捷键注册表：改键、停用、查看每个动作的键位",
      },
    },
  },
};