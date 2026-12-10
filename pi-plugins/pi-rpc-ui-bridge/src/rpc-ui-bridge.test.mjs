// rpc-ui-bridge core tests: bind guards, the ack/fallback protocol, the
// channel round-trip, and claim association. No real pi process — a mock
// ExtensionApi (events map + handlers) is all the layer consumes.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { installRpcUiBridge, activate, deactivate, amendUiContextInPlace, __test, REQ_CHANNEL, RES_CHANNEL, CLOSED_CHANNEL, CLAIM_CHANNEL } from "./rpc-ui-bridge.ts";

function mockPi() {
  const bus = new EventEmitter();
  const handlers = new Map();
  const pi = {
    events: {
      emit: (ch, d) => bus.emit(ch, d),
      on: (ch, h) => {
        bus.on(ch, h);
        return () => bus.off(ch, h);
      },
    },
    on: (event, h) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(h);
      return () => {};
    },
    getAllTools: () => [],
    /** fire a pi extension event by hand */
    fire: (event, payload) => {
      for (const h of handlers.get(event) ?? []) h(payload);
    },
    bus,
  };
  return pi;
}

function baseUiContext() {
  return {
    mode: "rpc",
    theme: { fg: "#fff" },
    select: () => Promise.resolve(),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    notify: () => {},
    custom: () => Promise.resolve(undefined), // upstream rpc no-op
  };
}

beforeEach(() => {
  __test.resetForTest();
  delete process.env.PI_RPC_UI_SOCKET;
  delete process.env.PI_WEB_BRIDGE_AUTO;
  delete process.env.PI_WEB_CHILD_MARKER;
  // the dev shell carries real PI_WEB_* markers (PI_WEB_PKG_DIR etc.) that would
  // trip the host guard — strip them all so each test starts from a clean slate
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("PI_WEB_")) delete process.env[k];
  }
});

test("no env: bind passes through untouched", () => {
  const b = { uiContext: baseUiContext(), mode: "print" };
  assert.equal(__test.amendBindings(b), b);
});

test("conditional engagement: no env → no patch; activate → patched; deactivate → restored", () => {
  const proto = AgentSession.prototype;
  const patchedKey = Symbol.for("aiti.rpc-ui-bridge.patched");
  const pi = mockPi();
  installRpcUiBridge(pi);
  assert.equal(proto[patchedKey], undefined, "plain install never patches");
  activate();
  assert.equal(proto[patchedKey], true, "activate engages the patch");
  deactivate();
  assert.equal(proto[patchedKey], undefined, "deactivate restores the prototype");
  assert.notEqual(proto.bindExtensions, undefined);
});

test("PI_WEB_* host markers suppress the layer even with AUTO=1", () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  process.env.PI_WEB_CHILD_MARKER = "1";
  const b = { uiContext: baseUiContext(), mode: "tui" };
  assert.equal(__test.amendBindings(b), b);
});

test("socket env: mode corrected to tui and only custom replaced (descriptors kept)", async () => {
  process.env.PI_RPC_UI_SOCKET = "\\\\bad\\path\\no-taker";
  const ui = baseUiContext();
  const b = __test.amendBindings({ uiContext: ui, mode: "print", shutdownHandler: () => {} });
  assert.equal(b.mode, "tui");
  assert.notEqual(b.uiContext, ui);
  assert.equal(typeof b.uiContext.custom, "function");
  assert.notEqual(b.uiContext.custom, ui.custom);
  assert.equal(b.uiContext.select, ui.select); // structured UI keeps the upstream channel
  assert.equal(typeof b.uiContext.theme, "object");
  assert.equal("shutdownHandler" in b, true); // spread keeps unrelated binding keys
});

test("AUTO without host markers: custom replaced, mode untouched", () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const ui = baseUiContext();
  const b = __test.amendBindings({ uiContext: ui, mode: "tui" });
  assert.equal(b.mode, "tui");
  assert.notEqual(b.uiContext.custom, ui.custom);
});

