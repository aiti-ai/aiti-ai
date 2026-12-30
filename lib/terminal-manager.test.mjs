import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runInNewContext } from "node:vm";
import { setTimeout as delay } from "node:timers/promises";
import ts from "typescript";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../", import.meta.url)) } });
const { createTerminal, getTerminalCwd, hasTerminal, killTerminal, shellEnvironment, subscribeTerminal, terminalChecks, terminalShell, TERMINAL_RECONNECT_MS } = await jiti.import("./terminal-manager.ts");
const { GET } = await jiti.import("../app/api/terminal/events/route.ts");
const { GET: bufferedGET } = await jiti.import("../app/api/terminal/[id]/buffered/route.ts");
const agentPageEvents = await jiti.import("./agent-page-events.ts");
const projectCommandEnv = await jiti.import("./project-command-env.ts");
const terminalInputOrder = await jiti.import("./terminal-input-order.ts");
// The vm harnesses below run the whole module where a test needs module-wide fakes: a node-pty that
// fails to load or records its kills, Windows as the platform, the timers and the clock. They
// require() terminal-manager's imports; the SDK is ESM-only, so they get this stub.
const piSdkStub = { getPowerShellConfig() { throw new Error("No PowerShell executable found."); } };
/** Lets an expiry that is waiting for its foreground check finish. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A ConPTY shell outlives killTerminal by a moment: a worker that ends while a
// just-killed shell is still exiting keeps its libuv child handle and never exits.
test.after(async () => {
  const deadline = Date.now() + 5_000;
  while (process.getActiveResourcesInfo().includes("ProcessWrap") && Date.now() < deadline) await delay(100);
});

test("native module load failures are deferred until creation and include repair instructions", async () => {
  const require = createRequire(import.meta.url);
  const paths = await jiti.import("./paths.ts");
  const source = readFileSync(new URL("./terminal-manager.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports = {};
  runInNewContext(outputText, { exports, process, require(id) {
    if (id === "node-pty") throw new Error("Cannot find module pty.node");
    if (id === "./agent-page-events") return agentPageEvents;
    if (id === "@earendil-works/pi-coding-agent") return piSdkStub;
    if (id === "./project-command-env") return projectCommandEnv;
    if (id === "./terminal-input-order") return terminalInputOrder;
    return id === "./paths" ? paths : require(id);
  } });
  assert.equal(exports.hasTerminal("missing"), false);
  assert.throws(() => exports.createTerminal(process.cwd(), 80, 24), (error) => {
    assert.match(error.message, /native terminal module/);
    assert.match(error.message, /npm rebuild node-pty --build-from-source --ignore-scripts=false --foreground-scripts/);
    assert.match(error.message, /Cannot find module pty.node/);
    return true;
  });
});

test("shell environment defaults to UTF-8 locale when the host has none", () => {
  const envWithoutLocale = Object.fromEntries(Object.entries(process.env).filter(([k]) => !["LANG", "LC_ALL", "LC_CTYPE"].includes(k)));
  assert.equal(shellEnvironment(envWithoutLocale, process.platform).LANG, "C.UTF-8");
});

test("shell environment preserves a case-insensitive Windows locale", () => {
  const rawEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !["lang", "lc_all", "lc_ctype"].includes(key.toLowerCase())));
  rawEnv.lang = "zh_CN.UTF-8";
  const envWithLocale = new Proxy(rawEnv, {
    get(target, key) {
      if (typeof key !== "string") return Reflect.get(target, key);
      const match = Object.keys(target).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
      return match ? target[match] : undefined;
    },
  });
  const env = shellEnvironment(envWithLocale, process.platform);
  assert.equal(env.lang, "zh_CN.UTF-8");
  assert.equal("LANG" in env, false);
});

test("Windows terminals close without a signal or a SIGKILL fallback (#1560)", async () => {
  const require = createRequire(import.meta.url);
  const paths = await jiti.import("./paths.ts");
  const source = readFileSync(new URL("./terminal-manager.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const killCalls = [];
  // node-pty's WindowsTerminal throws "Signals not supported on windows." for any signal.
  const makePty = () => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill(...args) { if (args[0]) throw new Error("Signals not supported on windows."); killCalls.push(args); } });
  const fakeRequire = (id) => {
    if (id === "node-pty") return { spawn: () => makePty() };
    if (id === "@earendil-works/pi-coding-agent") return piSdkStub;
    if (id === "./project-command-env") return projectCommandEnv;
    if (id === "./terminal-input-order") return terminalInputOrder;
    if (id === "./paths") return paths;
    return require(id);
  };
  const timers = [];
  const fakeSetTimeout = (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer; };
  const exports = {};
  runInNewContext(outputText, { exports, process: { ...process, env: { ComSpec: "cmd.exe" }, once() {}, platform: "win32" }, require: fakeRequire, setTimeout: fakeSetTimeout, clearTimeout() {}, console });
  const forced = exports.createTerminal(process.cwd(), 80, 24);
  const plain = exports.createTerminal(process.cwd(), 80, 24);
  timers.length = 0;
  assert.equal(exports.killTerminal(forced, true), true);
  assert.equal(exports.killTerminal(plain), true);
  assert.deepEqual(killCalls, [[], []]);
  assert.equal(timers.length, 0);
});

test("shell environment omits the web login password", () => {
  const env = { ...process.env, PI_WEB_PASSWORD: "web-login-password", PI_USER_SETTING: "preserved" };
  const shellEnv = shellEnvironment(env, process.platform);
  assert.equal("PI_WEB_PASSWORD" in shellEnv, false);
  assert.equal(shellEnv.PI_USER_SETTING, "preserved");
});

test("shell environment strips the host runtime variables agent bash strips (#2181)", () => {
  const env = {
    ...process.env,
    PORT: "30141",
    NODE_ENV: "production",
    NEXT_RUNTIME: "nodejs",
    PI_WEB_PASSWORD: "web-login-password",
    PI_USER_SETTING: "preserved",
  };
  const shellEnv = shellEnvironment(env, process.platform);
  assert.equal("PORT" in shellEnv, false);
  assert.equal("NODE_ENV" in shellEnv, false);
  assert.equal("NEXT_RUNTIME" in shellEnv, false);
  assert.equal("PI_WEB_PASSWORD" in shellEnv, false);
  assert.equal(shellEnv.PI_USER_SETTING, "preserved");
});

test("Windows terminal environment strips PORT whatever its casing", () => {
  const shellEnv = shellEnvironment({ Path: "C:\\Windows", Port: "30141" }, "win32");
  assert.equal("Port" in shellEnv, false);
});

/** The file and args a new terminal starts, on a given platform, with pi's PowerShell resolution faked. */
function spawnedShell({ platform, env, powerShell }) {
  let powerShellLookups = 0;
  const shell = terminalShell(platform, env, () => {
    powerShellLookups++;
    if (!powerShell) throw new Error("No PowerShell executable found.");
    return { shell: powerShell, args: ["-NoProfile", "-Command"] };
  });
  return { ...shell, powerShellLookups };
}

