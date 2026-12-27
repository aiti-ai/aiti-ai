import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  PI_RUNTIME_ENV_VAR,
  bundledPiCliCandidates,
  missingRuntimeMessage,
  piChildEnv,
  piInvocation,
  resolvePiCli,
  runningInstanceBase,
  runPiTui,
  withBridgeDefaults,
} = require("./pi-runtime-cli.js");

const CLI_REL = join("@earendil-works", "pi-coding-agent", "dist", "cli.js");

function fakeTree(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-web-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    /** Create a bundled CLI at <root>/<prefix> and return its path. */
    cli(prefix = "") {
      const cli = join(root, prefix, "node_modules", CLI_REL);
      mkdirSync(join(cli, ".."), { recursive: true });
      writeFileSync(cli, "// cli\n");
      return cli;
    },
  };
}

function fakeChild() {
  const child = new EventEmitter();
  child.killed = [];
  child.kill = (signal) => {
    child.killed.push(signal);
    return true;
  };
  return child;
}

function capture() {
  const out = [];
  return {
    lines: out,
    log: (line) => out.push(String(line)),
    error: (line) => out.push(String(line)),
  };
}

test("resolution order: env → bundled (source, npm, standalone) → PATH → missing", (t) => {
  const tree = fakeTree(t);
  const sourceCli = tree.cli();
  const envCli = join(tree.root, "custom-pi.js");
  writeFileSync(envCli, "// custom\n");

  assert.equal(bundledPiCliCandidates("/app").length, 3);
  assert.deepEqual(bundledPiCliCandidates("/app").map((p) => p.replaceAll("\\", "/")), [
    "/app/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    "/@earendil-works/pi-coding-agent/dist/cli.js", // "/app/../.." normalizes to "/"
    "/app/.next/standalone/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
  ]);

  // env wins even when a bundled copy exists; a missing override falls through.
  assert.deepEqual(
    resolvePiCli({ pkgDir: tree.root, env: { [PI_RUNTIME_ENV_VAR]: envCli } }),
    { cliPath: envCli, source: "env" },
  );
  assert.deepEqual(
    resolvePiCli({ pkgDir: tree.root, env: { [PI_RUNTIME_ENV_VAR]: "/nope" }, which: () => undefined }),
    { cliPath: sourceCli, source: "bundled" },
  );

  // Docker layout: pkgDir is the app dir, the standalone tree sits below it.
  const dockerPkg = join(tree.root, "app");
  const standaloneCli = join(dockerPkg, ".next", "standalone", "node_modules", CLI_REL);
  mkdirSync(join(standaloneCli, ".."), { recursive: true });
  writeFileSync(standaloneCli, "// standalone\n");
  assert.deepEqual(
    resolvePiCli({ pkgDir: dockerPkg, env: {}, which: () => undefined }),
    { cliPath: standaloneCli, source: "bundled" },
  );
});

test("npm install layout resolves through the hoisted dependency", (t) => {
  const tree = fakeTree(t);
  const hoisted = join(tree.root, "node_modules", CLI_REL);
  mkdirSync(join(hoisted, ".."), { recursive: true });
  writeFileSync(hoisted, "// hoisted\n");
  const pkgDir = join(tree.root, "node_modules", "@aiti-ai", "pi-web");
  mkdirSync(pkgDir, { recursive: true });

  assert.deepEqual(resolvePiCli({ pkgDir, env: {} }), { cliPath: hoisted, source: "bundled" });
});

test("PATH lookup is the last resort, and a fully missing runtime explains itself", (t) => {
  const tree = fakeTree(t);
  assert.deepEqual(
    resolvePiCli({ pkgDir: tree.root, env: {}, which: (bin) => `/usr/local/bin/${bin}` }),
    { cliPath: "/usr/local/bin/pi", source: "path" },
  );
  assert.deepEqual(resolvePiCli({ pkgDir: tree.root, env: {}, which: () => undefined }), { cliPath: null, source: "missing" });

  const hint = missingRuntimeMessage(tree.root);
  assert.match(hint, /No bundled pi runtime/);
  assert.match(hint, /PI_WEB_PI_CLI/);
  // The message lists real paths, so the separator follows the host.
  assert.match(hint, /\.next[\\/]standalone/);
});

test("a .js CLI runs under this node; a native/shim CLI is spawned directly", () => {
  assert.deepEqual(piInvocation({ cliPath: "/a/dist/cli.js", args: ["--version"], nodePath: "/node" }), {
    command: "/node",
    args: ["/a/dist/cli.js", "--version"],
    shell: false,
  });
  assert.deepEqual(piInvocation({ cliPath: "C:/bin/pi.cmd", args: [], nodePath: "/node", platform: "win32" }), {
    command: "C:/bin/pi.cmd",
    args: [],
    shell: true,
  });
  assert.deepEqual(piInvocation({ cliPath: "/usr/local/bin/pi", args: ["-p", "hi"], nodePath: "/node", platform: "linux" }), {
    command: "/usr/local/bin/pi",
    args: ["-p", "hi"],
    shell: false,
  });
});

