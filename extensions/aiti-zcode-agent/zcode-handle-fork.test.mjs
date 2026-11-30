/**
 * aiti-zcode-agent handle-level fork behavior tests (edit-from-here / branch buttons, 2026-09-18)
 * —— Real ZcodeHandle + stub app-server child process: entryId positional id → turnIndex mapping,
 *    reset rebinding / non-reset pure fork / root rebuild / rejection while running. Zero network, zero real credentials.
 *
 * Run: node --test pi-web-ext/aiti-zcode-agent/zcode-handle-fork.test.mjs
 * (stub child processes must be reaped when each test ends — dispose in finally, otherwise node --test waits on child stdio forever)
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const ROOT = mkdtempSync(join(tmpdir(), "zcode-handle-fork-"));
process.env.EXT_MODEL_STATE_DIR = join(ROOT, "ext-model-state");

const LOG = join(tmpdir(), "zcode-hf-stub-log.jsonl");
const STUB = `
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const log = ${JSON.stringify(LOG)};
const rl = readline.createInterface({ input: process.stdin });
let nextServerId = 1;
let createCount = 0;
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rec = (o) => { if (log) appendFileSync(log, JSON.stringify(o) + "\\n"); };
let prefsAnswered = false;
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && msg.result !== undefined && typeof msg.id === "string" && msg.id.startsWith("server-")) {
    prefsAnswered = msg.result.nativeSearchEnhancementsEnabled === true;
    return;
  }
  if (typeof msg.method !== "string") return;
  rec({ method: msg.method, params: msg.params });
  switch (msg.method) {
    case "session/create": {
      write({ id: "server-" + nextServerId++, method: "session/requestRuntimePreferences", params: { sessionId: "sess_x", scope: "runtime-materialization" } });
      setTimeout(() => {
        if (!prefsAnswered) { write({ id: msg.id, error: { code: -32022, message: "no prefs" } }); return; }
        createCount += 1;
        write({ id: msg.id, result: { protocol: { name: "ZCode Protocol", version: 1 }, session: { sessionId: "sess_hf_" + createCount, status: "idle" }, projection: { contextWindow: 1000000 } } });
      }, 15);
      break;
    }
    case "session/resume": write({ id: msg.id, result: { record: {} } }); break;
    case "session/subscribe": write({ id: msg.id, result: { eventSeq: 0, events: [], sessionId: msg.params?.sessionId } }); break;
    case "session/stop":
      write({ id: msg.id, result: {} });
      setTimeout(() => write({ method: "session/event", params: { type: "turn.completed", payload: { resultType: "cancelled", tokenCount: 5, duration: 5 } } }), 30);
      break;
    case "session/fork": {
      if (msg.params?.target?.turnIndex === 999) {
        write({ id: msg.id, error: { code: -1, message: "Cannot fork while a prompt is running" } });
        break;
      }
      write({ id: msg.id, result: { forkedSessionId: "sess_forked_9", targetMessageId: "msg_t" + msg.params?.target?.turnIndex } });
      break;
    }
    case "session/send": {
      write({ id: msg.id, result: { accepted: true, sessionId: "sess_hf_1", stateRevision: 1 } });
      setTimeout(() => write({ method: "session/event", params: { type: "turn.completed", payload: { resultType: "success", tokenCount: 10, duration: 5 } } }), 80);
      break;
    }
    default: write({ id: msg.id, result: {} });
  }
});
`;

const stubDir = join(ROOT, "stub");
const stubPath = join(stubDir, "appserver-stub.mjs");
let registered;
const liveHandles = new Set();

test.before(async () => {
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(stubPath, STUB);
  try { rmSync(LOG); } catch { /* not exist */ }
  globalThis.__piWebExt = {
    featureValue: (_extId, fid) =>
      fid === "zcode.transport" ? "app-server"
      : fid === "zcode.runtimePath" ? stubPath
      : fid === "zcode.apiKeyOverride" ? "stub.key"
      : fid === "zcode.mode" ? "build"
      : fid === "zcode.model" ? "bigmodel/GLM-5.3"
      : fid === "zcode.autoDownload" ? false
      : "",
  };
  const m = await import("./index.ts");
  await m.default.server.startup({
    configDir: join(ROOT, "ext-data"),
    sessionProviders: { register: (p) => { registered = p; return "k"; } },
  });
  // Handle registration: the stub app-server exits only on stdin EOF; a mid-test failure skips
  // dispose() → the leftover child keeps inherited stdio and this file never exits, wedging the whole suite.
  const createSessionOrig = registered.createSession.bind(registered);
  registered.createSession = async (opts) => {
    const h = await createSessionOrig(opts);
    liveHandles.add(h);
    return h;
  };
});

