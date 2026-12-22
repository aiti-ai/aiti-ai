/**
 * remote-queue shared-layer tests (docs/aiti-remote-queue-and-sidecar-plan.md §2).
 * Mirror maintenance / list / clear returning pre-clear text / the clear+re-inject strategy of
 * move·remove·requeue·convert / human-readable out-of-range errors.
 *
 * Run: node --test pi-web-ext/_shared/pi-fork-rpc/remote-queue.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const modPath = new URL("./remote-queue.ts", import.meta.url).pathname;
const { createRemotePiQueueSupport } = await import(modPath);

/** Rig: programmable clearRemote returns + reinjection call recording. */
function rig() {
  const clears = [];
  const reinjections = [];
  let onReinject = null;
  const support = createRemotePiQueueSupport({
    clearRemote: async () => {
      clears.push(1);
      // Semantics: clear returns the "pre-clear" content — simulating it with the current
      // re-injection target queue is unrealistic, so the test only asserts call counts; the text
      // return value is customized per case (see the clearRemoteResult override).
      return rigClearResult;
    },
    reinject: async (text, kind, images) => {
      reinjections.push({ text, kind, ...(images ? { images } : {}) });
      onReinject?.();
    },
  });
  let rigClearResult = { steering: [], followUp: [] };
  return {
    support,
    reinjections,
    clearCount: () => clears.length,
    setClearResult: (r) => { rigClearResult = r; },
    /** Simulate the child's own queue_update answers to the re-inject frames. */
    setOnReinject: (fn) => { onReinject = fn; },
    feed(steering, followUp) { support.observeFrame({ type: "queue_update", steering, followUp }); },
  };
}

test("mirror: observeFrame only accepts queue_update, snapshot returns a copy", () => {
  const t = rig();
  t.feed(["s1"], ["f1", "f2"]);
  assert.deepEqual(t.support.snapshot(), { steering: ["s1"], followUp: ["f1", "f2"] });
  t.support.observeFrame({ type: "message_update" });
  t.support.observeFrame({ type: "queue_update" });
  assert.deepEqual(t.support.snapshot(), { steering: [], followUp: [] }, "missing arrays normalize to empty");
  const snap = t.support.snapshot();
  snap.followUp.push("mutated");
  assert.deepEqual(t.support.snapshot().followUp, [], "the snapshot must be a copy");
});

test("clear: remote-authoritative wipe + returns pre-clear text + mirror reset", async () => {
  const t = rig();
  t.feed([], ["a", "b"]);
  t.setClearResult({ steering: [], followUp: ["a", "b"] });
  const r = await t.support.queueManage({ action: "clear" });
  assert.equal(t.clearCount(), 1);
  assert.deepEqual(r.followUp, ["a", "b"], "clear returns the pre-clear text (recallAll contract)");
  assert.deepEqual(t.support.snapshot().followUp, []);
  assert.deepEqual(t.reinjections, [], "clear does not re-inject");
});

test("move: mirror computes the new order -> clear + full re-inject in that order", async () => {
  const t = rig();
  t.feed([], ["a", "b", "c"]);
  const r = await t.support.queueManage({ action: "move", from: 0, to: 2 });
  assert.equal(t.clearCount(), 1);
  assert.deepEqual(r.followUp, ["b", "c", "a"]);
  assert.deepEqual(t.reinjections, [
    { text: "b", kind: "followUp" }, { text: "c", kind: "followUp" }, { text: "a", kind: "followUp" },
  ]);
});

