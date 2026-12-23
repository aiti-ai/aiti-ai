import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Unix-socket-file semantics (stale files, dropped hand-offs on a filesystem
// endpoint) do not exist for Windows named pipes.
const unixOnly = process.platform === "win32" ? "Unix socket file semantics" : false;
import { setTimeout as sleep } from "node:timers/promises";
import { acquireInstance, endpointFor, instanceKey } from "../src/single-instance.mjs";

const stateDir = () => mkdtempSync(join(tmpdir(), "pi-web-desktop-single-"));
const nextTick = () => new Promise((resolve) => setImmediate(resolve));

test("the key is socket-safe and the endpoint lives under the state dir", () => {
  assert.equal(instanceKey("pi-web"), "pi-web");
  assert.equal(instanceKey("dev / prod: main"), "dev_prod_main");
  assert.equal(endpointFor({ stateDir: "/s", key: "pi-web", platform: "linux" }), join("/s", "instances", "pi-web.sock"));
  assert.equal(endpointFor({ stateDir: "C:\\s", key: "pi-web", platform: "win32" }), "\\\\.\\pipe\\pi-web-desktop-pi-web");
  const long = "/" + "x".repeat(120);
  const short = endpointFor({ stateDir: long, key: "pi-web", platform: "linux", uid: 1000 });
  assert.ok(Buffer.byteLength(short) <= 100, short);
  assert.match(short, /pi-web-desktop-1000-[0-9a-f]{12}\.sock$/);
});

test("the first launch owns the title; a second one hands off its message and does not own", async (t) => {
  const dir = stateDir();
  const seen = [];
  const first = await acquireInstance({ key: "pi-web", stateDir: dir, onCommand: (message) => seen.push(message) });
  t.after(() => first.release());
  assert.equal(first.owned, true);

  const second = await acquireInstance({ key: "pi-web", stateDir: dir });
  assert.equal(second.owned, false);
  assert.equal(second.endpoint, first.endpoint);
  const reply = await second.handOff({ cmd: "show" });
  assert.deepEqual(reply, { ok: true, pid: process.pid });
  await nextTick();
  assert.deepEqual(seen, [{ cmd: "show" }]);
});

test("another title is another slot: the upgrade-assistant window never meets the main one", async (t) => {
  const dir = stateDir();
  const main = await acquireInstance({ key: "pi-web", stateDir: dir });
  const assistant = await acquireInstance({ key: "pi-web-upgrade-assistant", stateDir: dir });
  t.after(async () => {
    await main.release();
    await assistant.release();
  });
  assert.equal(main.owned, true);
  assert.equal(assistant.owned, true);
  assert.notEqual(main.endpoint, assistant.endpoint);
});

test("releasing the slot lets the next launch own it", async () => {
  const dir = stateDir();
  const first = await acquireInstance({ key: "pi-web", stateDir: dir });
  await first.release();
  const second = await acquireInstance({ key: "pi-web", stateDir: dir });
  assert.equal(second.owned, true);
  await second.release();
});

test("a socket file left by a killed launcher is replaced, not obeyed", { skip: unixOnly }, async (t) => {
  const dir = stateDir();
  const stale = endpointFor({ stateDir: dir, key: "pi-web", platform: "linux" });
  mkdirSync(dirname(stale), { recursive: true });
  writeFileSync(stale, "not a socket");
  const owner = await acquireInstance({ key: "pi-web", stateDir: dir, platform: "linux" });
  t.after(() => owner.release());
  assert.equal(owner.owned, true);
  const later = await acquireInstance({ key: "pi-web", stateDir: dir, platform: "linux" });
  assert.equal(later.owned, false);
  assert.deepEqual(await later.handOff({ cmd: "navigate", url: "http://127.0.0.1:30141/" }), { ok: true, pid: process.pid });
});

test("garbage on the control connection is refused without killing the owner", async (t) => {
  const dir = stateDir();
  const owner = await acquireInstance({ key: "pi-web", stateDir: dir });
  t.after(() => owner.release());
  const other = await acquireInstance({ key: "pi-web", stateDir: dir });
  assert.equal(other.owned, false);
  const net = await import("node:net");
  const reply = await new Promise((resolve, reject) => {
    const socket = net.connect(owner.endpoint);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
    });
    socket.on("end", () => resolve(buffer));
    socket.on("error", reject);
    socket.end("this is not json\n");
  });
  assert.deepEqual(JSON.parse(reply), { ok: false, pid: process.pid });
  await sleep(50);
  const still = await acquireInstance({ key: "pi-web", stateDir: dir });
  assert.equal(still.owned, false, "the owner kept its slot");
});

test("an owner that accepts and then drops the connection makes the hand-off reject, not hang", { skip: unixOnly }, async (t) => {
  const dir = stateDir();
  const net = await import("node:net");
  const endpoint = endpointFor({ stateDir: dir, key: "pi-web", platform: "linux" });
  mkdirSync(dirname(endpoint), { recursive: true });
  const moody = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => moody.listen(endpoint, resolve));
  t.after(() => new Promise((resolve) => moody.close(() => resolve())));
  const other = await acquireInstance({ key: "pi-web", stateDir: dir, platform: "linux" });
  assert.equal(other.owned, false, "the slot is taken while the endpoint accepts connections");
  await assert.rejects(other.handOff({ cmd: "show" }));
});
