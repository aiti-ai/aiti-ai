/**
 * pi-queue — TuiQueueProvider unit tests (queue keeper for TUI-attached sessions).
 *
 * Covers the two data sources (authoritative live AgentSession / mirror fallback) and
 * the full CRUD family that the in-process backend also serves: list / clear / move /
 * convert / remove / recall / requeue. A fake session stands in for pi's AgentSession —
 * the contract is exactly clearQueue() + getSteeringMessages() + getFollowUpMessages().
 *
 * Run: node --experimental-strip-types --test extensions/aiti-attach-agent/pi-tui/pi-queue.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { TuiQueueProvider } = await import("./pi-queue.ts");

/** Fake AgentSession queue: text arrays only, exactly pi's public surface. */
function fakeSession(init = {}) {
  const state = { steering: [...(init.steering ?? [])], followUp: [...(init.followUp ?? [])] };
  return {
    state,
    getSteeringMessages: () => [...state.steering],
    getFollowUpMessages: () => [...state.followUp],
    clearQueue: () => {
      const out = { steering: [...state.steering], followUp: [...state.followUp] };
      state.steering = [];
      state.followUp = [];
      return out;
    },
  };
}

function makeProvider({ session = null, streaming = true, enqueued = [] } = {}) {
  const broadcasts = [];
  const provider = new TuiQueueProvider({
    isStreaming: () => streaming,
    injector: {
      enqueue: (text, deliverAs, images) => {
        enqueued.push({ text, deliverAs, ...(images ? { images } : {}) });
        // pi queues a streaming sendUserMessage into the live session queue — the fake
        // mirrors that so read-back snapshots behave like the real thing.
        if (session) (deliverAs === "steer" ? session.state.steering : session.state.followUp).push(text);
      },
    },
  });
  provider.onChange((snap) => broadcasts.push(snap));
  if (session) provider.setSessionGetter(() => session);
  return { provider, enqueued, broadcasts };
}

test("list：权威 session 优先；未 capture 时退回镜像", async () => {
  const { provider } = makeProvider();
  provider.noteEnqueued("followUp", "mirror-only");
  assert.deepEqual(await provider.manage({ action: "list" }), { steering: [], followUp: ["mirror-only"] });

  const session = fakeSession({ steering: ["s1"], followUp: ["f1"] });
  provider.setSessionGetter(() => session);
  assert.deepEqual(await provider.manage({ action: "list" }), { steering: ["s1"], followUp: ["f1"] });
});

test("clear：返回清空前的文本（pi-web core 契约）并广播变更", async () => {
  const session = fakeSession({ steering: ["s1"], followUp: ["f1", "f2"] });
  const { provider } = makeProvider({ session });
  let changes = 0;
  provider.onChange(() => { changes += 1; });
  provider.noteEnqueued("followUp", "f1");

  assert.deepEqual(await provider.manage({ action: "clear" }), { steering: ["s1"], followUp: ["f1", "f2"] });
  assert.deepEqual(session.state, { steering: [], followUp: [] });
  assert.deepEqual(provider.mirrorSnapshot(), { steering: [], followUp: [] });
  assert.ok(changes >= 1, "变更必须通知监听方（桥广播 queue_update）");
});

test("remove / recall：清空后按序重注入幸存条目", async () => {
  const session = fakeSession({ followUp: ["a", "b", "c"] });
  const { provider, enqueued, broadcasts } = makeProvider({ session });

  const r = await provider.manage({ action: "remove", kind: "followUp", index: 1 });
  assert.deepEqual(r.entry, { text: "b" });
  assert.deepEqual(r.removed, { text: "b" });
  assert.deepEqual(r.followUp, ["a", "c"], "返回值是变更后的快照");
  assert.deepEqual(enqueued.map((e) => [e.text, e.deliverAs]), [["a", "followUp"], ["c", "followUp"]]);
  assert.deepEqual(broadcasts.at(-1), { steering: [], followUp: ["a", "c"] }, "广播内容 = 变更后的真实队列");

  enqueued.length = 0;
  await provider.manage({ action: "recall", kind: "followUp", index: 0 });
  assert.deepEqual(enqueued.map((e) => e.text), ["c"]);
});

test("move：按 pre-move 索引校验并在清空后重放新顺序", async () => {
  const session = fakeSession({ followUp: ["a", "b", "c"] });
  const { provider, enqueued } = makeProvider({ session });
  const r = await provider.manage({ action: "move", kind: "followUp", from: 0, to: 2 });
  assert.deepEqual(r.followUp, ["b", "c", "a"]);
  assert.deepEqual(enqueued.map((e) => e.text), ["b", "c", "a"]);
});

