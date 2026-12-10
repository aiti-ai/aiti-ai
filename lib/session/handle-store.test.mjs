import { test } from "node:test";
import assert from "node:assert/strict";

// handle-store depends on the process global globalThis.__sessionHandles — tests must clear
// the field first and clean up afterwards, to avoid polluting other test files.
const g = globalThis;
function resetStore() {
  g.__sessionHandles = undefined;
  for (const entry of (g.__handleIdleTimers?.values() ?? [])) clearTimeout(entry.timer);
  g.__handleIdleTimers = undefined;
  g.__piHandleStoreListeners = undefined;
  g.__aitiHandleRunIntents = undefined;
}

function stub(id, { running = false, alive = true, source = "test" } = {}) {
  const h = {
    id,
    source,
    capabilities: {},
    cwd: "",
    running,
    alive: () => alive,
    isRunning: () => h.running,
    subscribe: () => () => {},
    dispose: async () => {},
  };
  return h;
}

// dynamic import: lets the store initialize in a clean state in this test process
async function load() {
  resetStore();
  return import("./handle-store.ts");
}

test("getRunningHandleIds covers the placeholder uuid (Map key) and handle.id (composite id)", async () => {
  const { putHandle, putHandleAt, getRunningHandleIds } = await load();
  try {
    // simulates a zcode history session reviving: openExternalSession putHandle(handle) (key = composite id),
    // then resolvePlaceholderSession putHandleAt(placeholder uuid). The sidebar row id = placeholder uuid.
    const h = stub("zcode:sess_abc", { running: true });
    putHandle(h);
    putHandleAt("b74cd851-cad2-446c-be77-7c1bcf5b1241", h);

    const ids = getRunningHandleIds();
    assert.ok(ids.includes("b74cd851-cad2-446c-be77-7c1bcf5b1241"), "the placeholder uuid must be in the running set (sidebar row id matching)");
    assert.ok(ids.includes("zcode:sess_abc"), "handle.id (composite id) must be in the running set too");
  } finally {
    resetStore();
  }
});

test("getRunningHandleIds filters attach file-path keys (starting with /)", async () => {
  const { putHandle, putHandleAt, getRunningHandleIds } = await load();
  try {
    const h = stub("aaaa-1111-2222-3333", { running: true });
    putHandle(h); // key = handle.id (uuid)
    putHandleAt("/home/pi/.pi/agent/sessions/xxx_aaaa-1111-2222-3333.jsonl", h); // compat reuse key

    const ids = getRunningHandleIds();
    assert.ok(ids.includes("aaaa-1111-2222-3333"));
    assert.ok(!ids.some((id) => id.startsWith("/")), "file-path keys are internal reuse and must not leak into the running set");
  } finally {
    resetStore();
  }
});

test("getRunningHandleIds only contains running live handles; non-running ones are absent", async () => {
  const { putHandle, getRunningHandleIds } = await load();
  try {
    putHandle(stub("idle-sess", { running: false }));
    putHandle(stub("running-sess", { running: true }));
    const ids = getRunningHandleIds();
    assert.ok(ids.includes("running-sess"));
    assert.ok(!ids.includes("idle-sess"));
  } finally {
    resetStore();
  }
});

test("notifyHandleRunningChange broadcasts the merged full set only when the running set changes", async () => {
  const { putHandle, notifyHandleRunningChange, subscribeRunningHandles } = await load();
  try {
    let count = 0;
    let last = null;
    const unsub = subscribeRunningHandles((ids) => { count++; last = ids; });

    const h = stub("sess-1", { running: false });
    putHandle(h);
    // the first frame broadcasts the initial snapshot (empty set); afterwards an unchanged empty set is not re-broadcast
    notifyHandleRunningChange();
    assert.equal(count, 1);
    assert.deepEqual(last, []);
    notifyHandleRunningChange();
    assert.equal(count, 1, "running set unchanged (empty→empty) should not re-broadcast");

    // running set changed (handle entered running) → broadcast the merged full set
    h.running = true;
    notifyHandleRunningChange();
    assert.equal(count, 2);
    assert.deepEqual([...last].sort(), ["sess-1"]);

    unsub();
  } finally {
    resetStore();
  }
});

// ── disposeAllHandles: in-flight handles are destroyed with a delay (the 2026-09-07 reload-kills-turns incident) ──

