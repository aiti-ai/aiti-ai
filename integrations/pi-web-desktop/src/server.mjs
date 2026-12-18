// Local pi-web server lifecycle owned by the desktop launcher.
//
// The window shell is replaceable; this module is what makes "desktop app"
// mean something: attach to an instance that is already serving, otherwise
// start one in the background with the machine's Bun or Node, keep it after
// the window closes, and offer status/stop/logs. No supervisor is introduced:
// a dead server is restarted by the next launch (or by a real service manager).
//
// Two invariants keep the launch record honest across crashes and reboots:
// - a recorded pid counts as ours only while it is alive and still runs
//   pi-web/Next; a recycled pid never blocks a new start and is never killed;
// - an attach happens only when the port answers like pi-web (or gives no
//   verdict at all), so the shell's loopback capabilities are never handed to
//   whatever else squats on the port.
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
import { probePiWeb, waitUntilReachable } from "./profiles.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { runtimeCommand, serverStartArgv, serverStopArgv, spawnableCommand } from "./runtime.mjs";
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

/** Atomic publish (tmp + rename). The temp name carries the pid so two
 * launchers writing different ports never clobber each other's temp file. */
export function writeState(file, state, { write = writeFileSync, rename = renameSync, mkdir = mkdirSync, pid = process.pid } = {}) {
  mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${pid}.tmp`;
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
  windowsVerbatimArguments = false,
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
    const child = spawnFn(spawnableCommand(cmd, { env }), args, {
      cwd,
      env: { ...env, PI_WEB_NO_OPEN: "1" },
      detached: true,
      windowsHide: true,
      windowsVerbatimArguments,
      stdio: ["ignore", fd, fd],
    });
    // (spawnDetached is only ever handed a real binary: serverStartArgv already
    // wrapped any .cmd shim in cmd.exe, so a synchronous throw here is a
    // genuine ENOENT and is reported through the error listener below.)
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

/** A recorded pid is ours only while it is alive and still looks like pi-web. */
function isOwnRecord(entry, { alive = isProcessAlive, commandOf = processCommand } = {}) {
  const pid = Number(entry?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !alive(pid)) return false;
  return looksLikePiWeb(commandOf(pid));
}

async function waitOrHint(wait, candidates, { waitMs, log, logFile }) {
  try {
    await wait(candidates, { waitMs, log });
  } catch (error) {
    throw new Error(
      `${error.message}\nThe server may still be starting: check ${logFile} or run --serve stop.`,
    );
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
  /** URL path of the instance (a dev instance serves under /dev). */
  basePath = "",
  runtime,
  cli,
  cliKind = "js",
  stateFile,
  logFile,
  env = process.env,
  waitMs = 60_000,
  log = console.log,
  probe = probePiWeb,
  wait = waitUntilReachable,
  spawnServer = spawnDetached,
  now = () => new Date().toISOString(),
  alive = isProcessAlive,
  commandOf = processCommand,
} = {}) {
  const url = `http://${host}:${port}${basePath}/`;
  const identity = await probe(url);
  if (identity === "pi-web" || identity === "unknown") return { url, attached: true, pid: null, identity };
  if (identity !== "down") {
    throw new Error(
      `${url} is answered by something that is not pi-web; free the port or choose another --serve-port`,
    );
  }

  const existing = readState(stateFile).servers[String(port)];
  if (isOwnRecord(existing, { alive, commandOf })) {
    log(`[serve] ${url} is still starting (pid ${existing.pid}); waiting`);
    await waitOrHint(wait, [{ profile: "desktop", url }], { waitMs: waitMs, log: (line) => log(`[serve] ${line}`), logFile });
    return { url, attached: true, pid: existing.pid, identity: "pi-web" };
  }
  if (existing) {
    log(`[serve] dropping the stale launch record for ${port} (pid ${existing.pid ?? "?"} is no longer pi-web)`);
    setServerEntry(stateFile, port, null);
  }

  const argv = serverStartArgv(runtime, { cli, kind: cliKind }, { port, host });
  const child = spawnServer(argv.cmd, argv.args, { logFile, env, windowsVerbatimArguments: argv.windowsVerbatimArguments === true });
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
  await waitOrHint(wait, [{ profile: "desktop", url }], { waitMs: waitMs, log: (line) => log(`[serve] ${line}`), logFile });
  log(`[serve] ready: ${url}`);
  return { url, attached: false, pid: child.pid, identity: "pi-web" };
}

/**
 * Stop the instance this launcher started. Never touches an attached one, and
 * never touches the port at all once the recorded pid belongs to someone else.
 */
