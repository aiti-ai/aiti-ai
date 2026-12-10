import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
});

const SESSION_ID = "11111111-2222-3333-4444-555555555555";

function makeFakeHandle({ id, sessionFile, liveQueue }) {
  return {
    id,
    source: "test",
    capabilities: {
      steer: false, followUp: false, getMessages: false, contextUsage: false,
      setModel: false, setThinkingLevel: false, fork: false, renameSession: false,
      compact: false, executeBash: false, listTools: false, setActiveTools: false,
      navigateTree: false, deleteSession: false, getCommands: false,
    },
    prompt: async () => ({}),
    abort: async () => {},
    subscribe: () => () => {},
    dispose: async () => {},
    alive: () => true,
    isRunning: () => false,
    getModel: () => ({ id: "m1", provider: "p1" }),
    getSessionFile: () => sessionFile,
    queueManage: async ({ action }) => {
      if (action !== "list") return { steering: [], followUp: [] };
      return { steering: [...liveQueue.steering], followUp: [...liveQueue.followUp] };
    },
  };
}

test("recovery never offers the live queue mirror; only entries the backend no longer holds", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-queue-recovery-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousDataDir = process.env.PI_WEB_DATA_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_WEB_DATA_DIR = join(dir, "web-data");
  t.after(async () => {
    const { removeHandle } = await jiti.import("@/lib/session/index.ts");
    try { removeHandle(sessionFile); } catch { /* already gone */ }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousDataDir === undefined) delete process.env.PI_WEB_DATA_DIR;
    else process.env.PI_WEB_DATA_DIR = previousDataDir;
    await rm(dir, { recursive: true, force: true });
  });

  const cwd = join(dir, "project");
  await mkdir(cwd);
  const sessionFile = join(dir, `2026-12-10T00-00-00-000Z_${SESSION_ID}.jsonl`);
  await writeFile(
    sessionFile,
    `${JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: new Date().toISOString(), cwd })}\n`,
  );
  // The sidecar mirrors the live queue, exactly like the wrapper / handle adapter writes it.
  await writeFile(
    `${sessionFile}.queue.json`,
    JSON.stringify({
      version: 2,
      entries: [
        { id: "live-1", kind: "followUp", text: "继续测试", queuedAt: 1 },
        { id: "orphan-1", kind: "followUp", text: "一条真正丢失的消息", queuedAt: 2 },
      ],
      trash: [],
    }),
  );

  const { cacheSessionPath } = await jiti.import("@/lib/session-reader.ts");
  const { putHandleAt } = await jiti.import("@/lib/session/index.ts");
  const { GET } = await jiti.import("../app/api/sessions/[id]/queue-recovery/route.ts");
  cacheSessionPath(SESSION_ID, sessionFile);

  const read = async () => {
    const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ id: SESSION_ID }) });
    assert.equal(response.status, 200);
    return (await response.json()).items;
  };

  // Live backend (resolved through attachIfBridged, not the handle store): the mirrored
  // live entry is subtracted, so only the orphaned entry is offered for recovery.
  putHandleAt(sessionFile, makeFakeHandle({ id: SESSION_ID, sessionFile, liveQueue: { steering: [], followUp: ["继续测试"] } }));
  assert.deepEqual((await read()).map((item) => item.text), ["一条真正丢失的消息"]);

  // A backend without queueManage cannot prove its queue is empty: answer empty rather
  // than resurrecting the sidecar mirror as a recovery dialog.
  const { removeHandle } = await jiti.import("@/lib/session/index.ts");
  removeHandle(sessionFile);
  const noQueue = makeFakeHandle({ id: SESSION_ID, sessionFile, liveQueue: { steering: [], followUp: [] } });
  delete noQueue.queueManage;
  putHandleAt(sessionFile, noQueue);
  assert.deepEqual(await read(), []);

  // Cold session (no live owner): the sidecar is the only trace left and becomes recovery.
  removeHandle(sessionFile);
  assert.deepEqual((await read()).map((item) => item.text), ["继续测试", "一条真正丢失的消息"]);
});