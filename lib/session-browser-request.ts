import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  browserEnvForChoice,
  BrowserSettingsError,
  customIdOf,
  readBrowserSettings,
  validSessionBrowserChoice,
  type SessionBrowserChoice,
} from "@aiti-ai/ext-shared/browser-env";

/**
 * One resolved session browser request: the binding value to persist plus the
 * environment the next process should start with. Shared by the per-session
 * browser route (PUT) and new-session creation.
 */
export interface SessionBrowserSelection {
  browser: SessionBrowserChoice;
  env: Record<string, string>;
}

export type SessionBrowserSelectionResult =
  | { ok: true; selection: SessionBrowserSelection }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * Validate a requested browser and resolve what it means:
 *   - "default": clear the binding, no env (follows global default);
 *   - built-in token / custom:<id>: explicit choice + env for the next spawn.
 */
export function resolveSessionBrowserSelection(
  value: unknown,
  agentDir: string = getAgentDir(),
): SessionBrowserSelectionResult {
  if (!validSessionBrowserChoice(value)) {
    return {
      ok: false,
      status: 400,
      body: {
        ok: false,
        code: "invalid_browser",
        error: "browser must be \"default\", auto, msedge, chrome, chromium, firefox or custom:<id>",
      },
    };
  }
  if (value === "default") return { ok: true, selection: { browser: "default", env: {} } };
  let settings;
  try {
    settings = readBrowserSettings(agentDir);
  } catch (error) {
    return {
      ok: false,
      status: 500,
      body: { ok: false, error: error instanceof Error ? error.message : String(error) },
    };
  }
  const cid = customIdOf(value);
  if (cid && !settings.custom.some((c) => c.id === cid)) {
    return {
      ok: false,
      status: 404,
      body: { ok: false, code: "unknown_custom_browser", error: `unknown custom browser: ${String(value)}` },
    };
  }
  try {
    const env = browserEnvForChoice(value, settings, { env: process.env }).env;
    return { ok: true, selection: { browser: value, env } };
  } catch (error) {
    if (error instanceof BrowserSettingsError) {
      return { ok: false, status: error.status, body: { ok: false, code: error.code, error: error.message } };
    }
    return {
      ok: false,
      status: 500,
      body: { ok: false, error: error instanceof Error ? error.message : String(error) },
    };
  }
}
