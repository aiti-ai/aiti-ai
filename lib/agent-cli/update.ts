/**
 * Run one agent CLI update: plan, admission, cross-instance lock, bounded
 * process, version verification and the attempt ledger.
 *
 * Every side effect is injected, so the whole decision path is testable with a
 * fake updater and no real installer.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { CliGroup } from "./resolve.ts";
import type { AgentCliAttempt, AgentCliCheck } from "./types.ts";
import { AGENT_CLI_LIMITS } from "./types.ts";
import { resolveUpdatePlan, type UpdatePlanTools } from "./plan.ts";
import { compareVersions, isValidVersion } from "./version.ts";
import { killTree, windowsCommand, type ProbeResult, type ProbeSpec } from "./probe.ts";
import { attemptKey, canAttempt, type AttemptLedger } from "./attempts.ts";
import type { UpdateLockInfo } from "./lock.ts";

export interface UpdaterSpec {
  argv: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  idleMs?: number;
  maxMs?: number;
  maxOutputBytes?: number;
}

export interface UpdaterResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  stoppedBecause?: string;
  error?: string;
}

/**
 * Spawn an installer and watch it: quiet for `idleMs` means it is waiting on a
 * prompt (stop), `maxMs` is the hard ceiling, and output is kept to the tail.
 */
export function runUpdater(spec: UpdaterSpec): Promise<UpdaterResult> {
  const idleMs = spec.idleMs ?? AGENT_CLI_LIMITS.updaterIdleMs;
  const maxMs = spec.maxMs ?? AGENT_CLI_LIMITS.updaterMaxMs;
  const maxOutput = spec.maxOutputBytes ?? AGENT_CLI_LIMITS.outputLimitBytes;
  const { file, args } = windowsCommand(spec.argv[0], spec.argv.slice(1));
  return new Promise((resolve) => {
    let output = "";
    let stoppedBecause: string | undefined;
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number | null, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      resolve({
        ok: exitCode === 0 && !stoppedBecause,
        exitCode,
        output,
        ...(stoppedBecause ? { stoppedBecause } : {}),
        ...(error ? { error } : {}),
      });
    };
    const stop = (reason: string, child: { pid?: number; kill(signal?: NodeJS.Signals): boolean }): void => {
      stoppedBecause ??= reason;
      killTree(child);
    };
    const child = spawn(file, args, {
      cwd: spec.cwd ?? homedir(),
      env: spec.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const armIdle = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => stop(`no output for ${Math.round(idleMs / 60_000)} minutes`, child), idleMs);
      idleTimer.unref?.();
    };
    const hardTimer = setTimeout(() => stop(`did not finish within ${Math.round(maxMs / 60_000)} minutes`, child), maxMs);
    hardTimer.unref?.();
    const collect = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      if (output.length > maxOutput) output = output.slice(-maxOutput);
      armIdle();
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (code) => finish(code));
    armIdle();
  });
}

export interface UpdateDeps {
  tools: UpdatePlanTools;
  /** Provider registry keys with a live session process. */
  inUseProviderTypes: ReadonlySet<string>;
  now(): number;
  acquireLock(info: UpdateLockInfo): Promise<(() => Promise<void>) | null>;
  readAttempts(): Promise<AttemptLedger>;
  recordAttempt(attempt: AgentCliAttempt): Promise<void>;
  probe(spec: ProbeSpec): Promise<ProbeResult>;
  forgetVersion(cliId: string): void;
  runUpdater?(spec: UpdaterSpec): Promise<UpdaterResult>;
  auto?: boolean;
}

export interface UpdateAnswer {
  ok: boolean;
  status: number;
  cliId: string;
  command?: string;
  output?: string;
  installedBefore?: string | null;
  installedAfter?: string | null;
  latestVersion?: string | null;
  verified?: boolean;
  error?: string;
  reason?: "busy" | "locked" | "not-runnable" | "no-plan" | "pending" | "cooldown" | "already-succeeded";
}

/** One update, end to end. Never throws for expected refusals; they carry a status. */
export async function updateCliGroup(
  group: CliGroup,
  check: AgentCliCheck | undefined,
  deps: UpdateDeps,
): Promise<UpdateAnswer> {
  const cliId = check?.id ?? group.key;
  const plan = resolveUpdatePlan({
    program: group.program,
    programArgs: group.programArgs,
    update: group.update,
    tools: deps.tools,
    ...(check?.realPath ? { realPath: check.realPath } : {}),
  });
  if (!plan) return { ok: false, status: 423, cliId, reason: "no-plan", error: "this CLI declares no update method" };
  if (!plan.runnable || !plan.argv) {
    return { ok: false, status: 423, cliId, reason: "not-runnable", command: plan.command, error: "run the update command yourself" };
  }
  if (group.providerTypes.some((type) => deps.inUseProviderTypes.has(type))) {
    return { ok: false, status: 409, cliId, reason: "busy", error: "a session using this CLI is running; stop it first" };
  }
  const targetVersion = check?.latestVersion ?? check?.installedVersion ?? "unknown";
  const lock = await deps.acquireLock({ cliId, targetVersion, command: plan.command });
  if (!lock) {
    return { ok: false, status: 409, cliId, reason: "locked", error: "another instance is updating this CLI" };
  }
  let pendingRecorded = false;
  try {
    const ledger = await deps.readAttempts();
    const previous = ledger[attemptKey(cliId, targetVersion)];
    const verdict = canAttempt(previous, targetVersion, deps.now(), { auto: deps.auto });
    if (!verdict.allowed) {
      return {
        ok: false,
        status: 409,
        cliId,
        reason: verdict.reason,
        error: `update not allowed now (${verdict.reason})`,
      };
    }
    const before = await deps.probe({ program: group.program, programArgs: group.programArgs, versionArgs: group.versionArgs, parseVersion: group.parseVersion });
    await deps.recordAttempt({
      cliId,
      targetVersion,
      outcome: "pending",
      attemptedAt: deps.now(),
      command: plan.command,
    });
    pendingRecorded = true;
    const run = await (deps.runUpdater ?? runUpdater)({ argv: plan.argv });
    deps.forgetVersion(cliId);
    const after = await deps.probe({ program: group.program, programArgs: group.programArgs, versionArgs: group.versionArgs, parseVersion: group.parseVersion });
    const target = check?.latestVersion;
    const verified = !run.ok
      ? false
      : target && isValidVersion(target) && after.version && isValidVersion(after.version)
        ? (compareVersions(after.version, target) ?? -1) >= 0
        : after.version !== null && after.version !== before.version;
    await deps.recordAttempt({
      cliId,
      targetVersion,
      outcome: run.ok && verified ? "succeeded" : "failed",
      attemptedAt: deps.now(),
      finishedAt: deps.now(),
      command: plan.command,
      ...(run.stoppedBecause ? { detail: run.stoppedBecause } : run.error ? { detail: run.error } : {}),
    });
    pendingRecorded = false;
    return {
      ok: run.ok && verified,
      status: run.ok && verified ? 200 : 500,
      cliId,
      command: plan.command,
      output: run.output,
      installedBefore: before.version,
      installedAfter: after.version,
      latestVersion: check?.latestVersion ?? null,
      verified,
      ...(run.stoppedBecause ? { error: run.stoppedBecause } : {}),
    };
  } finally {
    if (pendingRecorded) {
      // The process layer threw: leave a failed row rather than a stale pending one.
      await deps.recordAttempt({
        cliId,
        targetVersion,
        outcome: "failed",
        attemptedAt: deps.now(),
        finishedAt: deps.now(),
        detail: "update aborted",
      }).catch(() => undefined);
    }
    await lock();
  }
}
