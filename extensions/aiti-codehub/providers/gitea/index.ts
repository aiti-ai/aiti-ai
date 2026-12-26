/**
 * Gitea / Forgejo provider entry (self-hosted; Codeberg works out of the box).
 *
 * Covers Gitea ≥1.19 and Forgejo; Gogs instances connect but only implement a subset of
 * the endpoints (browsing degrades to a readable error).
 */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS,
  DEFAULT_BASE_URL,
  addPullRequestComment,
  addWorkItemComment,
  counts,
  createPullRequest,
  createWorkItem,
  deleteWorkItem,
  getCommit,
  getFile,
  getPullRequest,
  getRepo,
  getUser,
  getWorkItem,
  httpFor,
  listBranches,
  listActivities,
  listComments,
  listCommits,
  listForks,
  listNamespaces,
  listPullRequests,
  listRepos,
  listStarred,
  listTree,
  listWorkItems,
  mergePullRequest,
  pullRequestComments,
  searchRepos,
  setPullRequestState,
  updateWorkItem,
} from "./api.ts";

export const giteaProvider: ForgeProvider = {
  id: "gitea",
  label: "Gitea / Forgejo",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  /** Self-hosted: the operator supplies the instance URL (same policy as GitLab). */
  allowsCustomBaseUrl: true,
  cloneHosts: [],

  capabilities: {
    workItems: {
      scope: "repo",
      comments: true,
      activities: true,
      create: true,
      update: true,
      comment: true,
      delete: true,
      filters: [
        { key: "keyword", kind: "text", label: "Keyword / ID" },
        {
          key: "state",
          kind: "multi",
          label: "State",
          options: [
            { value: "open", label: "open" },
            { value: "closed", label: "closed" },
            { value: "all", label: "all" },
          ],
        },
        { key: "labels", kind: "tags", label: "Labels" },
        { key: "assignee", kind: "user", label: "Assignee" },
        { key: "excludeTerminal", kind: "bool", label: "Exclude closed" },
      ],
    },
    code: { namespaces: true, repos: true, branches: true, mergeRequests: false, pullRequests: "write", views: { forks: true, starred: true, search: true } },
    auth: ["pat"],
    clone: ["ssh", "https"],
  },

  auth: {
    pat: {
      fields: [
        {
          key: "baseUrl",
          label: "Instance URL",
          kind: "url",
          required: true,
          placeholder: "https://codeberg.org or https://git.example.com",
          helpText: "Any Gitea/Forgejo instance; /api/v1 is appended automatically.",
        },
        {
          key: "token",
          label: "Access token",
          kind: "password",
          required: true,
          helpText: "Settings → Applications → Generate token. Scopes: repository (read), issue (read).",
        },
      ],
      validate: (cfg, http) => getUser(cfg, http),
    },
  },

  workItems: {
    listScopes: (cfg, http, page) => listRepos(cfg, undefined, page || {}, http),
    list: (cfg, http, scope, filter, page) => listWorkItems(cfg, scope, filter, page || {}, http),
    get: (cfg, http, scope, id) => getWorkItem(cfg, scope, id, http),
    comments: (cfg, http, item) => listComments(cfg, item, http),
    activities: (cfg, http, item) => listActivities(cfg, item, http),
    timelineIncludesComments: true,
    counts: (cfg, http, scope, seenAt) => counts(cfg, scope, seenAt, http),
    create: (cfg, http, scope, input) => createWorkItem(cfg, scope, input, http),
    update: (cfg, http, item, patch) => updateWorkItem(cfg, item, patch, http),
    addComment: (cfg, http, item, body) => addWorkItemComment(cfg, item, body, http),
    delete: (cfg, http, item) => deleteWorkItem(cfg, item, http),
  },

  code: {
    listNamespaces: (cfg, http, _parentId, page) => listNamespaces(cfg, page || {}, http),
    listRepos: (cfg, http, namespace, page) => listRepos(cfg, namespace, page || {}, http),
    getRepo: (cfg, http, id) => getRepo(cfg, id, http),
    listBranches: (cfg, http, repo, page) => listBranches(cfg, repo, page || {}, http),
    listTree: (cfg, http, repo, q) => listTree(cfg, repo, q || {}, http),
    getFile: (cfg, http, repo, q) => getFile(cfg, repo, q, http),
    listCommits: (cfg, http, repo, q) => listCommits(cfg, repo, q || {}, http),
    getCommit: (cfg, http, repo, q) => getCommit(cfg, repo, q, http),
    listStarred: (cfg, http, page) => listStarred(cfg, page || {}, http),
    listForks: (cfg, http, page) => listForks(cfg, page || {}, http),
    searchRepos: (cfg, http, q, page) => searchRepos(cfg, q, page || {}, http),
    listPullRequests: (cfg, http, repo, q) => listPullRequests(cfg, repo, q, http),
    getPullRequest: (cfg, http, repo, id) => getPullRequest(cfg, repo, id, http),
    pullRequestComments: (cfg, http, repo, id) => pullRequestComments(cfg, repo, id, http),
    addPullRequestComment: (cfg, http, repo, id, body) => addPullRequestComment(cfg, repo, id, body, http),
    setPullRequestState: (cfg, http, repo, id, state) => setPullRequestState(cfg, repo, id, state, http),
    mergePullRequest: (cfg, http, repo, id, input) => mergePullRequest(cfg, repo, id, input || {}, http),
    createPullRequest: (cfg, http, repo, input) => createPullRequest(cfg, repo, input, http),
    cloneUrls: (repo) => ({ ssh: repo.cloneSsh, http: repo.cloneHttp }),
  },

  web: {
    workItem: (item) => item.webUrl || null,
    repo: (repo) => repo.webUrl || null,
  },

  format: { defaults: { ...DEFAULT_TEMPLATES } },
};