test("convert：从一组搬到另一组（单次 clear，两组按序重注入）", async () => {
  const session = fakeSession({ steering: ["s1"], followUp: ["f1"] });
  const { provider, enqueued } = makeProvider({ session });
  const r = await provider.manage({ action: "convert", kind: "steering", targetKind: "followUp", index: 0 });
  assert.deepEqual(r, { steering: [], followUp: ["f1", "s1"] });
  assert.deepEqual(enqueued.map((e) => [e.text, e.deliverAs]), [["f1", "followUp"], ["s1", "followUp"]]);
});

test("requeue：插入到原位置（put-back，不是替换）；空文本 / 越界 fail-loud", async () => {
  const session = fakeSession({ followUp: ["a", "b"] });
  const { provider } = makeProvider({ session });
  const r = await provider.manage({ action: "requeue", kind: "followUp", index: 1, text: "a-edited" });
  assert.deepEqual(r.followUp, ["a", "a-edited", "b"]);

  await assert.rejects(() => provider.manage({ action: "requeue", kind: "followUp", index: 0, text: "  " }), /non-empty/);
  await assert.rejects(() => provider.manage({ action: "remove", kind: "followUp", index: 9 }), /out of range/);
  await assert.rejects(() => provider.manage({ action: "convert", kind: "followUp", targetKind: "followUp", index: 0 }), /targetKind/);
  await assert.rejects(() => provider.manage({ action: "nope" }), /unknown action/);
});

test("clear：空闲时如实返回空队列（没有可清的东西）", async () => {
  const session = fakeSession();
  const { provider } = makeProvider({ session, streaming: false });
  assert.deepEqual(await provider.manage({ action: "clear" }), { steering: [], followUp: [] });
});

test("非法索引 → 拒绝且不破坏队列（校验先于 clearQueue）", async () => {
  const session = fakeSession({ steering: ["s1"], followUp: ["f1"] });
  const { provider, enqueued } = makeProvider({ session });
  await assert.rejects(() => provider.manage({ action: "move", kind: "followUp", from: 0, to: 1 }), /out of range/);
  assert.deepEqual(session.state, { steering: ["s1"], followUp: ["f1"] }, "校验失败不得清空队列");
  assert.deepEqual(enqueued, [], "校验失败不得触发重注入");
});

test("变更动作：空闲但队列非空（运行卡住）仍可变更，幸存条目重新入队", async () => {
  // The stalled-run case: a run errored away while follow-ups waited, so the session is
  // idle with a queue that the panel must still be able to edit.
  const session = fakeSession({ followUp: ["a", "b"] });
  const { provider, enqueued } = makeProvider({ session, streaming: false });
  const r = await provider.manage({ action: "remove", kind: "followUp", index: 0 });
  assert.deepEqual(r.followUp, ["b"]);
  assert.deepEqual(enqueued.map((e) => e.text), ["b"]);
});

const IMG = { type: "image", data: "AAAA", mimeType: "image/png" };

test("图片：入队即带标记（queue_update 的 flags 来源）", () => {
  const { provider, broadcasts } = makeProvider();
  provider.noteEnqueued("followUp", "with-pic", [IMG]);
  assert.deepEqual(provider.imageFlags(), { steering: [], followUp: [true] });
  // The live session has not listed it yet; the broadcast must still carry the row
  // (otherwise the page shows nothing until a manual refresh).
  assert.deepEqual(broadcasts.at(-1), { steering: [], followUp: ["with-pic"] }, "broadcast carries the just-queued entry");
});

test("图片：convert 换组不丢附件", async () => {
  const session = fakeSession({ steering: ["pic"] });
  const { provider, enqueued } = makeProvider({ session });
  provider.noteEnqueued("steering", "pic", [IMG]);
  const r = await provider.manage({ action: "convert", kind: "steering", targetKind: "followUp", index: 0 });
  assert.deepEqual(r.followUp, ["pic"]);
  assert.deepEqual(provider.imageFlags(), { steering: [], followUp: [true] }, "附件跟着条目换了组");
  const reinjected = enqueued.find((e) => e.text === "pic");
  assert.deepEqual(reinjected.images, [IMG], "重注入带图");
});

test("图片：编辑（requeue 新文本）没收到宿主 images 时沿用原条目的附件", async () => {
  const session = fakeSession({ followUp: ["pic"] });
  const { provider, enqueued } = makeProvider({ session });
  provider.noteEnqueued("followUp", "pic", [IMG]);
  await provider.manage({ action: "requeue", kind: "followUp", index: 0, text: "pic-edited" });
  const reinjected = enqueued.filter((e) => e.text === "pic-edited").at(-1);
  assert.deepEqual(reinjected.images, [IMG], "编辑后的条目仍带图");
});

