import test from "node:test";
import assert from "node:assert/strict";
import { addWorkItemComment, buildConditions, createMR, createWorkItem, deleteWorkItem, getWorkItem, listComments, listProjects, listWorkItems, updateWorkItem } from "../providers/yunxiao/api.ts";

const cfg = { orgId: "o1", token: "t", authType: "pat" };
const scope = { kind: "project", id: "p1", label: "项目一" };

function fakeHttp({ data, json, headers = {} }) {
  const calls = [];
  return {
    calls,
    baseUrl: "https://api.example.com",
    async req(path, opts) {
      calls.push({ path, opts });
      return { data, status: 200, headers: new Headers(headers) };
    },
    async json(path, opts) {
      calls.push({ path, opts });
      return json ?? data;
    },
  };
}

const rawItem = {
  id: "w1",
  serialNumber: "CEXP-1",
  subject: "登录失败",
  categoryId: "Bug",
  status: { displayName: "进行中" },
  statusStageId: 2,
  assignedTo: { name: "alice" },
  creator: { name: "bob" },
  priority: 2,
  labels: [{ name: "p0" }],
  gmtCreate: "2026-01-01T00:00:00Z",
  gmtModified: "2026-01-02T00:00:00Z",
};

test("buildConditions: keyword identifier", () => {
  const r = buildConditions({ keyword: "#CEXP-42", excludeTerminal: true });
  const parsed = JSON.parse(r.conditions);
  assert.equal(parsed.conditionGroups[0][0].fieldIdentifier, "serialNumber");
  assert.deepEqual(parsed.conditionGroups[0][0].value, ["CEXP-42"]);
  assert.equal(parsed.conditionGroups[0][1].fieldIdentifier, "statusStage");
  assert.equal(r.category, "Req,Bug,Task,Risk,SubTask");
});

test("buildConditions: bare number falls back to title/body search (serialNumber needs the full serial)", () => {
  const r = buildConditions({ keyword: "6909" });
  const parsed = JSON.parse(r.conditions);
  assert.equal(parsed.conditionGroups.length, 2); // subject OR description
  assert.equal(parsed.conditionGroups[0][0].fieldIdentifier, "subject");
  assert.deepEqual(parsed.conditionGroups[0][0].value, ["6909"]);
});

test("buildConditions: subject/description OR groups + extra AND, types", () => {
  const r = buildConditions({ keyword: "login", statuses: ["进行中"], excludeTerminal: true, assignee: "alice", types: ["Bug", "Task"] });
  const parsed = JSON.parse(r.conditions);
  assert.equal(parsed.conditionGroups.length, 2);
  assert.deepEqual(parsed.conditionGroups[0].map((c) => c.fieldIdentifier), ["subject", "status", "statusStage", "assignedTo"]);
  assert.deepEqual(parsed.conditionGroups[1].map((c) => c.fieldIdentifier), ["description", "status", "statusStage", "assignedTo"]);
  assert.equal(r.category, "Bug,Task");
});

test("buildConditions: only extra conditions", () => {
  const parsed = JSON.parse(buildConditions({ statuses: ["已完成"] }).conditions);
  assert.equal(parsed.conditionGroups.length, 1);
  assert.equal(parsed.conditionGroups[0][0].operator, "CONTAINS");
  assert.equal(buildConditions({}).conditions, "");
});

test("listProjects maps fields and pagination headers", async () => {
  const http = fakeHttp({ data: [{ identifier: "p1", name: "项目一" }, { id: "p2", name: "项目二" }], headers: { "x-total": "7", "x-total-pages": "2" } });
  const page = await listProjects(cfg, { page: 1, pageSize: 2 }, http);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].id, "p1");
  assert.equal(page.items[0].webUrl, "https://devops.aliyun.com/projex/project/p1");
  assert.equal(page.total, 7);
  assert.equal(page.hasMore, true);
  assert.equal(http.calls[0].path, "/oapi/v1/projex/organizations/o1/projects:search");
});

