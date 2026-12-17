import test from "node:test";
import assert from "node:assert/strict";
import * as gh from "../providers/github/api.ts";
import * as gitee from "../providers/gitee/api.ts";
import * as gl from "../providers/gitlab/api.ts";
import * as linear from "../providers/linear/api.ts";
import { BUILTIN_PROVIDERS } from "../providers/index.ts";
import { describeProvider } from "../server/contract.ts";

const headers = (h = {}) => new Headers(h);

function fakeHttp(routes, hdrs = {}) {
  const calls = [];
  const pick = (path) => {
    if (path in routes) return routes[path];
    for (const k of Object.keys(routes)) if (k.endsWith("*") && path.startsWith(k.slice(0, -1))) return routes[k];
    return undefined;
  };
  return {
    calls,
    baseUrl: "https://api.example.com",
    async req(path, opts) { calls.push({ path, opts }); return { data: pick(path), status: 200, headers: headers(hdrs) }; },
    async json(path, opts) { calls.push({ path, opts }); return pick(path); },
  };
}

/* ───────── GitHub ───────── */

const ghIssue = {
  id: 10, number: 7, title: "Bug: login", state: "open",
  user: { login: "bob" }, assignee: { login: "alice" }, labels: [{ name: "bug" }],
  body: "body", html_url: "https://github.com/o/r/issues/7",
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z",
};
const ghPr = { id: 11, number: 8, title: "PR", state: "open", pull_request: {} };

test("github listWorkItems keeps pull requests and tags their kind", async () => {
  const http = fakeHttp({ "/repos/o/r/issues": [ghIssue, ghPr] }, { link: '<https://api.github.com/x?page=2>; rel="next"' });
  const page = await gh.listWorkItems({ token: "t" }, { kind: "repo", id: "o/r", label: "o/r" }, {}, { page: 1, pageSize: 50 }, http);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].key, "7");
  assert.equal(page.items[0].type, "Issue");
  assert.equal(page.items[0].kind, undefined);
  assert.equal(page.items[0].descriptionFormat, "markdown");
  assert.equal(page.items[0].state, "open");
  assert.deepEqual(page.items[0].tags, ["bug"]);
  assert.equal(page.items[0].assignee, "alice");
  assert.equal(page.items[1].key, "8");
  assert.equal(page.items[1].kind, "pr");
  assert.equal(page.items[1].type, "PR");
  assert.equal(page.hasMore, true);
  assert.equal(http.calls[0].path, "/repos/o/r/issues");
});

test("github keyword search uses /search/issues", async () => {
  const http = fakeHttp({ "/search/issues": { total_count: 1, items: [ghIssue] } });
  const page = await gh.listWorkItems({ token: "t" }, { kind: "repo", id: "o/r", label: "o/r" }, { keyword: "login" }, {}, http);
  assert.equal(page.items.length, 1);
  assert.equal(page.total, 1);
  assert.equal(http.calls[0].opts.query.q, "repo:o/r login");
});

test("github searchGlobal maps repository_url back to a repo scope", async () => {
  const http = fakeHttp({
    "/search/issues": {
      total_count: 2,
      items: [
        { ...ghIssue, repository_url: "https://api.github.com/repos/o/r" },
        { ...ghPr, repository_url: "https://ghe.example.com/api/v3/repos/x/y" },
      ],
    },
  });
  const hits = await gh.searchGlobal({ token: "t" }, { keyword: "login", limit: 10 }, http);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0].scope, { kind: "repo", id: "o/r", label: "o/r" });
  assert.deepEqual(hits[1].scope, { kind: "repo", id: "x/y", label: "x/y" });
  assert.equal(hits[1].item.kind, "pr");
  assert.equal(http.calls[0].opts.query.q, "login");
  assert.equal(http.calls[0].opts.query.per_page, 10);
});

/* ───────── GitHub pull requests / discussions ───────── */

