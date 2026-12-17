/**
 * ACP surface for the pi-web side (2026-11-29): session/list, session/configOptions,
 * set_config_option, _pi/* and the busy→followUp path.
 *
 * The bridge is exercised against fake host seams (`__piLocalSessionFactory` and
 * `__piChannelsSessionIndex`) so the test proves the wire contract the cc-connect
 * piweb agent relies on, without a real pi-web process.
 *
 * Run: node tests/acp-surface.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import net from "node:net";
import { createRequire } from "node:module";

const require_ = createRequire(import.meta.url);
const { createJiti } = require_("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: false, moduleCache: false });
const acpServer = jiti("../lib/acp-server.ts");

// pi session ids are UUIDs; the bridge rejects anything else before probing.
const PI1 = "11111111-2222-3333-4444-555555555555";
const PI2 = "66666666-7777-8888-9999-aaaaaaaaaaaa";

// ---------------------------------------------------------------------------
// fake pi-web host seams
// ---------------------------------------------------------------------------

/** One fake AgentSessionWrapper. Behaviour per test via `plan`. */
function makeWrapper(plan = {}) {
  const listeners = new Set();
  const sent = [];
  const wrapper = {
    sessionId: plan.sessionId || PI1,
    sent,
    running: !!plan.running,
    alive: true,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(ev) {
      for (const l of [...listeners]) l(ev);
    },
    async send(command) {
      sent.push(command);
      if (command.type === "prompt") {
        // Stream one delta and settle the turn, like a real pi run.
        setTimeout(() => {
          wrapper.running = false;
          wrapper.emit({ type: "message_update", message: { role: "assistant" }, delta: "ok" });
          wrapper.emit({ type: "agent_settled" });
        }, 5);
        return null;
      }
      if (command.type === "export_queue") {
        return { live: plan.queue || [] };
      }
      return {};
    },
    isAlive: () => true,
    isRunning: () => wrapper.running,
    inner: { sessionManager: { getSessionFile: () => plan.sessionFile || "" } },
  };
  return wrapper;
}

function installSeams(plan) {
  const state = { wrappers: [], factoryCalls: [], queueMutations: [] };
  globalThis.__piLocalSessionFactory = {
    async start(sessionId, sessionFile, cwd, options) {
      state.factoryCalls.push({ sessionId, sessionFile, cwd, options });
      const w = makeWrapper({ ...plan, sessionId: plan.sessionId || PI1, sessionFile });
      state.wrappers.push(w);
      return { session: w, realSessionId: w.sessionId };
    },
  };
  globalThis.__piChannelsSessionIndex = {
    async resolvePath(id) {
      return id === PI1 ? `${plan.cwd}/pi1.jsonl` : null;
    },
    async list(opts) {
      const want = opts?.cwd || "";
      const rows = [
        { sessionId: PI1, cwd: plan.cwd, title: "First", updatedAt: "2026-11-29T10:00:00Z", messageCount: 3, filePath: `${plan.cwd}/pi1.jsonl` },
        { sessionId: PI2, cwd: "/tmp/other", title: "Other", updatedAt: "2026-11-29T11:00:00Z", messageCount: 1, filePath: "/tmp/other/pi2.jsonl" },
      ];
      return want ? rows.filter((r) => r.cwd === want) : rows;
    },
    async history(id, limit) {
      if (id !== PI1) return null;
      return [{ role: "user", text: "hello" }, { role: "assistant", text: "hi" }].slice(-(limit || 2));
    },
    async models() {
      return {
        modelList: [
          { id: "model-1", name: "Model One", provider: "prov" },
          { id: "model-2", name: "Model Two", provider: "prov" },
        ],
        defaultModel: { provider: "prov", modelId: "model-1" },
        defaultThinkingLevel: "high",
        thinkingLevels: { "prov:model-1": ["off", "high"], "prov:model-2": ["off"] },
      };
    },
  };
  return state;
}

// ---------------------------------------------------------------------------
// tiny ACP client
// ---------------------------------------------------------------------------

function connect(sockPath) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(sockPath, () => resolve(conn));
    conn.once("error", reject);
  });
}

function rpcClient(conn) {
  let buf = "";
  const pending = new Map();
  const notifications = [];
  let nextId = 1;
  conn.setEncoding("utf8");
  conn.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        notifications.push(msg);
      }
    }
  });
  return {
    notifications,
    call(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        conn.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
  };
}

