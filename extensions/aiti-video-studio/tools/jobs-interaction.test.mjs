/**
 * jobs-interaction.test — user-confirm handling in the job event loop.
 *
 * Covers the panel path (pendingInteraction set/cleared) and the optional widget mirror:
 * opt-in, capture-aware placement hint and cancellation when the runner resolves first.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { configureInteractionMirror, handleRunnerEvent } from "../server/jobs.ts";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeJob(extra = {}) {
  return {
    projectId: "proj", runId: "run", mode: "record", state: "recording",
    warnings: [], steps: [], toolCalls: [], pendingInteraction: null,
    ...extra,
  };
}

function fakeChannel() {
  const asks = [];
  const cancels = [];
  return {
    asks,
    cancels,
    channel: {
      status: () => ({ state: "idle" }),
      async ask(request, options) { asks.push({ request, options }); return null; },
      cancel(id) { cancels.push(id); },
      reset() {},
    },
  };
}

test("interaction-request fills pendingInteraction and resolved clears it", () => {
  const job = fakeJob();
  handleRunnerEvent(job, { t: "interaction-request", id: "i1", kind: "choose", prompt: "Pick", detail: "d", options: ["A", "B"], timeoutSec: 30 });
  assert.equal(job.pendingInteraction.id, "i1");
  assert.equal(job.pendingInteraction.kind, "choose");
  assert.deepEqual(job.pendingInteraction.options, ["A", "B"]);
  assert.equal(job.pendingInteraction.timeoutSec, 30);
  handleRunnerEvent(job, { t: "interaction-resolved", id: "i1", via: "human", value: "A" });
  assert.equal(job.pendingInteraction, null);
});

test("the widget mirror is opt-in and passes the capture region", async () => {
  const fake = fakeChannel();
  let enabled = false;
  const restore = configureInteractionMirror({ enabled: () => enabled, channel: fake.channel });
  try {
    const scene = { surface: "desktop", system: { capture: { region: { x: 10, y: 20, width: 800, height: 600 } } } };
    const off = fakeJob({ scene });
    handleRunnerEvent(off, { t: "interaction-request", id: "i1", kind: "confirm", prompt: "Go?" });
    await sleep(10);
    assert.equal(fake.asks.length, 0, "mirror must stay quiet when disabled");

    enabled = true;
    const on = fakeJob({ scene });
    handleRunnerEvent(on, { t: "interaction-request", id: "i2", kind: "confirm", prompt: "Go?", timeoutSec: 5 });
    await sleep(10);
    assert.equal(fake.asks.length, 1);
    assert.equal(fake.asks[0].request.id, "i2");
    assert.equal(fake.asks[0].request.prompt, "Go?");
    assert.deepEqual(fake.asks[0].options.avoid, { x: 10, y: 20, width: 800, height: 600 });

    handleRunnerEvent(on, { t: "interaction-resolved", id: "i2", via: "human" });
    assert.deepEqual(fake.cancels, ["i2"]);
  } finally {
    restore();
  }
});

test("browser scenes do not pass a capture region", async () => {
  const fake = fakeChannel();
  const restore = configureInteractionMirror({ enabled: () => true, channel: fake.channel });
  try {
    const job = fakeJob({ scene: { surface: "browser" } });
    handleRunnerEvent(job, { t: "interaction-request", id: "i3", kind: "input", prompt: "Name?" });
    await sleep(10);
    assert.equal(fake.asks.length, 1);
    assert.equal(fake.asks[0].options.avoid, undefined);
  } finally {
    restore();
  }
});
