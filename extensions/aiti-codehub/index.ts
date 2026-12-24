/**
 * aiti-codehub — multi-platform research collaboration hub for pi-web.
 *
 * One package, two independent surfaces (work items / repositories), eight providers
 * (Yunxiao and CODING full; GitHub / Gitee / GitLab / AtomGit|GitCode / CNB / Gitea / Bitbucket read-only),
 * PAT + OAuth, agent tools, and a workspace-hub clone source.
 */
import { startup, shutdown, getRegistry } from "./server/runtime.ts";
import { createMiddleware } from "./server/middleware.ts";
import { api } from "./server/routes.ts";
import { agentTools } from "./server/tools.ts";
import { UI_I18N } from "./ui-i18n.ts";

export default {
  id: "aiti-codehub",
  name: "研发平台",
  icon: "icon.svg",
  category: "code",
  keywords: [
    "codehub", "研发平台", "云效", "yunxiao", "github", "gitee", "gitlab",
    "coding", "腾讯云 CODING", "atomgit", "gitcode", "AtomGit | GitCode", "cnb", "云原生构建",
    "gitea", "forgejo", "codeberg", "bitbucket", "sourceforge",
    "jira", "linear", "azureboards", "azure boards", "tapd", "youtrack", "feishu-project", "飞书项目",
    "工作项", "work item", "issue", "repository", "分支", "branch", "merge request",
    "backlog", "backlog.md", "local issue", "本地任务",
  ],
  client: "dist/aiti-codehub-client.mjs",

  features: [
    { id: "surface.workitems", label: "Work items panel", description: "Show the work items dock tab / dialog / toolbar entry.", group: "Surfaces", default: true },
    { id: "surface.code", label: "Repositories panel", description: "Show the repositories dock tab / dialog / commands.", group: "Surfaces", default: true },
    { id: "agentTools.enabled", label: "Agent tools", description: "Expose aiti_codehub_* tools to agent sessions.", group: "AI", default: true },
    { id: "tool.aiti_codehub_branch_create", label: "Tool: create branch", description: "Allow the agent to create git branches for work items (git write).", group: "AI", default: false },
    { id: "tool.aiti_codehub_mr_create", label: "Tool: create merge request", description: "Allow the agent to create merge requests (remote write).", group: "AI", default: false },
    { id: "tool.aiti_codehub_pr_comment", label: "Tool: PR comment", description: "Allow the agent to comment on pull requests (remote write).", group: "AI", default: false },
    { id: "tool.aiti_codehub_pr_create", label: "Tool: create pull request", description: "Allow the agent to create pull requests (remote write).", group: "AI", default: false },
    { id: "tool.aiti_codehub_pr_merge", label: "Tool: merge pull request", description: "Allow the agent to merge pull requests (remote write).", group: "AI", default: false },
    { id: "tool.aiti_codehub_pr_state", label: "Tool: PR close/reopen", description: "Allow the agent to close or reopen pull requests (remote write).", group: "AI", default: false },
    { id: "tool.aiti_codehub_discussion_comment", label: "Tool: discussion comment", description: "Allow the agent to comment on GitHub Discussions (remote write).", group: "AI", default: false },
    { id: "tool.aiti_codehub_workitem_create", label: "Tool: create work item", description: "Allow the agent to create work items on providers that support writes (remote write).", group: "AI", default: true },
    { id: "tool.aiti_codehub_workitem_update", label: "Tool: update work item", description: "Allow the agent to update work items on providers that support writes (remote write).", group: "AI", default: true },
    { id: "tool.aiti_codehub_workitem_archive", label: "Tool: archive work item", description: "Allow the agent to archive work items where the platform supports it (reversible remote write).", group: "AI", default: false },
    { id: "tool.aiti_codehub_workitem_delete", label: "Tool: delete work item", description: "Allow the agent to delete work items on providers that support it (irreversible remote write).", group: "AI", default: false },
    { id: "tool.aiti_codehub_workitem_comment", label: "Tool: comment on work item", description: "Allow the agent to comment on work items (remote write).", group: "AI", default: true },
  ],

  optionalDependsOn: ["aiti-quickstart", "aiti-folder", "aiti-git-ops", "aiti-float", "aiti-event-bus", "aiti-app-center"],

  ui: {
    clientImmediately: false,
    // Also delivered through the pickWorkItem cross-extension service and the
    // aiti-folder commit-actions slot (the "Work item" button registers from the
    // client mount) — materialize in the first idle window so both entry points
    // are ready without opening a surface first.
    clientLazyVia: "service",
    prefetchOnIdle: true,
    toolbar: [
      { id: "open-workitems", label: "i18n:ch.dock.workitems", title: "i18n:ch.toolbar.title", icon: "icons/workitems.svg" },
      { id: "open-code", label: "i18n:ch.toolbar.code", title: "i18n:ch.toolbar.codeTitle", icon: "icons/repo.svg" },
    ],
    rightFileDock: [
      { id: "workitems", label: "i18n:ch.dock.workitems", icon: "icons/workitems.svg" },
      { id: "code", label: "i18n:ch.dock.code", icon: "icons/repo.svg" },
      { id: "repo-workspace", label: "i18n:ch.dock.repo", icon: "icons/repo.svg" },
    ],
    sidebarExplorerDock: [
      { id: "workitems", label: "i18n:ch.dock.workitems", icon: "icons/workitems.svg", priority: 4 },
      { id: "code", label: "i18n:ch.dock.code", icon: "icons/repo.svg", priority: 5 },
      { id: "repo-workspace", label: "i18n:ch.dock.repo", icon: "icons/repo.svg", priority: 6 },
    ],
    dialogs: [
      { id: "workitems", label: "i18n:ch.dlg.workitems" },
      { id: "workitem-detail", label: "i18n:ch.dlg.detail" },
      { id: "workitem-pick", label: "i18n:ch.dlg.pick" },
      { id: "code", label: "i18n:ch.dlg.code" },
      { id: "settings", label: "i18n:ch.dlg.settings" },
      { id: "mr", label: "i18n:ch.dlg.mr" },
      { id: "clone", label: "i18n:ch.dlg.clone" },
      { id: "repo-workspace", label: "i18n:ch.dlg.repo" },
      { id: "commit-rule", label: "i18n:ch.rule.panelTitle" },
      { id: "commit-binding", label: "i18n:ch.rule.bindingTitle" },
    ],
    // composerTools is an always-mounted host slot: the statically declared
    // button exists before the client bundle materializes (R13 composer
    // fallback entry for the binding popover).
    composerTools: [
      // Hash icon on the shared 24-unit stroke grid: the placeholder must read as
      // the same 15px icon family as its neighbours (a literal "#" text glyph sat
      // loose in the 24px cell and broke the row's spacing rhythm).
      { id: "commit-workitems", label: "i18n:ch.rule.buttonLabel", title: "i18n:ch.rule.buttonTitleStatic", icon: { svg: '<line x1="4" x2="20" y1="9" y2="9"/><line x1="4" x2="20" y1="15" y2="15"/><line x1="10" x2="8" y1="3" y2="21"/><line x1="16" x2="14" y1="3" y2="21"/>' } },
    ],
    i18n: UI_I18N,
  },

  ai: {
    manage: true,
    intro: "AI can read and write work items and timelines across Yunxiao, GitHub, Gitee, GitLab, Gitea, AtomGit | GitCode, CNB, Bitbucket, CODING, Jira, Linear, Azure Boards, TAPD, YouTrack, Feishu Project and local Backlog.md stores (create / update / comment; archive and delete only where the platform supports them), browse repos where the platform hosts code, create local branches from work items, and open merge requests where supported",
    skills: "skills",
  },

  server: {
    startup,
    shutdown,
    middleware: createMiddleware((id: string) => !!getRegistry().get(id)),
    api,
    agent: {
      agentTools,
    },
  },
};
