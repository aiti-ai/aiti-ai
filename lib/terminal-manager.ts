import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { readFile } from "fs/promises";
import { homedir } from "os";
import type { IPty } from "node-pty";
import { getPowerShellConfig } from "@earendil-works/pi-coding-agent";
import { isBunPtyAvailable, isBunRuntime, spawnBunPty } from "./pty-bun.ts";
import { samePath } from "./paths.ts";
import { clearTerminalInputWriters, orderedTerminalInput, type TerminalInputState } from "./terminal-input-order.ts";
import { STOP_SIGNALS } from "./server-process.ts";
import type { DebugServerGlobal } from "./debug-types.ts";
import { publishPageEventToBus } from "./agent-page-events.ts";
import { shellEnvironment } from "./shell-env.ts";

export { shellEnvironment };

export type TerminalEvent =
  | { type: "output"; data: string; offset: number; reset?: boolean }
  | { type: "exit"; exitCode: number }
  | { type: "closed" };

type TerminalListener = (event: TerminalEvent) => void;

interface TerminalRecord {
  pty: IPty;
  cwd: string;
  listeners: Set<TerminalListener>;
  /** The newest output, up to twice MAX_BACKLOG; a new stream replays the last MAX_BACKLOG of it. */
  backlog: string;
  offset: number;
  exited: boolean;
  exitCode: number | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
  /**
   * For the debug panel: when `cleanupTimer` removes the shell; null while no cleanup is armed
   * (a stream is attached). A record created before a hot reload has none.
   */
  cleanupAt?: number | null;
  /** Each page's input, by its writer's id. A record created before a hot reload has none. */
  inputWriters?: Map<string, TerminalInputState>;
}

declare global {
  var __piWebTerminals: Map<string, TerminalRecord> | undefined;
  /** Written by extensions/aiti-event-bus: whether any live bus connection subscribes to a topic. */
  var __aitiEventBusHasSubscriber: ((type: string) => boolean) | undefined;
}

// ponytail: bounded replay; use terminal serialization if full-screen snapshots become necessary.
const MAX_BACKLOG = 128 * 1024;
export const TERMINAL_RECONNECT_MS = 120_000;

/**
 * Whether the shell is running a program in the foreground: a pty's foreground process group
 * (tpgid) is the shell's own at a prompt, and the command's while one runs. The shell's children
 * are no measure of that: a prompt theme may keep a helper running beside an idle prompt
 * (powerlevel10k's gitstatusd, zsh-async workers), and such a shell would never be closed. So a
 * background or stopped job does not count either. Linux has tpgid in /proc; macOS has `ps`.
 * Windows has neither, and there the answer is always no, so a terminal closes as before.
 */
async function runsForegroundProgram(shellPid: number): Promise<boolean> {
  if (process.platform === "win32") return false;
  // A pty's shell leads its session, so its process group has its pid.
  const foreign = (tpgid: number) => tpgid > 0 && tpgid !== shellPid;
  try {
    // "pid (comm) state ppid pgrp session tty_nr tpgid …", and comm may hold spaces and brackets.
    const stat = await readFile(`/proc/${shellPid}/stat`, "utf8");
    return foreign(Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[5]));
  } catch {
    // Not Linux.
  }
  return new Promise((resolve) => {
    execFile("ps", ["-o", "tpgid=", "-p", String(shellPid)], { timeout: 5000 }, (error, stdout) => resolve(!error && foreign(Number(stdout.trim()))));
  });
}

/** Replaceable in tests. */
export const terminalChecks = { runsForegroundProgram };

function registry(): Map<string, TerminalRecord> {
  if (!globalThis.__piWebTerminals) {
    globalThis.__piWebTerminals = new Map();
    const shutdown = () => {
      for (const id of globalThis.__piWebTerminals!.keys()) killTerminal(id, true);
    };
    process.once("exit", shutdown);
    // A Windows service stop arrives as SIGBREAK (STOP_SIGNALS): wired to
    // SIGINT/SIGTERM alone, the shells outlived the server they belonged to.
    for (const signal of STOP_SIGNALS) process.once(signal, shutdown);
  }
  return globalThis.__piWebTerminals;
}



/**
 * A new terminal's shell. Windows: PowerShell as pi's `powershell` tool resolves it (PowerShell 7,
 * then Windows PowerShell; `where` keeps a Store install's WindowsApps alias), else ComSpec / cmd.
 */
export function terminalShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  powerShell: () => { shell: string } = getPowerShellConfig,
): { file: string; args: string[] } {
  if (platform !== "win32") return { file: env.SHELL || "/bin/sh", args: ["-l"] };
  try {
    return { file: powerShell().shell, args: [] };
  } catch {
    return { file: env.ComSpec ?? "cmd.exe", args: [] };
  }
}

function emit(record: TerminalRecord, event: TerminalEvent): void {
  for (const listener of record.listeners) listener(event);
}