test("listWorkItems maps state/type/tags and paging", async () => {
  const http = fakeHttp({ data: [rawItem, { ...rawItem, id: "w2", serialNumber: "CEXP-2", statusStageId: 4 }], headers: { "x-total-pages": "1" } });
  const page = await listWorkItems(cfg, scope, { excludeTerminal: true }, { page: 1, pageSize: 50 }, http);
  assert.equal(page.items[0].key, "CEXP-1");
  assert.equal(page.items[0].type, "缺陷");
  assert.equal(page.items[0].state, "open");
  assert.equal(page.items[0].assignee, "alice");
  assert.deepEqual(page.items[0].tags, ["p0"]);
  assert.equal(page.items[0].scope.id, "p1");
  assert.equal(page.items[1].state, "closed");
  assert.equal(page.hasMore, false);
  const body = JSON.parse(JSON.stringify(http.calls[0].opts.body));
  assert.equal(body.spaceId, "p1");
  assert.equal(body.category, "Req,Bug,Task,Risk,SubTask");
  assert.match(body.conditions, /statusStage/);
});

test("getWorkItem flattens rich text and extracts custom fields", async () => {
  const http = fakeHttp({
    json: {
      ...rawItem,
      description: JSON.stringify({ jsonMLValue: ["root", {}, ["p", {}, "描述文本"], ["img", { src: "https://x/i.png" }]] }),
      sprint: { name: "S1" },
      participants: [{ name: "alice" }],
      customFieldValues: [{ fieldName: "环境", value: "prod" }],
    },
  });
  const item = await getWorkItem(cfg, scope, "w1", http);
  assert.equal(item.description, "描述文本");
  assert.equal(item.descriptionFormat, "richtext");
  assert.match(item.descriptionHtml, /描述文本/);
  assert.deepEqual(item.images, ["https://x/i.png"]);
  assert.deepEqual(item.extraFields.map((f) => f.label), ["Sprint", "参与人", "环境"]);
});

test("listComments flattens content", async () => {
  const http = fakeHttp({ json: [{ id: "c1", content: { htmlValue: "<p>hi</p>" }, user: { name: "alice" }, gmtCreate: "2026-01-01T00:00:00Z", top: true }] });
  const list = await listComments(cfg, { ...rawItem, id: "w1", key: "CEXP-1", title: "t", type: "", status: "", state: "open", tags: [], scope }, http);
  assert.equal(list[0].author, "alice");
  assert.equal(list[0].body, "hi");
  assert.equal(list[0].top, true);
});

test("createMR builds the request body and web URL fallback", async () => {
  const http = fakeHttp({ json: { localId: 9, title: "MR", sourceBranch: "feat", targetBranch: "master" } });
  const mr = await createMR(cfg, { id: "42", name: "repo", path: "group/repo" }, { sourceBranch: "feat", targetBranch: "master", title: "MR", description: "d" }, http);
  assert.equal(mr.webUrl, "https://codeup.aliyun.com/group/repo/change/9");
  assert.equal(http.calls[0].path, "/oapi/v1/codeup/organizations/o1/repositories/42/changeRequests");
  assert.equal(http.calls[0].opts.body.sourceProjectId, 42);
  assert.equal(http.calls[0].opts.body.triggerAIReviewRun, false);
});

/* ───────── work item writes ───────── */

function fakeRoutes(routes) {
  const calls = [];
  const pick = (path, method) => {
    const key = `${method || "GET"} ${path}`;
    if (key in routes) return routes[key];
    if (path in routes) return routes[path];
    for (const k of Object.keys(routes)) if (k.endsWith("*") && (key.startsWith(k.slice(0, -1)) || path.startsWith(k.slice(0, -1)))) return routes[k];
    return undefined;
  };
  return {
    calls,
    baseUrl: "https://api.example.com",
    async req(path, opts) {
      calls.push({ path, opts });
      return { data: pick(path, opts?.method), status: 200, headers: new Headers() };
    },
    async json(path, opts) {
      calls.push({ path, opts });
      const value = pick(path, opts?.method);
      if (value instanceof Error) throw value;
      return value;
    },
  };
}

test("yunxiao: create resolves the type + self assignee and re-reads the item", async () => {
  const http = fakeRoutes({
    "/oapi/v1/platform/user": { id: "u1", username: "alice" },
    "/oapi/v1/projex/organizations/o1/projects/p1/workitemTypes": [{ id: "t1", defaultType: true }],
    "POST /oapi/v1/projex/organizations/o1/workitems": { id: "w9" },
    "/oapi/v1/projex/organizations/o1/workitems/w9": rawItem,
  });
  const created = await createWorkItem(cfg, scope, { title: "新的", description: "d" }, http);
  assert.equal(created.key, "CEXP-1");
  const post = http.calls.find((c) => c.opts?.method === "POST");
  assert.equal(post.opts.body.spaceId, "p1");
  assert.equal(post.opts.body.workitemTypeId, "t1");
  assert.equal(post.opts.body.assignedTo, "u1");
  assert.equal(post.opts.body.formatType, "MARKDOWN");
});

