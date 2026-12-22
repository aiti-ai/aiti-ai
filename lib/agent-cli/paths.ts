/**
 * Where CLI-check state lives.
 *
 * Shared state (update mode, attempt ledger, update lock) must be visible to
 * EVERY pi-web instance on this machine: the dev and prod instances have
 * different data roots, so a lock in one would not stop the other. The agent
 * dir is the one machine-wide location both already use. Per-instance answers
 * (check snapshots, release cache) stay under this instance's data root.
 */
import { join } from "node:path";
import { defaultAgentDir } from "../pi-agent-dir.ts";
import { dataRoot } from "../ext/data-dir.ts";

/** Machine-wide: `<agentDir>/agent-cli` (PI_WEB_AGENT_CLI_DIR overrides for tests). */
export function agentCliSharedDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PI_WEB_AGENT_CLI_DIR?.trim();
  return explicit || join(defaultAgentDir(env), "agent-cli");
}

/** Per-instance cache: `<dataRoot>/pi-web-agent-cli/cache` (PI_WEB_AGENT_CLI_CACHE_DIR overrides). */
export function agentCliCacheDir(env: NodeJS.ProcessEnv = process.env, root: string = dataRoot()): string {
  const explicit = env.PI_WEB_AGENT_CLI_CACHE_DIR?.trim();
  return explicit || join(root, "pi-web-agent-cli", "cache");
}

export function agentCliSettingsFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentCliSharedDir(env), "settings.json");
}

export function agentCliAttemptsFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentCliSharedDir(env), "attempts.json");
}

export function agentCliBackgroundFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentCliSharedDir(env), "background.json");
}

export function agentCliLockDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentCliSharedDir(env), "update.lock");
}

export function agentCliCheckCacheFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentCliCacheDir(env), "check.json");
}

export function agentCliReleaseCacheFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentCliCacheDir(env), "releases.json");
}
