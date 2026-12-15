import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { api } from "../server/routes.ts";
import { registry } from "../server/registry.ts";
import { shutdown, startup } from "../server/runtime.ts";

const root = mkdtempSync(join(tmpdir(), "codehub-search-all-"));
startup({
  configDir: join(root, "config"),
  stateDir: join(root, "state"),
  cacheDir: join(root, "cache"),
  services: { provide: () => () => {}, get: () => undefined },
});

function wi(id, scope, extra = {}) {
  return { id: String(id), key: String(id), title: `item ${id}`, type: "Issue", status: "open", state: "open", tags: [], scope, ...extra };
}

function makeProvider(id, workItems, code) {
  return {
    id,
    label: id,
    contract: 1,
    capabilities: { auth: ["pat"], clone: ["https"], workItems: { scope: "repo", comments: true }, ...(code ? { code } : {}) },
    auth: { pat: { fields: [], validate: async () => ({ provider: id, userId: "u", username: "u" }) } },
    httpFor: () => ({ baseUrl: "", req: async () => ({ data: {}, status: 200, headers: new Headers() }), json: async () => ({}) }),
    workItems,
    ...(code ? { code } : {}),
  };
}

const calls = { searchGlobal: 0, list: [], pullRequests: 0 };

registry.register(makeProvider("glob", {
  listScopes: async () => ({ items: [], page: 1, pageSize: 50, hasMore: false }),
  list: async () => ({ items: [], page: 1, pageSize: 5, hasMore: false }),
  get: async (_c, _h, scope, id) => wi(id, scope),
  comments: async () => [],
  searchGlobal: async (_cfg, _http, q) => {
    calls.searchGlobal++;
    const a = { kind: "repo", id: "o/r", label: "o/r" };
    const b = { kind: "repo", id: "x/y", label: "x/y" };
    return [
      { item: wi(1, a, { title: `${q.keyword} bug` }), scope: a },
      { item: wi(1, a, { title: `${q.keyword} bug` }), scope: a },
      { item: wi(2, b, { title: "unrelated", description: `${q.keyword} inside the body` }), scope: b },
    ];
  },
}));

registry.register(makeProvider("plain", {
  listScopes: async () => ({ items: [], page: 1, pageSize: 50, hasMore: false }),
  list: async (_cfg, _http, scope) => {
    calls.list.push(scope.id);
    return { items: [wi(7, scope, { title: "needle issue" })], page: 1, pageSize: 5, hasMore: false };
  },
  get: async (_c, _h, scope, id) => wi(id, scope),
  comments: async () => [],
}, {
  listPullRequests: async (_cfg, _http, repo) => {
    calls.pullRequests++;
    return { items: [wi(8, { kind: "repo", id: repo.path, label: repo.path }, { kind: "pr", type: "PR", title: "needle PR" })], page: 1, pageSize: 5, hasMore: false };
  },
}));

registry.register(makeProvider("plain2", {
  listScopes: async () => ({ items: [], page: 1, pageSize: 50, hasMore: false }),
  list: async () => ({ items: [], page: 1, pageSize: 5, hasMore: false }),
  get: async (_c, _h, scope, id) => wi(id, scope),
  comments: async () => [],
}));

registry.register(makeProvider("slow", {
  listScopes: async () => ({ items: [], page: 1, pageSize: 50, hasMore: false }),
  list: async () => ({ items: [], page: 1, pageSize: 5, hasMore: false }),
  get: async (_c, _h, scope, id) => wi(id, scope),
  comments: async () => [],
  searchGlobal: () => new Promise(() => {}),
}));

registry.register(makeProvider("broken", {
  listScopes: async () => ({ items: [], page: 1, pageSize: 50, hasMore: false }),
  list: async () => ({ items: [], page: 1, pageSize: 5, hasMore: false }),
  get: async (_c, _h, scope, id) => wi(id, scope),
  comments: async () => [],
  searchGlobal: async () => { throw new Error("boom"); },
}));

async function call(method, segments, query = {}, body) {
  const url = new URL("http://127.0.0.1:30142/api/extensions/aiti-codehub/" + segments.join("/"));
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  const res = await api(new Request(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }), { path: segments, searchParams: url.searchParams });
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function configure(...providers) {
  for (const provider of providers) {
    const res = await call("POST", ["config"], {}, { provider, config: { token: "t", authType: "pat" } });
    assert.equal(res.status, 200);
  }
}

const search = (q, extra = {}) => call("GET", ["workitems", "search-all"], { q, ...extra });

test("search-all: provider global hook, dedupe and title-first ranking", async () => {
  await configure("glob");
  const { status, data } = await search("globalalpha", { providers: "glob" });
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.items.length, 2);
  assert.equal(data.items[0].item.id, "1", "title hit ranks before body hit");
  assert.equal(data.items[0].provider, "glob");
  assert.equal(data.items[1].scope.id, "x/y");
  assert.equal(data.errors.length, 0);
  assert.ok(calls.searchGlobal >= 1);
  assert.equal(data.skipped.length, 0);
});

test("search-all: favorite scopes searched, pull requests included", async () => {
  await configure("plain");
  await call("POST", ["state", "favorite"], {}, { provider: "plain", kind: "repos", id: "o/r" });
  const { data } = await search("needlefav", { providers: "plain" });
  assert.equal(data.items.filter((h) => h.item.kind === "pr").length, 1);
  assert.ok(data.items.some((h) => h.item.id === "7"));
  assert.ok(calls.list.includes("o/r"));
  assert.ok(calls.pullRequests >= 1);
});

test("search-all: recents used when nothing is starred", async () => {
  await configure("plain");
  await call("POST", ["state", "favorite"], {}, { provider: "plain", kind: "repos", id: "o/r" }); // un-star
  await call("POST", ["state", "recent"], {}, { provider: "plain", kind: "repo", id: "z/z", label: "z/z" });
  const { data } = await search("needlerecent", { providers: "plain" });
  assert.ok(calls.list.includes("z/z"));
  assert.ok(data.items.every((h) => h.scope.id === "z/z"));
});

test("search-all: instance without favorites or recents is skipped", async () => {
  await configure("plain2");
  const { data } = await search("skipme", { providers: "plain2" });
  assert.deepEqual(data.skipped, [{ provider: "plain2", label: "plain2" }]);
  assert.equal(data.items.length, 0);
});

test("search-all: budget timeout returns finished results as partial", async () => {
  await configure("glob", "slow");
  const started = Date.now();
  const { data } = await search("budgettest", { providers: "glob,slow", budgetMs: 200 });
  assert.equal(data.partial, true);
  assert.ok(Date.now() - started < 2000);
  assert.ok(data.items.length >= 2, "the fast account still contributes");
  assert.ok(data.errors.some((e) => e.provider === "slow"));
});

test("search-all: one failing account does not hide the others", async () => {
  await configure("glob", "broken");
  const { data } = await search("failuretest", { providers: "glob,broken" });
  assert.equal(data.partial, false);
  assert.ok(data.items.length >= 2);
  assert.ok(data.errors.some((e) => e.provider === "broken" && /boom/.test(e.error)));
});

test("cleanup", () => {
  shutdown();
  rmSync(root, { recursive: true, force: true });
});
