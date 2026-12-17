/**
 * Fixture tests for the pure work-item providers (no network, no real tokens).
 * Covers list/detail/comments/activities mapping plus the decisions recorded in
 * docs/aiti-codehub-workitem-only-platforms-survey.md §9.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { adfToMarkdown } from "../server/format.ts";
import * as jira from "../providers/jira/api.ts";
import * as linear from "../providers/linear/api.ts";
import * as azure from "../providers/azureboards/api.ts";
import * as tapd from "../providers/tapd/api.ts";
import * as youtrack from "../providers/youtrack/api.ts";
import * as feishu from "../providers/feishu-project/api.ts";
import { BUILTIN_PROVIDERS } from "../providers/index.ts";

const scope = { kind: "project", id: "P1", label: "P1" };
function httpOf(handler) {
  const calls = [];
  return {
    calls,
    baseUrl: "https://example.invalid",
    async json(path, opts = {}) { calls.push({ path, opts }); return handler(String(path), opts); },
    async req(path, opts = {}) { calls.push({ path, opts }); return { data: await handler(String(path), opts), status: 200, headers: new Headers() }; },
  };
}

test("pure work-item providers declare no code capability", () => {
  const pure = BUILTIN_PROVIDERS.filter((p) => ["jira", "linear", "azureboards", "tapd", "youtrack", "feishu-project"].includes(p.id));
  assert.equal(pure.length, 6);
  for (const p of pure) {
    assert.ok(p.capabilities.workItems, `${p.id} has work items`);
    assert.equal(p.capabilities.code, undefined, `${p.id} has no code`);
    assert.deepEqual(p.capabilities.clone, []);
    assert.equal(typeof p.workItems.activities, "function");
  }
});

test("jira: Cloud edition, ADF description and changelog map to ForgeActivity fields", async () => {
  const cfg = { baseUrl: "https://acme.atlassian.net", token: "synthetic", email: "dev@example.invalid" };
  const issue = {
    key: "ABC-7", fields: {
      summary: "Login broken", status: { name: "In Progress", statusCategory: { key: "indeterminate" } },
      issuetype: { name: "Bug" }, labels: ["auth"], description: { type: "doc", content: [
        { type: "paragraph", content: [{ type: "text", text: "Cannot log in", marks: [{ type: "strong" }] }] },
      ] }, created: "2026-01-01T00:00:00.000Z", updated: "2026-01-02T00:00:00.000Z",
    },
  };
  const h = httpOf((path, opts) => {
    if (path.startsWith("/rest/api/3/issue/ABC-7/changelog")) return { values: [{ id: 55, created: "2026-01-03T00:00:00.000Z", author: { displayName: "alice" }, items: [{ field: "status", fromString: "Open", toString: "Done" }] }] };
    if (path.startsWith("/rest/api/3/issue/ABC-7/comment")) return { comments: [{ id: 9, author: { displayName: "bob" }, body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] }, created: "2026-01-04T00:00:00.000Z" }] };
    if (path.startsWith("/rest/api/3/issue/ABC-7")) return issue;
    if (path === "/rest/api/3/search/jql") return { issues: [issue], nextPageToken: "c1" };
    if (path === "/rest/api/3/project/search") return { values: [{ id: "1", key: "ABC", name: "Alpha" }], isLast: true };
    if (path === "/rest/api/3/search/approximate-count") return { count: 12 };
    return {};
  });
  assert.equal(jira.editionOf(cfg), "cloud");
  const item = await jira.getWorkItem(cfg, scope, "ABC-7", h);
  assert.equal(item.key, "ABC-7");
  assert.equal(item.description.includes("Cannot log in"), true);
  assert.equal(item.state, "open");
  const page = await jira.listWorkItems(cfg, scope, {}, {}, h);
  assert.equal(page.items.length, 1);
  assert.equal(page.hasMore, true);
  const comments = await jira.listComments(cfg, item, h);
  assert.equal(comments[0].body, "hi");
  const activities = await jira.listActivities(cfg, item, h);
  assert.equal(activities[0].id, "event:55");
  assert.deepEqual(activities[0].fields[0], { label: "status", oldValue: "Open", newValue: "Done" });
  assert.deepEqual(await jira.counts(cfg, scope, undefined, h), { open: 12, changed: 12 });
  assert.equal(adfToMarkdown(issue.fields.description).text.includes("Cannot log in"), true);
});

test("jira: Data Center uses v2 expand=changelog and Bearer PAT", async () => {
  const cfg = { baseUrl: "https://jira.example.invalid", token: "synthetic", edition: "dc" };
  assert.equal(jira.editionOf(cfg), "dc");
  const h = httpOf(async () => ({
    key: "HBASE-1", fields: { summary: "x", status: { name: "Closed", statusCategory: { key: "done" } } },
    changelog: { histories: [{ id: 3, created: 1700000000000, items: [{ field: "priority", fromString: "Low", toString: "High" }] }] },
  }));
  const item = await jira.getWorkItem(cfg, scope, "HBASE-1", h);
  assert.equal(item.state, "closed");
  const rows = await jira.listActivities(cfg, item, h);
  assert.equal(rows[0].fields[0].newValue, "High");
});

test("linear: GraphQL issues/comments/history and totalCount", async () => {
  const cfg = { token: "synthetic" };
  const issue = {
    id: "uuid-1", identifier: "ENG-12", title: "Crash", description: "d", url: "https://linear.app/x/issue/ENG-12",
    state: { name: "In Progress", type: "started" }, assignee: { name: "alice" }, labels: { nodes: [{ name: "bug" }] },
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
  };
  const h = httpOf((_p, opts) => {
    const q = String(opts.body?.query || "");
    if (q.includes("Viewer")) return { data: { viewer: { id: "u", name: "alice", email: "a@example.invalid" } } };
    if (q.includes("query Teams")) return { data: { teams: { nodes: [{ id: "P1", name: "Platform", key: "ENG" }] } } };
    if (q.includes("Comments")) return { data: { issue: { comments: { nodes: [{ id: "c1", body: "hello", user: { name: "bob" }, createdAt: "2026-01-03T00:00:00Z" }] } } } };
    if (q.includes("History")) return { data: { issue: { history: { nodes: [{ id: "h1", createdAt: "2026-01-04T00:00:00Z", fromStateId: "s1", toStateId: "s2", actor: { name: "alice" } }] } } } };
    if (q.includes("Meta")) return { data: { workflowStates: { nodes: [{ id: "s1", name: "Todo" }, { id: "s2", name: "Done" }] }, users: { nodes: [] } } };
    if (q.includes("Count")) return { data: { open: { totalCount: 5 }, changed: { totalCount: 2 } } };
    if (q.includes("query Issue(")) return { data: { issue } };
    if (q.includes("query Issues")) return { data: { issues: { nodes: [issue], pageInfo: { endCursor: "c1", hasNextPage: true } } } };
    return { data: {} };
  });
  const item = await linear.getWorkItem(cfg, scope, "ENG-12", h);
  assert.equal(item.key, "ENG-12");
  assert.deepEqual(item.tags, ["bug"]);
  assert.equal((await linear.listWorkItems(cfg, scope, {}, {}, h)).hasMore, true);
  assert.equal((await linear.listComments(cfg, item, h))[0].body, "hello");
  const acts = await linear.listActivities(cfg, item, h);
  assert.equal(acts[0].fields[0].oldValue, "Todo");
  assert.equal(acts[0].fields[0].newValue, "Done");
  assert.deepEqual(await linear.counts(cfg, scope, 1, h), { open: 5, changed: 2 });
});

test("azureboards: comments come from the dedicated comments resource, not System.History", async () => {
  const cfg = { org: "acme", token: "synthetic" };
  const h = httpOf((path, opts) => {
    if (path.includes("/comments")) return { comments: [{ id: 1, text: "<p>hello</p>", createdBy: { displayName: "alice" }, createdDate: "2026-01-01T00:00:00Z" }] };
    if (path.includes("/updates")) return [{ id: 7, revisedBy: { displayName: "bob" }, revisedDate: "2026-01-02T00:00:00Z", fields: { "System.State": { oldValue: "New", newValue: "Active" }, "System.History": { newValue: "<p>status note</p>" } } }];
    if (path.includes("/_apis/wit/wiql")) return { workItems: [{ id: 42 }] };
    if (path.includes("/_apis/wit/workItems")) return { value: [{ id: 42, fields: { "System.Id": 42, "System.Title": "Test", "System.State": "Active", "System.WorkItemType": "Task", "System.Tags": "a; b" } }] };
    if (path.includes("/_apis/projects")) return { value: [{ id: "p1", name: "Platform" }] };
    return {};
  });
  const item = await azure.getWorkItem(cfg, scope, "42", h);
  assert.equal(item.key, "42");
  assert.deepEqual(item.tags, ["a", "b"]);
  const comments = await azure.listComments(cfg, item, h);
  assert.equal(comments[0].body, "hello");
  assert.ok(h.calls.some((c) => c.path.includes("/comments") && c.opts.query?.["api-version"] === "7.1-preview.4"));
  const acts = await azure.listActivities(cfg, item, h);
  assert.equal(acts[0].fields.find((f) => f.label === "State").newValue, "Active");
  assert.equal(acts[0].body, "status note");
  assert.equal((await azure.listWorkItems(cfg, scope, {}, {}, h)).items.length, 1);
});

test("tapd: three work-item kinds use type-prefixed ids and plural endpoints", async () => {
  const cfg = { workspaceId: "101", username: "api-user", token: "synthetic" };
  const h = httpOf((path, opts) => {
    if (path === "/stories") return { status: 1, data: [{ Story: { id: "1", name: "Story", status: "planning", description: "d", created: "2026-01-01 00:00:00", modified: "2026-01-02 00:00:00" } }] };
    if (path === "/bugs") return { status: 1, data: [{ Bug: { id: "1", name: "Bug", status: "resolved" } }] };
    if (path === "/tasks") return { status: 1, data: [] };
    if (path === "/comments") return { status: 1, data: [{ Comment: { id: "c9", description: "hello", author: "alice", created: "2026-01-03 00:00:00" } }] };
    if (path === "/story_changes") return { status: 1, data: [{ WorkitemChange: { id: "s1", creator: "bob", created: "2026-01-04 00:00:00", field_changes: [{ field: "status", old_value: "open", new_value: "done" }] } }] };
    if (path === "/stories/count") return { status: 1, data: { count: 7 } };
    if (path === "/bugs/count") return { status: 1, data: { count: 3 } };
    if (path === "/tasks/count") return { status: 1, data: { count: 1 } };
    if (path === "/workspaces/get_workspace") return { status: 1, data: { name: "Demo" } };
    return { status: 1, data: [] };
  });
  const page = await tapd.listWorkItems(cfg, scope, {}, {}, h);
  assert.deepEqual(page.items.map((i) => i.id), ["story:1", "bug:1"]);
  assert.equal(page.items[1].state, "closed");
  const item = page.items[0];
  assert.equal((await tapd.listComments(cfg, item, h))[0].body, "hello");
  const acts = await tapd.listActivities(cfg, item, h);
  assert.deepEqual(acts[0].fields[0], { label: "status", oldValue: "open", newValue: "done" });
  assert.deepEqual(await tapd.counts(cfg, scope, undefined, h), { open: 11, changed: 11 });
});

test("youtrack: activities exclude CommentsCategory and comments use /comments", async () => {
  const cfg = { baseUrl: "https://example.youtrack.cloud", token: "synthetic" };
  const issue = { id: "2-1", idReadable: "DEMO-1", summary: "Bug", description: "d", created: 1700000000000, state: { name: "Open" } };
  const h = httpOf((path, opts) => {
    if (path.endsWith("/comments")) return [{ id: "4-1", text: "hello", author: { login: "alice" }, created: 1700000001000 }];
    if (path.endsWith("/activities")) return [{ id: "2-1.0-0", timestamp: 1700000002000, category: "StateCategory", field: { name: "State" }, added: "In Progress", removed: "Open", author: { login: "bob" } }];
    if (path.startsWith("/api/issues/")) return issue;
    if (path === "/api/issues") return [issue];
    if (path === "/api/projects") return [{ id: "p1", name: "Demo", shortName: "DEMO" }];
    return {};
  });
  const item = await youtrack.getWorkItem(cfg, scope, "DEMO-1", h);
  assert.equal(item.key, "DEMO-1");
  assert.equal((await youtrack.listComments(cfg, item, h))[0].body, "hello");
  const acts = await youtrack.listActivities(cfg, item, h);
  assert.equal(acts[0].fields[0].newValue, "In Progress");
  const actCall = h.calls.find((c) => c.path.endsWith("/activities"));
  assert.equal(String(actCall.opts.query.categories).includes("CommentsCategory"), false);
  assert.ok(String(actCall.opts.query.categories).includes("StateCategory"));
  assert.equal((await youtrack.listWorkItems(cfg, scope, {}, {}, h)).items.length, 1);
});

test("feishu-project: work-item filter, comments and op_records map to the shared model", async () => {
  const cfg = { baseUrl: "https://project.feishu.cn", projectKey: "DEMO", pluginToken: "synthetic", userKey: "u" };
  const row = { id: 123, name: "Need", work_item_type_key: "story", work_item_status: "doing", created_at: 1700000000000, fields: [{ field_key: "owner", field_value: [{ name: "alice" }] }] };
  const h = httpOf((path, opts) => {
    if (path.endsWith("/filter")) return { data: [row], pagination: { total: 9 } };
    if (path.endsWith("/query")) return { data: [row] };
    if (path.endsWith("/comments")) return { data: [{ id: 5, content: "hello", operator: "alice", created_at: 1700000001000 }] };
    if (path === "/open_api/op_record/work_item/list") return { data: { op_records: [{ operation_time: 1700000002000, operation_type: "modify", operator: "bob", record_contents: [{ object: { object_value: "status" }, old: ["doing"], new: ["done"] }] }] } };
    return {};
  });
  const page = await feishu.listWorkItems(cfg, scope, {}, {}, h);
  assert.equal(page.items[0].id, "story:123");
  assert.equal(page.items[0].assignee, "alice");
  assert.equal(page.total, 9);
  const item = await feishu.getWorkItem(cfg, scope, "story:123", h);
  assert.equal((await feishu.listComments(cfg, item, h))[0].body, "hello");
  const acts = await feishu.listActivities(cfg, item, h);
  assert.deepEqual(acts[0].fields[0], { label: "status", oldValue: "doing", newValue: "done" });
  assert.deepEqual(await feishu.counts(cfg, scope, undefined, h), { open: 9, changed: 9 });
});

test("jira: create posts ADF fields and re-reads the issue", async () => {
  const cfg = { baseUrl: "https://acme.atlassian.net", token: "synthetic", email: "dev@example.invalid" };
  const h = httpOf((path, opts) => {
    if (path === "/rest/api/3/issue" && opts.method === "POST") return { id: "10001", key: "ABC-9" };
    if (path === "/rest/api/3/issue/ABC-9") return { key: "ABC-9", fields: { summary: "New", status: { name: "To Do", statusCategory: { key: "new" } }, issuetype: { name: "Bug" } } };
    throw new Error("unexpected " + path);
  });
  const created = await jira.createWorkItem(cfg, scope, { title: "New", description: "line1\nline2", type: "Bug" }, h);
  assert.equal(created.key, "ABC-9");
  const post = h.calls.find((c) => c.opts.method === "POST");
  assert.equal(post.opts.body.fields.project.key, "P1");
  assert.equal(post.opts.body.fields.issuetype.name, "Bug");
  assert.equal(post.opts.body.fields.description.type, "doc");
});

test("jira: update transitions by status name", async () => {
  const cfg = { baseUrl: "https://acme.atlassian.net", token: "synthetic", email: "dev@example.invalid" };
  const h = httpOf((path, opts = {}) => {
    if (path.endsWith("/transitions") && !opts.method) return { transitions: [{ id: "31", name: "Done", to: { name: "Done" } }] };
    if (path.endsWith("/transitions") && opts.method === "POST") return {};
    if (path === "/rest/api/3/issue/ABC-7") return { key: "ABC-7", fields: { summary: "x", status: { name: "Done", statusCategory: { key: "done" } } } };
    throw new Error("unexpected " + path);
  });
  const item = { id: "ABC-7", key: "ABC-7", scope };
  const updated = await jira.updateWorkItem(cfg, item, { status: "Done" }, h);
  assert.equal(updated.state, "closed");
  const post = h.calls.find((c) => String(c.path).endsWith("/transitions") && c.opts.method === "POST");
  assert.equal(post.opts.body.transition.id, "31");
});

test("jira: comment and delete use the v3 endpoints", async () => {
  const cfg = { baseUrl: "https://acme.atlassian.net", token: "synthetic", email: "dev@example.invalid" };
  const h = httpOf((path, opts = {}) => {
    if (path.endsWith("/comment") && opts.method === "POST") return { id: "c1", body: {}, author: { displayName: "dev" } };
    if (opts.method === "DELETE") return {};
    throw new Error("unexpected " + path);
  });
  const item = { id: "ABC-7", key: "ABC-7", scope };
  const c = await jira.addWorkItemComment(cfg, item, "hi", h);
  assert.equal(c.body, "hi");
  await jira.deleteWorkItem(cfg, item, h);
});

test("azureboards: create sends a JSON Patch and re-reads the item", async () => {
  const cfg = { org: "acme", token: "t" };
  const h = httpOf((path, opts = {}) => {
    if (path.endsWith("/_apis/wit/workitems/$Issue") && opts.method === "POST") return { id: 42, fields: { "System.Id": 42 } };
    if (path.endsWith("/_apis/wit/workItems")) return { value: [{ id: 42, fields: { "System.Id": 42, "System.Title": "New", "System.State": "New", "System.WorkItemType": "Issue" } }] };
    throw new Error("unexpected " + path);
  });
  const created = await azure.createWorkItem(cfg, scope, { title: "New", description: "a\nb", priority: "High" }, h);
  assert.equal(created.key, "42");
  const post = h.calls.find((c) => c.opts.method === "POST");
  assert.equal(post.opts.headers["content-type"], "application/json-patch+json");
  assert.equal(post.opts.body[0].path, "/fields/System.Title");
  assert.equal(post.opts.body[1].value, "<p>a</p><p>b</p>");
  assert.equal(post.opts.body[2].value, 2);
});

test("azureboards: update PATCHes and comments/delete hit their endpoints", async () => {
  const cfg = { org: "acme", token: "t" };
  const h = httpOf((path, opts = {}) => {
    if (path.endsWith("/_apis/wit/workitems/42") && opts.method === "PATCH") return { id: 42 };
    if (path.endsWith("/_apis/wit/workItems")) return { value: [{ id: 42, fields: { "System.Id": 42, "System.Title": "Renamed", "System.State": "Closed", "System.WorkItemType": "Issue" } }] };
    if (path.endsWith("/comments") && opts.method === "POST") return { id: 1, text: "<p>hi</p>", createdBy: { displayName: "dev" } };
    if (path.endsWith("/_apis/wit/workitems/42") && opts.method === "DELETE") return {};
    throw new Error("unexpected " + path);
  });
  const item = { id: "42", key: "42", scope };
  const updated = await azure.updateWorkItem(cfg, item, { status: "Closed" }, h);
  assert.equal(updated.state, "closed");
  const patch = h.calls.find((c) => c.opts.method === "PATCH");
  assert.equal(patch.opts.body[0].op, "replace");
  assert.equal(patch.opts.body[0].value, "Closed");
  const c = await azure.addWorkItemComment(cfg, item, "hi", h);
  assert.equal(c.body, "hi");
  await azure.deleteWorkItem(cfg, item, h);
});

test("youtrack: create posts the project + summary and maps the re-read issue", async () => {
  const cfg = { baseUrl: "https://yt.example", token: "t" };
  const h = httpOf((path, opts = {}) => {
    if (path === "/api/issues" && opts.method === "POST") return { id: "1-1" };
    if (path === "/api/issues/1-1") return { id: "1-1", idReadable: "PRJ-1", summary: "New", state: { name: "Open" } };
    throw new Error("unexpected " + path);
  });
  const created = await youtrack.createWorkItem(cfg, scope, { title: "New" }, h);
  assert.equal(created.key, "PRJ-1");
  const post = h.calls.find((c) => c.path === "/api/issues" && c.opts.method === "POST");
  assert.equal(post.opts.body.project.id, "P1");
  assert.equal(post.opts.body.summary, "New");
});

test("youtrack: update resolves the custom-field $type before writing State", async () => {
  const cfg = { baseUrl: "https://yt.example", token: "t" };
  const issue = { id: "1-1", idReadable: "PRJ-1", summary: "x", state: { name: "Fixed" }, customFields: [{ name: "State", $type: "StateIssueCustomField" }] };
  const h = httpOf((path, opts = {}) => {
    if (path === "/api/issues/1-1" && opts.method === "POST") return {};
    if (path === "/api/issues/1-1") return issue;
    throw new Error("unexpected " + path);
  });
  const item = { id: "1-1", key: "PRJ-1", scope };
  const updated = await youtrack.updateWorkItem(cfg, item, { status: "Fixed" }, h);
  assert.equal(updated.status, "Fixed");
  const post = h.calls.find((c) => c.path === "/api/issues/1-1" && c.opts.method === "POST");
  assert.deepEqual(post.opts.body.customFields, [{ name: "State", $type: "StateIssueCustomField", value: { name: "Fixed" } }]);
});

test("youtrack: comment and delete use the issue endpoints", async () => {
  const cfg = { baseUrl: "https://yt.example", token: "t" };
  const h = httpOf((path, opts = {}) => {
    if (path.endsWith("/comments") && opts.method === "POST") return { id: "c1", text: "hi", created: "2026-01-01T00:00:00Z" };
    if (path === "/api/issues/1-1" && opts.method === "DELETE") return {};
    throw new Error("unexpected " + path);
  });
  const item = { id: "1-1", key: "PRJ-1", scope };
  const c = await youtrack.addWorkItemComment(cfg, item, "hi", h);
  assert.equal(c.body, "hi");
  await youtrack.deleteWorkItem(cfg, item, h);
});

test("tapd: create/update/comment map the wrapped response", async () => {
  const cfg = { workspaceId: "w1", username: "u", token: "t" };
  const h = httpOf((path, opts = {}) => {
    if (path === "/stories" && opts.method === "POST") return { data: [{ Story: { id: "1", name: "New", status: "open" } }] };
    if (path === "/bugs" && opts.method === "POST") return { data: [{ Bug: { id: "2", name: "Renamed", status: "resolved" } }] };
    if (path === "/comments" && opts.method === "POST") return { data: [{ Comment: { id: "c1", description: "hi", author: "alice" } }] };
    throw new Error("unexpected " + path);
  });
  const created = await tapd.createWorkItem(cfg, scope, { title: "New", description: "d" }, h);
  assert.equal(created.id, "story:1");
  assert.equal(h.calls[0].opts.body.workspace_id, "P1");
  const updated = await tapd.updateWorkItem(cfg, { id: "bug:2", key: "2", scope }, { status: "resolved" }, h);
  assert.equal(updated.state, "closed");
  assert.equal(h.calls[1].opts.body.id, "2");
  const c = await tapd.addWorkItemComment(cfg, { id: "story:1", key: "1", scope }, "hi", h);
  assert.equal(c.body, "hi");
});

test("feishu-project: create posts the type/name and re-reads the item", async () => {
  const cfg = { projectKey: "P1", pluginToken: "t" };
  const h = httpOf((path, opts = {}) => {
    if (path === "/open_api/P1/work_item/create" && opts.method === "POST") return { data: { id: "9" } };
    if (path === "/open_api/P1/work_item/story/query" && opts.method === "POST") return { data: [{ id: "9", name: "New", work_item_type_key: "story" }] };
    throw new Error("unexpected " + path);
  });
  const created = await feishu.createWorkItem(cfg, scope, { title: "New", description: "d" }, h);
  assert.equal(created.id, "story:9");
  const post = h.calls[0];
  assert.equal(post.opts.body.work_item_type_key, "story");
  assert.equal(post.opts.body.name, "New");
});

test("feishu-project: comment posts to the typed comment endpoint", async () => {
  const cfg = { projectKey: "P1", pluginToken: "t" };
  const h = httpOf((path, opts = {}) => {
    if (path === "/open_api/P1/work_item/story/9/comments" && opts.method === "POST") return { data: { id: "c1", content: "hi" } };
    throw new Error("unexpected " + path);
  });
  const c = await feishu.addWorkItemComment(cfg, { id: "story:9", key: "9", scope }, "hi", h);
  assert.equal(c.body, "hi");
});