test("图片标记按文本对齐（live 快照滞后时长度也必须一致）", async () => {
  // The live session can lag a just-queued mirror entry; index pairing would then return
  // flags of a different length than the text array (the page falls back to "no image").
  const session = fakeSession({ followUp: [] });
  const { provider } = makeProvider({ session });
  provider.noteEnqueued("followUp", "pic", [IMG]);
  assert.deepEqual(
    provider.imageFlagsFor({ steering: [], followUp: [] }),
    { steering: [], followUp: [] },
    "empty text → empty flags",
  );
  session.state.followUp.push("pic"); // pi catches up
  assert.deepEqual(provider.imageFlagsFor({ steering: [], followUp: ["pic"] }), { steering: [], followUp: [true] });
  // A different queued text that never had an attachment never borrows another row's icon.
  session.state.followUp.push("plain");
  assert.deepEqual(provider.imageFlagsFor({ steering: [], followUp: ["plain", "pic"] }), { steering: [], followUp: [false, true] });
});

test("queueExport：导出条目带动附件（面板编辑/查看依赖它）", async () => {
  const { provider } = makeProvider();
  provider.noteEnqueued("steering", "s", [IMG]);
  provider.noteEnqueued("followUp", "f");
  const exported = provider.exportEntries();
  assert.deepEqual(exported.live, [
    { kind: "steer", text: "s", images: [IMG] },
    { kind: "followUp", text: "f" },
  ]);
  assert.deepEqual(exported.recovery, []);
});

test("镜像：入队去重 / 投递出队 / 自愈；图片标记随条目保留", async () => {
  const { provider } = makeProvider();
  provider.noteEnqueued("followUp", "same");
  provider.noteEnqueued("followUp", "same"); // consecutive duplicates are not enqueued twice
  provider.noteEnqueued("steering", "with-image", [{ type: "image", data: "AAA", mimeType: "image/png" }]);
  assert.deepEqual(provider.mirrorSnapshot().followUp.map((e) => e.text), ["same"]);
  assert.deepEqual(provider.imageFlags(), { steering: [true], followUp: [false] });

  provider.noteDelivered("same");
  assert.deepEqual(provider.mirrorSnapshot().followUp, []);

  provider.noteEnqueued("followUp", "stale");
  provider.selfHeal({ hasPendingMessages: () => false }); // TUI cleared its own queue
  assert.deepEqual(provider.mirrorSnapshot(), { steering: [], followUp: [] });
});

test("重注入失败的一条不会被报成「还在队列里」（幽灵行）", async () => {
  const session = fakeSession({ followUp: ["keep", "boom"] });
  const enqueued = [];
  const provider = new TuiQueueProvider({
    isStreaming: () => true,
    injector: {
      enqueue: (text, deliverAs) => {
        if (text === "boom") throw new Error("backend refused");
        enqueued.push({ text, deliverAs });
        (deliverAs === "steer" ? session.state.steering : session.state.followUp).push(text);
      },
    },
  });
  provider.setSessionGetter(() => session);
  provider.noteEnqueued("followUp", "keep");
  provider.noteEnqueued("followUp", "boom");

  const r = await provider.manage({ action: "move", kind: "followUp", from: 0, to: 1 });
  assert.deepEqual(r.followUp, ["keep"], "回复里不能出现后端并未持有的条目");
  assert.deepEqual(provider.mirrorSnapshot().followUp.map((e) => e.text), ["keep"]);
});

test("并发变更串行执行（每条都是 clear+重注入，交错会互相清空）", async () => {
  const session = fakeSession({ followUp: ["a", "b", "c"] });
  const { provider } = makeProvider({ session });
  const [r1, r2] = await Promise.all([
    provider.manage({ action: "move", kind: "followUp", from: 0, to: 2 }),
    provider.manage({ action: "remove", kind: "followUp", index: 0 }),
  ]);
  // The second plan reads the queue the first one left behind, never a half-cleared one.
  assert.deepEqual(r1.followUp, ["b", "c", "a"]);
  assert.deepEqual(r2.followUp, ["c", "a"]);
  assert.deepEqual(provider.textSnapshot().followUp, ["c", "a"]);
});

test("remove 返回的 entry 带附件（trash 物品的 hasImages 靠它）", async () => {
  const session = fakeSession({ followUp: ["pic"] });
  const { provider } = makeProvider({ session });
  provider.noteEnqueued("followUp", "pic", [IMG]);
  const r = await provider.manage({ action: "remove", kind: "followUp", index: 0 });
  assert.deepEqual(r.entry?.images, [IMG], "the removed entry keeps its attachments");
});

test("clear 返回被清条目的附件（“全部编辑”要把图一起放回输入框）", async () => {
  const session = fakeSession({ followUp: ["pic", "plain"] });
  const { provider } = makeProvider({ session });
  provider.noteEnqueued("followUp", "pic", [IMG]);
  provider.noteEnqueued("followUp", "plain");
  const r = await provider.manage({ action: "clear" });
  assert.deepEqual(r.followUp, ["pic", "plain"], "text still comes back");
  assert.deepEqual(r.images, [IMG], "and the attachments of the cleared entries");
});
