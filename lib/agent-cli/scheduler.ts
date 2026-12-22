/**
 * Background checks for auto mode: once a day, as explicitly approved by the
 * user (2026-12-21) as an exception to the no-timers rule.
 *
 * Scope of the exception: only this scheduler, only in auto mode, only to
 * check versions and run admitted updates. It never feeds the UI (the UI reads
 * on demand) and off/remind modes do nothing.
 */
import { AGENT_CLI_LIMITS } from "./types.ts";
import { modeAutoUpdates } from "./mode.ts";
import { check, readSettings, updateCli } from "./runtime.ts";
import { acquireUpdateLock } from "./lock.ts";
import { readJsonFile, writeJsonAtomic } from "./json.ts";
import { agentCliBackgroundFile } from "./paths.ts";

let timer: ReturnType<typeof setTimeout> | null = null;
let ticking = false;

/** One day per claim, shared by every instance; the lock makes read-modify-write safe. */
async function claimDay(now: number): Promise<boolean> {
  const release = await acquireUpdateLock({ cliId: "__background__" });
  if (!release) return false;
  try {
    const file = agentCliBackgroundFile();
    const previous = await readJsonFile<{ lastAt?: number }>(file);
    const last = typeof previous?.lastAt === "number" ? previous.lastAt : 0;
    if (now - last < AGENT_CLI_LIMITS.backgroundIntervalMs * 0.9) return false;
    await writeJsonAtomic(file, { lastAt: now });
    return true;
  } finally {
    await release();
  }
}

async function tick(): Promise<void> {
  timer = null;
  if (!ticking) {
    ticking = true;
    try {
      const settings = await readSettings();
      if (modeAutoUpdates(settings.mode) && (await claimDay(Date.now()))) {
        const answer = await check({ force: false });
        for (const cli of answer.clis) {
          if (cli.state === "update-available" && cli.update?.runnable) {
            await updateCli(cli.id).catch(() => undefined);
          }
        }
      }
    } catch {
      // Never let one failed day stop the next.
    } finally {
      ticking = false;
    }
  }
  arm();
}

function arm(delayMs: number = AGENT_CLI_LIMITS.backgroundIntervalMs): void {
  if (timer) return;
  timer = setTimeout(() => { void tick(); }, delayMs);
  timer.unref?.();
}

/**
 * Arm the daily check (first run shortly after boot, like Orca). Idempotent:
 * one timer per process; the mode is read on every tick, so switching to auto
 * needs no re-arm.
 */
export function armAgentCliScheduler(opts: { firstDelayMs?: number } = {}): void {
  arm(opts.firstDelayMs ?? AGENT_CLI_LIMITS.backgroundFirstDelayMs);
}

/** Test/teardown hook. */
export function disarmAgentCliScheduler(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}
