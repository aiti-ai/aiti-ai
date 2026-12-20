/**
 * Worktree provisioning jobs: link shared directories, copy ignored files,
 * and run the repository's setup script after `git worktree add`.
 *
 * Jobs live in the pi-web process (hot-reload safe via globalThis) and stream
 * state/output to SSE subscribers. A setup script is untrusted repository
 * content; callers must verify its approval hash before starting a job.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { dataRoot } from "./ext/data-dir.ts";
import { shellEnvironment } from "./shell-env.ts";
import { whichExecutable } from "./pi-runtime.ts";
import type { WorktreeHookScript, WorktreeHookShell } from "./worktree-hooks.ts";

export type ProvisioningState =
  | "queued"
  | "linking"
  | "copying"
  | "setup"
  | "ready"
  | "failed"
  | "cancelled"
  | "interrupted";

export type ProvisioningEvent =
  | { type: "state"; state: ProvisioningState; at: string }
  | { type: "output"; text: string }
  | { type: "warning"; message: string }
  | { type: "done"; state: ProvisioningState; exitCode: number | null; error?: string };

export interface ProvisioningSnapshot {
  id: string;
  worktreePath: string;
  branch: string;
  state: ProvisioningState;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  error: string | null;
  warnings: string[];
  logPath: string;
  logTail: string;
}

export const WORKTREE_PROVISIONING_LIMITS = {
  outputBytes: 1024 * 1024,
  logTailBytes: 8 * 1024,
  copyMaxBytes: 2 * 1024 ** 3,
  copyMaxEntries: 50_000,
  setupTimeoutMs: 30 * 60 * 1000,
  archiveTimeoutMs: 5 * 60 * 1000,
  maxConcurrentSetup: 2,
} as const;

const TERMINAL_STATES: ReadonlySet<ProvisioningState> = new Set([
  "ready",
  "failed",
  "cancelled",
  "interrupted",
]);

export function isTerminalProvisioningState(state: ProvisioningState): boolean {
  return TERMINAL_STATES.has(state);
}

/** Operator escape hatch for very slow setup scripts; also used by tests. */
function setupTimeoutMs(): number {
  const configured = Number(process.env.PI_WEB_WORKTREE_SETUP_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : WORKTREE_PROVISIONING_LIMITS.setupTimeoutMs;
}

interface JobArgs {
  repoRoot: string;
  worktreePath: string;
  branch: string;
  setup: WorktreeHookScript | null;
  sharedDirectories: string[];
  includePaths: string[];
}

interface Job extends JobArgs {
  id: string;
  state: ProvisioningState;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  error: string | null;
  warnings: string[];
  output: string;
  logPath: string;
  logChain: Promise<void>;
  persistChain: Promise<void>;
  subscribers: Set<(event: ProvisioningEvent) => void>;
  child: ChildProcess | null;
  cancelRequested: boolean;
  timedOut: boolean;
}

interface Registry {
  jobs: Map<string, Job>;
  repoQueues: Map<string, Promise<unknown>>;
  setupActive: number;
  setupWaiters: Array<() => void>;
  exitHooked: boolean;
}

declare global {
  var __piWorktreeProvisioning: Registry | undefined;
}

function registry(): Registry {
  if (!globalThis.__piWorktreeProvisioning) {
    const created: Registry = {
      jobs: new Map(),
      repoQueues: new Map(),
      setupActive: 0,
      setupWaiters: [],
      exitHooked: false,
    };
    globalThis.__piWorktreeProvisioning = created;
  }
  const reg = globalThis.__piWorktreeProvisioning;
  if (!reg.exitHooked) {
    reg.exitHooked = true;
    process.once("exit", () => {
      for (const job of reg.jobs.values()) {
        if (job.child) killProcessTree(job.child);
      }
    });
  }
  return reg;
}

/** Test helper: forget every job and queue. */
export function resetWorktreeProvisioningForTests(): void {
  const reg = registry();
  reg.jobs.clear();
  reg.repoQueues.clear();
  reg.setupActive = 0;
  reg.setupWaiters = [];
}

function jobDir(id: string): string {
  return join(dataRoot(), "worktree-provisioning", id);
}

function nowIso(): string {
  return new Date().toISOString();
}

function tail(text: string, maxBytes = WORKTREE_PROVISIONING_LIMITS.logTailBytes): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return text;
  return buffer.subarray(buffer.byteLength - maxBytes).toString("utf8");
}