test("a Windows terminal starts PowerShell as pi resolves it, then ComSpec, then cmd.exe", () => {
  const comSpec = "C:\\Windows\\system32\\cmd.exe";
  // pi's getPowerShellConfig() prefers PowerShell 7 and returns where's WindowsApps alias as is.
  const pwsh = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe";
  assert.deepEqual(
    spawnedShell({ platform: "win32", env: { ComSpec: comSpec }, powerShell: pwsh }),
    { file: pwsh, args: [], powerShellLookups: 1 },
    "interactive: none of the powershell tool's -Command arguments",
  );
  assert.deepEqual(
    spawnedShell({ platform: "win32", env: { ComSpec: comSpec }, powerShell: null }),
    { file: comSpec, args: [], powerShellLookups: 1 },
  );
  assert.deepEqual(
    spawnedShell({ platform: "win32", env: {}, powerShell: null }),
    { file: "cmd.exe", args: [], powerShellLookups: 1 },
  );
});

test("a non-Windows terminal starts $SHELL as a login shell and never looks for PowerShell", () => {
  assert.deepEqual(
    spawnedShell({ platform: "linux", env: { SHELL: "/usr/bin/zsh" }, powerShell: "pwsh" }),
    { file: "/usr/bin/zsh", args: ["-l"], powerShellLookups: 0 },
  );
  assert.deepEqual(
    spawnedShell({ platform: "darwin", env: {}, powerShell: "pwsh" }),
    { file: "/bin/sh", args: ["-l"], powerShellLookups: 0 },
  );
});

test("native PTY starts after install and repeated creation reuses the same workspace process", (t) => {
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  // ConPTY does not expose the shell's pid here (node-pty reports 0).
  if (process.platform === "win32") assert.equal(typeof record.pty.pid, "number");
  else assert.ok(record.pty.pid > 0);
  assert.equal(getTerminalCwd(id), process.cwd());
  assert.equal(createTerminal(process.cwd(), 100, 30, id), id);
  assert.strictEqual(globalThis.__piWebTerminals.get(id), record);
  assert.throws(() => createTerminal(process.cwd() + "/other", 80, 24, id), /different workspace/);
  assert.ok(record.cleanupTimer, "unclaimed creations have a lease");
});

