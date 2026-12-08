"use strict";

// pi-runtime-cli.js — run the pi CLI that ships with this pi-web installation.
//
// `pi-web pi [args…]` exists so a local TUI session runs the same pi build the
// web app drives (the host imports that SDK for in-process sessions), instead
// of whatever global `pi` happens to be first on PATH — the two drift as soon
// as pi releases a new version or the machine keeps only the old one.
//
// Resolution order (mirrors the agent spawn tier in extensions/aiti-pi-agent,
// plus the Docker standalone tree):
//   1) PI_WEB_PI_CLI (explicit path)
//   2) <pkgDir>/node_modules/...            — source checkout / release archive
//   3) <pkgDir>/../../...                   — npm install (global / npx cache)
//   4) <pkgDir>/.next/standalone/node_modules/... — Docker standalone image
//   5) `pi` on PATH (a loud warning: it may not match Pi Web's version)
//
// Nothing here loads server/Next modules: the TUI owns the terminal.

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn: spawnProcess } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");

const PI_RUNTIME_ENV_VAR = "PI_WEB_PI_CLI";
const PI_CLI_REL = path.join("@earendil-works", "pi-coding-agent", "dist", "cli.js");
const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

// Markers that tell a child "you are an in-process pi-web agent". Plugins use
// them to stand down (pi-web-bridge skips /web registration when it sees any
// PI_WEB_* variable), and a TUI started from the web app's terminal panel would
// inherit them. `pi-web pi` drops the host namespace so it always behaves like a
// TUI the user opened themselves. The bridge's own user-config namespace and the
// runtime selector stay: they are meant to be exported in a shell.
const PI_WEB_ENV_KEEP = new Set([
  "PI_WEB_BRIDGE_AUTO",
  "PI_WEB_BRIDGE_BASE",
  "PI_WEB_BRIDGE_PORT",
  "PI_WEB_BRIDGE_LANG",
  "PI_WEB_IDLE_TIMEOUT_MS",
  PI_RUNTIME_ENV_VAR,
]);
const HOST_MARKER_ENVS = ["PI_WEB_CHILD_MARKER", "SERVICE_TUNNELS_MARKER", "PI_WEB_LAUNCHER_IPC"];

/** Environment for the pi child: the caller's, without the host markers. */
function piChildEnv(env = process.env) {
  const child = {};
  for (const [key, value] of Object.entries(env)) {
    if (HOST_MARKER_ENVS.includes(key)) continue;
    if (key.startsWith("PI_WEB_") && !PI_WEB_ENV_KEEP.has(key)) continue;
    child[key] = value;
  }
  return child;
}

/** Bundled CLI candidates inside one pi-web installation. */
function bundledPiCliCandidates(pkgDir) {
  return [
    path.join(pkgDir, "node_modules", PI_CLI_REL),
    path.join(pkgDir, "..", "..", PI_CLI_REL),
    path.join(pkgDir, ".next", "standalone", "node_modules", PI_CLI_REL),
  ];
}

/** PATH executable lookup: Windows PATHEXT only, POSIX also needs +x. */
function whichExecutable(bin, env = process.env, platform = process.platform) {
  const isWin = platform === "win32";
  const dirs = String(env.PATH || env.Path || "").split(isWin ? ";" : ":").filter(Boolean);
  const exts = isWin ? String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, bin + ext);
      try {
        const stats = fs.statSync(candidate);
        if (!stats.isFile()) continue;
        if (!isWin && (stats.mode & 0o111) === 0) continue;
        return candidate;
      } catch {
        // not in this directory
      }
    }
  }
  return undefined;
}

/**
 * Resolve the CLI to run. Returns { cliPath, source } with source one of
 * env | bundled | path | missing.
 */
function resolvePiCli({
  pkgDir = path.join(__dirname, ".."),
  env = process.env,
  exists = (candidate) => fs.existsSync(candidate),
  which = (bin) => whichExecutable(bin, env, process.platform),
} = {}) {
  const explicit = String(env[PI_RUNTIME_ENV_VAR] || "").trim();
  if (explicit && exists(explicit)) return { cliPath: explicit, source: "env" };

  for (const candidate of bundledPiCliCandidates(pkgDir)) {
    if (exists(candidate)) return { cliPath: candidate, source: "bundled" };
  }

  const onPath = which("pi");
  if (onPath) return { cliPath: onPath, source: "path" };

  return { cliPath: null, source: "missing" };
}

