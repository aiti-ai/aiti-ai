/**
 * Joplin provider plugin tests. All fixtures are synthetic; no real tokens,
 * account names or internal hosts are stored in the repository.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  ALL_SCOPE_ID, DEFAULT_BASE_URL, counts, folderLabels, getWorkItem,
  listScopes, listWorkItems, mapWorkItem, validate,
} from "../provider/api.ts";
import { ForgeHttpError, createHttp, sanitizeErrorText } from "../provider/http.ts";
import { joplinProvider } from "../provider/index.ts";

const SCOPE = { kind: "project", id: "folder1", label: "Work" };
const ALL = { kind: "project", id: ALL_SCOPE_ID, label: "All notes" };

/** Minimal Http double: records calls, answers from a path -> payload map. */
function httpOf(handler) {
  const calls = [];
  const json = async (path, opts = {}) => {
    calls.push({ path, opts });
    return handler(path, opts);
  };
  return { calls, baseUrl: "http://127.0.0.1:41184", json, req: async (p, o) => ({ data: await json(p, o), status: 200, headers: new Headers() }) };
}

const note = (over = {}) => ({
  id: "abcd1234ffffffff0000000000000000", parent_id: "folder1", title: "Synthetic note",
  is_todo: 0, todo_completed: 0, todo_due: 0,
  user_created_time: 1700000000000, user_updated_time: 1700000005000, source_url: "",
  ...over,
});

test("provider descriptor passes the registry contract shape", () => {
  assert.equal(joplinProvider.id, "joplin");
  assert.equal(joplinProvider.contract, 1);
  assert.equal(joplinProvider.capabilities.workItems.scope, "project");
  assert.equal(joplinProvider.capabilities.auth.includes("pat"), true);
  assert.deepEqual(joplinProvider.capabilities.clone, []);
  // A third-party registration through the service shape must not throw.
  const registered = [];
  const svc = { register: (p) => registered.push(p) };
  svc.register(joplinProvider);
  assert.deepEqual(registered.map((p) => p.id), ["joplin"]);
});

test("listScopes maps folders with hierarchy labels and the virtual all-notes scope", async () => {
  const http = httpOf(() => ({
    items: [
      { id: "f1", parent_id: "", title: "Work" },
      { id: "f2", parent_id: "f1", title: "Notes" },
    ],
    has_more: false,
  }));
  const page = await listScopes({}, {}, http);
  assert.equal(page.items.length, 3);
  assert.equal(page.items[0].id, ALL_SCOPE_ID);
  assert.equal(page.items[2].name, "Work / Notes");
  const pageQ = await listScopes({}, { q: "work" }, http);
  // "work" matches both "Work" and the hierarchical "Work / Notes" label.
  assert.deepEqual(pageQ.items.map((s) => s.id), ["f1", "f2"]);
  const pageQ2 = await listScopes({}, { q: "notes" }, http);
  // "notes" also matches the virtual "All notes" scope label.
  assert.deepEqual(pageQ2.items.map((s) => s.id), ["__all__", "f2"]);
});

test("folderLabels joins parent chains and tolerates missing parents", () => {
  const labels = folderLabels([
    { id: "a", parent_id: "", title: "A" },
    { id: "b", parent_id: "a", title: "B" },
    { id: "c", parent_id: "missing", title: "C" },
  ]);
  assert.equal(labels.get("b"), "A / B");
  assert.equal(labels.get("c"), "C");
});

