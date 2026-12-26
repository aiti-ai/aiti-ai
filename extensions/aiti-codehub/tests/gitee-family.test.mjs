/**
 * Gitee-family (v5) dialect tests: the three providers share one mapping implementation,
 * so this file guards the dialect-specific path building, error-body tolerance and the
 * clone/web URL derivation rules.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as gitee from "../providers/gitee/api.ts";
import * as atomgit from "../providers/atomgit/api.ts";
import { describeProvider } from "../server/contract.ts";
import { BUILTIN_PROVIDERS } from "../providers/index.ts";

function fakeHttp(routes) {
  const calls = [];
  const pick = (path) => {
    if (path in routes) return routes[path];
    for (const k of Object.keys(routes)) if (k.endsWith("*") && path.startsWith(k.slice(0, -1))) return routes[k];
    return undefined;
  };
  return {
    calls,
    baseUrl: "https://api.example.com",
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

const repoRow = { id: 1, full_name: "o/r", name: "r", namespace: { path: "o" }, default_branch: "main", description: "d" };

test("gitee-family: every dialect derives web + clone URLs from its own host", async () => {
  const cases = [
    { api: gitee, host: "gitee.com", orgsPath: "/user/orgs" },
    { api: atomgit, host: "atomgit.com", orgsPath: "/users/orgs" },
  ];
  for (const c of cases) {
    const http = fakeHttp({ "/user": { login: "alice" }, [c.orgsPath]: [{ login: "acme" }], "/user/repos": [repoRow] });
    const ns = await c.api.listNamespaces({ token: "t" }, {}, http);
    assert.deepEqual(ns.items.map((n) => n.id), ["alice", "acme"], `${c.host} namespaces`);
    const repos = await c.api.listRepos({ token: "t" }, undefined, {}, http);
    const r = repos.items[0];
    assert.equal(r.webUrl, `https://${c.host}/o/r`);
    assert.equal(r.cloneHttp, `https://${c.host}/o/r.git`);
    assert.equal(r.cloneSsh, `git@${c.host}:o/r.git`);
    assert.equal(r.defaultBranch, "main");
  }
});

test("gitee-family: access_token travels in the query, page/per_page in the query", async () => {
  const http = fakeHttp({ "/user/repos": [repoRow] });
  await atomgit.listRepos({ token: "secret" }, undefined, { page: 2, pageSize: 10 }, http);
  const q = http.calls[0].opts.query;
  assert.equal(q.access_token, "secret");
  assert.equal(q.page, 2);
  assert.equal(q.per_page, 10);
});

test("gitee-family: org listing falls back to the user's repos when the org 404s", async () => {
  const http = {
    baseUrl: "https://api.example.com",
    calls: [],
    async req(path) {
      this.calls.push(path);
      if (path === "/orgs/alice/repos") {
        const err = new Error("nope");
        err.code = "not_found";
        throw err;
      }
      return { data: [repoRow], status: 200, headers: new Headers() };
    },
    async json() {
      return [repoRow];
    },
  };
  const page = await atomgit.listRepos({ token: "t" }, "alice", {}, http);
  assert.equal(page.items[0].path, "o/r");
  assert.ok(http.calls.includes("/users/alice/repos"));
});

test("gitee-family: issues keep string codes as keys and map state/labels", async () => {
  const issue = { id: 10423850, number: "I1Z9AB", title: "登录失败", state: "open", user: { login: "bob" }, assignee: { login: "amy" }, labels: [{ name: "bug" }], body: "x", html_url: "https://atomgit.com/o/r/issues/I1Z9AB" };
  const http = fakeHttp({ "/repos/o/r/issues": [issue] });
  const page = await atomgit.listWorkItems({ token: "t" }, { kind: "repo", id: "o/r", label: "o/r" }, {}, {}, http);
  assert.equal(page.items[0].key, "I1Z9AB");
  assert.equal(page.items[0].number, undefined);
  assert.equal(page.items[0].state, "open");
  assert.equal(page.items[0].assignee, "amy");
  assert.deepEqual(page.items[0].tags, ["bug"]);
});

test("gitee-family: contents/commits use the vanilla v5 paths", async () => {
  const repo = { id: "o/r", name: "r", path: "o/r", defaultBranch: "main" };
  const http = fakeHttp({
    "/repos/o/r/contents/src": [{ name: "a.ts", path: "src/a.ts", type: "file", size: 2 }],
    "/repos/o/r/contents/src/a.ts": { content: Buffer.from("hi").toString("base64"), encoding: "base64", size: 2 },
    "/repos/o/r/commits": [{ sha: "abcdef1234", commit: { message: "fix", author: { name: "a", date: "2026-01-01" } } }],
  });
  const tree = await atomgit.listTree({ token: "t" }, repo, { path: "src" }, http);
  assert.equal(tree[0].path, "src/a.ts");
  const file = await atomgit.getFile({ token: "t" }, repo, { path: "src/a.ts" }, http);
  assert.equal(Buffer.from(file.content, "base64").toString(), "hi");
  const commits = await gitee.listCommits({ token: "t" }, repo, {}, http);
  assert.equal(commits.items[0].shortSha, "abcdef1");
  assert.ok(http.calls.some((c) => c.path === "/repos/o/r/commits"));
});

test("gitee-family: descriptors expose pat auth and repo-scoped work items", () => {
  const p = BUILTIN_PROVIDERS.find((x) => x.id === "atomgit");
  assert.ok(p, "atomgit registered");
  assert.equal(p.label, "AtomGit | GitCode");
  const d = describeProvider(p);
  assert.ok(d.auth.pat.fields.some((f) => f.key === "token" && f.kind === "password"));
  assert.equal(d.capabilities.workItems.scope, "repo");
  assert.equal(d.capabilities.code.mergeRequests, false);
  assert.deepEqual([...p.cloneHosts].sort(), ["atomgit.com", "gitcode.com"]);
  assert.ok(!BUILTIN_PROVIDERS.some((x) => x.id === "gitcode"), "gitcode is merged into atomgit");
});

test("gitee-family: the AtomGit dialect follows the mirror host for web URLs", async () => {
  const row = { id: 1, full_name: "o/r", name: "r", namespace: { path: "o" }, default_branch: "main" };
  const http = fakeHttp({ "/user/repos": [row] });
  const onGitCode = await atomgit.listRepos({ token: "t", baseUrl: "https://api.gitcode.com/api/v5" }, undefined, {}, http);
  assert.equal(onGitCode.items[0].webUrl, "https://gitcode.com/o/r");
  assert.equal(onGitCode.items[0].cloneHttp, "https://gitcode.com/o/r.git");
  const onAtomGit = await atomgit.listRepos({ token: "t" }, undefined, {}, http);
  assert.equal(onAtomGit.items[0].webUrl, "https://atomgit.com/o/r");
});

test("gitee-family: issue writes use POST / PATCH / comments / DELETE and map the response", async () => {
  const http = fakeHttp({
    "/repos/o/r/issues": { number: 7, title: "New", state: "open", body: "b", labels: [{ name: "bug" }] },
    "/repos/o/r/issues/7": { number: 7, title: "Renamed", state: "closed" },
    "/repos/o/r/issues/7/comments": { id: 3, body: "hi", user: { login: "alice" } },
  });
  const scope = { kind: "repo", id: "o/r", label: "o/r" };
  const created = await gitee.createWorkItem({ token: "t" }, scope, { title: "New", description: "b", labels: ["bug"] }, http);
  assert.equal(created.id, "7");
  assert.equal(http.calls[0].path, "/repos/o/r/issues");
  assert.equal(http.calls[0].opts.method, "POST");
  assert.equal(http.calls[0].opts.query.access_token, "t");
  assert.equal(http.calls[0].opts.body.title, "New");
  assert.equal(http.calls[0].opts.body.labels, "bug");

  const item = { ...created, scope };
  const updated = await gitee.updateWorkItem({ token: "t" }, item, { title: "Renamed", status: "closed" }, http);
  assert.equal(updated.status, "closed");
  assert.equal(http.calls[1].opts.method, "PATCH");
  assert.equal(http.calls[1].opts.body.state, "closed");

  const c = await gitee.addWorkItemComment({ token: "t" }, item, "hi", http);
  assert.equal(c.body, "hi");
  assert.equal(http.calls[2].opts.method, "POST");

  await gitee.deleteWorkItem({ token: "t" }, item, http);
  assert.equal(http.calls[3].opts.method, "DELETE");

  const atomgitProvider = BUILTIN_PROVIDERS.find((x) => x.id === "atomgit");
  assert.equal(atomgitProvider.workItems.delete, undefined, "AtomGit does not declare issue delete");
});

test("gitee-family: an unknown issue status is rejected instead of guessed", async () => {
  const http = fakeHttp({ "/repos/o/r/issues/7": {} });
  const item = { id: "7", key: "7", scope: { kind: "repo", id: "o/r", label: "o/r" } };
  await assert.rejects(() => gitee.updateWorkItem({ token: "t" }, item, { status: "weird" }, http), /unsupported status/);
});
