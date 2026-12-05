/**
 * sync-all (POST /sources/sync with agent:"*") unit tests —
 * plan: aiti-dev docs/session-manager-sources-reload-all-plan.md.
 *
 * Covers:
 *   1. happy path aggregation: sequential per-source results, {ok,synced,indexed,results} shape;
 *   2. one failing source never stops the rest (error recorded, later sources still synced);
 *   3. in-flight lock: a concurrent second call answers busy:true and runs nothing;
 *   4. only active sources are walked (inactive/discovered untouched);
 *   5. real chain through a provider-extension proxy adapter (hostRegistry fixture):
 *      manifest/list/session roundtrip ends in indexed counts.
 * Run: node --test server/ext-sources-sync-all.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { syncAllSources } = await import("./ext-sources.ts");

const idx = { syncExt: async () => ({ indexed: 0 }) };

function fixtureConfigDir(extSources, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sm-sync-all-"));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ extSources, ...extra }));
  return dir;
}
function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

test("sync-all aggregates successes and never stops on a failing source", async () => {
  const dir = fixtureConfigDir({ a: { active: true }, b: { active: true }, c: { active: true } });
  const calls = [];
  const syncOne = async (_configDir, _indexApi, agent) => {
    calls.push(agent);
    if (agent === "b") return { ok: false, error: "boom" };
    return { ok: true, indexed: agent === "a" ? 3 : 1 };
  };
  try {
    const r = await syncAllSources(dir, idx, { syncOne });
    assert.equal(r.ok, true);
    assert.equal(r.synced, 2);
    assert.equal(r.indexed, 4);
    assert.equal(r.results.a.ok, true);
    assert.equal(r.results.b.ok, false);
    assert.match(String(r.results.b.error), /boom/);
    assert.deepEqual(calls, ["a", "b", "c"]); // sequential + failure does not stop the rest
  } finally { cleanup(dir); }
});

test("sync-all busy lock: concurrent call answers busy and runs nothing", async () => {
  const dir = fixtureConfigDir({ a: { active: true } });
  let release;
  const gate = new Promise((r) => { release = r; });
  let runs = 0;
  const syncOne = async () => { runs += 1; await gate; return { ok: true, indexed: 1 }; };
  const p1 = syncAllSources(dir, idx, { syncOne });
  const p2 = await syncAllSources(dir, idx, { syncOne }); // first run still in flight
  assert.equal(p2.ok, false);
  assert.equal(p2.busy, true);
  release();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(runs, 1);
  cleanup(dir);
});

test("sync-all only walks active sources", async () => {
  const dir = fixtureConfigDir({ live: { active: true }, off: { active: false } });
  const calls = [];
  const syncOne = async (_configDir, _indexApi, agent) => { calls.push(agent); return { ok: true, indexed: 0 }; };
  try {
    const r = await syncAllSources(dir, idx, { syncOne });
    assert.equal(r.ok, true);
    assert.deepEqual([...calls].sort(), ["live"]); // "off" untouched
  } finally { cleanup(dir); }
});

test("sync-all through a provider proxy adapter (real chain)", async () => {
  const reg = {
    status: () => ({ "fake-ext": { provides: ["session-agent-source"] } }),
    api: async (req, segs) => {
      const op = segs[2];
      const agent = new URL(req.url).searchParams.get("agent") ?? "";
      if (op === "manifest") return Response.json({ agents: [{ id: "fixa", label: "FixA" }] });
      if (op === "list" && agent === "fixa") return Response.json({ sessions: [{ id: "s1", artifactPath: "provider:fake-ext#fixa:s1" }] });
      if (op === "session") {
        return Response.json({
          meta: { id: "s1", cwd: "/tmp", name: "n", created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z", messageCount: 1, firstMessage: "x", lastMessage: "x" },
          messages: [{ role: "user", text: "x", entryId: "e1", ts: "2026-01-01T00:00:00Z" }],
        });
      }
      return Response.json({}, { status: 404 });
    },
  };
  globalThis.__piWebExt = reg;
  // extSources entry marks the proxy source active; extRegisteredProviders wires the fixture provider
  const dir = fixtureConfigDir({ fixa: { active: true } }, { extRegisteredProviders: ["fake-ext"] });
  const parsed = [];
  const countingIdx = {
    syncExt: async (agent, refs, parse) => {
      let n = 0;
      for (const ref of refs) {
        const p = await parse(ref);
        if (p) { parsed.push(`${agent}:${ref.sid}`); n += 1; }
      }
      return { indexed: n };
    },
  };
  try {
    const r = await syncAllSources(dir, countingIdx);
    assert.equal(r.ok, true);
    assert.equal(r.synced, 1);
    assert.equal(r.indexed, 1);
    assert.equal(r.results.fixa.ok, true);
    assert.deepEqual(parsed, ["fixa:s1"]);
  } finally {
    delete globalThis.__piWebExt;
    cleanup(dir);
  }
});
