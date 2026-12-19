/**
 * ticket-api.ts tests — the ticketed request path and its one expired-ticket retry.
 *
 * Why it matters: the server's ticket map is in memory, so an extension reload / dev HMR
 * drops every ticket while an open page still caches them (up to 55min). Without the retry
 * the page keeps failing at /raw, /stat and save and stays on its stale cached copy —
 * "refresh does nothing, content is old". The retry must be exactly once, must force a
 * fresh ticket (the cached one is the dead one), and must not fire for other 403s.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-editor/client/src/ticket-api.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { EXPIRED_TICKET_ERROR, isExpiredTicket, createTicketedApi } = await import("./ticket-api.ts");
const { ensureEditorTicket, ticketedEditorPath } = await import("./host-shim.ts");

const expired = () => new Response(JSON.stringify({ error: EXPIRED_TICKET_ERROR }), {
  status: 403, headers: { "content-type": "application/json" },
});
const ok = (body = { content: "hi" }) => new Response(JSON.stringify(body), {
  status: 200, headers: { "content-type": "application/json" },
});

/** Drives createTicketedApi with a scripted fetch and a fake ticket rewriter. */
function rig(responses) {
  const calls = [];
  const rewrites = [];
  const api = createTicketedApi({
    base: () => "/api/extensions/aiti-editor",
    rewrite: async (path, force) => { rewrites.push({ path, force }); return `${force ? "/t/fresh" : "/t/stale"}${path}`; },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error("unexpected extra request");
      return next;
    },
  });
  return { api, calls, rewrites };
}

test("isExpiredTicket only matches the server's expired-ticket refusal", async () => {
  assert.equal(await isExpiredTicket(expired()), true);
  assert.equal(await isExpiredTicket(new Response(JSON.stringify({ error: "forbidden" }), { status: 403 })), false);
  assert.equal(await isExpiredTicket(new Response("not json", { status: 403 })), false);
  assert.equal(await isExpiredTicket(ok()), false);
  assert.equal(await isExpiredTicket(new Response("gone", { status: 404 })), false);
});

test("an expired ticket retries once with a forced-fresh ticket and returns that answer", async () => {
  const { api, calls, rewrites } = rig([expired(), ok({ content: "fresh" })]);
  const res = await api("/raw?filePath=%2Fp%2Fa.txt");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { content: "fresh" });
  // Second request reuses the same logical path but asks the rewriter for a new ticket.
  assert.deepEqual(rewrites, [
    { path: "/raw?filePath=%2Fp%2Fa.txt", force: false },
    { path: "/raw?filePath=%2Fp%2Fa.txt", force: true },
  ]);
  assert.deepEqual(calls.map((c) => c.url), [
    "/api/extensions/aiti-editor/t/stale/raw?filePath=%2Fp%2Fa.txt",
    "/api/extensions/aiti-editor/t/fresh/raw?filePath=%2Fp%2Fa.txt",
  ]);
  // No cache: the raw response must never be served from the browser's HTTP cache.
  assert.deepEqual(calls.map((c) => c.init?.cache), ["no-store", "no-store"]);
});

test("a second refusal is returned as-is — the retry never loops", async () => {
  const { api, calls } = rig([expired(), expired()]);
  const res = await api("/stat?filePath=%2Fp%2Fa.txt");
  assert.equal(res.status, 403);
  assert.equal(calls.length, 2, "exactly one retry");
});

test("other statuses and other 403s go straight back, unread", async () => {
  const other = new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
  const { api, calls } = rig([other]);
  assert.equal(await api("/stat?filePath=%2Fp%2Fa.txt"), other);
  assert.equal(calls.length, 1, "no retry for a 403 that is not the ticket refusal");

  const missing = rig([new Response("nope", { status: 404 })]);
  assert.equal((await missing.api("/raw?filePath=%2Fx")).status, 404);
  assert.equal(missing.calls.length, 1);
});

test("the caller's init and the service base are honoured on both attempts", async () => {
  const { api, calls } = rig([expired(), ok()]);
  await api("/save", { method: "POST", body: JSON.stringify({ filePath: "/p/a.txt" }), headers: { "content-type": "application/json" } });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.init.method, "POST");
    assert.deepEqual(call.init.headers, { "content-type": "application/json" });
    assert.equal(call.url, "/api/extensions/aiti-editor/t/" + (call === calls[0] ? "stale" : "fresh") + "/save");
  }
});

test("force issues a new ticket instead of reusing the cached (dead) one", async () => {
  const posted = [];
  const saved = { fetch: globalThis.fetch };
  globalThis.fetch = async (url, init) => {
    posted.push({ url, body: JSON.parse(init.body) });
    const n = posted.length;
    return new Response(JSON.stringify({ ticket: `tk${n}`, expiresIn: 3600 }), { status: 200 });
  };
  try {
    const first = await ensureEditorTicket("/p/a.txt");
    assert.equal(first, "tk1");
    // Cached: no second POST.
    assert.equal(await ensureEditorTicket("/p/a.txt"), "tk1");
    assert.equal(posted.length, 1);
    // force: the cached ticket is the one the server forgot.
    assert.equal(await ensureEditorTicket("/p/a.txt", undefined, true), "tk2");
    assert.equal(posted.length, 2);
    // ... and the fresh one becomes the new cache entry.
    assert.equal(await ensureEditorTicket("/p/a.txt"), "tk2");
    assert.equal(posted.length, 2);
    const path = await ticketedEditorPath("/raw?filePath=%2Fp%2Fa.txt&bust=1", true);
    assert.equal(path, "/t/tk3/raw?bust=1", "a forced rewrite carries the fresh ticket and keeps other query params");
  } finally {
    globalThis.fetch = saved.fetch;
  }
});

test("concurrent calls share one in-flight ticket request", async () => {
  let posts = 0;
  const saved = { fetch: globalThis.fetch };
  globalThis.fetch = async () => {
    posts += 1;
    await new Promise((r) => setTimeout(r, 5));
    return new Response(JSON.stringify({ ticket: "tkShared", expiresIn: 3600 }), { status: 200 });
  };
  try {
    const tickets = await Promise.all([ensureEditorTicket("/p/b.txt"), ensureEditorTicket("/p/b.txt"), ensureEditorTicket("/p/b.txt")]);
    assert.deepEqual(tickets, ["tkShared", "tkShared", "tkShared"]);
    assert.equal(posts, 1, "one POST for concurrent callers");
  } finally {
    globalThis.fetch = saved.fetch;
  }
});
test("ticket cache is scoped by root (same file, different preview namespace)", async () => {
  const posted = [];
  const saved = { fetch: globalThis.fetch };
  globalThis.fetch = async (url, init) => {
    posted.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ticket: "tk" + posted.length, expiresIn: 3600 }), { status: 200 });
  };
  try {
    const a = await ensureEditorTicket("/p/root-scope.txt", "/proj");
    const b = await ensureEditorTicket("/p/root-scope.txt", "/proj");
    const c = await ensureEditorTicket("/p/root-scope.txt");
    assert.equal(a, b, "same root → cached");
    assert.notEqual(a, c, "different root → separate ticket");
    assert.deepEqual(posted.map((x) => x.root), ["/proj", undefined]);
  } finally {
    globalThis.fetch = saved.fetch;
  }
});
