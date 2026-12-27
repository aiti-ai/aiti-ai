/**
 * Prompt-history data tests: the session extractor and the read-only index query.
 * The index is an in-memory SQLite with the same sessions/messages/fts shape.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  ftsQuery,
  recentIndexPrompts,
  searchIndexPrompts,
  textOfMessage,
  userPromptsFromSession,
} from "./prompt-history.ts";

function makeIndex() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, name TEXT, modified TEXT, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE messages (session_id TEXT, entry_id TEXT, role TEXT, ts TEXT, text TEXT);
    CREATE VIRTUAL TABLE fts USING fts5(session_id UNINDEXED, role UNINDEXED, text, tokenize='trigram');
  `);
  const session = db.prepare("INSERT INTO sessions (id, cwd, name, modified, archived) VALUES (?, ?, ?, ?, ?)");
  session.run("s1", "/work/a", "Session one", "2026-12-15T10:00:00Z", 0);
  session.run("s2", "/work/b", "Archived one", "2026-12-14T10:00:00Z", 1);
  const message = db.prepare("INSERT INTO messages (session_id, entry_id, role, ts, text) VALUES (?, ?, ?, ?, ?)");
  const fts = db.prepare("INSERT INTO fts (session_id, role, text) VALUES (?, ?, ?)");
  const add = (sessionId, entryId, role, text, ts = null) => {
    message.run(sessionId, entryId, role, ts, text);
    fts.run(sessionId, role, text);
  };
  add("s1", "e1", "user", "hello world prompt", "2026-12-15T09:00:00Z");
  add("s1", "e2", "assistant", "hello answer");
  add("s1", "e3", "user", "another hello prompt", "2026-12-15T09:30:00Z");
  add("s2", "e4", "user", "archived hello", "2026-12-14T09:00:00Z");
  return { db, path: ":memory:" };
}

test("textOfMessage: string and text blocks, other blocks ignored", () => {
  assert.equal(textOfMessage("plain"), "plain");
  assert.equal(textOfMessage([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]), "a\nb");
  assert.equal(textOfMessage(undefined), "");
});

test("userPromptsFromSession: user only, newest first, entry ids aligned, query filtered", () => {
  const context = {
    messages: [
      { role: "user", content: "first", timestamp: 1 },
      { role: "assistant", content: "answer" },
      { role: "user", content: [{ type: "text", text: "second prompt" }], timestamp: 2 },
      { role: "user", content: "   " },
    ],
    entryIds: ["e1", "e2", "e3", "e4"],
  };
  const all = userPromptsFromSession("s1", context);
  assert.deepEqual(all.map((item) => item.text), ["second prompt", "first"]);
  assert.deepEqual(all.map((item) => item.entryId), ["e3", "e1"]);
  const filtered = userPromptsFromSession("s1", context, "FIRST");
  assert.deepEqual(filtered.map((item) => item.text), ["first"]);
  assert.equal(userPromptsFromSession("s1", { messages: [{ role: "user", content: "x" }] })[0].entryId, "");
  assert.deepEqual(userPromptsFromSession("s1", null), []);
});

test("ftsQuery: terms are quoted and AND-joined, quotes escaped", () => {
  assert.equal(ftsQuery('foo "bar baz'), '"foo" AND """bar" AND "baz"');
});

test("searchIndexPrompts: FTS path separates archive buckets and returns full text", () => {
  const handle = makeIndex();
  const live = searchIndexPrompts(handle, "hello", { archived: false });
  assert.deepEqual(live.map((item) => item.text).sort(), ["another hello prompt", "hello world prompt"]);
  assert.ok(live.every((item) => item.sessionTitle === "Session one"));
  assert.ok(live.every((item) => item.entryId.startsWith("e")));
  const archived = searchIndexPrompts(handle, "hello", { archived: true });
  assert.deepEqual(archived.map((item) => item.text), ["archived hello"]);
  assert.equal(archived[0].archived, true);
});

test("searchIndexPrompts: short query falls back to LIKE", () => {
  const handle = makeIndex();
  const hits = searchIndexPrompts(handle, "he", { archived: false });
  assert.deepEqual(hits.map((item) => item.text).sort(), ["another hello prompt", "hello world prompt"]);
  assert.equal(searchIndexPrompts(handle, "he", { archived: true }).length, 1);
});

test("searchIndexPrompts: empty query lists the newest prompts of the bucket", () => {
  const handle = makeIndex();
  const live = recentIndexPrompts(handle, { archived: false, limit: 10 });
  assert.deepEqual(live.map((item) => item.text), ["another hello prompt", "hello world prompt"]);
  const archived = recentIndexPrompts(handle, { archived: true, limit: 10 });
  assert.deepEqual(archived.map((item) => item.text), ["archived hello"]);
});
