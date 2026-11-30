/**
 * session-manager — FTS rowid re-key (schema v2) tests.
 *
 * v2 keys fts.rowid to messages.rowid, so wiping one session is a rowid seek per row
 * instead of a full scan of the whole FTS index (2026-11-29 host freeze).
 *
 * Run: node --experimental-strip-types --test extensions/session-manager/lib/session-index-fts-rowid.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { openSessionIndex } = await import("./session-index.ts");
const { DatabaseSync } = await import("node:sqlite");

function writeSessionFile(dir, id, texts) {
  const f = join(dir, `${id}.jsonl`);
  const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-11-29T00:00:00Z", cwd: dir })];
  texts.forEach((t, i) => lines.push(JSON.stringify({
    type: "message",
    id: `m${i}`,
    timestamp: `2026-11-29T00:00:0${i + 1}Z`,
    message: { role: "user", content: [{ type: "text", text: t }] },
  })));
  writeFileSync(f, lines.join("\n") + "\n");
  return f;
}

test("v2: fts.rowid mirrors messages.rowid; removeSession drops only that session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-fts-rowid-"));
  try {
    const dbPath = join(dir, "index.sqlite");
    const idx = openSessionIndex(dbPath);
    const a = writeSessionFile(dir, "sa", ["alpha one", "alpha two"]);
    const b = writeSessionFile(dir, "sb", ["beta three"]);
    await idx.sync([{ path: a, id: "sa", cwd: dir }, { path: b, id: "sb", cwd: dir }]);
    idx.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    const keyed = db.prepare("SELECT count(*) AS c FROM fts JOIN messages ON messages.rowid = fts.rowid").get();
    const total = db.prepare("SELECT count(*) AS c FROM fts").get();
    const ver = db.prepare("PRAGMA user_version").get();
    db.close();
    assert.equal(Number(total.c), 3, "3 messages indexed");
    assert.equal(Number(keyed.c), 3, "every fts row is keyed by its messages rowid");
    assert.ok(Number(ver.user_version) >= 2, "a fresh index is stamped v2 (nothing to re-key)");

    const idx2 = openSessionIndex(dbPath);
    assert.equal(idx2.search("alpha", 10).length, 1);
    idx2.removeSession("sa");
    assert.equal(idx2.search("alpha", 10).length, 0, "fts rows removed with the session");
    assert.equal(idx2.search("beta", 10).length, 1, "other sessions untouched");
    idx2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migrateFtsRowids: legacy rows rebuilt from messages, v2 stamped, resumable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-fts-migr-"));
  try {
    const dbPath = join(dir, "index.sqlite");
    const idx = openSessionIndex(dbPath);
    const a = writeSessionFile(dir, "sa", ["gamma one", "gamma two"]);
    await idx.sync([{ path: a, id: "sa", cwd: dir }]);
    idx.close();

    // Simulate a pre-v2 DB: fts rows with arbitrary (auto) rowids plus a junk row whose
    // session no longer has messages — the rebuild is the only correct re-key.
    const db = new DatabaseSync(dbPath);
    db.exec("DROP TABLE fts");
    db.exec("CREATE VIRTUAL TABLE fts USING fts5(session_id UNINDEXED, role UNINDEXED, text, tokenize='trigram')");
    const ins = db.prepare("INSERT INTO fts (session_id, role, text) VALUES (?, ?, ?)");
    ins.run("sa", "user", "gamma one");
    ins.run("sa", "user", "gamma two");
    ins.run("gone", "user", "orphan junk");
    db.exec("PRAGMA user_version = 0");
    db.close();

    const idx2 = openSessionIndex(dbPath);
    const r1 = await idx2.migrateFtsRowids({ chunkRows: 200 });
    assert.equal(r1.done, true);
    assert.equal(r1.moved, 2, "rebuilt from messages only (junk row dropped)");

    const check = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(Number(check.prepare("PRAGMA user_version").get().user_version), 2, "v2 stamped");
    assert.equal(Number(check.prepare("SELECT count(*) AS c FROM fts").get().c), 2, "legacy rows gone");
    assert.equal(Number(check.prepare("SELECT count(*) AS c FROM fts JOIN messages ON messages.rowid = fts.rowid").get().c), 2, "re-keyed");
    check.close();

    assert.equal(idx2.search("gamma", 10).length, 1, "search still works after re-key");
    assert.equal(idx2.search("orphan", 10).length, 0, "junk row no longer matches");
    assert.deepEqual(await idx2.migrateFtsRowids(), { done: true, moved: 0 }, "idempotent once v2");

    // The v2 delete path must actually be in use now.
    idx2.removeSession("sa");
    assert.equal(idx2.search("gamma", 10).length, 0);
    idx2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backfillFtsThinking: 旧行回填后 reasoning 可被搜索，幂等且可续跑", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-fts-thinking-"));
  try {
    const dbPath = join(dir, "index.sqlite");
    const idx = openSessionIndex(dbPath);
    // Simulate a pre-thinking row: thinking present in messages, FTS text body-only.
    const p = {
      meta: {
        path: "virtual://f1", id: "f1", cwd: "/tmp/proj", name: "s-f1",
        created: "2026-11-29T00:00:00.000Z", modified: "2026-11-29T00:01:00.000Z",
        messageCount: 2, firstMessage: "ask", lastMessage: "answer",
      },
      messages: [
        { entryId: "e0", role: "user", ts: null, text: "ask f1" },
        { entryId: "e1", role: "assistant", ts: null, text: "answer f1", thinking: "旧的推理正文" },
      ],
      files: [],
    };
    // Sync writes body+thinking today; roll the FTS copy back to the legacy shape.
    await idx.syncExt("zcode", [{ sid: "f1", path: "/tmp/fake/db.sqlite#session:f1", rev: 1 }], () => p);
    idx.close();

    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT OR REPLACE INTO fts (rowid, session_id, role, text) SELECT rowid, session_id, role, text FROM messages WHERE thinking IS NOT NULL").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM fts WHERE text LIKE '%旧的推理正文%'").get().n, 0, "precondition: FTS has no reasoning");
    db.close();

    const idx2 = openSessionIndex(dbPath);
    const r = await idx2.backfillFtsThinking({ chunkRows: 100 });
    assert.equal(r.done, true);
    assert.ok(r.moved >= 1);
    const hits = idx2.search("旧的推理正文", 10);
    assert.equal(hits.length, 1, "backfill makes the reasoning searchable");
    assert.deepEqual(await idx2.backfillFtsThinking(), { done: true, moved: 0 }, "idempotent once stamped");
    idx2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
