import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  decodeConsoleBuffer,
  findOwningService,
  isAccessDenied,
  killProcessTree,
  queryServiceState,
  serviceStateName,
  startService,
  stopService,
} = require("./windows-service.js");

// The GBK-encoded access-denied text a Chinese Windows console prints. cjk-ok
const GBK_DENIED = Buffer.from([0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca]);

// A stand-in for spawnSync: `chcp` reports a Chinese console, `sc` answers from
// the given state queue, everything else comes from `handlers`.
function fakeRun({ states = [], handlers = {} } = {}) {
  const queue = [...states];
  const calls = [];
  const run = (cmd, args = []) => {
    calls.push([cmd, ...args]);
    const key = `${cmd} ${args[0] ?? ""}`.trim();
    if (handlers[key]) return handlers[key](args);
    if (key === "cmd /d") return { status: 0, stdout: Buffer.from("Active code page: 936") };
    if (key === "sc query") {
      const state = queue.length > 1 ? queue.shift() : queue[0] ?? 1;
      return { status: 0, stdout: Buffer.from(`SERVICE_NAME: demo\n        STATE              : ${state}  RUNNING\n`) };
    }
    return { status: 0, stdout: Buffer.alloc(0) };
  };
  return { run, calls };
}

test("decodes Windows console output: UTF-8 first, the OEM code page otherwise", () => {
  assert.equal(decodeConsoleBuffer(Buffer.from("Access is denied.")), "Access is denied.");
  const { run } = fakeRun();
  assert.equal(decodeConsoleBuffer(GBK_DENIED, { run }), "拒绝访问");
  assert.equal(decodeConsoleBuffer("already text"), "already text");
});

test("recognizes access-denied text in every shape sc and taskkill produce", () => {
  assert.equal(isAccessDenied("拒绝访问。"), true);
  assert.equal(isAccessDenied("ERROR: Access is denied."), true);
  assert.equal(isAccessDenied("[SC] OpenService failed 5: Access is denied."), true);
  assert.equal(isAccessDenied("[SC] OpenService 失败 5:\n拒绝访问。"), true);
  assert.equal(isAccessDenied("ERROR: The process \"1\" not found."), false);
});

test("killProcessTree reports a denied taskkill as EACCES with decoded text", () => {
  const { run } = fakeRun({
    handlers: {
      "taskkill /pid": () => ({ status: 128, stdout: Buffer.concat([Buffer.from("ERROR: "), GBK_DENIED]), stderr: Buffer.alloc(0) }),
    },
  });
  assert.throws(() => killProcessTree(42, { run }), (error) => error.code === "EACCES" && error.message.includes("拒绝访问"));
  const ok = fakeRun();
  assert.equal(killProcessTree(42, { run: ok.run }), undefined);
});

test("queryServiceState reads the numeric state, not the localized text", () => {
  const { run } = fakeRun({ states: [4] });
  assert.equal(queryServiceState("demo", { run }), 4);
  const missing = () => ({ status: 1060, stdout: Buffer.alloc(0) });
  assert.equal(queryServiceState("gone", { run: missing }), null);
  assert.equal(serviceStateName(3), "stop pending");
});

test("stopService waits for the SCM to report stopped", async () => {
  const { run, calls } = fakeRun({ states: [4, 3, 1] });
  const outcome = await stopService("demo", { run, wait: async () => {} });
  assert.deepEqual(outcome, { ok: true, state: 1 });
  assert.equal(calls[0][0], "sc");
  assert.equal(calls[0][1], "stop");
});

test("stopService reports missing rights instead of timing out", async () => {
  const { run } = fakeRun({
    states: [4],
    handlers: { "sc stop": () => ({ status: 1, stdout: Buffer.from("[SC] OpenService FAILED 5:\nAccess is denied.") }) },
  });
  const outcome = await stopService("demo", { run, wait: async () => {} });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "denied");
});

test("startService resolves once the service runs", async () => {
  const { run } = fakeRun({ states: [2, 4] });
  assert.deepEqual(await startService("demo", { run, wait: async () => {} }), { ok: true, state: 4 });
});

test("findOwningService only probes on Windows", () => {
  assert.equal(findOwningService(42, { platform: "linux" }), null);
  assert.equal(findOwningService(0, { platform: "win32" }), null);
});
