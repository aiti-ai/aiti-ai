/**
 * Process-level guards for the Next.js server, registered first thing from
 * instrumentation-node.ts (#1856).
 */

/** Set by bin/pi-web.js on the server it starts, together with an IPC channel. */
export const LAUNCHER_IPC_ENV = "PI_WEB_LAUNCHER_IPC";

/** The launcher's own force-kill delay after it forwards SIGTERM (bin/process-lifecycle.js). */
export const LAUNCHER_GONE_EXIT_MS = 5_000;

/**
 * The signals a stop arrives as. A Windows service manager (nssm, sc, WinSW)
 * stops a console app with CTRL_BREAK, which Node reports as SIGBREAK — and
 * nothing else arrives there. A cleanup wired to SIGINT/SIGTERM alone therefore
 * never ran on a service stop: the process was terminated where it stood, and the
 * terminal shells and background sessions it had started outlived it.
 */
export const STOP_SIGNALS: readonly string[] =
  process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];

/**
 * How long a stop may take. A service manager force-kills the tree when its own
 * budget runs out (nssm gives each stop method 1.5 s), so the process ends itself
 * here first — with its cleanup run — instead of dying in a TerminateProcess.
 * Kept under the launcher's own 5 s force-kill (bin/process-lifecycle.js).
 */
export const SERVICE_STOP_DEADLINE_MS = 4_000;

interface ServerProcess {
  env: Record<string, string | undefined>;
  pid: number;
  connected?: boolean;
  send?: unknown;
  once(event: "disconnect", listener: () => void): unknown;
  kill(pid: number, signal: string): unknown;
  exit(code: number): unknown;
}

/**
 * The server bin/pi-web.js starts must not outlive it. The launcher forwards
 * SIGINT/SIGTERM and force-kills after 5 s, but a launcher that is killed or
 * crashes does neither, and the server ran on for days with nobody to stop it.
 * The OS closes the launcher's IPC channel however it ends, SIGKILL included,
 * so on 'disconnect' the server sends itself the SIGTERM the launcher would
 * have forwarded. Next's cleanup waits for every open connection without a
 * timeout, so the launcher's force-kill delay still bounds it. This matters on
 * POSIX: on Windows a child that is not detached already ends with its parent
 * (libuv's kill-on-close job object), and a SIGTERM there ends it at once, as
 * the launcher's own `child.kill()` does.
 *
 * `next dev`, and a plain `next start`, carry no marker and are left alone.
 */
export function exitWithLauncher(proc: ServerProcess = process, deadlineMs = LAUNCHER_GONE_EXIT_MS): void {
  if (proc.env[LAUNCHER_IPC_ENV] !== "1") return;
  // The marker is for this process alone, not for the shells and tools it starts.
  delete proc.env[LAUNCHER_IPC_ENV];
  if (typeof proc.send !== "function") return;

  const shutDown = () => {
    setTimeout(() => proc.exit(143), deadlineMs).unref();
    proc.kill(proc.pid, "SIGTERM");
  };
  // The launcher may already be gone by the time this hook runs.
  if (proc.connected) proc.once("disconnect", shutDown);
  else shutDown();
}

interface StoppableProcess {
  on(event: string, listener: () => void): unknown;
  emit?(event: string): unknown;
  exit(code: number): unknown;
}

/**
 * Ends the server when it is told to stop, and never later than `deadlineMs`.
 *
 * Windows service managers send CTRL_BREAK, and Next's graceful path answers
 * SIGINT and SIGTERM only (start-server.js): left alone, the server kept serving
 * through the stop and then died by TerminateProcess. So a SIGBREAK is replayed
 * as the SIGTERM Next knows — after the modules that registered their own
 * handlers for STOP_SIGNALS (SSE streams, terminal shells) — and the deadline
 * exits whatever that cleanup could not finish. A second signal is the impatient
 * user's second Ctrl-C: the deadline already bounds us, so it changes nothing.
 */
export function exitOnServiceStop(
  proc: StoppableProcess = process,
  deadlineMs = SERVICE_STOP_DEADLINE_MS,
): void {
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    // Not unref'd: nothing else may keep the process alive past the deadline.
    setTimeout(() => proc.exit(143), deadlineMs);
    if (signal === "SIGBREAK") proc.emit?.("SIGTERM");
  };
  for (const signal of STOP_SIGNALS) proc.on(signal, () => stop(signal));
}

/**
 * Output with nowhere to go is dropped instead of raised. Once the reader of
 * the server's stdout or stderr is gone (a closed terminal, a launcher or GUI
 * app that quit), every write fails with EPIPE or EIO. Node's stdio streams
 * never stay destroyed, so after the first failure each failed write, from
 * `console.*` too, ends as an 'error' event nobody handles. Next logs that
 * uncaughtException with console.error, to the same dead stderr, which raises
 * the next one: a loop that held a core at 100%.
 */
export function ignoreClosedOutput(streams: NodeJS.EventEmitter[] = [process.stdout, process.stderr]): void {
  for (const stream of streams) stream.on("error", () => {});
}
