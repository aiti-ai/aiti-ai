/**
 * aiti-cmd · detached pty-host ownership tests.
 *
 * dev and prod pi-web instances share the detach root; reattach must never steal a session
 * that another live instance owns, and the host claim protocol must refuse a foreign owner
 * instead of silently superseding it.
 *
 * Run: node --experimental-strip-types --test detach-ownership.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";

const detach = await import("./detach/index.ts");

test("ownedByOtherLiveInstance: skip only foreign entries whose owner process is alive", () => {
  assert.equal(detach.ownedByOtherLiveInstance({ ownerPid: 4242 }, 1000, () => true), true);
  assert.equal(detach.ownedByOtherLiveInstance({ ownerPid: 1000 }, 1000, () => true), false);
  assert.equal(detach.ownedByOtherLiveInstance({ ownerPid: 4242 }, 1000, () => false), false);
  assert.equal(detach.ownedByOtherLiveInstance({}, 1000, () => true), false); // legacy entry
});

const req = createRequire(import.meta.url);
let nodePtyRoot = "";
try {
  const entry = req.resolve("node-pty");
  const idx = entry.lastIndexOf("/node-pty/");
  nodePtyRoot = idx > 0 ? entry.slice(0, idx) : "";
} catch { /* no node-pty in this environment: skip the protocol integration test */ }

