import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const {
  flushSessionScanIndexForTests,
  listSessionsIncremental,
  resetSessionScanIndexForTests,
  scanSessionFileInfo,
} = await jiti.import("./session-list-scanner.ts");
const { listAllSessions, invalidateSessionListCache } = await jiti.import("./session-reader.ts");
const timestamp = "2026-01-01T00:00:00.000Z";
const line = (entry) => JSON.stringify(entry) + "\n";
const message = (id, role, content, time = timestamp) => ({
  type: "message", id, parentId: null, timestamp: time, message: { role, content },
});

function fixture(t) {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const root = fs.mkdtempSync(join(tmpdir(), "pi-web-scanner-"));
  const dir = join(root, "sessions", "project");
  fs.mkdirSync(dir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = root;
  resetSessionScanIndexForTests();
  invalidateSessionListCache();
  t.after(() => {
    resetSessionScanIndexForTests();
    invalidateSessionListCache();
    globalThis.__piSessionPathCache = undefined;
    globalThis.__piPathToSessionIdCache = undefined;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(root, { recursive: true, force: true });
  });
  function write(id, entries = [], extraHeader = {}) {
    const path = join(dir, `${id}.jsonl`);
    fs.writeFileSync(path, line({ type: "session", version: 3, id, cwd: root, timestamp, ...extraHeader }) + entries.map(line).join(""));
    return path;
  }
  return { root, dir, write, indexPath: join(root, "pi-web-session-index.json") };
}

async function sdkMetadata() {
  return (await SessionManager.listAll()).map((session) => {
    const info = { ...session };
    delete info.allMessagesText;
    return info;
  });
}

test("matches SDK metadata and tie ordering across cache hits, mutations, and restarts", async (t) => {
  const { write, indexPath } = fixture(t);
  const a = write("a", [
    message("a1", "user", [{ type: "image", data: "ignored", mimeType: "image/png" }, { type: "text", text: "first" }, { type: "text", text: "request" }]),
    message("a2", "assistant", [{ type: "text", text: "answer" }]),
    message("a3", "toolResult", [{ type: "text", text: "output" }], "2026-01-03T00:00:00.000Z"),
    { type: "custom", data: "x".repeat(256 * 1024) },
  ]);
  const b = write("b", [message("b1", "user", "forked request")], { parentSession: a });
  const c = write("c");
  const opened = [];
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (path, ...args) => {
    opened.push(path);
    return createReadStream(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  async function check(label, expectedReads) {
    const expected = await sdkMetadata();
    opened.length = 0;
    const rebuiltNow = await listSessionsIncremental();
    if (label === "missing fingerprint") {
      for (const s of rebuiltNow) {
        fs.appendFileSync("/tmp/scanner-dbg.log", `DBG ${s.id} modified=${s.modified} mtime=${fs.statSync(s.path).mtimeMs}\n`);
      }
      fs.appendFileSync("/tmp/scanner-dbg.log", `DBG expected=${expected.map((s) => s.id)} rebuilt=${rebuiltNow.map((s) => s.id)}\n`);
    }
    assert.deepEqual(rebuiltNow, expected, label);
    assert.deepEqual([...opened].sort(), [...expectedReads].sort(), `${label}: scanned files`);
  }

  await check("cold", [a, b, c]);
  await check("warm", []);
  if (process.platform !== "win32") assert.equal(fs.statSync(indexPath).mode & 0o777, 0o600);
  resetSessionScanIndexForTests();
  await check("persisted cache", []);

  fs.appendFileSync(a, line({ type: "session_info", name: "  Renamed  " }));
  await check("rename preserves equal-time order", [a]);
  fs.appendFileSync(a, line({ type: "session_info", name: " " }));
  await check("explicit name clear", [a]);
  fs.appendFileSync(b, line(message("b2", "assistant", "new activity", "2026-01-02T00:00:00.000Z")));
  await check("append", [b]);
  write("a", [message("replacement", "user", "rewritten")]);
  await check("whole-file rewrite", [a]);
  const d = write("d", [message("d1", "user", "new session")]);
  fs.rmSync(c);
  await check("create and delete", [d]);

  resetSessionScanIndexForTests();
  fs.appendFileSync(a, line({ type: "session_info", name: "changed while stopped" }));
  fs.rmSync(b);
  await check("restart revalidates changed and deleted files", [a]);
  const persisted = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  assert.deepEqual(Object.keys(persisted.entries).sort(), [a, d].sort());
});

test("an equal-activity tie keeps the file mtime order on both the summary and full list paths", async (t) => {
  const { write } = fixture(t);
  const first = write("first", [message("f1", "user", "first")]);
  const second = write("second", [message("s1", "user", "second")]);
  const third = write("third", [message("t1", "user", "third")]);
  // Same activity timestamp: the file mtimes decide, newest first.
  const base = new Date("2026-06-01T00:00:00.000Z");
  fs.utimesSync(first, base, new Date(base.getTime() + 1000));
  fs.utimesSync(second, base, new Date(base.getTime() + 3000));
  fs.utimesSync(third, base, new Date(base.getTime() + 2000));
  resetSessionScanIndexForTests();
  invalidateSessionListCache();
  const expected = ["second", "third", "first"];
  assert.deepEqual((await listSessionsIncremental()).map((session) => session.id), expected);
  assert.deepEqual((await listAllSessions({ force: true })).map((session) => session.id), expected);
});

test("the index stores catalogue titles, while direct scans keep the full prompt for forks", async (t) => {
  const { write, indexPath } = fixture(t);
  const prompt = "a".repeat(499) + "😀" + "x".repeat(92_000) + "hidden-in-tail";
  const a = write("a", [message("a1", "user", prompt)]);
  const b = write("b");
  await listSessionsIncremental();
  const skill = '<skill name="pdf" location="/s/pdf/SKILL.md">\nReferences are relative to /s/pdf.\n\n'
    + "x".repeat(20_000) + "\n</skill>\n\nmerge these";
  fs.appendFileSync(b, line(message("b1", "user", skill)));
  await listSessionsIncremental();
  flushSessionScanIndexForTests();
  const saved = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  assert.equal(saved.entries[a].info.firstMessage, "a".repeat(499));
  assert.equal(saved.entries[b].info.firstMessage, "/skill:pdf merge these");
  assert.equal((await scanSessionFileInfo(a)).firstMessage, prompt);
  assert.equal((await scanSessionFileInfo(b)).firstMessage, skill);

  // An old index can supply the same titles without scanning unchanged files.
  saved.version = 1;
  saved.entries[a].info.firstMessage = prompt;
  saved.entries[b].info.firstMessage = skill;
  fs.writeFileSync(indexPath, JSON.stringify(saved));
  resetSessionScanIndexForTests();
  const titles = (rows) => rows.map((row) => row.firstMessage).sort();
  const expected = ["/skill:pdf merge these", "a".repeat(499)];
  assert.deepEqual(titles(await listSessionsIncremental({ deferDetails: true })), expected);
  fs.appendFileSync(a, line(message("a2", "assistant", "reply")));
  const rescan = await listSessionsIncremental();
  assert.deepEqual(titles(rescan), expected);
  // The appended assistant entry proves the changed file was read again.
  assert.equal(rescan.find((row) => row.id === "a").messageCount, 2);
  flushSessionScanIndexForTests();
  assert.ok(fs.statSync(indexPath).size < 10_000);
  resetSessionScanIndexForTests();
  const rows = await listSessionsIncremental();
  assert.deepEqual(titles(rows), expected);
  const { searchSessionContents } = await jiti.import("./session-search.ts");
  const hit = await searchSessionContents(await listAllSessions({ force: true }), "hidden-in-tail");
  assert.equal(hit.results[0].entryId, "a1");
});

test("discards malformed persisted entries and rebuilds the list from valid session files", async (t) => {
  const { write, indexPath } = fixture(t);
  const a = write("a", [message("a1", "user", "healthy")]);
  write("b", [message("b1", "user", "also healthy")]);
  const expected = await listSessionsIncremental();
  fs.appendFileSync("/tmp/scanner-dbg.log", "ENTER corruption test\n");
  const pristine = fs.readFileSync(indexPath, "utf8");
  const corruptions = [
    ["missing fingerprint", (entry) => { delete entry.fp; }],
    ["null fingerprint", (entry) => { entry.fp = null; }],
    ["string size", (entry) => { entry.fp.size = String(entry.fp.size); }],
    ["negative size", (entry) => { entry.fp.size = -1; }],
    ["invalid mtime", (entry) => { entry.fp.mtimeMs = null; }],
    ["missing metadata", (entry) => { delete entry.info; }],
    ["mismatched path", (entry) => { entry.info.path = "/elsewhere/session.jsonl"; }],
    ["invalid id", (entry) => { entry.info.id = null; }],
    ["invalid cwd", (entry) => { entry.info.cwd = []; }],
    ["invalid first message", (entry) => { entry.info.firstMessage = 1; }],
    ["invalid name", (entry) => { entry.info.name = {}; }],
    ["invalid parent", (entry) => { entry.info.parentSessionPath = []; }],
    ["invalid count", (entry) => { entry.info.messageCount = -1; }],
    ["invalid created", (entry) => { entry.info.created = "not a date"; }],
    ["invalid modified", (entry) => { entry.info.modified = "not a date"; }],
    ["null date", (entry) => { entry.info.created = null; }],
  ];
  for (const [label, corrupt] of corruptions) {
    const index = JSON.parse(pristine);
    corrupt(index.entries[a]);
    fs.writeFileSync(indexPath, JSON.stringify(index));
    resetSessionScanIndexForTests();
    assert.deepEqual(await listSessionsIncremental(), expected, label);
    const sessions = await listAllSessions({ force: true });
    if (label === "missing fingerprint") {
      for (const s of sessions) {
        fs.appendFileSync("/tmp/scanner-dbg.log", `DBG listAll ${s.id} modified=${s.modified} mtime=${fs.statSync(s.path).mtimeMs}\n`);
      }
      fs.appendFileSync("/tmp/scanner-dbg.log", `DBG listAll expected=${expected.map((s) => s.id + "@" + s.modified)} got=${sessions.map((s) => s.id + "@" + s.modified)}\n`);
    }
    assert.deepEqual(sessions.map((s) => s.id), expected.map((s) => s.id), label);
    resetSessionScanIndexForTests();
    assert.deepEqual(await listSessionsIncremental(), expected, `${label}: repaired cache survives restart`);
  }
  for (const source of ["{", "null", '{"version":2,"entries":{}}', '{"version":1,"entries":[]}', '{"version":1,"entries":{"broken":null}}']) {
    fs.writeFileSync(indexPath, source);
    resetSessionScanIndexForTests();
    assert.deepEqual(await listSessionsIncremental(), expected, source);
  }
});

test("retains SDK handling of partial lines, activity timestamps, and empty sessions", async (t) => {
  const { dir, write } = fixture(t);
  const a = write("a", [
    message("a1", "assistant", "not the first user message"),
    message("a2", "user", []),
    { ...message("a3", "user", "user message"), message: { role: "user", content: "user message", timestamp: Date.parse("2026-01-04T00:00:00.000Z") } },
  ]);
  fs.appendFileSync(a, '{"unfinished":');
  const b = write("b");
  fs.writeFileSync(b, "\nnot json\n" + fs.readFileSync(b, "utf8"));
  fs.writeFileSync(join(dir, "invalid.jsonl"), line(message("invalid", "user", "no header")));
  assert.deepEqual(await listSessionsIncremental(), await sdkMetadata());
});

test("defers changed-file details to a later scan", async (t) => {
  const { write } = fixture(t);
  const sessionPath = write("deferred", [
    message("d1", "user", "deferred request"),
    message("d2", "assistant", "deferred answer"),
  ]);

  // A summary listing reads only the header and stat, so the transcript-derived
  // fields stay empty and the row is marked as pending.
  const summary = await listSessionsIncremental({ deferDetails: true });
  assert.equal(summary.length, 1);
  assert.equal(summary[0].path, sessionPath);
  assert.equal(summary[0].detailsPending, true);
  assert.equal(summary[0].messageCount, 0);
  assert.equal(summary[0].firstMessage, "");
  assert.equal(summary[0].id, "deferred");
  assert.equal(summary[0].cwd, process.env.PI_CODING_AGENT_DIR);

  // The normal listing still hydrates the exact details.
  const detailed = await listSessionsIncremental();
  assert.equal(detailed[0].detailsPending, undefined);
  assert.equal(detailed[0].messageCount, 2);
  assert.equal(detailed[0].firstMessage, "deferred request");
});

test("a summary reads a header that runs past its first 4 KB, multibyte text included", async (t) => {
  const { write } = fixture(t);
  // "é" is two bytes; the odd-length prefix puts one across the 4096-byte boundary.
  const padding = "x".repeat(4001) + "é".repeat(200);
  write("long-header", [message("l1", "user", "after a long header")], { padding });

  const summary = await listSessionsIncremental({ deferDetails: true });
  assert.equal(summary.length, 1);
  assert.equal(summary[0].id, "long-header");
  assert.equal(summary[0].detailsPending, true);
});

test("a summary listing does not downgrade an already-scanned file", async (t) => {
  const { write } = fixture(t);
  write("cached", [message("c1", "user", "cached request")]);

  const detailed = await listSessionsIncremental();
  assert.equal(detailed[0].messageCount, 1);

  // The cached entry is complete, so the summary listing serves it as-is. The
  // scan index is persisted across restarts, so this is the common path: a
  // first paint should not blank details it is already holding.
  const summary = await listSessionsIncremental({ deferDetails: true });
  assert.equal(summary[0].detailsPending, undefined);
  assert.equal(summary[0].messageCount, 1);
  assert.equal(summary[0].firstMessage, "cached request");
  assert.equal((await listSessionsIncremental())[0].messageCount, 1);
});

test("a summary listing defers only the files the index has not scanned", async (t) => {
  const { write } = fixture(t);
  write("cached", [message("c1", "user", "cached request")]);
  assert.equal((await listSessionsIncremental())[0].messageCount, 1);

  // A file the index has never seen has no details to reuse, so it is the one
  // row that comes back pending — the point of the summary mode.
  write("fresh", [message("f1", "user", "fresh request")]);
  const summary = await listSessionsIncremental({ deferDetails: true });
  const byId = Object.fromEntries(summary.map((row) => [row.id, row]));
  assert.equal(byId.cached.detailsPending, undefined);
  assert.equal(byId.cached.messageCount, 1);
  assert.equal(byId.fresh.detailsPending, true);
  assert.equal(byId.fresh.messageCount, 0);
});

test("discovers sessions through project directory symlinks", { skip: process.platform === "win32" }, async (t) => {
  const { root, dir, write } = fixture(t);
  write("a", [message("a1", "user", "linked")]);
  const external = join(root, "external-project");
  fs.renameSync(dir, external);
  fs.symlinkSync(external, dir, "dir");
  assert.deepEqual(await listSessionsIncremental(), await sdkMetadata());
});

test("discovers subagent run transcripts nested under a parent session directory", async (t) => {
  const { root, dir, write } = fixture(t);
  write("parent", [message("p1", "user", "parent request")]);
  // The detached runner's layouts: the workflow form adds a run-id layer
  // (<parentDir>/<runId>/run-N/session.jsonl), the spawn form does not
  // (<parentDir>/run-N/session.jsonl). Tool artifacts are not sessions.
  const runIdDir = join(dir, "2026-01-01T00-00-00-000Z_parent", "ebe1d8e4-26f1-4de1-908c-1a6ae4f2c0ec", "run-0");
  fs.mkdirSync(runIdDir, { recursive: true });
  fs.writeFileSync(join(runIdDir, "session.jsonl"), line({ type: "session", version: 3, id: "run-child-1", cwd: root, timestamp, parentSession: join(dir, "parent.jsonl") }) + line(message("rc1", "user", "workflow child request")));
  const spawnDir = join(dir, "2026-01-01T00-00-00-000Z_parent2", "run-1");
  fs.mkdirSync(spawnDir, { recursive: true });
  fs.writeFileSync(join(spawnDir, "session.jsonl"), line({ type: "session", version: 3, id: "run-child-2", cwd: root, timestamp }) + line(message("rc2", "user", "spawn child request")));
  const artifacts = join(dir, "2026-01-01T00-00-00-000Z_parent3", "subagent-artifacts");
  fs.mkdirSync(artifacts, { recursive: true });
  fs.writeFileSync(join(artifacts, "session.jsonl"), line({ type: "session", version: 3, id: "run-artifact-not-a-session", cwd: root, timestamp }));

  const rows = await listSessionsIncremental();
  const ids = rows.map((row) => row.id).sort();
  assert.ok(ids.includes("run-child-1"), "workflow-layout transcript discovered");
  assert.ok(ids.includes("run-child-2"), "spawn-layout transcript discovered");
  assert.ok(!ids.includes("run-artifact-not-a-session"), "tool artifacts never become sessions");
  // And the SDK still only knows the top-level file: the nested discovery is this
  // scanner's own extension over the SDK's flat directory walk.
  assert.ok((await sdkMetadata().then((rows) => rows.map((r) => r.id))).includes("parent"));
});

test("a nested run artifact whose header carries parentSession (newer pi-subagents) still synthesizes a subagent relation", async (t) => {
  const { root, dir, write } = fixture(t);
  write("parent", [message("p1", "user", "parent request")]);
  // Newer pi-subagents runners stamp header parentSession onto the same nested
  // workflow layout. The file carries no pi-web subagent relation entries, so
  // the relation must come from the externalSubagent synthesis (header field
  // alone would otherwise degrade the row to a plain fork).
  const runIdDir = join(dir, "parent", "ebe1d8e4-26f1-4de1-908c-1a6ae4f2c0ec", "run-0");
  fs.mkdirSync(runIdDir, { recursive: true });
  fs.writeFileSync(join(runIdDir, "session.jsonl"),
    line({ type: "session", version: 3, id: "run-child-hdr", cwd: root, timestamp, parentSession: join(dir, "parent.jsonl") })
    + line(message("rch1", "user", "child request"))
    + line(message("rch2", "assistant", [{ type: "text", text: "done" }])));

  const rows = await listAllSessions({ force: true });
  const child = rows.find((row) => row.id === "run-child-hdr");
  assert.ok(child, "nested artifact listed");
  assert.deepEqual(child.relation, {
    kind: "subagent",
    parentSessionId: "parent",
    profile: "external",
    description: "child request",
    status: "completed",
  });
});

test("a nested run artifact without header parentSession (older pi-subagents) synthesizes the same subagent relation", async (t) => {
  const { root, dir, write } = fixture(t);
  write("parent", [message("p1", "user", "parent request")]);
  // Older artifacts convey the relation via env vars only: no header parentSession,
  // the on-disk layout alone identifies the parent. Same synthesis path, same shape.
  const runIdDir = join(dir, "parent", "ebe1d8e4-26f1-4de1-908c-1a6ae4f2c0ec", "run-0");
  fs.mkdirSync(runIdDir, { recursive: true });
  fs.writeFileSync(join(runIdDir, "session.jsonl"),
    line({ type: "session", version: 3, id: "run-child-legacy", cwd: root, timestamp })
    + line(message("rcl1", "user", "legacy child request"))
    + line(message("rcl2", "assistant", [{ type: "text", text: "done" }])));

  const rows = await listAllSessions({ force: true });
  const child = rows.find((row) => row.id === "run-child-legacy");
  assert.ok(child, "nested artifact listed");
  assert.deepEqual(child.relation, {
    kind: "subagent",
    parentSessionId: "parent",
    profile: "external",
    description: "legacy child request",
    status: "completed",
  });
});