test("the running flag clears only after the settled event (prompt finally timing) → the delayed one-tick recompute catches it, no lingering spinner", async () => {
  const { putHandle, subscribeRunningHandles } = await load();
  try {
    const frames = [];
    const unsub = subscribeRunningHandles((ids) => frames.push([...ids]));
    const busy = eventStub("zcode:sess_race", { running: true });
    putHandle(busy); // putHandle attaches watchHandleRunning
    busy.emit("agent_start"); // turn-start event → first frame [zcode:sess_race]
    assert.deepEqual(frames.at(-1), ["zcode:sess_race"]);

    // backend-verified timing (same across zcode/codex/… six backends): the settled event fires first
    // (isRunning still true at that moment → the snapshot diff swallows the frame), and the running
    // flag clears afterwards in prompt()'s finally (no further events after that)
    busy.emit("agent_settled");
    assert.equal(frames.length, 1, "flag not yet cleared during the synchronous recompute; snapshot unchanged → no broadcast");
    busy.running = false;
    await sleep(5); // watchHandleRunning's delayed one-tick recompute
    assert.deepEqual(frames.at(-1), [], "after the flag clears there must be one empty-set frame broadcast (sidebar spinner cleared)");

    unsub();
  } finally {
    resetStore();
  }
});

/** Stub with event broadcasting: subscribe collects the listener, emit triggers it manually. */
function eventStub(id, { running = false, alive = true } = {}) {
  const listeners = new Set();
  const h = {
    id,
    source: "test",
    capabilities: {},
    cwd: "",
    running,
    disposed: false,
    alive: () => h.aliveFlag,
    aliveFlag: alive,
    isRunning: () => h.running,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    dispose: async () => { h.disposed = true; },
    emit: (type) => { for (const fn of [...listeners]) fn({ type }); },
  };
  return h;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("disposeAllHandles: idle handles destroyed immediately, in-flight handles kept along with their alias keys", async () => {
  const { putHandle, putHandleAt, listHandleIds, getHandle, disposeAllHandles } = await load();
  try {
    const idle = eventStub("ext:idle");
    const busy = eventStub("ext:busy", { running: true });
    putHandle(idle);
    putHandle(busy);
    putHandleAt("placeholder-uuid-busy", busy); // alias double registration

    const count = await disposeAllHandles();
    assert.equal(count, 3, "return value = total key count before disposal");
    assert.equal(idle.disposed, true, "idle handle disposed immediately");
    assert.equal(busy.disposed, false, "an in-flight handle must not be killed by reload");
    assert.ok(listHandleIds().includes("ext:busy"), "the in-flight handle's composite id key is kept");
    assert.ok(listHandleIds().includes("placeholder-uuid-busy"), "the in-flight handle's placeholder uuid alias key is kept");
    assert.equal(getHandle("ext:idle"), undefined, "the idle handle is out of the store");
  } finally {
    resetStore();
  }
});

test("disposeAllHandles: after an in-flight handle settles it auto-disposes + leaves the store (alias keys too)", async () => {
  const { putHandle, putHandleAt, listHandleIds, getHandle, disposeAllHandles } = await load();
  try {
    const busy = eventStub("ext:busy", { running: true });
    putHandle(busy);
    putHandleAt("placeholder-uuid-busy", busy);
    await disposeAllHandles();

    busy.running = false;
    busy.emit("agent_settled");
    await sleep(1200); // recheck delay 1s

    assert.equal(busy.disposed, true, "delayed dispose after settle");
    assert.equal(getHandle("ext:busy"), undefined, "composite id key out of the store");
    assert.equal(getHandle("placeholder-uuid-busy"), undefined, "alias key out of the store too");
    assert.equal(listHandleIds().length, 0);
  } finally {
    resetStore();
  }
});

test("disposeAllHandles: re-running within the settle recheck window → not disposed, keeps running", async () => {
  const { putHandle, getHandle, disposeAllHandles } = await load();
  try {
    const busy = eventStub("ext:busy", { running: true });
    putHandle(busy);
    await disposeAllHandles();

    // a queued continuation starts agent_start right after agent_end: still running at recheck time
    busy.emit("agent_end");
    await sleep(50);
    busy.running = true;
    busy.emit("agent_start");
    await sleep(1200);

    assert.equal(busy.disposed, false, "re-running within the recheck window → must not be destroyed");
    assert.ok(getHandle("ext:busy"), "handle still in the store");
  } finally {
    resetStore();
  }
});

// ---------------------------------------------------------------------------
// Idle governor (2026-11-19) — wrapper-hosted handles get pi-web's unified
// PI_WEB_IDLE_TIMEOUT_MS lifecycle. Uses a real agent-starter wrapper so the
// registry scope check (describe) and the kill path run for real.
// ---------------------------------------------------------------------------

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(here, "..", "agent-starter", "fixtures", "fake-agent.mjs");
const NODE = process.execPath;

function waitFor(predicate, { timeoutMs = 10000, label = "condition" } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      Promise.resolve()
        .then(predicate)
        .then((settled) => {
          if (settled) { resolve(settled); return; }
          if (Date.now() - started > timeoutMs) { reject(new Error(`timeout waiting for ${label}`)); return; }
          setTimeout(tick, 15);
        })
        .catch(reject);
    };
    tick();
  });
}

