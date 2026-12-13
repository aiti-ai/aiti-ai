/**
 * aiti-cmd · full-log data layer tests (source resolution, windowed read,
 * streaming download, tail watcher frames).
 *
 * Run: node --experimental-strip-types --test full-log.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const fullLog = await import("./full-log.ts");

const ID = "call_abc|fc_123";
const SESSION = "s-1";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "aiti-cmd-full-log-"));
  process.env.PI_CMD_LOG_DIR = dir;
  mkdirSync(join(dir, "live"), { recursive: true });
  mkdirSync(join(dir, "index"), { recursive: true });
  mkdirSync(join(dir, "outputs"), { recursive: true });
  return dir;
}

function teardown(dir) {
  delete process.env.PI_CMD_LOG_DIR;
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