function snapshot(job: Job): ProvisioningSnapshot {
  return {
    id: job.id,
    worktreePath: job.worktreePath,
    branch: job.branch,
    state: job.state,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    exitCode: job.exitCode,
    error: job.error,
    warnings: [...job.warnings],
    logPath: job.logPath,
    logTail: tail(job.output),
  };
}

function emit(job: Job, event: ProvisioningEvent): void {
  for (const listener of job.subscribers) {
    try {
      listener(event);
    } catch {
      // A broken subscriber must not break the job.
    }
  }
}

async function persist(job: Job): Promise<void> {
  const dir = jobDir(job.id);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "state.json");
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(snapshot(job), null, 2) + "\n");
  await rename(temp, file);
}

/** Serialize state writes so an older snapshot can never land after a newer one. */
function schedulePersist(job: Job): void {
  job.persistChain = job.persistChain.then(() => persist(job)).catch(() => undefined);
}

function setState(job: Job, state: ProvisioningState): void {
  job.state = state;
  emit(job, { type: "state", state, at: nowIso() });
  schedulePersist(job);
}

function appendOutput(job: Job, text: string): void {
  if (!text) return;
  job.output += text;
  if (Buffer.byteLength(job.output, "utf8") > WORKTREE_PROVISIONING_LIMITS.outputBytes) {
    const buffer = Buffer.from(job.output, "utf8");
    job.output = buffer.subarray(buffer.byteLength - WORKTREE_PROVISIONING_LIMITS.outputBytes).toString("utf8");
  }
  job.logChain = job.logChain
    .then(() => appendFile(job.logPath, text))
    .catch(() => undefined);
  emit(job, { type: "output", text });
}

function addWarning(job: Job, message: string): void {
  job.warnings.push(message);
  emit(job, { type: "warning", message });
}

async function finish(
  job: Job,
  state: ProvisioningState,
  exitCode: number | null = null,
  error?: string,
): Promise<void> {
  if (isTerminalProvisioningState(job.state)) return;
  job.state = state;
  job.exitCode = exitCode;
  job.error = error ?? null;
  job.finishedAt = nowIso();
  job.child = null;
  emit(job, {
    type: "state",
    state,
    at: job.finishedAt,
  });
  await job.logChain;
  schedulePersist(job);
  await job.persistChain;
  emit(job, { type: "done", state, exitCode, ...(error ? { error } : {}) });
}

// ---------------------------------------------------------------------------
// Concurrency
// ---------------------------------------------------------------------------

function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const reg = registry();
  const previous = reg.repoQueues.get(repoRoot) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  const settled = next.catch(() => undefined);
  reg.repoQueues.set(repoRoot, settled);
  void settled.then(() => {
    if (reg.repoQueues.get(repoRoot) === settled) reg.repoQueues.delete(repoRoot);
  });
  return next;
}

async function acquireSetupSlot(): Promise<() => void> {
  const reg = registry();
  const release = (): void => {
    reg.setupActive = Math.max(0, reg.setupActive - 1);
    const waiter = reg.setupWaiters.shift();
    if (waiter) waiter();
  };
  if (reg.setupActive < WORKTREE_PROVISIONING_LIMITS.maxConcurrentSetup) {
    reg.setupActive += 1;
    return release;
  }
  return new Promise((resolve) => {
    reg.setupWaiters.push(() => {
      reg.setupActive += 1;
      resolve(release);
    });
  });
}

