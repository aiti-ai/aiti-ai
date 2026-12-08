/**
 * Storage locations for the vault edition under ~/.pi/agent.
 */

import { homedir } from "node:os";
import { join } from "node:path";

/**
 * pi agent dir (PI_CODING_AGENT_DIR with pi's `~` expansion). Inlined: this is a
 * standalone pi package and must not depend on the pi-web shared layer.
 */
function defaultAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (!configured) return join(homedir(), ".pi", "agent");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/") || configured.startsWith("~\\")) return join(homedir(), configured.slice(2));
  return configured;
}

export const AGENT_DIR = defaultAgentDir();
export const VAULT_DIR = join(AGENT_DIR, "secret-vault");
export const MASTER_KEY_PATH = join(VAULT_DIR, "master.key");
export const SESSION_STATE_PATH = join(VAULT_DIR, "session-state.json");
export const AUDIT_LOG_PATH = join(AGENT_DIR, "secret-vault-audit.log");
export const RULES_PATH = join(AGENT_DIR, "secret-mask-rules.json");
/** Retired implicit-persistence file from the mask edition (migration notice). */
export const LEGACY_PERSIST_PATH = join(AGENT_DIR, "secret-mask.json");
export const SETTINGS_PATH = join(AGENT_DIR, "settings.json");
