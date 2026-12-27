/**
 * Boot resume runner: after a restart, continue the sessions the user marked
 * for it, once per process.
 *
 * Data source is the running journal's interrupted set (the sessions that were
 * running when the previous process stopped), validated by
 * `scanInterruptedSessions()` and executed through the existing
 * `resolveInterruptedSession()` primitive (open the session, send "Continue").
 *
 * Red line: this runs unattended, so every gate must hold before a prompt is
 * sent:
 *   - both the global switch and the session's own mark are on;
 *   - the interrupted turn is unfinished, and not one the user stopped
 *     (`stopReason: "aborted"`);
 *   - the session file is a pi session (never drive another agent family's
 *     file with pi's runtime);
 *   - scan/rpc-manager single-writer gates (external, subagent, TUI bridge,
 *     detached wrapper, another instance) passed;
 *   - the session was not opened in this instance while we waited.
 * Queued messages are left alone: they stay in the sidecar for the manual
 * recovery dialog, so nothing unread is delivered automatically.
 */
import { readSessionHeader } from "./session-reader.ts";
import {
  resolveInterruptedSession,
  scanInterruptedSessions,
  type InterruptedSessionInfo,
  type ResolveInterruptedOptions,
  type ResolveInterruptedResult,
} from "./restart-recovery.ts";
import { isBootResumeGlobalEnabled, isBootResumeSessionEnabled } from "./boot-resume.ts";

export interface AutoResumeSettings {
  globalEnabled: boolean;
  isSessionEnabled(sessionId: string): boolean;
}

export interface AutoResumeDeps {
  settings(): AutoResumeSettings;
  scan(): Promise<{ items: InterruptedSessionInfo[] }>;
  resolve(options: ResolveInterruptedOptions): Promise<ResolveInterruptedResult>;
  /** Whether the session file is a pi session (its runtime is the one we would start). */
  isPiSession(sessionFile: string): boolean;
  /** Whether this instance already has the session open (the user may have opened it first). */
  isAliveHere(sessionId: string): Promise<boolean>;
  log?(message: string): void;
}

export interface AutoResumeReport {
  candidates: number;
  resumed: number;
  failed: number;
  skipped: number;
}

/** Delay after boot: extensions and the first startup work settle before agents start. */
export const BOOT_RESUME_DELAY_MS = 5_000;

function isPiSessionFile(sessionFile: string): boolean {
  // readSessionHeader returns null unless the first line is a pi session header.
  const header = readSessionHeader(sessionFile) as (Record<string, unknown> | null);
  if (!header) return false;
  // An external-session anchor carries extId (or a non-pi agent); pi's runtime
  // must not open it (same rule as startReservedRpcSession).
  const extId = header.extId;
  const agent = header.agent;
  return !extId && (agent === undefined || agent === "pi");
}

async function aliveInThisInstance(sessionId: string): Promise<boolean> {
  // Dynamic: instrumentation must not pull the pi runtime in just to schedule this.
  const { getAliveRpcSessionIds, getRunningRpcSessionIds } = await import("./rpc-manager.ts");
  return getAliveRpcSessionIds().includes(sessionId) || getRunningRpcSessionIds().includes(sessionId);
}

const defaultDeps: AutoResumeDeps = {
  settings: () => ({
    globalEnabled: isBootResumeGlobalEnabled(),
    isSessionEnabled: (sessionId) => isBootResumeSessionEnabled(sessionId),
  }),
  scan: scanInterruptedSessions,
  resolve: resolveInterruptedSession,
  isPiSession: isPiSessionFile,
  isAliveHere: aliveInThisInstance,
  log: (message) => console.log(`[pi-web] boot resume: ${message}`),
};

/**
 * The sessions eligible for automatic resume, in list order. Pure so the gate
 * matrix stays testable without a journal or a runtime.
 */
export function selectBootResumeCandidates(
  items: readonly InterruptedSessionInfo[],
  settings: AutoResumeSettings,
  isPiSession: (sessionFile: string) => boolean,
): InterruptedSessionInfo[] {
  if (!settings.globalEnabled) return [];
  return items.filter((item) =>
    item.state === "pending"
    && item.kind === "local"
    && item.resumable
    && settings.isSessionEnabled(item.sessionId)
    // Only an unfinished turn is worth continuing; a finished one with queued
    // messages belongs to the manual recovery dialog (we never touch the queue).
    && item.turnInterrupted
    // The user pressed Stop: continuing would override that decision.
    && item.lastStopReason !== "aborted"
    && isPiSession(item.sessionFile),
  );
}

/**
 * Resume every eligible interrupted session, one at a time (a parallel batch
 * would start many agents at once). Failures keep their interrupted entry for
 * the manual wizard; this never throws.
 */
export async function autoResumeInterruptedSessions(deps: AutoResumeDeps = defaultDeps): Promise<AutoResumeReport> {
  const report: AutoResumeReport = { candidates: 0, resumed: 0, failed: 0, skipped: 0 };
  try {
    const settings = deps.settings();
    if (!settings.globalEnabled) return report;
    const { items } = await deps.scan();
    const candidates = selectBootResumeCandidates(items, settings, deps.isPiSession);
    report.candidates = candidates.length;
    report.skipped = items.length - candidates.length;
    for (const item of candidates) {
      try {
        if (await deps.isAliveHere(item.sessionId)) {
          report.skipped++;
          deps.log?.(`skip ${item.sessionId}: already open in this instance`);
          continue;
        }
        const result = await deps.resolve({
          sessionId: item.sessionId,
          sessionFile: item.sessionFile,
          continueRun: true,
          continueText: "Continue",
        });
        if (result.ok) {
          report.resumed++;
          deps.log?.(`resumed ${item.sessionId}`);
        } else {
          report.failed++;
          deps.log?.(`failed ${item.sessionId}: ${result.error ?? "unknown error"}`);
        }
      } catch (error) {
        report.failed++;
        deps.log?.(`failed ${item.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } catch (error) {
    deps.log?.(`aborted: ${error instanceof Error ? error.message : String(error)}`);
  }
  return report;
}

/**
 * Schedule one background run after boot. Returns whether a run was scheduled.
 * The global switch is checked now so a disabled feature costs one file read;
 * the runner checks it again when it runs (it may have changed).
 */
export function scheduleAutoResumeOnBoot(delayMs = BOOT_RESUME_DELAY_MS): boolean {
  const g = globalThis as { __piBootResumeScheduled?: boolean };
  if (g.__piBootResumeScheduled) return false;
  g.__piBootResumeScheduled = true;
  if (!isBootResumeGlobalEnabled()) return false;
  // A one-shot delay, not polling: unref'd so a pending resume never keeps the process alive.
  const timer = setTimeout(() => {
    void autoResumeInterruptedSessions().catch((error) => {
      console.error("[pi-web] boot resume failed:", error instanceof Error ? error.message : String(error));
    });
  }, delayMs);
  timer.unref();
  return true;
}