function govStub(id, existing = []) {
  const listeners = [...existing];
  const h = {
    id,
    source: "aiti-pi-agent/spawn",
    capabilities: {},
    cwd: "",
    running: false,
    alive: () => true,
    isRunning: () => h.running,
    subscribe(listener) { listeners.push(listener); return () => { const i = listeners.indexOf(listener); if (i >= 0) listeners.splice(i, 1); }; },
    emit(type) { for (const l of [...listeners]) l({ type }); },
    dispose: async () => {},
  };
  return h;
}

test("idle governor: a wrapper-hosted handle is reaped after the idle timeout", async () => {
  const starterDir = mkdtempSync(join(tmpdir(), "pi-handle-idle-"));
  process.env.PI_AGENT_STARTER_DIR = starterDir;
  process.env.PI_AGENT_STARTER_RUNNER = "plain";
  process.env.PI_WEB_IDLE_TIMEOUT_MS = "500";
  const { LinuxMacWrapperStarter } = await import("../agent-starter/wrapper.ts");
  const { findEntryBySession } = await import("../agent-starter/registry.ts");
  const store = await load();
  const starter = new LinuxMacWrapperStarter({ runner: "plain", runnerEnv: {}, nodePath: NODE });
  const id = `gov-${process.pid}-1`;
  try {
    const child = await starter.spawn(NODE, [FAKE_AGENT], { env: process.env, sessionId: id, agentKey: "pi" });
    child.release(); // detach the spawn connection; the governor owns the lifecycle now
    const handle = govStub(id);
    let disposed = 0;
    handle.dispose = async () => { disposed += 1; };
    store.putHandle(handle);
    assert.ok(store.getHandle(id), "handle stored and armed");
    // Fire (~500ms): describe(id) matches the registry → wrapper.kill → the
    // wrapper stops the agent and removes its files → the handle is dropped.
    await waitFor(() => !store.getHandle(id) && !findEntryBySession(id), { timeoutMs: 10000, label: "idle reap" });
    assert.equal(disposed, 1, "dispose ran once during the reap");
  } finally {
    const { resetAgentStartersForTest } = await import("../agent-starter/index.ts");
    resetAgentStartersForTest();
    delete process.env.PI_WEB_IDLE_TIMEOUT_MS;
    delete process.env.PI_AGENT_STARTER_RUNNER;
    resetStore();
    rmSync(starterDir, { recursive: true, force: true });
  }
});