test("delegate falls back to the original custom when nothing acks (dead socket)", async () => {
  process.env.PI_RPC_UI_SOCKET = "/nonexistent/aiti-ui-test.sock";
  const ui = baseUiContext();
  let terminalCalls = 0;
  ui.custom = () => {
    terminalCalls += 1;
    return Promise.resolve("terminal");
  };
  const b = __test.amendBindings({ uiContext: ui, mode: "rpc" });
  const value = await b.uiContext.custom(() => ({ render: () => ["x"] }));
  assert.equal(value, "terminal");
  assert.equal(terminalCalls, 1);
});

test("channel round-trip: accepted → page result settles the delegate", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate();
  // a page is attached: the bridge acks synchronously, then the page answers.
  // The factory claims a tool card (like ask-user does) — an unclaimed card
  // ignores result answers by design (same as pi-web's settleClaimedCustomUi).
  pi.fire("tool_execution_start", { toolCallId: "tc1", toolName: "ask_user" });
  let attached = true;
  pi.bus.on(REQ_CHANNEL, (data) => {
    const frame = data?.frame;
    if (!frame) return;
    if (!attached) pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "declined" });
    else {
      pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "accepted" });
      setTimeout(() => pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "result", value: { picked: "a" } }), 5);
    }
  });
  const ui = baseUiContext();
  const b = __test.amendBindings({ uiContext: ui, mode: "tui" });
  const value = await b.uiContext.custom(() => {
    pi.events.emit("pi-web/v1/claim-ui", { toolCallId: "tc1" });
    return { render: () => ["x"] };
  });
  assert.deepEqual(value, { picked: "a" });
});

test("channel with no page: sync decline falls back to the terminal", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate();
  let terminalCalls = 0;
  const ui = baseUiContext();
  ui.custom = () => {
    terminalCalls += 1;
    return Promise.resolve("terminal");
  };
  const b = __test.amendBindings({ uiContext: ui, mode: "tui" });
  const value = await b.uiContext.custom(() => ({ render: () => ["x"] }));
  assert.equal(value, "terminal");
  assert.equal(terminalCalls, 1);
});

test("first result wins; the late one is ignored (settled guard)", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate();
  pi.fire("tool_execution_start", { toolCallId: "tc2", toolName: "ask_user" });
  pi.bus.on(REQ_CHANNEL, (data) => {
    const frame = data?.frame;
    if (!frame) return;
    pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "accepted" });
    setTimeout(() => pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "result", value: "first" }), 1);
    setTimeout(() => pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "result", value: "second" }), 2);
  });
  const ui = baseUiContext();
  const b = __test.amendBindings({ uiContext: ui, mode: "tui" });
  const value = await b.uiContext.custom(() => {
    pi.events.emit("pi-web/v1/claim-ui", { toolCallId: "tc2" });
    return { render: () => ["x"] };
  });
  assert.equal(value, "first");
});

test("id-less decline (bridge stopped): pending resolves declined → terminal fallback", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate();
  let terminalCalls = 0;
  const ui = baseUiContext();
  ui.custom = () => {
    terminalCalls += 1;
    return Promise.resolve("terminal");
  };
  const b = __test.amendBindings({ uiContext: ui, mode: "tui" });
  let accepted = false;
  pi.bus.on(REQ_CHANNEL, () => {
    // page attached at open time…
    if (!accepted) {
      accepted = true;
      // …but the bridge stops right after the ack
      setTimeout(() => pi.events.emit(RES_CHANNEL, { kind: "declined" }), 2);
    }
  });
  const value = await b.uiContext.custom(() => ({ render: () => ["x"] }));
  assert.equal(value, "terminal");
  assert.equal(terminalCalls, 1);
});

test("claim: a tool card claim from the factory's synchronous part reaches the host", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate();
  pi.fire("tool_execution_start", { toolCallId: "tc1", toolName: "ask_user" });
  const seen = [];
  pi.bus.on(REQ_CHANNEL, (data) => {
    const frame = data?.frame;
    if (!frame) return;
    seen.push(frame);
    pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "result", value: null });
  });
  const ui = baseUiContext();
  const b = __test.amendBindings({ uiContext: ui, mode: "tui" });
  await b.uiContext.custom(() => {
    // the factory's synchronous part: ask-user emits its claim here
    pi.events.emit("pi-web/v1/claim-ui", { toolCallId: "tc1" });
    return { render: () => ["q"] };
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].toolCallId, "tc1");
  assert.equal(seen[0].toolName, "ask_user");
  // no card registered anywhere → no webCard upgrade (ANSI panel path stays)
  assert.equal(seen[0].webCard, undefined);
});

