/**
 * Bun-native PTY shim — a node-pty compatible `spawn()` built on `Bun.spawn({ terminal })`.
 *
 * Why this exists: node-pty's native addon loads under Bun, but its PTY master fd is never
 * readable from JS (bun#25822), so `onData` never fires and the shell looks dead. Bun >= 1.4
 * ships a first-class PTY (`openpty()` on Linux/macOS, ConPTY on Windows) which is what this
 * module wraps.
 *
 * This copy lives with the aiti-cmd runner (the only extension that spawns a PTY itself); the
 * host's own terminal path keeps the twin at lib/pty-bun.ts. Keep the two in step until the
 * adapter moves into a shared package.
 *
 * Reproduces the slice of the node-pty surface the runner uses: `pid`, `onData`, `onExit`
 * (with the signal number the audit log renders), `write`, `resize`, `kill`.
 */

/** POSIX signal numbers, the shape node-pty reports in `onExit`. */
const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGBUS: 7,
  SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13,
  SIGALRM: 14, SIGTERM: 15, SIGCHLD: 17, SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20,
  SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26,
  SIGPROF: 27, SIGWINCH: 28, SIGIO: 29, SIGPWR: 30, SIGSYS: 31,
};

/** node-pty `IExitEvent` subset we pass to listeners. */
export interface PtyExitEvent {
  exitCode: number;
  signal?: number;
}

export interface PtyLike {
  readonly pid: number;
  onData(listener: (data: string) => void): { dispose: () => void };
  onExit(listener: (event: PtyExitEvent) => void): { dispose: () => void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface BunPtySpawnOptions {
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

interface BunGlobal {
  spawn: (cmd: string[], options: Record<string, unknown>) => BunSubprocess;
  Terminal: new (options: Record<string, unknown>) => BunTerminal;
}

interface BunTerminal {
  write(data: string): number;
  resize(cols: number, rows: number): void;
  close(): void;
  closed: boolean;
}

interface BunSubprocess {
  pid: number;
  exited: Promise<number>;
  signalCode: string | null;
  kill(signal?: number | string): void;
}

/** True when the current process runs on Bun (any version). */
export function isBunRuntime(): boolean {
  return Boolean(process.versions?.bun);
}

/** True when the current process runs on Bun and Bun exposes its native PTY. */
export function isBunPtyAvailable(): boolean {
  const bun = (globalThis as unknown as { Bun?: Partial<BunGlobal> }).Bun;
  return Boolean(bun && typeof bun.spawn === "function" && typeof bun.Terminal === "function");
}

export function spawnBunPty(file: string, args: string[], options: BunPtySpawnOptions): PtyLike {
  const bun = (globalThis as unknown as { Bun: BunGlobal }).Bun;
  const dataListeners: ((data: string) => void)[] = [];
  const exitListeners: ((event: PtyExitEvent) => void)[] = [];
  // Data can arrive before the caller attaches onData (the shell may print its prompt
  // immediately), so hold it until the first listener shows up.
  const pending: string[] = [];
  const decoder = new TextDecoder();
  // The child can be gone while its last bytes are still on the way: Bun resolves `exited` a
  // millisecond or two before the terminal's final data callback runs, so closing the PTY on
  // exit would drop that tail. Drain for a moment first (measured: tail arrives within ~2ms).
  const EXIT_DRAIN_MS = 15;
  let childGone = false;
  let finished = false;
  let exitEvent: PtyExitEvent | null = null;

  const emitData = (text: string): void => {
    if (!text) return;
    if (dataListeners.length === 0) {
      pending.push(text);
      return;
    }
    for (const listener of dataListeners) listener(text);
  };

  const terminal = new bun.Terminal({
    cols: options.cols ?? 80,
    rows: options.rows ?? 24,
    ...(options.name ? { name: options.name } : {}),
    data(_terminal: unknown, chunk: Uint8Array): void {
      emitData(decoder.decode(chunk, { stream: true }));
    },
  });

  let proc: BunSubprocess;
  try {
    proc = bun.spawn([file, ...args], {
      cwd: options.cwd,
      env: options.env,
      terminal,
    });
  } catch (error) {
    // A missing shell or a deleted cwd throws here; the PTY pair is already open, so close it.
    if (!terminal.closed) terminal.close();
    throw error;
  }

  // node-pty's onExit reports the *process* exit code, while Bun's terminal `exit` callback
  // reports PTY stream lifecycle. `exited` is the subprocess truth, so drive exit from it.
  void proc.exited.then(
    (code) => {
      childGone = true;
      setTimeout(() => finish(code ?? 0), EXIT_DRAIN_MS);
    },
    () => {
      childGone = true;
      setTimeout(() => finish(0), EXIT_DRAIN_MS);
    },
  );

  function finish(code: number): void {
    if (finished) return;
    // Flush whatever the streaming decoder still holds before announcing the exit.
    emitData(decoder.decode());
    finished = true;
    // node-pty reports the signal as a number; Bun only has the name.
    const signal = proc.signalCode ? SIGNAL_NUMBERS[proc.signalCode] ?? 0 : 0;
    exitEvent = { exitCode: code, signal };
    // A finished process leaves its PTY pair open; without this every terminal leaks four fds.
    if (!terminal.closed) terminal.close();
    for (const listener of exitListeners) listener(exitEvent);
  }

  return {
    get pid() {
      return proc.pid;
    },
    onData(listener) {
      dataListeners.push(listener);
      if (pending.length) {
        const buffered = pending.join("");
        pending.length = 0;
        listener(buffered);
      }
      return {
        dispose() {
          const index = dataListeners.indexOf(listener);
          if (index >= 0) dataListeners.splice(index, 1);
        },
      };
    },
    onExit(listener) {
      exitListeners.push(listener);
      if (exitEvent) listener(exitEvent);
      return {
        dispose() {
          const index = exitListeners.indexOf(listener);
          if (index >= 0) exitListeners.splice(index, 1);
        },
      };
    },
    write(data) {
      if (!childGone && !finished) terminal.write(data);
    },
    resize(cols, rows) {
      if (!terminal.closed) terminal.resize(cols, rows);
    },
    kill(signal) {
      if (childGone || finished) return;
      try {
        proc.kill(signal);
      } catch {
        proc.kill();
      }
    },
  };
}