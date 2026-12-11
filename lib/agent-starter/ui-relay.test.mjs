/**
 * ui-relay.test — the wrapper's ch5: an agent's component-UI frames are joumed
 * and broadcast to every attached host, and a host's answer reaches the agent.
 * Runs the real `bin/agent-wrapper.mjs` with a fake agent over a tmpdir.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawn } from "node:child_process";
import { connect } from "node:net";

const CH_CTRL = 3;
const CH_UI = 5;
const IS_WIN = process.platform === "win32";

/** The real wrapper listens on a named pipe on Windows (no AF_UNIX there); mirror that. */
function endpoint(dir, name) {
  if (IS_WIN) return `\\\\.\\pipe\\${basename(dir)}-${name}`;
  return join(dir, `${name}.sock`);
}

function frame(channel, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const head = Buffer.allocUnsafe(5);
  head.writeUInt8(channel, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

function parser() {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    const out = [];
    while (buf.length >= 5) {
      const channel = buf.readUInt8(0);
      const length = buf.readUInt32BE(1);
      if (buf.length < 5 + length) break;
      out.push({ channel, payload: buf.subarray(5, 5 + length) });
      buf = buf.subarray(5 + length);
    }
    return out;
  };
}

/** A host connection: collects frames, can wait for one matching a predicate. */
async function attachHost(socketPath) {
  const sock = connect(socketPath);
  await new Promise((resolve, reject) => {
    sock.once("connect", resolve);
    sock.once("error", reject);
  });
  const seen = [];
  const waiters = [];
  const feed = parser();
  sock.on("data", (chunk) => {
    for (const f of feed(chunk)) {
      const text = f.payload.toString("utf8");
      let json = null;
      if (f.channel === CH_CTRL || f.channel === CH_UI) {
        try { json = JSON.parse(text.trim()); } catch { /* partial line */ }
      }
      const item = { channel: f.channel, text, json };
      seen.push(item);
      for (const w of [...waiters]) if (w.pred(item)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(item); }
    }
  });
  sock.write(frame(CH_CTRL, JSON.stringify({ t: "hello_ack" })));
  return {
    sock,
    seen,
    waitFor(pred, ms = 4000) {
      const hit = seen.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for a frame")), ms);
        waiters.push({ pred, resolve: (v) => { clearTimeout(timer); resolve(v); } });
      });
    },
    close() { try { sock.destroy(); } catch { /* gone */ } },
  };
}

test("ui relay: a card frame is journaled, broadcast, replayed, and answered", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-relay-"));
  const socket = endpoint(dir, "w");
  const ready = join(dir, "w.ready");
  const uiSocket = endpoint(dir, "ui");
  const log = join(dir, "w.log");
  const agent = join(dir, "agent.mjs");
  writeFileSync(agent, `
import net from "node:net";
const sock = net.connect(process.env.PI_RPC_UI_SOCKET, () => {
  sock.write(JSON.stringify({ type: "extension_ui_request", id: "r1", method: "custom", lines: ["question?"] }) + "\\n");
});
sock.on("data", (chunk) => process.stdout.write("ANSWER:" + chunk.toString("utf8")));
setInterval(() => {}, 1000);
`);
  const configPath = join(dir, "launch.json");
  writeFileSync(configPath, JSON.stringify({
    key: "pi-relay-test",
    sessionId: "relay-test",
    agentKey: "pi",
    socket,
    ready,
    log,
    registryEntry: join(dir, "registry.json"),
    command: process.execPath,
    args: [agent],
    cwd: dir,
    env: { ...process.env, PI_RPC_UI_SOCKET: "/nonexistent/should-be-overridden" },
    idleTimeoutMs: 0,
    uiRelay: { envKey: "PI_RPC_UI_SOCKET", socket: uiSocket },
  }), { mode: 0o600 });

  const wrapper = spawn(process.execPath, [join(import.meta.dirname, "../../bin/agent-wrapper.mjs"), "--config", configPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => {
    try { wrapper.kill("SIGKILL"); } catch { /* gone */ }
  });

  // Wait for the wrapper to listen, then attach a host.
  for (let i = 0; i < 100 && !existsSync(ready); i += 1) await new Promise((r) => setTimeout(r, 30));
  assert.ok(existsSync(ready), "the wrapper became ready");
  if (!IS_WIN) assert.ok(existsSync(uiSocket), "the relay serves the agent's UI socket");

  const a = await attachHost(socket);
  t.after(() => a.close());
  const hello = await a.waitFor((f) => f.json?.t === "hello");
  assert.equal(hello.json.uiRelay, true, "the handshake advertises the relay");

  // The card frame the agent announced before anyone attached arrives via replay.
  const card = await a.waitFor((f) => f.channel === CH_UI && f.json?.id === "r1");
  assert.deepEqual(card.json.lines, ["question?"]);

  // A second host attaching later gets the same frame from the ring: this is what
  // makes a second instance see the card without the first host's help.
  const b = await attachHost(socket);
  t.after(() => b.close());
  const replayed = await b.waitFor((f) => f.channel === CH_UI && f.json?.id === "r1");
  assert.deepEqual(replayed.json.lines, ["question?"]);

  // Either host may answer: the bytes reach the agent verbatim.
  b.sock.write(frame(CH_UI, JSON.stringify({ id: "r1", kind: "result", value: "A" }) + "\n"));
  const answered = await a.waitFor((f) => f.channel === 1 && f.text.includes("ANSWER:"));
  assert.match(answered.text, /"kind":"result"/);
  assert.match(answered.text, /"value":"A"/);
});

