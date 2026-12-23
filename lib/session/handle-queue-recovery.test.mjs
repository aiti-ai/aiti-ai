import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createQueueEntry,
  loadQueueFile,
  queueSidecarPath,
  saveQueue,
} from "../queue-store.ts";
import {
  importHandleQueue,
  resolveHandleRecovery,
  stageHandleRecovery,
  startHandleQueuedRun,
} from "./handle-queue-recovery.ts";

function makeSession(entries, trash = []) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-handle-recovery-"));
  const file = join(dir, "session.jsonl");
  if (entries.length > 0 || trash.length > 0) saveQueue(file, entries, trash);
  return { dir, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeHandle(overrides = {}) {
  const steered = [];
  const followed = [];
  const prompted = [];
  const handle = {
    id: "test-session",
    steered,
    followed,
    prompted,
    steer: async (text, images) => { steered.push({ text, images }); },
    followUp: async (text, images) => { followed.push({ text, images }); },
    prompt: async (text, options) => { prompted.push({ text, options }); },
    isRunning: () => false,
    ...overrides,
  };
  return handle;
}

test("resolve: kept entries are enqueued into the backend queue and leave the sidecar", async () => {
  const keep = createQueueEntry("followUp", "do the task");
  const discard = createQueueEntry("steer", "drop me");
  const stay = createQueueEntry("followUp", "not selected");
  const session = makeSession([keep, discard, stay]);
  try {
    const handle = makeHandle();
    const result = await resolveHandleRecovery(handle, session.file, {
      keep: [keep.id],
      discard: [discard.id],
    });
    assert.equal(result.kept, 1);
    assert.equal(result.resolved, 2, "kept + discarded both leave recovery");
    assert.deepEqual(handle.followed.map((e) => e.text), ["do the task"]);
    assert.deepEqual(handle.steered, [], "discard must never be delivered");
    assert.deepEqual(result.remaining.map((e) => e.id), [stay.id]);
    assert.deepEqual(loadQueueFile(session.file).entries.map((e) => e.id), [stay.id]);
  } finally {
    session.cleanup();
  }
});

test("resolve: image attachments ride along when re-queued", async () => {
  const image = { type: "image", data: "AAA", mimeType: "image/png" };
  const entry = createQueueEntry("followUp", "with picture", [image]);
  const session = makeSession([entry]);
  try {
    const handle = makeHandle();
    await resolveHandleRecovery(handle, session.file, { keep: [entry.id] });
    assert.deepEqual(handle.followed[0].images, [image]);
  } finally {
    session.cleanup();
  }
});

test("resolve: an entry already in the backend queue is restored from the sidecar without double-queueing", async () => {
  const entry = createQueueEntry("followUp", "already there");
  const session = makeSession([entry]);
  try {
    const handle = makeHandle({
      queueManage: async (req) => (req.action === "list"
        ? { steering: [], followUp: ["already there"] }
        : { steering: [], followUp: [] }),
    });
    const result = await resolveHandleRecovery(handle, session.file, { keep: [entry.id] });
    assert.equal(result.kept, 1);
    assert.deepEqual(handle.followed, [], "no duplicate enqueue");
    assert.deepEqual(loadQueueFile(session.file).entries, [], "sidecar copy cleared");
  } finally {
    session.cleanup();
  }
});

test("resolve: a failed enqueue keeps the entry recoverable and reports it", async () => {
  const entry = createQueueEntry("followUp", "backend refuses");
  const session = makeSession([entry]);
  try {
    const handle = makeHandle({
      followUp: async () => { throw new Error("backend gone"); },
    });
    const result = await resolveHandleRecovery(handle, session.file, { keep: [entry.id] });
    assert.equal(result.kept, 0);
    assert.deepEqual(result.failed, ["backend refuses"]);
    assert.deepEqual(result.remaining.map((e) => e.id), [entry.id]);
    assert.deepEqual(loadQueueFile(session.file).entries.map((e) => e.id), [entry.id]);
  } finally {
    session.cleanup();
  }
});

test("resolve: removing the last entry deletes the sidecar file", async () => {
  const entry = createQueueEntry("followUp", "only one");
  const session = makeSession([entry]);
  try {
    await resolveHandleRecovery(makeHandle(), session.file, { keep: [entry.id] });
    assert.deepEqual(loadQueueFile(session.file), { entries: [], trash: [] });
    assert.equal(loadQueueFile(session.file).entries.length, 0);
  } finally {
    session.cleanup();
  }
});

test("resolve with continueRun: queue head is lifted out and prompted (rest stays queued)", async () => {
  const entry = createQueueEntry("followUp", "first job");
  const session = makeSession([entry]);
  const calls = [];
  try {
    let queue = [];
    const handle = makeHandle({
      prompt: async (text, options) => { calls.push({ text, options }); },
      queueManage: async (req) => {
        if (req.action === "list") return { steering: [], followUp: [...queue] };
        if (req.action === "remove") {
          const [removed] = queue.splice(req.index, 1);
          return { steering: [], followUp: [...queue], entry: { text: removed, images: [] } };
        }
        return { steering: [], followUp: [...queue] };
      },
      followUp: async (text) => { queue.push(text); },
    });
    const result = await resolveHandleRecovery(handle, session.file, {
      keep: [entry.id],
      continueRun: true,
    });
    assert.equal(result.started, true);
    assert.deepEqual(queue, [], "head left the queue before the prompt");
    assert.deepEqual(calls.map((c) => c.text), ["first job"]);
  } finally {
    session.cleanup();
  }
});

test("startHandleQueuedRun: empty queue / running session / no queueManage answer honestly", async () => {
  assert.deepEqual(await startHandleQueuedRun(makeHandle()), { started: false, unsupported: true });

  const liveEmpty = makeHandle({ queueManage: async () => ({ steering: [], followUp: [] }) });
  assert.deepEqual(await startHandleQueuedRun(liveEmpty), { started: false, empty: true });

  const running = makeHandle({
    isRunning: () => true,
    queueManage: async () => ({ steering: [], followUp: ["queued"] }),
  });
  assert.deepEqual(await startHandleQueuedRun(running), { started: false });
  assert.deepEqual(running.prompted, [], "a running session drains its own queue");
});

test("startHandleQueuedRun: removal failure never prompts a possibly still-queued head", async () => {
  const handle = makeHandle({
    queueManage: async (req) => {
      if (req.action === "list") return { steering: [], followUp: ["queued"] };
      throw new Error("clear failed");
    },
  });
  assert.deepEqual(await startHandleQueuedRun(handle), { started: false });
  assert.deepEqual(handle.prompted, [], "no duplicate prompt");
});

test("startHandleQueuedRun: a failed prompt puts the head back into the queue", async () => {
  const restored = [];
  let queue = ["queued"];
  const handle = makeHandle({
    prompt: async () => { throw new Error("dead backend"); },
    followUp: async (text) => { restored.push(text); queue.push(text); },
    queueManage: async (req) => {
      if (req.action === "list") return { steering: [], followUp: [...queue] };
      if (req.action === "remove") {
        const [removed] = queue.splice(req.index, 1);
        return { steering: [], followUp: [...queue], entry: { text: removed, images: [] } };
      }
      return { steering: [], followUp: [...queue] };
    },
  });
  await assert.rejects(() => startHandleQueuedRun(handle), /dead backend/);
  assert.deepEqual(restored, ["queued"]);
});

test("stageHandleRecovery: entries land in the sidecar as pending recovery (nothing is queued)", async () => {
  const session = makeSession([], []);
  try {
    const handle = makeHandle();
    const result = stageHandleRecovery(session.file, [
      { kind: "followUp", text: "imported one" },
      { kind: "steer", text: "imported two" },
      { kind: "composer", text: "invalid kind" },
    ]);
    assert.equal(result.staged, 2);
    assert.equal(result.pendingRecovery.length, 2);
    assert.deepEqual(loadQueueFile(session.file).entries.map((e) => e.text), ["imported one", "imported two"]);
    assert.deepEqual(handle.followed, [], "staging never delivers");
    assert.deepEqual(handle.steered, [], "staging never delivers");
  } finally {
    session.cleanup();
  }
});

test("stageHandleRecovery: a missing session file fails loudly instead of dropping the import", () => {
  assert.throws(() => stageHandleRecovery(null, [{ kind: "followUp", text: "x" }]), /session file not found/);
});

test("importHandleQueue: entries are enqueued and the live queue snapshot is returned", async () => {
  const handle = makeHandle({
    queueManage: async () => ({ steering: ["s"], followUp: ["f1", "f2"] }),
  });
  const result = await importHandleQueue(handle, [
    { kind: "followUp", text: "f1" },
    { kind: "followUp", text: "f2" },
    { kind: "steer", text: "s" },
  ]);
  assert.equal(result.imported, 3);
  assert.deepEqual(handle.followed.map((e) => e.text), ["f1", "f2"]);
  assert.deepEqual(handle.steered.map((e) => e.text), ["s"]);
  assert.deepEqual(result.followUp, ["f1", "f2"]);
  assert.deepEqual(result.steering, ["s"]);
});

test("resolve without a session file is a no-op (external composite ids have no sidecar)", async () => {
  const handle = makeHandle();
  const result = await resolveHandleRecovery(handle, null, { keep: ["x"], discard: ["y"] });
  assert.deepEqual(result, { resolved: 0, kept: 0, remaining: [], failed: [] });
});

test("queueSidecarPath stays the contract this module writes", () => {
  assert.equal(queueSidecarPath("/tmp/a.jsonl"), "/tmp/a.jsonl.queue.json");
});

test("startHandleQueuedRun: a queued-back head (backend raced a running turn) reports no started run", async () => {
  let queue = ["queued"];
  const handle = makeHandle({
    prompt: async () => ({ queued: true }),
    queueManage: async (req) => {
      if (req.action === "list") return { steering: [], followUp: [...queue] };
      if (req.action === "remove") {
        const [removed] = queue.splice(req.index, 1);
        return { steering: [], followUp: [...queue], entry: { text: removed } };
      }
      return { steering: [], followUp: [...queue] };
    },
  });
  assert.deepEqual(await startHandleQueuedRun(handle), { started: false, queued: true });
});
