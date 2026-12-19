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
  writeState,
} from "../src/server.mjs";
import { resolveRuntime, serverStartArgv } from "../src/runtime.mjs";

const DIR = mkdtempSync(join(tmpdir(), "pi-web-desktop-test-"));
const STATE = join(DIR, "servers.json");
const LOG = join(DIR, "logs", "pi-web-30141.log");
const RUNTIME = { kind: "bun", bin: "/b/bun" };
const CLI = { cli: "/x/bin/pi-web.js", kind: "js" };
const OURS = "bun --bun /x/bin/pi-web.js start -p 30141 -H 127.0.0.1 --no-open";
const quiet = { log: () => {} };

test("state dir follows each platform's user convention", () => {
  assert.equal(desktopStateDir({ env: { XDG_STATE_HOME: "/s" }, platform: "linux", home: "/h" }), join("/s", "pi-web-desktop"));
  assert.equal(desktopStateDir({ env: {}, platform: "linux", home: "/h" }), join("/h", ".local", "state", "pi-web-desktop"));
  assert.equal(desktopStateDir({ env: {}, platform: "darwin", home: "/h" }), join("/h", "Library", "Application Support", "pi-web-desktop"));
  assert.equal(desktopStateDir({ env: { LOCALAPPDATA: "C:\\L" }, platform: "win32", home: "C:\\U" }), join("C:\\L", "pi-web-desktop"));
  assert.equal(desktopStateDir({ env: { PI_WEB_DESKTOP_STATE_DIR: "/x" }, platform: "linux", home: "/h" }), "/x");
});

test("state file and log paths share the state root", () => {
  assert.equal(stateFileIn("/s"), join("/s", "servers.json"));
  assert.equal(logFileIn("/s", 30141), join("/s", "logs", "pi-web-30141.log"));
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

test("the temp file is per launcher, so concurrent writers never clobber each other", () => {
  const written = [];
  writeState(join(DIR, "tmp.json"), { servers: {} }, {
    write: (path) => written.push(path),
    rename: () => {},
    mkdir: () => {},
    pid: 4711,
  });
  assert.equal(written.length, 1);
  assert.ok(written[0].endsWith("tmp.json.4711.tmp"), written[0]);
});

test("ensureServer attaches to a pi-web instance without spawning", async () => {
  const result = await ensureServer({
    port: 30141,
    runtime: RUNTIME,
    cli: CLI.cli,
    stateFile: join(DIR, "attach.json"),
    logFile: LOG,
    probe: async () => "pi-web",
    spawnServer: () => {
      throw new Error("must not spawn");
    },
    wait: async () => {
      throw new Error("must not wait");
    },
    ...quiet,
  });
  assert.deepEqual(result, { url: "http://127.0.0.1:30141/", attached: true, pid: null, identity: "pi-web" });
});

test("ensureServer still attaches to an unidentified listener (cold compile, busy loop or auth)", async () => {
  const result = await ensureServer({
    port: 30141,
    runtime: RUNTIME,
    cli: CLI.cli,
    stateFile: join(DIR, "attach-unknown.json"),
    logFile: LOG,
    probe: async () => "unknown",
    spawnServer: () => {
      throw new Error("must not spawn");
    },
    ...quiet,
  });
  assert.equal(result.attached, true);
  assert.equal(result.identity, "unknown");
});

test("ensureServer refuses a port that another service answers on", async () => {
  await assert.rejects(
    ensureServer({
      port: 30141,
      runtime: RUNTIME,
      cli: CLI.cli,
      stateFile: join(DIR, "foreign.json"),
      logFile: LOG,
      probe: async () => "foreign",
      spawnServer: () => {
        throw new Error("must not spawn");
      },
      ...quiet,
    }),
    /not pi-web/,
  );
  assert.deepEqual(readState(join(DIR, "foreign.json")).servers, {});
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
    env: { PATH: "/only" },
    waitMs: 1234,
    probe: async () => "down",
    spawnServer: (cmd, args, opts) => {
      spawned = { cmd, args, opts };
      return { pid: 4242 };
    },
    wait: async (candidates, opts) => {
      waited = { candidates, opts };
    },
    now: () => "2026-12-18T00:00:00.000Z",
    ...quiet,
  });
  assert.equal(spawned.cmd, "/b/bun");
  assert.deepEqual(spawned.args, serverStartArgv(RUNTIME, CLI, { port: 30141 }).args);
  assert.deepEqual(spawned.opts.env, { PATH: "/only" }, "the server gets the launcher's filtered environment, not the process one");
  assert.equal(waited.candidates[0].url, "http://127.0.0.1:30141/");
  assert.equal(waited.opts.waitMs, 1234);
  assert.deepEqual(result, { url: "http://127.0.0.1:30141/", attached: false, pid: 4242, identity: "pi-web" });
  const entry = readState(file).servers["30141"];
  assert.equal(entry.pid, 4242);
  assert.equal(entry.runtime, "bun");
  assert.equal(entry.startedByDesktop, true);
  assert.equal(entry.startedAt, "2026-12-18T00:00:00.000Z");
});

