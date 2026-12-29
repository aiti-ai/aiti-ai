import assert from "node:assert/strict";
import test from "node:test";
import { renderSession } from "./__fixtures__/agent-session-harness.mjs";

// Stop keeps the queue on pi sessions (in-process and spawn): the server answers null,
// so the page must leave the queue rows and the composer exactly as they were. A backend
// that still recalls queued prompts on Stop keeps the legacy composer restore.

function recorder() {
  const calls = [];
  return {
    calls,
    ref: {
      current: {
        prependText: (...args) => calls.push(args),
        rekeyDraft() {},
      },
    },
  };
}

async function setup(t, abort) {
  const chatInput = recorder();
  const harness = await renderSession(t, {
    props: { chatInputRef: chatInput.ref },
    server: { state: () => ({ running: true }), commands: { abort } },
  });
  return { ...harness, ...chatInput };
}

test("Stop with a null answer keeps the queue in the panel and leaves the composer alone", async (t) => {
  const { hook, calls, emit, step, commands } = await setup(t, () => null);
  await emit({ type: "queue_update", steering: ["q1"], followUp: ["q2"] });
  await hook.result.handleAbort();
  await step();

  assert.deepEqual(hook.result.queuedMessages.steering, ["q1"]);
  assert.deepEqual(hook.result.queuedMessages.followUp, ["q2"]);
  assert.deepEqual(calls, [], "the composer is not rewritten");
  assert.ok(commands().some((command) => command.type === "abort"));
});

test("a backend that still recalls queued prompts on Stop restores them to the composer", async (t) => {
  const { hook, calls, emit, step } = await setup(t, () => ({ steering: ["q1"], followUp: ["q2"] }));
  await emit({ type: "queue_update", steering: ["q1"], followUp: ["q2"] });
  await hook.result.handleAbort();
  await step();

  assert.deepEqual(calls, [["q1\n\nq2"]]);
  assert.deepEqual(hook.result.queuedMessages.steering, []);
  assert.deepEqual(hook.result.queuedMessages.followUp, []);
});
