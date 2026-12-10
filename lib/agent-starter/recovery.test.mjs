import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_AGENT_STARTER_DIR = mkdtempSync(join(tmpdir(), "pi-starter-recovery-"));
process.env.PI_AGENT_STARTER_RUNNER = "plain";

const { LinuxMacWrapperStarter } = await import("./wrapper.ts");
const { registerExtensionProvider, unregisterExtensionProviders } = await import("../session/providers.ts");
const { attachIfBridged, openExternalSession, createSessionHandle, resolveDetachedSession } = await import("../session/index.ts");
const { getHandle } = await import("../session/handle-store.ts");

const FAKE_AGENT = join(import.meta.dirname, "fixtures", "fake-agent.mjs");
const starter = new LinuxMacWrapperStarter({ runner: "plain", runnerEnv: {}, nodePath: process.execPath });

function fakeHandle(id, attached) {
  const listeners = new Set();
  return {
    id,
    source: "fake/spawn",
    capabilities: {},
    cwd: "/tmp",
    attached,
    prompt: async () => {},
    abort: async () => {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: async () => {},
    alive: () => true,
    isRunning: () => false,
    getModel: () => undefined,
  };
}

/** Register a detachable provider that records the adopted child. */
function registerProvider({ agentKey = "pi", detachable = true, adopt = true } = {}) {
  const calls = [];
  const key = registerExtensionProvider("fake", {
    type: "spawn",
    label: "fake spawn",
    agentKey,
    detachable,
    maxCapabilities: {},
    async createSession(options) {
      calls.push(options);
      if (options.attached && !adopt) throw new Error("cannot adopt");
      return fakeHandle(options.sessionId ?? "fake", options.attached);
    },
  });
  return { key, calls, cleanup: () => unregisterExtensionProviders("fake") };
}

async function spawnWrapperSession(sessionId, { agentKey = "pi", owner = "fake/spawn" } = {}) {
  const child = await starter.spawn(process.execPath, [FAKE_AGENT], {
    env: process.env,
    sessionId,
    agentKey,
    owner,
    cwd: "/tmp",
  });
  await new Promise((resolve) => {
    child.stdout.once("data", resolve);
  });
  child.release();
  const dir = mkdtempSync(join(tmpdir(), "pi-starter-file-"));
  const sessionFile = join(dir, `2099-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sessionId }) + "\n");
  return sessionFile;
}

test("attachIfBridged adopts a wrapper-hosted agent through the owning provider", async () => {
  const provider = registerProvider();
  const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
  const sessionFile = await spawnWrapperSession(sessionId);
  try {
    const bridged = await attachIfBridged(sessionFile);
    assert.ok(bridged, "a live wrapper session must yield an attach adapter");
    assert.equal(provider.calls.length, 1);
    const adopted = provider.calls[0];
    assert.equal(adopted.sessionId, sessionId);
    assert.equal(adopted.attached.sessionId, sessionId);
    assert.equal(adopted.attached.agentKey, "pi");
    assert.equal(adopted.attached.child.detachable, true, "facade child must be the wrapper one");
    assert.equal(typeof adopted.attached.child.pid, "number");
    // Handle store: reachable by uuid. A detachable spawn handle deliberately takes no
    // file-path key (lib/session/index.ts attachIfBridgedUncached): that key belongs to
    // bridge-held attach handles, and shadowing the local file read would degrade
    // state/context to handle projections (synthesized ext-N ids, no capabilities).
    assert.ok(getHandle(sessionId), "handle registered by session id");
    assert.equal(getHandle(sessionFile), undefined, "a detachable spawn handle takes no file key");
  } finally {
    provider.cleanup();
    await starter.kill(sessionId);
  }
});

test("a second open reuses the attached handle (single writer, one attach)", async () => {
  const provider = registerProvider();
  const sessionId = "bbbbbbbb-1111-2222-3333-444444444444";
  const sessionFile = await spawnWrapperSession(sessionId);
  try {
    const first = await attachIfBridged(sessionFile);
    const second = await attachIfBridged(sessionFile);
    assert.ok(first && second);
    assert.equal(provider.calls.length, 1, "the live handle is reused, not reattached");
  } finally {
    provider.cleanup();
    await starter.kill(sessionId);
  }
});

test("no provider for the agent → BridgeOccupiedError (never open locally)", async () => {
  const sessionId = "cccccccc-1111-2222-3333-444444444444";
  const sessionFile = await spawnWrapperSession(sessionId);
  try {
    await assert.rejects(() => attachIfBridged(sessionFile), /no installed backend can drive/);
  } finally {
    await starter.kill(sessionId);
  }
});

test("a provider that cannot adopt leaves the session blocked instead of forking", async () => {
  const provider = registerProvider({ adopt: false });
  const sessionId = "dddddddd-1111-2222-3333-444444444444";
  const sessionFile = await spawnWrapperSession(sessionId);
  try {
    await assert.rejects(() => attachIfBridged(sessionFile), /no backend could adopt/);
    // The agent is still alive and hosted (we disconnected, we did not kill).
    assert.equal(await starter.holds(sessionId), true);
  } finally {
    provider.cleanup();
    await starter.kill(sessionId);
  }
});

test("a provider that did not opt in to detaching is never asked to adopt", async () => {
  const provider = registerProvider({ detachable: false });
  const sessionId = "eeeeeeee-1111-2222-3333-444444444444";
  const sessionFile = await spawnWrapperSession(sessionId);
  try {
    await assert.rejects(() => attachIfBridged(sessionFile), /no installed backend can drive/);
    assert.equal(provider.calls.length, 0);
  } finally {
    provider.cleanup();
    await starter.kill(sessionId);
  }
});

test("createSessionHandle and openExternalSession route an existing detached session to attach", async () => {
  const provider = registerProvider();
  const sessionId = "ffffffff-1111-2222-3333-444444444444";
  await spawnWrapperSession(sessionId);
  try {
    const viaHandle = await createSessionHandle({ providerType: "fake/spawn", sessionId });
    assert.equal(viaHandle.attached?.sessionId, sessionId);
    const viaComposite = await openExternalSession(`pi:${sessionId}`, { sessionId });
    assert.equal(viaComposite.id, sessionId);
    assert.ok(provider.calls.length >= 1);
    assert.equal(provider.calls[0].attached.sessionId, sessionId);
  } finally {
    provider.cleanup();
    await starter.kill(sessionId);
  }
});

// 2026-11-30 blank-history regression: resolveDetachedSession handed the COMPOSITE id
// it was addressed by straight to provider.createSession; the zcode revival failed its
// startsWith("sess_") gate, skipped the history seed and registered a double-prefixed
// handle ("zcode:zcode:sess_x") whose get_messages stayed empty forever.
test("detached attach hands providers the bare native id under any caller spelling", async () => {
  const calls = [];
  registerExtensionProvider("fake", {
    type: "spawn-native",
    label: "fake spawn native",
    agentKey: "fakeagent",
    detachable: true,
    maxCapabilities: {},
    async createSession(options) {
      calls.push(options);
      return fakeHandle(options.sessionId ?? "fake", options.attached);
    },
  });
  const sessionId = "aabbccdd-1111-2222-3333-444444444444";
  await spawnWrapperSession(sessionId, { agentKey: "fakeagent", owner: "fake/spawn-native" });
  try {
    const viaComposite = await resolveDetachedSession(`fakeagent:${sessionId}`);
    assert.ok(viaComposite, "composite spelling attaches");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, sessionId, "provider receives the native id, not the composite");
    assert.equal(calls[0].attached.sessionId, sessionId);

    const viaDouble = await resolveDetachedSession(`fakeagent:fakeagent:${sessionId}`);
    assert.ok(viaDouble, "double-prefixed spelling resolves");
    assert.equal(calls.length, 1, "live handle reuse: no re-attach under another spelling");

    const viaNative = await resolveDetachedSession(sessionId);
    assert.ok(viaNative, "native spelling resolves");
    assert.equal(calls.length, 1);
  } finally {
    unregisterExtensionProviders("fake");
    await starter.kill(sessionId);
  }
});

test("concurrent attach flights for different spellings dedupe to one adoption", async () => {
  const calls = [];
  registerExtensionProvider("fake", {
    type: "spawn-dedupe",
    label: "fake spawn dedupe",
    agentKey: "fakeagent",
    detachable: true,
    maxCapabilities: {},
    async createSession(options) {
      calls.push(options);
      await new Promise((resolve) => setTimeout(resolve, 120)); // widen the race window
      return fakeHandle(options.sessionId ?? "fake", options.attached);
    },
  });
  const sessionId = "bbccddee-1111-2222-3333-444444444444";
  await spawnWrapperSession(sessionId, { agentKey: "fakeagent", owner: "fake/spawn-dedupe" });
  try {
    const [a, b] = await Promise.all([
      resolveDetachedSession(`fakeagent:${sessionId}`),
      resolveDetachedSession(sessionId),
    ]);
    assert.ok(a && b, "both spellings resolve");
    assert.equal(calls.length, 1, "one adoption despite concurrent spellings (in-flight dedupe by native id)");
  } finally {
    unregisterExtensionProviders("fake");
    await starter.kill(sessionId);
  }
});
