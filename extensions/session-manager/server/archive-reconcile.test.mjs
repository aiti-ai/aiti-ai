/**
 * session-manager archive guard / shared-data-dir index reconciliation tests.
 * Run: node --experimental-strip-types --test extensions/session-manager/server/archive-reconcile.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function cfgOf(root) {
  const c = join(root, "config");
  mkdirSync(c, { recursive: true });
  return c;
}

const { runArchive, syncIndex, backfillArchiveIndex, runtime, closeRuntime } = await import("./runtime.ts");
const { writeArchive, restoreFromArchive, archivePackagesDir } = await import("../lib/session-archive.ts");

function rawSession(id, ts, messages) {
  const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: ts, cwd: "/w" })];
  for (const [mid, text] of messages) {
    lines.push(JSON.stringify({ type: "message", id: mid, parentId: null, timestamp: ts, message: { role: "user", content: text } }));
  }
  return lines.join("\n") + "\n";
}

function cleanup(dir, cfg) {
  try { closeRuntime(cfg); } catch { /* ignore */ }
  rmSync(dir, { recursive: true, force: true });
}

test("auto archive: never running, requires time AND size gates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-auto-arch-"));
  const cfg = cfgOf(dir);
  try {
    const now = new Date();
    const oldTs = new Date(now.getTime() - 200 * 86400000).toISOString();
    const freshTs = now.toISOString();
    const pad = "x".repeat(8192);
    const mk = (name, id, ts, text) => {
      const p = join(dir, name);
      writeFileSync(p, rawSession(id, ts, [["m1", text]]));
      return p;
    };
    const oldBig = mk("old-big.jsonl", "oldBig", oldTs, "old big " + pad);
    const oldSmall = mk("old-small.jsonl", "oldSmall", oldTs, "old small");
    const freshBig = mk("fresh-big.jsonl", "freshBig", freshTs, "fresh big " + pad);
    const runningBig = mk("run-big.jsonl", "runBig", oldTs, "running big " + pad);
    const sessionList = [
      { id: "oldBig", path: oldBig, cwd: "/w", modified: oldTs },
      { id: "oldSmall", path: oldSmall, cwd: "/w", modified: oldTs },
      { id: "freshBig", path: freshBig, cwd: "/w", modified: freshTs },
      { id: "runBig", path: runningBig, cwd: "/w", modified: oldTs },
    ];
    const core = {
      async listSessions() { return sessionList; },
      async getRunningSessionIds() { return ["runBig"]; },
    };
    const result = await runArchive(cfg, core, { archiveAgeDays: 90, maxLiveSizeMb: 0.004 });
    assert.equal(result.archived, 1, "only old + big + idle session is auto-archived");
    assert.deepEqual(result.archivedIds, ["oldBig"]);
    assert.ok(!existsSync(oldBig), "oldBig archived");
    assert.ok(existsSync(oldSmall), "old small stays (size gate)");
    assert.ok(existsSync(freshBig), "fresh big stays (time gate)");
    assert.ok(existsSync(runningBig), "running session stays (running guard)");
    const idx = runtime(cfg).index;
    assert.equal(idx.getSession("oldBig").archived, 1);
    assert.equal(idx.getSession("freshBig").archived, 0);
    assert.equal(idx.getSession("runBig").archived, 0);
  } finally {
    cleanup(dir, cfg);
  }
});

test("peer-archived session stays visible: sync flips the vanished row to archived instead of GC-ing it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-peer-arch-"));
  const cfg = cfgOf(dir);
  try {
    const now = new Date().toISOString();
    const file = join(dir, "peer.jsonl");
    const raw = rawSession("peer1", now, [["m1", "peer archived keyword zzz"]]) ;
    writeFileSync(file, raw);
    const coreLive = { async listSessions() { return [{ id: "peer1", path: file, cwd: "/w", modified: now }]; }, async getRunningSessionIds() { return []; } };
    await syncIndex(cfg, coreLive);
    assert.equal(runtime(cfg).index.getSession("peer1").archived, 0);

    // Another instance (dev) archives it: write package + delete live file, without
    // touching this instance's index DB.
    const pkg = join(archivePackagesDir(cfg), "peer-test.pwarc");
    writeArchive(pkg, [{ sessionId: "peer1", path: file, cwd: "/w", modified: now, sizeBytes: raw.length, ageDays: 100 }]);
    unlinkSync(file);

    const coreEmpty = { async listSessions() { return []; }, async getRunningSessionIds() { return []; } };
    await syncIndex(cfg, coreEmpty);
    const row = runtime(cfg).index.getSession("peer1");
    assert.ok(row, "row must not be GC'd");
    assert.equal(row.archived, 1);
    assert.equal(row.archiveRef, "peer-test.pwarc");
    assert.ok(runtime(cfg).index.archivedRows().some((r) => r.id === "peer1"), "listed in archived bucket");

    // Peer restores it: package entry removed, live file written back; local sync flips live.
    restoreFromArchive(cfg, "peer1");
    assert.equal(existsSync(file), true);
    await syncIndex(cfg, coreLive);
    const live = runtime(cfg).index.getSession("peer1");
    assert.equal(live.archived, 0);
    assert.equal(live.archiveRef, null);
    assert.ok(!runtime(cfg).index.archivedRows().some((r) => r.id === "peer1"));
  } finally {
    cleanup(dir, cfg);
  }
});

test("backfill imports peer-archived sessions this index never indexed (list + messages + search)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arch-backfill-"));
  const cfg = cfgOf(dir);
  try {
    const now = new Date().toISOString();
    const file = join(dir, "never-indexed.jsonl");
    const raw = rawSession("never1", now, [["m1", "unique backfill needle qqq"], ["m2", "second message"]]);
    writeFileSync(file, raw);
    const pkg = join(archivePackagesDir(cfg), "never-test.pwarc");
    writeArchive(pkg, [{ sessionId: "never1", path: file, cwd: "/w", modified: now, sizeBytes: raw.length, ageDays: 100 }]);
    unlinkSync(file);

    // Direct call first (no syncIndex): the archived row is imported from the .pwarc block.
    const result = await backfillArchiveIndex(cfg);
    assert.equal(result.imported, 1);
    const coreEmpty = { async listSessions() { return []; }, async getRunningSessionIds() { return []; } };
    await syncIndex(cfg, coreEmpty);
    const idx = runtime(cfg).index;
    const row = idx.getSession("never1");
    assert.ok(row, "backfilled row exists");
    assert.equal(row.archived, 1);
    assert.equal(row.archiveRef, "never-test.pwarc");
    assert.equal(row.cwd, "/w");
    assert.equal(row.messageCount, 2);
    assert.ok(idx.archivedRows().some((r) => r.id === "never1"));
    assert.equal(idx.sessionPage("never1", { offset: 0, limit: 10 })?.total, 2);
    assert.ok(idx.search("unique backfill needle qqq", 10).some((h) => h.sessionId === "never1"));
  } finally {
    cleanup(dir, cfg);
  }
});
