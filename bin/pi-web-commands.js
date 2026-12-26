"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const net = require("net");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const windowsService = require("./windows-service");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openInBrowser } = require("./browser-opener");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { runUpdate } = require("./pi-web-update");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const records = require("./run-records");

const STOP_TIMEOUT_MS = 10_000;
const STOP_POLL_MS = 200;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getPackageVersion(pkgDir = path.join(__dirname, "..")) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(pkgDir, "package.json")).version;
}

const WINDOWS_ELEVATION_HINT =
  "Windows denied access to the pi-web process. It runs with more rights than this shell"
  + " (a service, or a shell started as another user/administrator).\n"
  + "Run this command from an elevated prompt (\"Run as administrator\"), or stop the service that runs it.";

async function stopServer(record, {
  kill = process.kill,
  killTree = windowsService.killProcessTree,
  platform = process.platform,
  isAlive = records.isProcessAlive,
  wait = sleep,
  timeoutMs = STOP_TIMEOUT_MS,
  log = console.log,
  error = console.error,
  findService = windowsService.findOwningService,
  stopService = windowsService.stopService,
} = {}) {
  // The launcher, or the Next.js server a killed launcher left serving.
  const pid = record.stopPid ?? record.pid;
  if (platform === "win32") {
    // A service-managed server must be stopped through the SCM: killing its
    // tree is denied from a normal shell, and the manager (NSSM restarts on
    // exit by default) brings it back even when the kill succeeds. `selfInside`
    // means this CLI is part of that service (the upgrade assistant): stop the
    // tree then, never the service itself.
    const service = findService(pid);
    if (service && !service.selfInside) {
      let outcome;
      try {
        outcome = await stopService(service.name, { wait, timeoutMs });
      } catch (serviceError) {
        error(`Could not stop the Windows service "${service.name}" that runs pi-web (pid ${pid}): ${serviceError.message}`);
        return 1;
      }
      if (!outcome.ok) {
        error(outcome.reason === "denied"
          ? `Could not stop pi-web (pid ${pid}): the Windows service "${service.name}" needs administrator rights.\n`
            + `Run this command from an elevated prompt ("Run as administrator"), or stop the service yourself:\n`
            + `  sc stop ${service.name}`
          : `The Windows service "${service.name}" that runs pi-web (pid ${pid}) is still ${windowsService.serviceStateName(outcome.state)} after ${timeoutMs / 1000} s.`);
        return 1;
      }
      log(`Stopped pi-web on ${record.url} (pid ${pid}, Windows service "${service.name}").`);
      return 0;
    }
  }
  try {
    // The launcher forwards SIGTERM to Next.js and exits after it. Windows has
    // no SIGTERM: process.kill() would end the launcher alone and leave Next.js
    // serving the port, so end the whole process tree there.
    if (platform === "win32") killTree(pid);
    else kill(pid, "SIGTERM");
  } catch (killError) {
    if (killError.code !== "ESRCH") {
      error(`Could not stop pi-web (pid ${pid}): ${killError.message}`);
      if (platform === "win32" && killError.code === "EACCES") error(WINDOWS_ELEVATION_HINT);
      return 1;
    }
  }
  for (let waited = 0; isAlive(pid); waited += STOP_POLL_MS) {
    if (waited >= timeoutMs) {
      error(`pi-web on ${record.url} (pid ${pid}) is still running after ${timeoutMs / 1000} s.`);
      return 1;
    }
    await wait(STOP_POLL_MS);
  }
  log(`Stopped pi-web on ${record.url} (pid ${pid}).`);
  return 0;
}