test("ui relay: a launch without uiRelay keeps the old shape", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-relay-off-"));
  const socket = endpoint(dir, "w");
  const ready = join(dir, "w.ready");
  const agent = join(dir, "agent.mjs");
  writeFileSync(agent, "setInterval(() => {}, 1000);");
  const configPath = join(dir, "launch.json");
  writeFileSync(configPath, JSON.stringify({
    key: "pi-relay-off",
    sessionId: "relay-off",
    agentKey: "pi",
    socket,
    ready,
    log: join(dir, "w.log"),
    registryEntry: join(dir, "registry.json"),
    command: process.execPath,
    args: [agent],
    cwd: dir,
    env: { ...process.env },
    idleTimeoutMs: 0,
  }), { mode: 0o600 });
  const wrapper = spawn(process.execPath, [join(import.meta.dirname, "../../bin/agent-wrapper.mjs"), "--config", configPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => { try { wrapper.kill("SIGKILL"); } catch { /* gone */ } });
  for (let i = 0; i < 100 && !existsSync(ready); i += 1) await new Promise((r) => setTimeout(r, 30));
  assert.ok(existsSync(ready));
  const host = await attachHost(socket);
  t.after(() => host.close());
  const hello = await host.waitFor((f) => f.json?.t === "hello");
  assert.equal(hello.json.uiRelay, undefined, "no capability bit without a relay");
});

test("ui relay: a second connection on the ui socket does not steal the agent slot", async (t) => {
  // An older host attaches to this same socket as a client to read frames. The
  // wrapper used to take every new connection as the agent, so that client
  // replaced the real one and everything meant for the agent (a keystroke on a
  // parked component UI, a card answer) was written into a socket nobody read.
  const dir = mkdtempSync(join(tmpdir(), "ui-relay-peer-"));
  const socket = endpoint(dir, "w");
  const ready = join(dir, "w.ready");
  const uiSocket = endpoint(dir, "ui");
  const agent = join(dir, "agent.mjs");
  writeFileSync(agent, `
import net from "node:net";
const sock = net.connect(process.env.PI_RPC_UI_SOCKET, () => {
  sock.write(JSON.stringify({ type: "extension_ui_request", id: "r1", method: "custom", lines: ["question?"] }) + "\\n");
});
sock.on("data", (chunk) => process.stdout.write("ANSWER:" + chunk.toString("utf8")));
setInterval(() => {}, 1000);
`);
  const configPath = join(dir, "launch.json");
  writeFileSync(configPath, JSON.stringify({
    key: "pi-relay-peer",
    sessionId: "relay-peer",
    agentKey: "pi",
    socket,
    ready,
    log: join(dir, "w.log"),
    registryEntry: join(dir, "registry.json"),
    command: process.execPath,
    args: [agent],
    cwd: dir,
    env: { ...process.env },
    idleTimeoutMs: 0,
    uiRelay: { envKey: "PI_RPC_UI_SOCKET", socket: uiSocket },
  }), { mode: 0o600 });
  const wrapper = spawn(process.execPath, [join(import.meta.dirname, "../../bin/agent-wrapper.mjs"), "--config", configPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => { try { wrapper.kill("SIGKILL"); } catch { /* gone */ } });
  for (let i = 0; i < 100 && !existsSync(ready); i += 1) await new Promise((r) => setTimeout(r, 30));
  assert.ok(existsSync(ready), "the wrapper became ready");

  const host = await attachHost(socket);
  t.after(() => host.close());
  await host.waitFor((f) => f.channel === CH_UI && f.json?.id === "r1");

  // The extra connection the old attach path opened; it must stay a bystander.
  const peer = connect(uiSocket);
  await new Promise((resolve, reject) => {
    peer.once("connect", resolve);
    peer.once("error", reject);
  });
  t.after(() => { try { peer.destroy(); } catch { /* gone */ } });
  const peerSeen = [];
  peer.on("data", (chunk) => peerSeen.push(chunk.toString("utf8")));

  // A keystroke from the host must still reach the agent.
  host.sock.write(frame(CH_UI, JSON.stringify({ id: "r1", kind: "input", data: "\u001b[B" }) + "\n"));
  const answered = await host.waitFor((f) => f.channel === 1 && f.text.includes("ANSWER:"));
  assert.match(answered.text, /"kind":"input"/);

  // Bytes the extra connection writes are answers too, not agent output.
  peer.write(JSON.stringify({ id: "r1", kind: "result", value: "B" }) + "\n");
  const relayed = await host.waitFor((f) => f.channel === 1 && f.text.includes('"value":"B"'));
  assert.match(relayed.text, /ANSWER:/);
});