function isJavaScriptEntry(cliPath) {
  return /\.(mjs|cjs|js)$/i.test(cliPath);
}

/**
 * Build the argv for the child. A .js entry runs under this Node (the launcher
 * already enforced a supported version); anything else (a native build or an
 * npm shim) is spawned directly — piping a .cmd/sh shim through node fails.
 */
function piInvocation({ cliPath, args, nodePath = process.execPath, platform = process.platform }) {
  if (isJavaScriptEntry(cliPath)) {
    return { command: nodePath, args: [cliPath, ...args], shell: false };
  }
  return { command: cliPath, args: [...args], shell: platform === "win32" };
}

function missingRuntimeMessage(pkgDir) {
  return [
    "No bundled pi runtime found in this Pi Web installation.",
    `Looked under ${bundledPiCliCandidates(pkgDir).join(", ")} and on PATH.`,
    "Reinstall Pi Web (the pi SDK ships with it), or point PI_WEB_PI_CLI at a pi CLI.",
  ].join("\n");
}

/**
 * Run `pi [args…]` with the bundled runtime, inheriting the terminal.
 * Resolves with the child's exit code (128 + signal number when killed).
 */
function runPiTui(args = [], {
  pkgDir = path.join(__dirname, ".."),
  env = process.env,
  resolve = resolvePiCli,
  spawn = spawnProcess,
  nodePath = process.execPath,
  platform = process.platform,
  log = console.log,
  error = console.error,
  registerSignal = (signal, handler) => process.on(signal, handler),
  removeSignal = (signal, handler) => process.off(signal, handler),
} = {}) {
  const { cliPath, source } = resolve({ pkgDir, env });
  if (!cliPath) {
    error(missingRuntimeMessage(pkgDir));
    return Promise.resolve(1);
  }
  if (source === "path") {
    // Running, but say so: this is the one case where the version can differ
    // from the one the web app drives.
    error(`pi-web: using the system pi on PATH (${cliPath}); it may not match this installation's version. Set ${PI_RUNTIME_ENV_VAR} to choose one.`);
  }

  const { command, args: argv, shell } = piInvocation({ cliPath, args, nodePath, platform });
  let child;
  try {
    child = spawn(command, argv, { stdio: "inherit", shell, env: piChildEnv(env) });
  } catch (spawnError) {
    error(`pi-web: could not start pi (${cliPath}): ${spawnError && spawnError.message ? spawnError.message : spawnError}`);
    return Promise.resolve(1);
  }

  return new Promise((resolveExit) => {
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      removeSignal("SIGTERM", onTerm);
      removeSignal("SIGINT", onInt);
      resolveExit(code);
    };
    // The terminal delivers Ctrl+C to the foreground process group — the child
    // already gets it and pi owns the double-press behaviour, so the launcher
    // must not die on the first one.
    const onInt = () => {};
    const onTerm = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
    };
    registerSignal("SIGINT", onInt);
    registerSignal("SIGTERM", onTerm);

    child.on("error", (childError) => {
      error(`pi-web: could not start pi (${cliPath}): ${childError && childError.message ? childError.message : childError}`);
      finish(1);
    });
    child.on("exit", (code, signal) => {
      if (code !== null && code !== undefined) return finish(code);
      const number = signal ? SIGNAL_NUMBERS[signal] : undefined;
      finish(number ? 128 + number : 1);
    });
  }).finally(() => {
    if (source === "path") log(`pi-web: finished with the system pi (${cliPath}).`);
  });
}

module.exports = {
  HOST_MARKER_ENVS,
  PI_RUNTIME_ENV_VAR,
  PI_WEB_ENV_KEEP,
  bundledPiCliCandidates,
  missingRuntimeMessage,
  piChildEnv,
  piInvocation,
  resolvePiCli,
  runPiTui,
  whichExecutable,
};