test("the child env drops host markers but keeps the bridge's user namespace", () => {
  const env = piChildEnv({
    PATH: "/usr/bin",
    HOME: "/home/u",
    PI_WEB_CHILD_MARKER: "pi-web-1",
    PI_WEB_PKG_DIR: "/app",
    PI_WEB_DATA_DIR: "/data",
    PI_WEB_BRIDGE_AUTO: "1",
    PI_WEB_IDLE_TIMEOUT_MS: "600000",
    PI_WEB_PI_CLI: "/custom/pi.js",
    SERVICE_TUNNELS_MARKER: "1",
    PI_WEB_LAUNCHER_IPC: "1",
    PI_CODING_AGENT_DIR: "/agent",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    HOME: "/home/u",
    PI_WEB_BRIDGE_AUTO: "1",
    PI_WEB_IDLE_TIMEOUT_MS: "600000",
    PI_CODING_AGENT_DIR: "/agent",
  });
});

test("the /web auto-start defaults never replace a preset bridge environment", () => {
  // Nothing preset: auto on, base from the running instance.
  assert.deepEqual(withBridgeDefaults({ PATH: "/usr/bin" }, "http://127.0.0.1:20341"), {
    PATH: "/usr/bin",
    PI_WEB_BRIDGE_AUTO: "1",
    PI_WEB_BRIDGE_BASE: "http://127.0.0.1:20341",
  });
  // A preset AUTO (any value, including an explicit opt-out) owns the config.
  assert.deepEqual(withBridgeDefaults({ PI_WEB_BRIDGE_AUTO: "0" }, "http://x"), { PI_WEB_BRIDGE_AUTO: "0" });
  // A preset BASE wins; a preset PORT suppresses the derived base (the user picked an instance).
  assert.deepEqual(
    withBridgeDefaults({ PI_WEB_BRIDGE_BASE: "https://pi.example.com/dev" }, "http://x"),
    { PI_WEB_BRIDGE_AUTO: "1", PI_WEB_BRIDGE_BASE: "https://pi.example.com/dev" },
  );
  assert.deepEqual(withBridgeDefaults({ PI_WEB_BRIDGE_PORT: "30142" }, "http://x"), {
    PI_WEB_BRIDGE_AUTO: "1",
    PI_WEB_BRIDGE_PORT: "30142",
  });
  // No running instance: auto on, no guessed base.
  assert.deepEqual(withBridgeDefaults({}, undefined), { PI_WEB_BRIDGE_AUTO: "1" });
});

test("runningInstanceBase picks the record of this installation's version only when it is unambiguous", async () => {
  const records = (entries) => async () => entries;
  assert.equal(await runningInstanceBase({ pkgDir: "/app", version: "1.0.0", listRecords: records([]) }), undefined);
  assert.equal(
    await runningInstanceBase({ pkgDir: "/app", version: "1.0.0", listRecords: records([{ url: "http://a", version: "9.9.9" }]) }),
    "http://a",
  );
  assert.equal(
    await runningInstanceBase({
      pkgDir: "/app",
      version: "1.0.0",
      listRecords: records([
        { url: "http://a", version: "0.9.0" },
        { url: "http://b", version: "1.0.0" },
        { url: "http://c", version: "0.8.0" },
      ]),
    }),
    "http://b",
  );
  assert.equal(
    await runningInstanceBase({
      pkgDir: "/app",
      version: "1.0.0",
      listRecords: records([
        { url: "http://a", version: "0.9.0" },
        { url: "http://c", version: "0.8.0" },
      ]),
    }),
    undefined,
  );
  // A failing record read never blocks the TUI.
  assert.equal(
    await runningInstanceBase({ pkgDir: "/app", version: "1.0.0", listRecords: async () => { throw new Error("boom"); } }),
    undefined,
  );
});

test("runPiTui spawns the bundled CLI with the terminal inherited and forwards the exit code", async (t) => {
  const tree = fakeTree(t);
  const cli = tree.cli();
  const child = fakeChild();
  const calls = [];
  const seen = capture();

  const run = runPiTui(["--model", "opus", "hello"], {
    pkgDir: tree.root,
    env: { PATH: "/usr/bin", PI_WEB_CHILD_MARKER: "x" },
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      setImmediate(() => child.emit("exit", 42, null));
      return child;
    },
    findBase: async () => undefined,
    log: seen.log,
    error: seen.error,
    registerSignal: () => {},
    removeSignal: () => {},
  });

  assert.equal(await run, 42);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [cli, "--model", "opus", "hello"]);
  assert.equal(calls[0].options.stdio, "inherit");
  // Host markers are gone; the /web auto-start switch is generated.
  assert.deepEqual(calls[0].options.env, { PATH: "/usr/bin", PI_WEB_BRIDGE_AUTO: "1" });
  assert.deepEqual(seen.lines, []);
});

