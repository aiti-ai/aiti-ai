import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  desktopStateDir,
  ensureServer,
  formatStatus,
  logFileIn,
  readState,
  serverStatus,
  setServerEntry,
  stateFileIn,
  stopServer,
} from "../src/server.mjs";
import { resolveRuntime, serverStartArgv } from "../src/runtime.mjs";

const DIR = mkdtempSync(join(tmpdir(), "pi-web-desktop-test-"));
const STATE = join(DIR, "servers.json");
const LOG = join(DIR, "logs", "pi-web-30141.log");
const RUNTIME = { kind: "bun", bin: "/b/bun" };
const CLI = { cli: "/x/bin/pi-web.js", kind: "js" };

test("state dir follows each platform's user convention", () => {
  assert.equal(desktopStateDir({ env: { XDG_STATE_HOME: "/s" }, platform: "linux", home: "/h" }), "/s/pi-web-desktop");
  assert.equal(desktopStateDir({ env: {}, platform: "linux", home: "/h" }), "/h/.local/state/pi-web-desktop");
  assert.equal(desktopStateDir({ env: {}, platform: "darwin", home: "/h" }), "/h/Library/Application Support/pi-web-desktop");
  assert.match(desktopStateDir({ env: { LOCALAPPDATA: "C:\\L" }, platform: "win32", home: "C:\\U" }), /^C:\\L[\\/]pi-web-desktop$/);
  assert.equal(desktopStateDir({ env: { PI_WEB_DESKTOP_STATE_DIR: "/x" }, platform: "linux", home: "/h" }), "/x");
});

test("state file and log paths share the state root", () => {
  assert.equal(stateFileIn("/s"), "/s/servers.json");
  assert.equal(logFileIn("/s", 30141), "/s/logs/pi-web-30141.log");
});

test("a missing or corrupt state file reads as empty", () => {
  assert.deepEqual(readState(join(DIR, "missing.json")).servers, {});
  const corrupt = join(DIR, "corrupt.json");
  writeFileSync(corrupt, "{not json");
  assert.deepEqual(readState(corrupt).servers, {});
});

test("entries round-trip and can be removed", () => {
  const file = join(DIR, "roundtrip.json");
  setServerEntry(file, 30141, { pid: 1, port: 30141 });
  assert.equal(readState(file).servers["30141"].pid, 1);
  setServerEntry(file, 30141, null);
  assert.deepEqual(readState(file).servers, {});
});

test("ensureServer attaches to a reachable instance without spawning", async () => {
  const result = await ensureServer({
    port: 30141,
    runtime: RUNTIME,
    cli: CLI.cli,
    stateFile: join(DIR, "attach.json"),
    logFile: LOG,
    probe: async () => true,
    spawnServer: () => {
      throw new Error("must not spawn");
    },
    wait: async () => {
      throw new Error("must not wait");
    },
    log: () => {},
  });
  assert.deepEqual(result, { url: "http://127.0.0.1:30141/", attached: true, pid: null });
});

test("ensureServer starts detached, records state before waiting, and waits for readiness", async () => {
  const file = join(DIR, "start.json");
  let spawned = null;
  let waited = null;
  const result = await ensureServer({
    port: 30141,
    runtime: RUNTIME,
    cli: CLI.cli,
    cliKind: CLI.kind,
    stateFile: file,
    logFile: LOG,
    waitMs: 1234,
    probe: async () => false,
    spawnServer: (cmd, args, opts) => {
      spawned = { cmd, args, opts };
      return { pid: 4242 };
    },
    wait: async (candidates, opts) => {
      waited = { candidates, opts };
    },
    now: () => "2026-12-18T00:00:00.000Z",
    log: () => {},
  });
  assert.equal(spawned.cmd, "/b/bun");
  assert.deepEqual(spawned.args, serverStartArgv(RUNTIME, CLI, { port: 30141 }).args);
  assert.equal(waited.candidates[0].url, "http://127.0.0.1:30141/");
  assert.equal(waited.opts.waitMs, 1234);
  assert.deepEqual(result, { url: "http://127.0.0.1:30141/", attached: false, pid: 4242 });
  const entry = readState(file).servers["30141"];
  assert.equal(entry.pid, 4242);
  assert.equal(entry.runtime, "bun");
  assert.equal(entry.startedByDesktop, true);
  assert.equal(entry.startedAt, "2026-12-18T00:00:00.000Z");
});