test("idle governor: a composite handle id (the provider spelling) still reaps the wrapper", async () => {
  // Regression: external backends register their handle as `<agent>:<nativeId>`
  // while the wrapper registry is keyed by the native id. describe()/kill() used
  // to miss that spelling, so the governor never armed — the client socket stayed
  // attached forever and the agent outlived every idle window (observed with
  // ACP agents: 20+ hours of silent wrappers).
  const starterDir = mkdtempSync(join(tmpdir(), "pi-handle-idle3-"));
  process.env.PI_AGENT_STARTER_DIR = starterDir;
  process.env.PI_AGENT_STARTER_RUNNER = "plain";
  process.env.PI_WEB_IDLE_TIMEOUT_MS = "500";
  const { LinuxMacWrapperStarter } = await import("../agent-starter/wrapper.ts");
  const { findEntryBySession } = await import("../agent-starter/registry.ts");
  const store = await load();
  const starter = new LinuxMacWrapperStarter({ runner: "plain", runnerEnv: {}, nodePath: NODE });
  const nativeId = `gov-${process.pid}-3`;
  const handleId = `codex:${nativeId}`;
  try {
    const child = await starter.spawn(NODE, [FAKE_AGENT], { env: process.env, sessionId: nativeId, agentKey: "codex" });
    child.release();
    const handle = govStub(handleId);
    let disposed = 0;
    handle.dispose = async () => { disposed += 1; };
    store.putHandle(handle);
    assert.ok(store.getHandle(handleId), "handle stored under its composite id");
    await waitFor(() => !store.getHandle(handleId) && !findEntryBySession(nativeId), { timeoutMs: 10000, label: "composite id idle reap" });
    assert.equal(disposed, 1, "dispose ran once during the reap");
  } finally {
    const { resetAgentStartersForTest } = await import("../agent-starter/index.ts");
    resetAgentStartersForTest();
    delete process.env.PI_WEB_IDLE_TIMEOUT_MS;
    delete process.env.PI_AGENT_STARTER_RUNNER;
    resetStore();
    rmSync(starterDir, { recursive: true, force: true });
  }
});

test("idle governor: endpoint telemetry never renews the clock", async () => {
  const starterDir = mkdtempSync(join(tmpdir(), "pi-handle-idle2-"));
  process.env.PI_AGENT_STARTER_DIR = starterDir;
  process.env.PI_AGENT_STARTER_RUNNER = "plain";
  process.env.PI_WEB_IDLE_TIMEOUT_MS = "400";
  const { LinuxMacWrapperStarter } = await import("../agent-starter/wrapper.ts");
  const { findEntryBySession } = await import("../agent-starter/registry.ts");
  const store = await load();
  const starter = new LinuxMacWrapperStarter({ runner: "plain", runnerEnv: {}, nodePath: NODE });
  const id = `gov-${process.pid}-2`;
  try {
    const child = await starter.spawn(NODE, [FAKE_AGENT], { env: process.env, sessionId: id, agentKey: "pi" });
    child.release();
    const handle = govStub(id);
    let disposed = 0;
    handle.dispose = async () => { disposed += 1; };
    store.putHandle(handle);
    // A silent, unwatched session whose backend keeps streaming notifications
    // (zcode: one `process/resourceSample` per 60s). The old per-event re-arm
    // kept these alive past every window; only a page lease counts now.
    const beater = setInterval(() => handle.emit("message_update"), 100);
    try {
      await waitFor(() => !store.getHandle(id) && !findEntryBySession(id), { timeoutMs: 10000, label: "reaped despite telemetry" });
    } finally {
      clearInterval(beater);
    }
    assert.equal(disposed, 1);
  } finally {
    const { resetAgentStartersForTest } = await import("../agent-starter/index.ts");
    resetAgentStartersForTest();
    delete process.env.PI_WEB_IDLE_TIMEOUT_MS;
    delete process.env.PI_AGENT_STARTER_RUNNER;
    resetStore();
    rmSync(starterDir, { recursive: true, force: true });
  }
});

