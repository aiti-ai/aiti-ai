/**
 * AtomGit | GitCode adapter — one platform since the 2025-11 merge announcement
 * (unified accounts, co-branded "AtomGit | GitCode").
 *
 * The API is the Gitee-v5 family (`/api/v5/...`, `access_token` query parameter), so the
 * mapping lives in `../gitee-family/factory.ts`; the two public deployments
 * (`api.atomgit.com` / `api.gitcode.com`) serve the *same* OpenAPI document, and this
 * dialect accepts either host while deriving web/clone URLs from the one in use.
 */
import { createV5Api, v5Paths, type V5Dialect } from "../gitee-family/factory.ts";
import type { ProviderConfig } from "../../server/contract.ts";

const WEB_HOSTS: Array<[string, string]> = [
  ["api.gitcode.com", "gitcode.com"],
  ["gitcode.com", "gitcode.com"],
  ["api.atomgit.com", "atomgit.com"],
  ["atomgit.com", "atomgit.com"],
];

export const ATOMGIT_DIALECT: V5Dialect = {
  id: "atomgit",
  defaultBaseUrl: "https://api.atomgit.com/api/v5",
  webHost: "atomgit.com",
  /** Mirror deployment: keep web/clone URLs on the host the account is configured for. */
  webHostOf: (cfg: ProviderConfig) => {
    const base = String(cfg.baseUrl || "").toLowerCase();
    for (const [from, to] of WEB_HOSTS) if (base.includes(from)) return to;
    return undefined;
  },
  allowedHosts: ["atomgit.com", "gitcode.com"],
  cloneHosts: ["atomgit.com", "gitcode.com"],
  /** AtomGit takes close / reopen as the issue state value (mapped to state_event server-side). */
  issueStateValues: "close-reopen",
  paths: {
    ...v5Paths,
    /** AtomGit-family: organisations live under /users/orgs (there is no /user/orgs). */
    userOrgs: "/users/orgs",
    /** AtomGit keeps issue content snapshots; Gitee has no equivalent endpoint. */
    issueModifyHistory: (repoPath: string, id: string) => `/repos/${repoPath}/issues/${encodeURIComponent(id)}/modify_history`,
    orgRepos: (org: string) => `/orgs/${encodeURIComponent(org)}/repos`,
    reposOf: (owner: string) => `/users/${encodeURIComponent(owner)}/repos`,
  },
  /** /user/repos documents sort+direction; org repos does not — keep the list quiet. */
  repoListQuery: { sort: "updated", direction: "desc" },
};

const api = createV5Api(ATOMGIT_DIALECT);

export const DEFAULT_BASE_URL = api.DEFAULT_BASE_URL;
export const ALLOWED_HOSTS = api.ALLOWED_HOSTS;
export const CLONE_HOSTS = api.CLONE_HOSTS;
export const apiBase = api.apiBase;
export const httpFor = api.httpFor;
export const getUser = api.getUser;
export const listNamespaces = api.listNamespaces;
export const listRepos = api.listRepos;
export const getRepo = api.getRepo;
export const listStarred = api.listStarred;
export const listForks = api.listForks;
export const searchRepos = api.searchRepos;
export const listBranches = api.listBranches;
export const listWorkItems = api.listWorkItems;
export const getWorkItem = api.getWorkItem;
export const createWorkItem = api.createWorkItem;
export const updateWorkItem = api.updateWorkItem;
export const addWorkItemComment = api.addWorkItemComment;
export const counts = api.counts;
export const listComments = api.listComments;
export const listActivities = api.listActivities;
export const listTree = api.listTree;
export const getFile = api.getFile;
export const listCommits = api.listCommits;
export const getCommit = api.getCommit;
