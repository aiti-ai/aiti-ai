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

/**
 * Backend-lifetime rule (2026-12-12): a detached wrapper that was already running when an
 * entry was queued has held the queue continuously — nothing can have been lost, so the
 * stale sidecar snapshot is not recovery evidence regardless of whether the entry was
 * delivered meanwhile. Only entries queued BEFORE the current wrapper launched (the
 * previous child owned them and has died) stay recoverable.
 */
test("sidecar entries covered by the live wrapper's lifetime are not recovery evidence", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-queue-recovery-lt-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousDataDir = process.env.PI_WEB_DATA_DIR;
  const previousStarterDir = process.env.PI_AGENT_STARTER_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_WEB_DATA_DIR = join(dir, "web-data");
  const starterDir = join(dir, "agent-starter");
  process.env.PI_AGENT_STARTER_DIR = starterDir;
  t.after(async () => {
    const { removeHandle } = await jiti.import("@/lib/session/index.ts");
    try { removeHandle(sessionFile); } catch { /* already gone */ }
    for (const [name, value] of [["PI_CODING_AGENT_DIR", previousAgentDir], ["PI_WEB_DATA_DIR", previousDataDir], ["PI_AGENT_STARTER_DIR", previousStarterDir]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const cwd = join(dir, "project");
  await mkdir(cwd);
  const sessionFile = join(dir, `2026-12-10T00-00-00-000Z_${SESSION_ID}.jsonl`);
  await writeFile(
    sessionFile,
    `${JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: new Date().toISOString(), cwd })}\n`,
  );

  // Wrapper timeline: launched at T; one entry queued after (covered → dropped), one
  // before (the previous child owned it and died → kept as recovery evidence).
  const wrapperCreatedAt = 1_700_000_000_000;
  await writeFile(
    `${sessionFile}.queue.json`,
    JSON.stringify({
      version: 2,
      entries: [
        { id: "covered-1", kind: "followUp", text: "wrapper 活着时排的队", queuedAt: wrapperCreatedAt + 60_000 },
        { id: "orphan-1", kind: "followUp", text: "上一代进程入队的消息", queuedAt: wrapperCreatedAt - 60_000 },
      ],
      trash: [],
    }),
  );

  // A real listener so probeEndpoint answers "alive" (a bare connect+close probe).
  const net = await import("node:net");
  const socketPath = join(dir, "probe.sock");
  const server = net.createServer(() => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { entryPath } = await jiti.import("@/lib/agent-starter/registry.ts");
  const writeRegistryEntry = (createdAt) => {
    mkdirSync(join(starterDir, "registry"), { recursive: true });
    writeFileSync(entryPath(`pi-${SESSION_ID}`), JSON.stringify({
      sessionId: SESSION_ID,
      agentKey: "pi",
      key: `pi-${SESSION_ID}`,
      socket: socketPath,
      ready: join(dir, "probe.ready"),
      log: join(dir, "probe.log"),
      runner: "systemd-run",
      createdAt,
    }));
  };

  const { cacheSessionPath } = await jiti.import("@/lib/session-reader.ts");
  const { putHandleAt, removeHandle } = await jiti.import("@/lib/session/index.ts");
  const { GET } = await jiti.import("../app/api/sessions/[id]/queue-recovery/route.ts");
  cacheSessionPath(SESSION_ID, sessionFile);

  const read = async () => {
    const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ id: SESSION_ID }) });
    assert.equal(response.status, 200);
    return (await response.json()).items;
  };

  // Wrapper launched before the entry was queued and still alive: the queue never
  // crashed — the covered entry is dropped, the older one stays recoverable.
  writeRegistryEntry(wrapperCreatedAt);
  putHandleAt(sessionFile, makeFakeHandle({ id: SESSION_ID, sessionFile, liveQueue: { steering: [], followUp: [] } }));
  assert.deepEqual((await read()).map((item) => item.text), ["上一代进程入队的消息"]);

  // Relaunched AFTER both entries were queued (createdAt now covers neither → both
  // entries predate the current wrapper): the previous child died holding them, so
  // both stay recoverable — conservative, same as before this rule existed.
  writeRegistryEntry(wrapperCreatedAt + 120_000);
  assert.deepEqual((await read()).map((item) => item.text), ["wrapper 活着时排的队", "上一代进程入队的消息"]);

  // No registry entry at all (probe path never taken): unchanged behavior — every
  // sidecar entry is offered as before.
  rmSync(entryPath(`pi-${SESSION_ID}`));
  assert.deepEqual((await read()).map((item) => item.text), ["wrapper 活着时排的队", "上一代进程入队的消息"]);
});