export async function stopServer({
  port,
  stateFile,
  runtime,
  cli,
  cliKind = "js",
  log = console.log,
  debug = () => {},
  run = runCommand,
  kill = killTree,
  probe = probePiWeb,
  alive = isProcessAlive,
  commandOf = processCommand,
  settleMs = 2000,
} = {}) {
  const entry = readState(stateFile).servers[String(port)];
  if (!entry) return { stopped: false, reason: "not started by the desktop launcher" };
  const url = `http://127.0.0.1:${port}/`;

  const pid = Number(entry.pid);
  const running = Number.isSafeInteger(pid) && pid > 0 && alive(pid);
  const command = running ? commandOf(pid) : "";
  debug(`stop: entry pid ${pid} running=${running} command=${command.slice(0, 80) || "-"} cli=${cli || "-"} runtime=${runtime ? `${runtime.kind}:${runtime.bin}` : "-"}`);
  if (command && !looksLikePiWeb(command)) {
    // The number was recycled by another process: the record is void. `pi-web
    // stop --port` would act on whatever serves there now, so leave it alone.
    setServerEntry(stateFile, port, null);
    return {
      stopped: false,
      reason: `launch record pid ${pid} now belongs to another process (${command.slice(0, 80)}); port ${port} left alone`,
    };
  }

  if (cli && runtime) {
    const argv = serverStopArgv(runtime, { cli, kind: cliKind }, { port });
  // `pi-web stop` through cmd.exe needs the verbatim command line too.
    const result = await run(argv.cmd, argv.args, { windowsVerbatimArguments: argv.windowsVerbatimArguments === true });
    debug(`stop: ${argv.cmd} ${argv.args.join(" ")} -> exit ${result.code}${result.stdout ? ` out=${String(result.stdout).trim().slice(-120)}` : ""}${result.stderr ? ` err=${String(result.stderr).trim().slice(-120)}` : ""}`);
    if (result.code === 0) {
      // `pi-web stop` is idempotent and answers 0 for "nothing to stop" — which
      // is also what an older pi-web says about a server it does not recognise
      // as its own (one started under Bun). Success is only believable once the
      // port has actually gone quiet; otherwise the verified pid fallback runs.
      if (await settlesDown(probe, url, settleMs)) {
        setServerEntry(stateFile, port, null);
        log(`[serve] stopped ${port} via pi-web stop`);
        return { stopped: true, via: "cli" };
      }
      log(`[serve] pi-web stop reported success but ${url} still answers; falling back to the recorded pid`);
    }
    if (result.code !== 0) {
      const tail = String(result.stderr || result.stdout || "").trim().split("\n").slice(-2).join(" | ");
      log(`[serve] pi-web stop exited ${result.code}${tail ? `: ${tail}` : ""}; falling back to the recorded pid`);
    }
  }

  if (running) {
    if (!command || !looksLikePiWeb(command)) {
      // Unreadable command line: nothing proves this is ours, and the record
      // cannot help a later stop either — drop it rather than leave a dead end.
      setServerEntry(stateFile, port, null);
      return {
        stopped: false,
        reason: command
          ? `pid ${pid} no longer looks like pi-web (${command.slice(0, 120)}); refusing to kill`
          : `pid ${pid} is alive but its command line is unreadable; refusing to kill`,
      };
    }
    kill(pid);
    log(`[serve] killed pid ${pid} (${command.slice(0, 120)})`);
  }
  setServerEntry(stateFile, port, null);
  return { stopped: true, via: "pid" };
}

/** Wait up to `settleMs` for the port to go quiet after a stop. */
async function settlesDown(probe, url, settleMs) {
  const deadline = Date.now() + settleMs;
  for (;;) {
    const identity = await probe(url);
    if (identity === "down") return true;
    if (Date.now() >= deadline) return false;
    await delay(200);
  }
}

export async function serverStatus({ port, basePath = "", stateFile, probe = probePiWeb } = {}) {
  const url = `http://127.0.0.1:${port}${basePath}/`;
  const identity = await probe(url);
  return {
    port,
    url,
    up: identity !== "down",
    identity,
    entry: readState(stateFile).servers[String(port)] || null,
  };
}

export function describeIdentity(identity) {
  switch (identity) {
    case "pi-web":
      return "pi-web";
    case "unknown":
      return "unidentified (busy, compiling or auth-gated)";
    case "foreign":
      return "another service, not pi-web";
    default:
      return "down";
  }
}

export function formatStatus(status) {
  const lines = [`${status.url}  ${status.up ? `up · ${describeIdentity(status.identity)}` : "down"}`];
  // A dev instance serves under a basePath (/dev): the bare root then answers
  // 404 and looks foreign. Say so instead of leaving the reader puzzled.
  if (status.identity === "foreign") {
    lines.push("  note: status probes the bare root; a dev instance serves under a basePath (e.g. /dev)");
  }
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
    // tasklist only reports the image name (bun.exe / node.exe), which says
    // nothing about the command; the real command line needs CIM.
    const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
    const cim = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8000,
    });
    const command = String(cim.stdout || "").trim();
    if (command) return command;
    const result = run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const match = /^"([^"]*)","(\d+)"/.exec(String(result.stdout || ""));
    return match && match[2] === String(pid) ? match[1] : "";
  }
  const result = run("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5000 });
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
