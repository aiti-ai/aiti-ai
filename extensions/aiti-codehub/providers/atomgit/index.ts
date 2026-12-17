/**
 * AtomGit | GitCode provider entry (read-only: repos / branches / issues / comments).
 *
 * AtomGit and GitCode merged in late 2025 (shared accounts, co-branded "AtomGit | GitCode")
 * and publish the same API, so this is one provider accepting either host
 * (`api.atomgit.com` by default, `api.gitcode.com` as an instance override).
 */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS,
  CLONE_HOSTS,
  DEFAULT_BASE_URL,
  addWorkItemComment,
  counts,
  createWorkItem,
  getRepo,
  httpFor,
  getWorkItem,
  getUser,
  listBranches,
  getCommit,
  listCommits,
  getFile,
  listTree,
  listActivities,
  listComments,
  listForks,
  listNamespaces,
  listRepos,
  listStarred,
  listWorkItems,
  searchRepos,
  updateWorkItem,
} from "./api.ts";

export const atomgitProvider: ForgeProvider = {
  id: "atomgit",
  label: "AtomGit | GitCode",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  cloneHosts: CLONE_HOSTS,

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
            { value: "all", label: "all" },
          ],
        },
        { key: "labels", kind: "tags", label: "Labels" },
        { key: "assignee", kind: "user", label: "Assignee" },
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
          key: "baseUrl",
          label: "API base (optional)",
          kind: "url",
          placeholder: "https://api.atomgit.com/api/v5 (GitCode mirror: https://api.gitcode.com/api/v5)",
        },
        {
          key: "token",
          label: "Token",
          kind: "password",
          required: true,
          helpUrl: "https://atomgit.com/setting/token-classic",
          helpText: "Token page: atomgit.com or gitcode.com (shared accounts). Leave the API base empty for api.atomgit.com, or set https://api.gitcode.com/api/v5.",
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