test("message answer reaches the claimed command card's onMessage and re-renders", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate();
  const messages = [];
  const frames = [];
  pi.bus.on(REQ_CHANNEL, (data) => {
    const frame = data?.frame;
    if (!frame) return;
    frames.push(frame);
    pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "accepted" });
    // command card claim (entry form): the factory's sync part already emitted it;
    // here the page answers with a message, then done via result.
    if (frames.length === 1) {
      pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "message", message: { move: "e2e4" } });
      pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "result", value: "closed" });
    }
  });
  const ui = baseUiContext();
  const b = __test.amendBindings({ uiContext: ui, mode: "tui" });
  let renderCount = 0;
  const value = await b.uiContext.custom(() => {
    // the factory's synchronous part: tic-tac-toe names its card + message sink
    pi.events.emit("pi-web/v1/claim-ui", {
      entry: "./web/board.ts",
      placement: "panel",
      onMessage: (m) => messages.push(m),
    });
    renderCount += 1;
    return { render: () => ["board v" + renderCount], dispose: () => {} };
  });
  assert.deepEqual(messages, [{ move: "e2e4" }]);
  assert.equal(value, "closed");
  // the message re-rendered the card (frame 2 carries the updated lines); the
  // later result settled it, so nothing is sent after the close frame
  assert.equal(frames.length, 2);
});

test("abort cancel: pending custom settles with settled-undefined (no terminal fallback)", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate();
  let terminalCalls = 0;
  const ui = baseUiContext();
  ui.custom = () => {
    terminalCalls += 1;
    return Promise.resolve("terminal");
  };
  const b = __test.amendBindings({ uiContext: ui, mode: "tui" });
  const closedFrames = [];
  pi.bus.on(REQ_CHANNEL, (data) => {
    const frame = data?.frame;
    if (!frame) return;
    // page accepts, then never answers — the exact hang the abort wiring fixes
    pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "accepted" });
  });
  pi.bus.on(CLOSED_CHANNEL, (data) => closedFrames.push(data));
  const pending = b.uiContext.custom(() => ({ render: () => ["x"], dispose: () => {} }));
  await new Promise((r) => setTimeout(r, 5));
  // the Stop lands: the same call the patched abort() makes before the original
  // (real AgentSession.abort() needs a live instance, so drive the layer directly)
  const proto = AgentSession.prototype;
  const abortKey = Symbol.for("aiti.rpc-ui-bridge.original-abort");
  assert.equal(typeof proto[abortKey], "function", "abort wrapper engaged");
  __test.cancelAllPendingCustoms("test-stop");
  const value = await pending;
  assert.equal(value, undefined, "execute sees undefined (declined semantics), no terminal re-render");
  assert.equal(terminalCalls, 0);
  assert.equal(closedFrames.length, 1, "a closed frame tells the page to drop the card");
  deactivate();
  assert.equal(proto[abortKey], undefined, "deactivate restores the original abort");
});

test("abort wiring: proto.abort is replaced on activate and restored on deactivate", () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const proto = AgentSession.prototype;
  const abortKey = Symbol.for("aiti.rpc-ui-bridge.original-abort");
  const originalAbort = proto.abort;
  const pi = mockPi();
  installRpcUiBridge(pi);
  assert.equal(proto.abort, originalAbort, "plain install never patches abort");
  activate();
  assert.notEqual(proto.abort, originalAbort, "activate wraps abort");
  assert.equal(proto[abortKey], originalAbort);
  deactivate();
  assert.equal(proto.abort, originalAbort, "deactivate restores the original abort");
  assert.equal(proto[abortKey], undefined);
});

