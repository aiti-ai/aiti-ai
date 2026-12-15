/**
 * aiti-search-everywhere — one search box for the whole workbench.
 *
 * The palette itself is the client bundle: a centered dialog with range tabs
 * (IDEA) and prefix operators (VS Code), opened by `mod+p` through the host
 * shortcut registry or by the double-Shift gesture the bundle listens for.
 * Providers come from the client service `aiti-search-everywhere.providers`;
 * the built-in command/session/file sources register through the same API as
 * any other extension.
 */
export default {
  id: "aiti-search-everywhere",
  name: "Search Everywhere",
  icon: "icons/search.svg",
  category: "ui",
  keywords: ["search", "quick open", "command palette", "everywhere", "find", "搜索", "快速打开", "命令面板", "全局搜索"],
  client: "dist/aiti-search-everywhere.mjs",
  ui: {
    // The double-Shift gesture needs a resident listener, so the bundle loads
    // at startup rather than on first use.
    clientImmediately: true,
    dialogs: [{ id: "search-everywhere", label: "i18n:se.open.label" }],
    // Command-catalog entry (no render point): the App Center card and input
    // suggestions consume it, which is the only way in on touch devices.
    commands: [{ id: "open", label: "i18n:se.open.label", title: "i18n:se.open.title", icon: "icons/search.svg" }],
    i18n: {
      en: {
        "se.open.label": "Search Everywhere",
        "se.open.title": "Search commands, sessions, files, documents and work items",
        "se.placeholder": "Search commands, sessions, files, documents, work items…",
        "se.close.label": "Close",
        "se.sheet.title": "Shortcuts",
        "se.sheet.select": "Select",
        "se.sheet.open": "Open",
        "se.sheet.close": "Close",
        "se.sheet.range": "Switch range",
        "se.sheet.prefixes": "Commands / files / sessions / documents / work items",
        "se.sheet.help": "All shortcuts",
        "se.range.all": "All",
        "se.range.commands": "Commands",
        "se.range.sessions": "Sessions",
        "se.range.files": "Files",
        "se.range.docs": "Documents",
        "se.range.workitems": "Work items",
        "se.searching": "Searching…",
        "se.empty": "No results",
        "se.recent": "Recently opened",
        "se.hint": "↑↓ select · Enter open · Tab range · ? help · Esc close",
        "se.help.commands": "Commands (App Center catalog)",
        "se.help.files": "Files of the active workspace",
        "se.help.sessions": "Session messages (full text)",
        "se.help.docs": "Workspace documents (full text)",
        "se.help.workitems": "Work items and pull requests (CodeHub)",
        "se.help.help": "This help",
        "se.help.tab": "Next range (Shift+Tab: previous)",
        "se.help.nav": "Select / open / close",
      },
      "zh-CN": {
        "se.open.label": "全局搜索",
        "se.open.title": "搜索命令、会话、文件、文档与工作项",
        "se.placeholder": "搜索命令、会话、文件、文档、工作项…",
        "se.close.label": "关闭",
        "se.sheet.title": "快捷键",
        "se.sheet.select": "选择",
        "se.sheet.open": "打开",
        "se.sheet.close": "关闭",
        "se.sheet.range": "切换范围",
        "se.sheet.prefixes": "命令 / 文件 / 会话 / 文档 / 工作项",
        "se.sheet.help": "全部快捷键",
        "se.range.all": "全部",
        "se.range.commands": "命令",
        "se.range.sessions": "会话",
        "se.range.files": "文件",
        "se.range.docs": "文档",
        "se.range.workitems": "工作项",
        "se.searching": "搜索中…",
        "se.empty": "没有结果",
        "se.recent": "最近打开",
        "se.hint": "↑↓ 选择 · Enter 打开 · Tab 切范围 · ? 帮助 · Esc 关闭",
        "se.help.commands": "命令（应用中心目录）",
        "se.help.files": "当前工作区的文件",
        "se.help.sessions": "会话消息（全文）",
        "se.help.docs": "工作区文档（全文）",
        "se.help.workitems": "工作项与 PR（CodeHub）",
        "se.help.help": "本帮助",
        "se.help.tab": "下一个范围（Shift+Tab 上一个）",
        "se.help.nav": "选择 / 打开 / 关闭",
      },
    },
  },
};