test("connected terminals outlive the grace period; only the last disconnect starts expiry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // A shell just started may still be running its profile's commands.
  t.mock.method(terminalChecks, "runsForegroundProgram", async () => false);
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const first = subscribeTerminal(id, () => {});
  const second = subscribeTerminal(id, () => {});
  first.unsubscribe();
  t.mock.timers.tick(TERMINAL_RECONNECT_MS * 2);
  assert.ok(hasTerminal(id));
  second.unsubscribe();
  t.mock.timers.tick(TERMINAL_RECONNECT_MS - 1);
  assert.ok(hasTerminal(id));
  const resumed = subscribeTerminal(id, () => {});
  t.mock.timers.tick(TERMINAL_RECONNECT_MS);
  assert.ok(hasTerminal(id));
  resumed.unsubscribe();
  t.mock.timers.tick(TERMINAL_RECONNECT_MS);
  await settle();
  assert.equal(hasTerminal(id), false);
});

test("unclaimed creations expire without requiring a browser cleanup request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(terminalChecks, "runsForegroundProgram", async () => false);
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  // ConPTY starts the shell asynchronously; jumping the mocked clock before it
  // attached terminates the pty instead of firing the lease.
  if (process.platform === "win32") await delay(300);
  t.mock.timers.tick(TERMINAL_RECONNECT_MS);
  await settle();
  assert.equal(hasTerminal(id), false);
});

test("one stream resumes each terminal from its offset and cancellation releases the connection lease", async (t) => {
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  record.backlog = "old\r\nnew\r\n";
  record.offset = record.backlog.length;
  const response = await GET(new Request(`http://localhost/events?t=${id}:5&t=gone`));
  const reader = response.body.getReader();
  await reader.read();
  const replay = new TextDecoder().decode((await reader.read()).value);
  assert.deepEqual(JSON.parse(replay.split("data: ")[1]), { type: "output", data: "new\r\n", offset: 10, reset: false, id });
  assert.deepEqual(JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6)), { type: "missing", id: "gone" });
  await reader.cancel();
  assert.equal(record.listeners.size, 0);
  assert.ok(record.cleanupTimer);
});

test("expired output cursors reset bounded history, and a closed terminal leaves the stream to the others", async (t) => {
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  record.backlog = "tail";
  record.offset = 100;
  const subscription = subscribeTerminal(id, () => {}, 10);
  assert.deepEqual(subscription.output, { type: "output", data: "tail", offset: 100, reset: true });
  subscription.unsubscribe();
  const other = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(other));
  const response = await GET(new Request(`http://localhost/events?t=${id}&t=${other}`));
  const reader = response.body.getReader();
  for (let i = 0; i < 3; i++) await reader.read();
  killTerminal(id);
  assert.match(new TextDecoder().decode((await reader.read()).value), /"type":"closed"/);
  assert.equal(record.listeners.size, 0);
  assert.equal(hasTerminal(id), false);
  assert.equal(globalThis.__piWebTerminals.get(other).listeners.size, 1);
  await reader.cancel();
  assert.equal(globalThis.__piWebTerminals.get(other).listeners.size, 0);
});

test("bus snapshot endpoint serves the bounded snapshot and re-arms the lease", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  record.backlog = "snap-tail";
  record.offset = 900;
  const response = await bufferedGET(new Request("http://localhost/buffered?after=890"), { params: Promise.resolve({ id }) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    output: { type: "output", data: "snap-tail", offset: 900, reset: true },
    exited: false,
    exitCode: null,
  });
  assert.ok(record.cleanupTimer, "subscribe+unsubscribe must re-arm the grace period");
  const missing = await bufferedGET(new Request("http://localhost/buffered"), { params: Promise.resolve({ id: "0".repeat(32) }) });
  assert.equal(missing.status, 404);
});

test("slow consumers are dropped once their response queue fills", async (t) => {
  const id = createTerminal(process.cwd(), 200, 50);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  // Hold the reader without reading: the readable stream queue only accumulates, and once the
  // per-terminal 512 KiB highWaterMark is exceeded send must kick the consumer off
  const response = await GET(new Request(`http://localhost/events?t=${id}`));
  const reader = response.body.getReader();
  assert.equal(record.listeners.size, 1, "subscriber attached");
  record.pty.write(`node -e "process.stdout.write('y'.repeat(700000))"\r`);
  for (let i = 0; i < 200 && record.listeners.size > 0; i++) {
    await delay(50);
  }
  assert.equal(record.listeners.size, 0, "queue full → slow consumer disconnected");
  await reader.cancel().catch(() => { /* stream may already be closed */ });
});