test("remove/recall: returns the recalled entry; requeue inserts; convert moves across groups", async () => {
  const t = rig();
  t.feed(["s0"], ["a"]);
  const rm = await t.support.queueManage({ action: "remove", index: 0 });
  assert.equal(rm.removed.text, "a");
  assert.deepEqual(rm.entry.text, "a");

  const rq = await t.support.queueManage({ action: "requeue", index: 0, text: "back" });
  assert.deepEqual(rq.followUp, ["back"]);
  assert.deepEqual(t.reinjections.at(-1), { text: "back", kind: "followUp" });
  assert.deepEqual(t.reinjections.at(-2), { text: "s0", kind: "steer" }, "the steer group must be re-injected too");

  // requeue with attachments: the edited entry re-injects with its images (requeue_at parity).
  const rqImg = await t.support.queueManage({
    action: "requeue", kind: "followUp", index: 0, text: "with pic",
    images: [{ type: "image", data: "Zm9v", mimeType: "image/png" }],
  });
  assert.deepEqual(t.reinjections.at(-2), {
    text: "with pic", kind: "followUp",
    images: [{ type: "image", data: "Zm9v", mimeType: "image/png" }],
  }, "requeue must forward the entry's images to the re-inject");
  assert.deepEqual(rqImg.followUp, ["with pic", "back"], "index 0 inserts ahead of the existing entry");

  t.feed(["s1"], []);
  const cv = await t.support.queueManage({ action: "convert", kind: "steer", targetKind: "followUp", index: 0 });
  assert.equal(cv.entry.text, "s1");
  assert.deepEqual(cv.followUp, ["s1"]);
  assert.deepEqual(t.reinjections.at(-1), { text: "s1", kind: "followUp" });

  const rc = await t.support.queueManage({ action: "recall", kind: "followUp", index: 0 });
  assert.equal(rc.entry.text, "s1");
});

test("out of range / unknown action / convert same group -> human-readable errors", async () => {
  const t = rig();
  t.feed([], ["a"]);
  await assert.rejects(() => t.support.queueManage({ action: "remove", index: 5 }), /out of range/);
  await assert.rejects(() => t.support.queueManage({ action: "requeue", index: 0, text: " " }), /non-empty/);
  await assert.rejects(() => t.support.queueManage({ action: "convert", kind: "steer", targetKind: "steer", index: 0 }), /targetKind/);
  await assert.rejects(() => t.support.queueManage({ action: "nope" }), /unknown action/);
});

test("concurrent enqueue: entries enqueued after the snapshot and wiped by the clear are re-injected (steer-send racing remove loses no message)", async () => {
  const t = rig();
  t.feed([], ["f1"]);
  // The panel's steer-send: the steer prompt lands first, then the follow-up
  // remove clears. clearRemote reports what it really removed: f1 plus S, which
  // landed after the plan's base and is therefore absent from that base.
  t.setClearResult({ steering: ["S-late"], followUp: ["f1"] });
  const r = await t.support.queueManage({ action: "remove", kind: "followUp", index: 0 });
  assert.deepEqual(t.reinjections, [{ text: "S-late", kind: "steer" }], "a steer enqueued after the snapshot must be re-injected");
  assert.deepEqual(r.steering, ["S-late"], "the returned view includes the re-injected entry");
  assert.deepEqual(r.entry, { text: "f1" }, "the removed entry is still the targeted one");
});

test("mutation serialization: two mutations do not interleave clear/re-inject (the second starts from the mirror after the first)", async () => {
  const events = [];
  let clears = 0;
  const support = createRemotePiQueueSupport({
    clearRemote: async () => {
      clears += 1;
      events.push(`clear${clears}`);
      return { steering: [], followUp: [] };
    },
    reinject: async (text) => { events.push(`re:${text}`); },
  });
  support.observeFrame({ type: "queue_update", steering: [], followUp: ["a", "b"] });
  const first = support.queueManage({ action: "move", kind: "followUp", from: 0, to: 1 });
  const second = support.queueManage({ action: "remove", kind: "followUp", index: 0 });
  await Promise.all([first, second]);
  assert.deepEqual(events, ["clear1", "re:b", "re:a", "clear2", "re:a"]);
  assert.equal((await second).entry.text, "b", "the second mutation sees the reordered mirror (serialized), not the old snapshot");
});

test("entries enqueued mid-re-inject: child frames are authoritative; the mirror and return are not clobbered by the plan", async () => {
  let childFollow = [];
  let support;
  support = createRemotePiQueueSupport({
    clearRemote: async () => {
      const before = [...childFollow];
      childFollow = [];
      support.observeFrame({ type: "queue_update", steering: [], followUp: [...childFollow] });
      return { steering: [], followUp: before };
    },
    reinject: async (text) => {
      childFollow.push(text);
      // A new message lands mid-loop (the real child's next frame carries it)
      if (text === "a") childFollow.push("late");
      support.observeFrame({ type: "queue_update", steering: [], followUp: [...childFollow] });
    },
  });
  support.observeFrame({ type: "queue_update", steering: [], followUp: ["a", "b"] });
  const r = await support.queueManage({ action: "remove", kind: "followUp", index: 1 });
  assert.deepEqual(r.followUp, ["a", "late"], "the late entry present in frames must not be clobbered by the plan");
  assert.deepEqual(support.snapshot().followUp, ["a", "late"]);
});

