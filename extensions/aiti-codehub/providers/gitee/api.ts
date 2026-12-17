/**
 * Gitee adapter (read-only: repos / branches / issues / comments + clone URLs).
 * Auth is passed as the `access_token` query parameter (Gitee v5 convention).
 *
 * The mapping logic lives in `../gitee-family/factory.ts` (shared with GitCode and
 * AtomGit, which expose the same API shape); this file only binds the Gitee dialect.
 */
import { createV5Api, v5Paths, type V5Dialect } from "../gitee-family/factory.ts";

export const GITEE_DIALECT: V5Dialect = {
  id: "gitee",
  supportsIssueDelete: true,
  defaultBaseUrl: "https://gitee.com/api/v5",
  webHost: "gitee.com",
  allowedHosts: ["gitee.com"],
  cloneHosts: ["gitee.com"],
  paths: {
    ...v5Paths,
    /** Gitee: `access_token` may be sent on any request, including the org listing. */
    userOrgs: "/user/orgs",
    /** Gitee's issue operation log is keyed by owner only (no repo segment). */
    operateLogs: (repoPath: string, id: string) => `/repos/${encodeURIComponent(String(repoPath).split("/")[0])}/issues/${encodeURIComponent(id)}/operate_logs`,
    orgRepos: (org: string) => `/orgs/${encodeURIComponent(org)}/repos`,
    reposOf: (owner: string) => `/users/${encodeURIComponent(owner)}/repos`,
  },
  repoListQuery: { sort: "updated", direction: "desc" },
};

const api = createV5Api(GITEE_DIALECT);

export const DEFAULT_BASE_URL = api.DEFAULT_BASE_URL;
export const ALLOWED_HOSTS = api.ALLOWED_HOSTS;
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
export const deleteWorkItem = api.deleteWorkItem;
export const counts = api.counts;
export const listComments = api.listComments;
export const listActivities = api.listActivities;
export const listTree = api.listTree;
export const getFile = api.getFile;
export const listCommits = api.listCommits;
export const getCommit = api.getCommit;
export const listPullRequests = api.listPullRequests;
export const getPullRequest = api.getPullRequest;
export const pullRequestComments = api.pullRequestComments;
export const addPullRequestComment = api.addPullRequestComment;
export const setPullRequestState = api.setPullRequestState;
export const mergePullRequest = api.mergePullRequest;
export const createPullRequest = api.createPullRequest;
