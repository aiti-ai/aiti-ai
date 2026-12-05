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

/** Connect a mock UI layer; returns {client, received(frames), nextLine(promise)}. */
async function connectUiLayer(path) {
  const client = connect(path);
  await new Promise((resolve, reject) => {
    client.once("connect", resolve);
    client.once("error", reject);
  });
  const received = [];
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
      const w = waiters.shift();
      if (w) w(parsed);
      else received.push(parsed);
    }
  });
  return {
    client,
    received,
    send(obj) {
      client.write(JSON.stringify(obj) + "\n");
    },
    nextLine() {
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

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
