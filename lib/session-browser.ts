import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  addCustomBrowser,
  chromeDevtoolsMcpArgs,
  findSessionBrowserBinding,
  findSessionBrowserEntry,
  relocateSessionBrowserBinding,
  browserEnvForChoice,
  BrowserSettingsError,
  effectiveBrowserChoice,
  effectiveBrowserChoiceForSessionId,
  effectiveBrowserHeaded,
  getBrowserSettingsPath,
  readBrowserSettings,
  removeCustomBrowser,
  updateCustomBrowser,
  setGlobalBrowser,
  setGlobalHeaded,
  setSessionBrowser,
  setSessionHeaded,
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

export function globalHeadedInfo(
  agentDir: string = getAgentDir(),
  processEnv: NodeJS.ProcessEnv = process.env,
): { headed: boolean; source: "global" | "env" | "default" } {
  const settings = readBrowserSettings(agentDir);
  const resolved = effectiveBrowserHeaded(settings, null, { env: processEnv });
  return { headed: resolved.headed, source: resolved.source === "session" ? "global" : resolved.source };
}

export async function setGlobalHeadedValue(agentDir: string, value: unknown): Promise<BrowserSettings> {
  return setGlobalHeaded(agentDir, value);
}

/** Per-session headed override as returned by the API (null = follow global). */
export function sessionHeadedValue(agentDir: string, sessionId: string): boolean | null {
  if (!sessionId) return null;
  const settings = readBrowserSettings(agentDir);
  const headed = settings.sessions[sessionId]?.headed;
  return typeof headed === "boolean" ? headed : null;
}

export async function setSessionHeadedValue(
  agentDir: string,
  sessionId: string,
  value: boolean | null,
): Promise<boolean | null> {
  return serializeByKey(QUEUE_KEY, agentDir, async () => {
    await setSessionHeaded(agentDir, sessionId, value);
    return value;
  });
}

export async function addCustomBrowserValue(
  agentDir: string,
  input: { label?: unknown; path?: unknown; family?: unknown; version?: unknown },
): Promise<{ settings: BrowserSettings; entry: CustomBrowserEntry }> {
  return addCustomBrowser(agentDir, input);
}

export async function updateCustomBrowserValue(
  agentDir: string,
  id: unknown,
  input: { label?: unknown; path?: unknown; family?: unknown; version?: unknown },
): Promise<{ settings: BrowserSettings; entry: CustomBrowserEntry }> {
  return updateCustomBrowser(agentDir, id, input);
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
  const effective = effectiveBrowserChoiceForSessionId(settings, sessionId);
  return browserEnvForChoice(effective.choice, settings, { env: processEnv, sessionId }).env;
}

/** CLI args for chrome-devtools-mcp stdio servers under the session browser binding
 *  (the server reads no browser env; see _shared/browser-env.ts chromeDevtoolsMcpArgs). */
export function sessionChromeDevtoolsArgs(
  agentDir: string,
  sessionId?: string | null,
  processEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  const settings = readBrowserSettings(agentDir);
  const effective = effectiveBrowserChoiceForSessionId(settings, sessionId);
  return chromeDevtoolsMcpArgs(effective.choice, settings, { env: processEnv, sessionId }).args;
}

export function currentGlobalBrowserChoice(agentDir: string = getAgentDir()): BrowserChoice {
  return readBrowserSettings(agentDir).default;
}

/**
 * Browser env for an explicit per-session binding only (null when the session has no
 * override). Lookup accepts native ids and composite aliases (claude:<id>, codex:<id>).
 * Used by external agent session spawn paths (agent-starter wrapper / provider env).
 */
export function explicitSessionBrowserEnvironment(
  agentDir: string,
  sessionId?: string | null,
  processEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> | null {
  const settings = readBrowserSettings(agentDir);
  const browserBinding = findSessionBrowserBinding(settings, sessionId);
  const headedBinding = findSessionBrowserEntry(settings, sessionId, "headed");
  if (!browserBinding && !headedBinding) return null;
  return browserEnvForChoice(browserBinding?.browser ?? "default", settings, { env: processEnv, sessionId }).env;
}

export async function relocateSessionBrowserValues(
  agentDir: string,
  fromIds: Array<string | undefined | null>,
  toId: string | undefined | null,
): Promise<boolean> {
  return relocateSessionBrowserBinding(agentDir, fromIds, toId);
}