const ghPrFull = {
  number: 8, title: "Add feature", state: "open", user: { login: "bob" }, assignee: { login: "alice" },
  labels: [{ name: "enhancement" }], body: "PR body", html_url: "https://github.com/o/r/pull/8",
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z",
  draft: false, mergeable: true, merged_at: null,
  head: { ref: "feat/x" }, base: { ref: "main" },
  additions: 10, deletions: 3, changed_files: 2, commits: 3,
};
const ghRepo = { id: "o/r", name: "r", path: "o/r" };

test("github pull request mapping normalizes state/branches/stats", async () => {
  const http = fakeHttp({ "/repos/o/r/pulls/8": ghPrFull });
  const pr = await gh.getPullRequest({ token: "t" }, ghRepo, "8", http);
  assert.equal(pr.kind, "pr");
  assert.equal(pr.type, "PR");
  assert.equal(pr.state, "open");
  assert.equal(pr.pr.sourceBranch, "feat/x");
  assert.equal(pr.pr.targetBranch, "main");
  assert.equal(pr.pr.merged, undefined);
  assert.equal(pr.pr.mergeable, true);
  assert.equal(pr.pr.additions, 10);
  assert.equal(pr.pr.deletions, 3);
  assert.equal(pr.pr.changedFiles, 2);
  assert.equal(pr.pr.commitCount, 3);
});

test("github draft pull request stays open with the draft flag", async () => {
  const http = fakeHttp({ "/repos/o/r/pulls/8": { ...ghPrFull, draft: true } });
  const pr = await gh.getPullRequest({ token: "t" }, ghRepo, "8", http);
  assert.equal(pr.state, "open");
  assert.equal(pr.pr.draft, true);
});

test("github merged pull request maps to state other + status merged", async () => {
  const http = fakeHttp({ "/repos/o/r/pulls/8": { ...ghPrFull, state: "closed", merged_at: "2026-01-03T00:00:00Z" } });
  const pr = await gh.getPullRequest({ token: "t" }, ghRepo, "8", http);
  assert.equal(pr.state, "other");
  assert.equal(pr.status, "merged");
  assert.equal(pr.pr.merged, true);
});

test("github pull request list uses /pulls with state", async () => {
  const http = fakeHttp({ "/repos/o/r/pulls": [ghPrFull] });
  const page = await gh.listPullRequests({ token: "t" }, ghRepo, { state: "closed", page: 2, pageSize: 10 }, http);
  assert.equal(page.items.length, 1);
  assert.equal(http.calls[0].path, "/repos/o/r/pulls");
  assert.equal(http.calls[0].opts.query.state, "closed");
  assert.equal(http.calls[0].opts.query.page, 2);
});

test("github pull request writes hit the documented endpoints", async () => {
  const http = fakeHttp({
    "/repos/o/r/issues/8/comments": { id: 1, user: { login: "bob" }, body: "hi", created_at: "2026-01-01T00:00:00Z" },
    "/repos/o/r/pulls/8": { ...ghPrFull, state: "closed" },
    "/repos/o/r/pulls/8/merge": { merged: true },
    "/repos/o/r/pulls": ghPrFull,
  });
  const c = await gh.addPullRequestComment({ token: "t" }, ghRepo, "8", "hi", http);
  assert.equal(c.body, "hi");
  assert.equal(http.calls[0].opts.method, "POST");
  await gh.setPullRequestState({ token: "t" }, ghRepo, "8", "closed", http);
  assert.equal(http.calls[1].opts.method, "PATCH");
  await gh.mergePullRequest({ token: "t" }, ghRepo, "8", { mergeMethod: "squash" }, http);
  const mergeCall = http.calls.find((x) => x.path === "/repos/o/r/pulls/8/merge");
  assert.equal(mergeCall.opts.method, "PUT");
  assert.equal(mergeCall.opts.body.merge_method, "squash");
  await gh.createPullRequest({ token: "t" }, ghRepo, { sourceBranch: "feat/x", targetBranch: "main", title: "T" }, http);
  const createCall = http.calls.find((x) => x.path === "/repos/o/r/pulls" && x.opts.method === "POST");
  assert.equal(createCall.opts.body.head, "feat/x");
  assert.equal(createCall.opts.body.base, "main");
});

