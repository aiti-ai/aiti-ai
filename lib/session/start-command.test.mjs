import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// Sandbox the agent dir: the session file must live under a throwaway
// <agentDir>/sessions bucket, never inside the real ~/.pi store.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-start-command-agent-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { startSession } = await jiti.import("./start-command.ts");
const { registerProvider, removeProvider } = await jiti.import("./providers.ts");
const { removeHandle } = await jiti.import("./index.ts");

const PROVIDER_TYPE = "start-command-fake-owned";
const BROKEN_TYPE = "start-command-fake-broken";
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const PROJECT_DIR = "--tmp-start-command--";
const SESSION_FILE = join(testAgentDir, "sessions", PROJECT_DIR, `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`);

await mkdir(join(testAgentDir, "sessions", PROJECT_DIR), { recursive: true });
await writeFile(
  SESSION_FILE,
  `${JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" })}\n`,
);

/** Minimal live SessionHandle: enough for createSessionHandle / HandleSessionAdapter. */
function fakeHandle(id) {
  return {
    id,
    source: PROVIDER_TYPE,
    alive: () => true,
    isAlive: () => true,
    isRunning: () => false,
    getModel: () => ({ id: "fake-model", provider: "fake-provider" }),
    subscribe: () => () => {},
    send: async () => ({}),
    dispose: async () => {},
    capabilities: { prompt: true },
  };
}

function cleanup() {
  removeProvider(PROVIDER_TYPE);
  removeProvider(BROKEN_TYPE);
  removeHandle(SESSION_ID);
  removeHandle(SESSION_FILE);
}

test("start on a provider-claimed session resumes through the claiming provider", async () => {
  let createCalls = 0;
  registerProvider({
    type: PROVIDER_TYPE,
    label: "start-command fake",
    ownsFile: (file) => file === SESSION_FILE,
    async createSession() {
      createCalls += 1;
      return fakeHandle(SESSION_ID);
    },
  });
  try {
    // Regression pin (2026-11-30): a pi file spawned by aiti-pi-agent/spawn and then
    // idle-GC'd used to make POST /api/agent/<id> {type:"start"} fail with
    // BridgeOccupiedError ("claimed by backend …") because doStart went straight to
    // startRpcSession. The start path must hand the file back to its provider first.
    const result = await startSession(SESSION_ID);
    assert.equal(createCalls, 1, "the claiming provider must be asked to resume the session");
    assert.ok(result.state, `expected live state, got ${JSON.stringify(result)}`);
    assert.equal(result.state.sessionId, SESSION_ID);
    assert.equal(result.alreadyRunning, false);
    assert.deepEqual(result.model, { id: "fake-model", provider: "fake-provider" });
    assert.ok(result.capabilities, "capabilities must ride along from the provider handle");
  } finally {
    cleanup();
  }
});

test("start fails loud (never opens a local twin) when the claiming provider cannot resume", async () => {
  registerProvider({
    type: BROKEN_TYPE,
    label: "start-command fake (broken)",
    ownsFile: (file) => file === SESSION_FILE,
    async createSession() {
      throw new Error("backend unavailable");
    },
  });
  try {
    // Single-writer rule: a failed provider resume must surface the occupancy error
    // from the ownsFile master gate — never a silent in-process twin on the file.
    const result = await startSession(SESSION_ID).catch((e) => ({ reason: e instanceof Error ? e.message : String(e) }));
    assert.match(result.reason ?? "", /claimed by backend/);
    assert.equal(result.state ?? undefined, undefined);
  } finally {
    cleanup();
  }
});
