/**
 * aiti-cmd-log · follow manager: watch the on-disk sources of one command and
 * publish increment frames on cmd-<id>.
 *
 * Run: node --experimental-strip-types --test follow.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { createFollowManager } = await import("./follow.ts");

const hash = (id) => createHash("sha1").update(id).digest("hex").slice(0, 16);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cmd-log-follow-"));
  process.env.PI_CMD_LOG_DIR = dir;
  mkdirSync(join(dir, "index"), { recursive: true });
  mkdirSync(join(dir, "live"), { recursive: true });
  mkdirSync(join(dir, "outputs"), { recursive: true });
  return dir;
}

function teardown(dir) {
  delete process.env.PI_CMD_LOG_DIR;
  rmSync(dir, { recursive: true, force: true });
}

async function waitFor(fn, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

test("follow: live tee growth publishes delta frames; the index line ends it", async () => {
  const dir = setup();
  const id = "call_f|fc_x";
  const tee = join(dir, "outputs", "t.log");
  writeFileSync(tee, "start\n");
  writeFileSync(join(dir, "live", `${hash(id)}.json`), JSON.stringify({ toolCallId: id, teePaths: [tee], redirectPaths: [] }));
  const frames = [];
  const mgr = createFollowManager((topic, data) => frames.push({ topic, ...data }));
  try {
    const r = await mgr.start({ session: "s1", toolCallId: id });
    assert.equal(r.following, true);
    appendFileSync(tee, "more\n");
    const got = await waitFor(() => frames.find((f) => f.evt === "fulllog" && String(f.data).includes("more")));
    assert.ok(got, "delta frame arrives");
    assert.equal(got.path, tee);
    assert.equal(got.offset, 6); // bytes already shown are not resent
    assert.equal(got.data, "more\n");
    assert.equal(got.topic, `cmd-${id}`);
    // The index line marks the end: the next event publishes the end frame.
    writeFileSync(join(dir, "index", "s1.jsonl"), `${JSON.stringify({ toolCallId: id, teeLogs: [{ path: tee, bytes: 11 }] })}\n`);
    appendFileSync(tee, "tail\n");
    assert.ok(await waitFor(() => frames.find((f) => f.evt === "fulllog-end")), "end frame arrives");
  } finally {
    mgr.stopAll();
    teardown(dir);
  }
});

test("follow: a redirect file created after the start is picked up from byte 0", async () => {
  const dir = setup();
  const id = "call_r";
  const target = join(dir, "outputs", "later.log");
  writeFileSync(join(dir, "live", `${hash(id)}.json`), JSON.stringify({ toolCallId: id, teePaths: [], redirectPaths: [target] }));
  const frames = [];
  const mgr = createFollowManager((topic, data) => frames.push({ topic, ...data }));
  try {
    const r = await mgr.start({ session: "s1", toolCallId: id });
    assert.equal(r.following, true);
    writeFileSync(target, "hello redirect\n");
    const got = await waitFor(() => frames.find((f) => f.evt === "fulllog" && f.path === target));
    assert.ok(got, "frame for the new file");
    assert.equal(got.offset, 0);
    assert.equal(got.data, "hello redirect\n");
  } finally {
    mgr.stopAll();
    teardown(dir);
  }
});

test("follow: a finished command is not followed (archive view has it)", async () => {
  const dir = setup();
  const id = "call_done";
  writeFileSync(join(dir, "index", "s1.jsonl"), `${JSON.stringify({ toolCallId: id, teeLogs: [] })}\n`);
  const frames = [];
  const mgr = createFollowManager((topic, data) => frames.push({ topic, ...data }));
  try {
    const r = await mgr.start({ session: "s1", toolCallId: id });
    assert.equal(r.following, false);
    assert.equal(r.finished, true);
    assert.equal(frames.length, 0);
  } finally {
    mgr.stopAll();
    teardown(dir);
  }
});

test("follow: no disk source still watches the index for the end, and stopAll closes", async () => {
  const dir = setup();
  const id = "call_mem";
  const frames = [];
  const mgr = createFollowManager((topic, data) => frames.push({ topic, ...data }));
  try {
    const r = await mgr.start({ session: "s1", toolCallId: id });
    // No file to stream, but the end is still worth learning: the index line
    // written at command end publishes fulllog-end for the windows.
    assert.equal(r.following, true);
    writeFileSync(join(dir, "index", "s1.jsonl"), `${JSON.stringify({ toolCallId: id, teeLogs: [] })}\n`);
    assert.ok(await waitFor(() => frames.find((f) => f.evt === "fulllog-end")), "end frame arrives");
    mgr.stopAll();
  } finally {
    teardown(dir);
  }
});

test("follow: a UTF-8 character split by the 64 KiB chunk edge is read whole", async () => {
  const dir = setup();
  const id = "call_utf8";
  const tee = join(dir, "outputs", "big.log");
  writeFileSync(tee, "head\n");
  writeFileSync(join(dir, "live", `${hash(id)}.json`), JSON.stringify({ toolCallId: id, teePaths: [tee], redirectPaths: [] }));
  const frames = [];
  const mgr = createFollowManager((topic, data) => frames.push({ topic, ...data }));
  try {
    assert.equal((await mgr.start({ session: "s1", toolCallId: id })).following, true);
    // 65535 ASCII bytes then a 3-byte CJK char: the 64 KiB chunk edge lands inside it.
    const payload = "a".repeat(65535) + "中" + "b".repeat(2000);
    appendFileSync(tee, payload);
    const want = Buffer.byteLength(payload);
    const done = await waitFor(() => {
      const got = frames.filter((f) => f.evt === "fulllog").reduce((n, f) => n + (f.bytes ?? 0), 0);
      return got >= want ? frames.filter((f) => f.evt === "fulllog") : null;
    }, 8000);
    assert.ok(done, "all payload frames arrive");
    const data = done.map((f) => f.data).join("");
    assert.equal(data, payload);
    assert.ok(!data.includes("\uFFFD"), "no replacement char");
    let pos = 5; // the file had 5 bytes before the follow started
    for (const f of done) {
      assert.equal(f.offset, pos, "frames are contiguous");
      pos += f.bytes;
    }
    assert.equal(pos, 5 + want);
  } finally {
    mgr.stopAll();
    teardown(dir);
  }
});

test("follow: unfollow (last subscriber) stops the frames", async () => {
  const dir = setup();
  const id = "call_unsub";
  const tee = join(dir, "outputs", "u.log");
  writeFileSync(tee, "x\n");
  writeFileSync(join(dir, "live", `${hash(id)}.json`), JSON.stringify({ toolCallId: id, teePaths: [tee] }));
  const frames = [];
  const mgr = createFollowManager((topic, data) => frames.push({ topic, ...data }));
  try {
    await mgr.start({ session: "s1", toolCallId: id });
    await mgr.start({ session: "s1", toolCallId: id }); // second window: refcounted
    mgr.stop(id);
    appendFileSync(tee, "still followed\n");
    assert.ok(await waitFor(() => frames.find((f) => String(f.data).includes("still followed"))), "one subscriber left keeps it");
    mgr.stop(id);
    const count = frames.length;
    appendFileSync(tee, "after stop\n");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(frames.length, count, "no frames after the last unfollow");
  } finally {
    mgr.stopAll();
    teardown(dir);
  }
});
