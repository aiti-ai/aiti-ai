import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { getHelpText, parseCommandLine } = require("../bin/pi-web-options.js");
const records = require("../bin/run-records.js");
const {
  acquireUpdateLock,
  archiveAssetName,
  fetchLatestArchiveRelease,
  findActiveUpdateLock,
  findInstallHolders,
  getInstallKind,
  isArchiveInstall,
  isNewerStableVersion,
  isInsideDir,
  recordReferencesInstall,
  releasePlatform,
  runNpmInstall,
  runUpdate,
  runningForInstall,
  withServiceWindow,
  sha256File,
} = require("../bin/pi-web-update.js");
const { checkStartPort, isPortInUse, runCommand, stopServer } = require("../bin/pi-web-commands.js");
const { wireChildProcessLifecycle } = require("../bin/process-lifecycle.js");
const packageJson = require("../package.json");
const cliPath = fileURLToPath(new URL("../bin/pi-web.js", import.meta.url));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function record(port, pid = process.pid, nextPid) {
  return {
    pid,
    nextPid,
    port,
    hostname: "127.0.0.1",
    url: `http://127.0.0.1:${port}`,
    version: "1.0.0",
    startedAt: "2026-01-01T00:00:00.000Z",
  };
}

test("parses each command, -v and options after the command", () => {
  for (const command of ["start", "version", "status", "stop", "open", "update"]) {
    assert.equal(parseCommandLine([command], {}).command, command);
  }
  assert.equal(parseCommandLine(["-v"], {}).command, "version");
  assert.equal(parseCommandLine(["--version"], {}).command, "version");
  assert.equal(parseCommandLine(["stop", "--port", "8080"], {}).port, "8080");
  assert.equal(parseCommandLine(["open", "-p", "9000"], {}).port, "9000");
  assert.equal(parseCommandLine(["stop"], {}).port, undefined);
  assert.equal(parseCommandLine(["update", "--check"], {}).check, true);
  assert.deepEqual(parseCommandLine(["status", "--help"], {}), { command: "status", help: true });
  assert.deepEqual(parseCommandLine(["start", "--port", "8080", "--no-open"], {}), {
    command: "start",
    help: false,
    port: "8080",
    hostname: "127.0.0.1",
    runtime: "auto",
    openBrowser: false,
  });
  assert.equal(parseCommandLine(["start", "-p", "9000"], {}).port, "9000");
  assert.deepEqual(parseCommandLine(["start", "--help"], {}), { command: "start", help: true });
  assert.equal(parseCommandLine([], {}).command, "start");
  assert.equal(parseCommandLine(["-p", "8080"], {}).port, "8080");
  assert.match(getHelpText(), /Usage: pi-web \[command\] \[options\]/);
  assert.match(getHelpText(), /update \[--check\]/);
});

test("rejects unknown commands, foreign options and bad ports", () => {
  assert.throws(() => parseCommandLine(["serve"], {}), /Unexpected argument.*\nUse --help/);
  assert.throws(() => parseCommandLine(["start", "serve"], {}), /Unexpected argument.*\nUse --help/);
  assert.throws(() => parseCommandLine(["start", "--force"], {}), /Use --help/);
  assert.throws(() => parseCommandLine(["status", "--port", "1"], {}), /Use --help/);
  assert.throws(() => parseCommandLine(["update", "--force"], {}), /Use --help/);
  assert.throws(() => parseCommandLine(["stop", "extra"], {}), /Use --help/);
  assert.throws(() => parseCommandLine(["stop", "-p", "x"], {}), /Port must be/);

  const unknown = spawnSync(process.execPath, [cliPath, "serve"], { encoding: "utf8" });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Use --help/);
});

test("CLI prints the package version", () => {
  for (const arg of ["version", "-v", "--version"]) {
    const result = spawnSync(process.execPath, [cliPath, arg], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), packageJson.version);
  }
});

test("compares stable versions only", () => {
  assert.equal(isNewerStableVersion("0.11.1", "0.11.0"), true);
  assert.equal(isNewerStableVersion("1.0.0", "0.99.99"), true);
  assert.equal(isNewerStableVersion("0.10.9", "0.11.0"), false);
  assert.equal(isNewerStableVersion("0.11.0", "0.11.0"), false);
  assert.equal(isNewerStableVersion("0.12.0-beta.1", "0.11.0"), false);
  assert.equal(isNewerStableVersion("0.12.0", "dev"), false);
});

test("writes, reads and removes run records; deletes stale ones", async (t) => {
  const dir = path.join(tempDir(t), "run");
  records.writeRunRecord(dir, record(4000, 11));
  records.writeRunRecord(dir, record(3000, 10));
  records.writeRunRecord(dir, record(5000, 999_999));
  fs.writeFileSync(path.join(dir, "6000.json"), "{not json");

  const isAlive = (pid) => pid === 10 || pid === 11;
  const isOurs = () => true;
  const isAnswering = async () => true;
  const listed = await records.listRunRecords(dir, { isAlive, isOurs, isAnswering });
  assert.deepEqual(listed.map((r) => [r.port, r.stopPid, r.orphaned]), [[3000, 10, false], [4000, 11, false]]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["10.json", "11.json"]);

  records.removeRunRecord(dir, 10);
  assert.deepEqual(fs.readdirSync(dir), ["11.json"]);
  assert.deepEqual(await records.listRunRecords(path.join(dir, "missing")), []);
});

test("two servers on one port keep a record each", async (t) => {
  const dir = path.join(tempDir(t), "run");
  records.writeRunRecord(dir, { ...record(3000, 10), hostname: "127.0.0.1" });
  records.writeRunRecord(dir, { ...record(3000, 11), hostname: "10.203.10.5", url: "http://10.203.10.5:3000" });
  const listed = await records.listRunRecords(dir, { isAlive: () => true, isOurs: () => true, isAnswering: async () => true });
  assert.equal(listed.length, 2);
  assert.match(records.selectRunRecord(listed, "3000").error, /Several pi-web servers are running on port 3000/);
});

test("a live pid whose URL does not answer is skipped but its record kept", async (t) => {
  const dir = path.join(tempDir(t), "run");
  records.writeRunRecord(dir, record(3000, 10));
  records.writeRunRecord(dir, record(4000, 11));
  const isAnswering = async (url) => url.endsWith(":4000");
  const listed = await records.listRunRecords(dir, { isAlive: () => true, isOurs: () => true, isAnswering });
  assert.deepEqual(listed.map((r) => r.port), [4000]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["10.json", "11.json"]);
});

test("a recycled pid that is no longer pi-web is never listed, even when the URL answers", async (t) => {
  const dir = path.join(tempDir(t), "run");
  records.writeRunRecord(dir, record(3000, 10, 20));
  const listed = await records.listRunRecords(dir, { isAlive: () => true, isOurs: () => false, isAnswering: async () => true });
  assert.deepEqual(listed, []);
  assert.deepEqual(fs.readdirSync(dir), [], "neither process is ours: the record is stale");
});