test("options.signal: pre-aborted settles immediately; mid-flight abort settles with undefined", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate();
  const b = __test.amendBindings({ uiContext: baseUiContext(), mode: "tui" });
  // pre-aborted
  const ctl1 = new AbortController();
  ctl1.abort();
  const v1 = await b.uiContext.custom(() => ({ render: () => ["x"] }), { signal: ctl1.signal });
  assert.equal(v1, undefined);
  // mid-flight
  const ctl2 = new AbortController();
  const pending = b.uiContext.custom(() => ({ render: () => ["x"], dispose: () => {} }), { signal: ctl2.signal });
  pi.bus.on(REQ_CHANNEL, (data) => {
    const frame = data?.frame;
    if (frame) pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "accepted" });
  });
  await new Promise((r) => setTimeout(r, 5));
  ctl2.abort();
  assert.equal(await pending, undefined);
});

// ── TUI attach (channel transport): the bridge installs the layer mid-session ──

/** A relay standing in for pi-web-bridge's UI relay: accepted-ack + result routing. */
function attachRelay(pi) {
  const seen = [];
  const handler = (data) => {
    const frame = data?.frame;
    if (frame) {
      seen.push(frame.id);
      pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "accepted" });
    }
  };
  pi.bus.on(REQ_CHANNEL, handler);
  return {
    /** Frame ids that reached the relay, in order. */
    seen,
    answerLast: (value) => pi.events.emit(RES_CHANNEL, { id: seen[seen.length - 1], kind: "result", value }),
    decline: (id) => pi.events.emit(RES_CHANNEL, { id, kind: "declined" }),
    off: () => pi.bus.off(REQ_CHANNEL, handler),
  };
}

