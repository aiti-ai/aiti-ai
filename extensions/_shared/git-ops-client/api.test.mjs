/**
 * git-ops-client · api unit tests (node --test, zero deps).
 *
 * The wrapper never throws, forwards an optional AbortSignal to fetch, and reports a
 * caller abort as data.aborted (the branch panel uses it to time out a hung load and
 * offer a retry instead of spinning on "Loading…" forever).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createGitOpsApi } from "./api.mjs";

test("refs forwards the signal and returns the parsed body", async () => {
  let seen = null;
  const api = createGitOpsApi({
    apiUrl: (p) => "/base" + p,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { status: 200, json: async () => ({ ok: true, current: "main" }) };
    },
  });
  const ac = new AbortController();
  const r = await api.refs("/repo", { signal: ac.signal });
  assert.equal(r.status, 200);
  assert.equal(r.data.current, "main");
  assert.equal(seen.url, "/base/api/extensions/aiti-git-ops/git/refs");
  assert.equal(seen.init.signal, ac.signal);
  assert.deepEqual(JSON.parse(seen.init.body), { cwd: "/repo" });
});

test("log keeps its query options in the body but never the signal", async () => {
  let body = null;
  const api = createGitOpsApi({
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return { status: 200, json: async () => ({ ok: true }) };
    },
  });
  const ac = new AbortController();
  await api.log("/repo", 5, { ref: "main", signal: ac.signal });
  assert.deepEqual(body, { cwd: "/repo", cursor: 5, ref: "main" });
});

test("an aborted call resolves as aborted instead of throwing", async () => {
  const api = createGitOpsApi({
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }),
  });
  const ac = new AbortController();
  const pending = api.stashList("/repo", { signal: ac.signal });
  ac.abort();
  const r = await pending;
  assert.equal(r.status, 0);
  assert.equal(r.data.aborted, true);
});

test("a network failure is a normal status-0 result", async () => {
  const api = createGitOpsApi({ fetchImpl: async () => { throw new Error("offline"); } });
  const r = await api.refs("/repo");
  assert.equal(r.status, 0);
  assert.equal(r.data.error, "offline");
});

test("conflict resolution helpers post to their engine endpoints", async () => {
  const seen = [];
  const api = createGitOpsApi({
    fetchImpl: async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return { status: 200, json: async () => ({ ok: true }) };
    },
  });
  const r1 = await api.resolveConflict("/repo", "src/a.ts", "theirs");
  const r2 = await api.opContinue("/repo");
  const r3 = await api.opAbort("/repo");
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
  assert.deepEqual(seen.map((s) => [s.url, s.body]), [
    ["/api/extensions/aiti-git-ops/git/resolve-conflict", { cwd: "/repo", path: "src/a.ts", side: "theirs" }],
    ["/api/extensions/aiti-git-ops/git/op/continue", { cwd: "/repo" }],
    ["/api/extensions/aiti-git-ops/git/op/abort", { cwd: "/repo" }],
  ]);
});