test("a Next.js server left by a killed launcher is listed for stop", async (t) => {
  const dir = path.join(tempDir(t), "run");
  records.writeRunRecord(dir, record(3000, 10, 20));
  const isAlive = (pid) => pid === 20;
  const isOurs = (pid, role) => pid === 20 && role === "next";
  const [orphan] = await records.listRunRecords(dir, { isAlive, isOurs, isAnswering: async () => true });
  assert.equal(orphan.stopPid, 20);
  assert.equal(orphan.orphaned, true);
  assert.match(records.formatRunRecord(orphan), /Next\.js pid 20 \(launcher gone\)/);
});

test("process identity: launcher, Next.js server, Windows image name, unknown", () => {
  const as = (command, platform = "darwin") => ({ platform, readCommand: () => command });
  assert.equal(records.isRecordProcess(1, "launcher", as("node /usr/local/bin/pi-web -p 30141")), true);
  assert.equal(records.isRecordProcess(1, "launcher", as("/usr/bin/sleep 300")), false);
  assert.equal(records.isRecordProcess(1, "launcher", as("")), false, "no such process");
  assert.equal(records.isRecordProcess(1, "next", as("next-server (v16.3.8)")), true);
  assert.equal(records.isRecordProcess(1, "next", as("/usr/bin/vim")), false);
  assert.equal(records.isRecordProcess(1, "launcher", as("node.exe", "win32")), true);
  assert.equal(records.isRecordProcess(1, "launcher", as("chrome.exe", "win32")), false);
  assert.equal(records.isRecordProcess(1, "launcher", as(null)), true, "cannot tell: the URL check decides");
});

test("reads a process command from /proc, ps or tasklist", () => {
  const proc = (content) => ({ platform: "linux", readFile: () => content });
  assert.equal(records.readProcessCommand(1, proc("node\0/x/pi-web\0-p\0" + "30141\0")), "node /x/pi-web -p 30141");
  const enoent = { platform: "linux", readFile: () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); } };
  assert.equal(records.readProcessCommand(1, enoent), "");

  const run = (stdout, error) => () => ({ stdout, error });
  assert.equal(records.readProcessCommand(7, { platform: "darwin", run: run("next-server (v16.3.8)\n") }), "next-server (v16.3.8)");
  assert.equal(records.readProcessCommand(7, { platform: "darwin", run: run("") }), "");
  assert.equal(records.readProcessCommand(7, { platform: "darwin", run: run("", new Error("ENOENT")) }), null);
  assert.equal(records.readProcessCommand(7, { platform: "win32", run: run('"node.exe","7","Console","1","50,000 K"\r\n') }), "node.exe");
  assert.equal(records.readProcessCommand(7, { platform: "win32", run: run("INFO: No tasks are running which match the specified criteria.") }), "");
});

test("run records live in pi's agent directory", () => {
  const home = path.join(path.sep, "home", "a");
  assert.equal(records.getRunDir({}, home), path.join(home, ".pi", "agent", "pi-web-run"));
  assert.equal(records.getRunDir({ PI_CODING_AGENT_DIR: "~/pi-test" }, home), path.join(home, "pi-test", "pi-web-run"));
  assert.equal(records.getRunDir({ PI_CODING_AGENT_DIR: "/srv/agent" }, home), path.join("/srv/agent", "pi-web-run"));
});

test("any HTTP answer counts as a running server", async () => {
  assert.equal(await records.isServerAnswering("http://x", async () => new Response("", { status: 401 })), true);
  assert.equal(await records.isServerAnswering("http://x", async () => { throw new TypeError("fetch failed"); }), false);
});

test("a server that takes the request but is too busy to answer still counts as running (#1584)", async (t) => {
  // pi-web with its event loop held: the kernel accepts, the app answers nothing.
  const busy = net.createServer(() => {});
  busy.listen(0, "127.0.0.1");
  await once(busy, "listening");
  t.after(() => { busy.close(); });
  const sockets = new Set();
  busy.on("connection", (socket) => { sockets.add(socket); });
  t.after(() => { for (const socket of sockets) socket.destroy(); });
  assert.equal(await records.isServerAnswering(`http://127.0.0.1:${busy.address().port}`, fetch, 200), true);

  // Nothing listening refuses at once: no server.
  const closed = net.createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const closedPort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  assert.equal(await records.isServerAnswering(`http://127.0.0.1:${closedPort}`, fetch, 2_000), false);

  // A timeout alone is no server: a slow refusal, an address that drops packets, a stuck lookup.
  const timesOut = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  assert.equal(await records.isServerAnswering(`http://127.0.0.1:${closedPort}`, timesOut, 200), false);
  assert.equal(await records.isServerAnswering(`http://127.0.0.1:${busy.address().port}`, timesOut, 200), true);
});

test("status with a live server exits on its own with code 0", async (t) => {
  const dir = tempDir(t);
  // Its command line names the pi-web-cli- directory, so it passes as a launcher.
  const serverFile = path.join(dir, "server.cjs");
  fs.writeFileSync(serverFile, [
    'const server = require("http").createServer((req, res) => res.end("ok"));',
    'server.listen(0, "127.0.0.1", () => console.log(server.address().port));',
  ].join("\n"));
  const server = spawn(process.execPath, [serverFile], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => server.kill());
  const port = Number(String((await once(server.stdout, "data"))[0]).trim());
  records.writeRunRecord(records.getRunDir({ PI_CODING_AGENT_DIR: dir }), record(port, server.pid));

  const cli = spawn(process.execPath, [cliPath, "status"], { env: { ...process.env, PI_CODING_AGENT_DIR: dir } });
  let stdout = "";
  let outputAt = 0;
  cli.stdout.on("data", (data) => {
    stdout += data;
    if (!outputAt) outputAt = Date.now();
  });
  const [code] = await once(cli, "close");
  assert.equal(code, 0);
  assert.match(stdout, new RegExp(`http://127\\.0\\.0\\.1:${port}  pid ${server.pid}`));
  // The fallback exit fires 2 s after the command returns; a drained event loop ends right after the output.
  assert.ok(outputAt > 0, "CLI printed no status");
  const afterOutput = Date.now() - outputAt;
  assert.ok(afterOutput < 1_000, `took ${afterOutput} ms after output`);
});

test("treats EPERM as alive and ESRCH as dead", () => {
  const fail = (code) => () => {
    throw Object.assign(new Error(code), { code });
  };
  assert.equal(records.isProcessAlive(1, fail("EPERM")), true);
  assert.equal(records.isProcessAlive(1, fail("ESRCH")), false);
  assert.equal(records.isProcessAlive(1, () => true), true);
});

test("open URLs use loopback for wildcard binds", () => {
  assert.equal(records.getOpenUrl("0.0.0.0", "8080"), "http://127.0.0.1:8080");
  assert.equal(records.getOpenUrl("::", "8080"), "http://[::1]:8080");
  assert.equal(records.getOpenUrl("::1", "8080"), "http://[::1]:8080");
  assert.equal(records.getOpenUrl("my-host", "8080"), "http://my-host:8080");
});

