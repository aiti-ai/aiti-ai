/**
 * aiti-cmd-log · index lookup tests (own session, cross-session, command-text
 * recovery, cache invalidation).
 *
 * Run: node --experimental-strip-types --test lookup.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const lookup = await import("./lookup.ts");

const ID = "call_abc|fc_123";
const SESSION = "s-1";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "aiti-cmd-log-lookup-"));
  process.env.PI_CMD_LOG_DIR = dir;
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  mkdirSync(join(dir, "index"), { recursive: true });
  return dir;
}

function teardown(dir) {
  delete process.env.PI_CMD_LOG_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  rmSync(dir, { recursive: true, force: true });
}

const line = (toolCallId, command, extra = {}) => JSON.stringify({ toolCallId, command, ...extra }) + "\n";

/** Write one session transcript entry carrying a bash tool call. */
function writeSession(dir, sessionId, calls) {
  const sessions = join(dir, "agent", "sessions", "--proj--");
  mkdirSync(sessions, { recursive: true });
  const content = calls
    .map(([id, command]) => JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } }))
    .join("\n") + "\n";
  writeFileSync(join(sessions, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), content);
}

test("resolveEntry: own session", async () => {
  const dir = setup();
  try {
    writeFileSync(join(dir, "index", `${SESSION}.jsonl`), line(ID, "a | tail -1"));
    const entry = await lookup.resolveEntry(SESSION, ID);
    assert.equal(entry?.toolCallId, ID);
  } finally {
    teardown(dir);
  }
});

test("resolveEntry: another session by toolCallId", async () => {
  const dir = setup();
  try {
    writeFileSync(join(dir, "index", "child.jsonl"), line(ID, "a | tail -1"));
    const entry = await lookup.resolveEntry(SESSION, ID);
    assert.equal(entry?.toolCallId, ID);
  } finally {
    teardown(dir);
  }
});

test("resolveEntry: recovers a drifted id from the session transcript", async () => {
  const dir = setup();
  try {
    writeFileSync(join(dir, "index", "child.jsonl"), line(ID, "make | tail -3"));
    writeSession(dir, SESSION, [[ID, "make | tail -3"]]);
    const entry = await lookup.resolveEntry(SESSION, "drifted|id", "make | tail -3");
    assert.equal(entry?.toolCallId, ID);
    // without the command text there is nothing to recover from
    assert.equal(await lookup.resolveEntry(SESSION, "drifted|id"), null);
  } finally {
    teardown(dir);
  }
});

test("resolveEntry: long commands match on the shared prefix", async () => {
  const dir = setup();
  try {
    const long = "printf '%s' " + "x".repeat(600) + " | tail -1";
    writeFileSync(join(dir, "index", "child.jsonl"), line(ID, long));
    writeSession(dir, SESSION, [[ID, long]]);
    const entry = await lookup.resolveEntry(SESSION, "drifted|id", long.slice(0, lookup.CMD_MATCH_CHARS));
    assert.equal(entry?.toolCallId, ID);
  } finally {
    teardown(dir);
  }
});

test("resolveEntry: unknown stays null", async () => {
  const dir = setup();
  try {
    assert.equal(await lookup.resolveEntry(SESSION, "nope"), null);
  } finally {
    teardown(dir);
  }
});

test("readSessionIndex: cache follows the file (appended lines are seen)", async () => {
  const dir = setup();
  try {
    const file = join(dir, "index", `${SESSION}.jsonl`);
    writeFileSync(file, line("a|1", "one"));
    assert.equal((await lookup.readSessionIndex(SESSION)).length, 1);
    appendFileSync(file, line("b|2", "two"));
    assert.equal((await lookup.readSessionIndex(SESSION)).length, 2);
  } finally {
    teardown(dir);
  }
});

test("readIndexTail: last entry's timestamp and most recent session name", async () => {
  const dir = setup();
  try {
    const file = join(dir, "index", `${SESSION}.jsonl`);
    writeFileSync(file, line("a|1", "one", { ts: "2026-01-01T00:00:00Z", sessionName: "first name" }) + line("b|2", "two", { ts: "2026-01-02T00:00:00Z", sessionName: "second name" }));
    const tail = await lookup.readIndexTail(file, statSync(file).size);
    assert.deepEqual(tail, { ts: "2026-01-02T00:00:00Z", name: "second name" });
  } finally {
    teardown(dir);
  }
});

test("readIndexTail: a torn last line is skipped", async () => {
  const dir = setup();
  try {
    const file = join(dir, "index", `${SESSION}.jsonl`);
    writeFileSync(file, line("a|1", "one", { ts: "2026-01-01T00:00:00Z" }) + '{"toolCallId":"b|2","ts":"2026-01-0');
    const tail = await lookup.readIndexTail(file, statSync(file).size);
    assert.equal(tail?.ts, "2026-01-01T00:00:00Z");
  } finally {
    teardown(dir);
  }
});

test("readIndexTail: scans back for the name when later entries have none", async () => {
  const dir = setup();
  try {
    const file = join(dir, "index", `${SESSION}.jsonl`);
    writeFileSync(file, line("a|1", "one", { ts: "2026-01-01T00:00:00Z", sessionName: "kept" }) + line("b|2", "two", { ts: "2026-01-02T00:00:00Z" }));
    const tail = await lookup.readIndexTail(file, statSync(file).size);
    assert.deepEqual(tail, { ts: "2026-01-02T00:00:00Z", name: "kept" });
  } finally {
    teardown(dir);
  }
});

test("readIndexTail: a tail starting mid-line still reads the last entry", async () => {
  const dir = setup();
  try {
    const file = join(dir, "index", `${SESSION}.jsonl`);
    writeFileSync(file, line("a|1", "x".repeat(80 * 1024), { ts: "2026-01-01T00:00:00Z" }) + line("b|2", "two", { ts: "2026-01-02T00:00:00Z", sessionName: "big" }));
    const tail = await lookup.readIndexTail(file, statSync(file).size);
    assert.equal(tail?.ts, "2026-01-02T00:00:00Z");
    assert.equal(tail?.name, "big");
  } finally {
    teardown(dir);
  }
});
