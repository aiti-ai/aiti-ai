/**
 * CODING (Tencent Cloud CODING DevOps) provider entry.
 *
 * Work items are project-scoped, repositories live under a project.
 * ⚠ CODING stops serving on 2028-09-30; Tencent's official successor is CNB
 * (`cnb` provider) — keep that in the user-facing copy.
 */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS,
  DEFAULT_BASE_URL,
  FILE_HOSTS,
  fileAuthHeaders,
  resolveFileUrl,
  counts,
  createMR,
  createWorkItem,
  deleteWorkItem,
  addWorkItemComment,
  updateWorkItem,
  getCommit,
  getFile,
  getRepo,
  getUser,
  getWorkItem,
  listBranches,
  listActivities,
  listComments,
  listCommits,
  listForks,
  listNamespaces,
  listRepos,
  listScopes,
  listStarred,
  listTree,
  listWorkItems,
  searchRepos,
  httpFor,
} from "./api.ts";

export const codingProvider: ForgeProvider = {
  id: "coding",
  label: "CODING",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  cloneHosts: ["coding.net", "e.coding.net"],
  /* Attachments are proxied: the URL comes from DescribeIssueFileUrl (never the client)
   * and the generic route checks the resolved host against FILE_HOSTS. */
  fileProxy: {
    allowedHosts: FILE_HOSTS,
    pathPrefixes: ["/"],
    authHeaders: (cfg) => fileAuthHeaders(cfg),
    resolve: (cfg, http, p) => resolveFileUrl(cfg, http, p),
  },

  capabilities: {
    workItems: {
      scope: "project",
      comments: true,
      activities: true,
      create: true,
      update: true,
      comment: true,
      delete: true,
      filters: [
        { key: "keyword", kind: "text", label: "Keyword / ID" },
        {
          key: "type",
          kind: "multi",
          label: "Work item type",
          options: [
            { value: "ALL", label: "All" },
            { value: "REQUIREMENT", label: "Requirement" },
            { value: "DEFECT", label: "Defect" },
            { value: "MISSION", label: "Task" },
            { value: "EPIC", label: "Epic" },
          ],
        },
        {
          key: "status",
          kind: "multi",
          label: "Status stage",
          options: [
            { value: "TODO", label: "Not started" },
            { value: "PROCESSING", label: "In progress" },
            { value: "COMPLETED", label: "Completed" },
          ],
        },
        { key: "assignee", kind: "user", label: "Assignee" },
        { key: "excludeTerminal", kind: "bool", label: "Exclude completed / cancelled" },
      ],
    },
    code: { namespaces: true, repos: true, branches: true, mergeRequests: "write" },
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
          helpUrl: "https://coding.net/help/docs/member/tokens.html",
          helpText: "See the platform token page; read scopes for repositories, issues and merge requests.",
        },
      ],
      validate: (cfg, http) => getUser(cfg, http),
    },
  },

  workItems: {
    listScopes: (cfg, http, page) => listScopes(cfg, page || {}, http),
    list: (cfg, http, scope, filter, page) => listWorkItems(cfg, scope, filter, page || {}, http),
    get: (cfg, http, scope, id) => getWorkItem(cfg, scope, id, http),
    comments: (cfg, http, item) => listComments(cfg, item, http),
    activities: (cfg, http, item) => listActivities(cfg, item, http),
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
    createMR: (cfg, http, repo, input) => createMR(cfg, repo, input, http),
    listStarred: (cfg, http, page) => listStarred(),
    listForks: (cfg, http, page) => listForks(),
    searchRepos: (cfg, http, q, page) => searchRepos(cfg, q, page || {}, http),
    cloneUrls: (repo) => ({ ssh: repo.cloneSsh, http: repo.cloneHttp }),
  },

  web: {
    workItem: (item) => item.webUrl || null,
    repo: (repo) => repo.webUrl || null,
  },

  format: { defaults: { ...DEFAULT_TEMPLATES } },
};
