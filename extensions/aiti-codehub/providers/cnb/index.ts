/**
 * CNB (cnb.cool, Tencent Cloud Native Build) provider entry.
 *
 * Tencent points CODING customers at CNB as the successor platform, so this provider
 * mirrors the CODING capabilities (issues + repositories + browse + comments).
 */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS,
  DEFAULT_BASE_URL,
  addWorkItemComment,
  counts,
  createWorkItem,
  getCommit,
  getFile,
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
  listRepos,
  listStarred,
  listTree,
  listWorkItems,
  searchRepos,
  updateWorkItem,
} from "./api.ts";

export const cnbProvider: ForgeProvider = {
  id: "cnb",
  label: "CNB",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  cloneHosts: ["cnb.cool"],

  capabilities: {
    workItems: {
      scope: "repo",
      comments: true,
      activities: true,
      create: true,
      update: true,
      comment: true,
      filters: [
        { key: "keyword", kind: "text", label: "Keyword / ID" },
        {
          key: "state",
          kind: "multi",
          label: "State",
          options: [
            { value: "open", label: "open" },
            { value: "closed", label: "closed" },
          ],
        },
        { key: "labels", kind: "tags", label: "Labels" },
        { key: "assignee", kind: "user", label: "Assignee" },
        { key: "excludeTerminal", kind: "bool", label: "Exclude closed" },
      ],
    },
    code: { namespaces: true, repos: true, branches: true, mergeRequests: false, views: { forks: true, starred: true, search: true } },
    auth: ["pat"],
    clone: ["ssh", "https"],
  },

  auth: {
    pat: {
      fields: [
        {
          key: "token",
          label: "Token",
          kind: "password",
          required: true,
          helpUrl: "https://cnb.cool/profile/token",
          helpText: "Scopes: account-profile:r, account-engage:r, repo-basic-info:r, repo-code:r, issue:r.",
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
    cloneUrls: (repo) => ({ ssh: repo.cloneSsh, http: repo.cloneHttp }),
  },

  web: {
    workItem: (item) => item.webUrl || null,
    repo: (repo) => repo.webUrl || null,
  },

  format: { defaults: { ...DEFAULT_TEMPLATES } },
};
