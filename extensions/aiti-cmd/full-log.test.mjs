/**
 * aiti-cmd · full-log data layer tests (source resolution, windowed read,
 * streaming download, tail watcher frames).
 *
 * Run: node --experimental-strip-types --test full-log.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const fullLog = await import("./full-log.ts");

const ID = "call_abc|fc_123";
const SESSION = "s-1";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "aiti-cmd-full-log-"));
  process.env.PI_CMD_LOG_DIR = dir;
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  mkdirSync(join(dir, "live"), { recursive: true });
  mkdirSync(join(dir, "index"), { recursive: true });
  mkdirSync(join(dir, "outputs"), { recursive: true });
  return dir;
}

function teardown(dir) {
  delete process.env.PI_CMD_LOG_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  rmSync(dir, { recursive: true, force: true });
}

test("resolve: live registry wins for a running command", async () => {
  const dir = setup();
  try {
    const tee = join(dir, "outputs", "live.log");
    writeFileSync(tee, "live output");
    writeFileSync(join(dir, "live", fullLog.liveFileName(ID)), JSON.stringify({ toolCallId: ID, command: "a | tail -1", wrapped: "a | tee x | tail -1", teePaths: [tee] }));
    const source = await fullLog.resolveSource({ id: ID, sessionId: SESSION, memoryText: "mem", running: true });
    assert.equal(source.kind, "live");
    assert.deepEqual(source.paths, [tee]);
    assert.equal(source.command, "a | tail -1");
  } finally {
    teardown(dir);
  }
});

test("resolve: index fallbacks (tee → saved → pi temp) then memory", async () => {
  const dir = setup();
  try {
    const saved = join(dir, "outputs", "saved.log");
    writeFileSync(saved, "saved");
    const line = JSON.stringify({ toolCallId: ID, command: "b", teeLogs: [{ path: join(dir, "outputs", "missing.log") }], savedOutput: saved });
    writeFileSync(join(dir, "index", `${SESSION}.jsonl`), line + "\n" + "{torn\n");
    let source = await fullLog.resolveSource({ id: ID, sessionId: SESSION, memoryText: "mem", running: false });
    assert.equal(source.kind, "index");
    assert.deepEqual(source.paths, [saved]);

    source = await fullLog.resolveSource({ id: "nope", sessionId: SESSION, memoryText: "mem", running: false });
    assert.equal(source.kind, "memory");
  } finally {
    teardown(dir);
  }
});

test("resolve: a lingering live file does not shadow a finished index entry", async () => {
  const dir = setup();
  try {
    const tee = join(dir, "outputs", "done.log");
    writeFileSync(tee, "done output");
    // live files are reclaimed only by the TTL cleanup, so a finished call still has one
    writeFileSync(join(dir, "live", fullLog.liveFileName(ID)), JSON.stringify({ toolCallId: ID, command: "c | tail -1", teePaths: [tee] }));
    writeFileSync(join(dir, "index", `${SESSION}.jsonl`), JSON.stringify({ toolCallId: ID, command: "c | tail -1", teeLogs: [{ path: tee }] }) + "\n");
    const source = await fullLog.resolveSource({ id: ID, sessionId: SESSION, memoryText: "", running: false });
    assert.equal(source.kind, "index");
  } finally {
    teardown(dir);
  }
});

test("resolve: index lookup falls back to other sessions (toolCallId is globally unique)", async () => {
  const dir = setup();
  try {
    const tee = join(dir, "outputs", "child.log");
    writeFileSync(tee, "child output");
    writeFileSync(
      join(dir, "index", "child-session.jsonl"),
      JSON.stringify({ toolCallId: ID, command: "x | tail -1", teeLogs: [{ path: tee }] }) + "\n",
    );
    const source = await fullLog.resolveSource({ id: ID, sessionId: "parent-session", memoryText: "mem", running: false });
    assert.equal(source.kind, "index");
    assert.deepEqual(source.paths, [tee]);
  } finally {
    teardown(dir);
  }
});

test("findToolCallIdsByCommand: most recently written transcript first, newest call first within", async () => {
  const dir = setup();
  try {
    const CMD = "make | tail -3";
    const entry = (id, command) => JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } });
    const sessions = join(dir, "agent", "sessions", "--proj--");
    mkdirSync(sessions, { recursive: true });
    const sessionFile = join(sessions, `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`);
    writeFileSync(sessionFile, [entry("a|1", CMD), entry("b|2", "other"), entry("c|3", CMD)].join("\n") + "\n");
    assert.deepEqual(await fullLog.findToolCallIdsByCommand(SESSION, CMD), ["c|3", "a|1"]);

    const artifacts = join(sessions, "subagent-artifacts");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, "run1_worker_meta.json"), JSON.stringify({ parentSessionId: SESSION }));
    const transcript = join(artifacts, "run1_worker_transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({ recordType: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "d|4", name: "bash", arguments: { command: CMD } }] } }) + "\n");
    // pin mtimes: the ordering is by file mtime, not by readdir order
    utimesSync(sessionFile, new Date(1000), new Date(1000));
    utimesSync(transcript, new Date(2000), new Date(2000));
    assert.deepEqual(await fullLog.findToolCallIdsByCommand(SESSION, CMD), ["d|4", "c|3", "a|1"]);
  } finally {
    teardown(dir);
  }
});

test("resolve: command text recovers a drifted toolCall id", async () => {
  const dir = setup();
  try {
    const tee = join(dir, "outputs", "drift.log");
    writeFileSync(tee, "drifted output");
    writeFileSync(join(dir, "index", "child.jsonl"), JSON.stringify({ toolCallId: "real|id", command: "x | tail -1", teeLogs: [{ path: tee }] }) + "\n");
    const sessions = join(dir, "agent", "sessions", "--proj--");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`), JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "real|id", name: "bash", arguments: { command: "x | tail -1" } }] } }) + "\n");
    const source = await fullLog.resolveSource({ id: "drifted|id", sessionId: SESSION, memoryText: "", running: false, command: "x | tail -1" });
    assert.equal(source.kind, "index");
    assert.deepEqual(source.paths, [tee]);
  } finally {
    teardown(dir);
  }
});

test("findToolCallIdsByCommand: long commands match on the shared prefix", async () => {
  const dir = setup();
  try {
    const long = "printf '%s' " + "x".repeat(600) + " | tail -1";
    const sessions = join(dir, "agent", "sessions", "--proj--");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`), JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: ID, name: "bash", arguments: { command: long } }] } }) + "\n");
    const ids = await fullLog.findToolCallIdsByCommand(SESSION, long.slice(0, fullLog.CMD_MATCH_CHARS));
    assert.deepEqual(ids, [ID]);
  } finally {
    teardown(dir);
  }
});

test("readWindow: offsets across multiple files and memory fallback", async () => {
  const dir = setup();
  try {
    const a = join(dir, "outputs", "a.log");
    const b = join(dir, "outputs", "b.log");
    writeFileSync(a, "0123456789");
    writeFileSync(b, "abcdefghij");
    const source = { kind: "index", paths: [a, b] };
    const ref = { id: ID, sessionId: SESSION, memoryText: "", running: false };

    const first = await fullLog.readWindow(source, ref, 0, 4);
    assert.equal(first.content, "0123");
    assert.equal(first.total, 20);
    assert.equal(first.nextOffset, 4);

    const middle = await fullLog.readWindow(source, ref, 8, 5);
    assert.equal(middle.content, "89abc");
    assert.equal(middle.nextOffset, 13);

    const mem = await fullLog.readWindow({ kind: "memory", paths: [] }, { ...ref, memoryText: "hello world" }, 2, 5);
    assert.equal(mem.content, "llo w");
    assert.equal(mem.total, 11);
  } finally {
    teardown(dir);
  }
});

test("fullLogStream: concatenates files lazily", async () => {
  const dir = setup();
  try {
    const a = join(dir, "outputs", "a.log");
    const b = join(dir, "outputs", "b.log");
    writeFileSync(a, "part1-");
    writeFileSync(b, "part2");
    const chunks = [];
    for await (const chunk of fullLog.fullLogStream([a, b])) chunks.push(Buffer.from(chunk));
    assert.equal(Buffer.concat(chunks).toString(), "part1-part2");
  } finally {
    teardown(dir);
  }
});

test("readIncrement: new bytes only, offsets advance, rotation restarts", async () => {
  const dir = setup();
  try {
    const tee = join(dir, "outputs", "grow.log");
    writeFileSync(tee, "0123456789");
    const offsets = new Map();

    // no known offset: starts at the current size, never replays history
    let frames = await fullLog.readIncrement([tee], offsets);
    assert.equal(frames.length, 0);
    assert.equal(offsets.get(tee), 10);

    writeFileSync(tee, "abc", { flag: "a" });
    frames = await fullLog.readIncrement([tee], offsets);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].offset, 10);
    assert.equal(frames[0].data, "abc");
    assert.equal(offsets.get(tee), 13);

    // rotation (file shrank): restart from 0
    writeFileSync(tee, "new");
    frames = await fullLog.readIncrement([tee], offsets);
    assert.equal(frames[0].offset, 0);
    assert.equal(frames[0].data, "new");
  } finally {
    teardown(dir);
  }
});

test("resolve: a running command's own redirect files are readable live", async () => {
  const dir = setup();
  try {
    const tee = join(dir, "outputs", "live-tee.log");
    const redirected = join(dir, "build.log");
    writeFileSync(tee, "piped");
    writeFileSync(redirected, "build output so far\n");
    writeFileSync(join(dir, "live", fullLog.liveFileName(ID)), JSON.stringify({ toolCallId: ID, command: "make > build.log 2>&1", teePaths: [tee], redirectPaths: [redirected, join(dir, "missing.log")] }));
    const source = await fullLog.resolveSource({ id: ID, sessionId: SESSION, memoryText: "", running: true });
    assert.equal(source.kind, "live");
    assert.deepEqual(source.paths, [tee, redirected]);
  } finally {
    teardown(dir);
  }
});

test("resolve: persisted redirect logs join the index source", async () => {
  const dir = setup();
  try {
    const redirect = join(dir, "outputs", "redirect-1.log");
    writeFileSync(redirect, "redirected\n");
    writeFileSync(join(dir, "index", `${SESSION}.jsonl`), JSON.stringify({ toolCallId: ID, command: "make > build.log", redirectLogs: [{ path: redirect, bytes: 11, source: "/tmp/build.log" }] }) + "\n");
    const source = await fullLog.resolveSource({ id: ID, sessionId: SESSION, memoryText: "", running: false });
    assert.equal(source.kind, "index");
    assert.deepEqual(source.paths, [redirect]);
    const win = await fullLog.readWindow(source, { id: ID, sessionId: SESSION, memoryText: "", running: false }, 0, 1024);
    assert.equal(win.content, "redirected\n");
  } finally {
    teardown(dir);
  }
});