test("github discussions map and read via REST", async () => {
  const http = fakeHttp({
    "/repos/o/r/discussions": [{ number: 3, title: "Idea", body: "b", user: { login: "bob" }, category: { name: "Q&A" }, html_url: "u", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z" }],
    "/repos/o/r/discussions/3": { number: 3, title: "Idea", node_id: "D_1", user: { login: "bob" }, category: { name: "Q&A" } },
    "/repos/o/r/discussions/3/comments": [{ id: 1, user: { login: "bob" }, body: "c", replies: [{ id: 2, user: { login: "alice" }, body: "r" }] }],
  });
  const page = await gh.listDiscussions({ token: "t" }, ghRepo, {}, http);
  assert.equal(page.items[0].kind, "discussion");
  assert.equal(page.items[0].state, "open");
  assert.deepEqual(page.items[0].tags, ["Q&A"]);
  const d = await gh.getDiscussion({ token: "t" }, ghRepo, "3", http);
  assert.equal(d.title, "Idea");
  const comments = await gh.discussionComments({ token: "t" }, ghRepo, "3", http);
  assert.equal(comments.length, 2);
  assert.equal(comments[1].author, "alice");
});

test("github discussion comment write goes through GraphQL", async () => {
  const http = fakeHttp({
    "/repos/o/r/discussions/3": { node_id: "D_1", number: 3 },
    "https://api.github.com/graphql": { data: { addDiscussionComment: { comment: { id: "C1", body: "hi", author: { login: "bob" } } } } },
  });
  const c = await gh.addDiscussionComment({ token: "t" }, ghRepo, "3", "hi", http);
  assert.equal(c.id, "C1");
  assert.equal(c.author, "bob");
  assert.equal(http.calls[1].opts.method, "POST");
  assert.match(http.calls[1].opts.body.query, /addDiscussionComment/);
  assert.equal(http.calls[1].opts.body.variables.discussionId, "D_1");
});

test("github repos/branches/namespaces mapping", async () => {
  const repo = {
    full_name: "o/r", name: "r", owner: { login: "o" }, default_branch: "main",
    html_url: "https://github.com/o/r", ssh_url: "git@github.com:o/r.git", clone_url: "https://github.com/o/r.git",
    archived: false, updated_at: "2026-01-01T00:00:00Z",
  };
  const http = fakeHttp({
    "/user": { login: "alice" },
    "/user/orgs": [{ login: "acme" }],
    "/user/repos": [repo],
    "/repos/o/r/branches": [{ name: "main", commit: { sha: "abcdef1234", message: "init" } }, { name: "dev" }],
  });
  const ns = await gh.listNamespaces({ token: "t" }, {}, http);
  assert.deepEqual(ns.items.map((n) => n.id), ["alice", "acme"]);
  const repos = await gh.listRepos({ token: "t" }, undefined, {}, http);
  assert.equal(repos.items[0].path, "o/r");
  assert.equal(repos.items[0].cloneSsh, "git@github.com:o/r.git");
  assert.equal(repos.items[0].namespace, "o");
  const branches = await gh.listBranches({ token: "t" }, repos.items[0], {}, http);
  assert.equal(branches.items[0].default, true);
  assert.equal(branches.items[0].commit.shortId, "abcdef1");
});

/* ───────── Gitee ───────── */

const giteeIssue = {
  id: 1, number: 3, title: "登录失败", state: "open",
  user: { login: "bob" }, assignee: { login: "alice" }, labels: [{ name: "bug" }],
  body: "x", html_url: "https://gitee.com/o/r/issues/3",
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z",
};

test("gitee listWorkItems merges issues and pull requests by updatedAt", async () => {
  const pr = { id: 9, number: 9, title: "PR", state: "open", user: { login: "bob" }, head: { ref: "feat" }, base: { ref: "main" }, updated_at: "2026-01-03T00:00:00Z" };
  const http = fakeHttp({ "/repos/o/r/issues": [giteeIssue], "/repos/o/r/pulls": [pr] });
  const page = await gitee.listWorkItems({ token: "t" }, { kind: "repo", id: "o/r", label: "o/r" }, {}, {}, http);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].key, "9");
  assert.equal(page.items[0].kind, "pr");
  assert.equal(page.items[0].pr.sourceBranch, "feat");
  assert.equal(page.items[1].kind, undefined);
});

