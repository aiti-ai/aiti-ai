/**
 * Gitea / Forgejo adapter tests: instance URL handling, paging headers, browsing and
 * issue mapping. Shapes mirror live codeberg.org responses (see the plan doc §2.2).
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as gitea from "../providers/gitea/api.ts";
import { giteaProvider } from "../providers/gitea/index.ts";

function fakeHttp(routes, headers = {}) {
  const calls = [];
  const pick = (path) => {
    if (path in routes) return routes[path];
    for (const k of Object.keys(routes)) if (k.endsWith("*") && path.startsWith(k.slice(0, -1))) return routes[k];
    return undefined;
  };
  return {
    calls,
    baseUrl: "https://codeberg.org/api/v1",
    async req(path, opts) {
      calls.push({ path, opts });
      const data = pick(path);
      if (data instanceof Error) throw data;
      return { data, status: 200, headers: new Headers(headers) };
    },
    async json(path, opts) {
      calls.push({ path, opts });
      const data = pick(path);
      if (data instanceof Error) throw data;
      return data;
    },
  };
}

test("gitea: apiBase appends /api/v1 once and requires an instance URL", () => {
  assert.equal(gitea.apiBase({ baseUrl: "https://codeberg.org" }), "https://codeberg.org/api/v1");
  assert.equal(gitea.apiBase({ baseUrl: "https://codeberg.org/" }), "https://codeberg.org/api/v1");
  assert.equal(gitea.apiBase({ baseUrl: "https://git.example.com/api/v1" }), "https://git.example.com/api/v1");
  assert.throws(() => gitea.apiBase({}), /instance address/);
});

test("gitea: getUser + namespaces merge the account with its organisations", async () => {
  const http = fakeHttp({
    "/user": { id: 7, login: "alice", full_name: "Alice", avatar_url: "https://x/a.png" },
    "/user/orgs": [{ username: "acme", full_name: "ACME" }],
  });
  const me = await gitea.getUser({ baseUrl: "https://g.example", token: "t" }, http);
  assert.equal(me.provider, "gitea");
  assert.equal(me.username, "alice");
  const ns = await gitea.listNamespaces({ baseUrl: "https://g.example", token: "t" }, {}, http);
  assert.deepEqual(ns.items.map((n) => n.id), ["alice", "acme"]);
});

test("gitea: repos derive clone URLs and paging from headers", async () => {
  const http = fakeHttp(
    {
      "/user/repos": [
        {
          id: 1,
          name: "r",
          full_name: "o/r",
          owner: { login: "o" },
          default_branch: "main",
          html_url: "https://codeberg.org/o/r",
          clone_url: "https://codeberg.org/o/r.git",
          ssh_url: "git@codeberg.org:o/r.git",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    },
    { "x-total-count": "12", "x-hasmore": "true" },
  );
  const page = await gitea.listRepos({ baseUrl: "https://codeberg.org", token: "t" }, undefined, {}, http);
  assert.equal(page.items[0].cloneSsh, "git@codeberg.org:o/r.git");
  assert.equal(page.items[0].namespace, "o");
  assert.equal(page.total, 12);
  assert.equal(page.hasMore, true);
  assert.equal(http.calls[0].opts.query.limit, 50);
});

test("gitea: branches carry the commit summary natively", async () => {
  const http = fakeHttp({
    "/repos/o/r/branches": [
      { name: "main", protected: true, commit: { id: "abcdef1234", message: "init\nbody", author: { name: "amy" }, timestamp: "2026-01-01T00:00:00Z" } },
    ],
  });
  const page = await gitea.listBranches({ baseUrl: "https://g.example", token: "t" }, { id: "o/r", name: "r", path: "o/r", defaultBranch: "main" }, {}, http);
  assert.equal(page.items[0].default, true);
  assert.equal(page.items[0].protected, true);
  assert.equal(page.items[0].commit.shortId, "abcdef1");
  assert.equal(page.items[0].commit.author, "amy");
});

test("gitea: contents handle the array (dir) and object (file) shapes", async () => {
  const repo = { id: "o/r", name: "r", path: "o/r", defaultBranch: "main" };
  const http = fakeHttp({
    "/repos/o/r/contents": [{ name: "a.ts", path: "a.ts", type: "file", size: 2, sha: "s1" }],
    "/repos/o/r/contents/a.ts": { name: "a.ts", path: "a.ts", type: "file", size: 2, content: Buffer.from("hi").toString("base64"), encoding: "base64" },
  });
  const tree = await gitea.listTree({ baseUrl: "https://g.example", token: "t" }, repo, {}, http);
  assert.equal(tree[0].type, "file");
  const file = await gitea.getFile({ baseUrl: "https://g.example", token: "t" }, repo, { path: "a.ts" }, http);
  assert.equal(Buffer.from(file.content, "base64").toString(), "hi");
});

test("gitea: commit diff is parsed from the unified diff endpoint", async () => {
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "index 111..222 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1 +1,2 @@",
    "-old",
    "+new",
    "+extra",
    "diff --git a/gone.txt b/gone.txt",
    "deleted file mode 100644",
    "--- a/gone.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-bye",
  ].join("\n");
  const http = fakeHttp({
    "/repos/o/r/git/commits/abc": { sha: "abc", commit: { message: "fix" }, parents: [{ sha: "p1" }] },
    "/repos/o/r/git/commits/abc.diff": diff,
  });
  const d = await gitea.getCommit({ baseUrl: "https://g.example", token: "t" }, { id: "o/r", name: "r", path: "o/r" }, { sha: "abc" }, http);
  assert.equal(d.files.length, 2);
  assert.equal(d.files[0].path, "a.ts");
  assert.equal(d.files[0].additions, 2);
  assert.equal(d.files[0].deletions, 1);
  assert.equal(d.files[1].status, "deleted");
  assert.equal(d.stats.additions, 2);
});

test("gitea: issues map labels/assignee and keep pull requests tagged", async () => {
  const http = fakeHttp({
    "/repos/o/r/issues": [
      { id: 5, number: 5, title: "登录失败", state: "open", user: { login: "bob" }, assignee: { login: "amy" }, labels: [{ name: "bug" }], body: "x", html_url: "https://g/o/r/issues/5", pull_request: null },
      { id: 6, number: 6, title: "other", state: "closed", pull_request: null },
      { id: 7, number: 7, title: "a PR", state: "open", pull_request: { merged: false } },
    ],
  });
  const scope = { kind: "repo", id: "o/r", label: "o/r" };
  const page = await gitea.listWorkItems({ baseUrl: "https://g.example", token: "t" }, scope, { keyword: "登录", excludeTerminal: true }, {}, http);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].key, "5");
  assert.equal(page.items[0].assignee, "amy");
  assert.deepEqual(page.items[0].tags, ["bug"]);
  assert.equal(page.items[1].kind, "pr");
  assert.equal(page.items[1].type, "PR");
  assert.equal(http.calls[0].opts.query.q, "登录");
  assert.equal(http.calls[0].opts.query.state, "open");
});

test("gitea: comments keep the markdown body and author", async () => {
  const http = fakeHttp({
    "/repos/o/r/issues/5/comments": [{ id: 11, body: "looks good", user: { login: "carol" }, created_at: "2026-01-02T00:00:00Z" }],
  });
  const item = { id: "5", key: "5", title: "t", type: "Issue", status: "open", state: "open", tags: [], scope: { kind: "repo", id: "o/r", label: "o/r" } };
  const list = await gitea.listComments({ baseUrl: "https://g.example", token: "t" }, item, http);
  assert.equal(list[0].author, "carol");
  assert.equal(list[0].bodyFormat, "markdown");
});

test("gitea: the provider requires an instance URL in its PAT form", () => {
  const d = giteaProvider.auth.pat;
  assert.equal(d.fields[0].key, "baseUrl");
  assert.equal(d.fields[0].required, true);
  assert.equal(giteaProvider.allowsCustomBaseUrl, true);
  assert.equal(giteaProvider.capabilities.workItems.scope, "repo");
});

test("gitea: merge sends the Do body and re-reads the pull request", async () => {
  const http = fakeHttp({
    "/repos/o/r/pulls/7/merge": { merged: true },
    "/repos/o/r/pulls/7": { number: 7, title: "PR", state: "closed", merged: true, head: { ref: "a" }, base: { ref: "b" } },
  });
  const pr = await gitea.mergePullRequest({ baseUrl: "https://g.example", token: "t" }, { id: "o/r", name: "r", path: "o/r" }, "7", { mergeMethod: "squash" }, http);
  const call = http.calls.find((c) => c.path === "/repos/o/r/pulls/7/merge");
  assert.equal(call.opts.method, "POST");
  assert.equal(call.opts.body.Do, "squash");
  assert.equal(pr.pr.merged, true);
  assert.equal(pr.state, "other");
});

test("gitea: issue writes resolve label/milestone names and map the response", async () => {
  const http = fakeHttp({
    "/repos/o/r/labels": [{ id: 11, name: "bug" }, { id: 12, name: "ui" }],
    "/repos/o/r/milestones": [{ id: 3, title: "v1" }],
    "/repos/o/r/issues": { number: 5, title: "New", state: "open", assignees: [{ login: "alice" }] },
    "/repos/o/r/issues/5": { number: 5, title: "Renamed", state: "closed" },
    "/repos/o/r/issues/5/comments": { id: 9, body: "hi", user: { login: "alice" } },
  });
  const cfg = { baseUrl: "https://g.example", token: "t" };
  const scope = { kind: "repo", id: "o/r", label: "o/r" };
  const created = await gitea.createWorkItem(cfg, scope, { title: "New", labels: ["bug"], milestone: "v1", assignees: ["alice"] }, http);
  assert.equal(created.key, "5");
  const createCall = http.calls.find((c) => c.path === "/repos/o/r/issues" && c.opts?.method === "POST");
  assert.deepEqual(createCall.opts.body.labels, [11]);
  assert.equal(createCall.opts.body.milestone, 3);
  assert.deepEqual(createCall.opts.body.assignees, ["alice"]);

  const item = { ...created, scope };
  const updated = await gitea.updateWorkItem(cfg, item, { status: "closed" }, http);
  assert.equal(updated.status, "closed");
  const patchCall = http.calls.find((c) => c.path === "/repos/o/r/issues/5" && c.opts?.method === "PATCH");
  assert.equal(patchCall.opts.body.state, "closed");

  const c = await gitea.addWorkItemComment(cfg, item, "hi", http);
  assert.equal(c.body, "hi");
  await gitea.deleteWorkItem(cfg, item, http);
  assert.ok(http.calls.some((c) => c.path === "/repos/o/r/issues/5" && c.opts?.method === "DELETE"));
});

test("gitea: an unknown label is rejected instead of silently dropped", async () => {
  const http = fakeHttp({ "/repos/o/r/labels": [] });
  await assert.rejects(
    () => gitea.createWorkItem({ baseUrl: "https://g.example", token: "t" }, { kind: "repo", id: "o/r", label: "o/r" }, { title: "x", labels: ["nope"] }, http),
    /unknown label/,
  );
});