// ── hydrate (empty mirror after a reattach must recover the child queue) ─────
// Scenario: after a pi-web restart / wrapper recovery the new handle starts with an
// empty mirror; the wrapper journal is a 4 MB ring, so a long session's last
// queue_update is gone and the panel stays empty until the user queues a new message.

test("hydrate: with no frames observed, clear+re-inject pulls back the child queue (mirror backfilled)", async () => {
  const t = rig();
  assert.equal(t.support.needsHydrate(), true, "never synced -> hydrate is needed");
  t.setClearResult({ steering: ["s1"], followUp: ["f1", "f2"] });
  await t.support.hydrate();
  assert.equal(t.clearCount(), 1, "a single clear");
  assert.deepEqual(t.reinjections, [
    { text: "s1", kind: "steer" },
    { text: "f1", kind: "followUp" },
    { text: "f2", kind: "followUp" },
  ], "order and kind preserved");
  assert.deepEqual(t.support.snapshot(), { steering: ["s1"], followUp: ["f1", "f2"] }, "no frames from the backend -> cleared snapshot fills the mirror");
  assert.equal(t.support.needsHydrate(), false, "no repeat after hydrate");
  await t.support.hydrate();
  assert.equal(t.clearCount(), 1, "already hydrated -> no-op");
});

test("hydrate: mirror already synced by frames -> no-op (does not disturb the child queue)", async () => {
  const t = rig();
  t.feed([], ["keep-me"]);
  assert.equal(t.support.needsHydrate(), false);
  await t.support.hydrate();
  assert.equal(t.clearCount(), 0, "never clear when already synced");
  assert.deepEqual(t.support.snapshot(), { steering: [], followUp: ["keep-me"] });
});

test("hydrate: empty child queue -> no re-inject, mirror stays empty", async () => {
  const t = rig();
  t.setClearResult({ steering: [], followUp: [] });
  await t.support.hydrate();
  assert.equal(t.clearCount(), 1);
  assert.deepEqual(t.reinjections, []);
  assert.deepEqual(t.support.snapshot(), { steering: [], followUp: [] });
  assert.equal(t.support.needsHydrate(), false);
});

test("hydrate: a frame arrived before the queued clear runs -> skip (frames authoritative)", async () => {
  const t = rig();
  // Queue a mutation first, then feed a frame (a late journal replay) before it runs.
  const first = t.support.queueManage({ action: "clear" });
  const second = t.support.hydrate();
  t.feed([], ["replayed"]);
  await Promise.all([first, second]);
  assert.equal(t.clearCount(), 1, "only the explicit clear runs; hydrate skips after seeing the frame");
  assert.deepEqual(t.reinjections, [], "hydrate does not re-inject (the frame synced it)");
});

test("hydrate: seeded attachments survive the clear+re-inject round-trip", async () => {
  // After a pi-web restart the child still holds the queue, but clear_queue reports text
  // only. The handle seeds the mirror from the host's durable queue sidecar first, so a
  // reattach must not turn the queued images into text-only copies.
  const t = rig();
  const IMG = { data: "AAAA", mimeType: "image/png" };
  t.support.seedMirror([{ kind: "followUp", text: "pic", images: [IMG] }]);
  t.setClearResult({ steering: [], followUp: ["pic"] });
  await t.support.hydrate();
  assert.deepEqual(t.reinjections, [
    { text: "pic", kind: "followUp", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] },
  ], "the cleared entry is re-injected WITH its image");
  const row = t.support.exportEntries().live.find((e) => e.text === "pic");
  assert.deepEqual(row?.images?.[0]?.data, "AAAA", "the mirror keeps the payload for the queue-row viewer");
});