test("gitee merged pull request normalizes to state other", async () => {
  const http = fakeHttp({ "/repos/o/r/pulls/9": { id: 9, number: 9, title: "PR", state: "merged", head: { ref: "feat" }, base: { ref: "main" } } });
  const pr = await gitee.getPullRequest({ token: "t" }, { id: "o/r", name: "r", path: "o/r" }, "9", http);
  assert.equal(pr.state, "other");
  assert.equal(pr.status, "merged");
  assert.equal(pr.pr.merged, true);
});

test("gitee listWorkItems maps state/labels and filters keyword locally", async () => {
  const http = fakeHttp({ "/repos/o/r/issues": [giteeIssue, { ...giteeIssue, number: 4, title: "other" }] }, { total_count: "2" });
  const page = await gitee.listWorkItems({ token: "t" }, { kind: "repo", id: "o/r", label: "o/r" }, { keyword: "登录" }, {}, http);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].key, "3");
  assert.equal(page.items[0].id, "3");
  assert.equal(page.items[0].state, "open");
  assert.equal(page.total, 2);
  assert.equal(http.calls[0].opts.query.access_token, "t");
});

test("gitee issue number as string code stays a string (no #NaN)", async () => {
  /* real-world Gitee issues carry a string code ("I1Z9AB"-style) in `number`;
   * id/key must keep the code (get/comments key on it) and number stays undefined. */
  const http = fakeHttp({ "/repos/o/r/issues": [{ ...giteeIssue, id: 10423850, number: "I1Z9AB" }] }, { total_count: "1" });
  const page = await gitee.listWorkItems({ token: "t" }, { kind: "repo", id: "o/r", label: "o/r" }, {}, {}, http);
  const it = page.items[0];
  assert.equal(it.id, "I1Z9AB");
  assert.equal(it.key, "I1Z9AB");
  assert.equal(it.number, undefined);
  assert.notEqual(it.key, "NaN");
});

test("gitee repos derive clone URLs and map fields", async () => {
  const http = fakeHttp({
    "/user/repos": [{ id: 1, full_name: "o/r", name: "r", namespace: { path: "o" }, default_branch: "master", html_url: "https://gitee.com/o/r", description: "d" }],
  });
  const page = await gitee.listRepos({ token: "t" }, undefined, {}, http);
  assert.equal(page.items[0].path, "o/r");
  assert.equal(page.items[0].cloneHttp, "https://gitee.com/o/r.git");
  assert.equal(page.items[0].cloneSsh, "git@gitee.com:o/r.git");
  assert.equal(page.items[0].namespace, "o");
});

test("gitee branches mapping", async () => {
  const http = fakeHttp({ "/repos/o/r/branches": [{ name: "master", commit: { sha: "1234567890", message: "m" } }] });
  const page = await gitee.listBranches({ token: "t" }, { id: "o/r", name: "r", path: "o/r", defaultBranch: "master" }, {}, http);
  assert.equal(page.items[0].default, true);
  assert.equal(page.items[0].commit.shortId, "1234567");
});

/* ───────── GitLab ───────── */

const glIssue = {
  id: 1, iid: 5, title: "Bug", state: "opened",
  author: { username: "bob" }, assignee: { username: "alice" },
  labels: ["bug", "p0"], description: "d", web_url: "https://gitlab.com/g/p/-/issues/5",
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z",
};

