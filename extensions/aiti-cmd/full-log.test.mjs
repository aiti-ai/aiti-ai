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

test("watcher: append frames carry absolute offsets and stop on end", async () => {
  const dir = setup();
  try {
    const tee = join(dir, "outputs", "tail.log");
    writeFileSync(tee, "head\n");
    const frames = [];
    const log = fullLog.createFullLog({ publish: (type, data) => frames.push({ type, data }) });
    log.ensureWatcher(ID, [tee], { [tee]: 5 });

    const waitAppend = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no append frame within 5s")), 5000);
      const check = setInterval(() => {
        if (frames.some((f) => f.data.evt === "append")) { clearTimeout(timer); clearInterval(check); resolve(); }
      }, 25);
    });
    writeFileSync(tee, "more\n", { flag: "a" });
    await waitAppend;
    const append = frames.find((f) => f.data.evt === "append");
    assert.equal(append.type, `cmd-fulllog-${ID}`);
    assert.equal(append.data.offset, 5);
    assert.equal(append.data.data, "more\n");

    log.stop(ID);
    assert.ok(frames.some((f) => f.data.evt === "end"));
    const before = frames.length;
    writeFileSync(tee, "after\n", { flag: "a" });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(frames.length, before);
  } finally {
    teardown(dir);
  }
});