test("the tracker writes on ready and cleans up when the child exits", (t) => {
  const dir = path.join(tempDir(t), "run");
  const parent = new EventEmitter();
  parent.exit = (code) => parent.emit("exit", code);
  const child = new EventEmitter();
  child.kill = () => true;
  wireChildProcessLifecycle(child, parent, 10, () => {});

  const tracker = records.createRunRecordTracker({ dir, record: record(4100), parentProcess: parent });
  assert.ok(!fs.existsSync(dir), "nothing before the server is ready");
  tracker.markReady();
  tracker.markReady();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${process.pid}.json`), "utf8")).port, 4100);

  child.emit("exit", 0, null);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a failed record write warns once and does not throw", (t) => {
  const file = path.join(tempDir(t), "not-a-dir");
  fs.writeFileSync(file, "");
  const warnings = [];
  const parent = new EventEmitter();
  const tracker = records.createRunRecordTracker({
    dir: path.join(file, "run"),
    record: record(4200),
    parentProcess: parent,
    warn: (message) => warnings.push(message),
  });
  tracker.markReady();
  tracker.markReady();
  assert.equal(warnings.length, 1);
  assert.equal(parent.listenerCount("exit"), 0);

  const throwing = records.createRunRecordTracker({
    dir: () => {
      throw new Error("no home");
    },
    record: record(4300),
    parentProcess: parent,
    warn: (message) => warnings.push(message),
  });
  throwing.markReady();
  assert.equal(warnings.length, 2);
});

test("--port selection rule", () => {
  const two = [record(3000), record(4000)];
  assert.equal(records.selectRunRecord([], undefined).error, "No pi-web server is running.");
  assert.equal(records.selectRunRecord([record(3000)], undefined).record.port, 3000);
  assert.match(records.selectRunRecord(two, undefined).error, /Several[\s\S]*:3000[\s\S]*:4000[\s\S]*--port/);
  assert.equal(records.selectRunRecord(two, "4000").record.port, 4000);
  assert.match(records.selectRunRecord(two, "5000").error, /port 5000/);
});

test("status, stop and open use the injected run dir", async (t) => {
  const dir = tempDir(t);
  const out = [];
  const err = [];
  const deps = { runDir: dir, isAnswering: async () => true, isOurs: () => true, log: (m) => out.push(m), error: (m) => err.push(m), open: (url) => out.push(`open ${url}`) };

  assert.equal(await runCommand({ command: "status" }, deps), 0);
  assert.equal(out.pop(), "No pi-web server is running.");
  assert.equal(await runCommand({ command: "open" }, deps), 1);
  // Idempotent: stopping an already-stopped server is success (the upgrade
  // assistant's stop window may find it exited already).
  assert.equal(await runCommand({ command: "stop" }, deps), 0);
  assert.equal(out.pop(), "No pi-web server is running.");

  records.writeRunRecord(dir, { ...record(3000), installDir: "/srv/app" });
  assert.equal(await runCommand({ command: "status" }, deps), 0);
  const status = out.pop();
  assert.match(status, /http:\/\/127\.0\.0\.1:3000/);
  assert.match(status, /\(\/srv\/app\)/, "status names the install the server runs from");
  assert.equal(await runCommand({ command: "open" }, deps), 0);
  assert.equal(out.pop(), "open http://127.0.0.1:3000");
});

async function holdPort(t, host = "127.0.0.1") {
  const server = net.createServer();
  server.listen(0, host);
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return String(server.address().port);
}

test("a second start finds the Pi Web on its port, or another program", async (t) => {
  const dir = tempDir(t);
  const port = await holdPort(t);
  const err = [];
  const opened = [];
  const deps = { runDir: dir, isAnswering: async () => true, isOurs: () => true, interactive: true, error: (m) => err.push(m), open: (url) => opened.push(url) };
  const start = { port, hostname: "127.0.0.1", openBrowser: true };

  assert.equal(await isPortInUse(port, "127.0.0.1"), true);
  assert.equal(await checkStartPort(start, deps), 1);
  assert.match(err.pop(), new RegExp(`^Port ${port} is in use by another program\\..*--port`));
  assert.deepEqual(opened, []);

  records.writeRunRecord(dir, record(Number(port)));
  assert.equal(await checkStartPort(start, deps), 1);
  assert.equal(err.pop(), `Pi Web is already running at http://127.0.0.1:${port}. To start another one, pass --port <port>.`);
  assert.deepEqual(opened, [`http://127.0.0.1:${port}`]);
  assert.equal(await checkStartPort({ ...start, openBrowser: false }, deps), 1);
  // A supervisor retrying a start opens no tab each time.
  assert.equal(await checkStartPort(start, { ...deps, interactive: false }), 1);
  assert.equal(opened.length, 1);
});

test("a start goes on when the port is free, is 0, or was let go during the check", async (t) => {
  const dir = tempDir(t);
  const port = await holdPort(t);
  const deps = { runDir: dir, error: () => assert.fail("nothing to say") };
  // Port 0 is never probed.
  assert.equal(await checkStartPort({ port: "0", hostname: "127.0.0.1" }, { ...deps, inUse: async () => assert.fail("probed") }), null);
  const states = [true, false];
  assert.equal(await checkStartPort({ port, hostname: "127.0.0.1" }, { ...deps, inUse: async () => states.shift() }), null);
  assert.deepEqual(states, []);
  // Any other bind failure is left for Next.js to report.
  assert.equal(await isPortInUse(port, "192.0.2.1"), false);
});

test("CLI: a second start says the port is taken instead of a stack trace", async (t) => {
  const dir = tempDir(t);
  const port = await holdPort(t);
  const result = spawnSync(process.execPath, [cliPath, "--no-open", "-p", port], {
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_WEB_NO_OPEN: "1" },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), `Port ${port} is in use by another program. Start Pi Web on another one with --port <port>.`);
  assert.equal(result.stdout, "");
});

