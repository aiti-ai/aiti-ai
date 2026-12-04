/**
 * session-manager — Trae adapter tests（真 sqlite 造库，零外部依赖；parse 路径不触发 sqlcipher 解密）。
 *
 * Run: node --test pi-web-ext/session-manager/lib/agents/trae.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const { createTraeAdapter, stripSystemReminder, stripToolWrapper, stripUserInput, TRAE_KNOWN_KEY } =
  await import("./trae.ts");

const ROOT = mkdtempSync(join(tmpdir(), "trae-adapter-test-"));

/** Minimal plain-text db per the observed schema (parse() reads only these
 * columns). withParent=false builds a legacy db without parent_session_id
 * (degradation path); the fork fixture inserts a forked session row. */
function buildPlainDb(path, { withParent = true } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE chat_session (session_id text primary key, session_title text, project_id text,
      created_at integer, updated_at integer, deleted_at integer default 0${withParent ? ", parent_session_id text" : ""});
    CREATE TABLE project (project_id text primary key, absolute_path text);
    CREATE TABLE history_v2 (id integer primary key, session_id text not null,
      messages text, created_at integer, deleted_at integer default 0);
  `);
  db.prepare("INSERT INTO project VALUES (?,?)").run("p1", "/home/pi/proj");
  if (withParent) {
    db.prepare("INSERT INTO chat_session (session_id, session_title, project_id, created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?)").run(
      "sess_a1", "Greeting", "p1", 1788660000, 1788660500, 0);
    // fork chain: child.parent_session_id → parent (Trae UI/CLI fork lineage)
    db.prepare("INSERT INTO chat_session (session_id, session_title, project_id, created_at, updated_at, deleted_at, parent_session_id) VALUES (?,?,?,?,?,?,?)").run(
      "sess_a2", "Greeting (fork)", "p1", 1788661000, 1788661500, 0, "sess_a1");
    db.prepare("INSERT INTO history_v2 (session_id, messages, created_at, deleted_at) VALUES (?,?,?,0)").run(
      "sess_a2", JSON.stringify({ raw_messages: [{ role: "user", content: [{ type: "text", text: "forked turn" }] }] }), 1788661010);
  } else {
    db.prepare("INSERT INTO chat_session VALUES (?,?,?,?,?,?)").run(
      "sess_a1", "Greeting", "p1", 1788660000, 1788660500, 0);
  }
  // turns: user(wrapper) → assistant(+tool_calls) → tool(wrapper) → pure-reminder user turn
  const turns = [
    {
      role: "user",
      content: [
        { type: "text", text: "\n<system-reminder>\nToday's date: 2026-08-24\n</system-reminder>\n" },
        { type: "text", text: "<user_input>\nhi\n</user_input>" },
      ],
    },
    {
      role: "assistant",
      reasoning_content: "先问个路",
      content: [{ type: "text", text: "Hi there! 👋" }],
      tool_calls: [{ function_call: { name: "RunCommand", arguments: "{\"command\":\"pwd\"}" } }],
    },
    {
      role: "tool",
      content: [{ type: "text", text: "<toolcall_status>done</toolcall_status> <toolcall_result> /home/pi/proj </toolcall_result>" }],
    },
    {
      role: "user",
      content: [{ type: "text", text: "\n<system-reminder>\nThe maximum number of terminals is 5\n</system-reminder>\n" }],
    },
  ];
  db.prepare("INSERT INTO history_v2 (session_id, messages, created_at, deleted_at) VALUES (?,?,?,0)").run(
    "sess_a1", JSON.stringify({ raw_messages: turns }), 1788660010);
  db.close();
}

test("strip helpers unwrap trae wrappers", () => {
  assert.equal(stripSystemReminder("\n<system-reminder>x</system-reminder>\nkeep"), "keep");
  assert.equal(stripSystemReminder("no wrappers"), "no wrappers");
  assert.equal(stripToolWrapper("<toolcall_status>done</toolcall_status> <toolcall_result> body </toolcall_result>"), "body");
  assert.equal(stripUserInput("<user_input>\nhi\n</user_input>"), "hi");
  assert.equal(TRAE_KNOWN_KEY, "3605f6691095a993f03d5009c918352ef5be31ae31e8f000212b81ff058da773");
});

test("parse() reads decrypted plain db: user unwrapped, reminder-only turns dropped", async () => {
  const dbPath = join(ROOT, "trae-plain.sqlite");
  buildPlainDb(dbPath);
  const adapter = createTraeAdapter();
  const p = await adapter.parse({ sid: "sess_a1", path: `${dbPath}#session:sess_a1` });
  assert.ok(p, "parse should return a session");
  assert.equal(p.meta.name, "Greeting");
  assert.equal(p.meta.cwd, "/home/pi/proj");
  assert.equal(p.meta.firstMessage, "hi");
  assert.equal(p.meta.parentSid, undefined, "non-forked session carries no parentSid");
  const roles = p.messages.map((m) => m.role);
  assert.deepEqual(roles, ["user", "assistant", "toolResult"], "pure-reminder turn must be dropped");
  assert.equal(p.messages[1].text, "Hi there! 👋\n🛠 RunCommand {\"command\":\"pwd\"}");
  assert.equal(p.messages[1].thinking, "先问个路", "行内 reasoning 挂到该 assistant 行，不进正文");
  assert.equal(p.messages[2].text, "/home/pi/proj");
  // parse with unknown sid → null（不抛）
  assert.equal(await adapter.parse({ sid: "nope", path: `${dbPath}#session:nope` }), null);
});