test.after(async () => {
  for (const h of liveHandles) {
    try { await h.dispose(); } catch { /* already dead */ }
  }
  liveHandles.clear();
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* retry failure is harmless */ }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readLog() {
  await sleep(80);
  if (!existsSync(LOG)) return [];
  return readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Seed history: q1 a1 q2 a2 q3 (5 entries) — editing q3 branches at a2 (ext-3) → turnIndex 1 */
function seedTurnHistory(handle) {
  handle.seedHistory([
    { role: "user", text: "q1" },
    { role: "assistant", text: "a1" },
    { role: "user", text: "q2" },
    { role: "assistant", text: "a2" },
    { role: "user", text: "q3" },
  ]);
}

test("capabilities：app-server 通道 fork=true（编辑从此处/分支 按钮数据源）", async () => {
  const handle = await registered.createSession({ cwd: ROOT });
  try {
    assert.equal(handle.capabilities.fork, true);
    assert.equal(handle.capabilities.navigateTree, false);
    assert.equal(registered.maxCapabilities.fork, true);
  } finally {
    await handle.dispose();
  }
});

test("fork reset（编辑从此处）：分支点 ext-3 → turnIndex 1 + handle 换绑子会话", async () => {
  const handle = await registered.createSession({ cwd: ROOT });
  try {
    handle.setKnownSessionId("sess_seed_1"); // All Sessions revival semantics: real sid known before the first turn
    seedTurnHistory(handle);
    const r = await handle.fork("ext-3", { reset: true });
    assert.equal(r.cancelled, false);
    assert.equal(r.newSessionFile, "zcode:sess_forked_9");
    assert.equal(handle.id, "zcode:sess_forked_9", "handle rebound to the child session");
    const log = await readLog();
    const forkReq = log.filter((e) => e.method === "session/fork").pop();
    assert.deepEqual(forkReq.params.target, { kind: "turn", turnIndex: 1 }, "user count -1 = branch turn index");
    assert.equal(forkReq.params.sessionId, "sess_seed_1");
  } finally {
    await handle.dispose();
  }
});

test("fork 非 reset（分支按钮）：handle 不换绑，返回子会话复合 id", async () => {
  const handle = await registered.createSession({ cwd: ROOT });
  try {
    const beforeId = handle.id;
    handle.setKnownSessionId("sess_seed_1"); // fills only sessId (revival semantics); id unchanged
    seedTurnHistory(handle);
    const r = await handle.fork("ext-1", { reset: false });
    assert.equal(r.newSessionFile, "zcode:sess_forked_9");
    assert.equal(handle.id, beforeId, "pure fork leaves the current session untouched (no session_backend_ready)");
  } finally {
    await handle.dispose();
  }
});

test("fork 根重建（编辑首条消息）：entryId 空 → 丢通道清历史，下轮全新 create", async () => {
  const handle = await registered.createSession({ cwd: ROOT });
  try {
    await handle.prompt("第一轮");
    assert.ok(handle.id.startsWith("zcode:sess_"), "real sid present after the first turn");
    const r = await handle.fork("", { reset: true });
    assert.equal(r.cancelled, false);
    assert.deepEqual(await handle.getMessages(), [], "history cleared");
    await handle.prompt("编辑后的首条消息");
    const log = await readLog();
    assert.equal(log.filter((e) => e.method === "session/create").length, 2, "after root rebuild a fresh create runs (not resume)");
  } finally {
    await handle.dispose();
  }
});

test("fork 分支点解析失败：越界/非位置 id → 显式报错（不静默根重建、不动现状）", async () => {
  const handle = await registered.createSession({ cwd: ROOT });
  try {
    const beforeId = handle.id;
    handle.setKnownSessionId("sess_seed_1");
    seedTurnHistory(handle);
    await assert.rejects(() => handle.fork("ext-99", { reset: true }), /无法解析分支点位置/);
    await assert.rejects(() => handle.fork("pi-entry-xyz", { reset: true }), /无法解析分支点位置/);
    assert.equal(handle.id, beforeId, "failure does not rebind");
    assert.equal((await handle.getMessages()).length, 5, "failure leaves history untouched");
  } finally {
    await handle.dispose();
  }
});

test("fork 运行中拒绝：prompt 未收口时 fork 报人话错误", async () => {
  const handle = await registered.createSession({ cwd: ROOT });
  try {
    const p1 = handle.prompt("长轮");
    await sleep(30); // send accepted; turn.completed only arrives after 80ms
    await assert.rejects(() => handle.fork("ext-1", { reset: true }), /运行中不允许分叉/);
    await p1;
  } finally {
    await handle.dispose();
  }
});

test("seedHistory：thinking 落独立气泡条目，排在工具卡之前", async () => {
  const handle = await registered.createSession({ cwd: ROOT });
  try {
    handle.seedHistory([
      { role: "user", text: "q" },
      {
        role: "assistant",
        text: "🛠 ls",
        thinking: "先看目录",
        model: "bigmodel/GLM-5.3",
        provider: "zcode",
        tool: { callID: "c-think", name: "ls", input: {} },
      },
    ]);
    const msgs = await handle.getMessages();
    const thinkingIdx = msgs.findIndex((m) => m?.content?.[0]?.type === "thinking");
    assert.ok(thinkingIdx > 0, "thinking 条目在场");
    assert.deepEqual(msgs[thinkingIdx].content, [{ type: "thinking", thinking: "先看目录" }]);
    assert.equal(msgs[thinkingIdx].model, "bigmodel/GLM-5.3", "thinking 气泡带模型戳");
    const toolIdx = msgs.findIndex((m) => m?.content?.[0]?.type === "toolCall");
    assert.ok(toolIdx > thinkingIdx, "思考气泡排在工具卡之前（与实时流同序）");
  } finally {
    await handle.dispose();
  }
});
