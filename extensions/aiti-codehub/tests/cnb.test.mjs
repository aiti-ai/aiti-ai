/**
 * CNB adapter tests: nested-path REST mapping (repos / branches / contents /
 * issues) plus the parent-compare fallback used for commit files.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as cnb from "../providers/cnb/api.ts";

function fakeHttp(routes) {
  const calls = [];
  const pick = (path) => {
    if (path in routes) return routes[path];
    for (const k of Object.keys(routes)) if (k.endsWith("*") && path.startsWith(k.slice(0, -1))) return routes[k];
    return undefined;
  };
  return {
    calls,
    baseUrl: "https://api.cnb.cool",
    async req(path, opts) {
      calls.push({ path, opts });
      return { data: pick(path), status: 200, headers: new Headers() };
    },
    async json(path, opts) {
      calls.push({ path, opts });
      return pick(path);
    },
  };
}

test("cnb: getUser maps username/nickname/avatar", async () => {
  const http = fakeHttp({ "/user": { id: "u1", username: "alice", nickname: "Alice", avatar: "https://a/b.png" } });
  const me = await cnb.getUser({ token: "t" }, http);
  assert.equal(me.provider, "cnb");
  assert.equal(me.username, "alice");
  assert.equal(me.displayName, "Alice");
});

test("cnb: listNamespaces merges the personal login with groups", async () => {
  const http = fakeHttp({
    "/user": { username: "alice" },
    "/user/groups": [{ id: "g1", name: "acme", path: "acme" }],
  });
  const page = await cnb.listNamespaces({ token: "t" }, {}, http);
  assert.deepEqual(page.items.map((n) => n.id), ["alice", "acme"]);
});

test("cnb: listRepos maps path/clone/web and passes search", async () => {
  const http = fakeHttp({
    "/user/repos": [{ name: "repo", path: "acme/repo", web_url: "https://cnb.cool/acme/repo", description: "d", updated_at: "2026-01-01T00:00:00Z" }],
  });
  const page = await cnb.listRepos({ token: "t" }, undefined, { q: "re" }, http);
  const repo = page.items[0];
  assert.equal(repo.path, "acme/repo");
  assert.equal(repo.cloneHttp, "https://cnb.cool/acme/repo.git");
  assert.equal(repo.cloneSsh, "git@cnb.cool:acme/repo.git");
  assert.equal(repo.webUrl, "https://cnb.cool/acme/repo");
  assert.equal(http.calls[0].opts.query.search, "re");
});

test("cnb: getRepo fetches the default branch from /git/head", async () => {
  const http = fakeHttp({
    "/acme/repo": { name: "repo", path: "acme/repo" },
    "/acme/repo/-/git/head": { name: "main", protected: true },
  });
  const repo = await cnb.getRepo({ token: "t" }, "acme/repo", http);
  assert.equal(repo.defaultBranch, "main");
});

test("cnb: branches/tree/file/commits map nested paths", async () => {
  const repo = { id: "acme/repo", name: "repo", path: "acme/repo", defaultBranch: "main" };
  const http = fakeHttp({
    "/acme/repo/-/git/branches": [{ name: "main", commit: { sha: "abcdef1234" }, protected: true }],
    "/acme/repo/-/git/contents/src": { type: "tree", entries: [{ name: "a.ts", path: "src/a.ts", type: "blob", sha: "s1" }] },
    "/acme/repo/-/git/contents/src/a.ts": { type: "blob", content: Buffer.from("hi").toString("base64"), encoding: "base64", size: 2 },
    "/acme/repo/-/git/commits": [{ sha: "abcdef1234", commit: { message: "fix\nbody", author: { name: "amy", date: "2026-01-01" } }, parents: [{ sha: "p1" }] }],
  });
  const branches = await cnb.listBranches({ token: "t" }, repo, {}, http);
  assert.equal(branches.items[0].default, true);
  assert.equal(branches.items[0].protected, true);
  const tree = await cnb.listTree({ token: "t" }, repo, { path: "src" }, http);
  assert.equal(tree[0].type, "file");
  assert.equal(tree[0].path, "src/a.ts");
  const file = await cnb.getFile({ token: "t" }, repo, { path: "src/a.ts" }, http);
  assert.equal(Buffer.from(file.content, "base64").toString(), "hi");
  const commits = await cnb.listCommits({ token: "t" }, repo, {}, http);
  assert.equal(commits.items[0].shortSha, "abcdef1");
  assert.deepEqual(commits.items[0].parents, ["p1"]);
});

test("cnb: getCommit uses the parent compare for file diffs", async () => {
  const repo = { id: "acme/repo", name: "repo", path: "acme/repo" };
  const http = fakeHttp({
    "/acme/repo/-/git/commits/abcdef1": { sha: "abcdef1", commit: { message: "feat" }, parents: [{ sha: "p1" }] },
    "/acme/repo/-/git/compare/p1...abcdef1": { files: [{ path: "a.ts", status: "add", additions: 2, deletions: 0, patch: "@@ +hi" }] },
  });
  const d = await cnb.getCommit({ token: "t" }, repo, { sha: "abcdef1" }, http);
  assert.equal(d.files[0].status, "added");
  assert.equal(d.stats.total, 1);
});

test("cnb: issues map state/labels/assignee and build the web url", async () => {
  const scope = { kind: "repo", id: "acme/repo", label: "acme/repo" };
  const http = fakeHttp({
    "/acme/repo/-/issues": [
      { number: 7, title: "Bug", state: "open", labels: [{ name: "bug" }], assignees: [{ username: "bob" }], author: { username: "eve" }, created_at: "2026-01-01T00:00:00Z" },
      { number: 8, title: "Done", state: "closed" },
    ],
  });
  const page = await cnb.listWorkItems({ token: "t" }, scope, { keyword: "Bug" }, {}, http);
  assert.equal(page.items.length, 2); // keyword is filtered server-side
  assert.equal(page.items[0].key, "7");
  assert.equal(page.items[0].state, "open");
  assert.equal(page.items[1].state, "closed");
  assert.equal(page.items[0].tags[0], "bug");
  assert.equal(page.items[0].assignee, "bob");
  assert.equal(page.items[0].webUrl, "https://cnb.cool/acme/repo/issues/7");
  const closed = await cnb.listWorkItems({ token: "t" }, scope, { excludeTerminal: true }, {}, http);
  assert.equal(closed.items.length, 1);
  assert.equal(closed.items[0].state, "open");
  assert.equal(http.calls[0].opts.query.keyword, "Bug");
});

test("cnb: issue detail keeps the markdown body and comments map authors", async () => {
  const scope = { kind: "repo", id: "acme/repo", label: "acme/repo" };
  const http = fakeHttp({
    "/acme/repo/-/issues/7": { number: 7, title: "Bug", state: "closed", body: "**详情**" },
    "/acme/repo/-/issues/7/comments": [{ id: "c1", body: "looks good", author: { username: "carol" }, created_at: "2026-01-02T00:00:00Z" }],
  });
  const item = await cnb.getWorkItem({ token: "t" }, scope, "7", http);
  assert.equal(item.state, "closed");
  assert.equal(item.descriptionFormat, "markdown");
  assert.equal(item.description, "**详情**");
  const comments = await cnb.listComments({ token: "t" }, item, http);
  assert.equal(comments[0].author, "carol");
  assert.equal(comments[0].body, "looks good");
});

test("cnb: a 403 with errmsg surfaces the readable message", async () => {
  const { createHttp } = await import("../server/http.ts");
  const fetchImpl = async () =>
    new Response(JSON.stringify({ errcode: 10023, errmsg: "The token's authorization scope does not match this request." }), {
      status: 403,
      headers: { "content-type": "application/json" },
    });
  const http = createHttp("https://api.cnb.cool", { headers: { authorization: "Bearer t" }, fetchImpl });
  await assert.rejects(() => http.json("/user"), (e) => {
    assert.equal(e.status, 403);
    assert.equal(e.code, "forbidden");
    assert.match(e.message, /authorization scope does not match/);
    return true;
  });
});

test("cnb: commit detail prefers the API stats and keeps file patches", async () => {
  const repo = { id: "acme/repo", name: "repo", path: "acme/repo" };
  const http = fakeHttp({
    "/acme/repo/-/git/commits/abc": {
      sha: "abc",
      commit: { message: "feat" },
      parents: [{ sha: "p1" }],
      stats: { additions: 4, deletions: 106, total: 110 },
      files: [{ path: "a.ts", status: "modify", additions: 2, deletions: 106, patch: "@@ -1 +1 @@" }],
    },
  });
  const d = await cnb.getCommit({ token: "t" }, repo, { sha: "abc" }, http);
  assert.deepEqual(d.stats, { additions: 4, deletions: 106, total: 110 });
  assert.equal(d.files[0].status, "modified");
  assert.match(d.files[0].patch, /@@/);
  // the inline files save the compare round-trip
  assert.equal(http.calls.length, 1);
});

test("cnb: forked_from_repo marks a repository as a fork", async () => {
  const http = fakeHttp({
    "/user/repos": [{ name: "r", path: "me/r", forked_from_repo: { path: "up/r" } }, { name: "own", path: "me/own" }],
  });
  const page = await cnb.listForks({ token: "t" }, {}, http);
  assert.deepEqual(page.items.map((r) => r.path), ["me/r"]);
});

test("cnb: issue writes use POST / PATCH / comments and map the response", async () => {
  const http = fakeHttp({
    "/o/r/-/issues": { number: 4, title: "New", state: "open", body: "b" },
    "/o/r/-/issues/4": { number: 4, title: "Renamed", state: "closed", body: "b" },
    "/o/r/-/issues/4/comments": { id: "c1", body: "hi", author: { username: "alice" } },
  });
  const cfg = { token: "t" };
  const scope = { kind: "repo", id: "o/r", label: "o/r" };
  const created = await cnb.createWorkItem(cfg, scope, { title: "New", description: "b" }, http);
  assert.equal(created.key, "4");
  assert.equal(http.calls[0].opts.method, "POST");
  assert.equal(http.calls[0].opts.body.title, "New");

  const item = { ...created, scope };
  const updated = await cnb.updateWorkItem(cfg, item, { status: "closed" }, http);
  assert.equal(updated.state, "closed");
  assert.equal(http.calls[1].opts.body.state, "closed");

  const c = await cnb.addWorkItemComment(cfg, item, "hi", http);
  assert.equal(c.body, "hi");
});
