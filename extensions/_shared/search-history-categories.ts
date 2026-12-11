/**
 * search-history-categories — the host-KV categories behind search-box histories.
 *
 * One name per search surface. Boxes that search the same domain share a category
 * (all session-list searches use `session.search-history`); everything else gets its
 * own. Names are stable: shipped history follows the category, so renaming one loses
 * the synced copy. `search-history-categories.test.mjs` guards uniqueness and the
 * host's category slug rules.
 */
export const SEARCH_HISTORY_CATEGORIES = {
  /** aiti-folder: files / docs / content search. */
  folder: "folder.search-history",
  /** Session-list searches (sidebar dock, All Sessions panel, entries panel, session pickers). */
  session: "session.search-history",
  /** Archived-session message viewer search. */
  sessionViewer: "session-viewer.search-history",
  /** Tag manager filter. */
  sessionTags: "session-tags.search-history",
  /** Workspace manager filter. */
  sessionWorkspaces: "session-workspaces.search-history",
  /** aiti-doc-center document search. */
  docCenter: "doc-center.search-history",
  /** aiti-app-center app search. */
  appCenter: "app-center.search-history",
  /** aiti-extman extension search. */
  extman: "extman.search-history",
  /** aiti-toolbox tool search. */
  toolbox: "toolbox.search-history",
  /** aiti-prompts prompt search. */
  prompts: "prompts.search-history",
  /** aiti-codehub work-item search. */
  codehub: "codehub.search-history",
  /** aiti-channels skills/presets search. */
  channels: "channels.search-history",
  /** aiti-helper conversation search. */
  helper: "helper.search-history",
  /** aiti-proc-tree PID/command search. */
  procTree: "proc-tree.search-history",
  /** aiti-git-review task picker search. */
  gitReview: "git-review.search-history",
  /** aiti-plan-first search. */
  planFirst: "plan-first.search-history",
  /** aiti-model-wizard model search. */
  modelWizard: "model-wizard.search-history",
  /** aiti-ai-usage search. */
  aiUsage: "ai-usage.search-history",
} as const;

export type SearchHistoryCategory = (typeof SEARCH_HISTORY_CATEGORIES)[keyof typeof SEARCH_HISTORY_CATEGORIES];