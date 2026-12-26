/**
 * aiti-search-everywhere — one search box for the whole workbench.
 *
 * The palette itself is the client bundle: a centered dialog with range tabs
 * (IDEA) and prefix operators (VS Code), opened by `mod+p` through the host
 * shortcut registry or by the double-Shift gesture the bundle listens for.
 * Providers come from the client service `aiti-search-everywhere.providers`;
 * the built-in command/session/file sources register through the same API as
 * any other extension.
 *
 * The server half only answers Prompt history reads: the current session
 * through `core.readSession`, every other session from the session-manager
 * FTS index opened read-only (never written, never locked).
 */
import { clampLimit, openIndexDb, searchIndexPrompts, userPromptsFromSession, type IndexHandle, type SessionContextLike } from "./server/prompt-history.ts";
import { indexDbCandidates } from "./server/index-paths.ts";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// One read-only handle per process: SQLite open is cheap, but a handle keeps
// the FTS page cache warm across keystrokes. A closed/replaced file is probed
// and reopened on the next request.
let cachedIndex: IndexHandle | null = null;
function getIndex(): IndexHandle | null {
  if (cachedIndex) {
    try {
      cachedIndex.db.prepare("SELECT 1").get();
      return cachedIndex;
    } catch {
      try { cachedIndex.db.close(); } catch { /* already closed */ }
      cachedIndex = null;
    }
  }
  cachedIndex = openIndexDb(indexDbCandidates());
  return cachedIndex;
}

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
    // The composer affix (prompt-history icon) is registered by the client bundle.
    composerAffix: [],
    dialogs: [{ id: "search-everywhere", label: "i18n:se.open.label" }],
    // Command-catalog entry (no render point): the App Center card and input
    // suggestions consume it, which is the only way in on touch devices.
    commands: [
      { id: "open", label: "i18n:se.open.label", title: "i18n:se.open.title", icon: "icons/search.svg" },
      { id: "openPromptHistory", label: "i18n:se.promptHistory.label", title: "i18n:se.promptHistory.title", icon: "icons/search.svg" },
    ],
    i18n: {
      en: {
        "se.open.label": "Search Everywhere",
        "se.open.title": "Search commands, sessions, files, documents and work items",
        "se.promptHistory.label": "Prompt history",
        "se.promptHistory.title": "Search your own prompts in this or every session",
        "se.placeholder": "Search commands, sessions, files, documents, work items…",
        "se.close.label": "Close",
        "se.sheet.title": "Shortcuts",
        "se.sheet.group.open": "Open",
        "se.sheet.group.navigate": "Navigate",
        "se.sheet.group.insert": "Insert",
        "se.sheet.group.ranges": "Ranges",
        "se.sheet.select": "Select",
        "se.sheet.open": "Open",
        "se.sheet.close": "Close",
        "se.sheet.range": "Switch range",
        "se.sheet.prefixes": "Commands / files / sessions / prompts / documents / work items",
        "se.sheet.help": "All shortcuts",
        "se.sheet.openSearch": "Search Everywhere",
        "se.sheet.promptHistory": "Prompt history",
        "se.sheet.doubleShift": "Search (double Shift)",
        "se.sheet.insert": "Append to input",
        "se.range.all": "All",
        "se.range.commands": "Commands",
        "se.range.sessions": "Sessions",
        "se.range.prompts": "Prompts",
        "se.range.files": "Files",
        "se.range.docs": "Documents",
        "se.range.workitems": "Work items",
        "se.scope.current": "Current session",
        "se.scope.all": "All sessions",
        "se.scope.archived": "Archived",
        "se.noSession": "No active session",
        "se.favorite": "Favorite",
        "se.favorites": "Favorites",
        "se.favoritesHint": "Include saved prompt favorites",
        "se.indexUnavailable": "Session index unavailable — current session still works",
        "se.searching": "Searching…",
        "se.empty": "No results",
        "se.recent": "Recently opened",
        "se.hint": "↑↓ select · Enter open · Ctrl+2/Ctrl+I insert · Tab range · ? help · Esc close",
        "se.help.commands": "Commands (App Center catalog)",
        "se.help.files": "Files of the active workspace",
        "se.help.sessions": "Session messages (full text)",
        "se.help.prompts": "Your prompts (current / all / archived)",
        "se.help.docs": "Workspace documents (full text)",
        "se.help.workitems": "Work items and pull requests (CodeHub)",
        "se.help.help": "This help",
        "se.help.tab": "Next range (Shift+Tab: previous)",
        "se.help.nav": "Select / open / close",
      },
      "zh-CN": {
        "se.open.label": "全局搜索",
        "se.open.title": "搜索命令、会话、文件、文档与工作项",
        "se.promptHistory.label": "提示词历史",
        "se.promptHistory.title": "在当前或全部会话里搜索我发过的提示词",
        "se.placeholder": "搜索命令、会话、文件、文档、工作项…",
        "se.close.label": "关闭",
        "se.sheet.title": "快捷键",
        "se.sheet.group.open": "打开",
        "se.sheet.group.navigate": "导航",
        "se.sheet.group.insert": "插入",
        "se.sheet.group.ranges": "范围",
        "se.sheet.select": "选择",
        "se.sheet.open": "打开",
        "se.sheet.close": "关闭",
        "se.sheet.range": "切换范围",
        "se.sheet.prefixes": "命令 / 文件 / 会话 / 提示词 / 文档 / 工作项",
        "se.sheet.help": "全部快捷键",
        "se.sheet.openSearch": "全局搜索",
        "se.sheet.promptHistory": "提示词历史",
        "se.sheet.doubleShift": "搜索（双击 Shift）",
        "se.sheet.insert": "追加到输入框",
        "se.range.all": "全部",
        "se.range.commands": "命令",
        "se.range.sessions": "会话",
        "se.range.prompts": "提示词",
        "se.range.files": "文件",
        "se.range.docs": "文档",
        "se.range.workitems": "工作项",
        "se.scope.current": "当前会话",
        "se.scope.all": "全部会话",
        "se.scope.archived": "已归档",
        "se.noSession": "没有打开的会话",
        "se.favorite": "收藏",
        "se.favorites": "收藏",
        "se.favoritesHint": "包含收藏的提示词",
        "se.indexUnavailable": "会话索引不可用——当前会话仍可用",
        "se.searching": "搜索中…",
        "se.empty": "没有结果",
        "se.recent": "最近打开",
        "se.hint": "↑↓ 选择 · Enter 打开 · Ctrl+2/Ctrl+I 插入 · Tab 切范围 · ? 帮助 · Esc 关闭",
        "se.help.commands": "命令（应用中心目录）",
        "se.help.files": "当前工作区的文件",
        "se.help.sessions": "会话消息（全文）",
        "se.help.prompts": "我的提示词（当前 / 全部 / 已归档）",
        "se.help.docs": "工作区文档（全文）",
        "se.help.workitems": "工作项与 PR（CodeHub）",
        "se.help.help": "本帮助",
        "se.help.tab": "下一个范围（Shift+Tab 上一个）",
        "se.help.nav": "选择 / 打开 / 关闭",
      },
    },
  },

  // Prompt history reads. The client palette calls
  // /api/extensions/aiti-search-everywhere/prompt-history.
  server: {
    async api(
      req: Request,
      ctx: {
        path?: string[];
        searchParams?: URLSearchParams;
        core?: { readSession?: (id: string) => Promise<unknown> };
      },
    ): Promise<Response> {
      const parts = ctx.path ?? [];
      if (parts[0] !== "prompt-history" || parts.length !== 1) return json({ ok: false, error: "not found" }, 404);
      const params = ctx.searchParams ?? new URL(req.url).searchParams;
      const rawScope = params.get("scope");
      const scope = rawScope === "all" || rawScope === "archived" ? rawScope : "current";
      const q = (params.get("q") ?? "").slice(0, 500);
      const limit = clampLimit(params.get("limit"));

      if (scope === "current") {
        const sessionId = params.get("session") ?? "";
        if (!sessionId) return json({ ok: false, error: "missing session" }, 400);
        let context: unknown = null;
        try {
          context = (await ctx.core?.readSession?.(sessionId)) ?? null;
        } catch {
          context = null;
        }
        return json({ ok: true, source: "session", items: userPromptsFromSession(sessionId, context as SessionContextLike, q, limit) });
      }

      const handle = getIndex();
      if (!handle) return json({ ok: false, error: "index-unavailable", items: [] });
      try {
        const items = searchIndexPrompts(handle, q, { archived: scope === "archived", limit });
        return json({ ok: true, source: "index", items });
      } catch {
        return json({ ok: false, error: "index-query-failed", items: [] });
      }
    },
  },
};