test("backlog is bounded to 128 KiB UTF-16 units with a consistent cursor window", async (t) => {
  const id = createTerminal(process.cwd(), 120, 40);
  t.after(() => killTerminal(id));
  const record = globalThis.__piWebTerminals.get(id);
  record.pty.write(`node -e "console.log('x'.repeat(220000))"\r`);
  for (let i = 0; i < 200 && record.offset < 200 * 1024; i++) {
    await delay(50);
  }
  assert.ok(record.offset >= 200 * 1024, "shell should have produced more than 128 KiB of output");
  assert.ok(record.backlog.length <= 2 * 128 * 1024, "backlog trims at twice the replay window (128 KiB of UTF-16 code units)");
  const start = record.offset - 128 * 1024;
  const within = subscribeTerminal(id, () => {}, start);
  assert.equal(within.output.reset, false, "cursor at the retention edge resumes without a reset");
  assert.equal(within.output.offset, record.offset);
  assert.equal(within.output.data.length, 128 * 1024, "a replay never exceeds 128 KiB of UTF-16 code units");
  within.unsubscribe();
  const older = subscribeTerminal(id, () => {}, start - 1);
  assert.equal(older.output.reset, true, "cursor older than retention triggers a reset replay");
  older.unsubscribe();
});

// POSIX signal semantics: node-pty reports pid 0 under ConPTY, and Windows kill()
// terminates outright, so the SIGHUP-then-SIGKILL escalation does not exist there
// (the Windows close path is covered by #1560 above).
test("termination escalates to SIGKILL when the shell traps SIGHUP", { skip: process.platform === "win32" }, async (t) => {
  const id = createTerminal(process.cwd(), 80, 24);
  const record = globalThis.__piWebTerminals.get(id);
  const pid = record.pty.pid;
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ } });
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // The handshake must rely on bash's **execution output**, not input echo: the tty echoes the
  // command line itself immediately (including the word TRAP), which does not prove the trap is
  // installed. The $((6*7)) result can only appear in execution output.
  record.pty.write("trap '' HUP; echo \"__TRAP_OK_$((6*7))__\"\n");
  for (let i = 0; i < 100 && !/TRAP_OK_42/.test(record.backlog); i++) {
    await delay(50);
  }
  assert.match(record.backlog, /TRAP_OK_42/, "trap in place before termination");
  assert.ok(alive(), "shell should be running before termination");
  assert.ok(killTerminal(id), "explicit termination");
  assert.equal(hasTerminal(id), false, "the record leaves the registry immediately");
  await delay(600);
  assert.ok(alive(), "a shell trapping SIGHUP survives the first signal");
  await delay(2200);
  assert.equal(alive(), false, "SIGKILL escalation two seconds later finishes the shell");
});

test("a shell exit retains the record for the grace period, then expires unobserved", async () => {
  // A fake pty: ConPTY input is only flushed through real timers, so a mocked
  // clock cannot type "exit" into a real shell.
  const { exports, sandbox, exits } = await sandboxedTerminalManager();
  const id = exports.createTerminal(process.cwd(), 80, 24);
  const record = sandbox.__piWebTerminals.get(id);
  exits[0]({ exitCode: 0 });
  assert.equal(record.exited, true, "shell exited");
  assert.ok(exports.hasTerminal(id), "the record is retained so late subscribers see output and exit code");
  assert.ok(record.cleanupTimer, "an unobserved exit schedules the same grace period");
  assert.equal(record.cleanupTimer.ms, TERMINAL_RECONNECT_MS);
  record.cleanupTimer.callback();
  assert.equal(exports.hasTerminal(id), false);
});