test("tui attach: activate(channel) + amend mid-session — delegate engages and settles", async () => {
  const pi = mockPi();
  installRpcUiBridge(pi);
  // Manual /web on a running session: no AUTO env, bind was dormant, the bridge
  // activates with an explicit kind and splices the delegate onto the live ui.
  activate("channel");
  const ui = baseUiContext();
  ui.custom = () => Promise.resolve("terminal-fallback");
  assert.equal(amendUiContextInPlace(ui), true);

  const relay = attachRelay(pi);
  // A card's done(value) is only taken by a claimed request (ADR 0008): the
  // tool is running and the factory claims its call in the synchronous part.
  pi.fire("tool_execution_start", { toolCallId: "t-a1", toolName: "ask_user" });
  const pending = ui.custom(() => {
    pi.events.emit(CLAIM_CHANNEL, { toolCallId: "t-a1" });
    return { render: () => ["pick one"] };
  }, {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(relay.seen.length, 1, "exactly one frame reached the relay");
  relay.answerLast("n/a");
  const v = await pending;
  assert.equal(v, "n/a");
  relay.off();
});

test("tui attach: in-place amend leaves the object identity intact", async () => {
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate("channel");
  const ui = baseUiContext();
  const before = ui;
  amendUiContextInPlace(ui);
  assert.equal(ui, before, "pi holds this reference — the object must not be swapped");
  assert.equal(typeof ui.custom, "function");
});

test("tui attach: no page attached — ack guard times out and the terminal renders", async () => {
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate("channel");
  const ui = baseUiContext();
  ui.custom = () => Promise.resolve("terminal-fallback");
  amendUiContextInPlace(ui);
  // no relay: nobody answers the ack → the delegate falls back to the original
  const v = await ui.custom(() => ({ render: () => ["x"] }), {});
  assert.equal(v, "terminal-fallback");
});

test("tui attach: deactivate declines every pending custom → terminal fallback", async () => {
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate("channel");
  const ui = baseUiContext();
  ui.custom = () => Promise.resolve("terminal-fallback");
  amendUiContextInPlace(ui);
  const pending = ui.custom(() => ({ render: () => ["x"], dispose: () => {} }), {});
  await new Promise((r) => setTimeout(r, 5));
  deactivate();
  assert.equal(await pending, "terminal-fallback");
  // after deactivate the amend is dormant: a fresh custom goes to the original
  const ui2 = baseUiContext();
  ui2.custom = () => Promise.resolve("terminal-fallback");
  assert.equal(amendUiContextInPlace(ui2), true, "the splice itself still works");
  deactivate();
  const v2 = await ui2.custom(() => ({ render: () => ["x"] }), {});
  assert.equal(v2, "terminal-fallback", "deactivated transport → delegate falls back");
});

test("tui attach: the bind patch engages for sessions started while the bridge is up", () => {
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate("channel");
  const b = __test.amendBindings({ uiContext: baseUiContext(), mode: "rpc" });
  assert.equal(b.mode, "rpc", "channel transport keeps the reported mode");
  assert.notEqual(b.uiContext.custom, undefined);
});

test("socket: the host's replay cue re-sends every open custom after a reconnect", async () => {
  const { createServer } = await import("node:net");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "rpc-ui-replay-"));
  const path = join(dir, "ui.sock");
  const server = createServer();
  const frames = [];
  let conn = null;
  server.on("connection", (socket) => {
    conn = socket;
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const frame = JSON.parse(line);
        frames.push(frame);
        socket.write(`${JSON.stringify({ id: frame.id, kind: "accepted" })}\n`);
      }
    });
  });
  await new Promise((r) => server.listen(path, r));
  process.env.PI_RPC_UI_SOCKET = path;
  try {
    const pi = mockPi();
    installRpcUiBridge(pi);
    await new Promise((r) => setTimeout(r, 30)); // lazy connect lands
    assert.ok(conn, "the layer connected to the host's ui socket");
    const opened = __test.openCustom("rc1", () => ({ render: () => ["question?"] }), {}, "socket");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(frames.length, 1);
    // A pi-web restart takes the socket over and its new host knows nothing of the
    // frames the old one relayed: the cue makes the layer re-announce the open card.
    conn.write(`${JSON.stringify({ type: "ui_replay_open" })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(frames.length, 2, "the open custom is re-sent on the cue");
    assert.equal(frames[1].id, "rc1");
    assert.equal(frames[1].method, "custom");
    assert.deepEqual(frames[1].lines, ["question?"]);
    // a settled custom is not replayed (its close frame is the last one sent)
    __test.cancelAllPendingCustoms("test done");
    for (let i = 0; i < 50 && frames.length < 3; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(frames.length, 3);
    assert.equal(frames[2].closed, true, "settling sends the close frame");
    conn.write(`${JSON.stringify({ type: "ui_replay_open" })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(frames.length, 3, "settled customs stay out of the replay");
    assert.deepEqual(await opened, { kind: "settled", value: undefined });
  } finally {
    delete process.env.PI_RPC_UI_SOCKET;
    // The layer's socket is the only open handle: dropping it lets close settle.
    try { conn?.destroy(); } catch { /* already gone */ }
    __test.resetForTest();
    await new Promise((r) => server.close(r));
  }
});

/** A throwaway UI-socket host: records frames, optionally acks, can ask for a replay. */
async function openHost({ ack = true } = {}) {
  const { createServer } = await import("node:net");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "rpc-ui-host-"));
  const path = join(dir, "ui.sock");
  const frames = [];
  const sockets = new Set();
  let conn = null;
  const server = createServer((socket) => {
    conn = socket;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const frame = JSON.parse(line);
        frames.push(frame);
        if (ack) socket.write(`${JSON.stringify({ id: frame.id, kind: "accepted" })}\n`);
      }
    });
  });
  await new Promise((r) => server.listen(path, r));
  process.env.PI_RPC_UI_SOCKET = path;
  return {
    frames,
    path,
    cue: () => conn.write(`${JSON.stringify({ type: "ui_replay_open" })}\n`),
    async close() {
      delete process.env.PI_RPC_UI_SOCKET;
      __test.resetForTest();
      for (const s of sockets) { try { s.destroy(); } catch { /* gone */ } }
      sockets.clear();
      await new Promise((r) => { server.close(() => r()); setTimeout(r, 200).unref?.(); });
    },
  };
}