test("stop sends SIGTERM and waits for the launcher to exit", async () => {
  const signals = [];
  let alive = true;
  const code = await stopServer(record(3000, 42), {
    platform: "linux",
    kill: (pid, signal) => {
      signals.push([pid, signal]);
    },
    isAlive: () => alive,
    wait: async () => {
      alive = false;
    },
    log: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(signals, [[42, "SIGTERM"]]);

  const trees = [];
  alive = true;
  assert.equal(await stopServer(record(3000, 43), {
    platform: "win32",
    kill: () => assert.fail("no signal on Windows"),
    killTree: (pid) => trees.push(pid),
    isAlive: () => alive,
    wait: async () => {
      alive = false;
    },
    log: () => {},
  }), 0);
  assert.deepEqual(trees, [43], "the launcher's whole tree, not the launcher alone");

  signals.length = 0;
  alive = true;
  assert.equal(await stopServer({ ...record(3000, 42, 77), stopPid: 77, orphaned: true }, {
    platform: "linux",
    kill: (pid, signal) => {
      signals.push([pid, signal]);
    },
    isAlive: () => alive,
    wait: async () => {
      alive = false;
    },
    log: () => {},
  }), 0);
  assert.deepEqual(signals, [[77, "SIGTERM"]], "an orphaned Next.js server is signalled directly");

  const stuck = await stopServer(record(3000, 42), {
    platform: "linux",
    kill: () => {},
    isAlive: () => true,
    wait: async () => {},
    timeoutMs: 400,
    error: () => {},
  });
  assert.equal(stuck, 1);
});

test("stop of a service-managed server stops the service, never its tree", async () => {
  const stopped = [];
  const logs = [];
  const code = await stopServer(record(3000, 42), {
    platform: "win32",
    findService: () => ({ name: "aiti-pi-web", state: "Running", startName: "LocalSystem", pid: 7, selfInside: false }),
    stopService: async (name) => {
      stopped.push(name);
      return { ok: true, state: 1 };
    },
    killTree: () => assert.fail("the service's process tree must not be killed"),
    log: (message) => logs.push(message),
  });
  assert.equal(code, 0);
  assert.deepEqual(stopped, ["aiti-pi-web"]);
  assert.match(logs.join("\n"), /Windows service "aiti-pi-web"/);
});

test("stop names the service and the missing rights when the SCM denies it", async () => {
  const errors = [];
  const code = await stopServer(record(3000, 42), {
    platform: "win32",
    findService: () => ({ name: "aiti-pi-web", selfInside: false }),
    stopService: async () => ({ ok: false, reason: "denied", state: 4 }),
    error: (message) => errors.push(message),
  });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /administrator/i);
  assert.match(errors.join("\n"), /sc stop aiti-pi-web/);
});

test("stop inside the service (upgrade assistant) kills the tree instead", async () => {
  const trees = [];
  const code = await stopServer(record(3000, 43), {
    platform: "win32",
    findService: () => ({ name: "aiti-pi-web", selfInside: true }),
    stopService: async () => assert.fail("must not stop the service this CLI runs in"),
    killTree: (pid) => trees.push(pid),
    isAlive: () => false,
    log: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(trees, [43]);
});

test("stop explains the elevation problem when taskkill is denied", async () => {
  const errors = [];
  const code = await stopServer(record(3000, 42), {
    platform: "win32",
    findService: () => null,
    killTree: () => {
      const denied = new Error("Access is denied.");
      denied.code = "EACCES";
      throw denied;
    },
    error: (message) => errors.push(message),
  });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /elevated prompt/);
});

test("an update stops the managing service and starts it again afterwards", async () => {
  const events = [];
  const code = await withServiceWindow({
    platform: "win32",
    pkgDir: "/srv/app",
    listRecords: async () => [record(3000)],
    runningForInstall: async () => [record(3000)],
    findService: () => ({ name: "aiti-pi-web", selfInside: false }),
    stopService: async (name) => {
      events.push(`stop ${name}`);
      return { ok: true, state: 1 };
    },
    startService: async (name) => {
      events.push(`start ${name}`);
      return { ok: true, state: 4 };
    },
    log: () => {},
  }, async () => {
    events.push("update");
    return 0;
  });
  assert.equal(code, 0);
  assert.deepEqual(events, ["stop aiti-pi-web", "update", "start aiti-pi-web"]);
});

test("a failed update still starts the service again", async () => {
  const events = [];
  const code = await withServiceWindow({
    platform: "win32",
    pkgDir: "/srv/app",
    listRecords: async () => [record(3000)],
    runningForInstall: async () => [record(3000)],
    findService: () => ({ name: "aiti-pi-web", selfInside: false }),
    stopService: async () => ({ ok: true, state: 1 }),
    startService: async (name) => {
      events.push(`start ${name}`);
      return { ok: true, state: 4 };
    },
    log: () => {},
  }, async () => 1);
  assert.equal(code, 1);
  assert.deepEqual(events, ["start aiti-pi-web"]);
});

test("a service stop that throws is reported, not propagated", async () => {
  const errors = [];
  const starts = [];
  const code = await withServiceWindow({
    platform: "win32",
    pkgDir: "/srv/app",
    listRecords: async () => [record(3000)],
    runningForInstall: async () => [record(3000)],
    findService: () => ({ name: "aiti-pi-web", selfInside: false }),
    stopService: async () => {
      throw new Error("sc could not be spawned");
    },
    startService: async (name) => {
      starts.push(name);
      return { ok: true, state: 4 };
    },
    error: (message) => errors.push(message),
    log: () => {},
  }, async () => 0);
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /sc could not be spawned/);
  assert.deepEqual(starts, [], "nothing was stopped, so nothing is started");
});

test("install kind: global npm, npx cache or anything else", () => {
  const realpath = (p) => p.replace("/link-root", "/real-root");
  assert.equal(
    getInstallKind({ pkgDir: "/usr/lib/node_modules/@aiti-ai/pi-web", npmRoot: "/usr/lib/node_modules", realpath }),
    "global",
  );
  assert.equal(
    getInstallKind({ pkgDir: "/real-root/@aiti-ai/pi-web", npmRoot: "/link-root", realpath }),
    "global",
  );
  assert.equal(
    getInstallKind({ pkgDir: "/home/a/.npm/_npx/ab12/node_modules/@aiti-ai/pi-web", npmRoot: "/usr/lib/node_modules", realpath }),
    "npx",
  );
  assert.equal(getInstallKind({ pkgDir: "/src/pi-web", npmRoot: "/usr/lib/node_modules", realpath }), "other");
  assert.equal(
    getInstallKind({ pkgDir: "/home/a/.pnpm-global/5/node_modules/@aiti-ai/pi-web", npmRoot: "/usr/lib/node_modules", realpath }),
    "other",
  );
  assert.equal(getInstallKind({ pkgDir: "/usr/lib/node_modules/@aiti-ai/pi-web", npmRoot: null, realpath }), "other");
});

test("update decisions", async () => {
  const base = {
    currentVersion: "0.11.0",
    pkgDir: "/usr/lib/node_modules/@aiti-ai/pi-web",
    listRecords: () => [],
    formatRecord: (r) => r.url,
    fetchLatest: async () => "0.12.0",
    getNpmRoot: () => "/usr/lib/node_modules",
    realpath: (p) => p,
    log: () => {},
    error: () => {},
  };
  const installs = [];
  const install = (version) => {
    installs.push(version);
    return 0;
  };

  assert.equal(await runUpdate({ ...base, fetchLatest: async () => "0.11.0", install }), 0);
  assert.equal(await runUpdate({ ...base, check: true, install }), 0);
  assert.equal(await runUpdate({ ...base, fetchLatest: async () => { throw new Error("offline"); }, install }), 1);
  assert.equal(await runUpdate({
    ...base,
    listRecords: () => [record(3000)],
    runningForInstall: async () => [record(3000)],
    install,
  }), 1);
  assert.equal(await runUpdate({ ...base, pkgDir: "/home/a/.npm/_npx/x/node_modules/@aiti-ai/pi-web", install }), 1);
  assert.equal(await runUpdate({ ...base, pkgDir: "/src/pi-web", install }), 1);
  assert.deepEqual(installs, []);

  assert.equal(await runUpdate({ ...base, install }), 0);
  assert.deepEqual(installs, ["0.12.0"]);
  assert.equal(await runUpdate({ ...base, install: () => 7 }), 1);
  // Windows reports EBUSY as a negative exit code (-4082); still a plain 1.
  assert.equal(await runUpdate({ ...base, install: () => -4082 }), 1);
  assert.equal(await runUpdate({ ...base, install: () => null }), 1);
});

test("update refuses to install while a process still holds the dir", async () => {
  const errors = [];
  let installed = false;
  const code = await runUpdate({
    currentVersion: "0.11.0",
    pkgDir: "/usr/lib/node_modules/@aiti-ai/pi-web",
    listRecords: () => [],
    formatRecord: (r) => r.url,
    fetchLatest: async () => "0.12.0",
    getNpmRoot: () => "/usr/lib/node_modules",
    realpath: (p) => p,
    findHolders: () => [
      { pid: 4242, name: "node.exe", command: "node ...\\pi-web\\bin\\pi-web.js wrapper --config x.json" },
    ],
    install: () => {
      installed = true;
      return 0;
    },
    log: () => {},
    error: (line) => errors.push(line),
  });
  assert.equal(code, 1);
  assert.equal(installed, false, "npm must not run while the dir is locked");
  assert.match(errors.join("\n"), /still in use/);
  assert.match(errors.join("\n"), /pid 4242/);
  assert.match(errors.join("\n"), /detached agent sessions/);
});

test("update verifies the version npm actually left on disk", async (t) => {
  const npmRoot = tempDir(t);
  const pkgDir = path.join(npmRoot, "@aiti-ai", "pi-web");
  fs.mkdirSync(pkgDir, { recursive: true });
  const writeVersion = (version) =>
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ version }));
  const base = {
    currentVersion: "0.11.0",
    pkgDir,
    listRecords: () => [],
    formatRecord: (r) => r.url,
    fetchLatest: async () => "0.12.0",
    getNpmRoot: () => npmRoot,
    realpath: (p) => p,
    log: () => {},
    error: () => {},
  };

  // npm exits 0 but the registry served the old version (lagging mirror).
  writeVersion("0.11.0");
  assert.equal(await runUpdate({ ...base, install: () => 0 }), 1);

  writeVersion("0.12.0");
  assert.equal(await runUpdate({ ...base, install: () => 0 }), 0);
  // The mutex is released on success, and on failure too.
  const lockPath = path.join(npmRoot, "@aiti-ai", ".pi-web-update.lock");
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(await runUpdate({ ...base, install: () => 1 }), 1);
  assert.equal(fs.existsSync(lockPath), false);
});

