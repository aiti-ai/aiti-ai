/**
 * session-manager — reasoning attach for the adapters without a dedicated suite
 * (DSH event log, Devin Desktop ACP message DB).
 *
 * Both used to drop reasoning rows entirely; the viewer then showed no thinking for
 * those sessions. The rule pinned here is the same as claude-like: a thought is never
 * a row of its own (empty bubble + inflated messageCount) — it rides on the next
 * assistant message row and never merges into the body text.
 *
 * Run: node --experimental-strip-types --test extensions/session-manager/lib/agents/reasoning-attach.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { zstdCompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

const ROOT = mkdtempSync(join(tmpdir(), "reasoning-attach-"));
// HOME + USERPROFILE: Windows os.homedir() reads USERPROFILE only, and every fixture
// below is placed under the sandbox home (adapters call homedir() lazily).
process.env.HOME = ROOT;
process.env.USERPROFILE = ROOT;

const { createDshAdapter } = await import("./dsh.ts");
const { createWindsurfAdapter } = await import("./windsurf.ts");

test.after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* temp */ } });

test("dsh: reasoning 块挂到同一条 assistant 消息，不进正文", () => {
  const dir = join(ROOT, ".dsh", "sessions", "--tmp-proj--", "session-1111");
  mkdirSync(dir, { recursive: true });
  const events = [
    { type: "session", time: 1789000000000, data: { id: "s-dsh-1", cwd: "/tmp/proj", createdAt: 1789000000000 } },
    { type: "user/message", time: 1789000001000, data: { content: [{ type: "text", text: "查一下" }] } },
    {
      type: "assistant/message",
      time: 1789000002000,
      data: { message: { model: "deepseek-v4", content: [{ type: "reasoning", text: "先看目录" }, { type: "text", text: "看到了" }] } },
    },
  ];
  writeFileSync(join(dir, "session.jsonl.zstd"), zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8")));

  const adapter = createDshAdapter();
  const ref = adapter.list().find((r) => r.path.includes("session-1111"));
  assert.ok(ref, "the fixture session is listed");
  const parsed = adapter.parse(ref);
  assert.ok(parsed);
  const assistant = parsed.messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.thinking, "先看目录");
  assert.equal(assistant?.text, "看到了", "reasoning never merges into the body");
  assert.equal(parsed.meta.messageCount, 2, "reasoning is not its own row");
});

test("windsurf: agent_thought 行挂到其后第一条消息，不单独成行", () => {
  const root = join(ROOT, ".config", "Devin", "User", "acp-messages");
  mkdirSync(root, { recursive: true });
  const dbPath = join(root, "s-devin-1.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE meta (key text primary key, value text); CREATE TABLE messages (position integer primary key, kind text, payload text);");
  db.prepare("INSERT INTO meta VALUES ('info', ?)").run(JSON.stringify({ title: "问一句" }));
  const chunk = (text) => JSON.stringify({ kind: "stream", content: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }] });
  const thought = (text) => JSON.stringify({ kind: "stream", content: [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }] });
  db.prepare("INSERT INTO messages VALUES (1, 'agent_thought', ?)").run(thought("想一下"));
  db.prepare("INSERT INTO messages VALUES (2, 'agent_message', ?)").run(chunk("答复"));
  db.close();

  const adapter = createWindsurfAdapter();
  const ref = adapter.list().find((r) => r.sid === "s-devin-1");
  assert.ok(ref, "the fixture session is listed");
  const parsed = adapter.parse(ref);
  assert.ok(parsed);
  assert.equal(parsed.messages.filter((m) => m.role === "assistant").length, 1, "the thought is not its own row");
  const assistant = parsed.messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.text, "答复");
  assert.equal(assistant?.thinking, "想一下");
});