test("hydrate: every cleared entry is re-injected, seeded or not", async () => {
  const t = rig();
  t.support.seedMirror([{ kind: "steer", text: "s1", images: [{ data: "AAAA", mimeType: "image/png" }] }]);
  t.setClearResult({ steering: ["s1"], followUp: ["unknown"] });
  await t.support.hydrate();
  assert.deepEqual(t.reinjections.map((r) => r.text), ["s1", "unknown"], "nothing the clear wiped is dropped");
  assert.deepEqual(t.reinjections[0].images, [{ type: "image", data: "AAAA", mimeType: "image/png" }]);
  assert.equal(t.reinjections[1].images, undefined, "an entry the seed does not know degrades to text-only");
});

test("hydrate: frames during the round-trip keep the seeded images on their rows", async () => {
  const t = rig();
  t.support.seedMirror([{ kind: "followUp", text: "pic", images: [{ data: "AAAA", mimeType: "image/png" }] }]);
  t.setClearResult({ steering: [], followUp: ["pic"] });
  // The frame after the clear wipes the seeded row, the re-inject frame rebuilds it without payloads.
  t.setOnReinject(() => { t.feed([], []); t.feed([], ["pic"]); });
  await t.support.hydrate();
  const row = t.support.exportEntries().live.find((e) => e.text === "pic");
  assert.deepEqual(row?.images?.[0]?.data, "AAAA", "the frame-built row gets its payload merged back");
});

test("hydrate: an image-only queued message keeps its payload", async () => {
  // clear_queue reports it as "" (contentText of an image-only message), so the seed's
  // empty-text entry is the only place the image lives.
  const t = rig();
  t.support.seedMirror([{ kind: "followUp", text: "", images: [{ data: "AAAA", mimeType: "image/png" }] }]);
  t.setClearResult({ steering: [], followUp: [""] });
  await t.support.hydrate();
  assert.deepEqual(t.reinjections, [
    { text: "", kind: "followUp", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] },
  ], "the payload goes back with the empty text");
});

test("hydrate: an empty cleared entry without payloads is not re-injected", async () => {
  const t = rig();
  t.setClearResult({ steering: [], followUp: [""] });
  await t.support.hydrate();
  assert.deepEqual(t.reinjections, [], "nothing to restore");
});

test("hydrate: a failed re-inject leaves the mirror truthful", async () => {
  const t = rig();
  const IMG = { data: "AAAA", mimeType: "image/png" };
  t.support.seedMirror([
    { kind: "followUp", text: "a", images: [IMG] },
    { kind: "followUp", text: "b", images: [IMG] },
  ]);
  t.setClearResult({ steering: [], followUp: ["a", "b"] });
  let calls = 0;
  t.setOnReinject(() => { calls += 1; if (calls === 2) throw new Error("backend gone"); });
  await assert.rejects(() => t.support.hydrate(), /backend gone/);
  assert.deepEqual(t.support.snapshot().followUp, ["a"], "only what actually went back is mirrored");
  assert.equal(t.support.needsHydrate(), true, "a retry can still reconcile");
});

test("stale hints from a re-inject do not steal the next enqueue's images", async () => {
  // A mutation re-injects entries the mirror already knows, so their hints can never be
  // consumed by text match. Blind FIFO then handed one of those stale hints to the NEXT
  // real enqueue — the row showed up without its attachment.
  const t = rig();
  const IMG = { data: "AAAA", mimeType: "image/png" };
  t.feed([], ["old"]);
  t.support.hintImages("followUp", undefined, "old"); // re-inject hint (never consumable)
  t.setClearResult({ steering: [], followUp: ["old"] });
  await t.support.queueManage({ action: "move", kind: "followUp", from: 0, to: 0 });

  t.support.hintImages("followUp", [IMG], "with-pic");
  t.feed([], ["old", "with-pic"]);
  const pic = t.support.exportEntries().live.find((e) => e.text === "with-pic");
  assert.deepEqual(pic?.images?.[0]?.data, "AAAA", "the new entry keeps its own image");
});

test("clear returns the cleared entries' attachments for the recall-all restore", async () => {
  const t = rig();
  const IMG = { data: "AAAA", mimeType: "image/png" };
  t.support.hintImages("followUp", [IMG], "pic");
  t.feed([], ["pic"]);
  t.setClearResult({ steering: [], followUp: ["pic"] });
  const r = await t.support.queueManage({ action: "clear" });
  assert.deepEqual(r.followUp, ["pic"]);
  assert.deepEqual(r.images, [{ type: "image", data: "AAAA", mimeType: "image/png" }], "the mirror's payload rides along");
});