test("list maps todos and notes: completed todo closed, plain note open", async () => {
  const http = httpOf(() => ({
    items: [
      note({ id: "11111111aaaa", title: "Plain note", is_todo: 0 }),
      note({ id: "22222222bbbb", title: "Open todo", is_todo: 1, todo_completed: 0 }),
      note({ id: "33333333cccc", title: "Done todo", is_todo: 1, todo_completed: 1700009000000 }),
    ],
    has_more: false,
  }));
  const page = await listWorkItems({}, SCOPE, {}, { page: 1, pageSize: 50 }, http);
  assert.equal(page.items.length, 3);
  assert.deepEqual(page.items.map((i) => i.state), ["open", "open", "closed"]);
  assert.deepEqual(page.items.map((i) => i.type), ["note", "todo", "todo"]);
  assert.equal(page.items[0].key, "11111111");
  assert.match(page.items[0].webUrl, /^joplin:\/\/x-callback-url\/openNote\?id=11111111/);
  // Folder path was used (not /notes) and pagination/light fields were requested.
  assert.equal(http.calls[0].path, "/folders/folder1/notes");
  assert.equal(http.calls[0].opts.query.limit, 50);
  assert.equal(http.calls[0].opts.query.order_dir, "DESC");
});

test("list applies local filters: keyword, states, excludeTerminal", async () => {
  const rows = [
    note({ id: "11111111aaaa", title: "Buy milk", is_todo: 1 }),
    note({ id: "22222222bbbb", title: "Read paper", is_todo: 1, todo_completed: 1 }),
    note({ id: "33333333cccc", title: "Milk study" }),
  ];
  const http = httpOf(() => ({ items: rows, has_more: false }));
  const kw = await listWorkItems({}, SCOPE, { keyword: "milk" }, {}, http);
  assert.equal(kw.items.length, 2);
  const onlyOpen = await listWorkItems({}, SCOPE, { states: ["open"] }, {}, http);
  assert.equal(onlyOpen.items.length, 2);
  const noDone = await listWorkItems({}, SCOPE, { excludeTerminal: true }, {}, http);
  assert.equal(noDone.items.length, 2);
});

test("list with keyword on the all-notes scope uses the search engine", async () => {
  const http = httpOf(() => ({ items: [note({ id: "44444444dddd", parent_id: "x", title: "Found" })], has_more: false }));
  const page = await listWorkItems({}, ALL, { keyword: "found" }, { page: 2, pageSize: 10 }, http);
  assert.equal(http.calls[0].path, "/search");
  assert.equal(http.calls[0].opts.query.query, "found");
  assert.equal(http.calls[0].opts.query.page, 2);
  assert.equal(page.items[0].title, "Found");
});

test("get reads the body and tags; markdown default, HTML -> richtext", async () => {
  const http = httpOf((path) => {
    if (path.endsWith("/tags")) return { items: [{ id: "t1", title: "research" }], has_more: false };
    return {
      id: "abcd1234ffffffff0000000000000000", parent_id: "f1", title: "Paper", markup_language: 1,
      body: "# Hello\nworld", is_todo: 0, source_url: "https://example.invalid/paper", todo_due: 0,
      user_created_time: 1700000000000, user_updated_time: 1700000005000,
    };
  });
  const item = await getWorkItem({}, SCOPE, "abcd1234", http);
  assert.equal(item.descriptionFormat, "markdown");
  assert.equal(item.description, "# Hello\nworld");
  assert.deepEqual(item.tags, ["research"]);
  assert.equal(item.extraFields.find((f) => f.label === "Source").value, "https://example.invalid/paper");
  const body = String(http.calls[0].path);
  assert.match(body, /^\/notes\/abcd1234$/);
  assert.match(http.calls[0].opts.query.fields, /body,markup_language/);

  const htmlHttp = httpOf((path) => {
    if (path.endsWith("/tags")) return { items: [], has_more: false };
    return { ...note({ title: "HTML note" }), markup_language: 2, body: "<p>hello <b>world</b></p>" };
  });
  const rich = await getWorkItem({}, SCOPE, "abcd1234", htmlHttp);
  assert.equal(rich.descriptionFormat, "richtext");
  assert.equal(rich.descriptionHtml, "<p>hello <b>world</b></p>");
  assert.equal(rich.description, "hello world");
});