test("ensureServer waits for a launch that is still starting instead of spawning a second one", async () => {
  const file = join(DIR, "starting.json");
  setServerEntry(file, 30141, { pid: 4242, runtime: "bun" });
  const lines = [];
  const result = await ensureServer({
    port: 30141,
    runtime: RUNTIME,
    cli: CLI.cli,
    stateFile: file,
    logFile: LOG,
    probe: async () => "down",
    alive: () => true,
    commandOf: () => OURS,
    spawnServer: () => {
      throw new Error("must not spawn");
    },
    wait: async () => {},
    log: (line) => lines.push(line),
  });
  assert.deepEqual(result, { url: "http://127.0.0.1:30141/", attached: true, pid: 4242, identity: "pi-web" });
  assert.match(lines.join("\n"), /still starting/);
  assert.equal(readState(file).servers["30141"].pid, 4242, "a live launch record is kept");
});

test("ensureServer drops a stale record whose pid was recycled and starts fresh", async () => {
  const file = join(DIR, "stale.json");
  setServerEntry(file, 30141, { pid: 4242, runtime: "bun" });
  const lines = [];
  let spawned = 0;
  const result = await ensureServer({
    port: 30141,
    runtime: RUNTIME,
    cli: CLI.cli,
    stateFile: file,
    logFile: LOG,
    probe: async () => "down",
    alive: () => true,
    commandOf: () => "/usr/lib/firefox/firefox",
    spawnServer: () => {
      spawned += 1;
      return { pid: 5151 };
    },
    wait: async () => {},
    log: (line) => lines.push(line),
  });
  assert.equal(spawned, 1);
  assert.equal(result.attached, false);
  assert.equal(result.pid, 5151);
  assert.match(lines.join("\n"), /dropping the stale launch record/);
  assert.equal(readState(file).servers["30141"].pid, 5151);
});

test("a failed readiness wait names the log and the way out", async () => {
  await assert.rejects(
    ensureServer({
      port: 30141,
      runtime: RUNTIME,
      cli: CLI.cli,
      stateFile: join(DIR, "fail.json"),
      logFile: LOG,
      probe: async () => "down",
      spawnServer: () => ({ pid: 1 }),
      wait: async () => {
        throw new Error("no reachable instance (desktop)");
      },
      ...quiet,
    }),
    new RegExp(`no reachable instance[\\s\\S]*${LOG.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*--serve stop`),
  );
});

test("stopServer does nothing when the launcher has no record", async () => {
  const result = await stopServer({ port: 30141, stateFile: join(DIR, "none.json"), ...quiet });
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
    alive: () => true,
    commandOf: () => OURS,
    run: async (cmd, args) => {
      calls.push([cmd, args]);
      return { code: 0 };
    },
    probe: async () => "down",
    ...quiet,
  });
  assert.deepEqual(result, { stopped: true, via: "cli" });
  assert.deepEqual(calls[0], ["/b/bun", ["--bun", "/x/bin/pi-web.js", "stop", "--port", "30141"]]);
  assert.deepEqual(readState(file).servers, {});
});

test("stopServer still delegates to pi-web stop when the recorded launcher is gone (orphaned Next.js)", async () => {
  const file = join(DIR, "stop-orphan.json");
  setServerEntry(file, 30141, { pid: 4242, runtime: "bun" });
  const calls = [];
  const result = await stopServer({
    port: 30141,
    stateFile: file,
    runtime: RUNTIME,
    cli: CLI.cli,
    alive: () => false,
    commandOf: () => {
      throw new Error("a dead pid has no command line to read");
    },
    run: async (cmd, args) => {
      calls.push([cmd, args]);
      return { code: 0 };
    },
    probe: async () => "down",
    ...quiet,
  });
  assert.deepEqual(result, { stopped: true, via: "cli" });
  assert.equal(calls.length, 1);
});

