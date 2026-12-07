/**
 * ui-bridge-wire.test — the dedicated UI socket of PiSpawnHandle (rpc-ui-bridge
 * transport): frame → event stream + ack, answer methods → socket + closeout.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { connect } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { installRpcUiBridge, activate as activateUiLayer, deactivate as deactivateUiLayer, __test, REQ_CHANNEL, RES_CHANNEL, CLAIM_CHANNEL } from "../../pi-plugins/pi-rpc-ui-bridge/src/rpc-ui-bridge.ts";
import { PiSpawnHandle, createHandleForTest, PI_SPEC } from "./pi-handle.ts";

function fakeChild() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const listeners = new Map();
  return {
    stdout,
    stderr,
    stdin,
    exitCode: null,
    kill: () => true,
    once: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    emit: (ev, ...args) => {
      for (const fn of listeners.get(ev) ?? []) fn(...args);
    },
    _listeners: listeners,
  };
}

async function later(ms = 30) {
  await new Promise((r) => setTimeout(r, ms));
}

/** Connect a mock UI layer; returns {client, received(frames), cues, nextLine(promise)}. */
async function connectUiLayer(path) {
  const client = connect(path);
  await new Promise((resolve, reject) => {
    client.once("connect", resolve);
    client.once("error", reject);
  });
  const received = [];
  /** Replay cues (ui_replay_open) are the server's hello, not an answer: kept apart. */
  const cues = [];
  const waiters = [];
  let buf = "";
  client.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const parsed = JSON.parse(line);
      if (parsed.type === "ui_replay_open") {
        cues.push(parsed);
        continue;
      }
      const w = waiters.shift();
      if (w) w(parsed);
      else received.push(parsed);
    }
  });
  return {
    client,
    received,
    cues,
    send(obj) {
      client.write(JSON.stringify(obj) + "\n");
    },
    nextLine() {
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

test("ui socket: a (re)connected child is asked to replay its open cards", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-ui-replay-cue", child);
  const dir = mkdtempSync(join(tmpdir(), "aiti-ui-bridge-test-"));
  const path = join(dir, "ui.sock");
  h.attachUiBridgeServer(path);
  const ui = await connectUiLayer(path);
  await later();
  // The child's reconnect after a pi-web restart lands on the new server: the cue is
  // what makes it re-send the frames the dead host relayed, so the page gets the card.
  assert.deepEqual(ui.cues, [{ type: "ui_replay_open" }]);
  await h.dispose();
});

test("ui socket: custom frame → event stream + accepted ack", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-ui-1", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  const dir = mkdtempSync(join(tmpdir(), "aiti-ui-bridge-test-"));
  const path = join(dir, "ui.sock");
  h.attachUiBridgeServer(path);
  const ui = await connectUiLayer(path);

  ui.send({ type: "extension_ui_request", id: "u1", method: "custom", lines: ["question?"] });
  const ack = await ui.nextLine();
  assert.equal(ack.id, "u1");
  assert.equal(ack.kind, "accepted");
  const emitted = events.find((e) => e.type === "extension_ui_request" && e.id === "u1");
  assert.ok(emitted, "frame reaches the session event stream");
  assert.deepEqual(emitted.lines, ["question?"]);

  // an answer that has no pending request resolves false (stale)
  assert.equal(await h.customUiResult("missing", {}), false);
  await h.dispose();
});

test("ui socket: customUiResult → socket result + close frame to every page", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-ui-2", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  const dir = mkdtempSync(join(tmpdir(), "aiti-ui-bridge-test-"));
  const path = join(dir, "ui.sock");
  h.attachUiBridgeServer(path);
  const ui = await connectUiLayer(path);

  ui.send({ type: "extension_ui_request", id: "u2", method: "custom", lines: ["q2"] });
  await ui.nextLine(); // ack

  const done = h.customUiResult("u2", { picked: "a" });
  const resultFrame = await ui.nextLine();
  assert.deepEqual(resultFrame, { id: "u2", kind: "result", value: { picked: "a" } });
  assert.equal(await done, true);

  const closed = events.find((e) => e.type === "extension_ui_request" && e.id === "u2" && e.closed === true);
  assert.ok(closed, "close frame reaches the event stream (every page drops the card)");

  // second answer for the same id is stale
  assert.equal(await h.customUiResult("u2", {}), false);
  await h.dispose();
});