test("idle governor: a page lease renewal keeps the session alive; a mid-run fire re-arms", async () => {
  const starterDir = mkdtempSync(join(tmpdir(), "pi-handle-idle4-"));
  process.env.PI_AGENT_STARTER_DIR = starterDir;
  process.env.PI_AGENT_STARTER_RUNNER = "plain";
  process.env.PI_WEB_IDLE_TIMEOUT_MS = "400";
  const { LinuxMacWrapperStarter } = await import("../agent-starter/wrapper.ts");
  const { findEntryBySession } = await import("../agent-starter/registry.ts");
  const store = await load();
  const starter = new LinuxMacWrapperStarter({ runner: "plain", runnerEnv: {}, nodePath: NODE });
  const id = `gov-${process.pid}-4`;
  try {
    const child = await starter.spawn(NODE, [FAKE_AGENT], { env: process.env, sessionId: id, agentKey: "pi" });
    child.release();
    const handle = govStub(id);
    let disposed = 0;
    handle.dispose = async () => { disposed += 1; };
    store.putHandle(handle);
    // The open page's lease loop (30s in the client) is the real activity
    // signal for a watched session.
    const lease = setInterval(() => store.renewHandleIdle(id), 100);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } finally {
      clearInterval(lease);
    }
    assert.ok(store.getHandle(id), "lease renewals kept the handle alive past one timeout");
    // A turn is running with no lease: the fire must re-arm (isRunning guard).
    handle.running = true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.ok(store.getHandle(id), "a mid-run fire re-arms instead of killing");
    handle.running = false;
    await waitFor(() => !store.getHandle(id) && !findEntryBySession(id), { timeoutMs: 10000, label: "reaped once idle" });
    assert.equal(disposed, 1);
  } finally {
    const { resetAgentStartersForTest } = await import("../agent-starter/index.ts");
    resetAgentStartersForTest();
    delete process.env.PI_WEB_IDLE_TIMEOUT_MS;
    delete process.env.PI_AGENT_STARTER_RUNNER;
    resetStore();
    rmSync(starterDir, { recursive: true, force: true });
  }
});

test("idle governor: a reapable direct-child handle is reaped without a wrapper, an attach handle is left alone", async () => {
  process.env.PI_AGENT_STARTER_DIR = mkdtempSync(join(tmpdir(), "pi-handle-reapable-"));
  process.env.PI_WEB_IDLE_TIMEOUT_MS = "400";
  const store = await load();
  const id = `reapable-${process.pid}-1`;
  try {
    // ACP/CLI spawner: pi-web owns the process → E6 reaps it via dispose().
    const owned = govStub(id);
    owned.reapable = true;
    let disposed = 0;
    owned.dispose = async () => { disposed += 1; };
    store.putHandle(owned);
    await waitFor(() => !store.getHandle(id), { timeoutMs: 10000, label: "reapable handle reaped" });
    assert.equal(disposed, 1, "dispose ran (our own process, not a wrapper kill)");

    // Desktop / socket attachment: NOT ours to kill (E13 default false).
    const attached = govStub(`${id}-attach`);
    let attachDisposed = 0;
    attached.dispose = async () => { attachDisposed += 1; };
    store.putHandle(attached);
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.ok(store.getHandle(`${id}-attach`), "an attach handle survives the idle window");
    assert.equal(attachDisposed, 0, "never disposed");
  } finally {
    delete process.env.PI_WEB_IDLE_TIMEOUT_MS;
    resetStore();
  }
});

test("subscribeHandleStore fires on registration and removal (pending SSE wake signal)", async () => {
  const { putHandle, putHandleAt, removeHandle, subscribeHandleStore } = await load();
  const changes = [];
  const unsubscribe = subscribeHandleStore(() => changes.push("change"));
  try {
    putHandle(stub("store-watch-id"));
    assert.equal(changes.length, 1, "putHandle registers a handle → listeners wake");
    putHandleAt("/session/path/store-watch.jsonl", stub("store-watch-alias"));
    assert.equal(changes.length, 2, "alias registration wakes listeners too");
    removeHandle("store-watch-id");
    assert.equal(changes.length, 3, "removal wakes listeners (they re-check and keep waiting)");
    unsubscribe();
    putHandle(stub("store-watch-after-unsub"));
    assert.equal(changes.length, 3, "unsubscribed listeners stop receiving changes");
    removeHandle("store-watch-after-unsub");
  } finally {
    unsubscribe();
    resetStore();
  }
});

test("getHandleSessionInfos: one canonical row per session for the double-prefixed alias", async () => {
  const { putHandle, putHandleAt, getHandleSessionInfos } = await load();
  try {
    // Legacy state: the real handle is keyed canonically, with a redundant
    // repeated-prefix alias left behind by an older registration.
    const h = stub("qodercn:sess_canon");
    putHandle(h);
    putHandleAt("qodercn:qodercn:sess_canon", h);

    const rows = getHandleSessionInfos().filter((r) => r.id.includes("sess_canon"));
    assert.equal(rows.length, 1, "one row per backend session, not one per spelling");
    assert.equal(rows[0].id, "qodercn:sess_canon");
  } finally {
    resetStore();
  }
});