test("windows install holders are read from process command lines", () => {
  const pkg = "C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@aiti-ai\\pi-web";
  const rows = [
    {
      ProcessId: 100,
      Name: "node.exe",
      CommandLine: `node ${pkg}\\node_modules\\next\\dist\\bin\\next start -p 30141`,
    },
    { ProcessId: 200, Name: "node.exe", CommandLine: `node ${pkg}\\bin\\pi-web.js wrapper --config x.json` },
    { ProcessId: 300, Name: "System", CommandLine: null },
    { ProcessId: 400, Name: "node.exe", CommandLine: `node ${pkg.toLowerCase()}\\bin\\pi-web.js update` },
    // A shell whose script text mentions the path is not holding the directory.
    {
      ProcessId: 500,
      Name: "powershell.exe",
      CommandLine: `"powershell.exe" -c "$pkg='${pkg}' ; pi-web update"`,
    },
  ];
  // PowerShell output arrives base64-encoded so non-ASCII paths survive.
  const fakeRun = () => ({ status: 0, stdout: Buffer.from(JSON.stringify(rows), "utf8").toString("base64") });
  const holders = findInstallHolders(`${pkg}\\`, { platform: "win32", spawnSync: fakeRun, selfPid: 400 });
  assert.deepEqual(holders.map((holder) => holder.pid), [100, 200]);
  assert.deepEqual(
    findInstallHolders("C:\\x\\@aiti-ai\\pi-web", { platform: "linux", spawnSync: fakeRun }),
    [],
  );
});

test("install dir containment follows platform separator rules", () => {
  assert.equal(isInsideDir("C:\\npm\\pi-web", "c:\\NPM\\pi-web\\bin", { platform: "win32" }), true);
  assert.equal(isInsideDir("C:\\npm\\pi-web", "C:\\npm\\pi-web", { platform: "win32" }), true);
  assert.equal(isInsideDir("C:\\npm\\pi-web", "C:\\npm\\pi-webx", { platform: "win32" }), false);
  assert.equal(isInsideDir("/usr/lib/pi-web", "/usr/lib/pi-web/bin", { platform: "linux" }), true);
  assert.equal(isInsideDir("/usr/lib/pi-web", "/usr/lib/pi-web-old", { platform: "linux" }), false);
});

test("update refuses when the shell works inside the install dir (Windows)", async () => {
  const errors = [];
  let installed = false;
  const base = {
    currentVersion: "0.11.0",
    pkgDir: "/usr/lib/node_modules/@aiti-ai/pi-web",
    listRecords: () => [],
    formatRecord: (r) => r.url,
    fetchLatest: async () => "0.12.0",
    getNpmRoot: () => "/usr/lib/node_modules",
    realpath: (p) => p,
    findHolders: () => [],
    log: () => {},
    error: (line) => errors.push(line),
  };

  assert.equal(
    await runUpdate({
      ...base,
      platform: "win32",
      cwd: "/usr/lib/node_modules/@aiti-ai/pi-web/bin",
      install: () => {
        installed = true;
        return 0;
      },
    }),
    1,
  );
  assert.equal(installed, false);
  assert.match(errors.join("\n"), /inside the install directory/);

  // Anywhere else keeps working.
  assert.equal(await runUpdate({ ...base, platform: "win32", cwd: "/home/a", install: () => 0 }), 0);
});

