/**
 * One update at a time across every pi-web instance on this machine.
 *
 * The lock lives in the shared agent dir (a dev instance and a production
 * instance must not run two installers over the same CLI). A lock whose owner
 * is gone or too old is reclaimed; anything else is reported as busy.
 */
import { hostname } from "node:os";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentCliLockDir, agentCliSharedDir } from "./paths.ts";
import { readJsonFile } from "./json.ts";

export interface UpdateLockInfo {
  cliId: string;
  targetVersion?: string;
  command?: string;
}

export interface UpdateLockOwner extends UpdateLockInfo {
  pid: number;
  host: string;
  startedAt: number;
}

/** A lock older than this is stale even if its pid was reused. */
export const UPDATE_LOCK_TTL_MS = 30 * 60_000;
/** A just-created lock may not have its owner file yet; give it this long. */
const OWNER_GRACE_MS = 10_000;

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function ownerFile(dir = agentCliLockDir()): string {
  return join(dir, "owner.json");
}

/** Read the current owner without taking the lock (for display/diagnostics). */
export async function readUpdateLock(dir: string = agentCliLockDir()): Promise<UpdateLockOwner | null> {
  return readJsonFile<UpdateLockOwner>(ownerFile(dir));
}

/**
 * Take the lock. Resolves to a release function, or null when another live
 * instance holds it (the caller answers 409 and names the owner).
 */
export async function acquireUpdateLock(
  info: UpdateLockInfo,
  opts: { dir?: string; now?: number; host?: string; pid?: number } = {},
): Promise<(() => Promise<void>) | null> {
  const dir = opts.dir ?? agentCliLockDir();
  const now = opts.now ?? Date.now();
  const host = opts.host ?? hostname();
  const pid = opts.pid ?? process.pid;
  await mkdir(agentCliSharedDir(), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await mkdir(dir, { recursive: false });
      const owner: UpdateLockOwner = { ...info, pid, host, startedAt: now };
      await writeFile(ownerFile(dir), JSON.stringify(owner, null, 2), { mode: 0o600 });
      return async () => {
        await rm(dir, { recursive: true, force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = await readUpdateLock(dir);
      let stale: boolean;
      if (!owner) {
        // Owner file not written yet: only reclaim if the directory itself is old.
        const createdAt = await stat(dir).then((s) => s.mtimeMs).catch(() => now);
        stale = now - createdAt > OWNER_GRACE_MS;
      } else {
        stale =
          now - owner.startedAt > UPDATE_LOCK_TTL_MS ||
          (owner.host === host && !processAlive(owner.pid));
      }
      if (!stale) return null;
      await rm(dir, { recursive: true, force: true });
    }
  }
  return null;
}
