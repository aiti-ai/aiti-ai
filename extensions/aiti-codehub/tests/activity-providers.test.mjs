/**
 * Provider activity mapping tests. All fixtures are synthetic; no real tokens,
 * account names or internal hosts are stored in the repository.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { listActivities as yunxiao } from "../providers/yunxiao/api.ts";
import { listActivities as github } from "../providers/github/api.ts";
import { listActivities as gitlab } from "../providers/gitlab/api.ts";
import { listActivities as gitea } from "../providers/gitea/api.ts";
import { listActivities as cnb } from "../providers/cnb/api.ts";
import { listActivities as coding } from "../providers/coding/api.ts";
import { listActivities as gitee } from "../providers/gitee/api.ts";
import { listActivities as atomgit } from "../providers/atomgit/api.ts";

const cfg = { token: "synthetic" };
const httpOf = (handler) => ({
  baseUrl: "https://example.invalid",
  json: async (path, opts) => handler(path, opts),
  req: async (path, opts) => ({ data: await handler(path, opts), status: 200, headers: new Headers() }),
});
const item = {
  id: "42", key: "42", title: "Synthetic", type: "Issue", status: "open", state: "open", tags: [],
  scope: { kind: "repo", id: "owner/repo", label: "owner/repo" },
};

test("yunxiao: activities map events and related resources", async () => {
  const rows = await yunxiao({ ...cfg, orgId: "org1" }, item, httpOf(() => [
    { eventId: 1, eventType: "workitem.updated", eventTime: 1700000000000, operator: { name: "alice" }, property: { displayName: "Status" }, oldValue: [{ displayValue: "open" }], newValue: [{ displayValue: "closed" }] },
    { eventId: 2, eventType: "workitem.association.changed", eventTime: 1700000001000, relatedResource: { resourceType: "codeupCommit", resourceId: "abc123" } },
  ]));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].action, "updated");
  assert.equal(rows[0].fields[0].oldValue, "open");
  assert.equal(rows[1].action, "associated");
  assert.equal(rows[1].fields[0].newValue, "abc123");
});

test("github: timeline includes comments and events without duplicates", async () => {
  const rows = await github(cfg, item, httpOf(() => [
    { id: 1, event: "commented", body: "hi", user: { login: "alice" }, created_at: "2026-01-01T00:00:00Z" },
    { id: 2, event: "labeled", label: { name: "bug" }, actor: { login: "bot" }, created_at: "2026-01-02T00:00:00Z" },
  ]));
  assert.deepEqual(rows.map((r) => r.kind), ["comment", "event"]);
  assert.equal(rows[1].fields[0].newValue, "bug");
});

test("gitlab: system notes become events and resource events are added", async () => {
  const rows = await gitlab(cfg, item, httpOf((path) => {
    if (String(path).endsWith("/notes")) return [
      { id: 10, body: "hello", author: { username: "alice" }, created_at: "2026-01-01T00:00:00Z" },
      { id: 11, body: "closed <b>issue</b>", system: true, author: { username: "bot" }, created_at: "2026-01-02T00:00:00Z" },
    ];
    if (String(path).endsWith("resource_label_events")) return [{ id: 20, action: "add", label: { name: "bug" }, user: { username: "bot" }, created_at: "2026-01-03T00:00:00Z" }];
    if (String(path).endsWith("resource_state_events")) return [{ id: 30, state: "reopened", user: { username: "bot" }, created_at: "2026-01-04T00:00:00Z" }];
    return [];
  }));
  assert.deepEqual(rows.map((r) => r.id), ["note:10", "note:11", "label:20", "state:30"]);
  assert.equal(rows[1].kind, "event");
  assert.equal(rows[1].body.includes("<b>"), false);
});

test("gitea: timeline comment and event types map to the shared model", async () => {
  const rows = await gitea(cfg, item, httpOf(() => [
    { id: 1, type: "comment", body: "hi", user: { login: "alice" }, created_at: "2026-01-01T00:00:00Z" },
    { id: 2, type: "change-title", old_title: "a", title: "b", user: { login: "bot" }, created_at: "2026-01-02T00:00:00Z" },
  ]));
  assert.equal(rows[1].action, "change-title");
  assert.equal(rows[1].fields[0].oldValue, "a");
});

test("cnb: activity timeline keeps comments once and skips zero timestamps", async () => {
  const rows = await cnb(cfg, { ...item, scope: { kind: "repo", id: "group/repo", label: "group/repo" } }, httpOf(() => [
    { id: 1, type: "opened", actor: { username: "alice" }, submitted_at: "0001-01-01T00:00:00Z", payload: "" },
    { id: 2, type: "commented", actor: { username: "bob" }, submitted_at: "2026-01-01T00:00:00Z", payload: { comment_id: 99, body: "hello" } },
    { id: 3, type: "title", actor: { username: "bob" }, created_at: "2026-01-02T00:00:00Z", payload: { old_title: "a", new_title: "b" } },
  ]));
  assert.equal(rows.length, 3);
  assert.equal(rows[0].createdAt, undefined);
  assert.equal(rows[1].id, "comment:99");
  assert.equal(rows[2].fields[0].newValue, "b");
});

test("coding: issue log list extracts known fields from JSON content", async () => {
  const rows = await coding(cfg, item, httpOf(() => ({ Response: { issueLogList: [
    { LogId: 1, ActionType: "CREATE", TargetName: "Bug", Creator: 123, CreateAt: 1700000000000, Content: '{"status":{"name":"open"},"priority":{"name":"high"}}' },
  ] } })));
  assert.equal(rows[0].action, "created");
  assert.equal(rows[0].actor, "#123");
  assert.equal(rows[0].fields.length, 3);
});

test("gitlab: milestone/weight/iteration resource events are merged when available", async () => {
  const rows = await gitlab(cfg, item, httpOf((path) => {
    const p = String(path);
    if (p.endsWith("/notes")) return [{ id: 10, body: "hello", author: { username: "alice" }, created_at: "2026-01-01T00:00:00Z" }];
    if (p.endsWith("resource_label_events")) return [];
    if (p.endsWith("resource_state_events")) return [];
    if (p.endsWith("resource_milestone_events")) {
      return [{ id: 40, milestone: { id: 2, title: "v1.0" }, user: { username: "bot" }, created_at: "2026-01-02T00:00:00Z" }];
    }
    if (p.endsWith("resource_weight_events")) {
      return [{ id: 50, weight: 3, user: { username: "bot" }, created_at: "2026-01-03T00:00:00Z" }];
    }
    if (p.endsWith("resource_iteration_events")) return [];
    return [];
  }));
  const ids = rows.map((r) => r.id);
  assert.ok(ids.includes("milestone:40"));
  assert.ok(ids.includes("weight:50"));
  assert.equal(rows.find((r) => r.id === "milestone:40").fields[0].newValue, "v1.0");
});

test("atomgit: modify_history fills gaps without duplicating operate_logs", async () => {
  const paths = [];
  const atomHttp = {
    baseUrl: "https://example.invalid",
    json: async (path) => {
      paths.push(String(path));
      if (String(path).endsWith("/modify_history")) {
        return [
          { id: "h1", created_at: "2026-01-01T10:00:30+08:00", created: true, content: "initial body", user: { login: "alice" } },
          { id: "h2", created_at: "2026-01-02T11:00:00+08:00", content: "edited body", user: { login: "bob" } },
        ];
      }
      return [
        { id: 1, action_type: "create", user: { login: "alice" }, created_at: "2026-01-01T10:00:10+08:00", content: "created" },
      ];
    },
    req: async (path, opts) => ({ data: await atomHttp.json(path, opts), status: 200, headers: new Headers() }),
  };
  const rows = await atomgit(cfg, item, atomHttp);
  assert.ok(paths.some((p) => p.endsWith("/modify_history")));
  const historyRows = rows.filter((r) => String(r.id).startsWith("history:"));
  // h1 duplicates the create log (same actor + minute) → dropped; h2 is a real gap → kept.
  assert.deepEqual(historyRows.map((r) => r.id), ["history:h2"]);
  assert.equal(historyRows[0].action, "content_edited");
});

test("gitee family: owner-only vs full operate_logs paths", async () => {
  const seen = [];
  const fakeHttp = (path) => { seen.push(path); return [
    { id: 1, action_type: "add_label", user: { login: "alice" }, created_at: "2026-01-01T00:00:00+08:00", before_change_value: "", after_change_value: "&nbsp;bug&nbsp;" },
  ]; };
  const giteeRows = await gitee(cfg, item, httpOf(fakeHttp));
  const atomRows = await atomgit(cfg, item, httpOf(fakeHttp));
  assert.equal(seen[0], "/repos/owner/issues/42/operate_logs");
  assert.equal(seen[1], "/repos/owner/repo/issues/42/operate_logs");
  assert.equal(giteeRows[0].fields[0].newValue, "bug");
  assert.equal(atomRows[0].action, "labeled");
});
