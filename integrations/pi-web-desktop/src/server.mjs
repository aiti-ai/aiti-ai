// Local pi-web server lifecycle owned by the desktop launcher.
//
// The window shell is replaceable; this module is what makes "desktop app"
// mean something: attach to an instance that is already serving, otherwise
// start one in the background with the machine's Bun or Node, keep it after
// the window closes, and offer status/stop/logs. No supervisor is introduced:
// a dead server is restarted by the next launch (or by a real service manager).
//
// Every side effect is injectable (probe, wait, spawn, kill, state file) so the
// lifecycle can be tested without ports or processes.

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { probePort, waitUntilReachable } from "./profiles.mjs";
import { serverStartArgv, serverStopArgv } from "./runtime.mjs";
import { runCommand } from "./exec.mjs";

const STATE_VERSION = 1;
const LOG_ROTATE_BYTES = 10 * 1024 * 1024;

/** Per-user state root. Deliberately not pi's agent dir: the desktop launcher
 * owns its own logs, and tests can point it anywhere with one env var. */
export function desktopStateDir({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (env.PI_WEB_DESKTOP_STATE_DIR) return env.PI_WEB_DESKTOP_STATE_DIR;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "pi-web-desktop");
  if (platform === "darwin") return join(home, "Library", "Application Support", "pi-web-desktop");
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "pi-web-desktop");
}

export function stateFileIn(dir) {
  return join(dir, "servers.json");
}

export function logFileIn(dir, port) {
  return join(dir, "logs", `pi-web-${port}.log`);
}

export function emptyState() {
  return { version: STATE_VERSION, servers: {} };
}

