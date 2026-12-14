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

test("follow: no disk source reports why, and stopAll closes", async () => {
  const dir = setup();
  const id = "call_mem";
  const mgr = createFollowManager(() => {});
  try {
    const r = await mgr.start({ session: "s1", toolCallId: id });
    assert.equal(r.following, false);
    assert.equal(r.reason, "no-disk-log");
    mgr.stopAll();
  } finally {
    teardown(dir);
  }
});
