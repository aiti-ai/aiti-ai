/**
 * aiti-git-history · Git history browser extension (client-only UI over the shared engine).
 *
 * Design: docs (aiti-dev) aiti-git-history-browser-plan.md — zero server-side git logic here;
 * every read/write goes through the aiti-git-ops engine REST (/api/extensions/aiti-git-ops/git/*).
 * Reads: history / file-history / blame / file-show / compare / diff-file / reflog (+ the panel
 * endpoints log/refs/commit-show/commit-diff/branch-create). Writes: revert / reset-soft (both
 * audited by the engine; reset --hard is not offered anywhere).
 *
 * Surfaces: full page (ui.pages) + toolbar entry + the client service "aiti-git-history.open"
 * ({ cwd, ref?, path? }) consumed by aiti-folder's git menus (menu-unify extraItems slot).
 * The extension is lazy (clientImmediately: false) — materialized on first open.
 */
import { join } from "node:path";

export default {
  id: "aiti-git-history",
  name: "Git 历史浏览器",
  icon: "icon.svg",
  client: "dist/aiti-git-history-client.mjs",

  ai: {
    manage: false,
    intro: "git 历史浏览器：提交列表与过滤（消息/作者/路径/pickaxe）、文件历史（重命名跟随）、blame、两版本对比、reflog 与安全回退（revert / reset-soft）",
  },

  // soft dependency: without the engine the page shows a guided empty state, nothing else breaks
  optionalDependsOn: ["aiti-git-ops"],

  ui: {
    clientImmediately: false, // lazy — materialized on first open (toolbar / folder menu / service)
    toolbar: [
      { id: "aiti-git-history-open", label: "i18n:gh.toolbar", title: "i18n:gh.toolbarTitle", icon: "icons/history.svg" },
    ],
    i18n: {
      en: {
        "ext.displayName": "Git History",
        "gh.toolbar": "History",
        "gh.toolbarTitle": "Git history browser (commits / file history / blame / compare / reflog)",
        "gh.title": "Git History",
        "gh.repo": "Repo path",
        "gh.probe": "Probe",
        "gh.engineMissing": "This view needs the aiti-git-ops engine — enable it in ExtMan first.",
        "gh.notRepo": "Not a git repository (or path not found). Enter a repo path and probe.",
        "gh.tabHistory": "Commits",
        "gh.tabFileHistory": "File history",
        "gh.tabBlame": "Blame",
        "gh.tabCompare": "Compare",
        "gh.tabReflog": "Reflog",
        "gh.filterRef": "Ref",
        "gh.filterRefHead": "HEAD (current)",
        "gh.filterAuthor": "Author",
        "gh.filterPath": "Path (file or dir)",
        "gh.filterGrep": "Message contains",
        "gh.filterPickaxe": "-S pickaxe (slow)",
        "gh.filterSince": "Since",
        "gh.filterUntil": "Until",
        "gh.filtersClear": "Clear filters",
        "gh.loadMore": "Load more",
        "gh.empty": "No commits match.",
        "gh.commitFiles": "Changed files",
        "gh.file": "File",
        "gh.fileHistoryFor": "File history",
        "gh.blameFor": "Blame",
        "gh.blameLoadMore": "Blame next window",
        "gh.blameBinary": "Binary file — blame unavailable.",
        "gh.compareBase": "Base (branch/tag/commit)",
        "gh.compareTarget": "Target",
        "gh.compareSwap": "Swap sides",
        "gh.compareGo": "Compare",
        "gh.compareShortcut": "HEAD~1 ↔ HEAD",
        "gh.compareSendReview": "Send to Review",
        "gh.compareEmpty": "No differences.",
        "gh.reflogHint": "HEAD moves — the safety net behind revert / reset",
        "gh.reflogBranchAt": "Branch here",
        "gh.reflogResetAt": "Soft reset here",
        "gh.revertConfirm": "Revert this commit? A new revert commit is appended; history is not rewritten; nothing is pushed.",
        "gh.revertGo": "Revert",
        "gh.resetSoftConfirm": "Soft-reset HEAD here? Worktree and index stay intact; recoverable via reflog. (--hard is never offered)",
        "gh.resetSoftGo": "Soft reset",
        "gh.resetMixedGo": "Also clear the index (mixed)",
        "gh.branchAt": "New branch from here",
        "gh.branchName": "Branch name",
        "gh.create": "Create & checkout",
        "gh.cancel": "Cancel",
        "gh.done": "Done ✓",
        "gh.errorPrefix": "Error",
        "gh.searchPlaceholder": "Filter loaded rows…",
      },
      "zh-CN": {
        "ext.displayName": "Git 历史浏览器",
        "gh.toolbar": "历史",
        "gh.toolbarTitle": "Git 历史浏览器（提交 / 文件历史 / blame / 对比 / reflog）",
        "gh.title": "Git 历史",
        "gh.repo": "仓库路径",
        "gh.probe": "探测",
        "gh.engineMissing": "此视图依赖 aiti-git-ops 引擎——请先在扩展管理里启用它。",
        "gh.notRepo": "不是 git 仓库（或路径不存在）。请输入仓库路径后探测。",
        "gh.tabHistory": "提交历史",
        "gh.tabFileHistory": "文件历史",
        "gh.tabBlame": "Blame",
        "gh.tabCompare": "版本对比",
        "gh.tabReflog": "Reflog",
        "gh.filterRef": "起点",
        "gh.filterRefHead": "HEAD（当前）",
        "gh.filterAuthor": "作者",
        "gh.filterPath": "路径（文件或目录）",
        "gh.filterGrep": "消息包含",
        "gh.filterPickaxe": "-S 内容搜索（较慢）",
        "gh.filterSince": "起始日期",
        "gh.filterUntil": "截止日期",
        "gh.filtersClear": "清空过滤",
        "gh.loadMore": "加载更多",
        "gh.empty": "没有匹配的提交。",
        "gh.commitFiles": "变更文件",
        "gh.file": "文件",
        "gh.fileHistoryFor": "文件历史",
        "gh.blameFor": "Blame",
        "gh.blameLoadMore": "Blame 下一窗",
        "gh.blameBinary": "二进制文件——无法 blame。",
        "gh.compareBase": "基线（分支/tag/commit）",
        "gh.compareTarget": "目标",
        "gh.compareSwap": "交换两侧",
        "gh.compareGo": "对比",
        "gh.compareShortcut": "HEAD~1 ↔ HEAD",
        "gh.compareSendReview": "送去 Review",
        "gh.compareEmpty": "没有差异。",
        "gh.reflogHint": "HEAD 移动记录——revert / reset 背后的安全网",
        "gh.reflogBranchAt": "在此建分支",
        "gh.reflogResetAt": "软回退到此",
        "gh.revertConfirm": "回退这个提交？将追加一个 revert 提交，不改写历史、不自动 push。",
        "gh.revertGo": "回退",
        "gh.resetSoftConfirm": "软回退 HEAD 到此？工作区与暂存区保持不变；可经 reflog 恢复。（不提供 --hard）",
        "gh.resetSoftGo": "软回退",
        "gh.resetMixedGo": "连暂存区一起清空（mixed）",
        "gh.branchAt": "从此处建分支",
        "gh.branchName": "分支名",
        "gh.create": "创建并检出",
        "gh.cancel": "取消",
        "gh.done": "完成 ✓",
        "gh.errorPrefix": "错误",
        "gh.searchPlaceholder": "过滤已加载行…",
      },
    },
  },

  server: {
    startup: async () => {},
    shutdown: async () => {},
    api: async (_req: Request, _ctx: unknown) => new Response(null, { status: 204 }),
  },
};