test("a missing runtime never spawns and returns 1", async (t) => {
  const tree = fakeTree(t);
  const seen = capture();
  let spawned = 0;
  const code = await runPiTui([], {
    pkgDir: tree.root,
    env: {},
    resolve: () => ({ cliPath: null, source: "missing" }),
    spawn: () => {
      spawned += 1;
    },
    findBase: async () => undefined,
    log: seen.log,
    error: seen.error,
  });
  assert.equal(code, 1);
  assert.equal(spawned, 0);
  assert.match(seen.lines.join("\n"), /No bundled pi runtime/);
});

test("the PATH fallback runs with a warning on stderr", async (t) => {
  const child = fakeChild();
  const seen = capture();
  const run = runPiTui([], {
    pkgDir: "/app",
    env: {},
    resolve: () => ({ cliPath: "/usr/bin/pi", source: "path" }),
    spawn: () => {
      setImmediate(() => child.emit("exit", 0, null));
      return child;
    },
    findBase: async () => undefined,
    log: seen.log,
    error: seen.error,
    registerSignal: () => {},
    removeSignal: () => {},
  });
  assert.equal(await run, 0);
  assert.match(seen.lines[0], /using the system pi on PATH \(\/usr\/bin\/pi\)/);
});

test("SIGINT stays with the TUI, SIGTERM is forwarded, signals map to exit codes", async (t) => {
  const tree = fakeTree(t);
  tree.cli();
  const child = fakeChild();
  const handlers = new Map();
  const seen = capture();

  const run = runPiTui([], {
    pkgDir: tree.root,
    env: {},
    spawn: () => child,
    findBase: async () => undefined,
    log: seen.log,
    error: seen.error,
    registerSignal: (signal, handler) => handlers.set(signal, handler),
    removeSignal: (signal) => handlers.delete(signal),
  });
  await new Promise((resolve) => setImmediate(resolve));

  // Ctrl+C is delivered to the foreground process group by the terminal: the
  // launcher must not die on the first one (pi owns the double-press quit).
  handlers.get("SIGINT")();
  assert.deepEqual(child.killed, []);
  handlers.get("SIGTERM")();
  assert.deepEqual(child.killed, ["SIGTERM"]);
  assert.equal(handlers.has("SIGTERM"), true);

  child.emit("exit", null, "SIGTERM");
  assert.equal(await run, 143, "128 + SIGTERM");
  assert.equal(handlers.size, 0, "signal handlers are removed once the child exits");
});

test("a spawn failure reports once and returns 1", async (t) => {
  const tree = fakeTree(t);
  tree.cli();
  const seen = capture();
  const code = await runPiTui([], {
    pkgDir: tree.root,
    env: {},
    spawn: () => {
      throw new Error("EACCES");
    },
    findBase: async () => undefined,
    log: seen.log,
    error: seen.error,
  });
  assert.equal(code, 1);
  assert.match(seen.lines.join("\n"), /could not start pi .*EACCES/);
});

test("a running pi-web is reported and passed to the TUI as its bridge base", async (t) => {
  const tree = fakeTree(t);
  tree.cli();
  const child = fakeChild();
  const seen = capture();
  const envs = [];
  const run = runPiTui([], {
    pkgDir: tree.root,
    env: {},
    spawn: (_command, _args, options) => {
      envs.push(options.env);
      setImmediate(() => child.emit("exit", 0, null));
      return child;
    },
    findBase: async () => "http://127.0.0.1:20341",
    log: seen.log,
    error: seen.error,
    registerSignal: () => {},
    removeSignal: () => {},
  });
  assert.equal(await run, 0);
  assert.deepEqual(envs[0], { PI_WEB_BRIDGE_AUTO: "1", PI_WEB_BRIDGE_BASE: "http://127.0.0.1:20341" });
  assert.match(seen.lines[0], /bridging to http:\/\/127\.0\.0\.1:20341/);
});

test("a preset bridge environment is left alone (no probing, no override)", async (t) => {
  const tree = fakeTree(t);
  tree.cli();
  const child = fakeChild();
  const envs = [];
  let probed = 0;
  const run = runPiTui([], {
    pkgDir: tree.root,
    env: { PI_WEB_BRIDGE_AUTO: "0", PI_WEB_BRIDGE_BASE: "https://pi.example.com/dev" },
    spawn: (_command, _args, options) => {
      envs.push(options.env);
      setImmediate(() => child.emit("exit", 0, null));
      return child;
    },
    findBase: async () => {
      probed += 1;
      return "http://127.0.0.1:20341";
    },
    log: () => {},
    error: () => {},
    registerSignal: () => {},
    removeSignal: () => {},
  });
  assert.equal(await run, 0);
  assert.equal(probed, 0);
  assert.deepEqual(envs[0], { PI_WEB_BRIDGE_AUTO: "0", PI_WEB_BRIDGE_BASE: "https://pi.example.com/dev" });
});