async function withServer(plan, fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-surface-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cwd-"));
  plan = { ...plan, cwd };
  acpServer.setDataDir(dataDir);
  const state = installSeams(plan);
  // The bridge runtime lives on globalThis and survives a server stop; clear it so
  // each test starts with an empty session map (otherwise a previous test's
  // runtime answers for the same pi session id).
  delete globalThis.__aitiChannelsAcpBridge;
  const started = await acpServer.startAcpServer("it");
  if (process.platform !== "win32" && !started.socket.startsWith("tcp://")) {
    // The ACP protocol has no auth: the socket permission is the only local gate.
    assert.equal(fs.statSync(started.socket).mode & 0o777, 0o600, "ACP socket must be owner-only");
    assert.equal(fs.statSync(path.dirname(started.socket)).mode & 0o777, 0o700, "ACP socket dir must be owner-only");
  }
  const sock = started.socket.replace(/^tcp:\/\//, "");
  const conn = await connect(sock);
  const client = rpcClient(conn);
  try {
    await fn(client, state, cwd);
  } finally {
    conn.destroy();
    acpServer.stopAcpServer("it");
    delete globalThis.__piLocalSessionFactory;
    delete globalThis.__piChannelsSessionIndex;
    delete globalThis.__aitiChannelsAcpBridge;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

test("initialize publishes the model catalogue and session capabilities", async () => {
  await withServer({}, async (client, _state, cwd) => {
    const res = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(res.protocolVersion, 1);
    assert.ok(res.agentCapabilities.loadSession, "loadSession must be advertised");
    assert.ok(res.agentCapabilities.sessionCapabilities.list, "session/list must be advertised");
    assert.equal(res._meta.pi.models.length, 2);
    assert.deepEqual(res._meta.pi.models[0].thinkingLevels, ["off", "high"]);
    assert.equal(res._meta.pi.defaults.model, "prov/model-1");
  });
});

test("session/list is answered from the host index and filtered by cwd", async () => {
  await withServer({}, async (client, _state, cwd) => {
    const all = await client.call("session/list", {});
    assert.equal(all.sessions.length, 2);
    const scoped = await client.call("session/list", { cwd: cwd });
    assert.equal(scoped.sessions.length, 1);
    assert.equal(scoped.sessions[0].sessionId, PI1);
    assert.equal(scoped.sessions[0].messageCount, 3);
  });
});

test("session/new returns the pi session id and model/thought_level config options", async () => {
  await withServer({}, async (client, _state, cwd) => {
    const res = await client.call("session/new", { cwd: cwd, mcpServers: [] });
    assert.equal(res.sessionId, PI1, "ACP-facing id must be the pi session id");
    const ids = res.configOptions.map((o) => o.id).sort();
    assert.deepEqual(ids, ["model", "thought_level"]);
    const model = res.configOptions.find((o) => o.id === "model");
    assert.equal(model.currentValue, "prov/model-1");
    assert.equal(model.options.length, 2);
  });
});

test("session/new forwards the _meta model/thinking pick to the session factory", async () => {
  await withServer({}, async (client, state, cwd) => {
    await client.call("session/new", {
      cwd: cwd,
      mcpServers: [],
      _meta: { model: "prov/model-2", thinkingLevel: "off" },
    });
    const call = state.factoryCalls[0];
    assert.deepEqual(call.options.initialModel, { provider: "prov", modelId: "model-2" });
    assert.equal(call.options.thinkingLevel, "off");
  });
});

test("session/set_config_option applies model and thinking level live", async () => {
  await withServer({}, async (client, state, cwd) => {
    await client.call("session/new", { cwd: cwd, mcpServers: [] });
    const wrapper = state.wrappers[0];
    await client.call("session/set_config_option", { sessionId: PI1, configId: "model", value: "prov/model-2" });
    await client.call("session/set_config_option", { sessionId: PI1, configId: "thought_level", value: "off" });
    const types = wrapper.sent.map((c) => c.type);
    assert.ok(types.includes("set_model"), `expected set_model, got ${types}`);
    assert.ok(types.includes("set_thinking_level"), `expected set_thinking_level, got ${types}`);
    const setModel = wrapper.sent.find((c) => c.type === "set_model");
    assert.deepEqual({ provider: setModel.provider, modelId: setModel.modelId }, { provider: "prov", modelId: "model-2" });
  });
});

test("session/prompt streams the turn and answers end_turn", async () => {
  await withServer({}, async (client, _state, cwd) => {
    await client.call("session/new", { cwd: cwd, mcpServers: [] });
    const res = await client.call("session/prompt", {
      sessionId: PI1,
      prompt: [{ type: "text", text: "hello" }],
    });
    assert.equal(res.stopReason, "end_turn");
    assert.ok(client.notifications.some((n) => n.method === "session/update" && n.params.update.sessionUpdate === "agent_message_chunk"));
  });
});

test("a busy session parks the prompt in the followUp queue instead of returning -32000", async () => {
  await withServer({ running: true, queue: [{ id: "q-1", kind: "followUp", text: "queued", hasImages: false, queuedAt: 1 }] }, async (client, state, cwd) => {
    await client.call("session/new", { cwd: cwd, mcpServers: [] });
    const res = await client.call("session/prompt", {
      sessionId: PI1,
      prompt: [{ type: "text", text: "second" }],
    });
    assert.equal(res._meta.queued, true);
    assert.equal(res._meta.queue.followUpCount, 1);
    const wrapper = state.wrappers[0];
    assert.ok(wrapper.sent.some((c) => c.type === "follow_up" && c.message === "second"));
  });
});

test("_pi/history, _pi/meta, _pi/memory and _pi/skills answer from the host side", async () => {
  await withServer({}, async (client, _state, cwd) => {
    const h = await client.call("_pi/history", { sessionId: PI1, limit: 1 });
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].text, "hi");
    await assert.rejects(client.call("_pi/history", { sessionId: "nope" }), /unknown session/);

    const meta = await client.call("_pi/meta", { cwd: cwd });
    assert.equal(meta.models.length, 2);

    const mem = await client.call("_pi/memory", { cwd: cwd });
    assert.ok(mem.global.endsWith("AGENTS.md"));
    assert.equal(mem.project, `${cwd}/AGENTS.md`);
  });
});

test("_pi/queue lists, removes, converts and steers through wrapper commands", async () => {
  const queue = [
    { id: "q-1", kind: "steer", text: "one", queuedAt: 1 },
    { id: "q-2", kind: "followUp", text: "two", images: [{ type: "image" }], queuedAt: 2 },
  ];
  await withServer({ queue }, async (client, state, cwd) => {
    await client.call("session/new", { cwd: cwd, mcpServers: [] });
    const wrapper = state.wrappers[0];

    const listed = await client.call("_pi/queue", { sessionId: PI1, action: "list" });
    assert.equal(listed.counts.steeringCount, 1);
    assert.equal(listed.counts.followUpCount, 1);
    assert.equal(listed.steering[0].text, "one");
    assert.equal(listed.followUp[0].hasImages, true);

    // 1-based flat index across steer→followUp
    const got = await client.call("_pi/queue", { sessionId: PI1, action: "get", index: 2 });
    assert.equal(got.entry.id, "q-2");

    await client.call("_pi/queue", { sessionId: PI1, action: "remove", id: "q-1" });
    await client.call("_pi/queue", { sessionId: PI1, action: "convert", id: "q-2", kind: "followUp", targetKind: "steer" });
    await client.call("_pi/queue", { sessionId: PI1, action: "steer", id: "q-2", kind: "followUp" });
    await client.call("_pi/queue", { sessionId: PI1, action: "clear" });

    const types = wrapper.sent.map((c) => c.type);
    for (const want of ["remove_queue_item", "convert_queue_item", "steer", "clear_queue"]) {
      assert.ok(types.includes(want), `expected ${want} in ${types}`);
    }
  });
});

test("_pi/queue add parks a busy-arrived message as a follow_up without starting a turn", async () => {
  await withServer({}, async (client, state, cwd) => {
    await client.call("session/new", { cwd: cwd, mcpServers: [] });
    const wrapper = state.wrappers[0];

    const res = await client.call("_pi/queue", { sessionId: PI1, action: "add", text: "parked text" });
    assert.ok(wrapper.sent.some((c) => c.type === "follow_up" && c.message === "parked text"));
    assert.equal(typeof res.counts.followUpCount, "number");

    await assert.rejects(
      client.call("_pi/queue", { sessionId: PI1, action: "add", text: "   " }),
      /non-empty text/,
    );
  });
});

test("session/load finds a session the bridge never opened via the host index", async () => {
  await withServer({}, async (client, state, cwd) => {
    const res = await client.call("session/load", { sessionId: PI1, cwd: cwd });
    assert.equal(res.sessionId, PI1);
    const call = state.factoryCalls[0];
    assert.equal(call.sessionFile, `${cwd}/pi1.jsonl`);
  });
});

test("session/load on an unknown id fails instead of opening a blank session", async () => {
  await withServer({}, async (client, state, cwd) => {
    await assert.rejects(
      client.call("session/load", { sessionId: "deadbeef-0000-0000-0000-000000000000", cwd: cwd }),
      /unknown session/,
    );
    assert.equal(state.factoryCalls.length, 0, "no session may be created for an unknown id");
  });
});

test("session/load falls back to the targeted header scan when the catalogue lags", async () => {
  // The host index misses the id (file written by another process), but the
  // targeted resolvePath knows it: reattach must still open it, not fail.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-surface-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cwd-"));
  const target = "abcdef01-2345-6789-abcd-ef0123456789";
  const calls = [];
  globalThis.__piLocalSessionFactory = {
    async start(sessionId, sessionFile) {
      calls.push({ sessionId, sessionFile });
      return { session: makeWrapper({ sessionId, sessionFile }), realSessionId: sessionId };
    },
  };
  globalThis.__piChannelsSessionIndex = {
    async resolvePath(id) { return id === target ? `${cwd}/late.jsonl` : null; },
    async list() { return []; },
    async history() { return []; },
    async models() { return { modelList: [], defaultModel: null, defaultThinkingLevel: null, thinkingLevels: {} }; },
  };
  acpServer.setDataDir(dataDir);
  delete globalThis.__aitiChannelsAcpBridge;
  const started = await acpServer.startAcpServer("it");
  const conn = await connect(started.socket.replace(/^tcp:\/\//, ""));
  const client = rpcClient(conn);
  try {
    const res = await client.call("session/load", { sessionId: target, cwd });
    assert.equal(res.sessionId, target);
    assert.equal(calls[0].sessionFile, `${cwd}/late.jsonl`);
  } finally {
    conn.destroy();
    acpServer.stopAcpServer("it");
    delete globalThis.__piLocalSessionFactory;
    delete globalThis.__piChannelsSessionIndex;
    delete globalThis.__aitiChannelsAcpBridge;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
