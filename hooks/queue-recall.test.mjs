import assert from "node:assert/strict";
import test from "node:test";
import { deferred, refusal, renderSession } from "./__fixtures__/agent-session-harness.mjs";

// "Recall all" on a queue that held images must give them back: the words alone
// would silently drop the attachments when the recalled draft is re-sent. The
// host asks clear_queue for the cleared entries (it reports the attachments via
// the `images` extension field) and hands both to the composer's prependText.
// A backend that reports no images (older ext-agent) keeps the single-argument
// call, so it never resets whatever the composer already holds.

const IMG = { type: "image", data: "QUJD", mimeType: "image/jpeg" };

/** ChatInput's handle as the hook sees it: records both prependText arguments. */
function recorder() {
  const calls = [];
  return {
    calls,
    ref: {
      current: {
        prependText: (text, images) => calls.push({ text, images }),
        rekeyDraft() {},
      },
    },
  };
}

async function setup(t, { clearQueue, chatInput = recorder() } = {}) {
  const harness = await renderSession(t, {
    props: { chatInputRef: chatInput.ref },
    server: { commands: { clear_queue: clearQueue ?? (() => ({ steering: [], followUp: [] })) } },
  });
  return { ...harness, ...chatInput };
}

test("recall hands the cleared queue's images back to the composer", async (t) => {
  const { hook, calls, step } = await setup(t, {
    clearQueue: () => ({ steering: ["看图"], followUp: ["再说一遍"], images: [IMG] }),
  });
  await hook.result.handleRecallQueue();
  await step();

  assert.deepEqual(calls, [{
    text: "看图\n\n再说一遍",
    images: [{ data: "QUJD", mimeType: "image/jpeg" }],
  }]);
  // The panel's queue is emptied in the same pass, rev advance included.
  assert.deepEqual(hook.result.queuedMessages, { steering: [], followUp: [] });
});

test("an image without a mimeType falls back to image/png instead of an invalid attachment", async (t) => {
  const { hook, calls, step } = await setup(t, {
    clearQueue: () => ({ steering: ["看图"], followUp: [], images: [{ data: "QUJD" }] }),
  });
  await hook.result.handleRecallQueue();
  await step();

  assert.deepEqual(calls[0].images, [{ data: "QUJD", mimeType: "image/png" }]);
});

test("entries with an empty payload are dropped, and no image means the one-argument call", async (t) => {
  const plain = await setup(t, { clearQueue: () => ({ steering: ["一"], followUp: [], images: [{ data: "" }] }) });
  await plain.hook.result.handleRecallQueue();
  await plain.step();
  assert.deepEqual(plain.calls, [{ text: "一", images: undefined }], "nothing to attach → the old call shape");
  await plain.teardown();

  const missing = await setup(t, { clearQueue: () => ({ steering: ["二"], followUp: [] }) });
  await missing.hook.result.handleRecallQueue();
  await missing.step();
  assert.deepEqual(missing.calls, [{ text: "二", images: undefined }], "a backend without the field keeps working");
});

test("a server that reports no texts falls back to the known queue (images included)", async (t) => {
  const { hook, calls, emit, step } = await setup(t, {
    // Older ext-agent: the queue lives only in the page's last queue_update.
    clearQueue: () => ({ images: [IMG] }),
  });
  await emit({ type: "queue_update", steering: ["排队中"], followUp: [] });
  await hook.result.handleRecallQueue();
  await step();

  assert.deepEqual(calls, [{ text: "排队中", images: [{ data: "QUJD", mimeType: "image/jpeg" }] }]);
});

test("a refused clear_queue leaves the queue alone and reports a notice", async (t) => {
  const { hook, calls, notices, emit, step } = await setup(t, {
    clearQueue: () => refusal("boom", 500),
  });
  await emit({ type: "queue_update", steering: ["留下"], followUp: [] });
  await hook.result.handleRecallQueue();
  await step();

  assert.deepEqual(calls, [], "no draft rewrite on a failure");
  assert.deepEqual(hook.result.queuedMessages.steering, ["留下"]);
  assert.deepEqual(notices(), [{ type: "error", message: "Failed to recall queued messages" }]);
});

test("recall does not wait for the composer to be mounted", async (t) => {
  const chatInput = recorder();
  const { hook, step } = await setup(t, {
    clearQueue: () => ({ steering: ["a"], followUp: [], images: [IMG] }),
    chatInput,
  });
  chatInput.ref.current = null;
  await hook.result.handleRecallQueue();
  await step();

  assert.deepEqual(chatInput.calls, [], "a detached composer takes nothing");
  assert.deepEqual(hook.result.queuedMessages, { steering: [], followUp: [] }, "the queue is still cleared");
});