/** Terminal event bus publishing (the single SSE convergence point for page events): publishes
 *  whenever the terminal exists, frame protocol
 *  { type: "terminal-<id>", evt: <TerminalEvent.type>, ...payload } (see the reassembly
 *  convention in lib/event-bus-client.ts — after reassembly, field-for-field identical to the
 *  original SSE frame). Wide publish (publishPageEventToBus: core sinks + bus slot); the bus
 *  filters by allowlist, so with no subscribers it is only an in-process function call with zero
 *  connection overhead; fallback clients keep using the original SSE (not routed through
 *  publish) — the two channels coexist without interference. */
function publishTerminalBusEvent(id: string, event: TerminalEvent): void {
  const { type, ...payload } = event;
  publishPageEventToBus(`terminal-${id}`, { evt: type, ...payload });
}

/** A bus-only terminal subscription never calls subscribeTerminal(), so it has no local listener. */
function busWatchesTerminal(id: string): boolean {
  try {
    return globalThis.__aitiEventBusHasSubscriber?.(`terminal-${id}`) === true;
  } catch {
    return false;
  }
}

function scheduleCleanup(id: string, record: TerminalRecord): void {
  if (record.cleanupTimer || record.listeners.size || registry().get(id) !== record) return;
  record.cleanupAt = Date.now() + TERMINAL_RECONNECT_MS;
  record.cleanupTimer = setTimeout(() => void expire(id, record), TERMINAL_RECONNECT_MS);
  record.cleanupTimer.unref?.();
}

/**
 * No stream for TERMINAL_RECONNECT_MS. A shell at its prompt is closed; one still running a
 * program in the foreground (a dev server, a build) is kept, and looked at again after the same time.
 */
async function expire(id: string, record: TerminalRecord): Promise<void> {
  record.cleanupTimer = null;
  record.cleanupAt = null;
  const busy = !record.exited && await terminalChecks.runsForegroundProgram(record.pty.pid);
  // A stream may have come back, or the terminal been closed, while the check ran.
  if (record.listeners.size || record.cleanupTimer || registry().get(id) !== record) return;
  // Bus-only browser streams keep an idle terminal alive just like an SSE listener, and are
  // re-checked after the foreground probe so a watcher arriving or leaving during it is seen.
  const watched = !record.exited && busWatchesTerminal(id);
  if (busy || watched) scheduleCleanup(id, record);
  else killTerminal(id);
}

function dimension(value: number, fallback: number): number {
  return Math.min(1000, Math.max(2, Number.isFinite(value) ? Math.floor(value) : fallback));
}

/** `text.slice(start)` without starting on the trailing half of a surrogate pair. */
function sliceFrom(text: string, start: number): string {
  let from = Math.max(0, start);
  if (from < text.length) {
    const code = text.charCodeAt(from);
    if (code >= 0xdc00 && code <= 0xdfff) from += 1;
  }
  return text.slice(from);
}