export function readState(file, { read = readFileSync } = {}) {
  try {
    const parsed = JSON.parse(read(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || typeof parsed.servers !== "object" || parsed.servers === null) return emptyState();
    return { version: STATE_VERSION, servers: parsed.servers };
  } catch {
    return emptyState();
  }
}

export function writeState(file, state, { write = writeFileSync, rename = renameSync, mkdir = mkdirSync } = {}) {
  mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  write(temp, `${JSON.stringify({ version: STATE_VERSION, servers: state.servers }, null, 2)}\n`, { mode: 0o600 });
  rename(temp, file);
}

export function setServerEntry(file, port, entry) {
  const state = readState(file);
  if (entry) state.servers[String(port)] = entry;
  else delete state.servers[String(port)];
  writeState(file, state);
  return state;
}

export function rotateLog(path, { maxBytes = LOG_ROTATE_BYTES, stat = statSync, rename = renameSync, remove = rmSync } = {}) {
  try {
    if (stat(path).size < maxBytes) return;
    remove(`${path}.1`, { force: true });
    rename(path, `${path}.1`);
  } catch {
    /* missing log or a race with another launcher: append anyway */
  }
}

/** Spawn the server detached with its output appended to a log file. */
export function spawnDetached(cmd, args, {
  logFile,
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  spawnFn = spawn,
  open = openSync,
  close = closeSync,
  write = writeSync,
  mkdir = mkdirSync,
} = {}) {
  mkdir(dirname(logFile), { recursive: true, mode: 0o700 });
  rotateLog(logFile);
  const fd = open(logFile, "a", 0o600);
  try {
    write(fd, `\n[${new Date().toISOString()}] ${cmd} ${args.join(" ")}\n`);
    const child = spawnFn(cmd, args, {
      cwd,
      env: { ...env, PI_WEB_NO_OPEN: "1" },
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
    // A failed spawn is emitted asynchronously; without a listener it would
    // crash the launcher. Keep it in the log the caller already points at.
    child.once?.("error", (error) => {
      try {
        appendFileSync(logFile, `[spawn error] ${error.message}\n`);
      } catch {
        /* log gone: nothing else to do */
      }
    });
    child.unref?.();
    return child;
  } finally {
    close(fd);
  }
}

/**
 * Make sure a server answers on `port`. Attaches when one does; otherwise
 * starts one and waits (bounded) for readiness. The state entry is written
 * before the wait so `stop` can clean up even if readiness fails.
 */
export async function ensureServer({
  port,
  host = "127.0.0.1",
  runtime,
  cli,
  cliKind = "js",
  stateFile,
  logFile,
  waitMs = 60_000,
  log = console.log,
  probe = probePort,
  wait = waitUntilReachable,
  spawnServer = spawnDetached,
  now = () => new Date().toISOString(),
} = {}) {
  const url = `http://${host}:${port}/`;
  if (await probe(url)) return { url, attached: true, pid: null };

  const existing = readState(stateFile).servers[String(port)];
  if (existing && existing.pid && isProcessAlive(existing.pid)) {
    log(`[serve] ${url} is still starting (pid ${existing.pid}); waiting`);
    await wait([{ profile: "desktop", url }], { waitMs, log: (line) => log(`[serve] ${line}`) });
    return { url, attached: true, pid: existing.pid };
  }
  if (existing) setServerEntry(stateFile, port, null);

  const argv = serverStartArgv(runtime, { cli, kind: cliKind }, { port, host });
  const child = spawnServer(argv.cmd, argv.args, { logFile });
  setServerEntry(stateFile, port, {
    pid: child.pid,
    port,
    url,
    runtime: runtime.kind,
    cli,
    log: logFile,
    startedAt: now(),
    startedByDesktop: true,
  });
  log(`[serve] starting pi-web on ${url} (${runtime.kind}, pid ${child.pid})`);
  try {
    await wait([{ profile: "desktop", url }], { waitMs, log: (line) => log(`[serve] ${line}`) });
  } catch (error) {
    throw new Error(
      `${error.message}\nThe server may still be starting: check ${logFile} or run --serve stop.`,
    );
  }
  log(`[serve] ready: ${url}`);
  return { url, attached: false, pid: child.pid };
}

/** Stop the instance this launcher started. Never touches an attached one. */
export async function stopServer({
  port,
  stateFile,
  runtime,
  cli,
  cliKind = "js",
  log = console.log,
  run = runCommand,
  kill = killTree,
  commandOf = processCommand,
  alive = isProcessAlive,
} = {}) {
  const entry = readState(stateFile).servers[String(port)];
  if (!entry) return { stopped: false, reason: "not started by the desktop launcher" };

  if (cli && runtime) {
    const argv = serverStopArgv(runtime, { cli, kind: cliKind }, { port });
    const result = await run(argv.cmd, argv.args);
    if (result.code === 0) {
      setServerEntry(stateFile, port, null);
      log(`[serve] stopped ${port} via pi-web stop`);
      return { stopped: true, via: "cli" };
    }
  }

  const pid = Number(entry.pid);
  if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) {
    const command = commandOf(pid);
    if (!command) {
      return { stopped: false, reason: `pid ${pid} is alive but its command line is unreadable; refusing to kill` };
    }
    if (!looksLikePiWeb(command)) {
      return { stopped: false, reason: `pid ${pid} no longer looks like pi-web (${command.slice(0, 120)}); refusing to kill` };
    }
    kill(pid);
    log(`[serve] killed pid ${pid} (${command.slice(0, 120)})`);
  }
  setServerEntry(stateFile, port, null);
  return { stopped: true, via: "pid" };
}

export async function serverStatus({ port, stateFile, probe = probePort } = {}) {
  const url = `http://127.0.0.1:${port}/`;
  return {
    port,
    url,
    up: await probe(url),
    entry: readState(stateFile).servers[String(port)] || null,
  };
}

export function formatStatus(status) {
  const lines = [`${status.url}  ${status.up ? "up" : "down"}`];
  const entry = status.entry;
  if (entry) {
    lines.push(`  started by desktop  pid ${entry.pid}  ${entry.runtime}  ${entry.startedAt}`);
    lines.push(`  log ${entry.log}`);
  } else {
    lines.push("  no desktop launch record");
  }
  return lines.join("\n");
}

export function isProcessAlive(pid, kill = process.kill) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Command line of a pid, or "" when it cannot be read. */
export function processCommand(pid, {
  platform = process.platform,
  read = readFileSync,
  run = spawnSync,
} = {}) {
  if (platform === "linux") {
    try {
      return read(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
    } catch {
      return "";
    }
  }
  if (platform === "win32") {
    const result = run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    const match = /^"([^"]*)","(\d+)"/.exec(String(result.stdout || ""));
    return match && match[2] === String(pid) ? match[1] : "";
  }
  const result = run("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  return String(result.stdout || "").trim();
}

export function looksLikePiWeb(command) {
  return /pi-web|next-server|\bnext\b/i.test(String(command || ""));
}

/** Kill a process tree: a detached server is its own process group on POSIX. */
export function killTree(pid, { platform = process.platform, spawnSyncFn = spawnSync, kill = process.kill } = {}) {
  if (platform === "win32") {
    spawnSyncFn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  try {
    kill(-pid, "SIGTERM");
  } catch {
    try {
      kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
}

