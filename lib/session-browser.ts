import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  addCustomBrowser,
  browserEnvForChoice,
  BrowserSettingsError,
  effectiveBrowserChoice,
  getBrowserSettingsPath,
  readBrowserSettings,
  removeCustomBrowser,
  setGlobalBrowser,
  setSessionBrowser,
  type BrowserChoice,
  type BrowserFamily,
  type BrowserSettings,
  type CustomBrowserEntry,
  type SessionBrowserChoice,
} from "@aiti-ai/ext-shared/browser-env";
import { serializeByKey } from "./key-serializer.ts";

/**
 * Per-session + global browser binding for pi-web.
 *
 * Storage and rules live in @aiti-ai/ext-shared/browser-env (the same file is read
 * by extensions, external agent spawn env and the MCP transport). This module is
 * the host facade: it fixes the agent dir and exposes the env the host merges
 * into bash / PowerShell / stdio MCP / external agent processes.
 */

export type { BrowserChoice, BrowserFamily, BrowserSettings, CustomBrowserEntry, SessionBrowserChoice };
export { BrowserSettingsError };

const QUEUE_KEY = Symbol.for("pi-web:session-browser-write-queue");

export function getSessionBrowserPath(agentDir: string = getAgentDir()): string {
  return getBrowserSettingsPath(agentDir);
}

export function browserSettings(agentDir: string = getAgentDir()): BrowserSettings {
  return readBrowserSettings(agentDir);
}

/** Current per-session binding as returned by the API ("default" = follow global). */
export function sessionBrowserValue(agentDir: string, sessionId: string): SessionBrowserChoice {
  if (!sessionId) return "default";
  const settings = readBrowserSettings(agentDir);
  return settings.sessions[sessionId]?.browser ?? "default";
}

export function setSessionBrowserValue(
  agentDir: string,
  sessionId: string,
  value: SessionBrowserChoice,
): Promise<SessionBrowserChoice> {
  return serializeByKey(QUEUE_KEY, agentDir, async () => {
    await setSessionBrowser(agentDir, sessionId, value);
    return value;
  });
}

export async function setGlobalBrowserValue(agentDir: string, value: unknown): Promise<BrowserSettings> {
  return setGlobalBrowser(agentDir, value);
}

export async function addCustomBrowserValue(
  agentDir: string,
  input: { label?: unknown; path?: unknown; family?: unknown },
): Promise<{ settings: BrowserSettings; entry: CustomBrowserEntry }> {
  return addCustomBrowser(agentDir, input);
}

export async function removeCustomBrowserValue(agentDir: string, id: unknown): Promise<BrowserSettings> {
  return removeCustomBrowser(agentDir, id);
}

/**
 * Browser env for one session (host process env is passed for the auto/system
 * fallback and startup env override precedence). Keys with value "" mean "delete".
 */
export function sessionBrowserEnvironment(
  agentDir: string,
  sessionId?: string | null,
  processEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const settings = readBrowserSettings(agentDir);
  const effective = effectiveBrowserChoice(settings, sessionId);
  return browserEnvForChoice(effective.choice, settings, { env: processEnv }).env;
}

export function currentGlobalBrowserChoice(agentDir: string = getAgentDir()): BrowserChoice {
  return readBrowserSettings(agentDir).default;
}