// ---------------------------------------------------------------------------
// Process control
// ---------------------------------------------------------------------------

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
  }, 5000);
  timer.unref?.();
}

// ---------------------------------------------------------------------------
// Script execution
// ---------------------------------------------------------------------------

interface ResolvedShell {
  file: string;
  args: (scriptPath: string) => string[];
  ext: string;
  header: (env: Record<string, string>) => string;
  stopsOnError: boolean;
}

function quoteBash(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function quotePowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sanitizeCmdValue(value: string): string {
  return value.replace(/"/g, "").replace(/%/g, "%%");
}

function resolveShell(kind: WorktreeHookShell, warn: (message: string) => void): ResolvedShell {
  const isWin = process.platform === "win32";
  if (kind === "bash") {
    const bash = isWin ? whichExecutable("bash") : whichExecutable("bash") ?? "/bin/sh";
    if (bash) {
      return {
        file: bash,
        args: (scriptPath) => [scriptPath],
        ext: "sh",
        stopsOnError: true,
        header: (env) =>
          "#!/usr/bin/env bash\nset -e\n" +
          Object.entries(env).map(([key, value]) => `export ${key}=${quoteBash(value)}`).join("\n") +
          "\n",
      };
    }
    warn("bash was not found; falling back to PowerShell");
    kind = "powershell";
  }
  if (kind === "powershell" && isWin) {
    const ps = whichExecutable("pwsh") ?? whichExecutable("powershell") ?? "powershell.exe";
    return {
      file: ps,
      args: (scriptPath) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      ext: "ps1",
      stopsOnError: false,
      header: (env) =>
        "$ErrorActionPreference = 'Stop'\n" +
        Object.entries(env).map(([key, value]) => `$env:${key} = ${quotePowerShell(value)}`).join("\n") +
        "\n",
    };
  }
  if (kind === "cmd" && isWin) {
    // cmd does not stop on the first failing line; PowerShell is the Windows default.
    return {
      file: process.env.ComSpec ?? "cmd.exe",
      args: (scriptPath) => ["/d", "/s", "/c", scriptPath],
      ext: "cmd",
      stopsOnError: false,
      header: (env) =>
        "@echo off\r\n" +
        Object.entries(env).map(([key, value]) => `set "${key}=${sanitizeCmdValue(value)}"`).join("\r\n") +
        "\r\n",
    };
  }
  // POSIX fallback for a Windows-only request.
  warn(`${kind} is not available on this platform; falling back to bash`);
  const bash = whichExecutable("bash") ?? "/bin/sh";
  return {
    file: bash,
    args: (scriptPath) => [scriptPath],
    ext: "sh",
    stopsOnError: true,
    header: (env) =>
      "#!/usr/bin/env bash\nset -e\n" +
      Object.entries(env).map(([key, value]) => `export ${key}=${quoteBash(value)}`).join("\n") +
      "\n",
  };
}

interface ScriptResult {
  code: number | null;
  error?: string;
  timedOut: boolean;
}

interface RunScriptOptions {
  script: WorktreeHookScript;
  dir: string;
  logFile: string;
  repoRoot: string;
  worktreePath: string;
  timeoutMs: number;
  onWarning?: (message: string) => void;
  onOutput?: (text: string) => void;
  registerChild?: (child: ChildProcess) => void;
  isCancelled?: () => boolean;
  onTimeout?: () => void;
}

async function runScript(options: RunScriptOptions): Promise<ScriptResult> {
  const { script: hook, dir, logFile, repoRoot, worktreePath, timeoutMs } = options;
  const shell = resolveShell(hook.shell, (message) => options.onWarning?.(message));
  const scriptPath = join(dir, `hook.${shell.ext}`);
  const env: Record<string, string> = {
    ...shellEnvironment(),
    AITI_ROOT_PATH: repoRoot,
    AITI_WORKTREE_PATH: worktreePath,
    AITI_WORKSPACE_NAME: basename(worktreePath),
    AITI_WORKTREE_SETUP: "1",
  };
  const body = shell.header(env) + hook.script + "\n";
  await mkdir(dir, { recursive: true });
  await writeFile(scriptPath, body, { mode: 0o700 });
  await appendFile(
    logFile,
    `$ ${hook.shell} (${shell.file})\n$ sha256 ${hook.hash}\n$ ${hook.script.split("\n")[0]}\n`,
    { mode: 0o600 },
  );

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (result: ScriptResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawn(shell.file, shell.args(scriptPath), {
        cwd: worktreePath,
        env: env as NodeJS.ProcessEnv,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      settle({ code: null, error: error instanceof Error ? error.message : String(error), timedOut: false });
      return;
    }
    options.registerChild?.(child);
    const forward = (chunk: Buffer | string): void => {
      options.onOutput?.(String(chunk));
    };
    child.stdout?.on("data", forward);
    child.stderr?.on("data", forward);
    child.on("error", (error) => {
      settle({ code: null, error: error.message, timedOut });
    });
    child.on("close", (code) => {
      settle({ code, timedOut });
    });
    timer = setTimeout(() => {
      timedOut = true;
      options.onTimeout?.();
      killProcessTree(child);
    }, timeoutMs);
    if (options.isCancelled?.()) killProcessTree(child);
  });
}

// ---------------------------------------------------------------------------
// Job steps
// ---------------------------------------------------------------------------

async function linkSharedDirectories(job: Job): Promise<void> {
  for (const rel of job.sharedDirectories) {
    if (job.cancelRequested) return;
    const source = resolve(job.repoRoot, rel);
    const target = resolve(job.worktreePath, rel);
    try {
      await lstat(target);
      addWarning(job, `sharedDirectories: kept existing "${rel}"`);
      continue;
    } catch {
      // absent: link it
    }
    try {
      await mkdir(dirname(target), { recursive: true });
      if (process.platform === "win32") {
        await symlink(source, target, "junction");
      } else {
        await symlink(source, target, "dir");
      }
    } catch (error) {
      addWarning(job, `sharedDirectories: could not link "${rel}" (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

interface Measurement {
  bytes: number;
  entries: number;
  overBudget: boolean;
}

async function measurePath(source: string, budget: { bytes: number; entries: number }): Promise<Measurement> {
  let bytes = 0;
  let entries = 0;
  let overBudget = false;
  const top = await stat(source); // follow a top-level symlink, as the copy does
  const walk = async (path: string, isRoot: boolean): Promise<void> => {
    if (overBudget) return;
    const info = isRoot ? top : await lstat(path);
    if (info.isDirectory()) {
      for (const name of await readdir(path)) {
        const childPath = join(path, name);
        const childInfo = await lstat(childPath);
        entries += 1;
        bytes += childInfo.isFile() ? childInfo.size : 0;
        if (entries > budget.entries || bytes > budget.bytes) {
          overBudget = true;
          return;
        }
        if (childInfo.isDirectory()) await walk(childPath, false);
      }
      return;
    }
    entries += 1;
    bytes += info.isFile() ? info.size : 0;
    if (entries > budget.entries || bytes > budget.bytes) overBudget = true;
  };
  await walk(source, true);
  return { bytes, entries, overBudget };
}

async function copyIncludePaths(job: Job): Promise<void> {
  const budget = {
    bytes: WORKTREE_PROVISIONING_LIMITS.copyMaxBytes,
    entries: WORKTREE_PROVISIONING_LIMITS.copyMaxEntries,
  };
  const used = { bytes: 0, entries: 0 };
  for (const rel of job.includePaths) {
    if (job.cancelRequested) return;
    const source = resolve(job.repoRoot, rel);
    const target = resolve(job.worktreePath, rel);
    try {
      await lstat(target);
      addWarning(job, `.worktreeinclude: kept existing "${rel}"`);
      continue;
    } catch {
      // absent: copy it
    }
    let measured: Measurement;
    try {
      const copySource = (await lstat(source)).isSymbolicLink() ? await realpath(source) : source;
      measured = await measurePath(copySource, {
        bytes: budget.bytes - used.bytes,
        entries: budget.entries - used.entries,
      });
    } catch (error) {
      addWarning(job, `.worktreeinclude: could not measure "${rel}" (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    if (measured.overBudget) {
      addWarning(job, `.worktreeinclude: skipped "${rel}" (copy budget exceeded)`);
      continue;
    }
    try {
      await mkdir(dirname(target), { recursive: true });
      const copySource = (await lstat(source)).isSymbolicLink() ? await realpath(source) : source;
      await cp(copySource, target, {
        recursive: true,
        dereference: false,
        force: false,
        errorOnExist: false,
        verbatimSymlinks: true,
      });
      used.bytes += measured.bytes;
      used.entries += measured.entries;
    } catch (error) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
      addWarning(job, `.worktreeinclude: could not copy "${rel}" (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

async function runJob(job: Job): Promise<void> {
  const dir = jobDir(job.id);
  await mkdir(dir, { recursive: true });
  if (job.cancelRequested) {
    await finish(job, "cancelled");
    return;
  }
  try {
    if (job.sharedDirectories.length > 0) {
      setState(job, "linking");
      await linkSharedDirectories(job);
    }
    if (job.cancelRequested) {
      await finish(job, "cancelled");
      return;
    }
    if (job.includePaths.length > 0) {
      setState(job, "copying");
      await copyIncludePaths(job);
    }
    if (job.cancelRequested) {
      await finish(job, "cancelled");
      return;
    }
    if (!job.setup) {
      await finish(job, "ready");
      return;
    }
    setState(job, "setup");
    const release = await acquireSetupSlot();
    let result: ScriptResult;
    try {
      result = await runScript({
        script: job.setup,
        dir,
        logFile: job.logPath,
        repoRoot: job.repoRoot,
        worktreePath: job.worktreePath,
        timeoutMs: setupTimeoutMs(),
        onWarning: (message) => addWarning(job, message),
        onOutput: (text) => appendOutput(job, text),
        registerChild: (child) => {
          job.child = child;
        },
        isCancelled: () => job.cancelRequested,
        onTimeout: () => {
          job.timedOut = true;
        },
      });
    } finally {
      release();
    }
    job.child = null;
    if (job.cancelRequested) {
      await finish(job, "cancelled", result.code);
    } else if (result.timedOut) {
      await finish(job, "failed", result.code, "setup timed out");
    } else if (result.error) {
      await finish(job, "failed", null, result.error);
    } else if (result.code !== 0) {
      await finish(job, "failed", result.code, `setup exited with code ${result.code}`);
    } else {
      await finish(job, "ready", 0);
    }
  } catch (error) {
    await finish(job, "failed", null, error instanceof Error ? error.message : String(error));
  }
}

// ---------------------------------------------------------------------------
// Public job API
// ---------------------------------------------------------------------------

export interface StartProvisioningArgs extends JobArgs {}

/** Start a provisioning job; the returned snapshot is the state at call time. */
export function startProvisioning(args: StartProvisioningArgs): ProvisioningSnapshot {
  const id = `prov_${randomUUID()}`;
  const job: Job = {
    ...args,
    id,
    state: "queued",
    startedAt: nowIso(),
    finishedAt: null,
    exitCode: null,
    error: null,
    warnings: [],
    output: "",
    logPath: join(jobDir(id), "setup.log"),
    logChain: Promise.resolve(),
    persistChain: Promise.resolve(),
    subscribers: new Set(),
    child: null,
    cancelRequested: false,
    timedOut: false,
  };
  const reg = registry();
  reg.jobs.set(id, job);
  void withRepoLock(job.repoRoot, () => runJob(job)).catch(() => undefined);
  return snapshot(job);
}

/** In-memory snapshot, or a persisted one after a restart (non-terminal states become interrupted). */
export async function getProvisioningSnapshot(id: string): Promise<ProvisioningSnapshot | null> {
  const job = registry().jobs.get(id);
  if (job) return snapshot(job);
  try {
    const parsed = JSON.parse(await readFile(join(jobDir(id), "state.json"), "utf8")) as ProvisioningSnapshot;
    if (!isTerminalProvisioningState(parsed.state)) parsed.state = "interrupted";
    return parsed;
  } catch {
    return null;
  }
}

/** The newest non-terminal job for a worktree path, if any. */
export function findActiveProvisioningForPath(worktreePath: string): ProvisioningSnapshot | null {
  let found: ProvisioningSnapshot | null = null;
  for (const job of registry().jobs.values()) {
    if (job.worktreePath === worktreePath && !isTerminalProvisioningState(job.state)) {
      found = snapshot(job);
    }
  }
  return found;
}

/** Subscribe to live events. Returns an unsubscribe function. */
export function subscribeProvisioning(id: string, listener: (event: ProvisioningEvent) => void): () => void {
  const job = registry().jobs.get(id);
  if (!job) return () => undefined;
  job.subscribers.add(listener);
  return () => {
    job.subscribers.delete(listener);
  };
}

export function cancelProvisioning(id: string): boolean {
  const job = registry().jobs.get(id);
  if (!job || isTerminalProvisioningState(job.state)) return false;
  job.cancelRequested = true;
  if (job.child) killProcessTree(job.child);
  return true;
}

/** Retry a terminal job in a new job with the same arguments. */
export function retryProvisioning(id: string): ProvisioningSnapshot | null {
  const job = registry().jobs.get(id);
  if (!job || !isTerminalProvisioningState(job.state) || job.state === "ready") return null;
  return startProvisioning({
    repoRoot: job.repoRoot,
    worktreePath: job.worktreePath,
    branch: job.branch,
    setup: job.setup,
    sharedDirectories: job.sharedDirectories,
    includePaths: job.includePaths,
  });
}

/** Resolve once the job reaches a terminal state (events, not polling). */
export function waitForProvisioning(id: string): Promise<ProvisioningSnapshot> {
  const job = registry().jobs.get(id);
  if (!job) {
    return Promise.resolve({
      id,
      worktreePath: "",
      branch: "",
      state: "interrupted",
      startedAt: nowIso(),
      finishedAt: nowIso(),
      exitCode: null,
      error: "unknown provisioning job",
      warnings: [],
      logPath: "",
      logTail: "",
    });
  }
  if (isTerminalProvisioningState(job.state)) return Promise.resolve(snapshot(job));
  return new Promise((resolve) => {
    const unsubscribe = subscribeProvisioning(id, (event) => {
      if (event.type === "done") {
        unsubscribe();
        resolve(snapshot(job));
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Archive hook (synchronous, before removal)
// ---------------------------------------------------------------------------

export type ArchiveHookResult =
  | { ok: true; logPath: string }
  | { ok: false; exitCode: number | null; logTail: string; logPath: string; error?: string };

export async function runArchiveHook(args: {
  repoRoot: string;
  worktreePath: string;
  script: WorktreeHookScript;
}): Promise<ArchiveHookResult> {
  const id = `archive_${randomUUID()}`;
  const dir = jobDir(id);
  const logPath = join(dir, "archive.log");
  await mkdir(dir, { recursive: true });
  let output = "";
  const result = await runScript({
    script: args.script,
    dir,
    logFile: logPath,
    repoRoot: args.repoRoot,
    worktreePath: args.worktreePath,
    timeoutMs: WORKTREE_PROVISIONING_LIMITS.archiveTimeoutMs,
    onOutput: (text) => {
      output += text;
    },
  });
  if (result.code === 0) return { ok: true, logPath };
  const error = result.timedOut
    ? "archive timed out"
    : result.error ?? `archive exited with code ${result.code}`;
  return { ok: false, exitCode: result.code, logTail: tail(output), logPath, error };
}
