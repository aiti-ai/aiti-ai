/**
 * Detached reattach must hand the backend the durable queue mirror's payloads.
 *
 * A reattached backend's queue mirror restarts empty and warm-up rebuilds it by
 * clear+re-inject; the RPC clear reports text only, so without the seed the
 * queued images are destroyed. The host reads them from the queue sidecar next
 * to the session file and passes them as attached.queueSeed.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const sessionIndex = await jiti.import("./index.ts");
const { registerProvider, removeProvider } = await jiti.import("./providers.ts");

const UUID = "11111111-2222-4333-8444-555555555555";
const IMG = { type: "image", data: "QUJD", mimeType: "image/png" };
const PROVIDER_TYPE = "queue-seed-test";

function fakeHandle(id) {
  return {
    id,
    source: PROVIDER_TYPE,
    cwd: "",
    capabilities: {},
    alive: () => true,
    isRunning: () => false,
    getModel: () => undefined,
    subscribe: () => () => {},
    dispose: async () => {},
  };
}

/** A live detached wrapper for UUID plus a detachable provider capturing createSession options. */
function install() {
  const previousStarters = globalThis.__agentStarters;
  globalThis.__agentStarters = {
    direct: { spawn: async () => { throw new Error("not used"); } },
    wrapper: {
      describe: (id) => (id === UUID ? { agentKey: "pi", cwd: "/tmp", providerType: PROVIDER_TYPE } : undefined),
      holds: async (id) => id === UUID,
      attach: async () => ({ release: () => {}, exitCode: null, on: () => {}, once: () => {} }),
    },
  };
  let seen;
  registerProvider({
    type: PROVIDER_TYPE,
    label: "queue seed test",
    agentKey: "pi",
    detachable: true,
    maxCapabilities: {},
    createSession: async (options) => {
      seen = options;
      return fakeHandle("queue-seed-handle");
    },
  });
  return {
    seen: () => seen,
    cleanup() {
      globalThis.__agentStarters = previousStarters;
      removeProvider(PROVIDER_TYPE);
      sessionIndex.removeHandle("queue-seed-handle");
    },
  };
}

function sidecar(file, entries) {
  writeFileSync(`${file}.queue.json`, JSON.stringify({ version: 2, entries, trash: [] }));
}

test("detached reattach seeds the backend with the sidecar's attachments (not the composer entry)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "detached-queue-seed-"));
  const file = join(dir, `2026-01-01T00-00-00-000Z_${UUID}.jsonl`);
  writeFileSync(file, "");
  sidecar(file, [
    { id: "a", kind: "followUp", text: "pic", images: [IMG], queuedAt: 1 },
    // The composer's cleared draft is input content, not a queued message.
    { id: "b", kind: "composer", text: "draft", images: [IMG], queuedAt: 2 },
  ]);
  const installed = install();
  try {
    const attached = await sessionIndex.attachIfBridged(file, { create: false });
    assert.ok(attached, "the live detached wrapper is adopted");
    assert.equal(installed.seen()?.attached?.sessionId, UUID, "the provider is handed the bare native id");
    assert.deepEqual(
      installed.seen()?.attached?.queueSeed,
      [{ kind: "followUp", text: "pic", images: [IMG] }],
      "image-bearing live entries ride along; composer entries do not",
    );
  } finally {
    installed.cleanup();
    sessionIndex.removeHandle(file);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reattach door that knows only the id still seeds (the file is resolved by id)", async () => {
  // resolveDetachedSession is called by the prompt POST and the attach route with
  // just an id: the seed must not depend on a caller-provided sessionFile.
  const agentDir = mkdtempSync(join(tmpdir(), "detached-queue-seed-agent-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const projectDir = join(agentDir, "sessions", "--tmp-seeded-project--");
  mkdirSync(projectDir, { recursive: true });
  const file = join(projectDir, `2026-01-01T00-00-00-000Z_${UUID}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: UUID, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" }) + "\n");
  sidecar(file, [{ id: "a", kind: "steer", text: "look", images: [IMG], queuedAt: 1 }]);
  const installed = install();
  try {
    const attached = await sessionIndex.resolveDetachedSession(UUID);
    assert.ok(attached, "the wrapper is adopted through the id-only door");
    assert.deepEqual(
      installed.seen()?.attached?.queueSeed,
      [{ kind: "steer", text: "look", images: [IMG] }],
      "the sidecar is found from the resolved session file",
    );
  } finally {
    installed.cleanup();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});
