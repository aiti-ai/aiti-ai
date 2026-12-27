/**
 * Work-item activity route tests (synthetic fixtures only, no real tokens/data).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { api } from "../server/routes.ts";
import { registry } from "../server/registry.ts";
import { shutdown, startup } from "../server/runtime.ts";

const root = mkdtempSync(join(tmpdir(), "codehub-activity-"));
startup({
  configDir: join(root, "config"),
  stateDir: join(root, "state"),
  cacheDir: join(root, "cache"),
  services: { provide: () => () => {}, get: () => undefined },
});

const scope = { kind: "repo", id: "o/r", label: "o/r" };
const item = { id: "42", key: "42", title: "Synthetic", type: "Issue", status: "open", state: "open", tags: [], scope };
const http = { baseUrl: "", req: async () => ({ data: {}, status: 200, headers: new Headers() }), json: async () => ({}) };

function baseProvider(id, overrides = {}) {
  return {
    id,
    label: id,
    contract: 1,
    capabilities: {
      auth: ["pat"],
      clone: ["https"],
      workItems: { scope: "repo", comments: true, filters: [] },
      code: { namespaces: false, repos: true, branches: false, mergeRequests: false },
    },
    auth: {
      pat: {
        fields: [{ key: "token", label: "Token", kind: "password", required: true }],
        validate: async () => ({ provider: id, userId: "u", username: "tester" }),
      },
    },
    httpFor: () => http,
    workItems: {
      listScopes: async () => ({ items: [], page: 1, pageSize: 50, hasMore: false }),
      list: async () => ({ items: [], page: 1, pageSize: 50, hasMore: false }),
      get: async () => item,
      comments: async () => [],
      ...overrides,
    },
  };
}

const timelineEvents = [
  { id: "e2", kind: "event", action: "labeled", rawAction: "label", createdAt: 2000, actor: "bot", fields: [{ label: "label", newValue: "bug" }] },
  { id: "e1", kind: "comment", action: "commented", body: "hello", bodyFormat: "text", createdAt: 1000, actor: "alice" },
];

registry.register(baseProvider("timeline", {
  activities: async () => timelineEvents,
  timelineIncludesComments: true,
  comments: async () => { throw new Error("comments must not be called when the timeline includes them"); },
}));
registry.register(baseProvider("plain"));
registry.register(baseProvider("bitbucket"));

async function call(provider, extra = {}) {
  const segments = ["workitems", "42", "activity"];
  const url = new URL("http://127.0.0.1:30142/api/extensions/aiti-codehub/" + segments.join("/"));
  for (const [k, v] of Object.entries({ provider, scopeKind: scope.kind, scopeId: scope.id, scopeLabel: scope.label, ...extra })) {
    url.searchParams.set(k, String(v));
  }
  const res = await api(new Request(url), { path: segments, searchParams: url.searchParams });
  return { status: res.status, data: await res.json() };
}

for (const id of ["timeline", "plain", "bitbucket"]) {
  const saved = await api(new Request("http://127.0.0.1:30142/api/extensions/aiti-codehub/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: id, config: { token: `synthetic-${id}`, authType: "pat" } }),
  }), { path: ["config"] });
  assert.equal(saved.status, 200);
}

test("activity: timeline provider merges, namespaces ids and sorts by createdAt", async () => {
  const { status, data } = await call("timeline");
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.capabilities.activities, true);
  assert.equal(data.capabilities.timelineIncludesComments, true);
  assert.deepEqual(data.activities.map((a) => a.id), ["timeline:comment:e1", "timeline:event:e2"]);
  assert.equal(data.activities[0].body, "hello");
  assert.equal(data.activities[1].fields[0].newValue, "bug");
  assert.equal(data.partial, undefined);
  const cached = await call("timeline");
  assert.equal(cached.data.cached, true);
  const fresh = await call("timeline", { refresh: "1" });
  assert.equal(fresh.data.cached, undefined);
});

test("activity: provider without activities falls back to comments", async () => {
  registry.get("plain").workItems.comments = async () => [{ id: "c1", author: "alice", body: "hi", bodyFormat: "text", createdAt: 500 }];
  const { status, data } = await call("plain");
  assert.equal(status, 200);
  assert.equal(data.capabilities.activities, false);
  assert.deepEqual(data.activities.map((a) => a.id), ["plain:comment:c1"]);
  assert.equal(data.activities[0].action, "commented");
});

test("activity: partial failures keep the other source", async () => {
  registry.get("plain").workItems.comments = async () => { throw new Error("upstream rejected x-yunxiao-token: pt-abc123456789"); };
  const { data } = await call("plain", { refresh: "1" });
  assert.equal(data.ok, true);
  assert.equal(data.activities.length, 0);
  assert.ok(data.partial.comments);
  assert.equal(data.partial.comments.includes("pt-abc123456789"), false);
});

test("activity: caps at 200 and reports truncation", async () => {
  const many = Array.from({ length: 205 }, (_, i) => ({ id: `event:x${i}`, kind: "event", action: "updated", createdAt: i }));
  registry.register(baseProvider("many", { activities: async () => many, timelineIncludesComments: true }));
  const saved = await api(new Request("http://127.0.0.1:30142/api/extensions/aiti-codehub/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "many", config: { token: "synthetic-many", authType: "pat" } }),
  }), { path: ["config"] });
  assert.equal(saved.status, 200);
  const { data } = await call("many");
  assert.equal(data.activities.length, 200);
  assert.equal(data.truncated, true);
  assert.equal(data.activities[0].id, "many:event:x0");
});

test("activity: cache is scoped per repo (same issue number must not collide)", async () => {
  registry.register(baseProvider("scoped", {
    get: async (_cfg, _http, sc, id) => ({ ...item, id, key: id, scope: sc }),
    activities: async (_cfg, _http, it) => [
      { id: "event:1", kind: "event", action: "created", createdAt: 1000, fields: [{ label: "repo", newValue: it.scope.id }] },
    ],
    timelineIncludesComments: true,
  }));
  const saved = await api(new Request("http://127.0.0.1:30142/api/extensions/aiti-codehub/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "scoped", config: { token: "synthetic-scoped", authType: "pat" } }),
  }), { path: ["config"] });
  assert.equal(saved.status, 200);

  const first = await call("scoped", { scopeId: "owner/one" });
  const second = await call("scoped", { scopeId: "owner/two" });
  assert.equal(first.data.activities[0].fields[0].newValue, "owner/one");
  assert.equal(second.data.activities[0].fields[0].newValue, "owner/two");
  assert.equal(second.data.cached, undefined);
});

test("activity: removed platform surfaces a note without claiming support", async () => {
  const { data } = await call("bitbucket");
  assert.equal(data.capabilities.activities, false);
  assert.equal(data.platformNote, "issues_removed");
});

test("cleanup", () => {
  shutdown();
  rmSync(root, { recursive: true, force: true });
});
