/**
 * CODING adapter tests: Action envelope unwrapping, error mapping, and the
 * work-item / repository / browse mappings used by the generic routes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as coding from "../providers/coding/api.ts";

function fakeHttp(routes) {
  const calls = [];
  const pick = (path) => {
    if (path in routes) return routes[path];
    for (const k of Object.keys(routes)) if (k.endsWith("*") && path.startsWith(k.slice(0, -1))) return routes[k];
    return undefined;
  };
  const http = {
    calls,
    baseUrl: "https://e.coding.net/open-api",
    async req(path, opts) {
      calls.push({ path, opts });
      const action = String((opts && opts.body && opts.body.Action) || "");
      const hit = routes[action];
      if (hit instanceof Error) throw hit;
      return { data: hit, status: 200, headers: new Headers() };
    },
    async json(path, opts) {
      calls.push({ path, opts });
      const action = String((opts && opts.body && opts.body.Action) || "");
      const hit = routes[action];
      if (hit instanceof Error) throw hit;
      return hit;
    },
  };
  return http;
}

const ok = (payload) => ({ Response: { ...payload, RequestId: "req-1" } });

test("coding: unimplemented/registered errors (HTTP 200 envelope) become ForgeHttpError", async () => {
  const http = fakeHttp({
    DescribeCodingCurrentUser: {
      Response: { Error: { Code: "AuthFailure.InvalidAuthorization", Message: "bad token" } },
    },
  });
  await assert.rejects(() => coding.getUser({ token: "t" }, http), (e) => e.code === "auth" && /bad token/.test(e.message));
});

test("coding: getUser maps the current user", async () => {
  const http = fakeHttp({
    DescribeCodingCurrentUser: ok({ User: { Id: 77, Name: "alice", GlobalKey: "alice-key", Avatar: "https://a/b.png" } }),
  });
  const me = await coding.getUser({ token: "t" }, http);
  assert.equal(me.provider, "coding");
  assert.equal(me.userId, "77");
  assert.equal(me.username, "alice-key");
  assert.equal(me.displayName, "alice");
});

test("coding: listNamespaces maps projects (id = project name)", async () => {
  const http = fakeHttp({
    DescribeCodingProjects: ok({
      Data: { TotalCount: 1, TotalPage: 1, PageNumber: 1, ProjectList: [{ Id: 450, Name: "demo", DisplayName: "演示项目" }] },
    }),
  });
  const page = await coding.listNamespaces({ token: "t" }, {}, http);
  assert.equal(page.items[0].id, "demo");
  assert.equal(page.items[0].name, "演示项目");
  assert.equal(page.items[0].kind, "org");
});

test("coding: listRepos resolves the project id then maps depots", async () => {
  const http = fakeHttp({
    DescribeProjectByName: ok({ Project: { Id: 450, Name: "demo" } }),
    DescribeProjectDepots: ok({
      Data: { DepotList: [{ Id: 30, Name: "repo_01", DepotHttpsUrl: "https://e.coding.net/g/r.git", DepotSshUrl: "git@e.coding.net:g/r.git" }] },
    }),
    DescribeTeam: ok({ Data: { Name: "team", TeamHost: "https://team.coding.net" } }),
  });
  const page = await coding.listRepos({ token: "t" }, "demo", {}, http);
  const repo = page.items[0];
  assert.equal(repo.id, "30");
  assert.equal(repo.path, "demo/repo_01");
  assert.equal(repo.cloneHttp, "https://e.coding.net/g/r.git");
  assert.equal(repo.webUrl, "https://team.coding.net/p/demo/d/repo_01");
  const produce = http.calls.find((c) => c.opts.body.Action === "DescribeProjectDepots");
  assert.equal(produce.opts.body.ProjectId, 450);
});

test("coding: work items map type/status/stage and filter states locally", async () => {
  const http = fakeHttp({
    DescribeTeam: ok({ Data: { TeamHost: "https://team.coding.net" } }),
    DescribeIssueListWithPage: ok({
      Data: {
        TotalCount: 2,
        TotalPage: 1,
        List: [
          { Code: 12, Type: "REQUIREMENT", Name: "登录", IssueStatusName: "处理中", IssueStatusType: "PROCESSING", Assignee: { Name: "bob" }, Labels: [{ Name: "p0" }], CreatedAt: 1700000000000, UpdatedAt: 1700000001000 },
          { Code: 13, Type: "DEFECT", Name: "崩溃", IssueStatusName: "已完成", IssueStatusType: "COMPLETED" },
        ],
      },
    }),
  });
  const scope = { kind: "project", id: "demo", label: "demo" };
  const all = await coding.listWorkItems({ token: "t" }, scope, {}, {}, http);
  assert.equal(all.items.length, 2);
  assert.equal(all.items[0].key, "12");
  assert.equal(all.items[0].type, "Requirement");
  assert.equal(all.items[0].state, "open");
  assert.equal(all.items[0].assignee, "bob");
  assert.deepEqual(all.items[0].tags, ["p0"]);
  assert.equal(all.items[0].webUrl, "https://team.coding.net/p/demo/requirements/detail/12");
  assert.equal(all.items[1].state, "closed");

  const onlyOpen = await coding.listWorkItems({ token: "t" }, scope, { excludeTerminal: true, keyword: "登录" }, {}, http);
  assert.equal(onlyOpen.items.length, 1);
  assert.equal(onlyOpen.items[0].key, "12");
});

test("coding: comments keep raw text + html", async () => {
  const http = fakeHttp({
    DescribeIssueCommentList: ok({
      CommentList: [{ CommentId: 5, Content: "<p>你好</p>", RawContent: "你好", Creator: { Name: "carol" }, CreatedAt: 1700000000000 }],
    }),
  });
  const list = await coding.listComments({ token: "t" }, { id: "1", key: "12", title: "t", type: "Requirement", status: "s", state: "open", tags: [], scope: { kind: "project", id: "demo", label: "demo" } }, http);
  assert.equal(list[0].body, "你好");
  assert.equal(list[0].bodyHtml, "<p>你好</p>");
  assert.equal(list[0].author, "carol");
});

test("coding: branches/tree/file/commits map with DepotId", async () => {
  const repo = { id: "30", name: "repo_01", path: "demo/repo_01", defaultBranch: "master" };
  const http = fakeHttp({
    DescribeGitBranches: ok({ Branches: [{ BranchName: "master", IsDefaultBranch: true, Sha: "abcdef1234", LastCommitDate: 1703142386000 }] }),
    DescribeGitFiles: ok({ Items: [{ Name: "src", Path: "src", Mode: "dir" }, { Name: "a.ts", Path: "a.ts", Mode: "file" }] }),
    DescribeGitFile: ok({ GitFile: { Content: Buffer.from("hi").toString("base64"), Encoding: "base64", Size: 2 } }),
    DescribeGitCommitsInPage: ok({ Data: { Commits: [{ Sha: "abcdef1234", FullMessage: "fix\nbody", ShortMessage: "fix", AuthorName: "amy", CommitDate: 1703142386000 }] } }),
  });
  const branches = await coding.listBranches({ token: "t" }, repo, {}, http);
  assert.equal(branches.items[0].default, true);
  assert.equal(branches.items[0].commit.shortId, "abcdef1");
  const tree = await coding.listTree({ token: "t" }, repo, {}, http);
  assert.equal(tree[0].type, "dir");
  assert.equal(tree[1].type, "file");
  const file = await coding.getFile({ token: "t" }, repo, { path: "a.ts" }, http);
  assert.equal(Buffer.from(file.content, "base64").toString(), "hi");
  const commits = await coding.listCommits({ token: "t" }, repo, {}, http);
  assert.equal(commits.items[0].shortSha, "abcdef1");
  assert.equal(commits.items[0].title, "fix");
  const depotCalls = http.calls.filter((c) => c.opts.body.DepotId !== undefined);
  assert.ok(depotCalls.length >= 4);
  assert.ok(depotCalls.every((c) => c.opts.body.DepotId === 30));
});

test("coding: commit detail merges info + diff statuses", async () => {
  const repo = { id: "30", name: "r", path: "demo/r" };
  const http = fakeHttp({
    DescribeGitCommitInfo: ok({ GitCommit: { Sha: "abcdef1234", FullMessage: "feat: x", AuthorName: "amy", CommitDate: 1703142386000, Parents: ["p1"] } }),
    DescribeGitCommitDiff: ok({ Diffs: [{ Path: "a.ts", ChangeType: "add", Insertions: 3, Deletions: 0, Content: "@@ +hi" }] }),
  });
  const d = await coding.getCommit({ token: "t" }, repo, { sha: "abcdef1234" }, http);
  assert.equal(d.files[0].status, "added");
  assert.equal(d.stats.additions, 3);
  assert.match(d.files[0].patch, /\+hi/);
});

test("coding: createMR sends branches and returns the merge id", async () => {
  const repo = { id: "30", name: "r", path: "demo/r" };
  const http = fakeHttp({ CreateGitMergeRequest: ok({ Request: { MergeId: 10, IId: 10 } }) });
  const mr = await coding.createMR({ token: "t" }, repo, { sourceBranch: "feat/x", targetBranch: "master", title: "T" }, http);
  assert.equal(mr.id, "10");
  const body = http.calls[0].opts.body;
  assert.equal(body.SrcBranch, "feat/x");
  assert.equal(body.DestBranch, "master");
});

test("coding: projects without the work-items module get a readable error", async () => {
  const http = fakeHttp({
    DescribeIssueListWithPage: { Response: { Error: { Code: "InvalidParameterValue", Message: "ProjectIssueNotInit" } } },
  });
  await assert.rejects(
    () => coding.listWorkItems({ token: "t" }, { kind: "project", id: "demo", label: "demo" }, {}, {}, http),
    (e) => /no work-items module/.test(e.message),
  );
});

test("coding: attachment ids carry the project/issue scope for the file proxy", async () => {
  const http = fakeHttp({
    DescribeTeam: ok({ Data: { TeamHost: "https://team.coding.net" } }),
    DescribeIssue: ok({ Issue: { Code: 7, Type: "DEFECT", Name: "崩溃", Files: [{ Id: 99, Name: "log.txt", Size: 12, Suffix: "txt" }] } }),
  });
  const item = await coding.getWorkItem({ token: "t" }, { kind: "project", id: "demo", label: "demo" }, "7", http);
  assert.equal(item.attachments[0].id, "demo/7/99");
});

test("coding: the file proxy resolves through DescribeIssueFileUrl", async () => {
  const http = fakeHttp({
    DescribeIssueFileUrl: ok({ Url: "https://team.coding.net/api/attachments/99?sig=1", File: { Name: "log.txt" } }),
  });
  const resolved = await coding.resolveFileUrl({ token: "t" }, http, { workitemId: "demo/7", fileId: "demo/7/99" });
  assert.match(resolved.url, /attachments\/99/);
  assert.equal(resolved.name, "log.txt");
  const body = http.calls[0].opts.body;
  assert.equal(body.ProjectName, "demo");
  assert.equal(body.IssueCode, 7);
  assert.equal(body.FileId, 99);
});

test("coding: a malformed attachment reference fails loudly", async () => {
  const http = fakeHttp({});
  await assert.rejects(() => coding.resolveFileUrl({ token: "t" }, http, { workitemId: "x", fileId: "nope" }), /project/);
});

test("coding: create/update/comment/delete use the Action envelope", async () => {
  const http = fakeHttp({
    CreateIssue: ok({ Issue: { Code: 101, Type: "MISSION", Name: "New" } }),
    DescribeIssue: ok({ Issue: { Code: 101, Type: "MISSION", Name: "New", IssueStatusType: "TODO" } }),
    ModifyIssue: ok({}),
    CreateIssueComment: ok({ Comment: { CommentId: 7, Content: "hi" } }),
    DeleteIssue: ok({}),
  });
  const scope = { kind: "project", id: "proj", label: "proj" };
  const created = await coding.createWorkItem({ token: "t" }, scope, { title: "New", description: "d" }, http);
  assert.equal(created.key, "101");
  const createCall = http.calls.find((c) => c.opts.body.Action === "CreateIssue");
  assert.equal(createCall.opts.body.Type, "MISSION");
  assert.equal(createCall.opts.body.Name, "New");

  const updated = await coding.updateWorkItem({ token: "t" }, created, { title: "Renamed" }, http);
  assert.equal(updated.key, "101");
  assert.ok(http.calls.some((c) => c.opts.body.Action === "ModifyIssue" && c.opts.body.Name === "Renamed"));

  const c = await coding.addWorkItemComment({ token: "t" }, created, "hi", http);
  assert.equal(c.body, "hi");
  assert.ok(http.calls.some((c) => c.opts.body.Action === "CreateIssueComment" && c.opts.body.Content === "hi"));

  await coding.deleteWorkItem({ token: "t" }, created, http);
  assert.ok(http.calls.some((c) => c.opts.body.Action === "DeleteIssue"));
});

test("coding: an unknown status is rejected with the available list", async () => {
  const http = fakeHttp({
    DescribeProjectIssueStatusList: ok({ ProjectIssueStatusList: [{ IssueStatusId: 1, IssueStatus: { Id: 1, Name: "未开始" } }] }),
  });
  const item = { id: "101", key: "101", type: "Task", scope: { kind: "project", id: "proj", label: "proj" } };
  await assert.rejects(() => coding.updateWorkItem({ token: "t" }, item, { status: "不存在" }, http), /available: 未开始/);
});

test("coding: status and assignee resolve platform ids before ModifyIssue", async () => {
  const http = fakeHttp({
    DescribeProjectIssueStatusList: ok({ ProjectIssueStatusList: [{ IssueStatusId: 2, IssueStatus: { Id: 2, Name: "已完成" } }] }),
    DescribeTeamMembers: ok({ Data: { TeamMembers: [{ Id: 7, Name: "alice", Email: "a@example.com" }] } }),
    ModifyIssue: ok({}),
    DescribeIssue: ok({ Issue: { Code: 101, Type: "MISSION", Name: "x", IssueStatusType: "COMPLETED" } }),
  });
  const item = { id: "101", key: "101", type: "Task", scope: { kind: "project", id: "proj", label: "proj" } };
  const updated = await coding.updateWorkItem({ token: "t" }, item, { status: "已完成", assignees: ["alice"] }, http);
  assert.equal(updated.key, "101");
  const mod = http.calls.find((c) => c.opts.body.Action === "ModifyIssue");
  assert.equal(mod.opts.body.StatusId, 2);
  assert.equal(mod.opts.body.AssigneeId, 7);
});