test("update lock is exclusive per installation and ignores stale holders", (t) => {
  const root = tempDir(t);
  const pkgDir = path.join(root, "@aiti-ai", "pi-web");
  fs.mkdirSync(pkgDir, { recursive: true });
  const lockPath = path.join(root, "@aiti-ai", ".pi-web-update.lock");

  const first = acquireUpdateLock(pkgDir, { pid: 1111, now: new Date("2026-01-01T00:00:00Z"), isAlive: () => true });
  assert.equal(first.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, "utf8")), {
    pid: 1111,
    startedAt: "2026-01-01T00:00:00.000Z",
  });

  const second = acquireUpdateLock(pkgDir, { pid: 2222, isAlive: () => true });
  assert.equal(second.ok, false);
  assert.equal(second.holder.pid, 1111);

  // The owner may re-enter; a dead owner is stale and gets replaced.
  assert.equal(acquireUpdateLock(pkgDir, { pid: 1111, isAlive: () => true }).ok, true);
  const stale = acquireUpdateLock(pkgDir, { pid: 2222, isAlive: () => false });
  assert.equal(stale.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid, 2222);

  // Releasing an older owner must not delete someone else's lock.
  first.release();
  assert.equal(fs.existsSync(lockPath), true);
  stale.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test("start-up probe only honours a live update lock", (t) => {
  const root = tempDir(t);
  const pkgDir = path.join(root, "@aiti-ai", "pi-web");
  fs.mkdirSync(pkgDir, { recursive: true });
  const lockPath = path.join(root, "@aiti-ai", ".pi-web-update.lock");

  assert.equal(findActiveUpdateLock(pkgDir, { isAlive: () => true }), null);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 777, startedAt: "2026-01-01T00:00:00.000Z" }));
  assert.deepEqual(findActiveUpdateLock(pkgDir, { isAlive: () => true }), {
    pid: 777,
    startedAt: "2026-01-01T00:00:00.000Z",
    lockPath,
  });
  assert.equal(findActiveUpdateLock(pkgDir, { isAlive: () => false }), null, "stale pid is ignored");
  fs.writeFileSync(lockPath, "{not json");
  assert.equal(findActiveUpdateLock(pkgDir, { isAlive: () => true }), null);
});

test("update refuses a second concurrent run", async () => {  const errors = [];
  const code = await runUpdate({
    currentVersion: "0.11.0",
    pkgDir: "/usr/lib/node_modules/@aiti-ai/pi-web",
    listRecords: () => [],
    formatRecord: (r) => r.url,
    fetchLatest: async () => "0.12.0",
    getNpmRoot: () => "/usr/lib/node_modules",
    realpath: (p) => p,
    acquireLock: () => ({ ok: false, holder: { pid: 999, startedAt: "2026-01-01T00:00:00.000Z" }, lockPath: "/x/.pi-web-update.lock", release: () => {} }),
    install: () => 0,
    log: () => {},
    error: (line) => errors.push(line),
  });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /Another `pi-web update` is running \(pid 999/);
  assert.match(errors.join("\n"), /delete \/x\/.pi-web-update.lock/);
});

function fakeNpmChild({ code, output = "" }) {
  const child = new EventEmitter();
  const open = () => {
    const stream = new EventEmitter();
    stream.setEncoding = () => {};
    return stream;
  };
  child.stdout = open();
  child.stderr = open();
  process.nextTick(() => {
    if (output) child.stderr.emit("data", output);
    child.emit("close", code);
  });
  return child;
}

async function runRetryScenario({ outputs, platform = "win32" }) {
  let calls = 0;
  const code = await runNpmInstall("9.9.9", {
    platform,
    spawnChild: () => {
      const step = outputs[Math.min(calls, outputs.length - 1)];
      calls += 1;
      return fakeNpmChild(step);
    },
    wait: async () => {},
    stdout: { write() {} },
    stderr: { write() {} },
    log: () => {},
  });
  return { code, calls };
}

test("npm install retries a locked install dir on Windows", async () => {
  const locked = { code: -4082, output: "npm error code EBUSY\nnpm error syscall rename" };
  const done = { code: 0, output: "changed 1 package" };

  const recovered = await runRetryScenario({ outputs: [locked, locked, done] });
  assert.deepEqual(recovered, { code: 0, calls: 3 });

  const exhausted = await runRetryScenario({ outputs: [locked] });
  assert.deepEqual(exhausted, { code: 1, calls: 4 }, "one attempt plus three retries");

  const notLocked = { code: 1, output: "npm error 404 Not Found" };
  assert.deepEqual(await runRetryScenario({ outputs: [notLocked] }), { code: 1, calls: 1 });

  assert.deepEqual(
    await runRetryScenario({ outputs: [locked], platform: "linux" }),
    { code: 1, calls: 1 },
    "no retries away from Windows",
  );
});

// ---- archive channel (release-archive installs via install.sh / install.ps1) ----

test("release platform and asset naming match the build script", () => {
  assert.equal(releasePlatform("linux"), "linux");
  assert.equal(releasePlatform("darwin"), "darwin");
  assert.equal(releasePlatform("win32"), "win");
  assert.equal(archiveAssetName("v1.2.3"), "aiti-web-v1.2.3-universal.tar.xz");
  assert.equal(archiveAssetName("v1.2.3", { platform: "win32", arch: "x64" }), "aiti-web-v1.2.3-universal.tar.xz");
  assert.equal(archiveAssetName("v1.2.3", { platform: "darwin", arch: "arm64" }), "aiti-web-v1.2.3-universal.tar.xz");
});

test("archive channel detection via RELEASE.txt", (t) => {
  const dir = tempDir(t);
  assert.equal(isArchiveInstall(dir), false);
  fs.writeFileSync(path.join(dir, "RELEASE.txt"), "version=0.15.7\nplatform=linux-x64\n");
  assert.equal(isArchiveInstall(dir), true);
});

test("release sources: GitHub primary with Gitee fallback, forced mirror respected", async () => {
  const good = { tag_name: "v9.9.9", assets: [{ name: "checksums.txt", browser_download_url: "mem://c" }] };
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    if (url.includes("api.github.com")) throw new Error("github down");
    return good;
  };

  const auto = await fetchLatestArchiveRelease({ fetchJson, env: {} });
  assert.equal(auto.tag, "v9.9.9");
  assert.equal(auto.source.includes("Gitee"), true);
  // Channels come first: the release-channel probe (aiti.pw/releases.json) runs
  // even when it yields no channel, then the registry sources in order.
  assert.equal(calls.length, 3);
  assert.match(calls[0], /aiti\.pw\/releases\.json/);
  assert.match(calls[1], /api\.github\.com/);
  assert.match(calls[2], /gitee\.com/);

  calls.length = 0;
  await assert.rejects(
    fetchLatestArchiveRelease({ fetchJson, env: { AITI_MIRROR: "github" } }),
    /github down/,
  );
  assert.equal(calls.length, 2, "channel probe + the only allowed source");

  calls.length = 0;
  const forced = await fetchLatestArchiveRelease({
    fetchJson,
    env: { AITI_MIRROR: "gitee", AITI_GITEE_REPO: "aiti-ai/aiti-ai" },
  });
  assert.equal(forced.tag, "v9.9.9");
  assert.equal(calls.length, 2);
  assert.match(calls[1], /gitee\.com\/api\/v5\/repos\/aiti-ai\/aiti-ai/);
});

