/**
 * Bitbucket Cloud provider entry (read-only: workspaces / repos / branches / issues).
 *
 * Auth = Atlassian account email + API token over HTTP Basic (app passwords retired on
 * 2025-09-09). The global `/2.0/repositories` endpoint was removed, so repos are listed
 * per workspace.
 */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS,
  DEFAULT_BASE_URL,
  addWorkItemComment,
  counts,
  createWorkItem,
  deleteWorkItem,
  getCommit,
  getFile,
  getRepo,
  getUser,
  getWorkItem,
  httpFor,
  listBranches,
  listComments,
  listCommits,
  listNamespaces,
  listRepos,
  listTree,
  listWorkItems,
  searchRepos,
  updateWorkItem,
} from "./api.ts";

export const bitbucketProvider: ForgeProvider = {
  id: "bitbucket",
  label: "Bitbucket",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  cloneHosts: ["bitbucket.org"],

  capabilities: {
    workItems: {
      scope: "repo",
      comments: true,
      activities: false,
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
          ],
        },
        { key: "labels", kind: "tags", label: "Kind / Labels" },
        { key: "assignee", kind: "user", label: "Assignee" },
        { key: "excludeTerminal", kind: "bool", label: "Exclude closed" },
      ],
    },
    /* Cloud has no "starred repositories" or "my forks" listing endpoints, so those
     * views stay hidden rather than showing a wrong list. */
    code: { namespaces: true, repos: true, branches: true, mergeRequests: false, views: { search: true } },
    auth: ["pat"],
    clone: ["ssh", "https"],
  },

  auth: {
    pat: {
      fields: [
        {
          key: "username",
          label: "Atlassian account",
          kind: "text",
          required: true,
          helpText: "Email (or username) of the Atlassian account that owns the API token.",
        },
        {
          key: "token",
          label: "API token",
          kind: "password",
          required: true,
          helpUrl: "https://id.atlassian.com/manage-profile/security/api-tokens",
          helpText: "App passwords were retired on 2025-09-09; create an API token. Read scopes: repositories, issues.",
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
    searchRepos: (cfg, http, q, page) => searchRepos(cfg, q, page || {}, http),
    cloneUrls: (repo) => ({ ssh: repo.cloneSsh, http: repo.cloneHttp }),
  },

  web: {
    workItem: (item) => item.webUrl || null,
    repo: (repo) => repo.webUrl || null,
  },

  format: { defaults: { ...DEFAULT_TEMPLATES } },
};