test("yunxiao: update maps status by workflow display name", async () => {
  const http = fakeRoutes({
    "GET /oapi/v1/projex/organizations/o1/workitems/w1": { ...rawItem, workitemTypeId: "t1" },
    "/oapi/v1/projex/organizations/o1/projects/p1/workitemTypes/t1/workflows": { statuses: [{ id: "s2", displayName: "已完成" }] },
    "PUT /oapi/v1/projex/organizations/o1/workitems/w1": {},
  });
  const item = { id: "w1", key: "CEXP-1", status: "进行中", scope };
  const updated = await updateWorkItem(cfg, item, { status: "已完成" }, http);
  const put = http.calls.find((c) => c.opts?.method === "PUT");
  assert.equal(put.opts.body.status, "s2");
  assert.equal(updated.key, "CEXP-1");
});

test("yunxiao: an unknown status lists the workflow instead of guessing", async () => {
  const http = fakeRoutes({
    "GET /oapi/v1/projex/organizations/o1/workitems/w1": { ...rawItem, workitemTypeId: "t1" },
    "/oapi/v1/projex/organizations/o1/projects/p1/workitemTypes/t1/workflows": { statuses: [{ id: "s2", displayName: "已完成" }] },
  });
  await assert.rejects(
    () => updateWorkItem(cfg, { id: "w1", key: "CEXP-1", status: "进行中", scope }, { status: "不存在" }, http),
    /available: 已完成/,
  );
});

test("yunxiao: comment and delete hit the work item endpoints", async () => {
  const http = fakeRoutes({
    "POST /oapi/v1/projex/organizations/o1/workitems/w1/comments": { id: "c1" },
    "DELETE /oapi/v1/projex/organizations/o1/workitems/w1": {},
  });
  const item = { id: "w1", key: "CEXP-1", scope };
  const c = await addWorkItemComment(cfg, item, "hi", http);
  assert.equal(c.body, "hi");
  await deleteWorkItem(cfg, item, http);
});

test("yunxiao: assignee, priority and labels resolve to platform ids", async () => {
  const http = fakeRoutes({
    "/oapi/v1/platform/user": { id: "u1", username: "alice" },
    "/oapi/v1/platform/organizations/o1/members:search": [{ name: "Alice", userId: "u9" }],
    "/oapi/v1/projex/organizations/o1/projects/p1/workitemTypes": [{ id: "t1", defaultType: true }],
    "/oapi/v1/projex/organizations/o1/projects/p1/workitemTypes/t1/fields": [
      { id: "priority", name: "优先级", options: [{ id: "pr1", displayValue: "高" }] },
    ],
    "/oapi/v1/projex/organizations/o1/projects/p1/labels": [{ id: "l1", name: "ui" }],
    "POST /oapi/v1/projex/organizations/o1/workitems": { id: "w9" },
    "/oapi/v1/projex/organizations/o1/workitems/w9": rawItem,
  });
  await createWorkItem(cfg, scope, { title: "新的", assignees: ["alice"], priority: "高", labels: ["ui"] }, http);
  const post = http.calls.find((c) => c.opts?.method === "POST" && c.path.endsWith("/workitems"));
  assert.equal(post.opts.body.assignedTo, "u9");
  assert.deepEqual(post.opts.body.labels, ["l1"]);
  assert.equal(post.opts.body.customFieldValues.priority, "pr1");
});

test("yunxiao: an unknown member or label is rejected instead of dropped", async () => {
  const http = fakeRoutes({
    "/oapi/v1/platform/user": { id: "u1" },
    "/oapi/v1/platform/organizations/o1/members:search": [],
    "/oapi/v1/projex/organizations/o1/projects/p1/workitemTypes": [{ id: "t1", defaultType: true }],
  });
  await assert.rejects(
    () => createWorkItem(cfg, scope, { title: "x", assignees: ["nobody"] }, http),
    /unknown organization member/,
  );
});
