/**
 * Bitbucket Cloud adapter tests: Basic auth from email+token, cursor paging, workspace
 * repo listing (the global endpoint is gone), browsing, issue state mapping.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as bb from "../providers/bitbucket/api.ts";
import { bitbucketProvider } from "../providers/bitbucket/index.ts";

function fakeHttp(routes, headers = {}) {
  const calls = [];
  const pick = (path) => {
    if (path in routes) return routes[path];
    for (const k of Object.keys(routes)) if (k.endsWith("*") && path.startsWith(k.slice(0, -1))) return routes[k];
    return undefined;
  };
  return {
    calls,
    baseUrl: "https://api.bitbucket.org/2.0",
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

const repo = {
  id: "acme/api",
  name: "api",
  path: "acme/api",
  defaultBranch: "main",
};

const repoRow = {
  slug: "api",
  name: "API",
  full_name: "acme/api",
  description: "service",
  updated_on: "2026-01-01T00:00:00Z",
  mainbranch: { name: "main" },
  workspace: { slug: "acme" },
  links: {
    html: { href: "https://bitbucket.org/acme/api" },
    clone: [
      { name: "https", href: "https://bitbucket.org/acme/api.git" },
      { name: "ssh", href: "git@bitbucket.org:acme/api.git" },
    ],
  },
};

test("bitbucket: Basic auth is built from the account email + API token", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(init.headers);
    return new Response(JSON.stringify({ username: "me" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const http2 = bb.httpFor({ username: "me@example.com", token: "secret" }, fetchImpl);
  await http2.json("/user");
  const header = seen[0].authorization || seen[0].Authorization;
  assert.match(header, /^Basic /);
  assert.equal(Buffer.from(header.slice(6), "base64").toString(), "me@example.com:secret");
});

test("bitbucket: getUser + workspaces become namespaces", async () => {
  const http = fakeHttp({
    "/user": { uuid: "{u}", username: "me", display_name: "Me", links: { avatar: { href: "https://x/a.png" } } },
    "/user/workspaces": { values: [{ workspace: { slug: "acme", name: "ACME" } }] },
  });
  const me = await bb.getUser({ username: "me@example.com", token: "t" }, http);
  assert.equal(me.username, "me");
  assert.equal(me.avatarUrl, "https://x/a.png");
  const ns = await bb.listNamespaces({ username: "me@example.com", token: "t" }, {}, http);
  assert.deepEqual(ns.items.map((n) => n.id), ["me", "acme"]);
});

test("bitbucket: repos are listed per workspace with cursor paging", async () => {
  const http = fakeHttp({
    "/repositories/acme": { values: [repoRow], next: "https://api.bitbucket.org/2.0/repositories/acme?page=2" },
  });
  const page = await bb.listRepos({ username: "me@example.com", token: "t" }, "acme", { pageSize: 25 }, http);
  assert.equal(page.items[0].cloneHttp, "https://bitbucket.org/acme/api.git");
  assert.equal(page.items[0].cloneSsh, "git@bitbucket.org:acme/api.git");
  assert.equal(page.items[0].defaultBranch, "main");
  assert.equal(page.hasMore, true);
  assert.equal(http.calls[0].path, "/repositories/acme");
  assert.equal(http.calls[0].opts.query.pagelen, 25);
});

test("bitbucket: branches map the target commit summary", async () => {
  const http = fakeHttp({
    "/repositories/acme/api/refs/branches": {
      values: [{ name: "main", target: { hash: "abcdef1234", message: "init", date: "2026-01-01T00:00:00Z", author: { raw: "Amy <amy@x>" } } }],
    },
  });
  const page = await bb.listBranches({ username: "u", token: "t" }, repo, {}, http);
  assert.equal(page.items[0].default, true);
  assert.equal(page.items[0].commit.shortId, "abcdef1");
  assert.equal(page.items[0].commit.author, "Amy");
});

test("bitbucket: tree + file reading (raw body becomes base64)", async () => {
  const http = fakeHttp({
    "/repositories/acme/api/src/main": {
      values: [
        { path: "src/a.ts", type: "commit_file", size: 2 },
        { path: "docs", type: "commit_directory" },
      ],
    },
    "/repositories/acme/api/src/main/src/a.ts": "hi",
  });
  const tree = await bb.listTree({ username: "u", token: "t" }, repo, { path: "" }, http);
  assert.deepEqual(tree.map((e) => `${e.type}:${e.name}`), ["file:a.ts", "dir:docs"]);
  const file = await bb.getFile({ username: "u", token: "t" }, repo, { path: "src/a.ts" }, http);
  assert.equal(Buffer.from(file.content, "base64").toString(), "hi");
});

test("bitbucket: commits + diffstat feed the commit detail", async () => {
  const http = fakeHttp({
    "/repositories/acme/api/commits/main": { values: [{ hash: "abcdef1234", message: "fix\nbody", date: "2026-01-01T00:00:00Z", author: { raw: "Amy <amy@x>" }, parents: [{ hash: "p1" }] }] },
    "/repositories/acme/api/commit/abcdef1234": { hash: "abcdef1234", message: "fix", author: { raw: "Amy <amy@x>" }, date: "2026-01-01T00:00:00Z" },
    "/repositories/acme/api/diffstat/abcdef1234": { values: [{ status: "modified", old: { path: "a.ts" }, new: { path: "a.ts" }, lines_added: 3, lines_removed: 1 }] },
  });
  const commits = await bb.listCommits({ username: "u", token: "t" }, repo, {}, http);
  assert.equal(commits.items[0].shortSha, "abcdef1");
  assert.deepEqual(commits.items[0].parents, ["p1"]);
  const detail = await bb.getCommit({ username: "u", token: "t" }, repo, { sha: "abcdef1234" }, http);
  assert.equal(detail.files[0].status, "modified");
  assert.equal(detail.stats.additions, 3);
});

test("bitbucket: issue states map onto the contract and q filters are sent", async () => {
  const http = fakeHttp({
    "/repositories/acme/api/issues": {
      values: [
        {
          id: 42,
          title: "Crash",
          state: "new",
          kind: "bug",
          reporter: { display_name: "Bob" },
          assignee: { display_name: "Amy" },
          content: { raw: "steps" },
          links: { html: { href: "https://bitbucket.org/acme/api/issues/42" } },
          created_on: "2026-01-01T00:00:00Z",
        },
        { id: 43, title: "Done", state: "resolved", kind: "enhancement" },
      ],
    },
  });
  const scope = { kind: "repo", id: "acme/api", label: "acme/api" };
  const page = await bb.listWorkItems({ username: "u", token: "t" }, scope, { states: ["open"], keyword: "Crash" }, {}, http);
  assert.equal(page.items.length, 2); // state filtering is server-side via q
  assert.equal(page.items[0].state, "open");
  assert.equal(page.items[0].type, "Bug");
  assert.equal(page.items[0].assignee, "Amy");
  assert.equal(page.items[0].webUrl, "https://bitbucket.org/acme/api/issues/42");
  assert.equal(page.items[1].state, "closed");
  assert.equal(page.items[1].type, "Enhancement");
  const q = http.calls[0].opts.query.q;
  assert.match(q, /state="new"/);
  assert.match(q, /title~"Crash"/);
});

test("bitbucket: the PAT form asks for the account + API token", () => {
  const fields = bitbucketProvider.auth.pat.fields;
  assert.deepEqual(fields.map((f) => f.key), ["username", "token"]);
  assert.equal(fields[0].required, true);
  assert.equal(fields[1].kind, "password");
});

test("bitbucket: file reads are binary-safe (bytes → base64)", async () => {
  const { createHttp } = await import("../server/http.ts");
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
  const fetchImpl = async () => new Response(png, { status: 200, headers: { "content-type": "image/png" } });
  const http = createHttp("https://api.bitbucket.org/2.0", { fetchImpl });
  const file = await bb.getFile({ username: "u", token: "t" }, repo, { path: "logo.png" }, http);
  assert.equal(file.encoding, "base64");
  assert.equal(file.size, png.byteLength);
  assert.equal(Buffer.from(file.content, "base64").toString("hex"), Buffer.from(png).toString("hex"));
  assert.equal(file.contentType, "image/png");
});

test("bitbucket: no starred/forks views are advertised (Cloud has neither endpoint)", () => {
  const views = bitbucketProvider.capabilities.code.views || {};
  assert.equal(views.starred, undefined);
  assert.equal(views.forks, undefined);
  assert.equal(views.search, true);
  assert.equal(typeof bitbucketProvider.code.listStarred, "undefined");
  assert.equal(typeof bitbucketProvider.code.listForks, "undefined");
});

test("bitbucket: a 401 becomes an actionable credential hint", async () => {
  const err = new Error("HTTP 401");
  err.code = "auth";
  const http = {
    async req() { throw err; },
    async json() { throw err; },
  };
  await assert.rejects(
    () => bb.getUser({ username: "me@example.com", token: "bad" }, http),
    (e) => e.code === "auth" && /API token/.test(e.message) && /app passwords are retired/.test(e.message),
  );
});

test("bitbucket: a missing account email fails before hitting the network", async () => {
  const http = { async req() { throw new Error("should not be called"); }, async json() { throw new Error("should not be called"); } };
  await assert.rejects(() => bb.getUser({ token: "t" }, http), /Atlassian account email/);
});

test("bitbucket: issue writes use POST / PUT / comments / DELETE", async () => {
  const http = fakeHttp({
    "/repositories/o/r/issues": { id: 8, title: "New", state: "open", content: { raw: "b" } },
    "/repositories/o/r/issues/8": { id: 8, title: "Renamed", state: "resolved", content: { raw: "b" } },
    "/repositories/o/r/issues/8/comments": { id: 2, content: { raw: "hi" }, user: { display_name: "alice" } },
  });
  const cfg = { username: "me@example.com", token: "t" };
  const scope = { kind: "repo", id: "o/r", label: "o/r" };
  const created = await bb.createWorkItem(cfg, scope, { title: "New", description: "b", status: "open" }, http);
  assert.equal(created.key, "8");
  assert.equal(http.calls[0].opts.method, "POST");
  assert.equal(http.calls[0].opts.body.content.raw, "b");

  const item = { ...created, scope };
  const updated = await bb.updateWorkItem(cfg, item, { status: "closed" }, http);
  assert.equal(updated.state, "closed");
  assert.equal(http.calls[1].opts.body.state, "resolved");

  const c = await bb.addWorkItemComment(cfg, item, "hi", http);
  assert.equal(c.body, "hi");
  await bb.deleteWorkItem(cfg, item, http);
  assert.ok(http.calls.some((c) => c.path === "/repositories/o/r/issues/8" && c.opts?.method === "DELETE"));
});
