/**
 * scene-watch.test — fs.watch registry: debounce merge, hash dedup, refcounting,
 * unwatch, half-written retry, filename filter, watcher error cleanup.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SceneWatchRegistry, SCENE_TOPIC } from "../server/scene-watch.ts";

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "video-studio-watch-"));
  writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "demo", steps: [] }, null, 2), "utf8");
  return dir;
}

async function waitFor(cond, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

function makeRegistry(frames, opts = {}) {
  return new SceneWatchRegistry({
    publish: (topic, frame) => frames.push({ topic, frame }),
    debounceMs: 30,
    retryMs: 60,
    ...opts,
  });
}

test("watch publishes one frame per change with content hash", async () => {
  const dir = sandbox();
  const frames = [];
  const reg = makeRegistry(frames);
  try {
    const r = reg.watch("p1", dir);
    assert.equal(r.ok, true);
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "demo2", steps: [] }, null, 2), "utf8");
    assert.ok(await waitFor(() => frames.length === 1), `expected 1 frame, got ${frames.length}`);
    assert.equal(frames[0].topic, SCENE_TOPIC);
    assert.equal(frames[0].frame.kind, "scene");
    assert.equal(frames[0].frame.projectId, "p1");
    assert.ok(frames[0].frame.hash, "frame carries a content hash");
    assert.equal(frames[0].frame.hash.length, 16);
    reg.shutdownAll();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("hash dedup: rewriting identical content does not publish again", async () => {
  const dir = sandbox();
  const frames = [];
  const reg = makeRegistry(frames);
  try {
    reg.watch("p1", dir);
    const content = JSON.stringify({ name: "same", steps: [] }, null, 2);
    writeFileSync(join(dir, "scene.json"), content, "utf8");
    assert.ok(await waitFor(() => frames.length === 1));
    // rewrite byte-identical content (a second writer, same result)
    writeFileSync(join(dir, "scene.json"), content, "utf8");
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(frames.length, 1, "identical content must be deduped");
    // different content publishes again
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "other", steps: [] }, null, 2), "utf8");
    assert.ok(await waitFor(() => frames.length === 2));
    reg.shutdownAll();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("in-process writes are NOT filtered: same-hash path only, not writer-based", async () => {
  // documents the dedup semantics: any real content change publishes, whoever wrote it
  const dir = sandbox();
  const frames = [];
  const reg = makeRegistry(frames);
  try {
    reg.watch("p1", dir);
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "v1", steps: [] }, null, 2), "utf8");
    assert.ok(await waitFor(() => frames.length === 1));
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "v2", steps: [] }, null, 2), "utf8");
    assert.ok(await waitFor(() => frames.length === 2));
    reg.shutdownAll();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reference counting: frames fan out per project key, last unwatch closes", async () => {
  const dir = sandbox();
  const frames = [];
  const reg = makeRegistry(frames);
  try {
    reg.watch("pA", dir);
    reg.watch("pB", dir);
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "x", steps: [] }, null, 2), "utf8");
    assert.ok(await waitFor(() => frames.length === 2));
    assert.deepEqual(frames.map((f) => f.frame.projectId).sort(), ["pA", "pB"]);
    reg.unwatch("pA", dir);
    frames.length = 0;
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "y", steps: [] }, null, 2), "utf8");
    assert.ok(await waitFor(() => frames.length === 1));
    assert.equal(frames[0].frame.projectId, "pB");
    reg.unwatch("pB", dir);
    frames.length = 0;
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "z", steps: [] }, null, 2), "utf8");
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(frames.length, 0, "no refs → no frames");
    assert.equal(reg.activeDirs(), 0);
  } finally { reg.shutdownAll(); rmSync(dir, { recursive: true, force: true }); }
});

test("non-scene.json writes do not trigger frames", async () => {
  const dir = sandbox();
  const frames = [];
  const reg = makeRegistry(frames);
  try {
    reg.watch("p1", dir);
    writeFileSync(join(dir, "notes.txt"), "unrelated", "utf8");
    writeFileSync(join(dir, "other.json"), "{}", "utf8");
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(frames.length, 0);
    reg.shutdownAll();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unparseable (half-written) content is not published; completes after the file is whole", async () => {
  const dir = sandbox();
  const frames = [];
  const reg = makeRegistry(frames);
  try {
    reg.watch("p1", dir);
    // simulate a torn write: valid JSON prefix, no closing brace
    writeFileSync(join(dir, "scene.json"), '{ "name": "torn", "steps": [', "utf8");
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(frames.length, 0, "torn write must not publish");
    // writer finishes → frame with the full content
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "torn", steps: [] }, null, 2), "utf8");
    assert.ok(await waitFor(() => frames.length === 1));
    reg.shutdownAll();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("watcher error with dir intact re-establishes and keeps publishing", async () => {
  const dir = sandbox();
  const frames = [];
  const reg = makeRegistry(frames);
  try {
    reg.watch("p1", dir);
    const entry = [...reg.entries.values()][0];
    // simulate the Windows ReadDirectoryChangesW buffer-overflow error (EPERM):
    // the dir is fine, the watcher died — must re-establish once and keep working
    entry.watcher.emit("error", new Error("simulated overflow"));
    assert.equal(reg.activeDirs(), 0, "dead watcher dropped synchronously");
    await new Promise((r) => setTimeout(r, 200)); // > retryMs (60)
    assert.equal(reg.activeDirs(), 1, "re-established after one retry");
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ name: "after-error", steps: [] }, null, 2), "utf8");
    assert.ok(await waitFor(() => frames.length >= 1), "publishing works after re-establish");
    assert.ok(!frames.some((f) => f.frame.error), "no error frame when the dir survives");
    reg.shutdownAll();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("watcher error with dir gone notifies subscribers via error frames", async () => {
  const dir = sandbox();
  const frames = [];
  const reg = makeRegistry(frames);
  try {
    reg.watch("p1", dir);
    const entry = [...reg.entries.values()][0];
    rmSync(dir, { recursive: true, force: true });
    entry.watcher.emit("error", new Error("simulated"));
    const notified = await waitFor(() => frames.some((f) => f.frame.error === "watch lost (dir gone)"));
    assert.ok(notified, "error frame published when the dir is gone");
    assert.equal(reg.activeDirs(), 0, "no zombie entry");
  } finally { reg.shutdownAll(); try { rmSync(dir, { recursive: true, force: true }); } catch {} }
});

test("watch() reports failure for a missing dir instead of throwing", () => {
  const frames = [];
  const reg = makeRegistry(frames);
  const missing = join(tmpdir(), `video-studio-watch-missing-${Date.now()}`);
  const r = reg.watch("p1", missing);
  // either ok (inotify attaches lazily and errors later) or explicit ok:false — never a throw
  assert.equal(typeof r.ok, "boolean");
  reg.shutdownAll();
});