export function createTerminal(cwd: string, cols: number, rows: number, id: string = randomUUID()): string {
  const existing = registry().get(id);
  if (existing) {
    if (!samePath(existing.cwd, cwd)) throw new Error("Terminal belongs to a different workspace");
    return id;
  }
  let spawn: typeof import("node-pty").spawn;
  if (isBunPtyAvailable()) {
    // Bun cannot read from node-pty's PTY master fd (bun#25822), so use Bun's own PTY there.
    spawn = spawnBunPty as unknown as typeof import("node-pty").spawn;
  } else if (isBunRuntime()) {
    // Splitting this out of the try avoids reporting a missing native module: node-pty is
    // installed and loadable on Bun, it just never delivers a byte.
    throw new Error(
      "This Bun build has no native PTY (Bun.Terminal, Bun >= 1.4). Run pi-web under Node, " +
      "or upgrade Bun; pi-web then uses Bun's PTY automatically instead of node-pty.",
    );
  } else {
    try {
      // Load inside creation so native module failures reach the API's JSON error handler.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ spawn } = require("node-pty") as typeof import("node-pty"));
    } catch (error) {
      throw new Error(
        `Cannot load the node-pty native terminal module for ${process.platform}-${process.arch}. ` +
        "The binary may be missing or incompatible. In the pi-web installation directory " +
        "(the npx cache directory when using npx), run: npm rebuild node-pty --build-from-source --ignore-scripts=false --foreground-scripts. " +
        "On Debian/Ubuntu, install build tools first: sudo apt-get install -y python3 build-essential. " +
        `Then restart pi-web. Original error: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  const shell = terminalShell();
  const pty = spawn(shell.file, shell.args, {
    name: "xterm-256color",
    cols: dimension(cols, 80),
    rows: dimension(rows, 24),
    cwd: cwd || homedir(),
    env: shellEnvironment(),
  });
  const record: TerminalRecord = {
    pty,
    cwd,
    listeners: new Set(),
    backlog: "",
    offset: 0,
    exited: false,
    exitCode: null,
    cleanupTimer: null,
    cleanupAt: null,
  };
  registry().set(id, record);
  // Includes creations whose response or initial SSE connection never arrives.
  scheduleCleanup(id, record);

  pty.onData((data) => {
    record.backlog += data;
    // Cut back once it has doubled, not on every chunk: each cut copies the whole replay.
    if (record.backlog.length > 2 * MAX_BACKLOG) record.backlog = sliceFrom(record.backlog, record.backlog.length - MAX_BACKLOG);
    record.offset += data.length;
    const event: TerminalEvent = { type: "output", data, offset: record.offset };
    emit(record, event);
    publishTerminalBusEvent(id, event);
  });
  pty.onExit(({ exitCode }) => {
    if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
    record.cleanupTimer = null;
    record.cleanupAt = null;
    record.exited = true;
    record.exitCode = exitCode;
    if (record.inputWriters) clearTerminalInputWriters(record.inputWriters);
    const event: TerminalEvent = { type: "exit", exitCode };
    emit(record, event);
    publishTerminalBusEvent(id, event);
    scheduleCleanup(id, record);
  });
  return id;
}

export function hasTerminal(id: string): boolean {
  return registry().has(id);
}

export function getTerminalCwd(id: string): string | undefined {
  return registry().get(id)?.cwd;
}

/**
 * Counts for the debug panel. Reads the map as it is: `registry()` would create it and install
 * the process handlers, and nothing here touches a timer or a stream. A record from before a hot
 * reload has no `cleanupAt` and adds no deadline.
 */
export function getTerminalStats(now = Date.now()): DebugServerGlobal["terminals"] {
  const stats: DebugServerGlobal["terminals"] = { count: 0, listeners: 0, detached: 0, exited: 0, nextCleanupAt: null };
  const terminals = globalThis.__piWebTerminals;
  if (!(terminals instanceof Map)) return stats;
  for (const record of terminals.values()) {
    const listeners = record.listeners?.size ?? 0;
    stats.count += 1;
    stats.listeners += listeners;
    if (listeners === 0) stats.detached += 1;
    if (record.exited) stats.exited += 1;
    const cleanupAt = record.cleanupAt;
    if (typeof cleanupAt !== "number") continue;
    // A deadline already passed fires on the next turn of the loop.
    const due = Math.max(cleanupAt, now);
    if (stats.nextCleanupAt === null || due < stats.nextCleanupAt) stats.nextCleanupAt = due;
  }
  return stats;
}

export function subscribeTerminal(
  id: string,
  listener: TerminalListener,
  after?: number,
): { output: Extract<TerminalEvent, { type: "output" }>; exited: boolean; exitCode: number | null; unsubscribe: () => void } | null {
  const record = registry().get(id);
  if (!record) return null;
  record.listeners.add(listener);
  if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
  record.cleanupTimer = null;
  record.cleanupAt = null;
  const backlog = sliceFrom(record.backlog, record.backlog.length - MAX_BACKLOG);
  const start = record.offset - backlog.length;
  const reset = after === undefined || after < start || after > record.offset;
  return {
    output: {
      type: "output",
      data: reset ? backlog : sliceFrom(backlog, after - start),
      offset: record.offset,
      reset,
    },
    exited: record.exited,
    exitCode: record.exitCode,
    unsubscribe: () => {
      record.listeners.delete(listener);
      scheduleCleanup(id, record);
    },
  };
}

export function writeTerminal(id: string, data: string): boolean {
  const record = registry().get(id);
  if (!record || record.exited) return false;
  record.pty.write(data);
  return true;
}

/** `writeTerminal()` for input that waits its turn: false when it was refused, null when there is no shell to type into. */
export async function writeTerminalInOrder(id: string, writerId: string, seq: number, data: string): Promise<boolean | null> {
  const record = registry().get(id);
  if (!record || record.exited) return null;
  record.inputWriters ??= new Map();
  if (await orderedTerminalInput(record.inputWriters, writerId, seq, data, (input) => record.pty.write(input))) return true;
  // The shell may have ended, or the terminal been closed, while this was held.
  return record.exited || !hasTerminal(id) ? null : false;
}

export function resizeTerminal(id: string, cols: number, rows: number): boolean {
  const record = registry().get(id);
  if (!record || record.exited) return false;
  record.pty.resize(dimension(cols, 80), dimension(rows, 24));
  return true;
}

export function killTerminal(id: string, force = false): boolean {
  const record = registry().get(id);
  if (!record) return false;
  if (record.inputWriters) clearTerminalInputWriters(record.inputWriters);
  if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
  record.cleanupAt = null;
  registry().delete(id);
  if (!record.exited) {
    // node-pty on Windows throws for any signal, possibly later in a deferred
    // callback, and its plain kill() already ends the console's processes.
    if (process.platform === "win32") {
      record.pty.kill();
    } else {
      record.pty.kill(force ? "SIGKILL" : undefined);
    }
    // A shell may trap SIGHUP; explicit close and lease expiry must still finish.
    if (!force && process.platform !== "win32") {
      record.cleanupTimer = setTimeout(() => {
        if (!record.exited) record.pty.kill("SIGKILL");
      }, 2000);
      record.cleanupTimer.unref?.();
    }
  }
  emit(record, { type: "closed" });
  publishTerminalBusEvent(id, { type: "closed" });
  record.listeners.clear();
  return true;
}
