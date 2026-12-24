/**
 * The attempt ledger: what was tried, for which target, and how it ended.
 *
 * It is shared by every instance (agent dir), so a failed auto-update cools
 * down machine-wide instead of being retried by the next instance that opens a
 * panel. Manual updates are allowed through a cooldown; auto updates are not.
 */
import type { AgentCliAttempt } from "./types.ts";
import { AGENT_CLI_LIMITS } from "./types.ts";
import { readJsonFile, writeJsonAtomic } from "./json.ts";
import { agentCliAttemptsFile } from "./paths.ts";

export type AttemptLedger = Record<string, AgentCliAttempt>;

export function attemptKey(cliId: string, targetVersion: string): string {
  return `${cliId}::${targetVersion}`;
}

export async function readAttempts(file: string = agentCliAttemptsFile()): Promise<AttemptLedger> {
  const raw = await readJsonFile<unknown>(file);
  if (!raw || typeof raw !== "object") return {};
  const ledger: AttemptLedger = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const row = value as AgentCliAttempt;
    if (row && typeof row.cliId === "string" && typeof row.attemptedAt === "number" && typeof row.outcome === "string") {
      ledger[key] = row;
    }
  }
  return ledger;
}

// Writes are serialized inside this process; the lock serializes across instances.
let writeChain: Promise<unknown> = Promise.resolve();

export function recordAttempt(attempt: AgentCliAttempt, file: string = agentCliAttemptsFile()): Promise<void> {
  const run = writeChain.then(async () => {
    const ledger = await readAttempts(file);
    const key = attemptKey(attempt.cliId, attempt.targetVersion);
    if (attempt.outcome === "pending") {
      ledger[key] = attempt;
    } else {
      ledger[key] = { ...ledger[key], ...attempt };
    }
    // Bounded: drop the oldest rows once the ledger grows past the cap.
    const entries = Object.entries(ledger).sort((a, b) => a[1].attemptedAt - b[1].attemptedAt);
    while (entries.length > 64) {
      const [oldest] = entries.shift()!;
      delete ledger[oldest];
    }
    await writeJsonAtomic(file, ledger);
  });
  writeChain = run.catch(() => undefined);
  return run;
}

/**
 * Whether an attempt may start now.
 * - a fresh pending row belongs to a running update (another instance or a crash
 *   under 30 minutes ago) and blocks everything;
 * - a failed row blocks auto updates of the same target for the cooldown;
 * - a succeeded row blocks re-installing the same target.
 */
export function canAttempt(
  previous: AgentCliAttempt | undefined,
  targetVersion: string,
  now: number,
  opts: { auto?: boolean; cooldownMs?: number } = {},
): { allowed: boolean; reason?: "pending" | "cooldown" | "already-succeeded" } {
  if (!previous) return { allowed: true };
  if (previous.outcome === "pending") {
    const stale = now - previous.attemptedAt > 30 * 60_000;
    return stale ? { allowed: true } : { allowed: false, reason: "pending" };
  }
  if (previous.targetVersion !== targetVersion) return { allowed: true };
  if (previous.outcome === "succeeded") return { allowed: false, reason: "already-succeeded" };
  const cooldown = opts.cooldownMs ?? AGENT_CLI_LIMITS.failureCooldownMs;
  if (opts.auto && now - previous.attemptedAt < cooldown) return { allowed: false, reason: "cooldown" };
  return { allowed: true };
}