test("stopServer does nothing when the launcher has no record", async () => {
  const result = await stopServer({ port: 30141, stateFile: join(DIR, "none.json") });
  assert.equal(result.stopped, false);
  assert.match(result.reason, /not started by the desktop launcher/);
});

test("stopServer prefers pi-web's own stop and clears the record", async () => {
  const file = join(DIR, "stop-cli.json");
  setServerEntry(file, 30141, { pid: 4242, runtime: "bun" });
  const calls = [];
  const result = await stopServer({
    port: 30141,
    stateFile: file,
    runtime: RUNTIME,
    cli: CLI.cli,
    cliKind: "js",
    run: async (cmd, args) => {
      calls.push([cmd, args]);
      return { code: 0 };
    },
    log: () => {},
  });
  assert.deepEqual(result, { stopped: true, via: "cli" });
  assert.deepEqual(calls[0], ["/b/bun", ["--bun", "/x/bin/pi-web.js", "stop", "--port", "30141"]]);
  assert.deepEqual(readState(file).servers, {});
});

test("stopServer falls back to a verified pid kill when the CLI fails", async () => {
  const file = join(DIR, "stop-pid.json");
  setServerEntry(file, 30141, { pid: 4242, runtime: "bun" });
  const killed = [];
  const result = await stopServer({
    port: 30141,
    stateFile: file,
    runtime: RUNTIME,
    cli: CLI.cli,
    run: async () => ({ code: 1 }),
    alive: () => true,
    commandOf: () => "bun /x/bin/pi-web.js start -p 30141",
    kill: (pid) => killed.push(pid),
    log: () => {},
  });
  assert.deepEqual(result, { stopped: true, via: "pid" });
  assert.deepEqual(killed, [4242]);
  assert.deepEqual(readState(file).servers, {});
});

test("stopServer refuses to kill a recycled pid that is not pi-web", async () => {
  const file = join(DIR, "stop-foreign.json");
  setServerEntry(file, 30141, { pid: 4242 });
  const result = await stopServer({
    port: 30141,
    stateFile: file,
    alive: () => true,
    commandOf: () => "firefox",
    kill: () => {
      throw new Error("must not kill");
    },
    log: () => {},
  });
  assert.equal(result.stopped, false);
  assert.match(result.reason, /no longer looks like pi-web/);
});

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

test("real detached process: start -> attach -> status -> stop", async (t) => {
  const runtime = resolveRuntime({ explicit: "auto" });
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-live-"));
  const stateFile = join(dir, "servers.json");
  const logFile = join(dir, "logs", "server.log");
  const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi-web.mjs");
  const previous = process.env.FAKE_PI_WEB_DIR;
  process.env.FAKE_PI_WEB_DIR = dir;
  const cleanup = () => {
    const pidFile = join(dir, `server-${port}.pid`);
    if (existsSync(pidFile)) {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    if (previous === undefined) delete process.env.FAKE_PI_WEB_DIR;
    else process.env.FAKE_PI_WEB_DIR = previous;
  };
  t.after(cleanup);
  const options = { port, runtime, cli: fixture, cliKind: "js", stateFile, logFile, log: () => {} };

  const started = await ensureServer({ ...options, waitMs: 15_000 });
  assert.equal(started.attached, false);

  const again = await ensureServer({ ...options, waitMs: 1_000 });
  assert.equal(again.attached, true);

  const status = await serverStatus({ port, stateFile });
  assert.equal(status.up, true);
  assert.equal(status.entry.port, port);

  const stopped = await stopServer({ port, stateFile, runtime, cli: fixture, cliKind: "js", log: () => {} });
  assert.equal(stopped.stopped, true);
  await sleep(500);
  assert.equal((await serverStatus({ port, stateFile })).up, false);
});

test("serverStatus combines the probe with the launch record", async () => {
  const file = join(DIR, "status.json");
  setServerEntry(file, 30141, { pid: 7, runtime: "node", startedAt: "t", log: "/l" });
  const status = await serverStatus({ port: 30141, stateFile: file, probe: async () => true });
  assert.equal(status.up, true);
  assert.equal(status.entry.pid, 7);
  assert.match(formatStatus(status), /up/);
  assert.match(formatStatus(status), /pid 7/);
});