test("gitlab merge request maps merged state and branches", async () => {
  const mr = { iid: 5, title: "MR", state: "merged", author: { username: "bob" }, labels: [], description: "d", web_url: "u", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", source_branch: "feat", target_branch: "main" };
  const http = fakeHttp({ "/projects/g%2Fp/merge_requests/5": mr });
  const item = await gl.getPullRequest({ token: "t" }, { id: "g/p", name: "p", path: "g/p" }, "5", http);
  assert.equal(item.kind, "pr");
  assert.equal(item.state, "other");
  assert.equal(item.pr.merged, true);
  assert.equal(item.pr.sourceBranch, "feat");
  assert.equal(item.pr.targetBranch, "main");
});

test("gitlab pull request list keeps merged under closed", async () => {
  const http = fakeHttp({
    "/projects/g%2Fp/merge_requests": [
      { iid: 1, title: "open", state: "opened" },
      { iid: 2, title: "merged", state: "merged" },
      { iid: 3, title: "closed", state: "closed" },
    ],
  });
  const page = await gl.listPullRequests({ token: "t" }, { id: "g/p", name: "p", path: "g/p" }, { state: "closed" }, http);
  assert.equal(page.items.length, 2);
});

test("gitlab listWorkItems maps fields and pagination", async () => {
  const http = fakeHttp({ "/projects/g%2Fp/issues": [glIssue] }, { "x-total": "9", "x-total-pages": "2" });
  const page = await gl.listWorkItems({ token: "t" }, { kind: "repo", id: "g/p", label: "g/p" }, {}, { page: 1 }, http);
  assert.equal(page.items[0].key, "5");
  assert.equal(page.items[0].state, "open");
  assert.deepEqual(page.items[0].tags, ["bug", "p0"]);
  assert.equal(page.total, 9);
  assert.equal(page.hasMore, true);
  assert.equal(http.calls[0].path, "/projects/g%2Fp/issues");
});

test("gitlab repos and branches mapping (self-hosted base)", async () => {
  const http = fakeHttp({
    "/projects": [{
      id: 3, path_with_namespace: "g/p", name: "p", namespace: { full_path: "g" },
      default_branch: "main", web_url: "https://gitlab.example/g/p",
      ssh_url_to_repo: "git@gitlab.example:g/p.git", http_url_to_repo: "https://gitlab.example/g/p.git",
      last_activity_at: "2026-01-01T00:00:00Z",
    }],
    "/projects/3/repository/branches": [{ name: "main", default: true, commit: { id: "abcdef123", short_id: "abcdef12", title: "init" } }],
  });
  const page = await gl.listRepos({ token: "t", baseUrl: "https://gitlab.example" }, undefined, {}, http);
  assert.equal(page.items[0].id, "3");
  assert.equal(page.items[0].namespace, "g");
  assert.equal(page.items[0].cloneHttp, "https://gitlab.example/g/p.git");
  assert.equal(gl.webBase({ token: "t", baseUrl: "https://gitlab.example/api/v4" }), "https://gitlab.example");
  assert.equal(gl.apiBase({ baseUrl: "https://gitlab.example" }), "https://gitlab.example/api/v4");
  const branches = await gl.listBranches({ token: "t" }, page.items[0], {}, http);
  assert.equal(branches.items[0].default, true);
});

/* ───────── contract ───────── */

test("builtin providers expose a consistent contract", () => {
  const ids = BUILTIN_PROVIDERS.map((p) => p.id);
  assert.deepEqual(ids, ["backlog", "yunxiao", "github", "gitee", "gitlab", "coding", "atomgit", "cnb", "gitea", "bitbucket",
    "jira", "linear", "azureboards", "tapd", "youtrack", "feishu-project"]);
  for (const p of BUILTIN_PROVIDERS) {
    assert.equal(p.contract, 1);
    assert.ok(p.capabilities.auth.length === 0 || p.capabilities.auth.includes("pat"), `${p.id} declares its auth`);
    assert.equal(typeof p.httpFor, "function");
    assert.ok(p.capabilities.workItems, `${p.id} has work items`);
    /* Pure work-item platforms intentionally have no code capability. */
    if (p.capabilities.code) assert.equal(typeof p.httpFor, "function", `${p.id} has httpFor`);
    else {
      assert.ok(p.capabilities.workItems, `${p.id} has work items without code`);
      assert.deepEqual(p.capabilities.clone, [], `${p.id} has no clone methods`);
    }
    for (const f of p.capabilities.workItems.filters) {
      assert.ok(["text", "multi", "user", "tags", "bool", "range"].includes(f.kind));
      if (f.kind === "multi") assert.ok(Array.isArray(f.options) && f.options.length > 0);
    }
    if (p.capabilities.code?.mergeRequests === "write") assert.equal(typeof p.code.createMR, "function");
    const d = describeProvider(p);
    assert.equal(d.id, p.id);
    assert.equal(d.defaults.branch, "{type}_{id}");
    if (p.capabilities.auth.length > 0) assert.ok(d.auth.pat.fields.length > 0);
    if (p.auth.oauth?.mode === "client-credentials") assert.ok(d.auth.oauth.clientFields.length >= 2);
    if (p.auth.oauth?.mode === "device-code") assert.ok(d.auth.oauth.clientFields.length >= 1);
  }
});

/* ───────── work-item writes ───────── */

test("github: issue writes use POST/PATCH/comments and resolve milestones", async () => {
  const http = fakeHttp({
    "/repos/o/r/milestones": [{ number: 4, title: "v1" }],
    "/repos/o/r/issues": { ...ghIssue, number: 12, title: "New" },
    "/repos/o/r/issues/12": { ...ghIssue, number: 12, state: "closed" },
    "/repos/o/r/issues/12/comments": { id: 99, body: "hi", user: { login: "alice" } },
  });
  const cfg = { token: "t" };
  const scope = { kind: "repo", id: "o/r", label: "o/r" };
  const created = await gh.createWorkItem(cfg, scope, { title: "New", labels: ["bug"], assignees: ["alice"], milestone: "v1" }, http);
  assert.equal(created.key, "12");
  const post = http.calls.find((c) => c.path === "/repos/o/r/issues" && c.opts?.method === "POST");
  assert.equal(post.opts.body.milestone, 4);
  assert.deepEqual(post.opts.body.labels, ["bug"]);

  const item = { ...created, scope };
  const updated = await gh.updateWorkItem(cfg, item, { status: "closed" }, http);
  assert.equal(updated.state, "closed");
  const patch = http.calls.find((c) => c.path === "/repos/o/r/issues/12" && c.opts?.method === "PATCH");
  assert.equal(patch.opts.body.state, "closed");

  const c = await gh.addWorkItemComment(cfg, item, "hi", http);
  assert.equal(c.body, "hi");
});

test("github: an unknown status is rejected instead of guessed", async () => {
  const item = { id: "1", key: "1", scope: { kind: "repo", id: "o/r", label: "o/r" } };
  await assert.rejects(() => gh.updateWorkItem({ token: "t" }, item, { status: "weird" }, fakeHttp({})), /unsupported status/);
});

test("gitlab: issue writes resolve assignee/milestone ids and use state_event", async () => {
  const proj = encodeURIComponent("o/r");
  const http = fakeHttp({
    "/users": [{ id: 5, username: "alice" }],
    [`/projects/${proj}/milestones`]: [{ id: 2, title: "v1" }],
    [`/projects/${proj}/issues`]: { iid: 9, title: "New", state: "opened", labels: [], author: { username: "bob" } },
    [`/projects/${proj}/issues/9`]: { iid: 9, title: "New", state: "closed", labels: [], author: { username: "bob" } },
    [`/projects/${proj}/issues/9/notes`]: { id: 1, body: "hi", author: { username: "alice" } },
  });
  const cfg = { token: "t" };
  const scope = { kind: "repo", id: "o/r", label: "o/r" };
  const created = await gl.createWorkItem(cfg, scope, { title: "New", labels: ["bug"], assignees: ["alice"], milestone: "v1" }, http);
  assert.equal(created.key, "9");
  const post = http.calls.find((c) => c.path === `/projects/${proj}/issues` && c.opts?.method === "POST");
  assert.deepEqual(post.opts.body.assignee_ids, [5]);
  assert.equal(post.opts.body.milestone_id, 2);
  assert.equal(post.opts.body.labels, "bug");

  const item = { ...created, scope };
  const updated = await gl.updateWorkItem(cfg, item, { status: "closed" }, http);
  assert.equal(updated.state, "closed");
  const put = http.calls.find((c) => c.path === `/projects/${proj}/issues/9` && c.opts?.method === "PUT");
  assert.equal(put.opts.body.state_event, "close");

  const c = await gl.addWorkItemComment(cfg, item, "hi", http);
  assert.equal(c.body, "hi");
  await gl.deleteWorkItem(cfg, item, http);
  assert.ok(http.calls.some((c) => c.path === `/projects/${proj}/issues/9` && c.opts?.method === "DELETE"));
});

/* ───────── Linear (GraphQL writes) ───────── */

function gqlHttp(responses) {
  const calls = [];
  return {
    calls,
    baseUrl: "https://api.linear.app",
    async req() { throw new Error("Linear has no REST surface"); },
    async json(path, opts) {
      calls.push({ path, opts });
      const q = String(opts?.body?.query || "");
      for (const [needle, value] of responses) if (q.includes(needle)) return value;
      throw new Error("unexpected GraphQL: " + q.slice(0, 100));
    },
  };
}

const linearIssue = {
  id: "i1", identifier: "ABC-1", title: "New", description: "d", url: "https://linear.app/x",
  state: { name: "Todo", type: "unstarted" }, labels: { nodes: [] }, team: { id: "t1", name: "T", key: "ABC" },
};
const linearIssueDone = { ...linearIssue, state: { name: "Done", type: "completed" } };

test("linear: create resolves state/user/label ids and maps the mutation result", async () => {
  const http = gqlHttp([
    ["team(id: $id) { states", { data: { team: { states: { nodes: [{ id: "s1", name: "Todo" }] } } } }],
    ["query Users", { data: { users: { nodes: [{ id: "u1", name: "Alice" }] } } }],
    ["team(id: $id) { labels", { data: { team: { labels: { nodes: [{ id: "l1", name: "bug" }] } } } }],
    ["issueCreate", { data: { issueCreate: { success: true, issue: linearIssue } } }],
  ]);
  const created = await linear.createWorkItem({ token: "t" }, { kind: "project", id: "t1", label: "T" },
    { title: "New", status: "Todo", assignees: ["Alice"], labels: ["bug"], priority: "High" }, http);
  assert.equal(created.key, "ABC-1");
  const mutation = http.calls.find((c) => String(c.opts?.body?.query).includes("issueCreate"));
  assert.deepEqual(mutation.opts.body.variables.input, { teamId: "t1", title: "New", stateId: "s1", assigneeId: "u1", labelIds: ["l1"], priority: 2 });
});

test("linear: update sends only the present patch fields", async () => {
  const http = gqlHttp([
    ["team(id: $id) { states", { data: { team: { states: { nodes: [{ id: "s2", name: "Done" }] } } } }],
    ["issueUpdate", { data: { issueUpdate: { success: true, issue: linearIssueDone } } }],
  ]);
  const item = { ...linear.mapWorkItem(linearIssue, { kind: "project", id: "t1", label: "T" }) };
  const updated = await linear.updateWorkItem({ token: "t" }, item, { status: "Done" }, http);
  assert.equal(updated.state, "closed");
  const mutation = http.calls.find((c) => String(c.opts?.body?.query).includes("issueUpdate"));
  assert.deepEqual(mutation.opts.body.variables, { id: "i1", input: { stateId: "s2" } });
});

test("linear: comment and archive call their mutations", async () => {
  const http = gqlHttp([
    ["commentCreate", { data: { commentCreate: { success: true, comment: { id: "c1", body: "hi", createdAt: "2026-01-01T00:00:00Z" } } } }],
    ["issueArchive", { data: { issueArchive: { success: true } } }],
  ]);
  const item = linear.mapWorkItem(linearIssue, { kind: "project", id: "t1", label: "T" });
  const c = await linear.addWorkItemComment({ token: "t" }, item, "hi", http);
  assert.equal(c.body, "hi");
  await linear.archiveWorkItem({ token: "t" }, item, http);
});
