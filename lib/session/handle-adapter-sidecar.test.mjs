import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
});

/**
 * Backend-exit sidecar sync (2026-12-12 boundary patch): when the backend dies,
 * the adapter clears the sidecar's live entries only if the last-known queue
 * state was empty (a recent empty frame, or a spawn/attach-time
 * initialQueueEmpty report with no non-empty frame since). An unknown or
 * non-empty last-known queue keeps the sidecar — those entries may really be
 * lost, which is exactly what recovery is for. Trash survives either way.
 */
function makeFakeHandle({ initialQueueEmpty } = {}) {
  let listener = null;
  return {
    id: "test-handle",
    source: "test",
    initialQueueEmpty,
    subscribe(fn) {
      listener = fn;
      return () => { listener = null; };
    },
    getModel: () => ({ id: "m1", provider: "p1" }),
    emit(event) { listener?.(event); },
  };
}

async function readSidecar(file) {
  // persistBackendQueue coalesces frame writes asynchronously (tmp + rename); a
  // read issued in the same tick as the emit can race the rename and see the
  // pre-write inode. Drain the event loop first, then read the settled file.
  await new Promise((resolve) => setTimeout(resolve, 25));
  return JSON.parse(await readFile(file, "utf8"));
}

test("backend exit clears the sidecar when the last frame showed an empty queue; trash survives", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-adapter-exit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "2026-12-12T00-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl");
  const sidecar = `${sessionFile}.queue.json`;
  await writeFile(sidecar, JSON.stringify({
    version: 2,
    entries: [{ id: "e1", kind: "followUp", text: "旧快照条目", queuedAt: 1 }],
    trash: [{ id: "t1", kind: "steer", text: "回收站条目", queuedAt: 2 }],
  }));

  const { HandleSessionAdapter } = await jiti.import("@/lib/session/handle-adapter.ts");
  const handle = makeFakeHandle();
  const adapter = new HandleSessionAdapter(handle, sessionFile);

  // Drain happens while the backend is alive: a non-empty frame first, then the
  // empty one (delivery). Each frame rewrites the sidecar, trash untouched.
  handle.emit({ type: "queue_update", steering: ["进行中"], followUp: [] });
  handle.emit({ type: "queue_update", steering: [], followUp: [] });
  assert.deepEqual((await readSidecar(sidecar)).entries, []);

  // Backend dies with the last-known queue empty → sync is a no-op on an already
  // empty sidecar (idempotent), trash survives.
  handle.emit({ type: "session_backend_dead", reason: "exit" });
  const after = await readSidecar(sidecar);
  assert.deepEqual(after.entries, []);
  assert.deepEqual(after.trash.map((e) => e.id), ["t1"]);
  await adapter.dispose?.();
});

test("backend exit with a non-empty last-known queue keeps the sidecar (entries may really be lost)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-adapter-exit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "2026-12-12T00-00-00-000Z_22222222-2222-3333-4444-555555555555.jsonl");
  const sidecar = `${sessionFile}.queue.json`;
  await writeFile(sidecar, JSON.stringify({ version: 2, entries: [], trash: [] }));

  const { HandleSessionAdapter } = await jiti.import("@/lib/session/handle-adapter.ts");
  const handle = makeFakeHandle();
  const adapter = new HandleSessionAdapter(handle, sessionFile);

  // Queued entries still in flight when the backend dies: the last frame is
  // non-empty, so the exit sync must not clear the recovery evidence.
  handle.emit({ type: "queue_update", steering: [], followUp: ["没投递就死了"] });
  handle.emit({ type: "session_backend_dead", reason: "crash" });
  const after = await readSidecar(sidecar);
  assert.deepEqual(after.entries.map((e) => e.text), ["没投递就死了"]);
  await adapter.dispose?.();
});

test("backend exit with no frames at all follows the handle's initialQueueEmpty report", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-adapter-exit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "2026-12-12T00-00-00-000Z_33333333-2222-3333-4444-555555555555.jsonl");
  const sidecar = `${sessionFile}.queue.json`;

  const { HandleSessionAdapter } = await jiti.import("@/lib/session/handle-adapter.ts");

  // attach/spawn-time get_state reported zero pending and no frame contradicted it:
  // the queue was drained before death → clear the stale snapshot.
  const emptyHandle = makeFakeHandle({ initialQueueEmpty: true });
  await writeFile(sidecar, JSON.stringify({
    version: 2,
    entries: [{ id: "stale", kind: "followUp", text: "上一代的陈旧条目", queuedAt: 3 }],
    trash: [],
  }));
  const adapterA = new HandleSessionAdapter(emptyHandle, sessionFile);
  emptyHandle.emit({ type: "session_backend_dead", reason: "exit" });
  assert.deepEqual((await readSidecar(sidecar)).entries, []);
  await adapterA.dispose?.();

  // Unknown initial state (read failed / warm-up never ran): keep the sidecar.
  const unknownHandle = makeFakeHandle({ initialQueueEmpty: undefined });
  await writeFile(sidecar, JSON.stringify({
    version: 2,
    entries: [{ id: "keep", kind: "followUp", text: "未知队列状态，保留", queuedAt: 4 }],
    trash: [],
  }));
  const adapterB = new HandleSessionAdapter(unknownHandle, sessionFile);
  unknownHandle.emit({ type: "session_backend_dead", reason: "exit" });
  assert.deepEqual((await readSidecar(sidecar)).entries.map((e) => e.id), ["keep"]);
  await adapterB.dispose?.();
});