test("parse() exposes fork chain: parent_session_id → meta.parentSid", async () => {
  const dbPath = join(ROOT, "trae-fork-plain.sqlite");
  buildPlainDb(dbPath);
  const adapter = createTraeAdapter("trae-cn", "Trae CN");
  const p = await adapter.parse({ sid: "sess_a2", path: `${dbPath}#session:sess_a2` });
  assert.ok(p, "forked session should parse");
  assert.equal(p.meta.name, "Greeting (fork)");
  assert.equal(p.meta.parentSid, "sess_a1", "fork child must point at its parent session");
});

test("parse() degrades on legacy db without parent_session_id column", async () => {
  const dbPath = join(ROOT, "trae-legacy-plain.sqlite");
  buildPlainDb(dbPath, { withParent: false });
  const adapter = createTraeAdapter();
  const p = await adapter.parse({ sid: "sess_a1", path: `${dbPath}#session:sess_a1` });
  assert.ok(p, "legacy db (pre-fork-era) must still parse");
  assert.equal(p.meta.name, "Greeting");
  assert.equal(p.meta.parentSid, undefined);
});

test("parameterized adapter: id/label propagate; injected dbs drive roots()", () => {
  const home = join(ROOT, "Trae CN", "ModularData", "ai-agent");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "database.db"), "x");
  const dbs = [join(home, "database.db")];
  const a = createTraeAdapter("trae-cn", "Trae CN", dbs);
  assert.equal(a.id, "trae-cn");
  assert.equal(a.label, "Trae CN");
  assert.deepEqual(a.roots(), [join(ROOT, "Trae CN")]);
  assert.deepEqual(createTraeAdapter("trae-cn", "Trae CN", [join(ROOT, "absent.db")]).roots(), []);
});

test("parse() returns null for non-session marker", async () => {
  const adapter = createTraeAdapter();
  assert.equal(await adapter.parse({ sid: "x", path: "/tmp/whatever.sqlite" }), null);
});

test.after(() => rmSync(ROOT, { recursive: true, force: true }));

test("reasoning 角色行挂到其后 assistant，不落成 toolResult", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trae-thinking-"));
  const dbPath = join(dir, "trae-think.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE chat_session (session_id text primary key, session_title text, project_id text,
    created_at integer, updated_at integer, deleted_at integer default 0, parent_session_id text);
CREATE TABLE project (project_id text primary key, absolute_path text);
CREATE TABLE history_v2 (id integer primary key, session_id text not null,
  messages text, created_at integer, deleted_at integer default 0);`);
  db.prepare("INSERT INTO project VALUES (?,?)").run("p1", "/tmp/proj");
  db.prepare("INSERT INTO chat_session (session_id, session_title, project_id, created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,0)").run(
    "sess_th", "Think", "p1", 1788660000, 1788661000);
  db.prepare("INSERT INTO history_v2 (session_id, messages, created_at, deleted_at) VALUES (?,?,?,0)").run("sess_th", JSON.stringify({
    raw_messages: [
      { role: "user", content: [{ type: "text", text: "查一下 hook" }] },
      { role: "reasoning", content: [{ type: "text", text: "先看 hook 文档" }] },
      { role: "assistant", content: [{ type: "text", text: "有，大致这样" }] },
    ],
  }), 1788660010);
  db.close();
  try {
    const p = await createTraeAdapter().parse({ sid: "sess_th", path: `${dbPath}#session:sess_th` });
    assert.ok(p);
    assert.deepEqual(p.messages.map((m) => m.role), ["user", "assistant"], "reasoning 行不落成 toolResult");
    assert.equal(p.messages[1].text, "有，大致这样");
    assert.equal(p.messages[1].thinking, "先看 hook 文档");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