test("ui socket: component-done close frame drops pending and reaches the stream", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-ui-3", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  const dir = mkdtempSync(join(tmpdir(), "aiti-ui-bridge-test-"));
  const path = join(dir, "ui.sock");
  h.attachUiBridgeServer(path);
  const ui = await connectUiLayer(path);

  ui.send({ type: "extension_ui_request", id: "u3", method: "custom", lines: ["q3"] });
  await ui.nextLine(); // ack
  ui.send({ type: "extension_ui_request", id: "u3", method: "custom", lines: [], closed: true });
  await later();
  const closed = events.find((e) => e.type === "extension_ui_request" && e.id === "u3" && e.closed === true);
  assert.ok(closed, "component-done close reaches the stream");
  assert.equal(await h.customUiResult("u3", {}), false); // pending dropped by the close

  await h.dispose();
});

test("ui socket: overflow evicts the oldest with a close frame", async () => {
  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-ui-4", child);
  const events = [];
  h.subscribe((e) => events.push(e));
  const dir = mkdtempSync(join(tmpdir(), "aiti-ui-bridge-test-"));
  const path = join(dir, "ui.sock");
  h.attachUiBridgeServer(path);
  const ui = await connectUiLayer(path);
  const ack = ui.nextLine();

  for (let i = 0; i < 65; i++) {
    ui.send({ type: "extension_ui_request", id: `u-old-${i}`, method: "custom", lines: [`q${i}`] });
    await ack; // serialized: each ack proves the frame was processed in order
  }
  await later();
  const evicted = events.find((e) => e.type === "extension_ui_request" && e.id === "u-old-0" && e.closed === true);
  assert.ok(evicted, "oldest pending custom is closed on overflow");
  assert.equal(await h.customUiResult("u-old-0", {}), false);

  await h.dispose();
});


// ── argument completions over the ui-bridge transport ──

function mockPiEvents() {
  const bus = new EventEmitter();
  const handlers = new Map();
  return {
    events: {
      emit: (ch, d) => bus.emit(ch, d),
      on: (ch, h) => { bus.on(ch, h); return () => bus.off(ch, h); },
    },
    on: (event, h) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(h);
      return () => {};
    },
    getAllTools: () => [],
    fire: (event, payload) => { for (const h of handlers.get(event) ?? []) h(payload); },
    bus,
  };
}

test("socket arg-completions: host asks, the layer answers from the captured runner", async () => {
  __test.resetForTest();
  const dir = mkdtempSync(join(tmpdir(), "aiti-ac-test-"));
  const sockPath = join(dir, "ui.sock");
  process.env.PI_RPC_UI_SOCKET = sockPath;
  const pi = mockPiEvents();
  installRpcUiBridge(pi);
  activateUiLayer("socket");

  const child = fakeChild();
  const h = createHandleForTest(PI_SPEC, "t-ac", child);
  h.subscribe(() => {});
  h.attachUiBridgeServer(sockPath);

  // The layer's socket client preconnects on activate (with retries against
  // the spawn race); give it a beat so the warm custom below rides the
  // established connection instead of racing the server's listen.
  await new Promise((r) => setTimeout(r, 500));
  const frames = [];
  h.subscribe((e) => frames.push(e));
  pi.fire("tool_execution_start", { toolCallId: "t-warm", toolName: "ask_user" });
  const ui = { mode: "rpc", theme: {}, notify: () => {}, custom: () => Promise.resolve("terminal-fallback") };
  const b = __test.amendBindings({ uiContext: ui, mode: "rpc" });
  const pending = b.uiContext.custom(() => {
    pi.events.emit(CLAIM_CHANNEL, { toolCallId: "t-warm" });
    return { render: () => ["warm"], dispose: () => {} };
  }, {});
  await new Promise((r) => setTimeout(r, 100));
  const frame = frames.find((e) => e.type === "extension_ui_request" && e.closed !== true);
  assert.ok(frame, "frame reached the host (connection up)");
  const done = h.customUiResult(frame.id, "ok");
  assert.equal(await pending, "ok");
  await done;

  const completions = [{ value: "list", label: "list", description: "List entries" }];
  const runnerStub = { getCommand: (name) => name === "vault" ? {
    getArgumentCompletions: (prefix) => prefix.startsWith("li") ? completions : null,
  } : undefined };
  const sessionLike = {
    extensionRunner: runnerStub,
    _extensionRunner: runnerStub,
    _applyExtensionBindings: () => {},
    _extensionCommands: new Map(),
    sessionManager: { getCwd: () => "/tmp", getSessionId: () => "t-ac" },
  };
  const { AgentSession: S } = await import("@earendil-works/pi-coding-agent");
  try {
    await S.prototype.bindExtensions.call(sessionLike, b);
  } catch {
    // the runner capture (what we test) already happened in the patched
    // wrapper before the original bind was invoked
  }

  const items = await h.getArgumentCompletions("vault", "li");
  assert.deepEqual(items, completions);
  const miss = await h.getArgumentCompletions("vault", "zz");
  assert.equal(miss, null);
  deactivateUiLayer();
  delete process.env.PI_RPC_UI_SOCKET;
  await h.dispose();
});