function frame(channel, payload) {
  const header = Buffer.allocUnsafe(5);
  header.writeUInt8(channel, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}
const claimFrame = (owner) => frame(3, Buffer.from(JSON.stringify({ t: "claim", owner }), "utf8"));
const CTRL = 3;
const OUT = 1;

function connectHost(sockPath, owner, onFrame) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(sockPath);
    let pending = Buffer.alloc(0);
    sock.once("error", reject);
    sock.once("connect", () => {
      if (owner !== null) sock.write(claimFrame(owner));
      resolve({
        sock,
        sendInput: (text) => sock.write(frame(0, Buffer.from(text, "utf8"))),
      });
    });
    sock.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 5) {
        const ch = pending.readUInt8(0);
        const len = pending.readUInt32BE(1);
        if (pending.length < 5 + len) break;
        const payload = pending.subarray(5, 5 + len);
        pending = pending.subarray(5 + len);
        onFrame(ch, payload);
      }
    });
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("pty-host claim protocol: same owner reattaches, foreign owner is refused without disturbing the owner", { skip: !nodePtyRoot }, async () => {
  const { PTY_HOST_SOURCE } = await import("./detach/pty-host-source.ts");
  const dir = mkdtempSync(join(tmpdir(), "aiti-cmd-claim-"));
  const hostFile = join(dir, "host.mjs");
  const sockPath = join(dir, "s.sock");
  const readyPath = sockPath + ".ready";
  const cfgPath = join(dir, "config.json");
  writeFileSync(hostFile, PTY_HOST_SOURCE);
  writeFileSync(cfgPath, JSON.stringify({
    file: "/bin/bash",
    args: ["--norc", "--noprofile", "-i"],
    cwd: dir,
    env: { ...process.env, PS1: "PROMPT> ", TERM: "xterm-256color" },
    cols: 80,
    rows: 24,
    socket: sockPath,
    ready: readyPath,
    registryEntry: "",
    nodeModules: nodePtyRoot,
  }));
  const child = spawn(process.execPath, [hostFile, "--config", cfgPath], { stdio: ["ignore", "ignore", "ignore"] });
  try {
    for (let i = 0; i < 100 && !existsSync(readyPath); i++) await wait(50);
    assert.ok(existsSync(readyPath), "host socket did not come up");

    const stateA = { out: "", msgs: [] };
    const A = await connectHost(sockPath, "111", (ch, payload) => {
      if (ch === OUT) stateA.out += payload.toString("utf8");
      else if (ch === CTRL) stateA.msgs.push(JSON.parse(payload.toString("utf8")));
    });
    for (let i = 0; i < 60 && !stateA.out.includes("PROMPT>"); i++) await wait(50);
    assert.ok(stateA.msgs.some((m) => m.t === "hello"), "owner A got hello");
    A.sendInput("echo A_ONE\r");
    for (let i = 0; i < 60 && stateA.out.split("A_ONE").length < 2; i++) await wait(50);
    assert.ok(stateA.out.split("A_ONE").length >= 2, "owner A input/output works");

    // Foreign owner: refused with busy, existing owner keeps working.
    const stateB = { msgs: [] };
    await connectHost(sockPath, "222", (ch, payload) => {
      if (ch === CTRL) stateB.msgs.push(JSON.parse(payload.toString("utf8")));
    });
    for (let i = 0; i < 40 && !stateB.msgs.some((m) => m.t === "busy"); i++) await wait(50);
    assert.ok(stateB.msgs.some((m) => m.t === "busy"), "foreign claim got busy");
    assert.ok(!stateB.msgs.some((m) => m.t === "hello"), "foreign claim got no hello");
    A.sendInput("echo A_STILL\r");
    for (let i = 0; i < 60 && stateA.out.split("A_STILL").length < 2; i++) await wait(50);
    assert.ok(stateA.out.split("A_STILL").length >= 2, "owner A unaffected by foreign claim");

    // Silent legacy client (old attachHost sends no claim) must not supersede the owner.
    await connectHost(sockPath, null, () => {});
    await wait(250);
    A.sendInput("echo A_AFTER_SILENT\r");
    for (let i = 0; i < 60 && stateA.out.split("A_AFTER_SILENT").length < 2; i++) await wait(50);
    assert.ok(stateA.out.split("A_AFTER_SILENT").length >= 2, "silent client did not disturb owner");

    // Same owner (extension reload in the same process) reclaims and supersedes the old socket.
    const stateA2 = { out: "", msgs: [] };
    const A2 = await connectHost(sockPath, "111", (ch, payload) => {
      if (ch === OUT) stateA2.out += payload.toString("utf8");
      else if (ch === CTRL) stateA2.msgs.push(JSON.parse(payload.toString("utf8")));
    });
    for (let i = 0; i < 60 && !stateA2.msgs.some((m) => m.t === "hello"); i++) await wait(50);
    assert.ok(stateA2.msgs.some((m) => m.t === "hello"), "same-owner reclaim got hello");
    for (let i = 0; i < 60 && !stateA.msgs.some((m) => m.t === "superseded"); i++) await wait(50);
    assert.ok(stateA.msgs.some((m) => m.t === "superseded"), "old socket was superseded");
    assert.ok(stateA2.out.includes("PROMPT>"), "reclaimed socket replayed the journal");
    A2.sendInput("echo A_TWO\r");
    for (let i = 0; i < 60 && stateA2.out.split("A_TWO").length < 2; i++) await wait(50);
    assert.ok(stateA2.out.split("A_TWO").length >= 2, "reclaimed socket input/output works");

    // Claim + input queued back-to-back before the socket connects: attachHost writes the claim
    // immediately (buffered by connect), so the input frame behind it must be processed rather
    // than dropped while the socket is still unclaimed.
    const stateEarly = { out: "", msgs: [] };
    const earlySock = net.connect(sockPath);
    earlySock.write(claimFrame("111"));
    earlySock.write(frame(0, Buffer.from("echo EARLY_FRAME\r", "utf8")));
    let earlyPending = Buffer.alloc(0);
    earlySock.on("data", (chunk) => {
      earlyPending = Buffer.concat([earlyPending, chunk]);
      while (earlyPending.length >= 5) {
        const ch = earlyPending.readUInt8(0);
        const len = earlyPending.readUInt32BE(1);
        if (earlyPending.length < 5 + len) break;
        const payload = earlyPending.subarray(5, 5 + len);
        earlyPending = earlyPending.subarray(5 + len);
        if (ch === OUT) stateEarly.out += payload.toString("utf8");
        else if (ch === CTRL) stateEarly.msgs.push(JSON.parse(payload.toString("utf8")));
      }
    });
    for (let i = 0; i < 60 && stateEarly.out.split("EARLY_FRAME").length < 2; i++) await wait(50);
    assert.ok(stateEarly.msgs.some((m) => m.t === "hello"), "early claim got hello");
    assert.ok(stateEarly.out.split("EARLY_FRAME").length >= 2, "input queued right behind the claim was processed");
    earlySock.destroy();
  } finally {
    child.kill("SIGTERM");
    await wait(200);
  }
});