test("fork-suffixed release tags (vX.Y.Z-aiti.N) flow through the archive channel", async () => {
  const release = { tag_name: "v0.16.0-aiti.1", assets: [{ name: "checksums.txt", browser_download_url: "mem://c" }] };
  const rel = await fetchLatestArchiveRelease({
    fetchJson: async () => release,
    env: { AITI_MIRROR: "github" },
  });
  assert.equal(rel.tag, "v0.16.0-aiti.1");
  assert.match(
    archiveAssetName(rel.tag, { platform: "linux", arch: "x64" }),
    /^aiti-web-v0\.16\.0-aiti\.1-universal\.tar\.xz$/,
  );
  // dpkg-style ordering via the bin's own copy of the comparator
  assert.equal(isNewerStableVersion("0.16.0-aiti.1", "0.16.0"), true);
  assert.equal(isNewerStableVersion("0.16.1", "0.16.0-aiti.3"), true);
  assert.equal(isNewerStableVersion("0.16.0", "0.16.0-aiti.1"), false);
  assert.equal(isNewerStableVersion("0.16.0-aiti.1", "0.15.7"), true);
});

test("archive channel still rejects non-v and malformed tags", async () => {
  const bad = { tag_name: "aiti-v0.16.0", assets: [{ name: "checksums.txt", browser_download_url: "mem://c" }] };
  await assert.rejects(
    fetchLatestArchiveRelease({ fetchJson: async () => bad, env: { AITI_MIRROR: "github" } }),
    /missing tag_name\/assets/,
  );
});

// Sets up a fake archive install (old app dir with RELEASE.txt + PATH launcher
// symlink) and an in-memory release payload holding a real tarball.
function archiveFixture(t, { split = false, shaOverride } = {}) {
  const dir = tempDir(t);
  const installRoot = path.join(dir, ".aiti");
  const oldApp = path.join(installRoot, "aiti-web-v0.1.0");
  fs.mkdirSync(path.join(oldApp, "bin"), { recursive: true });
  fs.writeFileSync(path.join(oldApp, "package.json"), JSON.stringify({ version: "0.1.0" }));
  fs.writeFileSync(
    path.join(oldApp, "RELEASE.txt"),
    `version=0.1.0\nplatform=universal\nbuiltAt=now\n`,
  );

  const staging = path.join(dir, "staging", "aiti-web");
  fs.mkdirSync(path.join(staging, "bin"), { recursive: true });
  fs.mkdirSync(path.join(staging, ".next"), { recursive: true });
  // A real release archive is a prebuilt tree: the two-phase prefetch verifies
  // the staged RELEASE.txt, .next/BUILD_ID and the staged CLI's own --version
  // before it is allowed to swap, so the fixture must look like one.
  fs.writeFileSync(path.join(staging, "RELEASE.txt"), `version=0.2.0\nplatform=universal\nbuiltAt=now\n`);
  fs.writeFileSync(path.join(staging, ".next", "BUILD_ID"), "fixture-build\n");
  fs.writeFileSync(path.join(staging, "bin", "pi-web.js"), "#!/usr/bin/env node\nconsole.log('0.2.0');\n");
  const assetName = archiveAssetName("v0.2.0");
  const archivePath = path.join(dir, assetName);
  // The product extracts with System32's bsdtar on Windows; the `tar` on a Git
  // Bash PATH is GNU tar, which reads "D:\..." as a remote "host:path".
  const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  assert.equal(spawnSync(tar, ["-czf", archivePath, "-C", path.dirname(staging), "aiti-web"]).status, 0);
  const archive = fs.readFileSync(archivePath);
  const sha = shaOverride ?? sha256File(archivePath);

  const assetEntry = (name, body) => {
    const url = `mem://${name}`;
    return { entry: { name, browser_download_url: url }, url, body };
  };
  const assets = [];
  const blobs = new Map();
  const addAsset = (name, body) => {
    const { entry, url, body: data } = assetEntry(name, body);
    assets.push(entry);
    blobs.set(url, data);
  };
  if (split) {
    const half = Math.ceil(archive.length / 2);
    addAsset(`${assetName}.part-1`, archive.subarray(0, half));
    addAsset(`${assetName}.part-2`, archive.subarray(half));
    addAsset(`${assetName}.split`, Buffer.from("2\n"));
  } else {
    addAsset(assetName, archive);
  }
  addAsset("checksums.txt", Buffer.from(`${sha}  ${assetName}\n`));

  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const launcher = path.join(binDir, "pi-web");
  fs.symlinkSync(path.join(oldApp, "bin", "pi-web.js"), launcher);

  const logs = [];
  const errors = [];
  const base = {
    check: false,
    currentVersion: "0.1.0",
    pkgDir: oldApp,
    listRecords: async () => [],
    formatRecord: (r) => r.url,
    argv1: launcher,
    env: { LOCALAPPDATA: path.join(dir, "localappdata") },
    fetchLatestRelease: async () => ({ source: "GitHub (aiti-ai/aiti-ai)", tag: "v0.2.0", assets }),
    fetchBuffer: async (url) => {
      const blob = blobs.get(url);
      if (!blob) throw new Error(`no blob for ${url}`);
      return blob;
    },
    log: (m) => logs.push(m),
    error: (m) => errors.push(m),
  };
  return { base, dir, installRoot, oldApp, launcher, logs, errors };
}

test("archive update: --check reports, full run swaps dirs and repoints the launcher", async (t) => {
  const { base, installRoot, oldApp, launcher, errors } = archiveFixture(t);

  assert.equal(await runUpdate({ ...base, check: true }), 0);
  assert.equal(errors.length, 0);
  assert.equal(fs.existsSync(path.join(installRoot, "aiti-web-v0.2.0")), false);

  assert.equal(await runUpdate(base), 0);
  const newApp = path.join(installRoot, "aiti-web-v0.2.0");
  assert.equal(fs.existsSync(path.join(newApp, "bin", "pi-web.js")), true);
  // The two-phase commit keeps the previous tree as the `--rollback` target.
  assert.equal(fs.existsSync(oldApp), true, "previous install kept for rollback");
  if (process.platform === "win32") {
    // Windows has no PATH symlink: the updater rewrites the WindowsApps .cmd shim.
    const shim = path.join(base.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "pi-web.cmd");
    assert.equal(fs.readFileSync(shim, "utf8").includes(path.join(newApp, "bin", "pi-web.js")), true);
  } else {
    assert.equal(fs.readlinkSync(launcher), path.join(newApp, "bin", "pi-web.js"));
  }
  assert.equal(errors.length, 0);
});

test("archive update reassembles split uploads before verification", async (t) => {
  const { base, installRoot, oldApp, errors } = archiveFixture(t, { split: true });

  assert.equal(await runUpdate(base), 0);
  assert.equal(fs.existsSync(path.join(installRoot, "aiti-web-v0.2.0", "bin", "pi-web.js")), true);
  assert.equal(fs.existsSync(oldApp), true, "previous install kept for rollback");
  assert.equal(errors.length, 0);
});