test("socket: a card no taker accepted is never re-announced (zombie guard)", async () => {
  const host = await openHost({ ack: false });
  try {
    const pi = mockPi();
    installRpcUiBridge(pi);
    await new Promise((r) => setTimeout(r, 30));
    const opened = __test.openCustom("z1", () => ({ render: () => ["question?"] }), {}, "socket");
    // No ack: the 250ms guard fires and the extension falls back to its own panel.
    assert.deepEqual(await opened, { kind: "declined" });
    assert.equal(host.frames.length, 1, "the first announcement went out");
    host.cue(); // a host restart reconnects and asks for every open card
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(host.frames.length, 1, "the abandoned card is not offered again");
  } finally {
    await host.close();
  }
});

test("socket: a re-sent card still names its tool after the call ended", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const saved = process.env.PI_WEB_BRIDGE_AUTO;
  try {
    const host = await openHost();
    const pi = mockPi();
    installRpcUiBridge(pi);
    activate("socket");
    await new Promise((r) => setTimeout(r, 30));
    pi.fire("tool_execution_start", { toolCallId: "tc-late", toolName: "ask_user" });
    const opened = __test.openCustom("late1", () => {
      pi.events.emit("pi-web/v1/claim-ui", { toolCallId: "tc-late" });
      return { render: () => ["q"] };
    }, {}, "socket");
    await new Promise((r) => setTimeout(r, 20));
    // The call ends before the host comes back: the transient running-tool map no
    // longer knows it, which used to strip the card and leave a read-only panel.
    pi.fire("tool_execution_end", { toolCallId: "tc-late" });
    host.cue();
    await new Promise((r) => setTimeout(r, 20));
    const resent = host.frames.at(-1);
    assert.equal(resent.id, "late1");
    assert.equal(resent.toolName, "ask_user", "the tool name rides the claim, not the live map");
    __test.dispatchAnswer({ id: "late1", kind: "result", value: "ok" });
    assert.deepEqual(await opened, { kind: "settled", value: "ok" });
    await host.close();
  } finally {
    if (saved === undefined) delete process.env.PI_WEB_BRIDGE_AUTO;
    else process.env.PI_WEB_BRIDGE_AUTO = saved;
  }
});

test("agent_settled: a tool's parked card closes, a command's right-panel card stays", async () => {
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const host = await openHost();
  try {
    const pi = mockPi();
    installRpcUiBridge(pi);
    activate("socket");
    await new Promise((r) => setTimeout(r, 30));
    pi.fire("tool_execution_start", { toolCallId: "tc-1", toolName: "ask_user" });
    const toolCard = __test.openCustom("tool-1", () => {
      pi.events.emit("pi-web/v1/claim-ui", { toolCallId: "tc-1" });
      return { render: () => ["q"] };
    }, {}, "socket");
    const panel = __test.openCustom("panel-1", () => {
      pi.events.emit("pi-web/v1/claim-ui", { entry: "./web/board.ts", placement: "panel" });
      return { render: () => ["board"] };
    }, {}, "socket");
    await new Promise((r) => setTimeout(r, 20));
    // The run ends (cancelled): the tool's card can never be answered again.
    pi.fire("agent_settled", {});
    assert.deepEqual(await toolCard, { kind: "settled", value: undefined });
    await new Promise((r) => setTimeout(r, 40)); // the close frame rides the socket, not the promise
    const closed = host.frames.find((f) => f.id === "tool-1" && f.closed === true);
    assert.ok(closed, "the page is told to drop the tool card");
    // The command's panel tab is a different contract: it outlives the turn.
    host.cue();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(host.frames.some((f) => f.id === "panel-1" && !f.closed), "the panel card is still open");
    __test.dispatchAnswer({ id: "panel-1", kind: "result", value: "closed" });
    assert.deepEqual(await panel, { kind: "settled", value: "closed" });
  } finally {
    await host.close();
  }
});