test("counts: never seen -> changed equals open; seenAt counts open updates; caps at 1000", async () => {
  const rows = [
    note({ id: "11111111aaaa", is_todo: 1, todo_completed: 0, updated_time: 2000 }),
    note({ id: "22222222bbbb", is_todo: 1, todo_completed: 1, updated_time: 3000 }),
    note({ id: "33333333cccc", updated_time: 1500 }),
  ];
  const http = httpOf(() => ({ items: rows, has_more: false }));
  const fresh = await counts({}, SCOPE, undefined, http);
  assert.deepEqual(fresh, { open: 2, changed: 2 });
  const seen = await counts({}, SCOPE, 1800, http);
  assert.deepEqual(seen, { open: 2, changed: 1 });

  let pages = 0;
  const capHttp = httpOf(() => {
    pages++;
    return { items: Array.from({ length: 100 }, (_, i) => note({ id: String(i).padStart(32, "7") })), has_more: true };
  });
  const capped = await counts({}, SCOPE, 0, capHttp);
  assert.equal(pages, 10);
  assert.equal(capped.open, 1000);
  assert.equal(capped.openCapped, true);
  assert.equal(capped.changedCapped, true);
});

test("validate: missing token -> auth error; token probes /folders", async () => {
  await assert.rejects(validate({}, httpOf(() => ({ items: [], has_more: false }))), (e) => e.code === "auth");
  const calls = [];
  const http = httpOf((path) => {
    calls.push({ path });
    return { items: [{ id: "f1" }], has_more: false };
  });
  const account = await validate({ token: "synthetic-token" }, http);
  assert.equal(account.provider, "joplin");
  assert.equal(account.username, "Joplin");
  // Token injection happens in the http helper (covered by the dedicated tests);
  // validate itself probes /folders with the config token.
  assert.equal(calls[0].path, "/folders");
});

test("http helper injects the token query param and never leaks it in errors", async () => {
  const realFetch = globalThis.fetch;
  let seenUrl = "";
  globalThis.fetch = async (url) => {
    seenUrl = String(url);
    return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: { "content-type": "application/json" } });
  };
  try {
    const http = createHttp("http://127.0.0.1:41184", { token: "secret-token-value" });
    await assert.rejects(http.json("/folders"), (e) => {
      assert.equal(e.code, "forbidden");
      assert.ok(!String(e.message).includes("secret-token-value"));
      return true;
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.match(seenUrl, /token=secret-token-value/);
});

test("http helper: network failures produce a sanitized network error", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("fetch failed for http://127.0.0.1:41184/folders?token=abc123secret");
  };
  try {
    const http = createHttp("http://127.0.0.1:41184", { token: "abc123secret" });
    await assert.rejects(http.json("/folders"), (e) => {
      assert.equal(e.code, "network");
      assert.ok(!String(e.message).includes("abc123secret"));
      return true;
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("sanitizeErrorText redacts query tokens and auth headers", () => {
  const out = sanitizeErrorText("GET http://x/folders?token=abc123&limit=1 with Authorization: Bearer zz");
  assert.ok(out.includes("token=***"));
  assert.ok(out.includes("Authorization: ***"));
  assert.ok(!out.includes("abc123"));
  assert.ok(!out.includes("Bearer zz"));
});

test("http defaults to the loopback endpoint and appends the token once per request", async () => {
  assert.equal(DEFAULT_BASE_URL, "http://127.0.0.1:41184");
  const urls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ items: [], has_more: false }), { headers: { "content-type": "application/json" } });
  };
  try {
    const http = createHttp(DEFAULT_BASE_URL, { token: "t1" });
    await http.json("/folders", { query: { page: 1, limit: 1 } });
    await http.json("/folders", { query: { token: "override" } });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(urls[0], "http://127.0.0.1:41184/folders?page=1&limit=1&token=t1");
  assert.equal(urls[1], "http://127.0.0.1:41184/folders?token=t1");
  assert.match(mapWorkItem(note(), SCOPE).key, /^abcd1234/);
  assert.ok(new ForgeHttpError("x", { code: "auth" }) instanceof Error);
});