test("archive update refuses a checksum mismatch without touching the install", async (t) => {
  const badSha = "0".repeat(64);
  const { base, installRoot, oldApp, launcher, errors } = archiveFixture(t, { shaOverride: badSha });

  const code = await runUpdate(base);
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /sha256 mismatch/);
  assert.equal(fs.existsSync(oldApp), true, "old install kept");
  assert.equal(fs.existsSync(path.join(installRoot, "aiti-web-v0.2.0")), false, "no partial swap");
  assert.equal(fs.readlinkSync(launcher), path.join(oldApp, "bin", "pi-web.js"), "launcher untouched");
});

test("recordReferencesInstall only blocks servers that belong to the install", () => {
  const row = record(3000, 4242);
  // A record with no usable pid never blocks.
  assert.equal(recordReferencesInstall({ ...row, pid: 0 }, "/srv/app"), false);
  // A dead process cannot be holding the install: its record is stale.
  assert.equal(recordReferencesInstall(row, "/srv/app", { platform: "linux", isAlive: () => false }), false);
  // Non-linux, alive but not inspectable: blocking is the safe side.
  const uninspectable = { isAlive: () => true, spawnSync: () => ({ stdout: "", stderr: "" }) };
  assert.equal(recordReferencesInstall(row, "/srv/app", { platform: "win32", ...uninspectable }), true);
  assert.equal(recordReferencesInstall(row, "/srv/app", { platform: "darwin", ...uninspectable }), true);
  // A record that names its install is decided by path alone, no OS probe.
  const noProbe = {
    platform: "linux",
    isAlive: () => { throw new Error("must not probe the process"); },
    readlink: () => { throw new Error("must not read /proc"); },
    readFile: () => { throw new Error("must not read /proc"); },
  };
  assert.equal(recordReferencesInstall({ ...row, installDir: "/srv/app" }, "/srv/app", noProbe), true);
  assert.equal(recordReferencesInstall({ ...row, installDir: "/opt/other" }, "/srv/app", noProbe), false);
  // Windows compares install paths case-insensitively.
  const winRow = { ...row, installDir: "C:\\Users\\Night\\AppData\\Roaming\\npm\\node_modules\\@aiti-ai\\pi-web" };
  assert.equal(recordReferencesInstall(winRow, "c:\\users\\night\\appdata\\roaming\\npm\\node_modules\\@aiti-ai\\pi-web", { platform: "win32" }), true);
  // Linux: /proc/<pid>/cwd pointing at the install blocks.
  assert.equal(recordReferencesInstall(row, "/srv/app", {
    platform: "linux",
    isAlive: () => true,
    readlink: () => "/srv/app/",
    readFile: () => "",
  }), true);
  // A command line that mentions the install blocks too (npx/global launchers).
  // The matcher compares host-resolved paths, so the fixture spells the install
  // the way the host resolves the POSIX install dir (a drive path on Windows).
  assert.equal(recordReferencesInstall(row, "/srv/app", {
    platform: "linux",
    isAlive: () => true,
    readlink: () => "/",
    readFile: () => `/usr/bin/node\0${path.resolve("/srv/app")}/bin/pi-web.js\0`,
  }), true);
  // A live process that demonstrably runs elsewhere does not block.
  assert.equal(recordReferencesInstall(row, "/srv/app", {
    platform: "linux",
    isAlive: () => true,
    readlink: () => "/home/someone/other",
    readFile: () => "/usr/bin/node\0/opt/other/bin/pi-web.js\0",
  }), false);
  // A sibling directory sharing the prefix does not count as the install.
  assert.equal(recordReferencesInstall(row, "/srv/app", {
    platform: "linux",
    isAlive: () => true,
    readlink: () => "/",
    readFile: () => "/usr/bin/node\0/srv/app-dev/bin/pi-web.js\0",
  }), false);
  // An orphaned record (launcher gone, Next.js child alive) is matched against
  // the live child (`stopPid`), not the dead launcher pid.
  const orphan = { ...row, pid: 4242, nextPid: 4243, stopPid: 4243, orphaned: true };
  assert.equal(recordReferencesInstall(orphan, "/srv/app", {
    platform: "linux",
    isAlive: (pid) => pid === 4243,
    readlink: () => "/",
    readFile: (file) => {
      assert.match(file, /\/proc\/4243\/cmdline/);
      return `/usr/bin/node\0${path.resolve("/srv/app")}/node_modules/next/dist/bin/next\0start\0`;
    },
  }), true);
  assert.equal(recordReferencesInstall(orphan, "/srv/app", {
    platform: "win32",
    isAlive: (pid) => pid === 4243,
    spawnSync: (_command, args) => ({
      stdout: String(args.join(" ")).includes("ProcessId=4243")
        ? `node ${path.resolve("/srv/app")}\\node_modules\\next\\dist\\bin\\next start`
        : "",
    }),
  }), true, "the launcher pid is gone; only the live child is inspected");
  assert.equal(recordReferencesInstall(orphan, "/srv/app", {
    platform: "win32",
    isAlive: (pid) => pid === 4243,
    spawnSync: () => ({ stdout: "" }),
  }), true, "alive but uninspectable stays conservative");
  // Restricted /proc while the process exists: block.
  assert.equal(recordReferencesInstall(row, "/srv/app", {
    platform: "linux",
    isAlive: () => true,
    readlink: () => { throw new Error("EACCES"); },
    readFile: () => { throw new Error("EACCES"); },
  }), true);
});

test("runningForInstall filters records through the matcher", async () => {
  const rows = [record(3000, 1), record(3001, 0)];
  const seen = await runningForInstall(() => rows, "/srv/app", {
    platform: "linux",
    readlink: () => "/srv/app",
    readFile: () => "",
  });
  assert.deepEqual(seen.map((r) => r.port), [3000]);
});

test("archive update refuses to run while a server is up", async (t) => {
  const fixture = archiveFixture(t);
  const { base, oldApp, errors } = fixture;
  const code = await runUpdate({
    ...base,
    listRecords: async () => [record(3000)],
    // The running check itself is injectable: the guard wiring is what this test pins.
    runningForInstall: async () => [record(3000)],
  });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /pi-web stop/);
  assert.equal(fs.existsSync(oldApp), true);
});

test("archive update surfaces source failures as exit 1", async (t) => {
  const dir = tempDir(t);
  const oldApp = path.join(dir, "aiti-web-v0.1.0");
  fs.mkdirSync(oldApp, { recursive: true });
  fs.writeFileSync(path.join(oldApp, "RELEASE.txt"), "version=0.1.0\nplatform=linux-x64\n");
  const errors = [];
  const code = await runUpdate({
    check: true,
    currentVersion: "0.1.0",
    pkgDir: oldApp,
    listRecords: async () => [],
    formatRecord: (r) => r.url,
    fetchLatestRelease: async () => {
      throw new Error("all sources down");
    },
    log: () => {},
    error: (m) => errors.push(m),
  });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /all sources down/);
});
