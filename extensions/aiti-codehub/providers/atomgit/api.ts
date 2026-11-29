/**
 * AtomGit adapter — same API family as Gitee (`/api/v5`, `access_token` query param).
 * The OpenAPI document published at api.atomgit.com is byte-identical to GitCode's,
 * so the mapping code lives in `../gitee-family/factory.ts`.
 */
import { createV5Api, v5Paths, type V5Dialect } from "../gitee-family/factory.ts";

export const ATOMGIT_DIALECT: V5Dialect = {
  id: "atomgit",
  defaultBaseUrl: "https://api.atomgit.com/api/v5",
  webHost: "atomgit.com",
  allowedHosts: ["atomgit.com"],
  cloneHosts: ["atomgit.com"],
  paths: {
    ...v5Paths,
    /** AtomGit-family: organisations live under /users/orgs (there is no /user/orgs). */
    userOrgs: "/users/orgs",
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
export const counts = api.counts;
export const listComments = api.listComments;
export const listTree = api.listTree;
export const getFile = api.getFile;
export const listCommits = api.listCommits;
export const getCommit = api.getCommit;