test("a pi-web stop that reports success while the port still answers is not trusted", async () => {
  const file = join(DIR, "stop-lie.json");
  setServerEntry(file, 30141, { pid: 4242, runtime: "bun" });
  const killed = [];
  const lines = [];
  const result = await stopServer({
    port: 30141,
    stateFile: file,
    runtime: RUNTIME,
    cli: CLI.cli,
    alive: () => true,
    commandOf: () => OURS,
    run: async () => ({ code: 0 }), // what an older pi-web answers for a Bun-started server
    probe: async () => "pi-web", // ... while the server keeps serving
    settleMs: 10,
    kill: (pid) => killed.push(pid),
    log: (line) => lines.push(line),
  });
  assert.deepEqual(result, { stopped: true, via: "pid" });
  assert.deepEqual(killed, [4242]);
  assert.match(lines.join("\n"), /still answers/);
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
    alive: () => true,
    commandOf: () => OURS,
    run: async () => ({ code: 1 }),
    kill: (pid) => killed.push(pid),
    ...quiet,
  });
  assert.deepEqual(result, { stopped: true, via: "pid" });
  assert.deepEqual(killed, [4242]);
  assert.deepEqual(readState(file).servers, {});
});

test("stopServer leaves the port alone and voids the record when the pid was recycled", async () => {
  const file = join(DIR, "stop-foreign.json");
  setServerEntry(file, 30141, { pid: 4242 });
  const result = await stopServer({
    port: 30141,
    stateFile: file,
    runtime: RUNTIME,
    cli: CLI.cli,
    alive: () => true,
    commandOf: () => "/usr/lib/firefox/firefox",
    run: async () => {
      throw new Error("pi-web stop --port would act on whoever serves there now; must not run");
    },
    kill: () => {
      throw new Error("must not kill");
    },
    ...quiet,
  });
  assert.equal(result.stopped, false);
  assert.match(result.reason, /belongs to another process/);
  assert.deepEqual(readState(file).servers, {}, "the dead-end record is cleared so the next start is not blocked");
});

test("stopServer refuses an unreadable pid and drops the record", async () => {
  const file = join(DIR, "stop-unreadable.json");
  setServerEntry(file, 30141, { pid: 4242 });
  const result = await stopServer({
    port: 30141,
    stateFile: file,
    runtime: RUNTIME,
    cli: CLI.cli,
    alive: () => true,
    commandOf: () => "",
    run: async () => ({ code: 1 }),
    kill: () => {
      throw new Error("must not kill");
    },
    ...quiet,
  });
  assert.equal(result.stopped, false);
  assert.match(result.reason, /unreadable/);
  assert.deepEqual(readState(file).servers, {});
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
  const fixture = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "fake-pi-web.mjs");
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
  const options = { port, runtime, cli: fixture, cliKind: "js", stateFile, logFile, ...quiet };

  const started = await ensureServer({ ...options, waitMs: 15_000 });
  assert.equal(started.attached, false);

  const again = await ensureServer({ ...options, waitMs: 1_000 });
  assert.equal(again.attached, true);
  assert.equal(again.identity, "pi-web");

  const status = await serverStatus({ port, stateFile });
  assert.equal(status.up, true);
  assert.equal(status.identity, "pi-web");
  assert.equal(status.entry.port, port);

  const stopped = await stopServer({ port, stateFile, runtime, cli: fixture, cliKind: "js", ...quiet });
  assert.equal(stopped.stopped, true);
  await sleep(500);
  assert.equal((await serverStatus({ port, stateFile })).up, false);
});

test("a foreign verdict on the bare root points at the dev basePath", async () => {
  const file = join(DIR, "status-foreign.json");
  const foreign = await serverStatus({ port: 30142, stateFile: file, probe: async () => "foreign" });
  const text = formatStatus(foreign);
  assert.match(text, /another service, not pi-web/);
  assert.match(text, /basePath/);
});

test("serverStatus combines the identity probe with the launch record", async () => {
  const file = join(DIR, "status.json");
  setServerEntry(file, 30141, { pid: 7, runtime: "node", startedAt: "t", log: "/l" });
  const status = await serverStatus({ port: 30141, stateFile: file, probe: async () => "pi-web" });
  assert.equal(status.up, true);
  assert.equal(status.identity, "pi-web");
  assert.equal(status.entry.pid, 7);
  assert.match(formatStatus(status), /up · pi-web/);
  assert.match(formatStatus(status), /pid 7/);
  const foreign = await serverStatus({ port: 30141, stateFile: file, probe: async () => "foreign" });
  assert.match(formatStatus(foreign), /another service, not pi-web/);
});