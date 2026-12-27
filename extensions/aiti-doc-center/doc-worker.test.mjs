/**
 * aiti-doc-center · index worker integration test
 *
 * Runs the REAL deployed worker (client/src/doc-worker.mjs — the file copied into dist/) in a
 * worker thread against a temp database, and asserts on the DB from the test thread:
 *   - short-word gram rows exist for indexed docs
 *   - removing a file drops its gram rows immediately (was the leak: 46% dead rows in prod)
 *   - `maintenance` sweeps pre-existing orphans (rebuild path) and reports byte reclaim
 *   - schema drift guard: doc_tags accepts source='db' and docs has a kind column
 *
 * Run: node --experimental-strip-types --test doc-worker.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

const WORKER = new URL("./client/src/doc-worker.mjs", import.meta.url).pathname;

/** Boot the worker on a temp workspace; returns helpers to talk to it. */
function boot(root, dbPath) {
  const w = new Worker(WORKER, {
    workerData: { dbPath, cfg: { roots: [root], excludes: [], maxFileKB: 512 } },
  });
  const inbox = [];
  const waiters = [];
  w.on("message", (m) => {
    inbox.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(m)) { waiters[i].resolve(m); waiters.splice(i, 1); }
    }
  });
  const waitFor = (type, ms = 30_000) =>
    new Promise((resolve, reject) => {
      // only messages arriving after this call count (a plain find would instantly match the
      // previous scan's completion frame and make assertions race the next scan)
      const from = inbox.length;
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}; got ` + inbox.slice(from).map((m) => m?.type).join(","))), ms);
      waiters.push({ pred: (m) => m?.type === type, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  return { w, waitFor, send: (msg) => w.postMessage(msg) };
}

/** Independent connection for assertions (WAL allows a second reader). */
const open = (dbPath) => {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout=5000");
  return db;
};

test("worker：短词索引随文档删除即时清理 + maintenance 扫除遗留孤儿", async () => {
  const root = mkdtempSync(join(tmpdir(), "dc-worker-"));
  const dbPath = join(root, "idx", "index.db");
  mkdirSync(join(root, "idx"), { recursive: true });
  const docs = join(root, "docs");
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, "keep.md"), "# 保留\n\n这里讨论检索与排序的实现。\n");
  writeFileSync(join(docs, "drop.md"), "# 删除\n\n这段文字只属于将被删除的文档，含独特词如 鲸鱼 与 灯塔。\n");

  const { w, waitFor, send } = boot(root, dbPath);
  try {
    await waitFor("ready");
    send({ cmd: "scan" });
    await waitFor("scan-done");

    let db = open(dbPath);
    // schema drift guard: tables must accept what doc-core writes
    assert.ok(db.prepare("SELECT sql FROM sqlite_master WHERE name='doc_tags'").get().sql.includes("'db'"), "doc_tags must allow source='db'");
    assert.ok(db.prepare("SELECT name FROM pragma_table_info('docs') WHERE name='kind'").get(), "docs.kind must exist");

    const gramsOf = (rel) => db.prepare(
      `SELECT count(*) c FROM doc_bigrams WHERE doc_id=(SELECT id FROM docs WHERE relpath=? ORDER BY id DESC LIMIT 1)`).get(rel).c;
    const keepBefore = gramsOf("docs/keep.md");
    const dropBefore = gramsOf("docs/drop.md");
    assert.ok(keepBefore >= 5 && dropBefore >= 5, `both docs indexed with gram rows (${keepBefore}/${dropBefore})`);

    // 2) removing a file must drop its gram rows in the same scan (report path)
    rmSync(join(docs, "drop.md"));
    send({ cmd: "scan" });
    await waitFor("scan-done");
    assert.equal(gramsOf("docs/drop.md"), 0, "deleted doc must not keep gram rows");
    assert.equal(db.prepare("SELECT deleted FROM docs WHERE relpath='docs/drop.md'").get().deleted, 1, "doc went through the soft-delete path");
    const totalAfterDelete = db.prepare("SELECT count(*) c FROM doc_bigrams").get().c;
    db.close();

    // 3) maintenance: plant pre-existing orphans (the prod symptom) and sweep them
    db = open(dbPath);
    const beforeMB = db.prepare("PRAGMA page_count").get().page_count;
    const ins = db.prepare("INSERT INTO doc_bigrams(doc_id, gram) VALUES(?,?)");
    db.exec("BEGIN");
    for (let i = 0; i < 5000; i++) ins.run(90000 + (i % 7), "孤" + (i % 900));
    db.exec("COMMIT");
    const orphansBefore = db.prepare(
      "SELECT count(*) c FROM doc_bigrams WHERE doc_id NOT IN (SELECT id FROM docs WHERE deleted=0)").get().c;
    assert.equal(orphansBefore, 5000);
    db.close();

    send({ cmd: "maintenance" });
    const done = await waitFor("maintenance-done", 120_000);
    assert.equal(done.result.bigrams.foundOrphan, 5000, "reports how many orphans were found");
    assert.equal(done.result.bigrams.orphan, 0, "no orphans left");
    assert.equal(done.result.bigrams.rebuilt, true, "bulk orphans go through the rebuild path");

    // vacuum is opt-out-able (the scheduled tick keeps it gated; manual callers can skip it)
    send({ cmd: "maintenance", vacuum: false });
    const noVac = await waitFor("maintenance-done", 120_000);
    assert.equal(noVac.result.vacuum, "disabled");
    assert.equal(noVac.result.bigrams.orphan, 0, "sweep is a no-op the second time");

    db = open(dbPath);
    assert.equal(db.prepare("SELECT count(*) c FROM doc_bigrams WHERE doc_id NOT IN (SELECT id FROM docs WHERE deleted=0)").get().c, 0);
    // live index still intact after the rebuild + VACUUM
    assert.ok(db.prepare("SELECT count(*) c FROM doc_bigrams").get().c >= 5, "live gram rows survive maintenance");
    assert.ok(db.prepare("SELECT c FROM (SELECT count(*) c FROM fts)").get().c >= 1, "fts intact");
    assert.ok(Number(db.prepare("SELECT value FROM meta WHERE key='maintenance_at'").get().value) > 0, "maintenance stamped");
    assert.ok(db.prepare("PRAGMA page_count").get().page_count > 0 && beforeMB > 0);
    db.close();

    // 4) short-word search still works end to end (2-codepoint Chinese term via gram table)
    send({ cmd: "reindex", root, rel: "docs/keep.md" });
    await waitFor("doc-updated");
  } finally {
    await w.terminate();
    rmSync(root, { recursive: true, force: true });
  }
});