test("getHandleSessionInfos: an alias-only key still yields the canonical row id", async () => {
  const { putHandleAt, getHandleSessionInfos } = await load();
  try {
    const h = stub("qodercn:sess_alias");
    putHandleAt("qodercn:qodercn:sess_alias", h); // only the stale spelling is registered

    const rows = getHandleSessionInfos().filter((r) => r.id.includes("sess_alias"));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "qodercn:sess_alias", "the sidebar row must carry the openable canonical id");
  } finally {
    resetStore();
  }
});

test("getHandleSessionInfos: twin handles for the same backend session collapse into one row", async () => {
  const { putHandle, getHandleSessionInfos } = await load();
  try {
    // Two live handle objects for one session (twin bug class): the row must not
    // appear twice — the stale spelling would reach the prompt route.
    putHandle(stub("qodercn:sess_twin"));
    putHandle(stub("qodercn:qodercn:sess_twin"));

    const rows = getHandleSessionInfos().filter((r) => r.id.includes("sess_twin"));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "qodercn:sess_twin");
  } finally {
    resetStore();
  }
});

test("an observed backend run intent keeps a non-running handle in the sidebar running set", async () => {
  const { putHandle, getRunningHandleIds, setHandleRunIntent } = await load();
  try {
    const h = stub("retry-sess", { running: false });
    putHandle(h);
    assert.ok(!getRunningHandleIds().includes("retry-sess"));

    setHandleRunIntent(h, true);
    assert.ok(
      getRunningHandleIds().includes("retry-sess"),
      "agent_start → agent_settled is real running evidence even if the backend flag cleared early",
    );

    setHandleRunIntent(h, false);
    assert.ok(!getRunningHandleIds().includes("retry-sess"), "settled closes it; no sticky fake running");
  } finally {
    resetStore();
  }
});

test("the run-intent window renews while a transcript tool call is still in flight", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pi-handle-run-intent-"));
  const file = join(dir, "session.jsonl");
  const previous = process.env.PI_WEB_RUN_INTENT_MAX_MS;
  process.env.PI_WEB_RUN_INTENT_MAX_MS = "40";
  const { putHandle, setHandleRunIntent, isHandleRunIntentActive } = await load();
  try {
    const h = stub("long-silent-tool");
    putHandle(h);
    await writeFile(file, JSON.stringify({
      type: "message",
      message: { role: "assistant", stopReason: "toolUse", timestamp: Date.now(), content: [{ type: "toolCall", id: "c1", name: "bash" }] },
    }) + "\n");
    setHandleRunIntent(h, true, { sessionFile: file });
    // Well past the (test-sized) window: a silent tool must keep the run alive instead of
    // being declared settled — the 30-minute default used to clear a 45-minute CI wait.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(isHandleRunIntentActive(h), true, "renewed while the tool is in flight");

    await writeFile(file, JSON.stringify({
      type: "message",
      message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "done" }] },
    }) + "\n");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(isHandleRunIntentActive(h), false, "once the result lands the window may expire");
  } finally {
    if (previous === undefined) delete process.env.PI_WEB_RUN_INTENT_MAX_MS;
    else process.env.PI_WEB_RUN_INTENT_MAX_MS = previous;
    await rm(dir, { recursive: true, force: true });
    resetStore();
  }
});

test("a dead handle's run intent is cleared instead of renewing on a dangling transcript call", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pi-handle-dead-intent-"));
  const file = join(dir, "session.jsonl");
  const previous = process.env.PI_WEB_RUN_INTENT_MAX_MS;
  process.env.PI_WEB_RUN_INTENT_MAX_MS = "40";
  const { setHandleRunIntent, isHandleRunIntentActive } = await load();
  try {
    await writeFile(file, JSON.stringify({
      type: "message",
      message: { role: "assistant", stopReason: "toolUse", timestamp: Date.now() - 60_000, content: [{ type: "toolCall", id: "c1", name: "bash" }] },
    }) + "\n");
    const h = stub("crashed-tool", { alive: false });
    setHandleRunIntent(h, true, { sessionFile: file });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(isHandleRunIntentActive(h), false, "a dead handle is never renewed");
  } finally {
    if (previous === undefined) delete process.env.PI_WEB_RUN_INTENT_MAX_MS;
    else process.env.PI_WEB_RUN_INTENT_MAX_MS = previous;
    await rm(dir, { recursive: true, force: true });
    resetStore();
  }
});