test("the factory receives pi's keybindings manager, not an empty object", async () => {
  // rpiv-ask-user-question (and anything else that honours user keybindings) calls
  // `keybindings.matches(data, "tui.select.up")` inside handleInput. With `{}` that threw
  // on the first keystroke and the bridge closed the panel — the UI looked like it quit.
  process.env.PI_WEB_BRIDGE_AUTO = "1";
  const pi = mockPi();
  installRpcUiBridge(pi);
  activate();
  pi.bus.on(REQ_CHANNEL, (data) => {
    const frame = data?.frame;
    if (frame) pi.events.emit(RES_CHANNEL, { id: frame.id, kind: "accepted" });
  });
  const ui = baseUiContext();
  const b = __test.amendBindings({ uiContext: ui, mode: "tui" });
  let seen = null;
  const pending = b.uiContext.custom((_tui, _theme, keybindings) => {
    seen = keybindings;
    return { render: () => ["x"] };
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(seen, "the factory ran");
  assert.equal(typeof seen.matches, "function", "matches() is what components call");
  assert.equal(typeof seen.getKeys, "function");
  // pi's defaults bind the up arrow to the select list; the point is that the real table
  // answers instead of throwing.
  assert.equal(seen.matches("\u001b[A", "tui.select.up"), true);
  assert.equal(seen.matches("\u001b[A", "tui.select.pageUp"), false);
  void pending;
});

test("a widget factory is rendered to lines and re-rendered on requestRender", async () => {
  // rpiv-todo draws its live overlay with `setWidget(key, (tui, theme) => Component)`.
  // An rpc subprocess has no terminal, so the bridge runs the factory on a headless TUI and
  // forwards render(width) as lines; without this the overlay silently did nothing.
  const writes = [];
  const ui = {
    ...baseUiContext(),
    setWidget: (key, content, options) => { writes.push({ key, content, options }); },
  };
  const copy = __test.amendUiContext(ui, "channel");
  let redraw = null;
  let renders = 0;
  const component = {
    render: () => ["todo 1", `tick ${++renders}`],
    dispose() {},
  };
  copy.setWidget("rpiv-todos", (tui) => {
    redraw = tui.requestRender;
    return component;
  }, { placement: "belowEditor" });
  assert.equal(writes.length, 1, "the first render is forwarded");
  assert.deepEqual(writes[0].content, ["todo 1", "tick 1"]);
  assert.equal(writes[0].key, "rpiv-todos");
  redraw();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(writes.length, 2, "a redraw request repaints, and only then");
  assert.deepEqual(writes[1].content, ["todo 1", "tick 2"]);
  // clearing goes through upstream's own path
  copy.setWidget("rpiv-todos", undefined);
  assert.equal(writes.length, 3);
  assert.equal(writes[2].content, undefined);
});

test("patching the same ui context twice does not wrap twice", async () => {
  // The TUI patches the live context in place and the bindings copy hands out another. A second
  // shim used to run the factory again and publish every widget frame twice, so the marker has
  // to live on the wrapped function, not on the object that happens to hold it.
  const ui = { ...baseUiContext(), setWidget: () => {} };
  const first = __test.amendUiContext(ui, "channel");
  const second = __test.amendUiContext(ui, "channel");
  const renders = [];
  const component = { render: () => { renders.push(1); return [`r${renders.length}`]; } };
  second.setWidget("k", () => component);
  assert.equal(renders.length, 1, "one render per registration, not one per patch");
  // The first patch's wrapper is the same shim (marked), so it forwards rather than re-wrapping.
  first.setWidget("k2", () => ({ render: () => ["x"] }));
  assert.equal(renders.length, 1, "the other context keeps its own widget");
});

test("a card module's types strip on Node", () => {
  // Node is the default host: module.stripTypeScriptTypes does the work.
  const code = __test.stripTypes("const picked: string[] = [];\nexport default picked;\n");
  assert.match(code, /const picked\s+= \[\]/);
  assert.doesNotMatch(code, /: string\[\]/);
});

test("a card module's types strip on Bun", { skip: typeof globalThis.Bun?.Transpiler !== "function" ? "Bun only" : false }, () => {
  // Bun has no module.stripTypeScriptTypes (the import is undefined) but its own transpiler.
  const code = __test.stripTypes("const picked: string[] = [];\nexport default picked;\n");
  assert.match(code, /const picked = \[\]/);
  assert.doesNotMatch(code, /: string\[\]/);
});