async function runCommand(options, {
  runDir = records.getRunDir(),
  pkgDir = path.join(__dirname, ".."),
  open = openInBrowser,
  isAnswering = records.isServerAnswering,
  isOurs = records.isRecordProcess,
  log = console.log,
  error = console.error,
} = {}) {
  // A staged updater copy (see pi-web-update.js) runs from a temporary directory:
  // --pkg-dir points it at the installation it must act on.
  if (typeof options.pkgDir === "string" && options.pkgDir) pkgDir = options.pkgDir;
  const list = () => records.listRunRecords(runDir, { isAnswering, isOurs });
  switch (options.command) {
    case "version":
      log(getPackageVersion(pkgDir));
      return 0;
    case "status": {
      const running = await list();
      log(running.length === 0
        ? "No pi-web server is running."
        : `Running pi-web servers:\n${running.map(records.formatRunRecord).join("\n")}`);
      return 0;
    }
    case "stop":
    case "open": {
      const selected = records.selectRunRecord(await list(), options.port);
      if (!selected.record) {
        if (options.command === "stop") {
          // Idempotent: stopping an already-stopped server is success. The
          // upgrade assistant calls stop inside its stop window, where the
          // server may have exited already; a nonzero exit there aborted the
          // rollback path.
          log(selected.error);
          return 0;
        }
        error(selected.error);
        return 1;
      }
      if (options.command === "stop") {
        const code = await stopServer(selected.record, { log, error });
        if (code === 0) records.removeRunRecord(runDir, selected.record.pid);
        return code;
      }
      log(`Opening ${selected.record.url}`);
      open(selected.record.url);
      return 0;
    }
    case "update":
      return runUpdate(buildUpdateRunOptions(options, {
        pkgDir,
        currentVersion: getPackageVersion(pkgDir),
        listRecords: list,
        formatRecord: records.formatRunRecord,
        log,
        error,
      }));
    default:
      error(`Unknown command: ${options.command}`);
      return 1;
  }
}

// Binds the port as Next.js will (same port, same host) and lets it go again.
// Only EADDRINUSE counts: any other failure is left for Next.js to report.
function isPortInUse(port, hostname) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", (error) => resolve(error.code === "EADDRINUSE"));
    server.once("listening", () => server.close(() => resolve(false)));
    server.listen(Number(port), hostname);
  });
}

// Runs before a start does anything a second start must not (rotating the
// running server's preview secrets in the shared .next). Returns null to go on,
// or the exit code when the port is taken. That stays 1 even when it is a Pi
// Web: a supervisor restarting a server that is still going down must retry.
async function checkStartPort({ port, hostname, openBrowser }, {
  runDir = records.getRunDir(),
  inUse = isPortInUse,
  open = openInBrowser,
  isAnswering = records.isServerAnswering,
  isOurs = records.isRecordProcess,
  interactive = Boolean(process.stdout.isTTY),
  error = console.error,
} = {}) {
  if (port === "0" || !(await inUse(port, hostname))) return null;
  const running = (await records.listRunRecords(runDir, { isAnswering, isOurs }))
    .filter((record) => String(record.port) === port);
  const pi = running.find((record) => record.hostname === hostname) ?? running[0];
  if (pi) {
    error(`Pi Web is already running at ${pi.url}. To start another one, pass --port <port>.`);
    // Only for a person at a terminal: a supervisor's retries would open a tab each.
    if (openBrowser && interactive) open(pi.url);
    return 1;
  }
  // A Pi Web that was going down may have let go of the port since.
  if (!(await inUse(port, hostname))) return null;
  error(`Port ${port} is in use by another program. Start Pi Web on another one with --port <port>.`);
  return 1;
}

/** Options forwarded from the parsed command line into runUpdate.
 *
 *  A hand-written field list silently dropped every new update flag (the git
 *  channel's --install-cmd/--dist-dir/--build-env/--mode parsed fine and then
 *  vanished), so the parsed object is spread instead and only the runtime
 *  dependencies are overridden. */
function buildUpdateRunOptions(options, deps) {
  return { ...options, ...deps };
}

module.exports = { checkStartPort, getPackageVersion, isPortInUse, runCommand, stopServer, buildUpdateRunOptions };