/** terminal-manager.ts in a context of its own, with a fake node-pty and the timers and clock the test drives. */
async function sandboxedTerminalManager({ platform = process.platform, modules = {} } = {}) {
  const require = createRequire(import.meta.url);
  const paths = await jiti.import("./paths.ts");
  const source = readFileSync(new URL("./terminal-manager.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const clock = { now: 1_000 };
  const timers = new Set();
  const processHandlers = [];
  const exits = [];
  const kills = [];
  const outputs = [];
  const fakePty = () => ({ pid: 4242, onData(handler) { outputs.push(handler); }, onExit(handler) { exits.push(handler); }, write() {}, resize() {}, kill(signal) { kills.push(signal); } });
  const sandbox = {
    exports: {},
    process: { ...process, env: process.env, platform, once: (event) => processHandlers.push(event) },
    require(id) {
      if (id === "node-pty") return { spawn: fakePty };
      if (id === "@earendil-works/pi-coding-agent") return piSdkStub;
      if (modules[id]) return modules[id];
      if (id === "./project-command-env") return projectCommandEnv;
      if (id === "./terminal-input-order") return terminalInputOrder;
      return id === "./paths" ? paths : require(id);
    },
    setTimeout: (callback, ms) => {
      const timer = { callback, ms, unref() {} };
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => timers.delete(timer),
    Date: { now: () => clock.now },
    console,
  };
  runInNewContext(outputText, sandbox);
  // Copied out of the sandbox's realm, so deepEqual compares plain objects.
  const stats = (now) => ({ ...sandbox.exports.getTerminalStats(now) });
  return { exports: sandbox.exports, sandbox, stats, clock, timers, processHandlers, exits, kills, outputs };
}

test("a new stream replays the newest 128 KiB however the output was chunked", async () => {
  const { exports, sandbox, outputs } = await sandboxedTerminalManager();
  const id = exports.createTerminal(process.cwd(), 80, 24);
  const record = sandbox.__piWebTerminals.get(id);
  const limit = 128 * 1024;
  let written = "";
  // Short lines, a chunk of nearly the limit, and one past twice the limit.
  const chunks = [...Array.from({ length: 6000 }, (_, i) => `line ${i} of a long build log\r\n`), "y".repeat(limit - 1), "z".repeat(2 * limit + 5), "$ "];
  for (const [index, chunk] of chunks.entries()) {
    outputs[0](chunk);
    written += chunk;
    assert.ok(record.backlog.length <= 2 * limit);
    if (index % 500 !== 0 && index < 6000) continue;
    const kept = written.slice(-limit);
    const start = written.length - kept.length;
    const replay = (after) => {
      const { output, unsubscribe } = exports.subscribeTerminal(id, () => {}, after);
      unsubscribe();
      return { ...output };
    };
    assert.deepEqual(replay(), { type: "output", data: kept, offset: written.length, reset: true });
    assert.deepEqual(replay(start), { type: "output", data: kept, offset: written.length, reset: false });
    assert.deepEqual(replay(written.length - 1), { type: "output", data: written.slice(-1), offset: written.length, reset: false });
    // Output before the replay is gone, even while the record still holds some of it.
    if (start > 0) assert.deepEqual(replay(start - 1), { type: "output", data: kept, offset: written.length, reset: true });
  }
});

test("replay cuts never split a UTF-16 surrogate pair at the 128 KiB window, 256 KiB trim, or cursor", async (t) => {
  const { exports, sandbox, outputs } = await sandboxedTerminalManager();
  const limit = 128 * 1024;
  const nerdIcon = "\uDB80\uDEA2"; // U+F02A2 (Nerd Fonts v3 prompt glyph)
  const replayOf = (id, after) => {
    const { output, unsubscribe } = exports.subscribeTerminal(id, () => {}, after);
    unsubscribe();
    assert.equal(output.data.isWellFormed(), true);
    return { ...output };
  };

  // 1. Cut at -MAX_BACKLOG lands on the trailing low surrogate of 🚀: drop the split pair whole.
  const splitWindow = exports.createTerminal(process.cwd(), 80, 24);
  outputs[0](`x🚀${"a".repeat(limit - 1)}`);
  const tailAfterRocket = "a".repeat(limit - 1);
  assert.deepEqual(replayOf(splitWindow), { type: "output", data: tailAfterRocket, offset: limit + 2, reset: true });
  // Offset 2 pointed at the dropped low surrogate (before start = 3), so it resets; offset 3 resumes cleanly.
  assert.deepEqual(replayOf(splitWindow, 2), { type: "output", data: tailAfterRocket, offset: limit + 2, reset: true });
  assert.deepEqual(replayOf(splitWindow, 3), { type: "output", data: tailAfterRocket, offset: limit + 2, reset: false });

  // 2. Cut at -MAX_BACKLOG lands on the leading high surrogate of 🚀: the whole character fits and stays.
  const intactWindow = exports.createTerminal(process.cwd(), 80, 24);
  const wholeTail = `🚀${"b".repeat(limit - 2)}`;
  outputs[1](`xy${wholeTail}`);
  assert.deepEqual(replayOf(intactWindow), { type: "output", data: wholeTail, offset: limit + 2, reset: true });

  // 3. Cut past 2 * MAX_BACKLOG trims record.backlog itself across a surrogate pair, plus mid-pair delta cursors.
  const trimmed = exports.createTerminal(process.cwd(), 80, 24);
  const trimmedRecord = sandbox.__piWebTerminals.get(trimmed);
  outputs[2](`${"p".repeat(limit + 1)}${nerdIcon}${"q".repeat(limit - 1)}`);
  const trimmedOffset = 2 * limit + 2;
  const trimmedTail = "q".repeat(limit - 1);
  assert.equal(trimmedRecord.backlog, trimmedTail);
  assert.equal(trimmedRecord.backlog.isWellFormed(), true);
  assert.deepEqual(replayOf(trimmed), { type: "output", data: trimmedTail, offset: trimmedOffset, reset: true });
  assert.deepEqual(replayOf(trimmed, trimmedOffset - trimmedTail.length), { type: "output", data: trimmedTail, offset: trimmedOffset, reset: false });

  // 4. Delta replay cursor (after - start) before vs inside a surrogate pair, and over /api/terminal/events SSE.
  outputs[2](` ${nerdIcon}🚀$ `);
  const promptOffset = trimmedRecord.offset;
  assert.deepEqual(replayOf(trimmed, promptOffset - 4), { type: "output", data: "🚀$ ", offset: promptOffset, reset: false });
  assert.deepEqual(replayOf(trimmed, promptOffset - 3), { type: "output", data: "$ ", offset: promptOffset, reset: false });

  const live = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(live));
  const liveRecord = globalThis.__piWebTerminals.get(live);
  liveRecord.backlog = `x🚀${"z".repeat(limit - 1)}`;
  liveRecord.offset = liveRecord.backlog.length;
  const response = await GET(new Request(`http://localhost/events?t=${live}`));
  const reader = response.body.getReader();
  await reader.read();
  const frame = new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  const event = JSON.parse(frame.split("data: ")[1]);
  assert.equal(event.data.isWellFormed(), true);
  assert.equal(event.data, "z".repeat(limit - 1));
});

test("terminal stats read a missing registry as empty without creating it or its process handlers", async () => {
  const { sandbox, stats, processHandlers } = await sandboxedTerminalManager();
  assert.deepEqual(stats(), { count: 0, listeners: 0, detached: 0, exited: 0, nextCleanupAt: null });
  assert.equal(sandbox.__piWebTerminals, undefined);
  assert.deepEqual(processHandlers, []);
});

test("terminal stats follow the cleanup deadline, which a reattached stream clears, and touch no timer", async () => {
  const { exports, sandbox, stats, clock, timers, exits } = await sandboxedTerminalManager();
  const id = exports.createTerminal(process.cwd(), 80, 24);
  const record = sandbox.__piWebTerminals.get(id);
  assert.deepEqual(stats(), { count: 1, listeners: 0, detached: 1, exited: 0, nextCleanupAt: 1_000 + TERMINAL_RECONNECT_MS });
  const [unclaimed] = timers;
  assert.deepEqual([...timers], [unclaimed], "reading armed nothing");

  clock.now = 5_000;
  const first = exports.subscribeTerminal(id, () => {});
  assert.equal(record.cleanupAt, null);
  assert.equal(timers.size, 0);
  assert.deepEqual(stats(), { count: 1, listeners: 1, detached: 0, exited: 0, nextCleanupAt: null });
  first.unsubscribe();
  assert.equal(stats().nextCleanupAt, 5_000 + TERMINAL_RECONNECT_MS);

  clock.now = 6_000;
  const second = exports.subscribeTerminal(id, () => {});
  assert.equal(stats().nextCleanupAt, null, "a reattach cancels the cleanup");
  exits[0]({ exitCode: 0 });
  assert.deepEqual(stats(), { count: 1, listeners: 1, detached: 0, exited: 1, nextCleanupAt: null });
  second.unsubscribe();
  assert.equal(stats().nextCleanupAt, 6_000 + TERMINAL_RECONNECT_MS);
  // An overdue deadline reads as now: the timer fires on the next turn of the loop.
  assert.equal(stats(6_000 + TERMINAL_RECONNECT_MS + 500).nextCleanupAt, 6_000 + TERMINAL_RECONNECT_MS + 500);

  // A record created before a hot reload has no cleanupAt.
  sandbox.__piWebTerminals.set("older", { listeners: new Set([() => {}]), exited: false, exitCode: null, cleanupTimer: null });
  assert.deepEqual(stats(), { count: 2, listeners: 1, detached: 1, exited: 1, nextCleanupAt: 6_000 + TERMINAL_RECONNECT_MS });
  assert.equal(timers.size, 1);

  exports.killTerminal(id);
  assert.equal(record.cleanupAt, null);
  assert.deepEqual(stats(), { count: 1, listeners: 1, detached: 0, exited: 0, nextCleanupAt: null });
});

test("a shell that ends answers the input it holds, and at once what is typed after", async () => {
  const { exports, exits } = await sandboxedTerminalManager();
  const id = exports.createTerminal(process.cwd(), 80, 24);
  assert.equal(await exports.writeTerminalInOrder(id, "page", 1, "exit\r"), true);
  const held = exports.writeTerminalInOrder(id, "page", 3, "b");
  exits[0]({ exitCode: 0 });
  assert.equal(await Promise.race([held, settle()]), null, "at once, not when its time is up");
  // Not held as the first input of a new writer would be.
  assert.equal(await Promise.race([exports.writeTerminalInOrder(id, "page", 4, "c"), settle()]), null);
  assert.equal(await exports.writeTerminalInOrder("missing", "page", 1, "a"), null);
});

/** Moves the sandbox's clock to its one armed timer, runs it, and lets the expiry finish. */
async function runCleanupTimer({ clock, timers }) {
  assert.equal(timers.size, 1);
  const [timer] = timers;
  timers.delete(timer);
  clock.now += timer.ms;
  timer.callback();
  await settle();
}

test("a terminal with no stream is kept while a program runs in it, and closed once nothing does", async () => {
  const manager = await sandboxedTerminalManager();
  const { exports, stats, clock } = manager;
  let running = true;
  const checked = [];
  exports.terminalChecks.runsForegroundProgram = async (pid) => { checked.push(pid); return running; };
  const id = exports.createTerminal(process.cwd(), 80, 24);
  exports.subscribeTerminal(id, () => {}).unsubscribe();
  for (let check = 0; check < 30; check += 1) await runCleanupTimer(manager);
  assert.ok(exports.hasTerminal(id), "kept for an hour");
  assert.equal(checked.length, 30);
  assert.equal(checked[0], 4242, "the shell's process is checked");
  assert.equal(stats().nextCleanupAt, clock.now + TERMINAL_RECONNECT_MS, "looked at again after the same time");
  running = false;
  await runCleanupTimer(manager);
  assert.equal(exports.hasTerminal(id), false);
  assert.deepEqual(manager.kills, [undefined], "closed as an expiry always was, with SIGHUP first");
});

test("a bus-only subscriber keeps an idle terminal through the grace period", async () => {
  const manager = await sandboxedTerminalManager();
  const { exports, sandbox } = manager;
  exports.terminalChecks.runsForegroundProgram = async () => false;
  const id = exports.createTerminal(process.cwd(), 80, 24);
  sandbox.__aitiEventBusHasSubscriber = (type) => type === `terminal-${id}`;
  await runCleanupTimer(manager);
  assert.ok(exports.hasTerminal(id), "bus subscriber keeps the terminal alive");
  assert.equal(manager.timers.size, 1, "expiry is rescheduled while watched");
  delete sandbox.__aitiEventBusHasSubscriber;
  await runCleanupTimer(manager);
  assert.equal(exports.hasTerminal(id), false, "unwatched idle terminal expires");
});

test("a stream that comes back while the check runs keeps the terminal and its fresh state", async () => {
  const manager = await sandboxedTerminalManager();
  const { exports, timers, clock } = manager;
  let answer;
  exports.terminalChecks.runsForegroundProgram = () => new Promise((resolve) => { answer = resolve; });
  const id = exports.createTerminal(process.cwd(), 80, 24);
  const [timer] = timers;
  timers.delete(timer);
  clock.now += timer.ms;
  timer.callback();
  const subscription = exports.subscribeTerminal(id, () => {});
  answer(false);
  await settle();
  assert.ok(exports.hasTerminal(id), "not closed under the returning page");
  assert.equal(timers.size, 0, "no expiry while a stream is attached");
  subscription.unsubscribe();
  assert.equal(timers.size, 1, "the next disconnect starts a fresh grace period");
});

test("a terminal whose shell has exited is closed without looking for programs", async () => {
  const manager = await sandboxedTerminalManager();
  const { exports, exits } = manager;
  let checks = 0;
  exports.terminalChecks.runsForegroundProgram = async () => { checks += 1; return true; };
  const id = exports.createTerminal(process.cwd(), 80, 24);
  exits[0]({ exitCode: 0 });
  await runCleanupTimer(manager);
  assert.equal(exports.hasTerminal(id), false);
  assert.equal(checks, 0);
});

test("on Windows a terminal with no stream is closed after the grace period, as before", async () => {
  const manager = await sandboxedTerminalManager({ platform: "win32" });
  const { exports } = manager;
  assert.equal(await exports.terminalChecks.runsForegroundProgram(process.pid), false, "no check is run");
  const id = exports.createTerminal(process.cwd(), 80, 24);
  await runCleanupTimer(manager);
  assert.equal(exports.hasTerminal(id), false);
});

/** The check as macOS runs it: the module with no /proc to read, so it asks `ps`. */
async function foregroundCheckWithoutProc() {
  const noProc = { readFile: async () => { throw Object.assign(new Error("no /proc"), { code: "ENOENT" }); } };
  const { exports } = await sandboxedTerminalManager({ modules: { "fs/promises": noProc } });
  return exports.terminalChecks.runsForegroundProgram;
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 100));

/** A real shell in a pty, once it has run its profile, and `until(check, wanted)` to read its state. */
async function startedShell(t) {
  // [merge] An agent shell often carries no SHELL, which makes terminalShell() fall back to
  // /bin/sh: dash here, and dash leaves a killed background job a zombie instead of reaping
  // it, so "the job ended" never holds. A user's session has a real shell; give the test one.
  const savedShell = process.env.SHELL;
  if (!savedShell && existsSync("/bin/bash")) process.env.SHELL = "/bin/bash";
  t.after(() => {
    if (savedShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = savedShell;
  });
  const id = createTerminal(process.cwd(), 80, 24);
  t.after(() => killTerminal(id, true));
  const { pty } = globalThis.__piWebTerminals.get(id);
  let output = "";
  const stream = subscribeTerminal(id, (event) => { if (event.type === "output") output += event.data; });
  t.after(() => stream.unsubscribe());
  // A login shell runs its profile first, which may run programs of its own (it does on GitHub's
  // runners). The shell reads this line only once the profile is done; the arithmetic keeps the
  // echoed command line from matching.
  pty.write("echo READY_$((40 + 2))\r");
  for (let tries = 0; tries < 100 && !output.includes("READY_42"); tries += 1) await pause();
  assert.match(output, /READY_42/, "the shell started");
  // The answer it waited for, seen three times in a row, so a program starting or ending just then
  // is not mistaken for the shell's state.
  const until = async (check, wanted) => {
    let seen = 0;
    for (let tries = 0; tries < 100 && seen < 3; tries += 1) {
      seen = await check(pty.pid) === wanted ? seen + 1 : 0;
      if (seen < 3) await pause();
    }
    return seen === 3 ? wanted : !wanted;
  };
  return { pty, until };
}

/** The pids of a process's children. */
function childPids(pid) {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  } catch {
    return []; // pgrep exits with 1 when it finds none
  }
}

const foregroundChecks = [
  ["/proc where there is one", async () => terminalChecks.runsForegroundProgram],
  ["ps, as on macOS", foregroundCheckWithoutProc],
];

for (const [name, load] of foregroundChecks) {
  test(`a real shell counts as busy only while a program runs in its foreground (${name})`, async (t) => {
    if (process.platform === "win32") return t.skip("Windows has no foreground check");
    const check = await load();
    const { pty, until } = await startedShell(t);
    assert.equal(await until(check, false), false, "an idle prompt");
    pty.write("sleep 30\r");
    assert.equal(await until(check, true), true, "a command in the foreground");
    pty.write("\x03");
    assert.equal(await until(check, false), false, "after Ctrl+C");
    pty.write("sleep 30 | cat\r");
    assert.equal(await until(check, true), true, "a pipeline in the foreground");
    pty.write("\x03");
    assert.equal(await until(check, false), false, "after Ctrl+C ended the pipeline");
    pty.write("sleep 30 &\r");
    for (let tries = 0; tries < 100 && !childPids(pty.pid).length; tries += 1) await pause();
    assert.equal(childPids(pty.pid).length, 1, "the background job runs");
    assert.equal(await until(check, false), false, "a background job does not keep the terminal");
    pty.write("kill %1\r");
    for (let tries = 0; tries < 100 && childPids(pty.pid).length; tries += 1) await pause();
    assert.deepEqual(childPids(pty.pid), [], "the job ended, so the test leaves nothing running");
  });

  test(`a helper the shell's profile left running does not make an idle prompt busy (${name})`, async (t) => {
    if (process.platform === "win32") return t.skip("Windows has no foreground check");
    // What a prompt theme does (powerlevel10k's gitstatusd, zsh-async workers): the profile starts
    // a process, takes it out of the job table, and it stays the shell's child at every prompt.
    const disowned = { zsh: "sleep 100000 &!", bash: "sleep 100000 & disown" }[basename(terminalShell().file)];
    if (!disowned) return t.skip(`no scratch profile written for ${terminalShell().file}`);
    const home = mkdtempSync(join(tmpdir(), "pi-web-terminal-profile-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    for (const profile of [".zshrc", ".bash_profile"]) writeFileSync(join(home, profile), `${disowned}\n`);
    const saved = { HOME: process.env.HOME, ZDOTDIR: process.env.ZDOTDIR };
    Object.assign(process.env, { HOME: home, ZDOTDIR: home });
    t.after(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const check = await load();
    const { pty, until } = await startedShell(t);
    const helpers = childPids(pty.pid);
    t.after(() => { for (const pid of helpers) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
    assert.equal(helpers.length, 1, "the helper is the shell's child at the prompt");
    assert.equal(await until(check, false), false, "an idle prompt, whatever the helper");
    pty.write("sleep 30\r");
    assert.equal(await until(check, true), true, "a command in the foreground");
    pty.write("\x03");
    assert.equal(await until(check, false), false, "after Ctrl+C, with the helper still running");
    assert.deepEqual(childPids(pty.pid), helpers);
  });
}
